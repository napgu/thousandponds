//! Each VM has one private, full-duplex virtio port. No QMP, host shell,
//! shared directories, SSH forwarding, network device or inherited credentials.
use super::Config;
use serde_json::{Value, json};
use std::{
    io::{BufReader, Write},
    path::Path,
    process::{Child, Command},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
        mpsc::{self, SyncSender},
    },
    thread,
    time::{Duration, Instant},
};

mod boot;
pub(super) use boot::{Probe, verify_install};
#[cfg(target_os = "linux")]
mod linux;
#[cfg(windows)]
mod pipe;
#[cfg(test)]
mod tests;
mod usage;
mod wire;

const BUSY: &str = "专属环境繁忙，请稍后重试。";
const OFFLINE: &str = "专属环境已停止或连接已断开。请检查环境后重新启动。";
const STARTUP: &str = "QEMU 未能启动。请检查加速器、QEMU 依赖、虚拟机权限与可用内存。";
const THREAD: &str = "无法分配虚拟机管理线程。请停止其他环境后重试。";
const PROTOCOL: &str = "专属环境通信协议不匹配，已中止虚拟机。";
const TIMEOUT: &str = "专属环境未在限时内响应。已中断本次运行，请检查可用资源和数据盘。";

type Process = Arc<Mutex<Child>>;
type Reply = Result<Value, String>;

struct Request {
    id: u64,
    frame: Vec<u8>,
    response: SyncSender<Reply>,
}

pub(super) struct Machine {
    pid: u32,
    process: Process,
    sender: SyncSender<Request>,
    serial: AtomicU64,
}

pub(super) fn diagnose(root: &Path, probe: &Probe) -> Value {
    let (platform, hardware, hint) = boot::platform();
    let qemu = boot::executable().is_ok();
    let image = probe.check_image(root);
    let mut detail = vec![hint];
    if !qemu {
        detail.push(boot::QEMU);
    }
    if image.is_err() {
        detail.push(boot::IMAGE);
    }
    json!({"platform":platform, "qemu":qemu, "image":image.is_ok(),
        "hardware":hardware, "detail":detail.join(" ")})
}

impl Machine {
    pub(super) fn start(
        dir: &Path,
        config: &Config,
        fresh: bool,
        binary: Option<&Path>,
        image: &Path,
    ) -> Result<Self, String> {
        let boot = boot::Boot::prepare(dir, config, fresh, binary, image)?;
        let (sender, requests) = mpsc::sync_channel(8);
        let (tx, rx) = mpsc::sync_channel(1);
        // The spawning thread must outlive the VM. Linux parent-death signals
        // follow the *thread* that forked, not the lifetime of the web service.
        thread::Builder::new()
            .name("pond-vmm".into())
            .spawn(move || supervise(boot, tx, requests))
            .map_err(|_| THREAD)?;
        let process = rx.recv().map_err(|_| STARTUP)??;
        let pid = process.lock().map_err(|_| STARTUP)?.id();
        let machine = Self {
            pid,
            process,
            sender,
            serial: AtomicU64::new(1),
        };
        // A live QEMU PID is insufficient. The agent signals only after
        // mounting this disk and checking the optional read-only CLI drive.
        let seconds = if config.accelerator == "tcg" {
            300
        } else {
            180
        };
        machine.exchange(0, Vec::new(), Duration::from_secs(seconds))?;
        boot::initialized(dir)?;
        Ok(machine)
    }

    pub(super) fn call(&self, mut request: Value, timeout: Duration) -> Reply {
        let id = self.serial.fetch_add(1, Ordering::Relaxed);
        request
            .as_object_mut()
            .ok_or(PROTOCOL)?
            .insert("id".into(), id.into());
        let mut frame = serde_json::to_vec(&request).map_err(|_| PROTOCOL)?;
        frame.push(b'\n');
        if frame.len() > wire::LIMIT {
            return Err("专属环境请求超出 8 MiB 上限。".into());
        }
        self.exchange(id, frame, timeout)
    }

    fn exchange(&self, id: u64, frame: Vec<u8>, timeout: Duration) -> Reply {
        let (response, rx) = mpsc::sync_channel(1);
        self.sender
            .try_send(Request {
                id,
                frame,
                response,
            })
            .map_err(|err| match err {
                mpsc::TrySendError::Full(_) => BUSY,
                mpsc::TrySendError::Disconnected(_) => OFFLINE,
            })?;
        match rx.recv_timeout(timeout) {
            Ok(result) => result,
            Err(err) => {
                // This covers both a blocked write and a stalled read. Never
                // reuse a stream on which a late reply may still be in flight.
                terminate(&self.process)?;
                Err(match err {
                    mpsc::RecvTimeoutError::Timeout => TIMEOUT,
                    mpsc::RecvTimeoutError::Disconnected => OFFLINE,
                }
                .into())
            }
        }
    }

    // A cleanup request may not be discarded on queue saturation. The
    // bounded command RPCs kill a stalled VMM and release the queue.
    pub(super) fn close(&self, id: uuid::Uuid) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match self.call(json!({"op":"close","session":id}), Duration::from_secs(10)) {
                Ok(Value::Null) => return Ok(()),
                Err(e) if e == BUSY && Instant::now() < deadline => {
                    thread::sleep(Duration::from_millis(25))
                }
                _ => {
                    // Never leave a shell or tool running after the owner
                    // loses its session handle, even on a guest cleanup error.
                    terminate(&self.process)?;
                    return Err(
                        "无法确认客机进程已回收，已强制停止该环境。请重新启动并检查工作区。".into(),
                    );
                }
            }
        }
    }

    pub(super) fn running(&self) -> bool {
        running(&self.process)
    }

    pub(super) fn pid(&self) -> u32 {
        self.pid
    }

    pub(super) fn stop(&self) -> Result<(), String> {
        if !self.running() {
            return terminate(&self.process);
        }
        let shutdown = self.call(json!({"op":"shutdown"}), Duration::from_secs(10));
        let deadline = Instant::now() + Duration::from_secs(5);
        while shutdown.is_ok() && self.running() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(30));
        }
        if self.running() {
            terminate(&self.process)?;
            return Err("未能正常关机，虚拟机已强制停止。下次启动前请检查数据盘。".into());
        }
        shutdown.map(|_| ())
    }
}

impl Drop for Machine {
    fn drop(&mut self) {
        let _ = terminate(&self.process);
    }
}

fn running(process: &Process) -> bool {
    process
        .lock()
        .is_ok_and(|mut child| matches!(child.try_wait(), Ok(None)))
}

fn terminate(process: &Process) -> Result<(), String> {
    // Keep the process handle until wait completes. Never signal a saved PID.
    let mut child = process.lock().unwrap_or_else(|e| e.into_inner());
    if !matches!(child.try_wait(), Ok(Some(_))) {
        let _ = child.kill();
        child
            .wait()
            .map_err(|_| "无法确认 QEMU 已退出。请勿删除数据盘。")?;
    }
    Ok(())
}

fn supervise(
    mut boot: boot::Boot,
    tx: SyncSender<Result<Process, String>>,
    requests: mpsc::Receiver<Request>,
) {
    #[cfg(windows)]
    let job = crate::interactive::WindowsJob::new();
    #[cfg(windows)]
    let spawned = job.as_ref().map_err(Clone::clone).and_then(|j| {
        j.spawn_with_flags(
            &mut boot.command,
            windows_sys::Win32::System::Threading::CREATE_NO_WINDOW,
        )
        .map_err(|e| format!("{STARTUP} {e}"))
    });
    #[cfg(not(windows))]
    let spawned = spawn(&mut boot.command);
    let mut child = match spawned {
        Ok(c) => c,
        Err(e) => {
            let _ = tx.send(Err(e));
            return;
        }
    };
    #[cfg(not(windows))]
    let (mut input, mut output) = (
        child.stdin.take().expect("QEMU stdin pipe"),
        BufReader::new(child.stdout.take().expect("QEMU stdout pipe")),
    );
    #[cfg(windows)]
    let (mut output, wake) =
        match boot.link.connect(&mut child).and_then(|file| {
            pipe::wake_on_request(&mut child).map(|wake| (BufReader::new(file), wake))
        }) {
            Ok(link) => link,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = tx.send(Err(e.into()));
                return;
            }
        };
    let process = Arc::new(Mutex::new(child));
    if tx.send(Ok(process.clone())).is_ok() {
        // One request at a time. A broken frame, EOF, or abandoned caller is
        // terminal. A guest application error is scoped to that request.
        loop {
            let req = match requests.recv_timeout(Duration::from_millis(250)) {
                Ok(req) => req,
                Err(mpsc::RecvTimeoutError::Timeout) if running(&process) => continue,
                Err(_) => break,
            };
            #[cfg(windows)]
            if let Err(reason) = wake.send(true).map_err(|_| OFFLINE).and_then(|()| {
                if req.id == 0 {
                    boot.link.authorize(&mut output)
                } else {
                    Ok(())
                }
            }) {
                let _ = terminate(&process);
                let _ = req.response.send(Err(reason.into()));
                break;
            }
            #[cfg(windows)]
            let input = output.get_mut();
            let reply = input
                .write_all(&req.frame)
                .map_err(|_| OFFLINE)
                .and_then(|_| wire::read(&mut output, req.id));
            #[cfg(windows)]
            let _ = wake.send(false);
            match reply {
                Ok(value) => {
                    if req.response.send(value).is_err() {
                        break;
                    }
                }
                Err(error) => {
                    let _ = terminate(&process);
                    let _ = req.response.send(Err(error.into()));
                    break;
                }
            }
        }
    }
    let _ = terminate(&process);
}

#[cfg(not(windows))]
fn spawn(command: &mut Command) -> Result<Child, String> {
    command.spawn().map_err(|e| format!("{STARTUP} {e}"))
}
