//! Embed the same reviewed manifest that the offline packager verifies.
//! Files from the installation directory never supply expected hashes.
use serde::Deserialize;
use std::{collections::HashMap, sync::LazyLock};

#[derive(Deserialize)]
struct Manifest {
    version: String,
    platforms: HashMap<String, Platform>,
}

#[derive(Deserialize)]
pub(super) struct Platform {
    version: Option<String>,
    pub size: u64,
    pub sha256: String,
    #[cfg(windows)]
    #[serde(default)]
    pub helpers: HashMap<String, Helper>,
}

#[cfg(windows)]
#[derive(Deserialize)]
pub(super) struct Helper {
    pub size: u64,
    pub sha256: String,
}

static PINS: LazyLock<Manifest> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../scripts/codex.json"))
        .expect("invalid embedded Codex manifest")
});

pub(super) fn native() -> Option<&'static Platform> {
    let platform = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => "linux-x64",
        ("windows", "x86_64") => "win32-x64",
        ("macos", "aarch64") => "darwin-arm64",
        ("macos", "x86_64") => "darwin-x64",
        _ => return None,
    };
    PINS.platforms.get(platform)
}

pub(super) fn version() -> &'static str {
    native()
        .and_then(|pin| pin.version.as_deref())
        .unwrap_or(&PINS.version)
}
