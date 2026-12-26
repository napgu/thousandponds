use serde_json::{Value, json};
use std::{
    env,
    io::{self, IsTerminal, Write},
    path::PathBuf,
    process::ExitCode,
};
use thousandponds_local::{ConsoleOffer, NoLogin, data_dir, run_executor};
use thousandponds_runtime::app::Desktop;

const HELP: &str =
    "thousandponds-executor [--version] [--data-dir 绝对路径] [--project 绝对路径]... [--add-provider]
默认使用原千潭阁 local-v1，先退出原桌面后台。图形会话请直接在网页选择项目和配置供应商。
--project 只提供目录，不授权启动终端。无头运行可改用 --terminal-project 明确授权一次内置 Codex 终端（手动审批或自动审核）。
--full-access-terminal-project 只授权一次内置 Codex Full Access 终端，可访问项目外文件和网络。多目录需重复同一种选项。
两种终端授权都可能使用原有登录，替代本机弹窗。仅限本人可信会话使用。运行后可去掉 -- 输入同名命令和目录。
--add-provider 在本机终端录入新供应商和单个模型，密钥只保存到系统凭证库。
运行后输入 project 加目录绝对路径选择下一次项目，输入 quit 或按 Ctrl+C 停止。";

fn add_provider(host: &Desktop) -> Result<(), String> {
    const ERR: &str = "请在本机交互终端中录入供应商。";
    if !io::stdin().is_terminal() || !io::stderr().is_terminal() {
        return Err(ERR.into());
    }
    let field = |label: &str| -> Result<String, String> {
        eprint!("{label} > ");
        io::stderr().flush().map_err(|_| ERR)?;
        let mut value = String::new();
        io::stdin().read_line(&mut value).map_err(|_| ERR)?;
        let value = value.trim();
        if value.is_empty() || value.chars().any(char::is_control) {
            return Err("已取消录入，请提供有效值。".into());
        }
        Ok(value.into())
    };
    let name = field("供应商名称")?;
    let protocol = field("协议（openai、openai_chat 或 claude）")?;
    let url = field("HTTPS 服务地址")?;
    let model = field("模型 ID")?;
    let key = rpassword::prompt_password("API Key（不回显） > ").map_err(|_| ERR)?;
    let mut request = json!({
        "op":"save_provider", "id":null, "name":name, "protocol":protocol, "url":url,
        "models":[], "customModels":[model], "defaultModel":model, "isDefault":false
    });
    // Move the string into the owner request. Do not put credentials in args,
    // environment variables, logs, or the web protocol.
    request["apiKey"] = Value::String(key);
    let result = host.dispatch(request);
    if result["ok"] != true {
        return Err(result["error"].as_str().unwrap_or("未保存供应商。").into());
    }
    eprintln!("已保存供应商，可在网页绑定助手。");
    Ok(())
}

fn start() -> Result<(), String> {
    let mut args = env::args_os().skip(1);
    let mut projects = Vec::new();
    let mut offer = None;
    let mut dir = None;
    let mut add = false;
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--data-dir") if dir.is_none() => {
                dir = Some(PathBuf::from(args.next().ok_or(HELP)?))
            }
            Some(name) if name.starts_with("--") && ConsoleOffer::parse(&name[2..]).is_some() => {
                let next = ConsoleOffer::parse(&name[2..]);
                if offer.is_some() && offer != next {
                    return Err(HELP.into());
                }
                offer = next;
                let path = PathBuf::from(args.next().ok_or(HELP)?);
                if !path.is_absolute() {
                    return Err(HELP.into());
                }
                projects.push(path);
            }
            Some("--add-provider") if !add => add = true,
            Some("--version") => {
                println!(concat!(
                    "ThousandPonds-Local/",
                    env!("PONDS_BUILD_ID"),
                    "/executor"
                ));
                return Ok(());
            }
            Some("--help" | "-h") => {
                println!("{HELP}");
                return Ok(());
            }
            _ => return Err(HELP.into()),
        }
    }
    let dir = data_dir(dir)?;
    let executable = env::current_exe().map_err(|_| "无法定位本机执行端。")?;
    let resources = executable.parent().ok_or("无法定位内置引擎。")?;
    #[cfg(target_os = "linux")]
    eprintln!(
        "Linux 模型凭证需要 libsecret-tools、可用的用户 D-Bus 会话和已解锁的 Secret Service。"
    );
    let host = Desktop::open(&dir, NoLogin, resources)?;
    if add {
        add_provider(&host)?;
    }
    eprintln!("千潭阁执行端已打开本机数据。输入 quit 或按 Ctrl+C 停止。");
    run_executor(
        host,
        &dir,
        &projects,
        offer.unwrap_or(ConsoleOffer::Project),
    )
}

fn main() -> ExitCode {
    // A PTY child must never reopen the owner's database, start another
    // executor or parse the vendor's arguments as local service options.
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--native-tui")) {
        return ExitCode::from(thousandponds_runtime::interactive::terminal_main(
            env::args_os().skip(2).collect(),
        ) as u8);
    }
    match start() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
