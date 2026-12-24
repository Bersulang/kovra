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

/// Every process below `root` (children, grandchildren, ...), not `root` itself, with its start time (`started` looks it up).
///
/// The system keeps the id of a parent that has ended, and gives ids out again: a program that has been running for days can
/// name as its parent an id that a new process has just got. A process that is older than its "parent" is therefore not its
/// child, and neither is one whose age (or whose parent's) cannot be read.
pub fn descendants(root: u32, table: &[ProcInfo], started: &dyn Fn(u32) -> Option<u64>) -> Vec<Seen> {
    let Some(born) = started(root) else { return vec![] };
    let mut kids: HashMap<u32, Vec<u32>> = HashMap::new();
    for p in table {
        if p.pid != p.ppid {
            kids.entry(p.ppid).or_default().push(p.pid);
        }
    }
    let mut out: Vec<Seen> = vec![];
    let mut seen: HashSet<u32> = HashSet::from([root]);
    let mut todo = vec![Seen { pid: root, started: born }];
    while let Some(parent) = todo.pop() {
        for &c in kids.get(&parent.pid).map(Vec::as_slice).unwrap_or(&[]) {
            if !seen.contains(&c)
                && let Some(born) = started(c)
                && born >= parent.started
            {
                seen.insert(c);
                let child = Seen { pid: c, started: born };
                out.push(child);
                todo.push(child);
            }
        }
    }
    out.sort_unstable_by_key(|s| s.pid);
    out
}

#[cfg(windows)]
mod imp {
    use super::ProcInfo;
    use std::collections::HashSet;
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

    /// The processes that show a window.
    pub fn with_windows() -> HashSet<u32> {
        use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM};
        use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowThreadProcessId, IsWindowVisible};
        unsafe extern "system" fn each(w: HWND, out: LPARAM) -> BOOL {
            // SAFETY: `out` is the set below, alive for the whole enumeration and used by this thread only.
            unsafe {
                if IsWindowVisible(w) != 0 {
                    let mut pid = 0u32;
                    GetWindowThreadProcessId(w, &mut pid);
                    (*(out as *mut HashSet<u32>)).insert(pid);
                }
            }
            1
        }
        let mut out = HashSet::new();
        // SAFETY: the callback only runs during the call.
        unsafe { EnumWindows(Some(each), &mut out as *mut HashSet<u32> as LPARAM) };
        out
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

/// macOS: libproc, no helper process (this runs several times a second for every service).
#[cfg(target_os = "macos")]
mod imp {
    use super::ProcInfo;
    use crate::process::scan;

    pub fn snapshot() -> Vec<ProcInfo> {
        scan::parents().into_iter().map(|(pid, ppid, name)| ProcInfo { pid, ppid, name }).collect()
    }

    /// Start time of a process (µs since the epoch); `None` when it is gone.
    pub fn start_time(pid: u32) -> Option<u64> {
        scan::started_us(pid)
    }

    pub fn kill(pid: u32) {
        // SAFETY: plain libc call.
        unsafe {
            libc::kill(pid as i32, libc::SIGKILL);
        }
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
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

    /// Start time of a process (clock ticks since the system started); `None` when it is gone.
    pub fn start_time(pid: u32) -> Option<u64> {
        let s = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        // the 22nd field; the 2nd is the name in parentheses and may contain spaces and parentheses itself
        s[s.rfind(')')? + 1..].split_whitespace().nth(19)?.parse().ok()
    }

    pub fn kill(pid: u32) {
        // SAFETY: plain libc call.
        unsafe {
            libc::kill(pid as i32, libc::SIGKILL);
        }
    }
}

pub use imp::{kill, snapshot, start_time};
#[cfg(windows)]
pub use imp::with_windows;

/// The processes that show a window. Elsewhere a program with windows is started by the system and is below no shell.
#[cfg(not(windows))]
pub fn with_windows() -> HashSet<u32> {
    HashSet::new()
}

/// Descendants of `root` right now, as (pid, start time) pairs.
pub fn tree_of(root: u32) -> Vec<Seen> {
    descendants(root, &snapshot(), &start_time)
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
        let below = |root| descendants(root, &t, &|pid| Some(u64::from(pid))).into_iter().map(|s| s.pid).collect::<Vec<_>>();
        assert_eq!(below(10), [11, 12, 13]);
        assert_eq!(below(20), [21]);
        assert_eq!(below(12), Vec::<u32>::new());
        assert_eq!(below(99), Vec::<u32>::new());
        // a process that is its own parent (the idle process) does not loop
        assert_eq!(below(5), Vec::<u32>::new());
    }

    #[test]
    fn a_process_older_than_its_supposed_parent_is_not_its_child() {
        // the shell (10) and its child (11) got ids that long-gone parents of 30 and 31 had; 32 was started by 31
        let t = [p(10, 1), p(11, 10), p(12, 11), p(30, 10), p(31, 11), p(32, 31), p(40, 10)];
        let born = |pid| match pid {
            10 => Some(1000),
            11 => Some(1000), // (the clock is coarse: a child can have the time of its parent)
            12 => Some(1200),
            30 => Some(5),
            31 => Some(999),
            32 => Some(1500),
            _ => None, // 40 cannot be read
        };
        let below: Vec<u32> = descendants(10, &t, &born).into_iter().map(|s| s.pid).collect();
        assert_eq!(below, [11, 12]);
        assert!(descendants(40, &t, &born).is_empty(), "nothing is known to be below a process that cannot be read");
    }

    #[test]
    fn start_times_are_in_order_and_a_child_is_found_below_its_parent() {
        let me = std::process::id();
        #[cfg(windows)]
        let mut child = std::process::Command::new("ping").args(["-n", "20", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
        #[cfg(unix)]
        let mut child = std::process::Command::new("sleep").arg("20").spawn().unwrap();
        let born = start_time(child.id());
        let found = tree_of(me).iter().any(|s| s.pid == child.id());
        let _ = child.kill();
        let _ = child.wait();
        assert!(born >= start_time(me) && born.is_some());
        assert!(found);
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
