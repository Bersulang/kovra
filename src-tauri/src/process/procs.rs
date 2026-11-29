//! The process table: which processes run below a shell, and ending them.
//!
//! A service is a command typed into a shell, so "the service" is whatever runs below that shell. These helpers walk the
//! table (parent links), remember what has been seen (a child whose parent has already gone is still part of the service),
//! and end a set of processes without touching the shell itself.

use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcInfo {
    pub pid: u32,
    pub ppid: u32,
    pub name: String,
}

/// A process that is known by its id and its start time (ids are reused by the system).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Seen {
    pub pid: u32,
    pub started: u64,
}

/// Every process below `root` (children, grandchildren, ...), not `root` itself.
pub fn descendants(root: u32, table: &[ProcInfo]) -> Vec<u32> {
    let mut kids: HashMap<u32, Vec<u32>> = HashMap::new();
    for p in table {
        if p.pid != p.ppid {
            kids.entry(p.ppid).or_default().push(p.pid);
        }
    }
    let mut out = vec![];
    let mut seen: HashSet<u32> = HashSet::from([root]);
    let mut todo = vec![root];
    while let Some(n) = todo.pop() {
        for &c in kids.get(&n).map(Vec::as_slice).unwrap_or(&[]) {
            if seen.insert(c) {
                out.push(c);
                todo.push(c);
            }
        }
    }
    out.sort_unstable();
    out
}

#[cfg(windows)]
mod imp {
    use super::ProcInfo;
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS};
    use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE};

    pub fn snapshot() -> Vec<ProcInfo> {
        let mut out = vec![];
        // SAFETY: plain Win32 calls; the snapshot handle is closed below and the entry struct is initialised with its size.
        unsafe {
            let h = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if h == INVALID_HANDLE_VALUE {
                return out;
            }
            let mut e: PROCESSENTRY32W = std::mem::zeroed();
            e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut ok = Process32FirstW(h, &mut e);
            while ok != 0 {
                let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                out.push(ProcInfo { pid: e.th32ProcessID, ppid: e.th32ParentProcessID, name: String::from_utf16_lossy(&e.szExeFile[..len]) });
                ok = Process32NextW(h, &mut e);
            }
            CloseHandle(h);
        }
        out
    }

    /// Creation time of a process (100 ns ticks); `None` when it is gone or cannot be opened.
    pub fn start_time(pid: u32) -> Option<u64> {
        // SAFETY: the handle is closed before returning; the FILETIMEs are plain output values.
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return None;
            }
            let (mut c, mut x, mut k, mut u): (FILETIME, FILETIME, FILETIME, FILETIME) = std::mem::zeroed();
            let ok = GetProcessTimes(h, &mut c, &mut x, &mut k, &mut u);
            CloseHandle(h);
            (ok != 0).then(|| (u64::from(c.dwHighDateTime) << 32) | u64::from(c.dwLowDateTime))
        }
    }

    pub fn kill(pid: u32) {
        // SAFETY: the handle is closed right after the call.
        unsafe {
            let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
            if !h.is_null() {
                TerminateProcess(h, 1);
                CloseHandle(h);
            }
        }
    }
}

#[cfg(unix)]
mod imp {
    use super::ProcInfo;
    use std::process::Command;

    pub fn snapshot() -> Vec<ProcInfo> {
        let Ok(out) = Command::new("ps").args(["-eo", "pid=,ppid=,comm="]).output() else { return vec![] };
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| {
                let mut it = l.split_whitespace();
                Some(ProcInfo { pid: it.next()?.parse().ok()?, ppid: it.next()?.parse().ok()?, name: it.next().unwrap_or("").to_string() })
            })
            .collect()
    }

    pub fn start_time(pid: u32) -> Option<u64> {
        let out = Command::new("ps").args(["-o", "lstart=", "-p", &pid.to_string()]).output().ok()?;
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        (!s.is_empty()).then(|| s.bytes().fold(7u64, |h, b| h.wrapping_mul(31).wrapping_add(u64::from(b))))
    }

    pub fn kill(pid: u32) {
        // SAFETY: plain libc call.
        unsafe {
            libc::kill(pid as i32, libc::SIGKILL);
        }
    }
}

pub use imp::{kill, snapshot, start_time};

/// Descendants of `root` right now, as (pid, start time) pairs.
pub fn tree_of(root: u32) -> Vec<Seen> {
    let table = snapshot();
    descendants(root, &table).into_iter().filter_map(|pid| start_time(pid).map(|started| Seen { pid, started })).collect()
}

/// Still the same process (not an unrelated one that got the id later).
pub fn is_same(p: &Seen) -> bool {
    start_time(p.pid) == Some(p.started)
}

/// End the processes (the ones that are still the ones that were seen). Returns how many were ended.
pub fn kill_all(list: &[Seen]) -> usize {
    let mut n = 0;
    for p in list {
        if is_same(p) {
            kill(p.pid);
            n += 1;
        }
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: u32, ppid: u32) -> ProcInfo {
        ProcInfo { pid, ppid, name: String::new() }
    }

    #[test]
    fn descendants_follow_parent_links_and_skip_the_root_and_unrelated_processes() {
        let t = [p(1, 0), p(10, 1), p(11, 10), p(12, 11), p(13, 10), p(20, 1), p(21, 20), p(5, 5)];
        assert_eq!(descendants(10, &t), [11, 12, 13]);
        assert_eq!(descendants(20, &t), [21]);
        assert_eq!(descendants(12, &t), Vec::<u32>::new());
        assert_eq!(descendants(99, &t), Vec::<u32>::new());
        // a process that is its own parent (the idle process) does not loop
        assert_eq!(descendants(5, &t), Vec::<u32>::new());
    }

    #[test]
    fn this_process_is_in_the_table_with_a_start_time() {
        let me = std::process::id();
        assert!(snapshot().iter().any(|x| x.pid == me));
        assert!(start_time(me).is_some());
        assert!(is_same(&Seen { pid: me, started: start_time(me).unwrap() }));
        assert!(!is_same(&Seen { pid: me, started: 1 }));
    }
}
