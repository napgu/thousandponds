//! Owner-only VM lifecycle. Web requests name a UUID, never a host path,
//! command, socket, image, download URL or mount. A running VM is leased via
//! Arc, so a terminal, transfer or executing job also pins its generation.
mod install;
mod machine;
#[cfg(all(test, target_arch = "x86_64", any(target_os = "linux", windows)))]
mod tests;
mod transfer;

use machine::Machine;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use thousandponds_core::{CodexSource, Environment as Config, Store};
use uuid::Uuid;

const UNAVAILABLE: &str = "专属环境未运行或已中断。请先启动环境，未切换到本机。";
const INVALID: &str = "环境标识、配额或确认不正确。";
const BUSY: &str = "请先完成或取消任务、关闭终端并等待环境操作完成。";
const STORAGE: &str = "无法核对专属环境的私有目录或数据盘，请检查权限与备份。";

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Request {
    #[serde(rename = "prepare_environment_image")]
    PrepareImage { confirmed: bool },
    #[serde(rename = "cancel_environment_image")]
    CancelImage {},
    #[serde(rename = "create_environment")]
    Create {
        assistant_id: String,
        accelerator: String,
        cpus: u32,
        memory_mib: u32,
        disk_gib: u32,
        template: String,
        confirmed: bool,
        #[serde(default)]
        trusted_test: bool,
    },
    #[serde(rename = "configure_environment")]
    Configure {
        environment_id: String,
        accelerator: String,
        cpus: u32,
        memory_mib: u32,
        confirmed: bool,
        #[serde(default)]
        trusted_test: bool,
    },
    #[serde(rename = "start_environment")]
    Start { environment_id: String },
    #[serde(rename = "stop_environment")]
    Stop { environment_id: String },
    #[serde(rename = "delete_environment")]
    Delete {
        environment_id: String,
        confirm_id: String,
    },
    #[serde(rename = "import_environment_project")]
    ImportProject {
        environment_id: String,
        path: String,
        files: Value,
        authorized: bool,
    },
    #[serde(rename = "export_environment_project")]
    ExportProject {
        environment_id: String,
        path: String,
        authorized: bool,
    },
    #[serde(rename = "import_environment")]
    Import {
        environment_id: String,
        path: String,
        content: String,
        authorized: bool,
    },
    #[serde(rename = "export_environment")]
    Export {
        environment_id: String,
        path: String,
        authorized: bool,
    },
}

pub(crate) struct Guest {
    machine: Machine,
    source: Option<CodexSource>,
    workspace: Mutex<WorkspaceUsers>,
}

// In the guest, the owner's interactive Codex, shell and reviewed commands
// share UID 1000. Do not expose a live interactive model relay to unrelated
// processes with that same identity. Each task app-server has its own UID.
#[derive(Default)]
struct WorkspaceUsers {
    owners: HashMap<Uuid, bool>,
}
impl WorkspaceUsers {
    fn check(&self, kind: &str) -> Result<(), String> {
        match kind {
            "agent" => Ok(()),
            "codex" if self.owners.is_empty() => Ok(()),
            "shell" | "run" if !self.owners.values().any(|exclusive| *exclusive) => Ok(()),
            "codex" | "shell" | "run" => Err(
                "交互式 Codex 需独占环境中的工作区账户，请先结束该环境的其他终端或项目命令。"
                    .into(),
            ),
            _ => Err(INVALID.into()),
        }
    }
}

// Only a successful open creates a lease. Normal paths must report cleanup
// errors. The guard also closes a session if setup or its worker unwinds.
pub(crate) struct GuestSession {
    guest: Arc<Guest>,
    id: Uuid,
    closed: OnceLock<Result<(), String>>,
}

impl GuestSession {
    pub fn call(&self, mut request: Value) -> Result<Value, String> {
        if self.closed.get().is_some() {
            return Err(UNAVAILABLE.into());
        }
        request["session"] = json!(self.id);
        self.guest.call(request)
    }

    pub fn close(&self) -> Result<(), String> {
        self.closed
            .get_or_init(|| {
                let result = self.guest.machine.close(self.id);
                self.guest
                    .workspace
                    .lock()
                    .map_err(|_| UNAVAILABLE)?
                    .owners
                    .remove(&self.id);
                result
            })
            .clone()
    }
}

impl Drop for GuestSession {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

impl Guest {
    pub fn open(self: &Arc<Self>, mut request: Value) -> Result<(GuestSession, Value), String> {
        let id = Uuid::new_v4();
        request["op"] = json!("open");
        request["session"] = json!(id);
        let mut users = self.workspace.lock().map_err(|_| UNAVAILABLE)?;
        let kind = request["kind"].as_str().ok_or(INVALID)?;
        users.check(kind)?;
        let shared_uid = kind != "agent";
        let exclusive = kind == "codex";
        let info = self.call(request)?;
        if shared_uid {
            users.owners.insert(id, exclusive);
        }
        Ok((
            GuestSession {
                guest: self.clone(),
                id,
                closed: OnceLock::new(),
            },
            info,
        ))
    }

    pub fn call(&self, request: Value) -> Result<Value, String> {
        let seconds = match request["op"].as_str() {
            Some("import_tree" | "export_tree") => 40,
            _ => 30,
        };
        self.machine.call(request, Duration::from_secs(seconds))
    }
    pub fn running(&self) -> bool {
        self.machine.running()
    }
    pub fn verify(&self, source: CodexSource) -> Result<(), String> {
        if !self.running() {
            return Err(UNAVAILABLE.into());
        }
        if self.source != Some(source) {
            return Err("环境缺少所选来源的 Linux Codex，请核对模板、来源并重启环境。".into());
        }
        Ok(())
    }
}

enum State {
    Starting(u32),
    Stopping(u32),
    Running(Arc<Guest>, u32),
    Failed(String),
}

#[derive(Default)]
pub(crate) struct Manager {
    path: OnceLock<PathBuf>,
    states: Arc<Mutex<HashMap<String, State>>>,
    // Serialize binding and configuration changes, never guest transfers or shutdown.
    changes: Mutex<()>,
    installer: Arc<install::Installer>,
}

fn private(path: &Path, new: bool) -> Result<(), String> {
    if new {
        let mut b = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            b.mode(0o700);
        }
        b.create(path).map_err(|_| STORAGE)?;
    }
    let meta = path.symlink_metadata().map_err(|_| STORAGE)?;
    if !meta.is_dir() {
        return Err(STORAGE.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() } {
            return Err(STORAGE.into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(STORAGE.into());
        }
        crate::windows_storage::ensure_private(path)?;
    }
    Ok(())
}

fn platform_ok(accel: &str) -> bool {
    cfg!(target_arch = "x86_64")
        && ((cfg!(target_os = "linux") && matches!(accel, "kvm" | "tcg"))
            || (cfg!(windows) && matches!(accel, "whpx" | "tcg")))
}

impl Manager {
    // Do not hold a capacity reservation or installation lock forever after
    // a crash. Keep any unfinished lease pinned to its original generation.
    fn states(&self) -> Result<std::sync::MutexGuard<'_, HashMap<String, State>>, String> {
        let mut all = self.states.lock().map_err(|_| UNAVAILABLE)?;
        for state in all.values_mut() {
            if let State::Running(g, _) = state
                && Arc::strong_count(g) == 1
                && !g.running()
            {
                *state =
                    State::Failed("QEMU 意外退出。请检查内存和磁盘，重启后核对工作区。".into());
            }
        }
        Ok(all)
    }

    pub fn init(&self, dir: &Path) -> Result<(), String> {
        self.path
            .set(
                dir.canonicalize()
                    .map_err(|_| STORAGE)?
                    .join("environments-v1"),
            )
            .map_err(|_| STORAGE.into())
    }

    fn dir(&self, id: &str, new: bool) -> Result<PathBuf, String> {
        let root = self.path.get().ok_or(STORAGE)?;
        if !Uuid::parse_str(id).is_ok_and(|u| !u.is_nil() && u.to_string() == id) {
            return Err(INVALID.into());
        }
        private(root, new && !root.try_exists().map_err(|_| STORAGE)?)?;
        let dir = root.join(id);
        private(&dir, new)?;
        Ok(dir)
    }

    pub fn guest(&self, id: &str) -> Result<Arc<Guest>, String> {
        match self.states.lock().map_err(|_| UNAVAILABLE)?.get(id) {
            Some(State::Running(g, _)) if g.running() => Ok(g.clone()),
            _ => Err(UNAVAILABLE.into()),
        }
    }

    pub fn snapshot(&self, db: &Store, view: &mut Value) -> Result<(), String> {
        let configs = db.environments().map_err(|e| e.to_string())?;
        let all = self.states()?;
        let mut items = Vec::new();
        for config in configs {
            let mut item = json!(config);
            item["state"] = match all.get(&config.id) {
                None => json!("stopped"),
                Some(State::Starting(_)) => json!("starting"),
                Some(State::Stopping(_)) => json!("stopping"),
                Some(State::Failed(message)) => {
                    item["error"] = json!(message);
                    json!("error")
                }
                Some(State::Running(g, _)) if g.running() => {
                    item["pid"] = json!(g.machine.pid());
                    if let Some((cpu, rss)) = g.machine.usage() {
                        item["cpuMs"] = json!(cpu);
                        item["residentMib"] = json!(rss);
                    }
                    item["codexSource"] = json!(g.source);
                    json!("running")
                }
                Some(State::Running(..)) => {
                    item["error"] = json!("QEMU 意外退出。请检查内存和磁盘，重启后核对工作区。");
                    json!("error")
                }
            };
            items.push(item);
        }
        drop(all);
        view["environments"] = Value::Array(items);
        view["environmentHost"] = self.diagnose()?;
        Ok(())
    }

    pub fn active(&self) -> bool {
        self.installer.active()
            || self.states().map_or(true, |all| {
                all.values().any(|s| !matches!(s, State::Failed(_)))
            })
    }
    pub fn shutdown(&self) {
        self.installer.cancel();
        if let Ok(mut all) = self.states.lock() {
            for (_, state) in all.drain() {
                if let State::Running(g, _) = state {
                    let _ = g.machine.stop();
                }
            }
        }
    }

    pub fn handle(&self, req: Request, db: &Store, bundle: Option<&Path>) -> Result<Value, String> {
        use Request::*;
        let _guard = if matches!(
            &req,
            Create { .. } | Start { .. } | Configure { .. } | Delete { .. } | PrepareImage { .. }
        ) {
            Some(self.changes.lock().map_err(|_| BUSY)?)
        } else {
            None
        };
        let id = match &req {
            PrepareImage { confirmed: true } => return self.prepare().map(|()| json!({"ok":true})),
            PrepareImage { confirmed: false } => return Err(INVALID.into()),
            CancelImage {} => {
                self.installer.cancel();
                return Ok(json!({"ok":true}));
            }
            Create { .. } => None,
            Configure { environment_id, .. }
            | Start { environment_id }
            | Stop { environment_id }
            | Delete { environment_id, .. }
            | ImportProject { environment_id, .. }
            | ExportProject { environment_id, .. }
            | Import { environment_id, .. }
            | Export { environment_id, .. } => Some(environment_id),
        };
        let configs = db.environments().map_err(|e| e.to_string())?;
        let Some(id) = id else {
            let Create {
                assistant_id,
                accelerator,
                cpus,
                memory_mib,
                disk_gib,
                template,
                confirmed,
                trusted_test,
            } = req
            else {
                unreachable!()
            };
            if !confirmed
                || !platform_ok(&accelerator)
                || (accelerator == "tcg") != trusted_test
                || !(1..=4).contains(&cpus)
                || !(1024..=4096).contains(&memory_mib)
                || !(1..=32).contains(&disk_gib)
                || !matches!(template.as_str(), "debian13" | "debian13-shell")
            {
                return Err(INVALID.into());
            }
            let id = Uuid::new_v4().to_string();
            let dir = self.dir(&id, true)?;
            let config = Config {
                id: id.clone(),
                assistant_id,
                accelerator,
                cpus,
                memory_mib,
                disk_gib,
                template,
            };
            if let Err(e) = db.bind_environment(&config) {
                let _ = fs::remove_dir(dir);
                return Err(e.to_string());
            }
            return Ok(json!({"ok":true,"id":id}));
        };
        let id = id.clone();
        let config = configs.into_iter().find(|c| c.id == id).ok_or(INVALID)?;
        match req {
            Configure {
                accelerator,
                cpus,
                memory_mib,
                confirmed: true,
                trusted_test,
                ..
            } if platform_ok(&accelerator)
                && (accelerator == "tcg") == trusted_test
                && (1..=4).contains(&cpus)
                && (1024..=4096).contains(&memory_mib) =>
            {
                let mut states = self.states()?;
                if matches!(
                    states.get(&id),
                    Some(State::Running(..) | State::Starting(_) | State::Stopping(_))
                ) {
                    return Err(BUSY.into());
                }
                db.configure_environment(&id, &accelerator, cpus, memory_mib)
                    .map_err(|e| e.to_string())?;
                states.remove(&id);
            }
            Start { .. } => self.start(config, db, bundle)?,
            Stop { .. } => self.stop(&id, db)?,
            Delete { confirm_id, .. } => {
                if id != confirm_id {
                    return Err(INVALID.into());
                }
                let mut states = self.states()?;
                if matches!(
                    states.get(&id),
                    Some(State::Running(..) | State::Starting(_) | State::Stopping(_))
                ) {
                    return Err(BUSY.into());
                }
                let dir = self.dir(&id, false)?;
                // Move aside first. An interrupted delete leaves a *missing*
                // directory and a closed binding, never an empty replacement.
                let tomb = dir.with_file_name(format!("removed-{}", Uuid::new_v4()));
                fs::rename(&dir, &tomb).map_err(|_| STORAGE)?;
                if let Err(e) = db.unbind_environment(&id, &config.assistant_id) {
                    fs::rename(&tomb, &dir).map_err(|_| STORAGE)?;
                    return Err(e.to_string());
                }
                states.remove(&id);
                fs::remove_dir_all(&tomb).map_err(|_|"已解除绑定，但磁盘文件清理失败，请检查 environments-v1 下的 removed 目录。")?;
            }
            ImportProject {
                path,
                files,
                authorized: true,
                ..
            } => {
                let guest = self.guest(&id)?;
                return transfer::import(&guest, &path, files);
            }
            ExportProject {
                path,
                authorized: true,
                ..
            } => {
                let guest = self.guest(&id)?;
                return transfer::export(&guest, &path);
            }
            Import {
                path,
                content,
                authorized: true,
                ..
            } if content.len() <= 32768 && !content.contains('\0') => {
                check_path(&path)?;
                self.guest(&id)?
                    .call(json!({"op":"put","path":path,"content":content,"before":null}))?;
            }
            Export {
                path,
                authorized: true,
                ..
            } => {
                check_path(&path)?;
                let content = self.guest(&id)?.call(json!({"op":"read","path":path}))?;
                let text = content
                    .as_str()
                    .filter(|t| t.len() <= 65536 && !t.contains('\0'))
                    .ok_or("文件不存在或不是支持的文本。")?;
                return Ok(json!({"ok":true,"content":text}));
            }
            _ => return Err(INVALID.into()),
        }
        Ok(json!({"ok":true}))
    }

    fn stop(&self, id: &str, db: &Store) -> Result<(), String> {
        // Reserve capacity while this one disk is syncing. Other guests
        // remain accessible, but no new caller can lease this generation.
        let (guest, memory) = {
            let mut states = self.states()?;
            let Some(state) = states.get_mut(id) else {
                return Ok(());
            };
            match state {
                State::Running(g, memory) => {
                    if Arc::strong_count(g) > 1
                        || db.environment_busy(id).map_err(|e| e.to_string())?
                    {
                        return Err(BUSY.into());
                    }
                    let result = (g.clone(), *memory);
                    *state = State::Stopping(*memory);
                    result
                }
                State::Starting(_) | State::Stopping(_) => return Err(BUSY.into()),
                State::Failed(_) => {
                    states.remove(id);
                    return Ok(());
                }
            }
        };
        let result = guest.machine.stop();
        let mut states = self.states()?;
        if let Some(state @ State::Stopping(_)) = states.get_mut(id) {
            if let Err(error) = &result {
                *state = if guest.running() {
                    State::Running(guest, memory)
                } else {
                    State::Failed(error.clone())
                };
            } else {
                states.remove(id);
            }
        }
        result
    }

    fn start(&self, c: Config, db: &Store, bundle: Option<&Path>) -> Result<(), String> {
        if !platform_ok(&c.accelerator) {
            return Err("当前平台不支持此环境的加速器，未切换后端。".into());
        }
        let dir = self.dir(&c.id, false)?;
        let source = if c.template == "debian13" {
            Some(db.codex_source().map_err(|e| e.to_string())?)
        } else {
            None
        };
        let image = self.image()?;
        let binary = match source {
            None => None,
            Some(CodexSource::Bundled) if cfg!(windows) => Some(image.join("codex")),
            Some(CodexSource::Bundled) => bundle
                .map(Path::to_owned)
                .or_else(|| std::env::var_os("THOUSANDPONDS_VM_BUNDLED_CODEX").map(PathBuf::from))
                .or_else(|| Some(image.join("codex"))),
            Some(CodexSource::Local) => {
                std::env::var_os("THOUSANDPONDS_VM_LOCAL_CODEX").map(PathBuf::from)
            }
        };
        let states = self.states.clone();
        let installer = self.installer.clone();
        let id = c.id.clone();
        let mut all = self.states()?;
        if let Some(State::Running(g, _)) = all.get(&id) {
            if g.running() || Arc::strong_count(g) > 1 {
                return Err(BUSY.into());
            }
            all.remove(&id);
        }
        if matches!(all.get(&id), Some(State::Starting(_) | State::Stopping(_))) {
            return Err(BUSY.into());
        }
        let reservations: Vec<_> = all
            .values()
            .filter_map(|s| match s {
                State::Running(_, mem) | State::Starting(mem) | State::Stopping(mem) => Some(*mem),
                _ => None,
            })
            .collect();
        if reservations.len() >= 2 || reservations.iter().sum::<u32>() + c.memory_mib > 6144 {
            return Err("同时最多运行两个环境，合计内存上限 6144 MiB。请先停止其他环境。".into());
        }
        all.insert(id.clone(), State::Starting(c.memory_mib));
        let spawn = std::thread::Builder::new()
            .name("pond-boot".into())
            .spawn(move || {
                let launch = || {
                    let fresh = !dir
                        .join("workspace.raw")
                        .try_exists()
                        .map_err(|_| STORAGE)?;
                    if fresh && dir.join("initialized").try_exists().map_err(|_| STORAGE)? {
                        return Err(STORAGE.into());
                    }
                    let machine = Machine::start(&dir, &c, fresh, binary.as_deref(), &image)?;
                    if !dir.join("initialized").try_exists().map_err(|_| STORAGE)? {
                        fs::File::create_new(dir.join("initialized")).map_err(|_| STORAGE)?;
                    }
                    Ok(Guest {
                        machine,
                        source,
                        workspace: Mutex::default(),
                    })
                };
                let result = launch();
                if result.is_err() {
                    installer.reset_hint();
                }
                if let Ok(mut all) = states.lock()
                    && let Some(state @ State::Starting(_)) = all.get_mut(&c.id)
                {
                    *state = match result {
                        Ok(g) => State::Running(Arc::new(g), c.memory_mib),
                        Err(message) => State::Failed(message),
                    };
                }
            });
        if spawn.is_err() {
            all.remove(&id);
            return Err(UNAVAILABLE.into());
        }
        Ok(())
    }
}

pub(crate) fn check_path(path: &str) -> Result<(), String> {
    if path.len() > 512
        || path.contains(['\\', ':'])
        || path.chars().any(char::is_control)
        || path.split('/').any(|s| matches!(s, "" | "." | ".."))
    {
        return Err("请选择 /workspace 中的相对文件路径。".into());
    }
    Ok(())
}
