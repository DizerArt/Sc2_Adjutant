//! Spawn a private SC2 instance for *one* offline replay. Never attach to the
//! player's game. Request a hidden off-screen window for Windows' graphics
//! device. A dedicated job bounds the lifetime of this instance and its children.
use super::{Error, Result};
use std::ffi::{OsStr, OsString};
use std::net::{Ipv4Addr, TcpStream};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr::{null, null_mut};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, ERROR_INSUFFICIENT_BUFFER, HANDLE, HWND, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    },
    NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP_STATE_ESTAB, MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID,
        TCP_TABLE_OWNER_PID_CONNECTIONS,
    },
    Networking::WinSock::AF_INET,
    Storage::FileSystem::{
        FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
        FILE_NOTIFY_CHANGE_SIZE, FindCloseChangeNotification, FindFirstChangeNotificationW,
        FindNextChangeNotification,
    },
    System::{
        JobObjects::*,
        Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW},
        Threading::*,
    },
    UI::WindowsAndMessaging::*,
};

fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain([0]).collect()
}

// On Windows the SC2 child already runs below normal. Lower the decoder's
// CPU priority too, but only inside the synchronous blocking work. This must
// never leak across an await or into the next job on Tokio's shared pool.
pub(super) fn below_normal<T>(work: impl FnOnce() -> T) -> T {
    struct Restore;
    impl Drop for Restore {
        fn drop(&mut self) {
            // SAFETY: this guard is dropped on the same thread that entered.
            unsafe {
                SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_NORMAL);
            }
        }
    }
    // SAFETY: the pseudo-handle refers to this thread and is never closed.
    let _guard = unsafe {
        let thread = GetCurrentThread();
        if GetThreadPriority(thread) == THREAD_PRIORITY_NORMAL
            && SetThreadPriority(thread, THREAD_PRIORITY_BELOW_NORMAL) != 0
        {
            Some(Restore)
        } else {
            None
        }
    };
    work()
}

pub(super) struct Changes(HANDLE);

// SAFETY: this is an owned kernel notification, not a thread-affine HWND.
// One watcher task holds it and rearms it, even if Tokio moves that task.
unsafe impl Send for Changes {}

impl Changes {
    pub fn open(root: &Path) -> Option<Self> {
        let flags = FILE_NOTIFY_CHANGE_FILE_NAME
            | FILE_NOTIFY_CHANGE_DIR_NAME
            | FILE_NOTIFY_CHANGE_SIZE
            | FILE_NOTIFY_CHANGE_LAST_WRITE;
        // SAFETY: root is NUL terminated and valid for this call.
        let handle = unsafe { FindFirstChangeNotificationW(wide(root).as_ptr(), 1, flags) };
        if handle == INVALID_HANDLE_VALUE {
            return None;
        }
        Some(Self(handle))
    }

    pub fn changed(&self) -> std::io::Result<bool> {
        // SAFETY: the live handle is exclusively owned by this watcher.
        unsafe {
            match WaitForSingleObject(self.0, 0) {
                WAIT_TIMEOUT => Ok(false),
                WAIT_OBJECT_0 if FindNextChangeNotification(self.0) != 0 => Ok(true),
                _ => Err(std::io::Error::last_os_error()),
            }
        }
    }
}

impl Drop for Changes {
    fn drop(&mut self) {
        // SAFETY: only a successful FindFirstChangeNotification creates Self.
        unsafe {
            FindCloseChangeNotification(self.0);
        }
    }
}

fn installed() -> Option<PathBuf> {
    let key = wide(r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\StarCraft II");
    let mut buffer = vec![0u16; 32768];
    let mut size = (buffer.len() * 2) as u32;
    // SAFETY: RegGetValueW writes up to size bytes including a terminator.
    let result = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            key.as_ptr(),
            wide("InstallLocation").as_ptr(),
            RRF_RT_REG_SZ,
            null_mut(),
            buffer.as_mut_ptr().cast(),
            &mut size,
        )
    };
    (result == 0 && size >= 2).then(|| OsString::from_wide(&buffer[..size as usize / 2 - 1]).into())
}

fn game_root() -> Result<PathBuf> {
    installed()
        .or_else(|| {
            let info = dirs::document_dir()?.join("StarCraft II/ExecuteInfo.txt");
            let text = std::fs::read_to_string(info).ok()?;
            let path = Path::new(text.lines().find_map(|line| {
                let (key, value) = line.split_once('=')?;
                (key.trim() == "executable").then(|| value.trim())
            })?);
            if path.file_name()? != "SC2_x64.exe" || path.parent()?.parent()?.file_name()? != "Versions" {
                return None;
            }
            path.parent()?.parent()?.parent().map(Path::to_owned)
        })
        .filter(|path| {
            path.is_absolute() && matches!(path.components().next(),
                Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        })
        .ok_or(Error::GameMissing)
}

pub(super) fn game(build: u32) -> Result<(PathBuf, PathBuf)> {
    installed_version(&game_root()?, build)
}

fn installed_version(root: &Path, build: u32) -> Result<(PathBuf, PathBuf)> {
    // The replay supplies only a numeric version, never an executable or a cwd.
    let support = root.join("Support64");
    let exe = root.join(format!("Versions/Base{build}/SC2_x64.exe"));
    if !support.is_dir() {
        return Err(Error::GameMissing);
    }
    if !exe.is_file() {
        return Err(Error::BuildMissing(build));
    }
    Ok((exe, support))
}

// The port is selected before launch and handed back to Windows. Check
// the accepted socket belongs to our child before sending any replay data.
fn owns_connection(pid: u32, stream: &TcpStream) -> bool {
    let (Ok(server), Ok(client)) = (stream.peer_addr(), stream.local_addr()) else {
        return false;
    };
    if server.ip() != Ipv4Addr::LOCALHOST || client.ip() != Ipv4Addr::LOCALHOST {
        return false;
    }
    let mut size = 16 * 1024;
    for _ in 0..3 {
        if size > 16 * 1024 * 1024 {
            return false;
        }
        let mut words = vec![0u32; (size as usize).div_ceil(4)];
        // SAFETY: this IPv4 table and each of its entries are DWORD-aligned.
        // The writable allocation is at least the supplied size in bytes.
        let result = unsafe {
            GetExtendedTcpTable(
                words.as_mut_ptr().cast(),
                &mut size,
                0,
                AF_INET.into(),
                TCP_TABLE_OWNER_PID_CONNECTIONS,
                0,
            )
        };
        if result == ERROR_INSUFFICIENT_BUFFER {
            continue;
        }
        if result != 0 || words.is_empty() {
            return false;
        }
        let count = words[0] as usize;
        let offset = std::mem::offset_of!(MIB_TCPTABLE_OWNER_PID, table);
        if count > (words.len() * 4).saturating_sub(offset) / size_of::<MIB_TCPROW_OWNER_PID>() {
            return false;
        }
        // SAFETY: bounds checked above, the returned rows contain only u32s.
        let rows = unsafe {
            std::slice::from_raw_parts(
                words
                    .as_ptr()
                    .byte_add(offset)
                    .cast::<MIB_TCPROW_OWNER_PID>(),
                count,
            )
        };
        let local = u32::from_ne_bytes(Ipv4Addr::LOCALHOST.octets());
        return rows.iter().any(|r| {
            r.dwOwningPid == pid
                && r.dwState == MIB_TCP_STATE_ESTAB as u32
                && r.dwLocalAddr == local
                && r.dwRemoteAddr == local
                && u16::from_be(r.dwLocalPort as u16) == server.port()
                && u16::from_be(r.dwRemotePort as u16) == client.port()
        });
    }
    false
}

// Do not pass an inherited shell environment (API keys etc.) to a child.
fn environment() -> Vec<u16> {
    let mut out = Vec::new();
    for key in [
        "ALLUSERSPROFILE",
        "APPDATA",
        "COMPUTERNAME",
        "CommonProgramFiles",
        "CommonProgramFiles(x86)",
        "CommonProgramW6432",
        "HOMEDRIVE",
        "HOMEPATH",
        "LOCALAPPDATA",
        "NUMBER_OF_PROCESSORS",
        "OS",
        "Path",
        "PROCESSOR_ARCHITECTURE",
        "ProgramData",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
        "PUBLIC",
        "SystemDrive",
        "SystemRoot",
        "TEMP",
        "TMP",
        "USERDOMAIN",
        "USERNAME",
        "USERPROFILE",
        "windir",
    ] {
        if let Some(value) = std::env::var_os(key) {
            let mut item = OsString::from(key);
            item.push("=");
            item.push(value);
            out.extend(wide(item));
        }
    }
    out.push(0);
    out
}

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: each handle is owned by this wrapper, closed exactly once.
        unsafe {
            CloseHandle(self.0);
        }
    }
}
unsafe extern "system" fn hide_window(hwnd: HWND, pid: isize) -> i32 {
    // SAFETY: EnumWindows provided this handle. Only our own still-running
    // child may be hidden, never any existing StarCraft II window.
    unsafe {
        let mut owner = 0;
        GetWindowThreadProcessId(hwnd, &mut owner);
        if owner == pid as u32 && IsWindowVisible(hwnd) != 0 {
            ShowWindowAsync(hwnd, SW_HIDE);
        }
    }
    1
}

pub(super) struct Game {
    job: Option<Handle>,
    process: Handle,
    pid: u32,
    _temp: tempfile::TempDir,
}

impl Game {
    pub(super) fn launch(build: u32, data_version: &str, port: u16) -> Result<Self> {
        if data_version.len() != 32 || !data_version.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Error::Version);
        }
        let (exe, support) = game(build)?;
        let temp = tempfile::Builder::new()
            .prefix("adjutant-sc2-")
            .tempdir()
            .map_err(|_| Error::Launch)?;
        let mut args = OsString::from("\"");
        args.push(exe.as_os_str());
        args.push(format!("\" -listen 127.0.0.1 -port {port} -displayMode 0 -windowwidth 640 -windowheight 480 -windowx 32000 -windowy 32000"));
        args.push(format!(" -dataVersion {data_version}"));
        args.push(" -tempDir \"");
        args.push(temp.path());
        args.push("/\"");
        let mut cmd = wide(args);
        let env = environment();
        // SAFETY: all strings and the mutable command line live through the call.
        // Handles aren't inherited. The process cannot execute until assigned to
        // this job. Failure at any step rolls back only our own suspended child.
        unsafe {
            let job = CreateJobObjectW(null(), null());
            if job.is_null() {
                return Err(Error::Launch);
            }
            let job = Handle(job);
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                size_of_val(&info) as u32,
            ) == 0
            {
                return Err(Error::Launch);
            }
            let startup = STARTUPINFOW {
                cb: size_of::<STARTUPINFOW>() as u32,
                dwFlags: STARTF_USESHOWWINDOW,
                wShowWindow: 0,
                ..Default::default()
            };
            let mut pi = PROCESS_INFORMATION::default();
            if CreateProcessW(
                wide(&exe).as_ptr(),
                cmd.as_mut_ptr(),
                null(),
                null(),
                0,
                CREATE_SUSPENDED
                    | CREATE_NO_WINDOW
                    | CREATE_UNICODE_ENVIRONMENT
                    | BELOW_NORMAL_PRIORITY_CLASS,
                env.as_ptr().cast(),
                wide(&support).as_ptr(),
                &startup,
                &mut pi,
            ) == 0
            {
                return Err(Error::Launch);
            }
            let process = Handle(pi.hProcess);
            let thread = Handle(pi.hThread);
            if AssignProcessToJobObject(job.0, process.0) == 0 || ResumeThread(thread.0) == u32::MAX
            {
                TerminateProcess(process.0, 1);
                return Err(Error::Launch);
            }
            Ok(Self {
                job: Some(job),
                process,
                pid: pi.dwProcessId,
                _temp: temp,
            })
        }
    }
    pub(super) fn owns(&self, stream: &TcpStream) -> bool {
        self.running() && owns_connection(self.pid, stream)
    }
    pub(super) fn hide(&self) {
        // SAFETY: callback does not outlive this call. No borrowed pointers.
        if self.running() {
            unsafe {
                EnumWindows(Some(hide_window), self.pid as isize);
            }
        }
    }
    pub(super) fn running(&self) -> bool {
        // SAFETY: the process handle lives until after this call.
        unsafe { WaitForSingleObject(self.process.0, 0) == WAIT_TIMEOUT }
    }
}
impl Drop for Game {
    fn drop(&mut self) {
        drop(self.job.take());
        // SAFETY: release temp files after the child exits.
        unsafe {
            WaitForSingleObject(self.process.0, 3000);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn blocking_worker_has_its_original_priority_after_automatic_capture() {
        // SAFETY: this test queries only the current thread's own priority.
        let priority = || unsafe { GetThreadPriority(GetCurrentThread()) };
        let initial = priority();
        let during = below_normal(priority);
        assert_eq!(priority(), initial);
        if initial == THREAD_PRIORITY_NORMAL {
            assert_eq!(during, THREAD_PRIORITY_BELOW_NORMAL);
        }
    }

    #[test]
    fn exact_local_build_is_required_even_if_a_newer_client_exists() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::create_dir(root.join("Support64")).unwrap();
        std::fs::create_dir_all(root.join("Versions/Base98745")).unwrap();
        std::fs::create_dir(root.join("Versions/Base98310")).unwrap();
        let exe = root.join("Versions/Base98745/SC2_x64.exe");
        std::fs::write(&exe, b"fixture").unwrap();
        assert_eq!(installed_version(root, 98745).unwrap().0, exe);
        assert!(matches!(
            installed_version(root, 98310),
            Err(Error::BuildMissing(98310))
        ));
        assert!(matches!(
            installed_version(root, 97000),
            Err(Error::BuildMissing(97000))
        ));
        assert!(!root.join("Versions/Base97000").exists());
    }

    #[test]
    fn only_accepts_the_process_owning_this_loopback_connection() {
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let _server = listener.accept().unwrap();
        assert!(owns_connection(std::process::id(), &client));
        assert!(!owns_connection(0, &client));
    }
}
