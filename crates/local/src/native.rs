//! Local-only prompts for the standalone executor. The browser never names a
//! directory, an executable, or a URL. Resolving and trusting a picker result
//! remains the runtime's responsibility.
use std::{
    path::PathBuf,
    sync::{Mutex, mpsc},
    time::Duration,
};

#[cfg(target_os = "linux")]
#[path = "native/linux.rs"]
mod platform;
#[cfg(windows)]
#[path = "native/windows.rs"]
mod platform;

const NO_DESKTOP: &str = "请从本机图形桌面启动执行端，再重新操作。";
const TIMEOUT: &str = "本机确认已超时，请回到网页重新发起。";
const INVALID: &str = "无法识别所选目录，请重新选择。";
const BUSY: &str = "请先在本机完成或取消上一个对话框。";

// Do not accept a late response after the 60 s local IPC deadline. A stale
// modal must also keep a newer request from appearing over the first prompt.
fn prompt<T: Send + 'static>(
    show: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    static ACTIVE: Mutex<()> = Mutex::new(());
    // A Windows modal runs its own event loop. Isolate it from Tokio so
    // even an unanswered dialog cannot block shutdown of the executor.
    let (send, receive) = mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("local-dialog".into())
        .spawn(move || {
            let result = match ACTIVE.try_lock() {
                Ok(_guard) => show(),
                Err(_) => Err(BUSY.into()),
            };
            let _ = send.send(result);
        })
        .map_err(|_| NO_DESKTOP)?;
    receive
        .recv_timeout(Duration::from_secs(50))
        .map_err(|e| match e {
            mpsc::RecvTimeoutError::Timeout => TIMEOUT,
            mpsc::RecvTimeoutError::Disconnected => NO_DESKTOP,
        })?
}

/// Best-effort preflight for capability hints. Recheck at each operation.
pub fn dialogs_available() -> bool {
    platform::available()
}

pub fn pick_projects() -> Result<Option<Vec<PathBuf>>, String> {
    prompt(|| {
        let paths = platform::pick()?;
        if let Some(paths) = &paths
            && (paths.is_empty() || paths.iter().any(|p| !p.is_absolute()))
        {
            return Err(INVALID.into());
        }
        Ok(paths)
    })
}

/// Use an executor-authored message only. Never pass credentials or prompts.
pub fn confirm(message: &str) -> Result<bool, String> {
    if message.trim().is_empty() || message.contains('\0') {
        return Err("本机确认内容无效，请重新发起。".into());
    }
    let message = message.to_owned();
    prompt(move || platform::confirm(&message))
}

/// Callback for Desktop::start_connect. Match its fixed, encoded destination
/// and loopback redirect. No general-purpose opener is exposed to IPC.
pub fn open_connect(url: &str) -> bool {
    connect_url(url) && platform::open(url)
}

fn connect_url(url: &str) -> bool {
    let Some(query) = url.strip_prefix(concat!(
        "https://ai.water555.com/connect/authorize?id=thousandponds&name=%E5%8D%83%E6%BD%AD%E9%98%81",
        "&redirect_uri=http%3A%2F%2F127.0.0.1%3A"
    )) else { return false };
    let Some((port, rest)) = query.split_once("%2Fconnect%2F") else {
        return false;
    };
    let Some((redirect, rest)) = rest.split_once("&state=") else {
        return false;
    };
    let Some((state, challenge)) = rest.split_once("&code_challenge=") else {
        return false;
    };
    port.parse::<u16>()
        .is_ok_and(|n| n > 0 && n.to_string() == port)
        && [redirect, state, challenge].into_iter().all(|token| {
            token.len() == 43
                && token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
}

#[cfg(not(any(target_os = "linux", windows)))]
mod platform {
    use super::*;
    pub(super) fn available() -> bool {
        false
    }
    pub(super) fn pick() -> Result<Option<Vec<PathBuf>>, String> {
        Err(NO_DESKTOP.into())
    }
    pub(super) fn confirm(_: &str) -> Result<bool, String> {
        Err(NO_DESKTOP.into())
    }
    pub(super) fn open(_: &str) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connect_is_only_the_exact_native_flow() {
        let token = format!("{}-_", "A".repeat(41));
        let url = format!(
            "https://ai.water555.com/connect/authorize?id=thousandponds&name=%E5%8D%83%E6%BD%AD%E9%98%81&redirect_uri=http%3A%2F%2F127.0.0.1%3A49152%2Fconnect%2F{token}&state={token}&code_challenge={token}"
        );
        assert!(connect_url(&url));
        for invalid in [
            url.replace("ai.water555.com", "ai.water555.com.invalid"),
            url.replace("https:", "file:"),
            url.replace("127.0.0.1", "localhost"),
            url.replace("49152", "65536"),
            url.replace("thousandponds", "another"),
            url.replace(&token, "short"),
            format!("{url}&state=test"),
            format!("{url}#extra"),
        ] {
            assert!(!connect_url(&invalid));
        }
    }

    #[test]
    fn invalid_messages_cannot_open_a_dialog() {
        assert!(confirm("  ").is_err());
        assert!(confirm("a\0b").is_err());
    }

    #[test]
    fn one_local_confirmation_at_a_time() {
        prompt(|| {
            assert_eq!(prompt(|| Ok(())).unwrap_err(), BUSY);
            Ok(())
        })
        .unwrap();
    }
}
