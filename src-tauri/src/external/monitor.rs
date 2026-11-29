//! Reading the system for `detect`, remembering what was seen, and ending process trees.
//!
//! Command lines and working directories are read once per process (the cache key is the id plus the start time) and only for
//! processes of the user's own session; everything else is read on every scan, which is a handful of cheap calls per process.

use super::detect::{self, ProcRec, ProjectCtx, ScanInput};
use super::{ExternalProc, KillItem, PortHolder, SourceKind};
use crate::process::scan::{self, Detail, Ended};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

type Key = (u32, u64);

#[derive(Default)]
struct State {
    details: HashMap<Key, Detail>,
    origins: HashMap<Key, SourceKind>,
    /// Processes seen so far: `true` when one showed up after the first scan.
    known: HashMap<Key, bool>,
    scanned: bool,
    /// What `kill` accepts: the processes of the last scan...
    allowed: HashSet<Key>,
    /// ...and the ones a port lookup found, for as long as they run.
    looked_up: HashSet<Key>,
}

/// What Kovra knows about the processes around it.
#[derive(Default)]
pub struct Externals {
    st: Mutex<State>,
    /// The result of the last scan, apart from the state: the rows of the environments read it while a scan is going on.
    last: Mutex<Vec<ExternalProc>>,
}

/// The process table with the details of the user's own processes (from the cache, read for new ones).
fn read_table(st: &mut State) -> Vec<ProcRec> {
    let raw = scan::table();
    let me = scan::my_session();
    let min_user_pid = if cfg!(windows) { 4 } else { 1 };
    let mut live: HashSet<Key> = HashSet::new();
    let procs: Vec<ProcRec> = raw
        .into_iter()
        .map(|r| {
            let mut rec = ProcRec { pid: r.pid, ppid: r.ppid, name: r.name, created_ms: r.created_ms, session: r.session, exe: r.exe, mem: r.mem, ..Default::default() };
            if let Some(c) = r.created_ms.filter(|_| r.pid > min_user_pid && (me.is_none() || r.session == me)) {
                live.insert((r.pid, c));
                if let Some(cached) = st.details.get(&(r.pid, c)) {
                    rec.cmdline = cached.cmdline.clone();
                    rec.cwd = cached.cwd.clone();
                } else {
                    let fresh = scan::detail(r.pid);
                    rec.cmdline = fresh.cmdline.clone();
                    rec.cwd = fresh.cwd.clone();
                    if fresh.cmdline.is_some() || fresh.cwd.is_some() {
                        st.details.insert((r.pid, c), fresh);
                    }
                }
            }
            rec
        })
        .collect();
    st.details.retain(|k, _| live.contains(k));
    procs
}

pub fn tell_ended(e: &Ended) -> (&'static str, Option<String>) {
    match e {
        Ended::Done => ("ended", None),
        Ended::Gone => ("gone", Some(tr!("已经退出了", "Already exited").into())),
        Ended::Reused => ("reused", Some(tr!("这个编号现在属于另一个进程，没有动它", "That number belongs to another process now; it was left alone").into())),
        Ended::Denied => ("denied", Some(tr!("无权限（需要以管理员身份运行 Kovra）", "No permission (run Kovra as administrator)").into())),
        Ended::Failed(code) => ("failed", Some(trf!("结束失败（系统错误 {code}）", "Couldn't kill it (system error {code})"))),
    }
}

impl Externals {
    /// Scan the system: the processes to list, newest state first. Updates what `kill` accepts.
    pub fn scan(&self, projects: &[ProjectCtx], own_roots: &[u32]) -> Vec<ExternalProc> {
        let mut st = self.st.lock().unwrap();
        let procs = read_table(&mut st);
        let listeners = scan::listeners();
        let d = detect::detect(&ScanInput { procs: &procs, listeners: &listeners, projects, own_roots, my_session: scan::my_session(), origins: &st.origins });
        for (k, kind) in d.origins {
            st.origins.insert(k, kind);
        }
        let alive: HashSet<Key> = procs.iter().filter_map(|p| p.created_ms.map(|c| (p.pid, c))).collect();
        st.origins.retain(|k, _| alive.contains(k));
        st.looked_up.retain(|k| alive.contains(k));
        let baseline = !st.scanned;
        st.scanned = true;
        let mut items = d.items;
        for i in &mut items {
            // a process that is there at the first scan was there before Kovra looked: it never counts as "just started"
            i.appeared = *st.known.entry(i.key()).or_insert(!baseline);
        }
        st.known.retain(|k, _| alive.contains(k));
        st.allowed = items.iter().map(ExternalProc::key).collect();
        *self.last.lock().unwrap() = items.clone();
        items
    }

    /// The result of the last scan.
    pub fn last(&self) -> Vec<ExternalProc> {
        self.last.lock().unwrap().clone()
    }

    /// Who listens on `port` right now (any program of the user's), with its tree. Makes it something `kill` accepts.
    pub fn lookup_port(&self, port: u16, own_roots: &[u32]) -> Option<PortHolder> {
        let mut st = self.st.lock().unwrap();
        let procs = read_table(&mut st);
        let h = detect::holder_of(&procs, &scan::listeners(), own_roots, scan::my_session(), port)?;
        if h.protected.is_none() {
            st.looked_up.insert((h.pid, h.created_at));
        }
        Some(h)
    }

    /// End the process `pid` (created at `created_at`) and everything below it, children first. Only what the last scan listed
    /// or a port lookup found is accepted, and only while it still is the process that was seen. One item per process.
    pub fn kill(&self, pid: u32, created_at: u64) -> Result<Vec<KillItem>, String> {
        let order = {
            let mut st = self.st.lock().unwrap();
            if !st.allowed.contains(&(pid, created_at)) && !st.looked_up.contains(&(pid, created_at)) {
                return Err(tr!("这个进程不在外部进程列表里（可能已经退出），没有结束它", "This process isn't in the external process list (it may have exited); it wasn't killed").into());
            }
            let procs = read_table(&mut st);
            let mine = std::process::id();
            let order = detect::kill_order(&procs, pid);
            match order.last() {
                Some((p, _, c)) if *p == pid && *c == created_at => {}
                _ => return Err(tr!("这个进程已经退出，或者它的编号被别的进程用了，没有结束任何进程", "The process has exited, or its number is used by another process; nothing was killed").into()),
            }
            let min_user_pid = if cfg!(windows) { 4 } else { 1 };
            // never Kovra itself, never a system process
            order.into_iter().filter(|(p, _, _)| *p != mine && *p > min_user_pid).collect::<Vec<_>>()
        };
        Ok(order
            .into_iter()
            .map(|(p, name, created)| {
                let (result, message) = tell_ended(&scan::end(p, created));
                KillItem { pid: p, name, result, message }
            })
            .collect())
    }

    #[cfg(test)]
    pub fn allow(&self, pid: u32, created_at: u64) {
        self.st.lock().unwrap().allowed.insert((pid, created_at));
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::process::CommandExt;
    use std::process::{Child, Command, Stdio};

    /// A process of the test that is ended whatever happens.
    struct Mine(Child);
    impl Drop for Mine {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    /// `cmd` that runs `ping` below it: a tree of two that ends by itself after about a minute.
    fn tree() -> Mine {
        let c = Command::new("cmd")
            .args(["/c", "ping -n 60 127.0.0.1 >nul & echo done"])
            .creation_flags(0x0800_0000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .expect("cmd");
        Mine(c)
    }

    fn child_of(pid: u32) -> Option<u32> {
        scan::table().into_iter().find(|p| p.ppid == pid && p.name.eq_ignore_ascii_case("ping.exe")).map(|p| p.pid)
    }

    #[test]
    fn a_tree_is_ended_whole_children_first_and_only_what_was_listed() {
        let ex = Externals::default();
        let mut t = tree();
        let pid = t.0.id();
        let created = scan::created_ms(pid).unwrap();
        // the child appears a moment after the shell
        let mut kid = None;
        for _ in 0..50 {
            kid = child_of(pid);
            if kid.is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let kid = kid.expect("ping below cmd");
        let kid_created = scan::created_ms(kid).unwrap();
        // not listed: refused, nothing ended
        assert!(ex.kill(pid, created).is_err());
        assert!(scan::created_ms(pid).is_some());
        // listed, but with a start time that is not the process's: refused
        ex.allow(pid, created + 7);
        assert!(ex.kill(pid, created + 7).is_err());
        assert!(scan::created_ms(pid).is_some() && scan::created_ms(kid).is_some());
        // listed with the right start time: the whole tree goes, the child first
        ex.allow(pid, created);
        let done = ex.kill(pid, created).unwrap();
        let order: Vec<u32> = done.iter().map(|d| d.pid).collect();
        assert_eq!(order.last(), Some(&pid), "the root goes last: {order:?}");
        assert!(order.contains(&kid), "{order:?}");
        assert!(done.iter().all(KillItem::is_ok), "{done:?}");
        // (the test holds the handle of the root: its object stays, the process is over)
        // (TerminateProcess is asynchronous: under load the exit can lag the call a little)
        let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while t.0.try_wait().unwrap().is_none() && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(t.0.try_wait().unwrap().is_some());
        assert!(!scan::table().iter().any(|p| p.pid == pid || (p.pid == kid && p.created_ms == Some(kid_created))));
        // a second time: it is gone, so nothing is accepted
        assert!(ex.kill(pid, created).is_err());
    }

    #[test]
    fn the_lookup_of_a_port_finds_the_listener_and_accepts_it_for_ending() {
        let ex = Externals::default();
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let me = std::process::id();
        // this very process listens: it is Kovra's own here, so it is protected
        let h = ex.lookup_port(port, &[me]).expect("holder");
        assert_eq!(h.pid, me);
        assert!(h.protected.is_some());
        assert!(ex.kill(me, h.created_at).is_err());
        // not protected when it is not ours (the test pretends the owner is someone else)
        let h = ex.lookup_port(port, &[]).expect("holder");
        assert!(h.protected.is_none());
        drop(l);
        assert!(ex.lookup_port(port, &[]).is_none());
    }
}
