use crate::{native, policy};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, atomic::AtomicBool},
};
use thousandponds_runtime::{
    app::{Autostart, Desktop, PreparedProjects},
    local_ipc,
};

pub struct NoLogin;

impl Autostart for NoLogin {
    fn enabled(&self) -> Option<bool> {
        None
    }
    fn set_enabled(&self, _: bool) -> Result<(), String> {
        Err("执行端不更改桌面登录项。".into())
    }
}

/// A path offer from the local owner. Only a separate, explicit console
/// command can replace the native prompt for one Codex terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConsoleOffer {
    Project,
    Terminal,
    FullAccessTerminal,
}

impl ConsoleOffer {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "project" => Some(Self::Project),
            "terminal-project" => Some(Self::Terminal),
            "full-access-terminal-project" => Some(Self::FullAccessTerminal),
            _ => None,
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::Project => "仅提供目录，未授予终端权限。",
            Self::Terminal => {
                "允许网页启动一次内置 Codex 终端，可能使用现有登录，未授权 Full Access。"
            }
            Self::FullAccessTerminal => {
                "已授权网页启动一次内置 Codex Full Access 终端，可能使用现有登录、项目外文件和网络。"
            }
        }
    }
}

#[derive(Default)]
struct Console {
    selection: Option<(PreparedProjects, ConsoleOffer)>,
    grant: Option<(String, ConsoleOffer)>,
}

impl Console {
    fn consume(&mut self, request: &Value) -> bool {
        let Some((id, offer)) = &self.grant else {
            return false;
        };
        if request["op"] != "terminal_open" || request["projectId"] != *id {
            return false;
        }
        // Even a mismatched start spends this offer. The native confirmation
        // remains mandatory for all other sources, clients and task requests.
        let allowed = request["backend"] == "codex"
            && request["source"] == "bundled"
            && match offer {
                ConsoleOffer::Project => false,
                ConsoleOffer::Terminal => matches!(
                    request["codexMode"].as_str(),
                    Some("manual" | "auto_review")
                ),
                ConsoleOffer::FullAccessTerminal => {
                    request["codexMode"] == "full_access" && request["fullAccessConfirmed"] == true
                }
            };
        self.grant = None;
        allowed
    }
}

struct Executor {
    host: Desktop,
    console: Mutex<Console>,
}

impl Executor {
    fn select(&self, paths: &[PathBuf], offer: ConsoleOffer) -> Result<(), String> {
        let mut console = self.console.lock().map_err(|_| "无法选择项目。")?;
        // A failed replacement must not leave an old offer or grant behind.
        *console = Console::default();
        console.selection = Some((PreparedProjects::new(paths)?, offer));
        Ok(())
    }

    fn pick(&self, previous: Option<&str>) -> Result<Option<Value>, String> {
        {
            let mut console = self.console.lock().map_err(|_| "无法选择项目。")?;
            if previous.is_none()
                && let Some((paths, offer)) = console.selection.take()
            {
                console.grant = None;
                let mut project = self.host.claim_projects(paths)?;
                if offer != ConsoleOffer::Project {
                    console.grant = project["id"].as_str().map(|id| (id.to_owned(), offer));
                    project["terminalFullAccess"] =
                        json!(offer == ConsoleOffer::FullAccessTerminal);
                }
                return Ok(Some(project));
            }
        }
        native::pick_projects()?
            .map(|paths| match previous {
                Some(id) => self.host.append_projects(id, &paths),
                None => self.host.select_projects(&paths),
            })
            .transpose()
    }

    fn dispatch(&self, request: Value) -> Value {
        if !policy::allows(&request, false) {
            return json!({"ok": false, "error": "网页端不支持此操作或参数。"});
        }
        let error = |msg: String| json!({"ok":false, "error":msg});
        if request["op"] == "pick_project" {
            return self
                .pick(request["previousProjectId"].as_str())
                .map(|project| json!({"ok":true, "project": project}))
                .unwrap_or_else(error);
        }
        if request["op"] == "start_connect" {
            return self
                .host
                .start_connect(native::open_connect)
                .unwrap_or_else(error);
        }
        if let Some(message) = policy::local_confirmation(&request)
            && !self
                .console
                .lock()
                .is_ok_and(|mut console| console.consume(&request))
        {
            match native::confirm(message) {
                Ok(true) => (),
                Ok(false) => return error("已取消本次本机授权，请核对后重试。".into()),
                Err(reason) => return error(reason),
            }
        }
        let mut reply = self.host.dispatch(request);
        if let Some(snapshot) = reply.get_mut("snapshot") {
            let graphical = native::dialogs_available();
            snapshot["webFeatures"] = policy::capabilities(false, graphical);
        }
        reply
    }
}

// Shared with the isolated offline example. No production fixture selector.
pub fn run_executor(
    host: Desktop,
    dir: &Path,
    projects: &[PathBuf],
    offer: ConsoleOffer,
) -> Result<(), String> {
    let owner = Arc::new(Executor {
        host,
        console: Mutex::default(),
    });
    if !projects.is_empty() {
        owner.select(projects, offer)?;
        eprintln!("{}", offer.message());
    }
    let stop = Arc::new(AtomicBool::new(false));
    let admin = Arc::downgrade(&owner);
    crate::console(stop.clone(), move |line| {
        if let Some((name, path)) = line.split_once(' ')
            && let Some(offer) = ConsoleOffer::parse(name)
            && Path::new(path).is_absolute()
            && let Some(exec) = admin.upgrade()
        {
            match exec.select(&[PathBuf::from(path)], offer) {
                Ok(()) => {
                    eprintln!(
                        "已选择目录。请在网页核对目录、信任和授权。{}",
                        offer.message()
                    )
                }
                Err(message) => eprintln!("{message}"),
            }
        } else {
            eprintln!("输入 project 加目录绝对路径选择一次项目，输入 quit 停止执行端。");
        }
    });
    let service = Arc::clone(&owner);
    let result = crate::run(async {
        crate::signals(stop.clone())?;
        local_ipc::serve(dir, stop, move |request| service.dispatch(request)).await
    });
    owner.host.shutdown();
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_permission_is_explicit_narrow_and_spent_once() {
        let mut request = json!({"op":"terminal_open", "projectId":"one", "backend":"codex", "source":"bundled", "codexMode":"manual"});
        let grant = |offer| Console {
            selection: None,
            grant: Some(("one".into(), offer)),
        };
        assert!(!grant(ConsoleOffer::parse("project").unwrap()).consume(&request));
        let mut console = grant(ConsoleOffer::parse("terminal-project").unwrap());
        for (key, value) in [("op", "submit"), ("projectId", "two")] {
            let mut other = request.clone();
            other[key] = json!(value);
            assert!(!console.consume(&other));
        }
        assert!(console.consume(&request));
        assert!(!console.consume(&request));
        for (key, value) in [
            ("source", "local"),
            ("backend", "claude"),
            ("codexMode", "full_access"),
        ] {
            let mut other = request.clone();
            other[key] = json!(value);
            let mut console = grant(ConsoleOffer::Terminal);
            assert!(!console.consume(&other));
            assert!(!console.consume(&request));
        }
        request["codexMode"] = json!("full_access");
        assert!(!grant(ConsoleOffer::FullAccessTerminal).consume(&request));
        request["fullAccessConfirmed"] = json!(true);
        assert!(!grant(ConsoleOffer::Terminal).consume(&request));
        let mut console = grant(ConsoleOffer::parse("full-access-terminal-project").unwrap());
        assert!(console.consume(&request));
        assert!(!console.consume(&request));
    }
}
