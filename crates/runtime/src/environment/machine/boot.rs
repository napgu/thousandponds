use super::{Command, Config, Path, Value};
use aws_lc_rs::digest;
use std::{
    env,
    fs::{self, File},
    io::{Read, Write},
    path::PathBuf,
    process::Stdio,
    sync::Mutex,
    time::{Duration, Instant},
};
use tempfile::{NamedTempFile, TempPath};

pub(super) const QEMU: &str = "请安装受信任的 QEMU x86_64，或设置 THOUSANDPONDS_QEMU 绝对路径。";
pub(super) const IMAGE: &str = "缺少匹配的 Linux 镜像或 SHA-256 不符。请在「准备依赖」内核验镜像。";
const CODEX: &str = "需要与内置清单匹配的 Linux x86_64 Codex 原版二进制。";
const DISK: &str =
    "无法安全打开专属数据盘。请检查目录权限、文件类型、配额和可用空间。不会重建原有磁盘。";
const DISK_NAME: &str = "workspace.raw";
const PENDING: &str = "workspace.pending";

pub(super) fn platform() -> (&'static str, bool, &'static str) {
    if cfg!(target_arch = "x86_64") {
        #[cfg(target_os = "linux")]
        return super::linux::platform();
        #[cfg(windows)]
        return (
            "windows",
            whpx(),
            "WHPX 需要 Windows 虚拟机监控程序平台和固件虚拟化支持。",
        );
    }
    (
        "unsupported",
        false,
        "专属环境目前仅支持 Linux 和 Windows x86_64。",
    )
}

#[cfg(windows)]
fn whpx() -> bool {
    // The DLL and feature can be absent on an otherwise supported Windows
    // system. Resolve the capability query at runtime, only from System32.
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LoadLibraryExW(name: *const u16, file: usize, flags: u32) -> usize;
        fn GetProcAddress(module: usize, name: *const u8) -> *const ();
        fn FreeLibrary(module: usize) -> i32;
    }
    type Query = unsafe extern "system" fn(u32, *mut i32, u32, *mut u32) -> i32;
    // SAFETY: WHvCapabilityCodeHypervisorPresent (0) writes a BOOL.
    // Keep the module loaded until the call completes.
    unsafe {
        let module = LoadLibraryExW(windows_sys::core::w!("WinHvPlatform.dll"), 0, 0x800);
        if module == 0 {
            return false;
        }
        let addr = GetProcAddress(module, c"WHvGetCapability".as_ptr().cast());
        let mut present = 0;
        let mut bytes = 0;
        let ok = !addr.is_null()
            && std::mem::transmute::<*const (), Query>(addr)(0, &mut present, 4, &mut bytes) == 0
            && bytes == 4
            && present != 0;
        FreeLibrary(module);
        ok
    }
}

pub(super) fn executable() -> Result<PathBuf, String> {
    let default = if cfg!(windows) {
        r"C:\Program Files\qemu\qemu-system-x86_64.exe"
    } else {
        "/usr/bin/qemu-system-x86_64"
    };
    let path =
        env::var_os("THOUSANDPONDS_QEMU").map_or_else(|| PathBuf::from(default), PathBuf::from);
    let name = if cfg!(windows) {
        "qemu-system-x86_64.exe"
    } else {
        "qemu-system-x86_64"
    };
    if !path.is_absolute() || path.file_name().is_none_or(|n| n != name) {
        return Err(QEMU.into());
    }
    #[cfg(windows)]
    if !crate::windows_storage::local_path(&path) {
        return Err(QEMU.into());
    }
    let info = fs::symlink_metadata(&path).map_err(|_| QEMU)?;
    if !info.is_file() {
        return Err(QEMU.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if info.mode() & 0o6022 != 0 || info.mode() & 0o111 == 0 {
            return Err(QEMU.into());
        }
    }
    Ok(path)
}

fn regular(path: &Path) -> Result<File, String> {
    if !path.is_absolute() {
        return Err(DISK.into());
    }
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        if !crate::windows_storage::local_path(path) {
            return Err(DISK.into());
        }
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).map_err(|_| DISK)?;
    if !file.metadata().is_ok_and(|m| m.is_file()) {
        return Err(DISK.into());
    }
    Ok(file)
}

// Hash what is actually copied. The only filenames seen by QEMU are these
// private snapshots and the fixed disk name, never a caller-supplied path.
fn verified(
    path: &Path,
    hash: &str,
    size: u64,
    dir: Option<&Path>,
) -> Result<Option<TempPath>, String> {
    let mut source = regular(path).map_err(|_| IMAGE)?;
    let len = source.metadata().map_err(|_| IMAGE)?.len();
    if len == 0 || len > 512 * 1024 * 1024 || (size != 0 && len != size) {
        return Err(IMAGE.into());
    }
    let mut temp = dir
        .map(NamedTempFile::new_in)
        .transpose()
        .map_err(|_| DISK)?;
    let mut buffer = vec![0u8; 128 * 1024];
    let mut digest = digest::Context::new(&digest::SHA256);
    let mut total = 0;
    loop {
        let n = source.read(&mut buffer).map_err(|_| IMAGE)?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > len {
            return Err(IMAGE.into());
        }
        digest.update(&buffer[..n]);
        if let Some(file) = &mut temp {
            file.write_all(&buffer[..n]).map_err(|_| DISK)?;
        }
    }
    let actual: String = digest
        .finish()
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if total != len || actual != hash {
        return Err(IMAGE.into());
    }
    if size > 0
        && let Some(file) = &temp
    {
        // A block device exposes only complete sectors.
        file.as_file()
            .set_len(size.next_multiple_of(512))
            .map_err(|_| DISK)?;
    }
    Ok(temp.map(NamedTempFile::into_temp_path))
}

fn images(root: &Path, dir: Option<&Path>) -> Result<Vec<TempPath>, String> {
    let pins: Value =
        serde_json::from_str(include_str!("../../../../../scripts/pond_vm/image.json"))
            .map_err(|_| IMAGE)?;
    let mut snapshot = Vec::new();
    for name in ["vmlinuz", "initrd"] {
        if let Some(path) = verified(&root.join(name), pins[name].as_str().ok_or(IMAGE)?, 0, dir)? {
            snapshot.push(path);
        }
    }
    Ok(snapshot)
}

pub(in crate::environment) fn verify_install(root: &Path) -> Result<(), String> {
    images(root, None)?;
    let pins: Value = serde_json::from_str(include_str!("../../../../../scripts/codex.json"))
        .map_err(|_| CODEX)?;
    let pin = &pins["platforms"]["linux-x64"];
    verified(
        &root.join("codex"),
        pin["sha256"].as_str().ok_or(CODEX)?,
        pin["size"].as_u64().ok_or(CODEX)?,
        None,
    )
    .map_err(|_| CODEX)?;
    Ok(())
}

#[derive(Default)]
pub(in crate::environment) struct Probe(Mutex<Option<(Instant, bool)>>);

impl Probe {
    pub(in crate::environment) fn reset(&self) {
        if let Ok(mut cached) = self.0.lock() {
            *cached = None;
        }
    }
    pub(super) fn check_image(&self, root: &Path) -> Result<(), String> {
        // Cache only status hints. Every boot verifies fresh private copies.
        let mut cached = self.0.lock().map_err(|_| IMAGE)?;
        if let Some((when, ok)) = *cached
            && when.elapsed() < Duration::from_secs(if ok { 300 } else { 30 })
        {
            return if ok { Ok(()) } else { Err(IMAGE.into()) };
        }
        let result = if env::var_os("THOUSANDPONDS_VM_IMAGE").is_some() {
            // Explicit external images may deliberately be shell-only.
            images(root, None).map(|_| ())
        } else {
            verify_install(root)
        };
        *cached = Some((Instant::now(), result.is_ok()));
        result
    }
}

fn data_file(path: &Path, size: u64) -> Result<File, String> {
    let file = regular(path)?;
    let info = file.metadata().map_err(|_| DISK)?;
    if info.len() != size {
        return Err(DISK.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if info.nlink() != 1 || info.mode() & 0o077 != 0 || info.uid() != unsafe { libc::geteuid() }
        {
            return Err(DISK.into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::*;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: borrowed file handle, valid output structure.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
            || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || info.nNumberOfLinks != 1
        {
            return Err(DISK.into());
        }
    }
    Ok(file)
}

fn disk(dir: &Path, size: u64, fresh: bool) -> Result<bool, String> {
    let path = dir.join(DISK_NAME);
    let pending = dir.join(PENDING);
    if fresh {
        let file = NamedTempFile::new_in(dir).map_err(|_| DISK)?;
        file.as_file().set_len(size).map_err(|_| DISK)?;
        file.persist_noclobber(&path).map_err(|_| DISK)?;
        let marker = NamedTempFile::new_in(dir).map_err(|_| DISK)?;
        marker.persist_noclobber(pending).map_err(|_| DISK)?;
        data_file(&path, size)?;
        return Ok(true);
    }
    let mut file = data_file(&path, size)?;
    if !pending.try_exists().map_err(|_| DISK)? {
        return Ok(false);
    }
    // A crash before first handshake may leave a completely untouched disk.
    // Any nonzero byte disallows formatting, even if ext4 itself is damaged.
    data_file(&pending, 0)?;
    let zeros = vec![0; 1024 * 1024];
    let mut block = vec![0; zeros.len()];
    let mut remaining = size;
    while remaining > 0 {
        let n = remaining.min(block.len() as u64) as usize;
        file.read_exact(&mut block[..n]).map_err(|_| DISK)?;
        if block[..n] != zeros[..n] {
            return Ok(false);
        }
        remaining -= n as u64;
    }
    Ok(true)
}

pub(super) fn initialized(dir: &Path) -> Result<(), String> {
    let marker = dir.join(PENDING);
    if marker.try_exists().map_err(|_| DISK)? {
        data_file(&marker, 0)?;
        fs::remove_file(marker).map_err(|_| DISK)?;
    }
    Ok(())
}

pub(super) struct Boot {
    pub(super) command: Command,
    #[cfg(windows)]
    pub(super) link: super::pipe::Link,
    _files: Vec<TempPath>,
}

impl Boot {
    pub(super) fn prepare(
        dir: &Path,
        config: &Config,
        fresh: bool,
        binary: Option<&Path>,
        image: &Path,
    ) -> Result<Self, String> {
        let (os, hardware, hint) = platform();
        match (os, config.accelerator.as_str()) {
            ("linux", "kvm") | ("windows", "whpx") if hardware => (),
            ("linux" | "windows", "tcg") => (),
            _ => return Err(hint.into()),
        }
        if !dir.is_absolute()
            || !fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir())
            || !(1..=4).contains(&config.cpus)
            || !(1024..=4096).contains(&config.memory_mib)
            || !(1..=32).contains(&config.disk_gib)
        {
            return Err(DISK.into());
        }
        let executable = executable()?;
        let mut command = Command::new(&executable);
        let mut files = images(image, Some(dir))?;
        let mut size = 0;
        match (config.template.as_str(), binary) {
            ("debian13", Some(path)) => {
                let pins: Value =
                    serde_json::from_str(include_str!("../../../../../scripts/codex.json"))
                        .map_err(|_| CODEX)?;
                let pin = &pins["platforms"]["linux-x64"];
                size = pin["size"].as_u64().ok_or(CODEX)?;
                let cli = verified(path, pin["sha256"].as_str().ok_or(CODEX)?, size, Some(dir))
                    .map_err(|_| CODEX)?
                    .ok_or(CODEX)?;
                files.push(cli);
            }
            ("debian13-shell", None) => (),
            _ => return Err(CODEX.into()),
        }
        let initialize = disk(dir, u64::from(config.disk_gib) << 30, fresh)?;
        #[cfg(windows)]
        let link = super::pipe::Link::new();
        #[cfg(windows)]
        let (channel, auth) = (link.chardev(), link.parameter());
        #[cfg(not(windows))]
        let (channel, auth) = ("stdio,id=pond,signal=off".to_owned(), "");
        command
            .current_dir(dir)
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(if cfg!(windows) {
                Stdio::null()
            } else {
                Stdio::piped()
            })
            .stderr(Stdio::null())
            .args([
                "-nodefaults",
                "-no-user-config",
                "-display",
                "none",
                "-monitor",
                "none",
                "-nic",
                "none",
                "-no-reboot",
                "-machine",
                // QEMU rejects dump-guest-core=off on Windows, where
                // the host crash report policy controls memory collection.
                if cfg!(windows) {
                    "q35"
                } else {
                    "q35,dump-guest-core=off"
                },
                "-accel",
                &config.accelerator,
            ])
            .arg("-smp")
            .arg(config.cpus.to_string())
            .arg("-m")
            .arg(config.memory_mib.to_string())
            .arg("-kernel")
            .arg(files[0].file_name().ok_or(IMAGE)?)
            .arg("-initrd")
            .arg(files[1].file_name().ok_or(IMAGE)?)
            .arg("-append")
            .arg(format!(
                "console=ttyS0 panic=1 quiet pond.fresh={} pond.codex_bytes={size}{auth}",
                u8::from(initialize)
            ))
            .args([
                "-drive",
                "file=workspace.raw,format=raw,if=virtio",
                "-chardev",
                &channel,
                "-device",
                "virtio-serial-pci",
                "-device",
                "virtserialport,chardev=pond,name=pond",
            ]);
        if config.accelerator == "tcg" {
            command.args(["-cpu", "max"]);
        }
        if size > 0 {
            let name = files[2].file_name().and_then(|n| n.to_str()).ok_or(CODEX)?;
            command
                .arg("-drive")
                .arg(format!("file={name},format=raw,if=virtio,readonly=on"));
        }
        // Only the disposable guest smoke test forwards QEMU diagnostics.
        // Never expose emulator stderr to the browser or application logs.
        #[cfg(test)]
        command.stderr(Stdio::inherit());
        #[cfg(windows)]
        {
            command
                // Unattached input only wakes QEMU's main loop. It is never
                // connected to the guest, a monitor or any RPC data.
                .args(["-chardev", "stdio,id=pond-wake"])
                .env("SystemRoot", env::var_os("SystemRoot").ok_or(QEMU)?)
                .env("TMP", dir)
                .env("TEMP", dir);
            let firmware = executable.parent().ok_or(QEMU)?.join("share");
            if firmware.join("bios-256k.bin").is_file() {
                command.arg("-L").arg(firmware);
            }
        }
        #[cfg(target_os = "linux")]
        super::linux::restrict(
            &mut command,
            &executable,
            &files,
            &dir.join(DISK_NAME),
            config,
        )?;
        Ok(Self {
            command,
            #[cfg(windows)]
            link,
            _files: files,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Seek, SeekFrom};

    const SIZE: u64 = 3 * 1024 * 1024;

    #[test]
    fn never_overwrites_or_reformats_existing_data() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        assert!(disk(dir, SIZE, false).is_err());
        assert_eq!(disk(dir, SIZE, true), Ok(true));
        assert!(disk(dir, SIZE, true).is_err());
        assert_eq!(disk(dir, SIZE, false), Ok(true));
        let mut file = File::options()
            .write(true)
            .open(dir.join(DISK_NAME))
            .unwrap();
        file.seek(SeekFrom::Start(SIZE / 2)).unwrap();
        file.write_all(b"keep").unwrap();
        drop(file);
        assert_eq!(disk(dir, SIZE, false), Ok(false));
        assert!(disk(dir, SIZE * 2, false).is_err());
        initialized(dir).unwrap();
        assert!(!dir.join(PENDING).exists());
        let mut file = File::options()
            .write(true)
            .open(dir.join(DISK_NAME))
            .unwrap();
        file.seek(SeekFrom::Start(SIZE / 2)).unwrap();
        file.write_all(&[0; 4]).unwrap();
        drop(file);
        assert_eq!(disk(dir, SIZE, false), Ok(false));
    }

    #[test]
    fn verification_pins_content_and_copies_private_sectors() {
        const HASH: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let file = dir.join("binary");
        fs::write(&file, b"abc").unwrap();
        let pinned = verified(&file, HASH, 3, Some(dir)).unwrap().unwrap();
        assert!(verified(&file, HASH, 4, Some(dir)).is_err());
        fs::write(&file, b"bad").unwrap();
        assert!(verified(&file, HASH, 3, Some(dir)).is_err());
        let bytes = fs::read(&pinned).unwrap();
        assert_eq!(bytes.len(), 512);
        assert_eq!(&bytes[..3], b"abc");
        assert!(bytes[3..].iter().all(|&b| b == 0));
    }

    #[test]
    fn refuses_linked_disks() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        assert_eq!(disk(first.path(), SIZE, true), Ok(true));
        let disk_a = first.path().join(DISK_NAME);
        let disk_b = second.path().join(DISK_NAME);
        fs::hard_link(&disk_a, &disk_b).unwrap();
        assert!(disk(second.path(), SIZE, false).is_err());
        assert!(disk(first.path(), SIZE, false).is_err());
        #[cfg(unix)]
        {
            fs::remove_file(&disk_b).unwrap();
            std::os::unix::fs::symlink(&disk_a, &disk_b).unwrap();
            assert!(disk(second.path(), SIZE, false).is_err());
        }
    }
}
