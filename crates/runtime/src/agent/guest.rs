//! Use the same Codex RPC client, permission negotiation and live review
//! machinery as local tasks. Only the byte transport changes. A private
//! in-memory duplex pipe carries stdin/stdout, without a host TCP listener.
use super::{Job, Protocol, Result, TurnError, invalid, native, relay, rpc, stopped};
use crate::environment::Guest;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Weak, mpsc},
    thread,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{mpsc as queue, oneshot},
    time::sleep,
};
use uuid::Uuid;

type Request = (Value, oneshot::Sender<Result<String>>);
pub(super) type ProviderReceiver = queue::Receiver<Request>;

pub(super) struct Monitor(Weak<Session>);
impl Monitor {
    pub fn running(&self) -> bool {
        // The worker still checks its lease after a successful close.
        self.0
            .upgrade()
            .is_none_or(|s| s.0.running() && s.call(json!({"op":"alive"})).is_ok_and(|v| v == true))
    }
}

struct Session(Arc<Guest>, Uuid);

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.0.close(self.1);
    }
}

impl Session {
    fn call(&self, mut request: Value) -> Result<Value> {
        request["session"] = json!(self.1);
        self.0.call(request).map_err(TurnError::Interrupted)
    }

    async fn pump(
        &self,
        mut pipe: tokio::io::DuplexStream,
        tx: queue::Sender<Request>,
    ) -> Result<Option<String>> {
        let mut buf = [0u8; 32 * 1024];
        loop {
            tokio::select! {
                r=pipe.read(&mut buf)=>{
                    let n=r.map_err(|_|stopped())?;
                    if n==0{return Err(stopped())}
                    self.call(json!({"op":"write","data":STANDARD.encode(&buf[..n])}))?;
                }
                _=sleep(Duration::from_millis(30))=>{
                    let mut reply=self.call(json!({"op":"poll"}))?;
                    if reply["exited"]!=false {
                        let code=reply["code"].as_i64().ok_or_else(invalid)?;
                        return Err(TurnError::Interrupted(format!(
                            "专属环境内的 Codex 提前退出（状态 {code}）。请检查客机资源和程序兼容性，核对任务后再重试。"
                        )))
                    }
                    let data=STANDARD.decode(reply["data"].as_str().ok_or_else(invalid)?).map_err(|_|invalid())?;
                    if !data.is_empty(){pipe.write_all(&data).await.map_err(|_|stopped())?;}
                    if let Some(body)=reply.get_mut("provider"){
                        let (sender,rx)=oneshot::channel();
                        tx.send((body.take(),sender)).await.map_err(|_|stopped())?;
                        let body=rx.await.map_err(|_|stopped())??;
                        self.call(json!({"op":"reply","status":200,"body":body}))?;
                    }
                }
            }
        }
    }
}

pub(crate) fn run(job: &Job<'_>) -> Result<Option<String>> {
    job.check()?;
    let task = &job.lease.task;
    let guest = job
        .projects
        .environments
        .guest(task.environment_id.as_deref().ok_or_else(invalid)?)
        .map_err(TurnError::Failed)?;
    guest
        .verify(job.attempt.source)
        .map_err(TurnError::Failed)?;
    let service = &job.bound.service;
    if service.model.contains(job.key.expose()) {
        return Err(invalid());
    }
    let native_input = service.protocol == Protocol::Openai;
    // This builder supplies only arguments. No host executable is spawned,
    // no profile paths, environment variables or actual key are serialized.
    let mut args = std::process::Command::new("/usr/bin/codex");
    super::configure_server(&mut args, job, "http://ponds.invalid/v1", native_input);
    let args = args
        .get_args()
        .map(|s| s.to_str().ok_or_else(invalid))
        .collect::<Result<Vec<_>>>()?;
    let session = Arc::new(Session(guest, Uuid::new_v4()));
    let info = session.call(json!({"op":"open","kind":"agent","args":args,
        "catalog":native::catalog_value(&service.model,task.project),"cols":100,"rows":32}))?;
    let pid = info["pid"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(invalid)?;
    let cwd = info["cwd"]
        .as_str()
        .filter(|s| s.starts_with("/tmp/pond-") && s.ends_with("/work") && !s.contains(".."))
        .ok_or_else(invalid)?;
    job.server
        .1
        .set(Monitor(Arc::downgrade(&session)))
        .map_err(|_| invalid())?;
    job.attempt.spawned(Some(pid));
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| stopped())?;
    thread::scope(|scope| {
        let (tx, mut rx) = queue::channel::<Request>(1);
        let adapter = if native_input {
            scope.spawn(move || {
                for _ in 0..=thousandponds_core::MAX_ROUNDS {
                    let Some((body, reply)) = rx.blocking_recv() else {
                        break;
                    };
                    let response = job.check().and_then(|()| {
                        if reply.is_closed()
                            || body["model"] != service.model
                            || body["stream"] != true
                        {
                            return Err(invalid());
                        }
                        let body = crate::responses::guest_payload(body)?;
                        job.runtime
                            .ok_or_else(invalid)?
                            .environment_response(service, job.key, &body)
                    });
                    if reply.send(response).is_err() {
                        break;
                    }
                }
            });
            None
        } else {
            let (tx, requests) = mpsc::channel();
            scope.spawn(move || super::provider(job, super::Destination::Bound, requests));
            Some(relay::Relay {
                listener: None,
                guest: Some(tokio::sync::Mutex::new(rx)),
                host: String::new(),
                token: String::new(),
                tx,
            })
        };
        let result = runtime.block_on(async {
            let (client, pipe) = tokio::io::duplex(128 * 1024);
            let (r, w) = tokio::io::split(client);
            let mut rpc = rpc::Session::streams(w, r, cwd.into());
            let drive = async {
                if let Some(relay) = &adapter {
                    super::drive_translated(job, &mut rpc, relay).await
                } else {
                    native::drive(job, &mut rpc).await
                }
            };
            let cancel = async {
                loop {
                    sleep(Duration::from_millis(250)).await;
                    job.check()?;
                }
            };
            tokio::select! {res=drive=>res,res=session.pump(pipe,tx)=>res,res=cancel=>res}
        });
        drop(adapter);
        drop(session);
        result
    })
}
