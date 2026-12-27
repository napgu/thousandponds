//! Both HTTP ingress and the receiving executor validate exactly the same
//! request. The installed dispatcher additionally owns platform-only actions.
use serde_json::Value;
use thousandponds_runtime::app::browser_command_allowed;

const FULL_ACCESS_WARNING: &str = "网页请求为本次任务启用 Full Access。Codex 将能访问项目外的本机文件和网络。仅当你刚在本机核对并提交了该任务时才允许。";

// The runtime owns and validates the terminal wire protocol. Ask its parser
// about a read (no dispatch, no session) so older runtimes fail closed.
fn terminal_available() -> bool {
    browser_command_allowed(&serde_json::json!({
        "op":"terminal_read","sessionId":"00000000-0000-4000-8000-000000000001","cursor":0
    }))
}

pub fn local_confirmation(request: &Value) -> Option<&'static str> {
    // A VM opening is a separate typed request. Both parsers require a
    // valid environment ID, and execution checks the current binding again.
    if request["environmentId"].is_string()
        && matches!(request["op"].as_str(), Some("submit" | "terminal_open"))
    {
        return None;
    }
    match request["op"].as_str()? {
        "submit" if request["codexMode"] == "full_access" => Some(FULL_ACCESS_WARNING),
        "terminal_open" if request["codexMode"] == "full_access" => Some(
            "网页请求打开 Codex 终端并启用 Full Access。网页可输入命令，访问本机文件、网络和原 CLI 登录。请仅在你刚在本机核对过目录和权限时允许。",
        ),
        "terminal_open" if request["mode"] == "login" => Some(
            "网页请求操作原版 CLI。网页可以输入命令、查看输出并使用原 CLI 登录。仅在你刚在本机核对过工具、目录和账号时允许。",
        ),
        "terminal_open" => Some(
            "网页请求操作独立 API 终端。网页可以输入命令，接触你在终端中输入的密钥并查看输出。仅在你刚在本机核对过工具和目录时允许。",
        ),
        _ => None,
    }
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
        "terminal": terminal_available(),
        "fullAccess": graphical,
        "projectPicker": graphical,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sensitive_starts_require_explicit_confirmation() {
        for mode in ["login", "api"] {
            assert!(local_confirmation(&json!({"op":"terminal_open","mode":mode})).is_some());
        }
        for op in ["submit", "terminal_open"] {
            assert!(
                local_confirmation(&json!({"op":op,"codexMode":"full_access"}))
                    .unwrap()
                    .contains("Full Access")
            );
        }
        assert!(local_confirmation(&json!({"op":"terminal_write"})).is_none());
        assert!(local_confirmation(&json!({"op":"submit","codexMode":"manual"})).is_none());
    }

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
