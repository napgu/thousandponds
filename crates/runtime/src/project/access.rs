//! Advisory checks for the host's current user. Never write probe files,
//! infer ACLs from mode bits, or turn an access hint into a grant.
use serde_json::{Value, json};
use std::{io, path::Path};

fn hint(result: io::Result<()>) -> Option<bool> {
    match result {
        Ok(()) => Some(true),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem
            ) =>
        {
            Some(false)
        }
        Err(_) => None,
    }
}

#[cfg(unix)]
fn rights(path: &Path, mode: libc::c_int) -> io::Result<()> {
    let name = std::ffi::CString::new(path.as_os_str().as_encoded_bytes())?;
    // SAFETY: name is a live NUL-terminated absolute path. Check effective
    // credentials, just like the subsequent directory/file operations.
    if unsafe { libc::faccessat(libc::AT_FDCWD, name.as_ptr(), mode, libc::AT_EACCESS) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn rights(path: &Path, mode: u32) -> io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
    // Ask the OS for just this directory right, without requesting GENERIC_READ,
    // READ_CONTROL, an ACL change, or a handle to any of its children.
    std::fs::File::options()
        .access_mode(mode)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .map(drop)
}

pub(super) fn describe(path: &Path) -> Value {
    #[cfg(unix)]
    let (enter, list, create) = (
        hint(rights(path, libc::X_OK)),
        hint(rights(path, libc::R_OK)),
        hint(rights(path, libc::W_OK | libc::X_OK)),
    );
    #[cfg(windows)]
    let (enter, list, create) = {
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_ADD_FILE, FILE_LIST_DIRECTORY, FILE_TRAVERSE,
        };
        // SeChangeNotifyPrivilege can allow traversal even without an
        // explicit FILE_TRAVERSE grant. Don't report a false denial.
        (
            rights(path, FILE_TRAVERSE).ok().map(|()| true),
            hint(rights(path, FILE_LIST_DIRECTORY)),
            hint(rights(path, FILE_ADD_FILE)),
        )
    };
    json!({"path":path, "enter":enter, "list":list, "create":create})
}

/// Looking up "." additionally requires search permission on the directory
/// itself on Unix. Never chdir the multi-threaded host. Windows may normalize
/// "." so the actual child launch remains authoritative there.
pub(crate) fn check_cwd(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("请选择目录的绝对路径。".into());
    }
    #[cfg(unix)]
    let path = path.join(".");
    match std::fs::metadata(path) {
        Ok(info) if info.is_dir() => Ok(()),
        Ok(_) => Err("所选工作目录已变更，请重新选择。".into()),
        Err(e) => Err(format!(
            "操作系统无法进入工作目录，请检查目录和当前用户权限（{e}）。"
        )),
    }
}
