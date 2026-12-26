//! QEMU's Windows stdio backend consumes one byte per event, even if the
//! virtual port cannot currently accept input. Its named pipe backend reads
//! only when there is capacity. Use a fresh local endpoint per boot.
use super::*;
use std::{
    fs::{File, OpenOptions},
    io::Read,
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
};
use uuid::Uuid;
use windows_sys::Win32::{
    Storage::FileSystem::SECURITY_ANONYMOUS, System::Pipes::GetNamedPipeServerProcessId,
};

const PIPE: &str = "无法建立专属环境控制管道，请核对 Windows QEMU 的命名管道支持。";

pub(super) struct Link {
    name: String,
    nonce: String,
}

impl Link {
    pub(super) fn new() -> Self {
        Self {
            name: format!("thousandponds-{}", Uuid::new_v4().simple()),
            nonce: Uuid::new_v4().simple().to_string(),
        }
    }

    pub(super) fn chardev(&self) -> String {
        format!("pipe,id=pond,path={}", self.name)
    }

    pub(super) fn parameter(&self) -> String {
        format!(" pond.pipe_nonce={}", self.nonce)
    }

    pub(super) fn connect(&self, child: &mut Child) -> Result<File, &'static str> {
        let until = Instant::now() + Duration::from_secs(20);
        let path = format!(r"\\.\pipe\{}", self.name);
        loop {
            if !matches!(child.try_wait(), Ok(None)) {
                return Err(STARTUP);
            }
            // Do not authorize a pipe server to impersonate the executor.
            // OpenOptionsExt sets SECURITY_SQOS_PRESENT even for ANONYMOUS.
            match OpenOptions::new()
                .read(true)
                .write(true)
                .security_qos_flags(SECURITY_ANONYMOUS)
                .open(&path)
            {
                Ok(file) => {
                    let mut pid = 0;
                    // SAFETY: the file owns a live handle through this call.
                    let ok = unsafe { GetNamedPipeServerProcessId(file.as_raw_handle(), &mut pid) };
                    if ok == 0 || pid != child.id() || !matches!(child.try_wait(), Ok(None)) {
                        return Err(PIPE);
                    }
                    return Ok(file);
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && Instant::now() < until => {
                    thread::sleep(Duration::from_millis(20))
                }
                Err(_) => return Err(PIPE),
            }
        }
    }

    // A connection racing the supervisor cannot use the guest's control
    // channel or mount a workspace without this per-boot capability. It is
    // independent of the pipe name and never reused as an account credential.
    pub(super) fn authorize(&self, file: &mut BufReader<File>) -> Result<(), &'static str> {
        let mut magic = [0; 12];
        file.read_exact(&mut magic).map_err(|_| PIPE)?;
        if &magic != b"POND-PIPE-1\n" {
            return Err(PIPE);
        }
        writeln!(file.get_mut(), "{}", self.nonce).map_err(|_| PIPE)
    }
}

// QEMU's Win32 pipe backend polls PeekNamedPipe via a polling callback.
// Unlike stdio, it does not register an event that wakes the main loop.
// An idle WHPX guest can therefore sleep past the RPC deadline. Signal
// the unattached stdio backend only while an exchange is outstanding.
// The byte is a constant, never a command, credential or guest payload.
// See QEMU chardev/char-win.c and util/main-loop.c (os_host_main_loop_wait).
pub(super) fn wake_on_request(child: &mut Child) -> Result<mpsc::Sender<bool>, &'static str> {
    let mut input = child.stdin.take().ok_or(PIPE)?;
    let (tx, rx) = mpsc::channel::<bool>();
    thread::Builder::new()
        .name("pond-vmm-wake".into())
        .spawn(move || {
            while let Ok(active) = rx.recv() {
                if !active {
                    continue;
                }
                // Keep waking for frames exceeding the kernel pipe buffer.
                // A broken pipe or a dropped supervisor ends the helper.
                loop {
                    if input.write_all(b".").is_err() {
                        return;
                    }
                    match rx.recv_timeout(Duration::from_millis(10)) {
                        Ok(false) => break,
                        Err(mpsc::RecvTimeoutError::Disconnected) => return,
                        _ => {}
                    }
                }
            }
        })
        .map_err(|_| THREAD)?;
    Ok(tx)
}
