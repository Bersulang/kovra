//! Nothing started by Kovra outlives Kovra.
//!
//! Kovra puts **itself** into a Job Object created with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, once, at start. Every
//! process it starts afterwards (the shells of the services and terminals, and what they run) inherits the job, so there is
//! no window between "started" and "put into the job" in which a grandchild could escape. The handle is never closed: when
//! Kovra ends in any way (exit, crash, being killed) Windows closes it and ends everything that is still in the job.
//!
//! The alternative (create every shell suspended and put it into its own job) is not possible through `portable-pty`,
//! which creates the process itself.
//!
//! What the user opens *from* Kovra (VS Code, a terminal window, the browser) is not Kovra's to end: [`spawn_outside`] starts
//! it outside the job.

use std::sync::OnceLock;
#[cfg(windows)]
use std::sync::atomic::{AtomicBool, Ordering};

/// Terminals are created under the read side; [`spawn_outside`] opens the job for a moment under the write side. So no shell is
/// ever started (and put into its own job) while Kovra's job lets processes out.
static GATE: std::sync::RwLock<()> = std::sync::RwLock::new(());

/// Held while a terminal is created: nothing can leave the job in that time.
pub fn keep_in() -> std::sync::RwLockReadGuard<'static, ()> {
    GATE.read().unwrap_or_else(|e| e.into_inner())
}

/// The handle of Kovra's own kill-on-close job (as an integer, so it can live in a static), `None` when joining failed.
#[cfg(windows)]
static JOINED: OnceLock<Option<usize>> = OnceLock::new();
#[cfg(unix)]
static JOINED: OnceLock<bool> = OnceLock::new();
/// [`let_new_processes_out`] was called: the job stays open.
#[cfg(windows)]
static RELEASED: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
fn set_job_limits(job: usize, flags: u32) -> bool {
    use std::ffi::c_void;
    use windows_sys::Win32::System::JobObjects::{JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation, SetInformationJobObject};
    // SAFETY: plain Win32 call on a job handle this process owns and never closes.
    unsafe {
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = flags;
        SetInformationJobObject(
            job as _,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) != 0
    }
}

/// Join the kill-on-close job (once per process). `false`: not possible here (the process is in a job that does not allow it).
#[cfg(windows)]
pub fn join_kill_on_close_job() -> bool {
    use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE};
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    JOINED
        .get_or_init(|| {
            // SAFETY: plain Win32 calls; the job handle is deliberately kept for the life of the process.
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return None;
                }
                let job = job as usize;
                (set_job_limits(job, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) && AssignProcessToJobObject(job as _, GetCurrentProcess()) != 0).then_some(job)
            }
        })
        .is_some()
}

/// Start a program that is the user's own and has to outlive Kovra (an editor, a terminal window, the browser).
///
/// The job lets a process out only when its creator asks for it (`CREATE_BREAKAWAY_FROM_JOB`) and only while this call runs.
/// Leaving that permission on for good would weaken the promise about services: programs exist that ask for it whenever the job
/// they are in allows it (the MSYS runtime does, so everything a Git hook or Git Bash starts would leave). What runs in a
/// terminal cannot leave in any case: its innermost job is the terminal's own ([`TermJob`]), and that one never allows it.
#[cfg(windows)]
pub fn spawn_outside(cmd: &mut std::process::Command, flags: u32) -> std::io::Result<std::process::Child> {
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::System::JobObjects::{JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE};
    use windows_sys::Win32::System::Threading::CREATE_BREAKAWAY_FROM_JOB;
    let _g = GATE.write().unwrap_or_else(|e| e.into_inner());
    let job = JOINED.get().copied().flatten();
    // (after the hand-over to the installer everything new is outside anyway, and has to stay so)
    let shut = job.filter(|_| !RELEASED.load(Ordering::SeqCst));
    if let Some(job) = shut {
        set_job_limits(job, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK);
    }
    let out = cmd.creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB).spawn();
    if let Some(job) = shut {
        set_job_limits(job, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE);
    }
    match out {
        // Kovra itself was started in someone else's job that lets nothing out: better inside than not at all
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => cmd.creation_flags(flags).spawn(),
        r => r,
    }
}

/// Unix: only the process groups of the terminals end with Kovra, so an ordinary child is outside already.
#[cfg(unix)]
pub fn spawn_outside(cmd: &mut std::process::Command, _flags: u32) -> std::io::Result<std::process::Child> {
    cmd.spawn()
}

/// Right before Kovra hands over to the update installer and exits: what Kovra starts **from now on** is not in the job.
/// Without this the installer would be in the job too, and Windows would end it the moment Kovra exits — halfway through
/// replacing Kovra's files, which leaves Kovra uninstalled. What is already in the job (services, terminals, WebView2)
/// still ends with Kovra. `false`: Kovra is not in its job (nothing to do), or Windows refused.
#[cfg(windows)]
pub fn let_new_processes_out() -> bool {
    use windows_sys::Win32::System::JobObjects::{JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK};
    let _g = GATE.write().unwrap_or_else(|e| e.into_inner());
    RELEASED.store(true, Ordering::SeqCst);
    match JOINED.get().copied().flatten() {
        Some(job) => set_job_limits(job, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK),
        None => false,
    }
}

/// Unix has no kill-on-close job. Its stand-in is a **reaper**: a small `sh` started once, in a process group of its own, that
/// reads the process groups of the terminals from a pipe whose writing end only Kovra holds. However Kovra ends (exit, crash,
/// `kill -9`, force quit), the system closes that end; the reaper reads end-of-file and ends every group still on its list
/// (SIGTERM, then SIGKILL two seconds later). Every shell is started by portable-pty with `setsid`, so its process group
/// is its own pid and holds the dev server and whatever else it started (also what lost its parent on the way).
#[cfg(unix)]
pub fn join_kill_on_close_job() -> bool {
    *JOINED.get_or_init(|| reaper::start().is_some())
}

#[cfg(unix)]
mod reaper {
    use std::io::Write;
    use std::process::{ChildStdin, Command, Stdio};
    use std::sync::Mutex;

    static PIPE: Mutex<Option<ChildStdin>> = Mutex::new(None);

    const SCRIPT: &str = r#"trap '' INT TERM HUP
g=" "
while IFS= read -r l; do
  case "$l" in
    +*) g="$g${l#+} " ;;
    -*) g=$(printf '%s' "$g" | sed "s/ ${l#-} / /") ;;
  esac
done
[ "$g" = " " ] && exit 0
for p in $g; do kill -TERM -- "-$p" 2>/dev/null; done
sleep 2
for p in $g; do kill -KILL -- "-$p" 2>/dev/null; done
"#;

    pub fn start() -> Option<()> {
        use std::os::unix::process::CommandExt;
        let mut child = Command::new("/bin/sh")
            .args(["-c", SCRIPT])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            // not in Kovra's group: a Ctrl+C or a signal to Kovra's group must not take the reaper with it
            .process_group(0)
            .spawn()
            .ok()?;
        let stdin = child.stdin.take()?;
        // the reaper outlives a Kovra that crashed: never waited for (it exits on its own after the pipe closes)
        std::mem::forget(child);
        *PIPE.lock().unwrap() = Some(stdin);
        Some(())
    }

    pub fn send(line: &str) {
        if let Some(p) = PIPE.lock().unwrap().as_mut() {
            let _ = writeln!(p, "{line}");
            let _ = p.flush();
        }
    }
}

/// A job of its own for one terminal: the shell and everything it starts, also what has lost its parent on the way.
///
/// Git Bash runs a script by replacing the process (MSYS `exec`): the new process's parent id then names a process that has
/// already ended, so the Windows tree breaks between the shell and what it started (`sh.exe` running npm, the dev server
/// below it). Membership of a job does not break: a process started by a process in the job is in the job, whatever happens to
/// its parent. The job sits inside Kovra's kill-on-close job (nested jobs), so ending Kovra still ends everything.
pub struct TermJob {
    #[cfg(windows)]
    handle: usize,
    #[cfg(unix)]
    pgid: u32,
}

#[cfg(windows)]
impl TermJob {
    /// A job with `root` and what runs below it right now (anything started in between would otherwise stay outside).
    pub fn for_tree(root: u32) -> Option<TermJob> {
        use windows_sys::Win32::System::JobObjects::CreateJobObjectW;
        // SAFETY: plain Win32 call; the handle is owned by the returned value and closed in Drop.
        let h = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if h.is_null() {
            return None;
        }
        let job = TermJob { handle: h as usize };
        if !job.assign(root) {
            return None;
        }
        for p in super::procs::tree_of(root) {
            job.assign(p.pid);
        }
        Some(job)
    }

    fn assign(&self, pid: u32) -> bool {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};
        // SAFETY: plain Win32 calls; the process handle is closed exactly once.
        unsafe {
            let p = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if p.is_null() {
                return false;
            }
            let ok = AssignProcessToJobObject(self.handle as _, p) != 0;
            CloseHandle(p);
            ok
        }
    }

    /// The ids of the processes in the job now (the shell included).
    pub fn pids(&self) -> Vec<u32> {
        use windows_sys::Win32::System::JobObjects::{JobObjectBasicProcessIdList, QueryInformationJobObject, JOBOBJECT_BASIC_PROCESS_ID_LIST};
        let head = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList);
        let mut cap = 256usize;
        loop {
            // a buffer of usize: aligned for the struct, with room for `cap` ids after the two counters
            let words = head.div_ceil(std::mem::size_of::<usize>()) + cap;
            let mut buf = vec![0usize; words];
            let bytes = (words * std::mem::size_of::<usize>()) as u32;
            // SAFETY: the buffer is large enough for the header and `cap` ids, and outlives the call.
            let ok = unsafe { QueryInformationJobObject(self.handle as _, JobObjectBasicProcessIdList, buf.as_mut_ptr().cast(), bytes, std::ptr::null_mut()) };
            // SAFETY: the buffer starts with the struct (aligned as usize).
            let list = unsafe { &*(buf.as_ptr() as *const JOBOBJECT_BASIC_PROCESS_ID_LIST) };
            let (all, got) = (list.NumberOfAssignedProcesses as usize, list.NumberOfProcessIdsInList as usize);
            if ok == 0 && all <= cap {
                return vec![];
            }
            if all > cap && cap < 65_536 {
                cap = all + 16;
                continue;
            }
            let ids = &buf[head / std::mem::size_of::<usize>()..];
            return ids[..got.min(ids.len())].iter().map(|&p| p as u32).collect();
        }
    }
}

#[cfg(windows)]
impl Drop for TermJob {
    fn drop(&mut self) {
        // SAFETY: the handle came from CreateJobObjectW and is closed exactly once. Closing it does not end the processes
        // (no kill-on-close on this job).
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.handle as _);
        }
    }
}

/// Unix: the terminal's process group (portable-pty starts the shell with `setsid`, so the group id is the shell's pid).
/// It is handed to the reaper while the terminal lives, and its members are what runs below the shell, whatever their
/// parent ids say (a daemonising dev server keeps its group).
#[cfg(unix)]
impl TermJob {
    pub fn for_tree(root: u32) -> Option<TermJob> {
        if root <= 1 {
            return None;
        }
        reaper::send(&format!("+{root}"));
        Some(TermJob { pgid: root })
    }
    pub fn pids(&self) -> Vec<u32> {
        group_members(self.pgid)
    }
}

#[cfg(unix)]
impl Drop for TermJob {
    fn drop(&mut self) {
        reaper::send(&format!("-{}", self.pgid));
    }
}

#[cfg(target_os = "macos")]
fn group_members(pgid: u32) -> Vec<u32> {
    crate::process::scan::pids_in_group(pgid)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn group_members(pgid: u32) -> Vec<u32> {
    let Ok(out) = std::process::Command::new("ps").args(["-eo", "pid=,pgid="]).output() else { return vec![] };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let mut it = l.split_whitespace();
            let pid: u32 = it.next()?.parse().ok()?;
            let g: u32 = it.next()?.parse().ok()?;
            (g == pgid).then_some(pid)
        })
        .collect()
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::process::procs;

    /// A grandchild whose parent has ended is still found through the job (the broken tree of Git Bash's `exec`).
    #[test]
    fn a_process_whose_parent_ended_is_still_in_the_terminals_job() {
        // the "shell" waits a moment (the job is made by then), then starts a cmd that starts a ping and ends at once: that ping
        // has no living parent; then the shell itself waits
        let script = "ping -n 2 127.0.0.1 >nul & cmd /d /c start /b ping -n 20 127.0.0.1 >nul & ping -n 20 127.0.0.1 >nul";
        let mut shell = std::process::Command::new("cmd").args(["/d", "/c", script]).spawn().unwrap();
        let job = TermJob::for_tree(shell.id()).expect("a job");
        std::thread::sleep(std::time::Duration::from_millis(2500));
        let pids = job.pids();
        let table = procs::snapshot();
        let alive = |pid: u32| table.iter().any(|p| p.pid == pid);
        let in_job: Vec<&procs::ProcInfo> = table.iter().filter(|p| pids.contains(&p.pid)).collect();
        let orphan = in_job.iter().find(|p| p.name.eq_ignore_ascii_case("PING.EXE") && !alive(p.ppid)).map(|p| p.pid);
        let below = procs::tree_of(shell.id());
        for p in &in_job {
            if p.pid != shell.id() {
                procs::kill(p.pid);
            }
        }
        let _ = shell.kill();
        let _ = shell.wait();
        assert!(pids.contains(&shell.id()), "the shell is in its job: {pids:?}");
        let orphan = orphan.expect("a ping whose parent has ended is in the job");
        assert!(!below.iter().any(|s| s.pid == orphan), "(and the process tree alone does not find it)");
    }
}
