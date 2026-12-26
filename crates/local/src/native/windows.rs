use super::*;
use std::ptr::{null, null_mut};
use windows_sys::{
    Win32::{
        System::{
            Com::{
                COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize,
            },
            StationsAndDesktops::{
                GetProcessWindowStation, GetUserObjectInformationW, UOI_FLAGS, USEROBJECTFLAGS,
            },
        },
        UI::{
            Shell::ShellExecuteW,
            WindowsAndMessaging::{
                IDOK, MB_DEFBUTTON2, MB_ICONWARNING, MB_OKCANCEL, MB_SETFOREGROUND, MessageBoxW,
                SW_SHOWNORMAL, WSF_VISIBLE,
            },
        },
    },
    w,
};

pub(super) fn available() -> bool {
    let mut flags = USEROBJECTFLAGS::default();
    // SAFETY: The current process owns the borrowed station. UOI_FLAGS
    // writes exactly one USEROBJECTFLAGS into the supplied live buffer.
    unsafe {
        GetUserObjectInformationW(
            GetProcessWindowStation(),
            UOI_FLAGS,
            std::ptr::from_mut(&mut flags).cast(),
            size_of::<USEROBJECTFLAGS>() as u32,
            null_mut(),
        ) != 0
            && flags.dwFlags & WSF_VISIBLE as u32 != 0
    }
}

pub(super) fn pick() -> Result<Option<Vec<PathBuf>>, String> {
    if !available() {
        return Err(NO_DESKTOP.into());
    }
    Ok(rfd::FileDialog::new()
        .set_title("千潭阁 · 选择项目目录（可多选）")
        .pick_folders())
}

fn wide(input: &str) -> Vec<u16> {
    input.encode_utf16().chain([0]).collect()
}

pub(super) fn confirm(message: &str) -> Result<bool, String> {
    if !available() {
        return Err(NO_DESKTOP.into());
    }
    let text = wide(message);
    // SAFETY: Both strings live throughout the call and terminate at the
    // trailing NUL. Enter defaults to Cancel. Only an explicit OK grants.
    let result = unsafe {
        MessageBoxW(
            null_mut(),
            text.as_ptr(),
            w!("千潭阁 · 本机确认"),
            MB_ICONWARNING | MB_OKCANCEL | MB_DEFBUTTON2 | MB_SETFOREGROUND,
        )
    };
    match result {
        0 => Err(NO_DESKTOP.into()),
        IDOK => Ok(true),
        _ => Ok(false),
    }
}

pub(super) fn open(url: &str) -> bool {
    if !available() {
        return false;
    }
    let url = wide(url);
    // SAFETY: Balance COM initialization on this worker thread. Supply only
    // the verified HTTPS URL as the target and no shell command or parameters.
    unsafe {
        if CoInitializeEx(
            null(),
            (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
        ) < 0
        {
            return false;
        }
        let result = ShellExecuteW(
            null_mut(),
            w!("open"),
            url.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        );
        CoUninitialize();
        result as isize > 32
    }
}
