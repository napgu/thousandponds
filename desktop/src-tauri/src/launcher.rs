//! One database owner, one on-demand loopback child. Neither browser sessions
//! nor the short-lived links enter the filesystem, process arguments or logs.
use std::{
    env,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver},
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};
use thousandponds_local::{data_dir, run, web};
use thousandponds_runtime::{app::Desktop, local_ipc};

const CHILD: &str = "--web-child";
const FAILED: &str = "无法启动本机网页服务，请检查回环网络或重新打开千潭阁。";

pub(super) fn web_child() -> Option<i32> {
    if env::args_os().skip(1).ne([std::ffi::OsString::from(CHILD)]) {
        return None;
    }
    Some(i32::from(
        data_dir(None)
            .and_then(|dir| run(web::serve(0, dir, true)))
            .is_err(),
    ))
}

// Never send an arbitrary URL from IPC to the operating system.
fn valid_link(link: &str) -> bool {
    let Some((port, ticket)) = link
        .strip_prefix("http://127.0.0.1:")
        .and_then(|s| s.split_once("/#ticket="))
    else {
        return false;
    };
    port.parse::<u16>()
        .is_ok_and(|n| n > 0 && n.to_string() == port)
        && ticket.len() == 64
        && ticket.bytes().all(|b| b.is_ascii_hexdigit())
}

struct Service {
    child: Child,
    links: Receiver<String>,
}

impl Service {
    fn spawn() -> Result<Self, &'static str> {
        let mut command = Command::new(env::current_exe().map_err(|_| FAILED)?);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        }
        let mut child = command
            .arg(CHILD)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| FAILED)?;
        let output = child.stdout.take().ok_or(FAILED)?;
        let (tx, links) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                if !valid_link(&line) || tx.send(line).is_err() {
                    break;
                }
            }
        });
        Ok(Self { child, links })
    }

    fn issue(&mut self) -> Result<String, &'static str> {
        self.child
            .stdin
            .as_mut()
            .ok_or(FAILED)?
            .write_all(b"open\n")
            .map_err(|_| FAILED)?;
        self.links
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| FAILED)
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        // The service has no database or writable application state.
        self.child.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Default)]
pub(super) struct Launcher {
    service: Mutex<Option<Service>>,
    stop: Arc<AtomicBool>,
}

impl Launcher {
    pub(super) fn start(app: AppHandle, data: PathBuf) -> Result<Self, String> {
        if data_dir(None)? != data {
            return Err("无法确认原安装的数据位置，已停止启动。".into());
        }
        let launcher = Self::default();
        let stop = launcher.stop.clone();
        let (tx, rx) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let host = app.state::<Arc<Desktop>>().inner().clone();
            let result = run(local_ipc::serve_ready(
                &data,
                stop.clone(),
                move |request| super::dispatch(&app, &host, request),
                move || {
                    let _ = tx.send(());
                },
            ));
            if result.is_err() {
                stop.store(true, Ordering::Release);
                eprintln!("本机执行端连接中断，请退出后台后重启。");
            }
        });
        if rx.recv_timeout(Duration::from_secs(10)).is_err() {
            launcher.shutdown();
            return Err("无法启动本机执行端，请检查应用数据目录与回环网络。".into());
        }
        Ok(launcher)
    }

    pub(super) fn link(&self) -> Result<String, &'static str> {
        let mut service = self
            .service
            .try_lock()
            .map_err(|_| "正在打开网页，请稍候。")?;
        if self.stop.load(Ordering::Acquire) {
            return Err("执行端已停止，请退出后台后重启。");
        }
        if let Some(running) = service.as_mut()
            && let Ok(link) = running.issue()
        {
            return Ok(link);
        }
        // Ticket creation is the only operation we retry after a child exit.
        service.take();
        let mut fresh = Service::spawn()?;
        let link = fresh.issue()?;
        *service = Some(fresh);
        Ok(link)
    }

    pub(super) fn shutdown(&self) {
        self.stop.store(true, Ordering::Release);
        if let Ok(mut service) = self.service.lock() {
            service.take();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_canonical_one_time_links_can_be_opened() {
        let link = format!("http://127.0.0.1:65535/#ticket={}", "a".repeat(64));
        assert!(valid_link(&link));
        for candidate in [
            link.replace("127.0.0.1", "example.org"),
            link.replace("65535", "0"),
            link.replace("65535", "65536"),
            link.replace("65535", "80@example.org"),
            link.replace("#ticket", "?ticket"),
            format!("{link}&other"),
        ] {
            assert!(!valid_link(&candidate));
        }
    }
}
