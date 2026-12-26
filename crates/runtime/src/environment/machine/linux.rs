//! Apply the restrictions only to the forked VMM. QEMU's own seccomp policy
//! additionally denies child processes, privilege changes and obsolete calls.
use super::{Command, Config, Path};
use std::{
    fs::File,
    io,
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::{fs::OpenOptionsExt, process::CommandExt},
    },
};
use tempfile::TempPath;

const SECURITY: &str =
    "Linux 需要非 root 账户和支持 seccomp 的 QEMU。KVM 还需要 /dev/kvm 和 Landlock ABI 3 或以上。";
const KVM: &str = "KVM 需要固件虚拟化和 /dev/kvm 读写权限。系统须启用 Landlock ABI 3 或更高版本。";

pub(super) fn platform() -> (&'static str, bool, &'static str) {
    if unsafe { libc::geteuid() } == 0 || abi() < 3 {
        return ("linux", false, SECURITY);
    }
    let kvm = File::options().read(true).write(true).open("/dev/kvm");
    #[cfg(test)]
    if let Err(error) = &kvm {
        eprintln!("KVM open failed: {error}");
    }
    let kvm = kvm
        // KVM_GET_API_VERSION checks the otherwise unused third argument.
        // Always pass zero, including on repeat probes after a clean stop.
        .is_ok_and(|file| unsafe {
            let version = libc::ioctl(file.as_raw_fd(), 0xae00, 0 as libc::c_ulong);
            #[cfg(test)]
            if version != 12 {
                eprintln!(
                    "Unexpected KVM API version {version}, {}",
                    io::Error::last_os_error()
                );
            }
            version == 12
        });
    ("linux", kvm, KVM)
}

// Linux UAPI linux/landlock.h. ABI 3 covers truncate and the full set of
// filesystem operations through bit 14. Also deny TCP bind/connect on ABI 4+.
fn abi() -> libc::c_long {
    unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<u8>(),
            0usize,
            1u32,
        )
    }
}

const EXECUTE: u64 = 1;
const WRITE: u64 = 1 << 1;
const READ: u64 = 1 << 2;
const LIST: u64 = 1 << 3;

fn allow(rules: &OwnedFd, path: &Path, access: u64) -> Result<(), String> {
    #[repr(C, packed)]
    struct Beneath {
        allowed_access: u64,
        parent_fd: i32,
    }
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_PATH)
        .open(path)
        .map_err(|_| SECURITY)?;
    let attr = Beneath {
        allowed_access: access,
        parent_fd: file.as_raw_fd(),
    };
    // SAFETY: both descriptors remain valid for the entire syscall. Rule
    // type 1 is LANDLOCK_RULE_PATH_BENEATH with the packed structure above.
    if unsafe {
        libc::syscall(
            libc::SYS_landlock_add_rule,
            rules.as_raw_fd(),
            1,
            &attr,
            0u32,
        )
    } < 0
    {
        return Err(SECURITY.into());
    }
    Ok(())
}

fn ruleset(
    executable: &Path,
    files: &[TempPath],
    disk: &Path,
    kvm: bool,
) -> Result<Option<OwnedFd>, String> {
    let version = abi();
    if version < 3 {
        // Software emulation is explicitly limited to trusted diagnostics.
        return if kvm { Err(SECURITY.into()) } else { Ok(None) };
    }
    let attrs = [(1u64 << 15) - 1, 3];
    let bytes = if version >= 4 { 16usize } else { 8usize };
    // SAFETY: layout is one or two consecutive u64 fields depending on ABI.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            attrs.as_ptr(),
            bytes,
            0u32,
        )
    };
    if fd < 0 {
        return Err(SECURITY.into());
    }
    let rules = unsafe { OwnedFd::from_raw_fd(fd as i32) };
    allow(&rules, executable, EXECUTE | READ)?;
    for name in [
        "/usr/lib",
        "/usr/lib64",
        "/lib",
        "/lib64",
        "/usr/share/qemu",
        "/usr/share/seabios",
        "/usr/share/ipxe",
        "/usr/share/qemu-kvm",
    ] {
        if Path::new(name).is_dir() {
            allow(&rules, Path::new(name), READ | LIST | EXECUTE)?;
        }
    }
    for name in [
        "/dev/zero",
        "/dev/urandom",
        "/dev/random",
        "/etc/ld.so.cache",
        "/etc/localtime",
    ] {
        if Path::new(name).exists() {
            allow(&rules, Path::new(name), READ)?;
        }
    }
    allow(&rules, Path::new("/dev/null"), READ | WRITE)?;
    if kvm {
        allow(&rules, Path::new("/dev/kvm"), READ | WRITE)?;
    }
    for path in files {
        allow(&rules, path, READ)?;
    }
    allow(&rules, disk, READ | WRITE)?;
    Ok(Some(rules))
}

pub(super) fn restrict(
    command: &mut Command,
    executable: &Path,
    files: &[TempPath],
    disk: &Path,
    config: &Config,
) -> Result<(), String> {
    if unsafe { libc::geteuid() } == 0 {
        return Err(SECURITY.into());
    }
    let rules = ruleset(executable, files, disk, config.accelerator == "kvm")?;
    let parent = std::process::id() as i32;
    // Guest RAM is not a host memory limit. Leave room for firmware, QEMU,
    // shared libraries and translated code, but bound the VMM address space.
    let address_space = ((config.memory_mib as libc::rlim_t) + 3072) << 20;
    let max_file = (config.disk_gib as libc::rlim_t) << 30;
    command.args([
        "-sandbox",
        "on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny",
    ]);
    // SAFETY: only direct syscalls and stack values between fork and exec.
    // The descriptor is owned by the closure and closed automatically on exec.
    unsafe {
        command.pre_exec(move || {
            let limit = |n| libc::rlimit {
                rlim_cur: n,
                rlim_max: n,
            };
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0
                || libc::getppid() != parent
                || libc::setrlimit(libc::RLIMIT_CORE, &limit(0)) != 0
                || libc::setrlimit(libc::RLIMIT_AS, &limit(address_space)) != 0
                || libc::setrlimit(libc::RLIMIT_FSIZE, &limit(max_file)) != 0
                || libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
                || rules.as_ref().is_some_and(|fd| {
                    libc::syscall(libc::SYS_landlock_restrict_self, fd.as_raw_fd(), 0u32) < 0
                })
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(())
}
