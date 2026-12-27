//! Reuse the owner PTY cursor, output limits, disconnect timer and session
//! capability. All PTY and process operations occur inside the selected VM.
use super::*;
use crate::{
    credentials::{Vault, service_key},
    environment::Manager,
    worker::Runtime,
};
use thousandponds_core::{Protocol, Store};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Opening {
    op: String,
    environment_id: Uuid,
    project_id: Uuid,
    assistant_id: String,
    backend: String,
    mode: String,
    source: CodexSource,
    service_id: Option<String>,
    authorized: bool,
    cols: u16,
    rows: u16,
    codex_mode: Option<CodexMode>,
    full_access_confirmed: Option<bool>,
}
impl Opening {
    fn parse(v: &Value) -> Result<Self, String> {
        if ["codexMode", "fullAccessConfirmed", "serviceId"]
            .iter()
            .any(|k| v.get(k).is_some_and(Value::is_null))
        {
            return Err(INVALID.into());
        }
        let o = Self::deserialize(v).map_err(|_| INVALID)?;
        size(o.cols, o.rows)?;
        if o.op != "terminal_open"
            || !o.authorized
            || o.environment_id != o.project_id
            || o.environment_id.is_nil()
        {
            return Err(INVALID.into());
        }
        match (
            o.backend.as_str(),
            o.mode.as_str(),
            o.codex_mode,
            o.full_access_confirmed,
        ) {
            ("shell", "login", None, None)
                if o.source == CodexSource::Local && o.service_id.is_none() =>
            {
                Ok(o)
            }
            ("codex", "login" | "api", Some(CodexMode::FullAccess), Some(true))
            | ("codex", "login" | "api", Some(CodexMode::Manual | CodexMode::AutoReview), None)
                if (o.mode == "api") == o.service_id.is_some() =>
            {
                Ok(o)
            }
            _ => Err(INVALID.into()),
        }
    }
}

pub(super) fn allowed(v: &Value) -> bool {
    Opening::parse(v).is_ok()
}

impl Terminals {
    pub(crate) fn open_environment(
        &self,
        v: &Value,
        manager: &Manager,
        db: &Store,
        vault: Arc<dyn Vault>,
        runtime: Arc<dyn Runtime>,
    ) -> Result<Value, String> {
        let open = Opening::parse(v)?;
        let env = open.environment_id.to_string();
        let vm = manager.guest(&env)?;
        if !db
            .environments()
            .map_err(|e| e.to_string())?
            .iter()
            .any(|c| c.id == env && c.assistant_id == open.assistant_id)
        {
            return Err(INVALID.into());
        }
        let args = if open.backend == "codex" {
            vm.verify(open.source)?;
            if db.codex_source().map_err(|e| e.to_string())? != open.source {
                return Err("Codex 来源已变更，请刷新并重启环境。".into());
            }
            let mut args = vec!["--no-daemon", "--cd", "/workspace"];
            match open.codex_mode {
                Some(CodexMode::AutoReview) => args.push("--approve-for-me"),
                Some(CodexMode::Manual) => args.extend([
                    "--sandbox",
                    "workspace-write",
                    "--ask-for-approval",
                    "on-request",
                ]),
                Some(CodexMode::FullAccess) => args.extend([
                    "--sandbox",
                    "danger-full-access",
                    "--ask-for-approval",
                    "never",
                ]),
                _ => return Err(INVALID.into()),
            }
            let mut args = args.into_iter().map(str::to_string).collect::<Vec<_>>();
            if let Some(sid) = &open.service_id {
                let service = bound(db, &open.assistant_id, sid)?;
                args.extend(["--model".into(), service.service.model]);
                for setting in [
                    r#"model_provider="ponds""#,
                    r#"model_providers.ponds.name="ThousandPonds""#,
                    r#"model_providers.ponds.base_url="http://ponds.invalid/v1""#,
                    r#"model_providers.ponds.env_key="PONDS_TOKEN""#,
                    r#"model_providers.ponds.wire_api="responses""#,
                    "model_providers.ponds.supports_websockets=false",
                    "model_providers.ponds.request_max_retries=0",
                    "model_providers.ponds.stream_max_retries=0",
                    r#"cli_auth_credentials_store="ephemeral""#,
                    r#"history.persistence="none""#,
                    r#"web_search="disabled""#,
                    "analytics.enabled=false",
                    "check_for_update_on_startup=false",
                    r#"shell_environment_policy.inherit="none""#,
                ] {
                    args.extend(["-c".into(), setting.into()]);
                }
            }
            args
        } else {
            Vec::new()
        };
        let mut all = self.sessions.lock().map_err(|_| CLOSED)?;
        if all.len() >= LIMIT {
            all.retain(|_, s| !s.done())
        }
        if all.len() >= LIMIT {
            return Err("请先关闭一个交互终端。".into());
        }
        let id = Uuid::new_v4();
        let (remote, _) = vm.open(json!({
            "kind":open.backend,"args":args,"cols":open.cols,"rows":open.rows
        }))?;
        let db = db.clone();
        let output = Arc::new(Mutex::new(Output::new()));
        let buffer = output.clone();
        let (input, rx) = mpsc::sync_channel::<Zeroizing<Vec<u8>>>(32);
        let (resize, sizes) = mpsc::sync_channel::<PtySize>(32);
        let (stop, end) = mpsc::channel();
        let join = thread::Builder::new()
            .name("pond-pty".into())
            .spawn(move || {
                let pump = || -> Result<(), String> {
                    while end.recv_timeout(Duration::from_millis(35))
                        == Err(mpsc::RecvTimeoutError::Timeout)
                    {
                        if buffer.lock().map_err(|_| CLOSED)?.last_client.elapsed() >= DISCONNECT {
                            break;
                        }
                        for bytes in rx.try_iter().take(8) {
                            remote.call(json!({"op":"write","data":STANDARD.encode(&*bytes)}))?;
                        }
                        if let Some(s) = sizes.try_iter().last() {
                            remote.call(json!({"op":"resize","cols":s.cols,"rows":s.rows}))?;
                        }
                        let mut frame = remote.call(json!({"op":"poll"}))?;
                        let data = STANDARD
                            .decode(frame["data"].as_str().ok_or(CLOSED)?)
                            .map_err(|_| CLOSED)?;
                        buffer.lock().map_err(|_| CLOSED)?.push(&data);
                        if frame["exited"] == true {
                            break;
                        }
                        if let Some(body) = frame.get_mut("provider") {
                            let sid = open.service_id.as_deref().ok_or(INVALID)?;
                            let service = bound(&db, &open.assistant_id, sid)?;
                            let key = service_key(&db, vault.as_ref(), &service)?;
                            if body["model"] != service.service.model {
                                return Err(INVALID.into());
                            }
                            let body = crate::responses::guest_payload(body.take())
                                .map_err(|_| INVALID)?;
                            let body = runtime
                                .environment_response(&service.service, &key, &body)
                                .map_err(|_| "专属环境模型请求失败。")?;
                            // A slow provider may finish after the owner closes
                            // this terminal or revokes its service binding.
                            if end.try_recv() != Err(mpsc::TryRecvError::Empty)
                                || buffer.lock().map_err(|_| CLOSED)?.last_client.elapsed()
                                    >= DISCONNECT
                            {
                                break;
                            }
                            bound(&db, &open.assistant_id, sid)?;
                            remote.call(json!({"op":"reply","status":200,"body":body}))?;
                        }
                    }
                    Ok(())
                };
                let result = pump();
                let result = remote.close().and(result);
                let mut out = buffer.lock().map_err(|_| CLOSED)?;
                if result.is_err() {
                    out.push("\r\n专属环境终端已中断，请检查环境和模型授权。\r\n".as_bytes())
                }
                out.exited = true;
                result
            })
            .map_err(|_| CLOSED)?;
        all.insert(
            id,
            Session {
                output,
                input,
                master: Arc::new(Mutex::new(None)),
                resize: Some(resize),
                stop,
                join: Some(join),
            },
        );
        Ok(json!({"ok":true,"sessionId":id}))
    }
}

fn bound(db: &Store, owner: &str, sid: &str) -> Result<thousandponds_core::RuntimeService, String> {
    if !db
        .snapshot()
        .map_err(|_| INVALID)?
        .assistants
        .iter()
        .any(|a| a.id == owner && a.service_id.as_deref() == Some(sid))
    {
        return Err("助手模型绑定已变化，请重新授权。".into());
    }
    let service = db.runtime_service(sid).map_err(|_| INVALID)?;
    if service.service.protocol != Protocol::Openai || !service.service.configured {
        return Err("环境内交互式 Codex 需绑定 Responses 服务。".into());
    }
    Ok(service)
}
