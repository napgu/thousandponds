use super::{OFFLINE, PROTOCOL, Reply, STARTUP};
use serde_json::Value;
use std::io::{BufRead, Read};

pub(super) const LIMIT: usize = 8 * 1024 * 1024;

pub(super) fn read(input: &mut impl BufRead, id: u64) -> Result<Reply, &'static str> {
    let mut line = Vec::new();
    let lost = if id == 0 { STARTUP } else { OFFLINE };
    if input
        .take(LIMIT as u64)
        .read_until(b'\n', &mut line)
        .map_err(|_| lost)?
        == 0
    {
        return Err(lost);
    }
    if line.last() != Some(&b'\n') {
        return Err(PROTOCOL);
    }
    let mut frame: Value = serde_json::from_slice(&line).map_err(|_| PROTOCOL)?;
    let error = |frame: &Value| -> Result<Reply, &'static str> {
        let reason = frame["error"].as_str().ok_or(PROTOCOL)?;
        Ok(Err(reason
            .chars()
            .filter(|c| !c.is_control())
            .take(512)
            .collect()))
    };
    if id == 0 {
        return match frame["ready"].as_bool() {
            Some(true) if frame["protocol"] == 1 => Ok(Ok(Value::Null)),
            Some(false) => error(&frame),
            _ => Err(PROTOCOL),
        };
    }
    if frame["id"].as_u64() != Some(id) {
        return Err(PROTOCOL);
    }
    match frame["ok"].as_bool() {
        Some(true) if frame.get("result").is_some() => Ok(Ok(frame["result"].take())),
        Some(false) => error(&frame),
        _ => Err(PROTOCOL),
    }
}
