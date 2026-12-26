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

struct Executor {
    host: Desktop,
    // Optional compatibility offer from the local console. The primary
    // entry point has the operating system supply paths at selection time.
    selection: Mutex<Option<PreparedProjects>>,
}

impl Executor {
    fn select(&self, paths: &[PathBuf]) -> Result<(), String> {
        let mut selected = self.selection.lock().map_err(|_| "无法选择项目。")?;
        // A failed replacement must not leave the old offer waiting for pickup.
        *selected = None;
        *selected = Some(PreparedProjects::new(paths)?);
        Ok(())
    }

    fn pick(&self, previous: Option<&str>) -> Result<Option<Value>, String> {
        if previous.is_none()
            && let Some(paths) = self.selection.lock().map_err(|_| "无法选择项目。")?.take()
        {
            return self.host.claim_projects(paths).map(Some);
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
        if policy::full_access(&request) {
            match native::confirm(policy::FULL_ACCESS_WARNING) {
                Ok(true) => (),
                Ok(false) => return error("已取消本次 Full Access，未提交任务。".into()),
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
pub fn run_executor(host: Desktop, dir: &Path, projects: &[PathBuf]) -> Result<(), String> {
    let owner = Arc::new(Executor {
        host,
        selection: Mutex::new(None),
    });
    if !projects.is_empty() {
        owner.select(projects)?;
    }
    let stop = Arc::new(AtomicBool::new(false));
    let admin = Arc::downgrade(&owner);
    crate::console(stop.clone(), move |line| {
        if let Some(path) = line.strip_prefix("project ")
            && Path::new(path).is_absolute()
            && let Some(exec) = admin.upgrade()
        {
            match exec.select(&[PathBuf::from(path)]) {
                Ok(()) => {
                    eprintln!("已选择目录，请在网页核对实际路径和信任状态。发送任务时需另行授权。")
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
