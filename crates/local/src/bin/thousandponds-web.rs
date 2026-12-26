use std::{env, path::PathBuf, process::ExitCode};
use thousandponds_local::{data_dir, run, web::serve};

const HELP: &str = "thousandponds-web [--version] [--data-dir 执行端数据目录绝对路径] [--port 端口]
只监听 127.0.0.1，默认随机端口。用本机浏览器打开终端显示的一次性链接。
输入 open 获取新链接，输入 quit 或按 Ctrl+C 退出网页服务。执行端单独停止。";
fn start() -> Result<(), String> {
    let mut args = env::args_os().skip(1);
    let mut dir = None;
    let mut port = None;
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--data-dir") if dir.is_none() => {
                dir = Some(PathBuf::from(args.next().ok_or(HELP)?))
            }
            Some("--port") if port.is_none() => {
                port = Some(
                    args.next()
                        .ok_or(HELP)?
                        .to_str()
                        .ok_or(HELP)?
                        .parse()
                        .map_err(|_| HELP)?,
                );
            }
            Some("--version") => {
                println!(concat!(
                    "ThousandPonds-Local/",
                    env!("PONDS_BUILD_ID"),
                    "/web"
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
    run(serve(port.unwrap_or_default(), data_dir(dir)?, false))
}

fn main() -> ExitCode {
    match start() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
