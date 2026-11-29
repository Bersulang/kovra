//! Reading what other programs run: the process table with start times, sessions,
//! image paths and memory, the command line and working directory of a process, the table of TCP listeners, and ending a
//! process that is still the one that was seen.
//!
//! Windows API only (no crate): Toolhelp for the table, `GetProcessTimes` / `QueryFullProcessImageNameW` /
//! `GetProcessMemoryInfo` per process, `NtQueryInformationProcess` for the command line (works with the limited access right
//! that is granted for most processes) and for the PEB, whose parameters hold the working directory (needs read access to the
//! process: processes of other users and elevated ones refuse it and are shown as unreadable), `GetExtendedTcpTable` for the
//! listeners. Other systems have no scanner: the table is empty there.

/// One process of the table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawProc {
    pub pid: u32,
    pub ppid: u32,
    pub name: String,
    /// Creation time, ms since the Unix epoch. `None`: the process cannot be opened (system and protected processes).
    pub created_ms: Option<u64>,
    /// Terminal-services session; `None` when the system does not say.
    pub session: Option<u32>,
    /// Full path of the program.
    pub exe: Option<String>,
    /// Working set, bytes.
    pub mem: u64,
}

/// What a process was started with. `None` fields: not readable (no access, or the process is gone).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Detail {
    pub cmdline: Option<String>,
    pub cwd: Option<String>,
}

/// A TCP socket in the LISTEN state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Listen {
    pub pid: u32,
    pub port: u16,
}

/// What happened when a process was ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ended {
    /// It was ended (and has gone, or is going).
    Done,
    /// It had already exited.
    Gone,
    /// Another program holds that process id now (the id was reused): nothing was touched.
    Reused,
    /// Access denied: the process runs with more rights than Kovra.
    Denied,
    Failed(u32),
}

#[cfg(windows)]
mod imp {
    use super::{Detail, Ended, Listen, RawProc};
    use std::ffi::c_void;
    use windows_sys::Wdk::System::Threading::NtQueryInformationProcess;
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, GetLastError, HANDLE};
    use windows_sys::Win32::NetworkManagement::IpHelper::{GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER};
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};
    use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
    use windows_sys::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId;
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcessId, GetExitCodeProcess, GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject,
        PROCESS_QUERY_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE, PROCESS_VM_READ,
    };

    const ERROR_ACCESS_DENIED: u32 = 5;
    const ERROR_INVALID_PARAMETER: u32 = 87;
    /// `SYNCHRONIZE`: lets `WaitForSingleObject` wait for the end of the process.
    const SYNCHRONIZE: u32 = 0x0010_0000;
    /// Between 1601-01-01 (FILETIME) and 1970-01-01, in ms.
    const EPOCH_DIFF_MS: u64 = 11_644_473_600_000;
    const PROCESS_COMMAND_LINE_INFORMATION: i32 = 60;

    struct Handle(HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            // SAFETY: the handle came from OpenProcess and is closed exactly once.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    fn open(access: u32, pid: u32) -> Option<Handle> {
        // SAFETY: plain Win32 call; a null result is "cannot open".
        let h = unsafe { OpenProcess(access, 0, pid) };
        (!h.is_null()).then_some(Handle(h))
    }

    fn created_of(h: &Handle) -> Option<u64> {
        // SAFETY: the FILETIMEs are plain output values.
        unsafe {
            let (mut c, mut x, mut k, mut u): (FILETIME, FILETIME, FILETIME, FILETIME) = std::mem::zeroed();
            if GetProcessTimes(h.0, &mut c, &mut x, &mut k, &mut u) == 0 {
                return None;
            }
            let ticks = (u64::from(c.dwHighDateTime) << 32) | u64::from(c.dwLowDateTime);
            (ticks / 10_000).checked_sub(EPOCH_DIFF_MS)
        }
    }

    fn image_of(h: &Handle) -> Option<String> {
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        // SAFETY: `buf` has `len` units; the call writes at most that many and updates `len`.
        let ok = unsafe { QueryFullProcessImageNameW(h.0, 0, buf.as_mut_ptr(), &mut len) };
        (ok != 0).then(|| String::from_utf16_lossy(&buf[..len as usize]))
    }

    fn working_set(h: &Handle) -> u64 {
        // SAFETY: the struct is zeroed and its size is passed.
        unsafe {
            let mut c: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
            c.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
            if GetProcessMemoryInfo(h.0, &mut c, c.cb) == 0 { 0 } else { c.WorkingSetSize as u64 }
        }
    }

    fn session_of(pid: u32) -> Option<u32> {
        let mut s = 0u32;
        // SAFETY: plain call with an output value.
        (unsafe { ProcessIdToSessionId(pid, &mut s) } != 0).then_some(s)
    }

    pub fn my_session() -> Option<u32> {
        // SAFETY: plain call.
        session_of(unsafe { GetCurrentProcessId() })
    }

    pub fn created_ms(pid: u32) -> Option<u64> {
        open(PROCESS_QUERY_LIMITED_INFORMATION, pid).and_then(|h| created_of(&h))
    }

    pub fn table() -> Vec<RawProc> {
        super::super::procs::snapshot()
            .into_iter()
            .filter_map(|p| {
                let h = open(PROCESS_QUERY_LIMITED_INFORMATION, p.pid);
                // a process that has ended is no process, even when a handle keeps its object in the table
                if h.as_ref().is_some_and(exited) {
                    return None;
                }
                Some(RawProc {
                    pid: p.pid,
                    ppid: p.ppid,
                    name: p.name,
                    created_ms: h.as_ref().and_then(created_of),
                    session: session_of(p.pid),
                    exe: h.as_ref().and_then(image_of),
                    mem: h.as_ref().map(working_set).unwrap_or(0),
                })
            })
            .collect()
    }

    fn read<T: Copy>(h: &Handle, addr: usize) -> Option<T> {
        // SAFETY: reads `size_of::<T>()` bytes of the other process into a local `T` (plain data); a failure is `None`.
        unsafe {
            let mut v: T = std::mem::zeroed();
            let mut got = 0usize;
            let ok = ReadProcessMemory(h.0, addr as *const c_void, &mut v as *mut T as *mut c_void, std::mem::size_of::<T>(), &mut got);
            (ok != 0 && got == std::mem::size_of::<T>()).then_some(v)
        }
    }

    /// `UNICODE_STRING` of a 64-bit process.
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct UStr {
        len: u16,
        max: u16,
        buf: u64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Pbi {
        exit: isize,
        peb: usize,
        affinity: usize,
        priority: isize,
        pid: usize,
        parent: usize,
    }

    fn cmdline_of(h: &Handle) -> Option<String> {
        let mut need = 0u32;
        // SAFETY: the first call only asks for the size; the second fills a buffer of that size, which starts with a
        // UNICODE_STRING that points into the same buffer.
        unsafe {
            NtQueryInformationProcess(h.0, PROCESS_COMMAND_LINE_INFORMATION, std::ptr::null_mut(), 0, &mut need);
            if need < std::mem::size_of::<UStr>() as u32 || need > 1 << 20 {
                return None;
            }
            let mut buf = vec![0u64; (need as usize).div_ceil(8)];
            let st = NtQueryInformationProcess(h.0, PROCESS_COMMAND_LINE_INFORMATION, buf.as_mut_ptr() as *mut c_void, need, &mut need);
            if st < 0 {
                return None;
            }
            let us = *(buf.as_ptr() as *const UStr);
            let base = buf.as_ptr() as usize;
            let (start, len) = (us.buf as usize, us.len as usize);
            let end = start.checked_add(len)?;
            if len == 0 || start < base || end > base + buf.len() * 8 {
                return None;
            }
            let bytes = std::slice::from_raw_parts(start as *const u8, len);
            let units: Vec<u16> = bytes.as_chunks::<2>().0.iter().map(|c| u16::from_ne_bytes(*c)).collect();
            Some(String::from_utf16_lossy(&units))
        }
    }

    fn cwd_of(h: &Handle) -> Option<String> {
        // PEB.ProcessParameters is at 0x20 and RTL_USER_PROCESS_PARAMETERS.CurrentDirectory.DosPath at 0x38 (64-bit layout)
        let mut pbi: Pbi = unsafe { std::mem::zeroed() };
        let mut ret = 0u32;
        // SAFETY: class 0 (ProcessBasicInformation) fills a PROCESS_BASIC_INFORMATION, which `Pbi` mirrors.
        let st = unsafe { NtQueryInformationProcess(h.0, 0, &mut pbi as *mut Pbi as *mut c_void, std::mem::size_of::<Pbi>() as u32, &mut ret) };
        if st < 0 || pbi.peb == 0 {
            return None;
        }
        let params: u64 = read(h, pbi.peb.checked_add(0x20)?)?;
        if params == 0 {
            return None;
        }
        let us_addr = usize::try_from(params).ok()?.checked_add(0x38)?;
        let us: UStr = read(h, us_addr)?;
        let bytes = (us.len as usize) & !1;
        if bytes == 0 || bytes > 32_768 || us.buf == 0 {
            return None;
        }
        let mut units = vec![0u16; bytes / 2];
        let mut got = 0usize;
        // SAFETY: `units` has room for `bytes` bytes (`bytes` is even and equals `units.len() * 2`).
        let ok = unsafe {
            ReadProcessMemory(h.0, us.buf as usize as *const c_void, units.as_mut_ptr() as *mut c_void, bytes, &mut got)
        };
        (ok != 0).then(|| String::from_utf16_lossy(&units[..(got / 2).min(units.len())]).trim_end_matches('\\').to_string())
    }

    pub fn detail(pid: u32) -> Detail {
        let cmdline = open(PROCESS_QUERY_LIMITED_INFORMATION, pid).and_then(|h| cmdline_of(&h));
        let cwd = open(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, pid).and_then(|h| cwd_of(&h));
        Detail { cmdline, cwd }
    }

    fn tcp_table(family: u32) -> Vec<u8> {
        let mut size = 0u32;
        // SAFETY: the first call returns the needed size; the second fills a buffer of that size (retried when the table grew).
        unsafe {
            for _ in 0..4 {
                let mut buf = vec![0u8; size as usize];
                let rc = GetExtendedTcpTable(buf.as_mut_ptr() as *mut c_void, &mut size, 0, family, TCP_TABLE_OWNER_PID_LISTENER, 0);
                match rc {
                    0 => return buf,
                    122 => size += 4096, // ERROR_INSUFFICIENT_BUFFER: asked again with the size the call reported (plus room)
                    _ => return vec![],
                }
            }
        }
        vec![]
    }

    pub fn listeners() -> Vec<Listen> {
        let mut out = vec![];
        let port = |p: u32| u16::from_be((p & 0xffff) as u16);
        let v4 = tcp_table(u32::from(AF_INET));
        if v4.len() >= 4 {
            let n = u32::from_ne_bytes([v4[0], v4[1], v4[2], v4[3]]) as usize;
            let row = std::mem::size_of::<MIB_TCPROW_OWNER_PID>();
            for i in 0..n.min((v4.len() - 4) / row) {
                // SAFETY: the index is inside the buffer the call filled; the row is plain data (unaligned read).
                let r: MIB_TCPROW_OWNER_PID = unsafe { std::ptr::read_unaligned(v4.as_ptr().add(4 + i * row) as *const MIB_TCPROW_OWNER_PID) };
                out.push(Listen { pid: r.dwOwningPid, port: port(r.dwLocalPort) });
            }
        }
        let v6 = tcp_table(u32::from(AF_INET6));
        if v6.len() >= 4 {
            let n = u32::from_ne_bytes([v6[0], v6[1], v6[2], v6[3]]) as usize;
            let row = std::mem::size_of::<MIB_TCP6ROW_OWNER_PID>();
            for i in 0..n.min((v6.len() - 4) / row) {
                // SAFETY: as above.
                let r: MIB_TCP6ROW_OWNER_PID = unsafe { std::ptr::read_unaligned(v6.as_ptr().add(4 + i * row) as *const MIB_TCP6ROW_OWNER_PID) };
                out.push(Listen { pid: r.dwOwningPid, port: port(r.dwLocalPort) });
            }
        }
        out.sort_unstable_by_key(|l| (l.port, l.pid));
        out.dedup();
        out
    }

    /// The process has ended or is ending (Windows refuses `OpenProcess` with "access denied" for one that is on its way out).
    fn has_exited(pid: u32) -> bool {
        open(PROCESS_QUERY_LIMITED_INFORMATION, pid).is_some_and(|h| exited(&h))
    }

    /// Ended, but the object is still there because someone holds a handle to it.
    fn exited(h: &Handle) -> bool {
        const STILL_ACTIVE: u32 = 259;
        let mut code = 0u32;
        // SAFETY: plain call with an output value.
        unsafe { GetExitCodeProcess(h.0, &mut code) != 0 && code != STILL_ACTIVE }
    }

    /// End the process `pid` if it still is the one created at `created_ms`; waits up to 3 s for it to be gone. The check
    /// and the end use the same handle, so an id that is reused in between cannot be hit.
    pub fn end(pid: u32, created_ms: u64) -> Ended {
        let Some(h) = open(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, pid) else {
            // SAFETY: plain call.
            return match unsafe { GetLastError() } {
                ERROR_ACCESS_DENIED if has_exited(pid) => Ended::Gone,
                ERROR_ACCESS_DENIED => Ended::Denied,
                ERROR_INVALID_PARAMETER => Ended::Gone,
                e => Ended::Failed(e),
            };
        };
        if created_of(&h) != Some(created_ms) {
            return Ended::Reused;
        }
        // SAFETY: the handle is valid and has the terminate right.
        unsafe {
            if TerminateProcess(h.0, 1) == 0 {
                return match GetLastError() {
                    ERROR_ACCESS_DENIED if has_exited(pid) => Ended::Gone,
                    ERROR_ACCESS_DENIED => Ended::Denied,
                    e => Ended::Failed(e),
                };
            }
            WaitForSingleObject(h.0, 3000);
        }
        Ended::Done
    }
}

#[cfg(not(windows))]
mod imp {
    use super::{Detail, Ended, Listen, RawProc};

    pub fn my_session() -> Option<u32> {
        None
    }
    pub fn created_ms(_pid: u32) -> Option<u64> {
        None
    }
    pub fn table() -> Vec<RawProc> {
        vec![]
    }
    pub fn detail(_pid: u32) -> Detail {
        Detail::default()
    }
    pub fn listeners() -> Vec<Listen> {
        vec![]
    }
    pub fn end(_pid: u32, _created_ms: u64) -> Ended {
        Ended::Failed(0)
    }
}

/// The session Kovra itself runs in.
pub use imp::my_session;
/// Creation time (ms since the epoch) of a process, `None` when it is gone or cannot be opened.
pub use imp::created_ms;
/// Every process, with start time, session, image path and memory.
pub use imp::table;
/// Command line and working directory of a process.
pub use imp::detail;
/// The TCP listeners (IPv4 and IPv6), sorted and without duplicates.
pub use imp::listeners;
/// End a process if it still is the one created at that time.
pub use imp::end;

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn this_process_is_readable_and_its_listener_is_found() {
        let me = std::process::id();
        let t = table();
        let mine = t.iter().find(|p| p.pid == me).expect("in the table");
        assert!(mine.created_ms.is_some() && mine.exe.is_some() && mine.mem > 0);
        assert_eq!(mine.session, my_session());
        let d = detail(me);
        assert!(d.cmdline.as_deref().is_some_and(|c| !c.is_empty()), "command line");
        let cwd = std::env::current_dir().unwrap();
        assert_eq!(d.cwd.as_deref().map(|c| c.to_lowercase()), Some(cwd.to_string_lossy().trim_start_matches(r"\\?\").trim_end_matches('\\').to_lowercase()));
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        assert!(listeners().contains(&Listen { pid: me, port }));
        drop(l);
        assert!(!listeners().contains(&Listen { pid: me, port }));
    }

    #[test]
    fn a_process_that_was_reused_or_is_gone_is_not_touched() {
        let me = std::process::id();
        // wrong start time: the id belongs to someone else now
        assert_eq!(end(me, created_ms(me).unwrap() + 5000), Ended::Reused);
        // an id that is not in use
        assert!(matches!(end(0x7fff_fff0, 1), Ended::Gone | Ended::Failed(_)));
    }
}
