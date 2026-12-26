//! Both HTTP ingress and the receiving executor validate exactly the same
//! request. The installed dispatcher additionally owns platform-only actions.
use serde_json::Value;
use thousandponds_runtime::app::browser_command_allowed;

pub const FULL_ACCESS_WARNING: &str = "网页请求为本次任务启用 Full Access。Codex 将能访问项目外的本机文件和网络。仅当你刚在本机核对并提交了该任务时才允许。";

pub fn full_access(request: &Value) -> bool {
    request["op"] == "submit" && request["codexMode"] == "full_access"
}

pub fn allows(request: &Value, installed: bool) -> bool {
    let Some(fields) = request.as_object() else {
        return false;
    };
    let op = request["op"].as_str().unwrap_or_default();
    match op {
        "start_connect" => fields.len() == 1,
        "set_autostart" => installed && browser_command_allowed(request),
        "linux_credential_status" | "install_linux_credentials" | "activate_linux_credentials" => {
            installed && cfg!(target_os = "linux") && fields.len() == 1
        }
        "update_status" | "check_update" | "open_releases" => installed && fields.len() == 1,
        "install_update" | "set_update_channel" => {
            installed
                && matches!(request["channel"].as_str(), Some("preview" | "stable"))
                && if op == "install_update" {
                    fields.len() == 4
                        && request["authorized"] == true
                        && request["version"]
                            .as_str()
                            .is_some_and(|s| !s.is_empty() && s.len() <= 96)
                } else {
                    fields.len() == 2
                }
        }
        "open_interactive" => {
            installed
                && fields.len() == 4
                && request["authorized"] == true
                && matches!(request["mode"].as_str(), Some("api" | "login"))
                && matches!(
                    request["backend"].as_str(),
                    Some("codex" | "claude" | "opencode")
                )
        }
        _ => browser_command_allowed(request),
    }
}

pub fn capabilities(installed: bool, graphical: bool) -> Value {
    serde_json::json!({
        "installed": installed,
        "nativeTerminal": installed,
        "terminal": false,
        "fullAccess": graphical,
        "projectPicker": graphical,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn platform_bridge_is_not_a_general_purpose_proxy() {
        for mut arg in [
            json!({"op":"set_autostart","enabled":true}),
            json!({"op":"install_update","version":"0.1.2","channel":"preview","authorized":true}),
            json!({"op":"open_releases"}),
            json!({"op":"open_interactive","backend":"codex","mode":"api","authorized":true}),
        ] {
            assert!(allows(&arg, true));
            assert!(!allows(&arg, false));
            arg["url"] = json!("file:///tmp");
            assert!(!allows(&arg, true));
        }
        for arg in [
            json!({"op":"start_connect","url":"https://example.org"}),
            json!({"op":"open_interactive","backend":"shell","mode":"api","authorized":true}),
            json!({"op":"open_interactive","backend":"claude","mode":"api","authorized":false}),
            json!({"op":"pick_project","previousProjectId":"selection","path":"/"}),
            json!({"op":"install_update","version":"1","channel":"preview","authorized":false}),
            json!({"op":"get_api_key"}),
        ] {
            assert!(!allows(&arg, true));
        }
    }
}
