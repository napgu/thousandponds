//! A person operates the original CLI at a foreground terminal or owner PTY.
//! Terminal bytes are never entered into the assistant queue or task history.
use crate::{cli, project::directory};
use std::{
    env,
    ffi::OsString,
    fs,
    io::IsTerminal,
    path::{Path, PathBuf},
    process::Command,
};
use thousandponds_core::{Backend, CodexMode};
use zeroize::Zeroizing;

mod claude;
mod codex;
mod guard;
mod opencode;
mod pty;
pub(crate) use pty::Terminals;
pub(crate) use pty::terminal_allowed;
#[cfg(unix)]
mod terminal;
#[cfg(windows)]
#[path = "interactive/windows_terminal.rs"]
mod terminal;
#[cfg(windows)]
mod windows_environment;
#[cfg(windows)]
pub(crate) use terminal::Job as WindowsJob;
#[cfg(windows)]
mod windows_policy;
#[cfg(windows)]
use windows_environment::environment;
#[cfg(windows)]
pub use windows_environment::windows_helper_environment;
#[cfg(all(test, unix))]
mod tests;

/// The GUI binds its confirmed target across the terminal handoff. This
/// value never grants trust and is cleared before starting a vendor CLI.
pub const PROJECT_IDENTITY: &str = "THOUSANDPONDS_PROJECT_IDENTITY";
pub const BUNDLED_CODEX: &str = "THOUSANDPONDS_BUNDLED_CODEX";
const PTY_SETTINGS: &str = "THOUSANDPONDS_PTY_SETTINGS";
const CHANGED: &str = "项目目录已变化，请重新选择。";
const BAD_REQUEST: &str = "请明确选择交互工具、连接方式与工作目录。";
const BAD_PROFILE: &str = "无法建立本次私有配置，已停止。";

struct Api<'a> {
    root: &'a Path,
    origin: &'a str,
    token: &'a str,
    model: &'a str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Login,
    Api,
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    additional: Vec<(PathBuf, String)>,
    preset: Option<CodexMode>,
}

struct Launch {
    #[cfg(windows)]
    allow_non_admin: bool,
    bundled: bool,
    settings: Settings,
    backend: Backend,
    mode: Mode,
    executable: PathBuf,
    dir: PathBuf,
    identity: String,
}

fn safe_text(name: &str) -> bool {
    !name.chars().any(|c| {
        c.is_control()
            || matches!(c,
        '\u{061c}' | '\u{200e}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    })
}

/// Keep control characters and bidirectional overrides out of the native
/// confirmation and the terminal without excluding legal directory names.
pub fn display_directory(path: &Path) -> String {
    match path.to_str() {
        Some(text) if safe_text(text) => text.to_owned(),
        _ => format!("{path:?}"),
    }
}

fn selection(backend: &str, mode: &str) -> Result<(Backend, Mode), String> {
    let backend = match backend {
        "codex" => Backend::Codex,
        "claude" => Backend::Claude,
        "opencode" => Backend::Opencode,
        _ => return Err(BAD_REQUEST.into()),
    };
    let mode = match mode {
        "login" => Mode::Login,
        "api" => Mode::Api,
        _ => return Err(BAD_REQUEST.into()),
    };
    Ok((backend, mode))
}

#[cfg(all(windows, test))]
fn prepare(backend: &str, mode: &str, dir: &Path) -> Result<Launch, String> {
    prepare_with(backend, mode, dir, None, Settings::default())
}

fn prepare_with(
    backend: &str,
    mode: &str,
    dir: &Path,
    bundled: Option<&Path>,
    settings: Settings,
) -> Result<Launch, String> {
    let (backend, mode) = selection(backend, mode)?;
    let (dir, identity) = directory(dir)?;
    crate::project::check_cwd(&dir)?;
    if backend != Backend::Codex
        && (!settings.additional.is_empty() || settings.preset.is_some() || bundled.is_some())
    {
        return Err("仅 Codex 支持额外工作目录、内置来源及 Codex 权限设置。".into());
    }
    let executable = if let Some(binary) = bundled {
        cli::verify_bundled(binary).map_err(|e| e.to_string())?;
        binary.to_owned()
    } else {
        cli::verified_native(backend).map_err(|e| e.to_string())?
    };
    Ok(Launch {
        #[cfg(windows)]
        allow_non_admin: false,
        bundled: bundled.is_some(),
        settings,
        backend,
        mode,
        dir,
        identity,
        executable,
    })
}

/// Cheap state is never treated as authority. The terminal process checks again.
pub fn check(backend: &str, mode: &str, dir: &Path, identity: &str) -> Result<(), String> {
    check_with_bundle(backend, mode, dir, identity, None)
}

pub fn check_with_bundle(
    backend: &str,
    mode: &str,
    dir: &Path,
    identity: &str,
    bundled: Option<&Path>,
) -> Result<(), String> {
    prepare_with(backend, mode, dir, bundled, Settings::default())?.check_target(dir, identity)
}

pub(crate) fn agent_command(binary: &Path, root: &Path) -> Result<Command, String> {
    let work = root.join("work");
    fs::create_dir(&work).map_err(|_| BAD_PROFILE)?;
    private_codex_command(binary, root)
}

pub(crate) fn private_codex_command(binary: &Path, root: &Path) -> Result<Command, String> {
    let work = root.join("work");
    codex::check_policy(&work)?;
    let mut cmd = Command::new(binary);
    environment(&mut cmd, Some(root), |_| None)?;
    cmd.current_dir(work).env("CODEX_HOME", root.join("config"));
    Ok(cmd)
}

#[cfg(unix)]
pub(crate) const PROFILE_PREFIX: &str = "thousandponds-tui-";

pub(crate) fn profile() -> Result<tempfile::TempDir, String> {
    // Do not allow a caller's TMPDIR to put API state inside a repository.
    #[cfg(windows)]
    let root = crate::windows_storage::private_temp()?;
    #[cfg(unix)]
    let root = tempfile::Builder::new()
        .prefix(PROFILE_PREFIX)
        .permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700))
        .tempdir_in("/tmp")
        .map_err(|_| BAD_PROFILE)?;
    for name in ["home", "tmp", "config", "state", "data", "cache", "runtime"] {
        fs::create_dir(root.path().join(name)).map_err(|_| BAD_PROFILE)?;
    }
    Ok(root)
}

#[cfg(unix)]
fn local_path(value: &Path) -> bool {
    value.is_absolute()
        && value.to_str().is_some_and(safe_text)
        && !value
            .components()
            .any(|part| part == std::path::Component::ParentDir)
}

// Copy only terminal conventions and native profile locations. Do not forward the
// desktop environment wholesale, especially provider secrets, proxy or preload flags.
#[cfg(unix)]
fn environment(
    cmd: &mut Command,
    root: Option<&Path>,
    get: impl Fn(&str) -> Option<OsString>,
) -> Result<(), String> {
    cmd.env_clear();
    for name in ["TERM", "COLORTERM", "LANG", "LC_ALL", "LC_CTYPE", "TZ"] {
        if let Some(value) = get(name).filter(|v| v.to_str().is_some_and(safe_text)) {
            cmd.env(name, value);
        }
    }
    const SYSTEM_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";
    cmd.env("PATH", SYSTEM_PATH);
    if let Some(root) = root {
        for (name, sub) in [
            ("HOME", "home"),
            ("TMPDIR", "tmp"),
            ("XDG_CONFIG_HOME", "config"),
            ("XDG_STATE_HOME", "state"),
            ("XDG_DATA_HOME", "data"),
            ("XDG_CACHE_HOME", "cache"),
            ("XDG_RUNTIME_DIR", "runtime"),
        ] {
            cmd.env(name, root.join(sub));
        }
    } else {
        let home = get("HOME").ok_or("无法确定日常用户目录。")?;
        if !local_path(Path::new(&home)) || !Path::new(&home).is_dir() {
            return Err("日常用户目录不可用。".into());
        }
        cmd.env("HOME", home);
        for name in [
            "CODEX_HOME",
            "CLAUDE_CONFIG_DIR",
            "OPENCODE_CONFIG_DIR",
            "OPENCODE_CONFIG",
            "OPENCODE_DB",
            "XDG_CONFIG_HOME",
            "XDG_STATE_HOME",
            "XDG_DATA_HOME",
            "XDG_CACHE_HOME",
            "XDG_RUNTIME_DIR",
            "TMPDIR",
        ] {
            if let Some(path) = get(name) {
                if !local_path(Path::new(&path)) {
                    return Err("原生配置路径无效，未切换到其他目录。".into());
                }
                cmd.env(name, path);
            }
        }
        for name in [
            "USER",
            "LOGNAME",
            "DISPLAY",
            "WAYLAND_DISPLAY",
            "XAUTHORITY",
        ] {
            if let Some(value) = get(name).filter(|v| v.to_str().is_some_and(safe_text)) {
                cmd.env(name, value);
            }
        }
        if let Some(paths) = get("PATH") {
            let dirs: Vec<_> = env::split_paths(&paths).filter(|d| local_path(d)).collect();
            if !dirs.is_empty() {
                cmd.env("PATH", env::join_paths(dirs).map_err(|_| BAD_REQUEST)?);
            }
        }
    }
    Ok(())
}

impl Launch {
    fn check_target(&self, expected: &Path, identity: &str) -> Result<(), String> {
        if self.dir != expected || self.identity != identity {
            return Err(CHANGED.into());
        }
        crate::project::check_cwd(&self.dir)?;
        for (additional, id) in &self.settings.additional {
            if directory(additional)? != (additional.clone(), id.clone()) {
                return Err(CHANGED.into());
            }
            crate::project::check_cwd(additional)?;
        }
        Ok(())
    }

    fn command(&self, api: Option<&Api<'_>>) -> Result<Command, String> {
        if api.is_some() != (self.mode == Mode::Api) {
            return Err(BAD_REQUEST.into());
        }
        let mut cmd = Command::new(&self.executable);
        cmd.current_dir(&self.dir);
        environment(&mut cmd, api.map(|a| a.root), |name| {
            if (name == "CODEX_HOME" && self.backend != Backend::Codex)
                || (name == "CLAUDE_CONFIG_DIR" && self.backend != Backend::Claude)
                || (name.starts_with("OPENCODE_") && self.backend != Backend::Opencode)
            {
                None
            } else {
                env::var_os(name)
            }
        })?;
        match self.backend {
            Backend::Codex => {
                codex::configure(&mut cmd, &self.dir, api, &self.settings)?;
                #[cfg(windows)]
                codex::windows_workspace(
                    &mut cmd,
                    self.settings.preset,
                    api.is_some(),
                    self.allow_non_admin && windows_policy::codex(),
                );
            }
            Backend::Claude => claude::configure(&mut cmd, &self.dir, api)?,
            Backend::Opencode => opencode::configure(&mut cmd, &self.dir, api)?,
            Backend::Responses => return Err(BAD_REQUEST.into()),
        }
        Ok(cmd)
    }

    fn run(
        &self,
        tty: &terminal::Terminal,
        connection: Option<(&Path, &str, guard::Guard)>,
    ) -> Result<(), String> {
        let api = connection.as_ref().map(|(root, model, guard)| Api {
            root,
            model,
            origin: &guard.origin,
            token: &guard.token,
        });
        let cmd = self.command(api.as_ref())?;
        // On Windows retain the read-only executable and companion handles
        // until the foreground process and its descendants have exited.
        let _verified_files = if self.bundled {
            cli::verify_bundled(&self.executable).map_err(|e| e.to_string())?
        } else {
            #[cfg(windows)]
            {
                cli::verify_native(&self.executable, self.backend).map_err(|e| e.to_string())?
            }
            #[cfg(unix)]
            {
                cli::verify_native(&self.executable, self.backend).map_err(|e| e.to_string())?;
                Vec::new()
            }
        };
        let (target, identity) = directory(&self.dir)?;
        self.check_target(&target, &identity)?;
        tty.run(
            cmd,
            self.backend,
            &self.executable,
            connection.map(|(_, _, guard)| guard),
        )
    }

    fn confirm(&mut self, tty: &terminal::Terminal) -> Result<(), String> {
        #[cfg(windows)]
        if self.backend == Backend::Codex && self.settings.preset != Some(CodexMode::FullAccess) {
            if windows_policy::codex() {
                self.allow_non_admin = tty.confirm_workspace()?;
                return Ok(());
            }
            eprintln!(
                "检测到系统配置或无法核实策略。沿用原版沙箱设置。若工作区只读或无法添加目录，请向管理员确认 Windows 沙箱策略。"
            );
        }
        tty.confirm()
    }

    fn interact(&mut self, tty: &terminal::Terminal) -> Result<(), String> {
        eprintln!(
            "千潭阁 · {}\n工作目录  {}",
            self.backend.as_str(),
            display_directory(&self.dir)
        );
        eprintln!(
            "仅限本人获授权的可信项目。原版工具可能读取其他文件、运行项目配置、向服务方发送代码并产生多次费用。请在原版界面逐项核对权限。"
        );
        if self.backend == Backend::Codex {
            eprintln!("Codex 来源  {}", if self.bundled { "内置" } else { "本机" });
            for (path, _) in &self.settings.additional {
                eprintln!("附加工作目录  {}", display_directory(path));
            }
            eprintln!(
                "本次初始权限  {}",
                match self.settings.preset.unwrap_or(CodexMode::AutoReview) {
                    CodexMode::AutoReview => "工作区读写，自动审核",
                    CodexMode::Manual => "工作区读写，由本人审批额外权限",
                    CodexMode::FullAccess =>
                        "Full Access，取消 Codex 文件和网络沙箱及操作审批，仍受系统权限约束",
                    CodexMode::Legacy => return Err(BAD_REQUEST.into()),
                }
            );
        }
        if self.mode == Mode::Login {
            eprintln!(
                "保留登录态 · 不注入 API 凭据。请在原版 CLI 检查实际账号与计费方式，已有配置和插件可能生效。"
            );
            self.confirm(tty)?;
            return self.run(tty, None);
        }
        let suffix = match self.backend {
            Backend::Codex => "/v1/responses",
            Backend::Claude => "/v1/messages",
            Backend::Opencode => "/v1/chat/completions",
            _ => return Err(BAD_REQUEST.into()),
        };
        eprintln!(
            "独立 API · 仅用于获准自行选用服务的非受管环境。新建临时配置，不注销日常账号。按指定接口计费，不回退到订阅。"
        );
        eprintln!("请输入可信服务的完整 HTTPS 地址，结尾应为 {suffix}。请勿在地址中填写密钥。");
        let url = tty.read("推理 URL  ", false)?;
        guard::validate_url(self.backend, &url)?;
        let model = tty.read("准确的模型 ID  ", false)?;
        if !cli::valid_model(&model) {
            return Err(
                "模型 ID 只支持 1 至 128 位字母、数字、点、下划线和短横线，以字母或数字开头。"
                    .into(),
            );
        }
        eprintln!(
            "请核对本次服务  {}\n模型  {}\n确认即表示此环境不受组织管理，且允许向该地址发送本次开发内容和 API Key。",
            url.as_str(),
            model.as_str()
        );
        if self.backend == Backend::Claude {
            eprintln!(
                "Claude Code 首次可能询问是否使用临时口令，显示的后缀与真实 Key 不同。请亲自选择，如要求另行登录请退出。"
            );
        }
        self.confirm(tty)?;
        let key: Zeroizing<String> = tty.read("本次 API Key（隐藏输入）  ", true)?;
        let profile = profile()?;
        let guard = guard::Guard::start(self.backend, url, &model, key)?;
        let result = self.run(tty, Some((profile.path(), &model, guard)));
        profile
            .close()
            .map_err(|_| "本次临时目录清理失败，请检查本机临时文件。")?;
        result
    }
}

/// Entry point for the terminal child, before Tauri, single-instance, database or worker setup.
/// Only non-secret tool/mode/path arguments are accepted. Never accept piped confirmations.
pub fn terminal_main(args: Vec<OsString>) -> i32 {
    let pty = env::var_os(PTY_SETTINGS);
    #[cfg(windows)]
    if terminal::prepare_console(pty.is_some()).is_err() {
        return 2;
    }
    if !std::io::stdin().is_terminal()
        || !std::io::stdout().is_terminal()
        || !std::io::stderr().is_terminal()
    {
        return 2;
    }
    let Ok(tty) = terminal::Terminal::open() else {
        eprintln!("需要可信的本机前台终端。");
        return 2;
    };
    let result = (|| {
        let [backend, mode, dir] = args.as_slice() else {
            return Err(BAD_REQUEST.into());
        };
        let settings = match pty {
            Some(data) => {
                serde_json::from_str(data.to_str().ok_or(BAD_REQUEST)?).map_err(|_| BAD_REQUEST)?
            }
            None => Settings::default(),
        };
        let bundled = env::var_os(BUNDLED_CODEX).map(PathBuf::from);
        let mut launch = prepare_with(
            backend.to_str().ok_or(BAD_REQUEST)?,
            mode.to_str().ok_or(BAD_REQUEST)?,
            Path::new(dir),
            bundled.as_deref(),
            settings,
        )?;
        // A direct --native-tui launch still requires foreground consent and
        // cannot create or modify a stored trust entry.
        if let Some(identity) = env::var_os(PROJECT_IDENTITY) {
            launch.check_target(Path::new(dir), identity.to_str().ok_or(CHANGED)?)?;
        }
        launch.interact(&tty)
    })();
    match result {
        Ok(()) => 0,
        Err(message) => {
            eprintln!("千潭阁 · {message}");
            let _ = tty.read("按回车关闭。", false);
            1
        }
    }
}

#[cfg(target_os = "macos")]
fn effective_user() -> Result<String, String> {
    const MANAGED: &str = "无法确认本机用户的受管配置。";
    // Match OpenCode's ConfigHost.userName(). USER and HOME are unsuitable
    // for locating an effective user's managed preferences.
    let mut entry = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut result = std::ptr::null_mut();
    let mut buf = [0u8; 16 * 1024];
    // SAFETY: getpwuid_r writes to caller-owned storage and returns the
    // initialized passwd pointer on success. Copy the name before buf drops.
    let name = unsafe {
        if libc::getpwuid_r(
            libc::geteuid(),
            entry.as_mut_ptr(),
            buf.as_mut_ptr().cast(),
            buf.len(),
            &mut result,
        ) != 0
            || result.is_null()
            || (*result).pw_name.is_null()
        {
            return Err(MANAGED.into());
        }
        std::ffi::CStr::from_ptr((*result).pw_name)
            .to_str()
            .map_err(|_| MANAGED)?
    };
    if name.contains('/') || matches!(name, "" | "." | "..") {
        return Err(MANAGED.into());
    }
    Ok(name.to_owned())
}
