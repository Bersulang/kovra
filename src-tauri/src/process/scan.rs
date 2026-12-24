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

/// macOS: libproc (`proc_listallpids`, `proc_pidinfo`, `proc_pidpath`, `proc_pidfdinfo`) and `sysctl(KERN_PROCARGS2)`, no
/// helper process. The "session" is the user id: Kovra only looks at the processes of the user it runs as, like it only looks
/// at its own logon session on Windows.
#[cfg(target_os = "macos")]
mod imp {
    use super::{Detail, Ended, Listen, RawProc};
    use std::ffi::{c_int, c_void, CStr};
    use std::mem::{size_of, zeroed};

    const PROC_PIDTBSDINFO: c_int = 3;
    const PROC_PIDTASKINFO: c_int = 4;
    const PROC_PIDVNODEPATHINFO: c_int = 9;
    const PROC_PIDLISTFDS: c_int = 1;
    const PROC_PIDFDSOCKETINFO: c_int = 3;
    const PROX_FDTYPE_SOCKET: u32 = 2;
    const SOCKINFO_TCP: i32 = 2;
    const TSI_S_LISTEN: i32 = 1;

    /// The start of `struct socket_fdinfo` (sys/proc_info.h) up to `tcp_sockinfo.tcpsi_state`, laid out as in C.
    #[repr(C)]
    struct ProcFileInfo {
        openflags: u32,
        status: u32,
        offset: i64,
        ftype: i32,
        guardflags: u32,
    }
    #[repr(C)]
    struct VinfoStat {
        dev: u32,
        mode: u16,
        nlink: u16,
        ino: u64,
        uid: u32,
        gid: u32,
        times: [i64; 8],
        size: i64,
        blocks: i64,
        blksize: i32,
        flags: u32,
        gen_: u32,
        rdev: u32,
        qspare: [i64; 2],
    }
    #[repr(C)]
    struct SockbufInfo {
        cc: u32,
        hiwat: u32,
        mbcnt: u32,
        mbmax: u32,
        lowat: u32,
        flags: i16,
        timeo: i16,
    }
    #[repr(C)]
    struct InSockInfo {
        fport: i32,
        lport: i32,
        gencnt: u64,
        flags: u32,
        flow: u32,
        vflag: u8,
        ip_ttl: u8,
        rfu_1: u32,
        faddr: [u32; 4],
        laddr: [u32; 4],
        v4_tos: u8,
        v6_hlim: u8,
        v6_cksum: i32,
        v6_ifindex: u16,
        v6_hops: i16,
    }
    #[repr(C)]
    struct SocketFdInfoHead {
        pfi: ProcFileInfo,
        stat: VinfoStat,
        so: u64,
        pcb: u64,
        stype: i32,
        protocol: i32,
        family: i32,
        options: i16,
        linger: i16,
        state: i16,
        qlen: i16,
        incqlen: i16,
        qlimit: i16,
        timeo: i16,
        error: u16,
        oobmark: u32,
        rcv: SockbufInfo,
        snd: SockbufInfo,
        kind: i32,
        rfu_1: u32,
        // soi_proto: the union starts here (8-aligned); for TCP it is tcp_sockinfo { in_sockinfo; int state; ... }
        tcp_in: InSockInfo,
        tcp_state: i32,
    }
    /// What `proc_pidfdinfo` may write for a socket: the whole `socket_fdinfo` (its union is large), with room to spare.
    #[repr(C, align(8))]
    struct SocketBuf([u8; 1600]);

    fn bsd(pid: u32) -> Option<libc::proc_bsdinfo> {
        // SAFETY: the struct is a plain output value whose size is passed.
        unsafe {
            let mut b: libc::proc_bsdinfo = zeroed();
            let n = libc::proc_pidinfo(pid as c_int, PROC_PIDTBSDINFO, 0, &mut b as *mut _ as *mut c_void, size_of::<libc::proc_bsdinfo>() as c_int);
            (n as usize == size_of::<libc::proc_bsdinfo>()).then_some(b)
        }
    }

    pub(crate) fn task(pid: u32) -> Option<libc::proc_taskinfo> {
        // SAFETY: as above.
        unsafe {
            let mut t: libc::proc_taskinfo = zeroed();
            let n = libc::proc_pidinfo(pid as c_int, PROC_PIDTASKINFO, 0, &mut t as *mut _ as *mut c_void, size_of::<libc::proc_taskinfo>() as c_int);
            (n as usize == size_of::<libc::proc_taskinfo>()).then_some(t)
        }
    }

    fn started(b: &libc::proc_bsdinfo) -> u64 {
        b.pbi_start_tvsec * 1000 + b.pbi_start_tvusec / 1000
    }

    fn path_of(pid: u32) -> Option<String> {
        let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: the buffer has the size passed.
        let n = unsafe { libc::proc_pidpath(pid as c_int, buf.as_mut_ptr() as *mut c_void, buf.len() as u32) };
        (n > 0).then(|| String::from_utf8_lossy(&buf[..n as usize]).into_owned())
    }

    fn name_of(b: &libc::proc_bsdinfo) -> String {
        // pbi_name is the long name (32 bytes), pbi_comm the short one (16): take whichever is set
        let raw = if b.pbi_name[0] != 0 { &b.pbi_name[..] } else { &b.pbi_comm[..] };
        let bytes: Vec<u8> = raw.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
        String::from_utf8_lossy(&bytes).into_owned()
    }

    pub fn my_session() -> Option<u32> {
        // SAFETY: plain call.
        Some(unsafe { libc::getuid() })
    }

    /// The processes of one process group (the shell of a terminal and everything below it).
    pub fn pids_in_group(pgid: u32) -> Vec<u32> {
        pids().into_iter().filter(|p| bsd(*p).is_some_and(|b| b.pbi_pgid == pgid)).collect()
    }

    pub fn created_ms(pid: u32) -> Option<u64> {
        bsd(pid).map(|b| started(&b))
    }

    /// Start time in µs since the epoch (what tells a process from an older one of the same id).
    pub fn started_us(pid: u32) -> Option<u64> {
        bsd(pid).map(|b| b.pbi_start_tvsec * 1_000_000 + b.pbi_start_tvusec)
    }

    /// Every process as (id, parent id, name).
    pub fn parents() -> Vec<(u32, u32, String)> {
        pids().into_iter().filter_map(|pid| bsd(pid).map(|b| (pid, b.pbi_ppid, name_of(&b)))).collect()
    }

    pub fn pids() -> Vec<u32> {
        // SAFETY: the first call asks for the count; the buffer then has room for more than that.
        unsafe {
            let n = libc::proc_listallpids(std::ptr::null_mut(), 0);
            if n <= 0 {
                return vec![];
            }
            let mut v = vec![0 as c_int; n as usize + 64];
            let got = libc::proc_listallpids(v.as_mut_ptr() as *mut c_void, (v.len() * size_of::<c_int>()) as c_int);
            v.truncate(got.max(0) as usize);
            v.into_iter().filter(|p| *p > 0).map(|p| p as u32).collect()
        }
    }

    pub fn table() -> Vec<RawProc> {
        pids()
            .into_iter()
            .filter_map(|pid| {
                let b = bsd(pid)?;
                let exe = path_of(pid);
                let name = exe.as_deref().and_then(|e| e.rsplit('/').next()).map(str::to_string).filter(|n| !n.is_empty()).unwrap_or_else(|| name_of(&b));
                Some(RawProc {
                    pid,
                    ppid: b.pbi_ppid,
                    name,
                    created_ms: Some(started(&b)),
                    session: Some(b.pbi_uid),
                    exe,
                    mem: task(pid).map(|t| t.pti_resident_size).unwrap_or(0),
                })
            })
            .collect()
    }

    /// `KERN_PROCARGS2`: argc, the executable path, padding, then argc NUL-terminated arguments (then the environment).
    fn cmdline(pid: u32) -> Option<String> {
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as c_int];
        let mut size: libc::size_t = 0;
        // SAFETY: sysctl with a null buffer reports the size; the second call writes at most `size` bytes.
        unsafe {
            if libc::sysctl(mib.as_mut_ptr(), 3, std::ptr::null_mut(), &mut size, std::ptr::null_mut(), 0) != 0 || size < 4 {
                return None;
            }
            let mut buf = vec![0u8; size];
            if libc::sysctl(mib.as_mut_ptr(), 3, buf.as_mut_ptr() as *mut c_void, &mut size, std::ptr::null_mut(), 0) != 0 {
                return None;
            }
            buf.truncate(size);
            let argc = i32::from_ne_bytes(buf[..4].try_into().ok()?) as usize;
            let mut rest = &buf[4..];
            // skip the exec path and the NULs after it
            let end = rest.iter().position(|c| *c == 0)?;
            rest = &rest[end..];
            let start = rest.iter().position(|c| *c != 0)?;
            rest = &rest[start..];
            let mut args = Vec::with_capacity(argc);
            for _ in 0..argc {
                let Some(e) = rest.iter().position(|c| *c == 0) else { break };
                let a = String::from_utf8_lossy(&rest[..e]).into_owned();
                args.push(if a.is_empty() || a.contains([' ', '"', '\'']) { format!("\"{}\"", a.replace('"', "\\\"")) } else { a });
                rest = &rest[e + 1..];
            }
            (!args.is_empty()).then(|| args.join(" "))
        }
    }

    fn cwd(pid: u32) -> Option<String> {
        // SAFETY: the struct is a plain output value whose size is passed; the path is NUL-terminated by the kernel.
        unsafe {
            let mut v: libc::proc_vnodepathinfo = zeroed();
            let n = libc::proc_pidinfo(pid as c_int, PROC_PIDVNODEPATHINFO, 0, &mut v as *mut _ as *mut c_void, size_of::<libc::proc_vnodepathinfo>() as c_int);
            if n as usize != size_of::<libc::proc_vnodepathinfo>() {
                return None;
            }
            let p = CStr::from_ptr(v.pvi_cdir.vip_path.as_ptr() as *const libc::c_char).to_string_lossy().into_owned();
            (!p.is_empty()).then_some(p)
        }
    }

    pub fn detail(pid: u32) -> Detail {
        Detail { cmdline: cmdline(pid), cwd: cwd(pid) }
    }

    /// The TCP ports `pid` listens on.
    pub fn listening_ports(pid: u32) -> Vec<u16> {
        let mut out = vec![];
        // SAFETY: the buffers have the sizes passed; the socket buffer is larger than any socket_fdinfo.
        unsafe {
            let n = libc::proc_pidinfo(pid as c_int, PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0);
            if n <= 0 {
                return out;
            }
            let cap = n as usize / size_of::<libc::proc_fdinfo>() + 16;
            let mut fds: Vec<libc::proc_fdinfo> = vec![zeroed(); cap];
            let got = libc::proc_pidinfo(pid as c_int, PROC_PIDLISTFDS, 0, fds.as_mut_ptr() as *mut c_void, (cap * size_of::<libc::proc_fdinfo>()) as c_int);
            if got <= 0 {
                return out;
            }
            fds.truncate(got as usize / size_of::<libc::proc_fdinfo>());
            for fd in fds.iter().filter(|f| f.proc_fdtype == PROX_FDTYPE_SOCKET) {
                let mut buf = SocketBuf([0; 1600]);
                let w = libc::proc_pidfdinfo(pid as c_int, fd.proc_fd, PROC_PIDFDSOCKETINFO, buf.0.as_mut_ptr() as *mut c_void, buf.0.len() as c_int);
                if w <= 0 || (w as usize) < size_of::<SocketFdInfoHead>() {
                    continue;
                }
                let head = &*(buf.0.as_ptr() as *const SocketFdInfoHead);
                if head.kind == SOCKINFO_TCP && head.tcp_state == TSI_S_LISTEN && (head.family == libc::AF_INET || head.family == libc::AF_INET6) {
                    let port = u16::from_be(head.tcp_in.lport as u16);
                    if port != 0 {
                        out.push(port);
                    }
                }
            }
        }
        out
    }

    pub fn listeners() -> Vec<Listen> {
        // SAFETY: plain call.
        let me = unsafe { libc::getuid() };
        let mut v: Vec<Listen> = pids()
            .into_iter()
            .filter(|p| bsd(*p).is_some_and(|b| b.pbi_uid == me))
            .flat_map(|pid| listening_ports(pid).into_iter().map(move |port| Listen { pid, port }))
            .collect();
        v.sort_by_key(|l| (l.port, l.pid));
        v.dedup();
        v
    }

    /// SIGTERM, then SIGKILL if it is still there after 3 s. The start time is checked first, so a reused id is never hit.
    pub fn end(pid: u32, created_ms: u64) -> Ended {
        match super::imp::created_ms(pid) {
            None => return Ended::Gone,
            Some(c) if c != created_ms => return Ended::Reused,
            _ => {}
        }
        let send = |sig| {
            // SAFETY: plain call.
            if unsafe { libc::kill(pid as i32, sig) } == 0 { 0 } else { std::io::Error::last_os_error().raw_os_error().unwrap_or(0) }
        };
        match send(libc::SIGTERM) {
            0 => {}
            libc::ESRCH => return Ended::Gone,
            libc::EPERM => return Ended::Denied,
            e => return Ended::Failed(e as u32),
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while std::time::Instant::now() < deadline {
            if super::imp::created_ms(pid) != Some(created_ms) {
                return Ended::Done;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let _ = send(libc::SIGKILL);
        Ended::Done
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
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
/// macOS: the task info (CPU times, resident memory) of a process.
#[cfg(target_os = "macos")]
pub(crate) use imp::task as task_info;
#[cfg(target_os = "macos")]
pub(crate) use imp::{parents, pids_in_group, started_us};

#[cfg(all(test, target_os = "macos"))]
mod mac_tests {
    use super::*;

    #[test]
    fn this_process_is_readable_and_its_listener_is_found() {
        let me = std::process::id();
        let t = table();
        let mine = t.iter().find(|p| p.pid == me).expect("in the table");
        assert!(mine.created_ms.is_some() && mine.exe.is_some() && mine.mem > 0);
        assert_eq!(mine.session, my_session());
        assert_eq!(mine.ppid, std::os::unix::process::parent_id());
        let d = detail(me);
        assert!(d.cmdline.as_deref().is_some_and(|c| !c.is_empty()), "command line");
        let cwd = std::env::current_dir().unwrap().canonicalize().unwrap();
        assert_eq!(d.cwd.map(std::path::PathBuf::from).map(|p| p.canonicalize().unwrap()), Some(cwd));
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        assert!(listeners().contains(&Listen { pid: me, port }));
        drop(l);
        assert!(!listeners().contains(&Listen { pid: me, port }));
    }

    #[test]
    fn a_process_that_was_reused_or_is_gone_is_not_touched() {
        let me = std::process::id();
        assert_eq!(end(me, created_ms(me).unwrap() + 5000), Ended::Reused);
        assert_eq!(end(0x7fff_fff0, 1), Ended::Gone);
        let mut child = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let pid = child.id();
        assert_eq!(end(pid, created_ms(pid).unwrap()), Ended::Done);
        assert!(child.wait().is_ok());
    }
}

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
