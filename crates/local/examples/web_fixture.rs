//! Network-free executor for the browser test. The real web service, local IPC,
//! dispatcher, approvals, SQLite and worker are exercised end to end. Only the
//! vault and the model are synthetic. Never open an existing profile.
use std::{fs, path::PathBuf, sync::Arc};

use serde_json::{Value, json};
use thousandponds_core::{Lease, Store};
use thousandponds_local::{ConsoleOffer, NoLogin, run_executor};
use thousandponds_runtime::{
    app::Desktop,
    cli::CliGrants,
    credentials::{ApiKey, Vault},
    responses::TurnError,
    worker::{Job, Runtime},
};

const REFERENCE: &str = "457afde6-796b-48b9-b225-2940af2fbccb";
const SECRET: &str = "web-fixture-only-credential";
const URL: &str = "https://web.example.invalid/v1/responses";

struct Offline;

impl Vault for Offline {
    fn supported(&self) -> bool {
        true
    }
    fn save(&self, url: &str, _: &str, _: ApiKey) -> Result<String, String> {
        if url != URL {
            return Err("测试地址错误".into());
        }
        Ok(REFERENCE.into())
    }
    fn read(&self, reference: &str, url: &str, _: &str) -> Result<ApiKey, String> {
        if reference != REFERENCE || url != URL {
            return Err("测试凭证不匹配".into());
        }
        ApiKey::new(SECRET.into())
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        Err("测试凭证只读".into())
    }
}

impl Runtime for Offline {
    fn coordinate(
        &self,
        _: &thousandponds_core::Service,
        _: &ApiKey,
        _: &str,
        input: &str,
    ) -> Result<String, TurnError> {
        let doc: Value = serde_json::from_str(input)
            .map_err(|_| TurnError::Failed("invalid coordination".into()))?;
        if let Some(children) = doc["children"].as_array() {
            if children.iter().all(|c| c["status"] == "succeeded") {
                return Ok("VM SUMMARY".into());
            }
            return Err(TurnError::Failed("VM children failed".into()));
        }
        if let Some(rest) = doc["prompt"]
            .as_str()
            .and_then(|s| s.strip_prefix("VM RECURSIVE "))
        {
            return Ok(json!({"kind":"split","tasks":[{"name":"写入","prompt":format!("VM WRITE {rest}")},{"name":"检查","prompt":"VM RUN pwd"}]}).to_string());
        }
        Ok(json!({"kind":"leaf","reason":"单个测试操作"}).to_string())
    }

    // Only the remote provider is synthetic. Real guest Codex must make a
    // Responses request and return each tool call over its app-server RPC.
    fn environment_response(
        &self,
        service: &thousandponds_core::Service,
        _: &ApiKey,
        body: &Value,
    ) -> Result<String, TurnError> {
        let invalid = || TurnError::Failed("测试供应商请求不匹配".into());
        if service.url != URL || body["model"] != service.model || body.to_string().contains(SECRET)
        {
            return Err(invalid());
        }
        let input = body["input"].as_array().ok_or_else(invalid)?;
        let prompt = input
            .iter()
            .rev()
            .find(|i| i["role"] == "user")
            .and_then(|i| i["content"][0]["text"].as_str())
            .ok_or_else(invalid)?;
        let mut parts = prompt.splitn(4, ' ');
        let _ = parts.next();
        let op = parts.next().unwrap_or("");
        let path = parts.next().unwrap_or("");
        let content = parts.next().unwrap_or("");
        let text = |value: String| json!({"type":"message","role":"assistant","status":"completed","id":"msg_test","content":[{"type":"output_text","text":value,"annotations":[]}]});
        let tool = |name: &str, args: Value| json!({"type":"function_call","name":name,"arguments":args.to_string(),"status":"completed","call_id":format!("call_{}",input.len()),"id":"fc_test"});
        let last = input.last().ok_or_else(invalid)?;
        let item = if last["type"] == "function_call_output" {
            let value = last["output"]
                .as_str()
                .or_else(|| last["output"][0]["text"].as_str())
                .ok_or_else(invalid)?;
            text(if op == "WRITE" {
                // An unavailable tool also produces function_call_output.
                // Never let the fixture report a rejection as a successful write.
                if value.contains(&format!("写入 {path} ·")) {
                    "VM OK".into()
                } else {
                    "VM WRITE DENIED".into()
                }
            } else {
                format!("VM OK {value}")
            })
        } else {
            match op {
                "WRITE" => tool("project_write", json!({"path":path,"content":content})),
                "READ" => tool("project_read", json!({"path":path})),
                "RUN" => tool("project_run", json!({"command":path})),
                "WAIT" => {
                    std::thread::sleep(std::time::Duration::from_secs(8));
                    text("VM WAIT".into())
                }
                _ => text("VM OK".into()),
            }
        };
        let mut response = json!({"id":"resp_test","object":"response","created_at":0,"model":service.model,"status":"in_progress","output":[]});
        let created = json!({"type":"response.created","response":response});
        let done = json!({"type":"response.output_item.done","output_index":0,"item":item});
        response["output"] = json!([item]);
        response["status"] = json!("completed");
        let complete = json!({"type":"response.completed","response":response});
        Ok([created, done, complete]
            .iter()
            .map(|v| format!("event: {}\ndata: {v}\n\n", v["type"].as_str().unwrap()))
            .collect())
    }

    fn agent(&self, job: &Job<'_>) -> Result<Option<String>, TurnError> {
        let input = job.input()?;
        let prompt = input
            .iter()
            .rev()
            .find(|v| v["role"] == "user")
            .and_then(|v| v["content"].as_str())
            .ok_or_else(|| TurnError::Failed("测试未收到任务".into()))?;
        if prompt == "修改项目" {
            job.project_call(
                "web-write",
                "project_write",
                &json!({"path":"main.js","content":"export default 42;\n"}),
            )?;
        }
        Ok(Some(format!("离线应答：{prompt}")))
    }

    fn cli(&self, _: &Store, _: &Lease) -> Result<String, TurnError> {
        Err(TurnError::Failed("测试禁用 CLI".into()))
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = PathBuf::from(std::env::args_os().nth(1).ok_or("需要新的临时目录")?);
    fs::create_dir(&root)?;
    let dir = root.join("local-v1");
    let host = Desktop::with_runtime(
        &dir,
        NoLogin,
        Arc::new(Offline),
        Arc::new(Offline),
        CliGrants::unavailable(),
    )?;
    let reply = host.dispatch(json!({
        "op":"save_provider","id":null,"name":"离线服务","protocol":"openai",
        "url":URL,"apiKey":SECRET,"models":["test-model"],"customModels":[],
        "defaultModel":"test-model","isDefault":true
    }));
    if reply["ok"] != true {
        return Err("不能准备离线供应商".into());
    }
    // The browser test offers its synthetic projects through the real console.
    run_executor(host, &dir, &[], ConsoleOffer::Project)?;
    Ok(())
}
