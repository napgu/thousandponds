//! Sample only the supervised process. Never accept an external PID. These
//! are host-side VMM costs, including emulation and process overhead.
use super::{Child, Machine};

impl Machine {
    pub(in crate::environment) fn usage(&self) -> Option<(u64, u64)> {
        let mut child = self.process.lock().ok()?;
        if child.try_wait().ok()?.is_some() {
            return None;
        }
        // No other waiter can reap this child and release the PID while the
        // handle is locked. Missing telemetry never makes the guest unusable.
        sample(&child)
    }
}

#[cfg(target_os = "linux")]
fn sample(child: &Child) -> Option<(u64, u64)> {
    let line = std::fs::read_to_string(format!("/proc/{}/stat", child.id())).ok()?;
    // Field 2 (comm) may contain spaces and parentheses.
    let fields: Vec<_> = line.rsplit_once(')')?.1.split_whitespace().collect();
    let get = |index: usize| fields.get(index - 3)?.parse::<u64>().ok();
    // SAFETY: sysconf has no pointer arguments. Reject unavailable units.
    let ticks = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) }).ok()?;
    let page = u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).ok()?;
    let cpu = get(14)?
        .checked_add(get(15)?)?
        .checked_mul(1000)?
        .checked_div(ticks)?;
    let memory = get(24)?.checked_mul(page)? >> 20;
    Some((cpu, memory))
}

#[cfg(windows)]
fn sample(child: &Child) -> Option<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::{
        Foundation::FILETIME,
        System::{
            ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
            Threading::GetProcessTimes,
        },
    };
    let mut memory = PROCESS_MEMORY_COUNTERS {
        cb: size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
        ..Default::default()
    };
    let [mut start, mut exit, mut kernel, mut user] = [FILETIME::default(); 4];
    let handle = child.as_raw_handle();
    // SAFETY: the borrowed child is live and each output references a
    // distinct writable structure matching the Windows API.
    unsafe {
        if GetProcessTimes(handle, &mut start, &mut exit, &mut kernel, &mut user) == 0
            || K32GetProcessMemoryInfo(handle, &raw mut memory, memory.cb) == 0
        {
            return None;
        }
    }
    let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
    Some((
        (ticks(kernel) + ticks(user)) / 10_000,
        (memory.WorkingSetSize >> 20) as u64,
    ))
}

#[cfg(not(any(windows, target_os = "linux")))]
fn sample(_: &Child) -> Option<(u64, u64)> {
    None
}
