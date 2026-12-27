//! Self-contained image preparation for installed launchers. Only the local
//! owner can authorize this fixed recipe. No host shell, environment, package
//! scripts, arbitrary download URLs or guest-provided paths are accepted.
use super::{Manager, STORAGE, machine, private};
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use uuid::Uuid;

const PYTHON: &str = "需要受信任的系统 Python 3.10 或更高版本及完整标准库。请核对安装说明。";
const FAILED: &str = "镜像准备失败。请检查剩余空间、系统时间与证书，以及 Debian 和 npm 官方站点的访问。未通过校验的文件不会启用。";
const BUSY: &str = "已有镜像准备任务，请稍候。";
const EXTERNAL: &str = "执行端已指定独立镜像目录，不能从网页替换。";
const CANCELLED: &str = "镜像准备已取消。";
const VARIABLE: &str = "THOUSANDPONDS_VM_IMAGE";

macro_rules! recipe {
    ($($path:literal),+) => {
        &[$(($path, include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../", $path)).as_slice())),+]
    };
}

const SOURCES: &[(&str, &[u8])] = recipe!(
    "scripts/pond_vm/build.py",
    "scripts/pond_vm/debian.json",
    "scripts/pond_vm/image.json",
    "scripts/pond_vm/agent.py",
    "scripts/pond_vm/child.py",
    "scripts/pond_vm/init",
    "scripts/codex.json",
    "scripts/prepare_codex.py",
    "desktop/src-tauri/codex-agent/LICENSE",
    "desktop/src-tauri/codex-agent/NOTICE",
    "desktop/src-tauri/codex-agent/RATATUI-LICENSE"
);

fn stage(root: &Path) -> Result<(), String> {
    for (name, bytes) in SOURCES {
        let path = root.join(name);
        fs::create_dir_all(path.parent().ok_or(STORAGE)?).map_err(|_| STORAGE)?;
        fs::write(path, bytes).map_err(|_| STORAGE)?;
    }
    Ok(())
}

fn python() -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt;
        let path = fs::canonicalize("/usr/bin/python3").ok()?;
        let info = fs::metadata(&path).ok()?;
        // A user namespace may map the entire system tree to the overflow
        // uid. Trust only a direct sibling with the system directory's
        // owner, never an interpreter or directory owned by the caller.
        let system = fs::metadata("/usr/bin").ok()?;
        if path.parent() == Some(Path::new("/usr/bin"))
            && info.is_file()
            && system.mode() & 0o022 == 0
            && system.uid() != unsafe { libc::geteuid() }
            && info.uid() == system.uid()
            && info.mode() & 0o6022 == 0
        {
            return Some(path);
        }
    }
    #[cfg(windows)]
    {
        let dirs = [
            crate::windows_storage::local_app_data()
                .ok()
                .map(|p| p.join("Programs/Python")),
            env::var_os("ProgramFiles").map(PathBuf::from),
        ];
        for dir in dirs.into_iter().flatten() {
            for minor in (10..=14).rev() {
                let path = dir.join(format!("Python3{minor}")).join("python.exe");
                if crate::windows_storage::local_path(&path) && path.is_file() {
                    return Some(path);
                }
            }
        }
    }
    None
}

fn proxy(value: &str) -> Option<String> {
    let url = reqwest::Url::parse(value).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.host().is_some()
        && !value.contains(['@', '\\'])
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none())
    .then(|| url.origin().ascii_serialization())
}

// This allowlist applies only to the owner-approved, host-side package
// fetcher. Neither QEMU nor any guest receives proxy or certificate settings.
fn network(cmd: &mut Command) {
    if let Some(value) = env::var("https_proxy")
        .or_else(|_| env::var("HTTPS_PROXY"))
        .ok()
        .and_then(|s| proxy(&s))
    {
        cmd.env("HTTPS_PROXY", value);
    }
    #[cfg(target_os = "linux")]
    if let Some(path) = env::var_os("SSL_CERT_FILE").map(PathBuf::from)
        && path.is_absolute()
        && path.is_file()
    {
        cmd.env("SSL_CERT_FILE", path);
    }
}

#[derive(Default)]
struct Status {
    running: bool,
    error: Option<String>,
}

#[derive(Default)]
pub(super) struct Installer {
    probe: machine::Probe,
    cancel: AtomicBool,
    status: Mutex<Status>,
}

impl Manager {
    pub(super) fn image(&self) -> Result<PathBuf, String> {
        if let Some(root) = env::var_os(VARIABLE) {
            return Ok(PathBuf::from(root));
        }
        // Update to a new digest pair without modifying previous images.
        use aws_lc_rs::digest;
        let mut hash = digest::Context::new(&digest::SHA256);
        for (name, bytes) in SOURCES {
            if name.ends_with("/image.json") || name.ends_with("/codex.json") {
                hash.update(bytes);
            }
        }
        let id: String = hash
            .finish()
            .as_ref()
            .iter()
            .take(12)
            .map(|b| format!("{b:02x}"))
            .collect();
        Ok(self.path.get().ok_or(STORAGE)?.join(format!("guest-{id}")))
    }

    pub(super) fn diagnose(&self) -> Result<Value, String> {
        let mut view = machine::diagnose(&self.image()?, &self.installer.probe);
        let state = self.installer.status.lock().map_err(|_| BUSY)?;
        view["python"] = json!(python().is_some());
        view["preparation"] = if env::var_os(VARIABLE).is_some() {
            json!("external")
        } else if state.running {
            if self.installer.cancel.load(Ordering::Acquire) {
                json!("cancelling")
            } else {
                json!("preparing")
            }
        } else if let Some(message) = &state.error {
            view["preparationError"] = json!(message);
            json!("error")
        } else if view["image"] == true {
            json!("ready")
        } else {
            json!("idle")
        };
        Ok(view)
    }

    pub(super) fn prepare(&self) -> Result<(), String> {
        if !super::platform_ok("tcg") {
            return Err("当前系统不支持专属环境。".into());
        }
        if env::var_os(VARIABLE).is_some() {
            return Err(EXTERNAL.into());
        }
        let destination = self.image()?;
        let parent = self.path.get().ok_or(STORAGE)?;
        private(parent, !parent.try_exists().map_err(|_| STORAGE)?)?;
        let program = python().ok_or(PYTHON)?;
        let setup = self.installer.clone();
        let mut state = self.installer.status.lock().map_err(|_| BUSY)?;
        if state.running {
            return Err(BUSY.into());
        }
        setup.cancel.store(false, Ordering::Release);
        state.running = true;
        state.error = None;
        let job = std::thread::Builder::new()
            .name("pond-prepare".into())
            .spawn(move || {
                let result = setup.build(&program, &destination);
                setup.probe.reset();
                if let Ok(mut state) = setup.status.lock() {
                    state.running = false;
                    state.error = result.err();
                }
            });
        if job.is_err() {
            state.running = false;
            return Err("无法启动镜像准备线程。".into());
        }
        Ok(())
    }
}

impl Installer {
    pub(super) fn reset_hint(&self) {
        self.probe.reset();
    }

    pub(super) fn active(&self) -> bool {
        self.status.lock().map_or(true, |state| state.running)
    }

    pub(super) fn cancel(&self) {
        if self.active() {
            self.cancel.store(true, Ordering::Release);
        }
    }

    fn build(&self, program: &Path, dest: &Path) -> Result<(), String> {
        let parent = dest.parent().ok_or(STORAGE)?;
        if dest.try_exists().map_err(|_| STORAGE)? {
            private(dest, false)?;
            if machine::verify_install(dest).is_ok() {
                return Ok(());
            }
        }
        let work = tempfile::Builder::new()
            .prefix(".prepare-")
            .tempdir_in(parent)
            .map_err(|_| STORAGE)?;
        let root = work.path();
        stage(root)?;
        let out = root.join("verified");
        let mut cmd = Command::new(program);
        cmd.current_dir(root).env_clear()
            .env("TMP", root).env("TEMP",root).env("TMPDIR",root)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
            .args(["-ISB", "-c", "import sys,runpy; sys.exit(42) if sys.version_info < (3,10) else runpy.run_path('scripts/pond_vm/build.py',run_name='__main__')",
                "--output", "verified", "--cache", "cache", "--codex"]);
        network(&mut cmd);
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::process::CommandExt;
            let parent_pid = std::process::id() as i32;
            // SAFETY: Only async-signal-safe system calls after fork.
            unsafe {
                cmd.pre_exec(move || {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0
                        || libc::getppid() != parent_pid
                        || libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
                    {
                        return Err(std::io::Error::last_os_error());
                    }
                    libc::umask(0o077);
                    Ok(())
                });
            }
        }
        #[cfg(windows)]
        let job = crate::interactive::WindowsJob::new()?;
        #[cfg(windows)]
        let mut process = job
            .spawn_with_flags(
                cmd.env("SystemRoot", env::var_os("SystemRoot").ok_or(PYTHON)?),
                windows_sys::Win32::System::Threading::CREATE_NO_WINDOW,
            )
            .map_err(|_| PYTHON)?;
        #[cfg(not(windows))]
        let mut process = cmd.spawn().map_err(|_| PYTHON)?;
        let deadline = Instant::now() + Duration::from_secs(900);
        loop {
            let status = process.try_wait();
            if self.cancel.load(Ordering::Acquire) || Instant::now() > deadline || status.is_err() {
                let _ = process.kill();
                let _ = process.wait();
                return Err(if self.cancel.load(Ordering::Acquire) {
                    CANCELLED
                } else {
                    FAILED
                }
                .into());
            }
            if let Ok(Some(exit)) = status {
                if exit.code() == Some(42) {
                    return Err(PYTHON.into());
                }
                if !exit.success() {
                    return Err(FAILED.into());
                }
                break;
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        private(&out, false)?;
        machine::verify_install(&out)?;
        if self.cancel.load(Ordering::Acquire) {
            return Err(CANCELLED.into());
        }
        if dest.try_exists().map_err(|_| STORAGE)? {
            private(dest, false)?;
            let old = parent.join(format!("invalid-{}", Uuid::new_v4()));
            fs::rename(dest, &old).map_err(|_| STORAGE)?;
            if fs::rename(&out, dest).is_err() {
                let _ = fs::rename(&old, dest);
                return Err(STORAGE.into());
            }
        } else {
            fs::rename(&out, dest).map_err(|_| STORAGE)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preparation_ignores_proxy_credentials_and_user_paths() {
        assert_eq!(
            proxy("http://proxy.example.invalid:8080/").as_deref(),
            Some("http://proxy.example.invalid:8080")
        );
        for s in [
            "http://user:secret@example.invalid",
            "file:///tmp/proxy",
            "https://proxy.invalid/?token=x",
            "https://proxy.invalid/path",
            "https://proxy.invalid/#token",
        ] {
            assert_eq!(proxy(s), None);
        }
    }
    #[test]
    fn staged_recipe_is_self_contained_and_refuses_a_fake_result() {
        let root = tempfile::tempdir().unwrap();
        stage(root.path()).unwrap();
        for (name, bytes) in SOURCES {
            assert_eq!(fs::read(root.path().join(name)).unwrap(), *bytes);
        }
        fs::write(root.path().join("initrd"), "incorrect").unwrap();
        assert!(machine::verify_install(root.path()).is_err());
    }
}
