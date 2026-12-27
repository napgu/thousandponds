#[path = "web/assets.rs"]
mod assets;
#[path = "web/session.rs"]
mod session;

use crate::{console, policy, signals};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Bytes, Incoming},
    header::{AUTHORIZATION, CONTENT_TYPE, HOST, ORIGIN},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::{Value, json};
use session::Sessions;
use std::{
    convert::Infallible,
    net::Ipv4Addr,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use thousandponds_runtime::local_ipc;
use tokio::{net::TcpListener, task::JoinSet, time::timeout};

const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'";
const BODY_LIMIT: usize = 2 * 1024 * 1024;
const MAX_CLIENTS: usize = 32;
type Reply = Response<Full<Bytes>>;

struct Web {
    host: String,
    origin: String,
    dir: PathBuf,
    installed: bool,
    sessions: Mutex<Sessions>,
}

fn respond(status: StatusCode, mime: &str, body: impl Into<Bytes>) -> Reply {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, mime)
        .header("Cache-Control", "no-store")
        .header("Content-Security-Policy", CSP)
        .header("X-Content-Type-Options", "nosniff")
        .header("X-Frame-Options", "DENY")
        .header("Cross-Origin-Resource-Policy", "same-origin")
        .header("Cross-Origin-Opener-Policy", "same-origin")
        .header("Referrer-Policy", "no-referrer")
        .body(Full::new(body.into()))
        .unwrap()
}

// xterm inserts its own styles. Permit only styles explicitly stamped by the
// renderer with this document's random nonce. Scripts remain same-origin.
fn document(mime: &str, bytes: &[u8]) -> Reply {
    let mut random = [0; 24];
    if getrandom::fill(&mut random).is_err() {
        return denied(StatusCode::INTERNAL_SERVER_ERROR);
    }
    let nonce: String = random.iter().map(|n| format!("{n:02x}")).collect();
    let html = String::from_utf8_lossy(bytes).replacen(
        "<script ",
        &format!(r#"<script nonce="{nonce}" "#),
        1,
    );
    let csp = CSP.replace(
        "style-src 'self'",
        &format!("style-src 'self' 'nonce-{nonce}'"),
    );
    let mut response = respond(StatusCode::OK, mime, html);
    response
        .headers_mut()
        .insert("Content-Security-Policy", csp.parse().unwrap());
    response
}

fn json_reply(status: StatusCode, value: Value) -> Reply {
    respond(status, "application/json", value.to_string())
}

fn denied(status: StatusCode) -> Reply {
    json_reply(
        status,
        json!({"ok":false,"error":"此请求未获授权或参数无效。"}),
    )
}

impl Web {
    fn open(&self) -> Result<(), String> {
        let ticket = self.sessions.lock().unwrap().issue()?;
        use std::io::Write;
        let mut output = std::io::stdout().lock();
        writeln!(output, "{}/#ticket={ticket}", self.origin)
            .and_then(|_| output.flush())
            .map_err(|_| "无法发送一次性链接。".into())
    }

    fn trusted<B>(&self, req: &Request<B>) -> bool {
        let headers = req.headers();
        // Reject absolute-form targets, multiple/conflicting headers, aliases
        // and alternate ports, including for the static navigation.
        req.uri().authority().is_none()
            && req.uri().scheme().is_none()
            && req.uri().query().is_none()
            && headers.get_all(HOST).iter().count() == 1
            && headers[HOST] == self.host
            && headers.get_all(ORIGIN).iter().count() <= 1
            && headers
                .get(ORIGIN)
                .is_none_or(|origin| origin == self.origin.as_str())
            && (req.method() == Method::GET
                || (req.method() == Method::POST
                    && headers.contains_key(ORIGIN)
                    && headers
                        .get_all("sec-fetch-site")
                        .iter()
                        .all(|v| v == "same-origin")
                    && headers.get_all(CONTENT_TYPE).iter().count() == 1
                    && headers[CONTENT_TYPE] == "application/json"
                    && headers.get_all(AUTHORIZATION).iter().count() <= 1))
    }

    async fn handle(&self, request: Request<Incoming>) -> Reply {
        use StatusCode as S;
        if !self.trusted(&request) {
            return denied(S::FORBIDDEN);
        }
        if request.method() == Method::GET {
            return match assets::get(request.uri().path()) {
                Some((mime, bytes)) if mime.starts_with("text/html") => document(mime, bytes),
                Some((mime, bytes)) => respond(S::OK, mime, bytes),
                None => denied(S::NOT_FOUND),
            };
        }
        let (head, incoming) = request.into_parts();
        let route = head.uri.path();
        let login = route == "/api/v1/session";
        if !matches!(
            route,
            "/api/v1/session" | "/api/v1/commands" | "/api/v1/logout"
        ) {
            return denied(S::NOT_FOUND);
        }
        let authorized = || {
            head.headers
                .get(AUTHORIZATION)
                .and_then(|value| value.to_str().ok())
                .is_some_and(|value| self.sessions.lock().unwrap().authorized(value))
        };
        if !login && !authorized() {
            return denied(S::UNAUTHORIZED);
        }
        let max = if route == "/api/v1/commands" {
            BODY_LIMIT
        } else {
            256
        };
        let body = match timeout(
            Duration::from_secs(5),
            Limited::new(incoming, max).collect(),
        )
        .await
        {
            Ok(Ok(body)) => body.to_bytes(),
            Ok(Err(_)) => return denied(S::PAYLOAD_TOO_LARGE),
            Err(_) => return denied(S::REQUEST_TIMEOUT),
        };
        if login {
            let Ok(Value::Object(fields)) = serde_json::from_slice(&body) else {
                return denied(S::BAD_REQUEST);
            };
            let Some(ticket) = fields
                .get("ticket")
                .and_then(Value::as_str)
                .filter(|_| fields.len() == 1)
            else {
                return denied(S::BAD_REQUEST);
            };
            return match self.sessions.lock().unwrap().exchange(ticket) {
                Some(token) => json_reply(S::OK, json!({"token":token})),
                None => denied(S::UNAUTHORIZED),
            };
        }
        // A slow upload may have overlapped logout or session replacement.
        if !authorized() {
            return denied(S::UNAUTHORIZED);
        }
        let Ok(value) = serde_json::from_slice::<Value>(&body) else {
            return denied(S::BAD_REQUEST);
        };
        if route == "/api/v1/logout" {
            if value != json!({}) {
                return denied(S::BAD_REQUEST);
            }
            self.sessions.lock().unwrap().logout();
            return json_reply(S::OK, json!({"ok":true}));
        }
        if !policy::allows(&value, self.installed) {
            return denied(S::FORBIDDEN);
        }
        match local_ipc::call(&self.dir, value).await {
            Ok(reply) => json_reply(S::OK, reply),
            Err(error) => json_reply(S::SERVICE_UNAVAILABLE, json!({"ok":false, "error":error})),
        }
    }
}

pub async fn serve(port: u16, dir: PathBuf, installed: bool) -> Result<(), String> {
    if assets::get("/").is_none() {
        return Err("请先在 desktop 运行 npm run build，再重新构建网页服务。".into());
    }
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
        .await
        .map_err(|_| "无法监听本机回环地址，请检查端口占用。")?;
    let address = listener.local_addr().map_err(|_| "无法获取监听地址。")?;
    // The browser omits HTTP's default port from Host and Origin.
    let host = if address.port() == 80 {
        address.ip().to_string()
    } else {
        address.to_string()
    };
    let web = Arc::new(Web {
        origin: format!("http://{host}"),
        host,
        dir,
        installed,
        sessions: Mutex::default(),
    });
    let stop = Arc::new(AtomicBool::new(false));
    if installed {
        // Never leave an orphan server if the launcher crashes or execs an
        // update. Unlike standalone service stdin, this is a private pipe.
        let admin = web.clone();
        let stop_child = stop.clone();
        std::thread::spawn(move || {
            use std::io::BufRead;
            for line in std::io::stdin().lock().lines() {
                if line.as_deref().ok() != Some("open") || admin.open().is_err() {
                    break;
                }
            }
            stop_child.store(true, Ordering::Release);
        });
    } else {
        signals(stop.clone())?;
        eprintln!(
            "用本机浏览器打开以下链接，2 分钟内有效一次，请勿分享。输入 open 换链接，quit 停止网页服务。"
        );
        web.open()?;
        let admin = web.clone();
        console(stop.clone(), move |command| {
            if command == "open" {
                if let Err(message) = admin.open() {
                    eprintln!("{message}");
                }
            } else {
                eprintln!("输入 open 获取新链接，quit 退出。");
            }
        });
    }
    let mut connections = JoinSet::new();
    let mut tick = tokio::time::interval(Duration::from_millis(100));
    while !stop.load(Ordering::Acquire) {
        tokio::select! {
            _ = tick.tick() => (),
            _ = connections.join_next(), if !connections.is_empty() => (),
            accepted = listener.accept() => {
                let (stream, peer) = match accepted {
                    Err(err) if err.kind() == std::io::ErrorKind::ConnectionAborted => continue,
                    other => other.map_err(|_| "网页服务监听中断。")?,
                };
                if !peer.ip().is_loopback() || connections.len() >= MAX_CLIENTS {
                    continue;
                }
                let web = web.clone();
                connections.spawn(async move {
                    let service = service_fn(move |req| {
                        let web = web.clone();
                        async move { Ok::<_, Infallible>(web.handle(req).await) }
                    });
                    let connection = http1::Builder::new()
                        .timer(TokioTimer::new())
                        .header_read_timeout(Duration::from_secs(5))
                        .max_headers(64)
                        .max_buf_size(16384)
                        .keep_alive(false)
                        .serve_connection(TokioIo::new(stream), service);
                    let _ = timeout(Duration::from_secs(90), connection).await;
                });
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn require_canonical_authority_and_same_origin_json() {
        let web = Web {
            host: "127.0.0.1:4321".into(),
            origin: "http://127.0.0.1:4321".into(),
            dir: PathBuf::new(),
            installed: false,
            sessions: Mutex::default(),
        };
        let post = || {
            Request::post("/api/v1/commands")
                .header(HOST, &web.host)
                .header(ORIGIN, &web.origin)
                .header(CONTENT_TYPE, "application/json")
        };
        assert!(web.trusted(&post().body(()).unwrap()));
        assert!(web.trusted(&Request::get("/").header(HOST, &web.host).body(()).unwrap()));
        for invalid in [
            post().header(HOST, &web.host),
            post().header(ORIGIN, "null"),
            post().header("sec-fetch-site", "cross-site"),
            post()
                .header(AUTHORIZATION, "Bearer a")
                .header(AUTHORIZATION, "Bearer b"),
            post().header(CONTENT_TYPE, "text/plain"),
            post().uri("http://127.0.0.1:4321/api/v1/commands"),
            post().uri("/api/v1/commands?key=x"),
            post().method(Method::OPTIONS),
            Request::get("/").header(HOST, "localhost:4321"),
            Request::post("/api/v1/commands")
                .header(HOST, &web.host)
                .header(CONTENT_TYPE, "application/json"),
            Request::post("/api/v1/commands")
                .header(HOST, &web.host)
                .header(ORIGIN, &web.origin)
                .header(CONTENT_TYPE, "text/plain"),
        ] {
            assert!(!web.trusted(&invalid.body(()).unwrap()));
        }
    }
}
