//! Owner-only byte transport for the same foreground helper used by the desktop.
//! No shell command, arbitrary executable, cwd, environment or account selector
//! is taken from the web client. A session ID is an ephemeral capability.
use super::{
    BUNDLED_CODEX, PROJECT_IDENTITY, PTY_SETTINGS, Settings, check_with_bundle, selection,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    env,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        mpsc::{self, SyncSender},
    },
    thread,
    time::{Duration, Instant},
};
use thousandponds_core::{CodexMode, CodexSource};
use uuid::Uuid;
use zeroize::Zeroizing;

const INVALID: &str = "交互终端参数无效或未获授权。";
const START: &str = "无法创建本机交互终端，请检查 PTY 或 Windows 伪控制台支持。";
const CLOSED: &str = "本机终端已关闭或已失效。";
const BUFFER: usize = 1024 * 1024;
const CHUNK: usize = 64 * 1024;
const DISCONNECT: Duration = Duration::from_secs(180);
const LIMIT: usize = 8;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all_fields = "camelCase", deny_unknown_fields)]
enum Request {
    #[serde(rename = "terminal_open")]
    Open {
        project_id: Uuid,
        backend: String,
        mode: String,
        source: CodexSource,
        authorized: bool,
        cols: u16,
        rows: u16,
        codex_mode: Option<CodexMode>,
        full_access_confirmed: Option<bool>,
    },
    #[serde(rename = "terminal_read")]
    Read { session_id: Uuid, cursor: u64 },
    #[serde(rename = "terminal_write")]
    Write { session_id: Uuid, data: String },
    #[serde(rename = "terminal_resize")]
    Resize {
        session_id: Uuid,
        cols: u16,
        rows: u16,
    },
    #[serde(rename = "terminal_close")]
    Close { session_id: Uuid },
}

fn size(cols: u16, rows: u16) -> Result<PtySize, String> {
    if !(2..=512).contains(&cols) || !(2..=256).contains(&rows) {
        return Err(INVALID.into());
    }
    Ok(PtySize {
        cols,
        rows,
        ..PtySize::default()
    })
}

fn parse(value: &Value) -> Result<Request, String> {
    // Null cannot be used to silently substitute the default approval mode.
    if ["codexMode", "fullAccessConfirmed"]
        .iter()
        .any(|field| value.get(field).is_some_and(Value::is_null))
    {
        return Err(INVALID.into());
    }
    let request = Request::deserialize(value).map_err(|_| INVALID.to_owned())?;
    match &request {
        Request::Open {
            project_id,
            backend,
            mode,
            source,
            authorized,
            cols,
            rows,
            codex_mode,
            full_access_confirmed,
        } => {
            selection(backend, mode)?;
            size(*cols, *rows)?;
            if !authorized
                || project_id.is_nil()
                || *codex_mode == Some(CodexMode::Legacy)
                || (backend != "codex" && (*source != CodexSource::Local || codex_mode.is_some()))
                || !matches!(
                    (codex_mode, full_access_confirmed),
                    (Some(CodexMode::FullAccess), Some(true))
                        | (Some(CodexMode::AutoReview | CodexMode::Manual) | None, None)
                )
            {
                return Err(INVALID.into());
            }
        }
        Request::Resize { cols, rows, .. } => {
            size(*cols, *rows)?;
        }
        Request::Write { data, .. } if data.is_empty() || data.len() > 4 * CHUNK.div_ceil(3) => {
            return Err(INVALID.into());
        }
        _ => {}
    }
    Ok(request)
}

mod guest;
pub(crate) fn terminal_allowed(value: &Value) -> bool {
    parse(value).is_ok() || guest::allowed(value)
}

struct Output {
    bytes: VecDeque<u8>,
    end: u64,
    exited: bool,
    last_client: Instant,
}

impl Output {
    fn new() -> Self {
        Self {
            bytes: VecDeque::new(),
            end: 0,
            exited: false,
            last_client: Instant::now(),
        }
    }

    fn push(&mut self, chunk: &[u8]) {
        self.end += chunk.len() as u64;
        self.bytes.extend(chunk);
        self.bytes.drain(..self.bytes.len().saturating_sub(BUFFER));
    }

    fn read(&self, cursor: u64) -> Result<Value, String> {
        if cursor > self.end {
            return Err(INVALID.into());
        }
        let start = self.end - self.bytes.len() as u64;
        let offset = cursor.saturating_sub(start) as usize;
        let part = self
            .bytes
            .range(offset..)
            .take(CHUNK)
            .copied()
            .collect::<Vec<_>>();
        let next = cursor.max(start) + part.len() as u64;
        Ok(
            json!({"ok":true,"data":STANDARD.encode(part),"nextCursor":next,
                  "truncated":cursor < start, "exited":self.exited && next == self.end}),
        )
    }
}

struct Session {
    output: Arc<Mutex<Output>>,
    input: SyncSender<Zeroizing<Vec<u8>>>,
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    resize: Option<SyncSender<PtySize>>,
    stop: mpsc::Sender<()>,
    join: Option<thread::JoinHandle<Result<(), String>>>,
}

// portable-pty sets PSEUDOCONSOLE_INHERIT_CURSOR. A fresh ConPTY can block
// ClosePseudoConsole waiting for the initial cursor report, even before a
// browser connects. Only answer that first query, for our new empty screen.
#[cfg(any(windows, test))]
fn conpty_preamble(reader: &mut dyn Read, input: &SyncSender<Zeroizing<Vec<u8>>>) -> Vec<u8> {
    const QUERY: &[u8] = b"\x1b[6n";
    let mut prefix = Vec::with_capacity(QUERY.len());
    let _ = reader.take(QUERY.len() as u64).read_to_end(&mut prefix);
    if prefix == QUERY
        && input
            .try_send(Zeroizing::new(b"\x1b[1;1R".to_vec()))
            .is_ok()
    {
        prefix.clear();
    }
    prefix
}

impl Session {
    fn start(cmd: CommandBuilder, size: PtySize) -> Result<Self, String> {
        let pair = native_pty_system().openpty(size).map_err(|_| START)?;
        let mut reader = pair.master.try_clone_reader().map_err(|_| START)?;
        let mut writer = pair.master.take_writer().map_err(|_| START)?;
        let output = Arc::new(Mutex::new(Output::new()));
        let buffer = output.clone();
        let (input, rx) = mpsc::sync_channel::<Zeroizing<Vec<u8>>>(32);
        #[cfg(windows)]
        let handshake = input.clone();
        // Keep reading even when the browser stalls. ConPTY also needs a live
        // reader while the pseudoconsole is being closed.
        let drain = thread::Builder::new()
            .spawn(move || {
                #[cfg(windows)]
                {
                    let prefix = conpty_preamble(&mut *reader, &handshake);
                    drop(handshake);
                    if let Ok(mut output) = buffer.lock() {
                        output.push(&prefix);
                    }
                }
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let Ok(mut output) = buffer.lock() else { break };
                            output.push(&buf[..n]);
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
            })
            .map_err(|_| START)?;
        // A pasted block must never stall cancellation behind a blocked write.
        thread::Builder::new()
            .spawn(move || {
                while let Ok(bytes) = rx.recv() {
                    if writer
                        .write_all(&bytes)
                        .and_then(|_| writer.flush())
                        .is_err()
                    {
                        break;
                    }
                }
            })
            .map_err(|_| START)?;
        let (stop, terminate) = mpsc::channel();
        let (ready, launched) = mpsc::sync_channel(1);
        let master = Arc::new(Mutex::new(Some(pair.master)));
        let control = master.clone();
        let buffer = output.clone();
        let join = thread::Builder::new()
            .spawn(move || {
                let mut child = pair.slave.spawn_command(cmd).map_err(|_| START)?;
                drop(pair.slave);
                let _ = ready.send(());
                let mut status = None;
                while terminate.recv_timeout(Duration::from_millis(100))
                    == Err(mpsc::RecvTimeoutError::Timeout)
                {
                    status = child.try_wait().unwrap_or_default();
                    if status.is_some()
                        || buffer
                            .lock()
                            .is_ok_and(|out| out.last_client.elapsed() >= DISCONNECT)
                    {
                        break;
                    }
                }
                #[cfg(unix)]
                if status.is_none()
                    && let Some(pid) = child.process_id()
                {
                    // SAFETY: only this thread waits on this unreaped child. The
                    // helper handles HUP and revokes the relay before tree cleanup.
                    unsafe {
                        libc::kill(pid as libc::pid_t, libc::SIGHUP);
                    }
                }
                // On Windows this sends CTRL_CLOSE_EVENT to the attached console;
                // the helper has a kill-on-close Job for all vendor descendants.
                drop(control.lock().map_err(|_| CLOSED)?.take());
                if status.is_none() {
                    let deadline = Instant::now() + Duration::from_secs(11);
                    while child.try_wait().map_err(|_| CLOSED)?.is_none() {
                        if Instant::now() >= deadline {
                            child.kill().map_err(|_| CLOSED)?;
                            child.wait().map_err(|_| CLOSED)?;
                            break;
                        }
                        thread::sleep(Duration::from_millis(25));
                    }
                }
                let _ = drain.join();
                buffer.lock().map_err(|_| CLOSED)?.exited = true;
                Ok(())
            })
            .map_err(|_| START)?;
        launched.recv().map_err(|_| START)?;
        Ok(Self {
            output,
            input,
            master,
            resize: None,
            stop,
            join: Some(join),
        })
    }

    fn close(&mut self) -> Result<(), String> {
        let _ = self.stop.send(());
        if let Some(join) = self.join.take() {
            join.join().map_err(|_| CLOSED)??;
        }
        Ok(())
    }

    fn done(&self) -> bool {
        self.join
            .as_ref()
            .is_none_or(thread::JoinHandle::is_finished)
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn helper(
    exe: &Path,
    backend: &str,
    mode: &str,
    roots: Vec<(PathBuf, String)>,
    bundled: Option<&Path>,
    preset: Option<CodexMode>,
) -> Result<CommandBuilder, String> {
    let mut paths = roots.into_iter();
    let (dir, identity) = paths.next().ok_or(INVALID)?;
    let settings = Settings {
        additional: paths.collect(),
        preset,
    };
    if backend != "codex" && !settings.additional.is_empty() {
        return Err("此工具仅支持一个启动目录，请只选择一个目录。".into());
    }
    check_with_bundle(backend, mode, &dir, &identity, bundled)?;
    let mut command = CommandBuilder::new(exe);
    command.env_clear();
    command.cwd(exe.parent().ok_or(START)?);
    command.args(["--native-tui", backend, mode]);
    command.arg(&dir);
    let mut filtered = std::process::Command::new(exe);
    #[cfg(windows)]
    super::windows_helper_environment(&mut filtered, backend, mode)?;
    #[cfg(unix)]
    super::environment(&mut filtered, None, |name| match name {
        "CODEX_HOME" if (backend, mode) != ("codex", "login") => None,
        "CLAUDE_CONFIG_DIR" if (backend, mode) != ("claude", "login") => None,
        key if key.starts_with("OPENCODE_") && (backend, mode) != ("opencode", "login") => None,
        _ => env::var_os(name),
    })?;
    for (key, value) in filtered.get_envs() {
        if let Some(value) = value {
            command.env(key, value);
        }
    }
    command.env("TERM", "xterm-256color");
    command.env(PROJECT_IDENTITY, identity);
    command.env(
        PTY_SETTINGS,
        serde_json::to_string(&settings).map_err(|_| INVALID)?,
    );
    if let Some(path) = bundled {
        command.env(BUNDLED_CODEX, path);
    }
    Ok(command)
}

#[derive(Default)]
pub(crate) struct Terminals {
    sessions: Mutex<HashMap<Uuid, Session>>,
}

impl Terminals {
    pub(crate) fn active(&self) -> bool {
        self.sessions
            .lock()
            .map_or(true, |all| all.values().any(|s| !s.done()))
    }

    pub(crate) fn shutdown(&self) {
        if let Ok(mut all) = self.sessions.lock() {
            for session in all.values() {
                let _ = session.stop.send(());
            }
            all.clear();
        }
    }

    pub(crate) fn handle(
        &self,
        request: Value,
        roots: Vec<(PathBuf, String)>,
        bundled: Option<&Path>,
    ) -> Result<Value, String> {
        let request = parse(&request)?;
        let id = match request {
            Request::Open {
                backend,
                mode,
                source,
                cols,
                rows,
                codex_mode,
                ..
            } => {
                let bundle = match source {
                    CodexSource::Bundled => Some(bundled.ok_or("内置 Codex 不可用。")?),
                    CodexSource::Local => None,
                };
                let exe = env::current_exe().map_err(|_| START)?;
                let cmd = helper(&exe, &backend, &mode, roots, bundle, codex_mode)?;
                let mut all = self.sessions.lock().map_err(|_| CLOSED)?;
                if all.len() >= LIMIT {
                    all.retain(|_, s| !s.done());
                }
                if all.len() >= LIMIT {
                    return Err("请先关闭一个交互终端。".into());
                }
                let id = Uuid::new_v4();
                all.insert(id, Session::start(cmd, size(cols, rows)?)?);
                return Ok(json!({"ok":true,"sessionId":id.to_string()}));
            }
            Request::Close { session_id } => {
                let mut session = self
                    .sessions
                    .lock()
                    .map_err(|_| CLOSED)?
                    .remove(&session_id)
                    .ok_or(CLOSED)?;
                session.close()?;
                return Ok(json!({"ok":true}));
            }
            Request::Read { session_id, .. }
            | Request::Write { session_id, .. }
            | Request::Resize { session_id, .. } => session_id,
        };
        let all = self.sessions.lock().map_err(|_| CLOSED)?;
        let session = all.get(&id).ok_or(CLOSED)?;
        {
            let mut output = session.output.lock().map_err(|_| CLOSED)?;
            output.last_client = Instant::now();
            if let Request::Read { cursor, .. } = request {
                return output.read(cursor);
            }
        }
        if session.done() {
            return Err(CLOSED.into());
        }
        match request {
            Request::Write { data, .. } => {
                let bytes = Zeroizing::new(STANDARD.decode(data).map_err(|_| INVALID)?);
                if bytes.len() > CHUNK {
                    return Err(INVALID.into());
                }
                session
                    .input
                    .try_send(bytes)
                    .map_err(|_| "终端输入队列已满或已断开。")?;
            }
            Request::Resize { cols, rows, .. } => {
                if let Some(resize) = &session.resize {
                    resize.try_send(size(cols, rows)?).map_err(|_| CLOSED)?;
                    return Ok(json!({"ok":true}));
                }
                session
                    .master
                    .lock()
                    .map_err(|_| CLOSED)?
                    .as_ref()
                    .ok_or(CLOSED)?
                    .resize(size(cols, rows)?)
                    .map_err(|_| CLOSED)?;
            }
            _ => return Err(INVALID.into()),
        }
        Ok(json!({"ok":true}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    #[ignore = "requires a disposable Windows desktop after the native picker test"]
    fn tauri_gui_conpty_confirmation_and_cancel() {
        // Use the actual Windows-subsystem binary. The helper's update lock
        // requires the app directory initialized by the preceding picker test.
        let gui = PathBuf::from(env::var_os("PONDS_GUI_BINARY").unwrap());
        assert!(gui.is_absolute() && gui.is_file());
        let bundle = gui.parent().unwrap().join("codex-agent/codex.exe");
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("项目 ConPTY");
        let profile = temp.path().join("empty");
        std::fs::create_dir(&project).unwrap();
        std::fs::create_dir(&profile).unwrap();
        let root = crate::project::directory(&project).unwrap();
        let mut cmd = helper(&gui, "codex", "login", vec![root], Some(&bundle), None).unwrap();
        cmd.env("HOME", temp.path());
        cmd.env("CODEX_HOME", &profile);
        let mut session = Session::start(cmd, size(160, 32).unwrap()).unwrap();
        let wait_for = |needle: &str| {
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                let bytes: Vec<u8> = session
                    .output
                    .lock()
                    .unwrap()
                    .bytes
                    .iter()
                    .copied()
                    .collect();
                let text = String::from_utf8_lossy(&bytes);
                if text.contains(needle) {
                    return text.into_owned();
                }
                assert!(
                    !session.done() && Instant::now() < deadline,
                    "Tauri helper did not display {needle:?}: {text:?}"
                );
                thread::sleep(Duration::from_millis(40));
            }
        };
        let prompt = wait_for("其他输入取消");
        assert!(
            prompt.contains("内置") && prompt.contains("yes") && prompt.contains("项目 ConPTY")
        );
        // Decline before the vendor CLI could read a profile or connect.
        session
            .input
            .try_send(Zeroizing::new(b"no\r".to_vec()))
            .unwrap();
        assert!(wait_for("按回车关闭").contains("已取消本次启动"));
        session
            .input
            .try_send(Zeroizing::new(b"\r".to_vec()))
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(15);
        while !session.done() {
            assert!(Instant::now() < deadline, "Tauri helper did not exit");
            thread::sleep(Duration::from_millis(40));
        }
        session.close().unwrap();
        assert!(session.output.lock().unwrap().exited);
        assert_eq!(std::fs::read_dir(&profile).unwrap().count(), 0);
    }

    #[test]
    fn conpty_answers_fragmented_initial_cursor_query_once() {
        let mut reader = b"\x1b[".as_slice().chain(b"6nscreen\x1b[6n".as_slice());
        let (input, rx) = mpsc::sync_channel(1);
        assert!(conpty_preamble(&mut reader, &input).is_empty());
        assert_eq!(rx.try_recv().unwrap().as_slice(), b"\x1b[1;1R");
        let mut screen = Vec::new();
        reader.read_to_end(&mut screen).unwrap();
        assert_eq!(screen, b"screen\x1b[6n");
    }

    #[test]
    fn conpty_passes_through_nonmatching_or_incomplete_preambles() {
        let (input, rx) = mpsc::sync_channel(1);
        for raw in [b"\x1b[5n".as_slice(), b"\x1b[", b"hi\x1b[6n", b""] {
            let mut reader = raw;
            let mut screen = conpty_preamble(&mut reader, &input);
            reader.read_to_end(&mut screen).unwrap();
            assert_eq!(screen, raw);
            assert!(rx.try_recv().is_err());
        }
    }

    #[test]
    fn only_explicitly_authorized_native_terminals_and_matching_presets() {
        let base = json!({
            "op":"terminal_open", "projectId":Uuid::new_v4(), "backend":"codex",
            "mode":"login", "source":"bundled", "authorized":true, "cols":100, "rows":32,
        });
        assert!(terminal_allowed(&base));
        for (field, value) in [
            ("authorized", json!(false)),
            ("projectId", json!("/tmp")),
            ("backend", json!("responses")),
            ("source", json!("custom")),
            ("mode", json!("login --yes")),
            ("codexMode", json!(null)),
            ("codexMode", json!("legacy")),
            ("codexMode", json!("full_access")),
            ("fullAccessConfirmed", json!(true)),
            ("rows", json!(0)),
            ("cols", json!(10000)),
            ("args", json!(["--yolo"])),
            ("command", json!("shell")),
            ("apiKey", json!("not-accepted")),
        ] {
            let mut request = base.clone();
            request[field] = value;
            assert!(!terminal_allowed(&request), "{field}");
        }
        let mut full = base.clone();
        full["codexMode"] = json!("full_access");
        full["fullAccessConfirmed"] = json!(true);
        assert!(terminal_allowed(&full));
        for backend in ["claude", "opencode"] {
            let mut local = base.clone();
            local["backend"] = json!(backend);
            assert!(!terminal_allowed(&local));
            local["source"] = json!("local");
            assert!(terminal_allowed(&local));
        }
    }

    #[test]
    fn byte_cursor_preserves_split_utf8_and_reports_lost_scrollback() {
        let mut output = Output::new();
        output.push(&vec![0; BUFFER + 17]);
        output.push("千".as_bytes());
        output.exited = true;
        let start = output.read(0).unwrap();
        assert_eq!(start["truncated"], true);
        assert_eq!(start["nextCursor"], CHUNK + 20);
        assert_eq!(start["exited"], false);
        let end = output.read(output.end - 2).unwrap();
        assert_eq!(end["truncated"], false);
        assert_eq!(end["data"], STANDARD.encode(&"千".as_bytes()[1..]));
        assert_eq!(end["exited"], true);
        assert!(output.read(output.end + 1).is_err());
    }
}
