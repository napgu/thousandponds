use super::*;
use std::{
    env, fs,
    os::unix::fs::MetadataExt,
    process::{Command, Stdio},
};

const ZENITY: &str = "/usr/bin/zenity";
const ERROR: &str = "无法打开本机对话框，请在图形桌面安装系统 zenity 并重新操作。";

fn check(path: &str) -> Result<(), String> {
    if !["DISPLAY", "WAYLAND_DISPLAY"]
        .into_iter()
        .any(|name| env::var_os(name).is_some_and(|value| !value.is_empty()))
    {
        return Err(NO_DESKTOP.into());
    }
    if !fs::symlink_metadata(path).is_ok_and(|f| {
        f.is_file() && f.uid() == 0 && f.mode() & 0o022 == 0 && f.mode() & 0o111 != 0
    }) {
        return Err(ERROR.into());
    }
    Ok(())
}

pub(super) fn available() -> bool {
    check(ZENITY).is_ok()
}

fn tool(path: &str) -> Result<Command, String> {
    check(path)?;
    let mut cmd = Command::new(path);
    cmd.current_dir("/")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    for key in [
        "HOME",
        "LANG",
        "LC_ALL",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XAUTHORITY",
        "XDG_RUNTIME_DIR",
        "XDG_CURRENT_DESKTOP",
        "XDG_DATA_HOME",
        "XDG_CONFIG_HOME",
        "DBUS_SESSION_BUS_ADDRESS",
    ] {
        if let Some(value) = env::var_os(key) {
            cmd.env(key, value);
        }
    }
    Ok(cmd)
}

fn dialog(mut cmd: Command) -> Result<Option<Vec<u8>>, String> {
    let result = cmd.arg("--timeout=45").output().map_err(|_| ERROR)?;
    match result.status.code() {
        Some(0) => Ok(Some(result.stdout)),
        Some(1) => Ok(None),
        Some(5) => Err(TIMEOUT.into()),
        _ => Err(ERROR.into()),
    }
}

pub(super) fn pick() -> Result<Option<Vec<PathBuf>>, String> {
    let mut cmd = tool(ZENITY)?;
    // One directory per prompt: no delimiter can safely split arbitrary
    // Unix filenames. Add more with the browser's append operation.
    cmd.args([
        "--file-selection",
        "--directory",
        "--title=千潭阁 · 选择项目目录",
    ]);
    dialog(cmd)?
        .map(|output| directory(&output).map(|p| vec![p]))
        .transpose()
}

fn directory(output: &[u8]) -> Result<PathBuf, String> {
    let encoded = output.strip_suffix(b"\n").ok_or(INVALID)?;
    let path = std::str::from_utf8(encoded).map_err(|_| INVALID)?;
    if path.contains(char::is_control) || !std::path::Path::new(path).is_absolute() {
        return Err(INVALID.into());
    }
    Ok(path.into())
}

pub(super) fn confirm(message: &str) -> Result<bool, String> {
    let mut cmd = tool(ZENITY)?;
    cmd.args([
        "--question",
        "--default-cancel",
        "--no-markup",
        "--title=千潭阁 · 本机确认",
        "--width=470",
        "--ok-label=允许本次操作",
        "--cancel-label=取消",
        "--text",
        message,
    ]);
    Ok(dialog(cmd)?.is_some())
}

pub(super) fn open(url: &str) -> bool {
    tool("/usr/bin/gio").is_ok_and(|mut cmd| {
        cmd.args(["open", url])
            .stdout(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    })
}

#[cfg(test)]
#[test]
fn keep_the_exact_selected_directory() {
    assert_eq!(
        directory("/tmp/项目 | 名称 \n".as_bytes()).unwrap(),
        PathBuf::from("/tmp/项目 | 名称 ")
    );
    for invalid in [
        b"relative\n".as_slice(),
        b"/tmp/a\n/tmp/b\n",
        b"/tmp/\xff\n",
        b"/tmp/a\0\n",
        b"/tmp/missing-newline",
    ] {
        assert!(directory(invalid).is_err());
    }
}
