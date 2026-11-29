//! Processes Kovra did not start: real `node` processes in temp directories, on random high
//! ports. Every process these tests start is ended by its own id and start time when the test is over; nothing else is touched.
//!
//! An external process is made the way the spec says: a parent that exits starts a child that listens on a port, so that the
//! child is an orphan. (A child of the test process itself would be Kovra's own tree, which the scan leaves out.)
#![cfg(windows)]

use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Once};
use std::time::{Duration, Instant};
use kovra_lib::events::{ChannelSink, Event};
use kovra_lib::external::{ExternalChoice, ExternalProc};
use kovra_lib::model::*;
use kovra_lib::process::scan;
use kovra_lib::store::Store;
use kovra_lib::supervisor::Supervisor;
use tokio::sync::mpsc::UnboundedReceiver;

static INIT: Once = Once::new();

fn init_env() {
    INIT.call_once(|| {
        let dir = std::env::temp_dir().join(format!("kovra-ext-home-{}", std::process::id()));
        // SAFETY: runs once before any test uses the environment.
        unsafe { std::env::set_var("KOVRA_HOME", &dir) };
    });
}

/// A port that is free now, well above the common development ports and below the range of source ports.
fn free_port() -> u16 {
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let seed = std::process::id() * 7919 + std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0) / 1000;
    loop {
        let p = 31000 + ((seed + NEXT.fetch_add(1, Ordering::SeqCst) * 53) % 15000) as u16;
        if TcpListener::bind(("127.0.0.1", p)).is_ok() {
            return p;
        }
    }
}

/// A process that this test started: ended by id and start time in `Drop`.
struct Mine {
    pid: u32,
    created: u64,
}

impl Mine {
    fn new(pid: u32) -> Option<Self> {
        scan::created_ms(pid).map(|created| Mine { pid, created })
    }
    fn alive(&self) -> bool {
        scan::created_ms(self.pid) == Some(self.created) && scan::table().iter().any(|p| p.pid == self.pid && p.created_ms == Some(self.created))
    }
}

impl Drop for Mine {
    fn drop(&mut self) {
        let _ = scan::end(self.pid, self.created);
    }
}

const LISTENER: &str = r#"
const net = require('net');
const cp = require('child_process');
const fs = require('fs');
const port = Number(process.argv[2]);
net.createServer().listen(port, '127.0.0.1');
// a child below it, so that there is a tree to end
const kid = cp.spawn(process.execPath, ['-e', 'setTimeout(()=>process.exit(0),120000)'], { stdio: 'ignore' });
if (process.argv[3]) fs.writeFileSync(process.argv[3], String(kid.pid));
setTimeout(() => process.exit(0), 120000);
"#;

/// A tool-made orphan: PowerShell starts node and exits, node keeps listening on `port` in `dir`.
struct Orphan {
    me: Mine,
    kid: Option<Mine>,
}

fn spawn_orphan(script: &Path, dir: &Path, port: u16, pidfile: &Path) -> Orphan {
    let ps = format!(
        "$p = Start-Process -FilePath node -ArgumentList '\"{}\"','{}','\"{}\"' -WorkingDirectory '{}' -WindowStyle Hidden -PassThru; $p.Id",
        script.display(),
        port,
        pidfile.display(),
        dir.display()
    );
    let out = Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &ps]).output().expect("powershell");
    let pid: u32 = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap_or_else(|_| panic!("pid of the orphan: {out:?}"));
    let me = Mine::new(pid).expect("the orphan runs");
    // the child writes its id once it is up
    let end = Instant::now() + Duration::from_secs(15);
    let mut kid = None;
    while Instant::now() < end {
        if let Ok(t) = std::fs::read_to_string(pidfile)
            && let Ok(k) = t.trim().parse::<u32>()
        {
            kid = Mine::new(k);
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Orphan { me, kid }
}

struct Fx {
    root: PathBuf,
    repo: PathBuf,
    _tmp: tempfile::TempDir,
    sup: Supervisor,
    rx: UnboundedReceiver<Event>,
    port: u16,
}

impl Drop for Fx {
    fn drop(&mut self) {
        self.sup.kill_all_now();
        std::thread::sleep(Duration::from_millis(300));
    }
}

fn git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args(["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

impl Fx {
    /// A project `t` with one repository `app` and one service `web` whose port is `port` (given to it as `PORT`).
    fn new() -> Self {
        init_env();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let repo = root.join("repos").join("app");
        std::fs::create_dir_all(repo.join("scripts")).unwrap();
        git(&repo, &["init", "-q"]);
        git(&repo, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        std::fs::write(repo.join("scripts").join("listen.js"), LISTENER).unwrap();
        std::fs::write(repo.join("scripts").join("web.js"), "require('net').createServer().listen(Number(process.env.PORT),'127.0.0.1');setTimeout(()=>process.exit(0),120000);").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);
        let port = free_port();
        let store = Store::new(root.join("home"));
        let def = ServiceDef {
            launcher: Some("custom".into()),
            cmd: format!("node \"{}\"", repo.join("scripts").join("web.js").display()),
            port: Some(port),
            port_env: Some("PORT".into()),
            ..Default::default()
        };
        let r = Repo { name: "app".into(), path: repo.to_string_lossy().into_owned(), services: [("web".to_string(), def)].into() };
        store.save_project(Project { id: "t".into(), name: "T".into(), repos: vec![r], ..Default::default() }).unwrap();
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let sup = Supervisor::new(store, Arc::new(ChannelSink(tx)), tokio::runtime::Handle::current());
        Fx { root, repo, _tmp: tmp, sup, rx, port }
    }

    fn script(&self) -> PathBuf {
        self.repo.join("scripts").join("listen.js")
    }

    /// The same program outside the repository: what runs it is not related to the project.
    fn outside_script(&self) -> PathBuf {
        let dir = self.root.join("outside");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("listen.js"), LISTENER).unwrap();
        dir.join("listen.js")
    }

    fn key(&self) -> String {
        "t::main::app/web".to_string()
    }

    /// The orphan listens on `port`, in the repository.
    fn orphan(&self, port: u16) -> Orphan {
        spawn_orphan(&self.script(), &self.repo, port, &self.root.join(format!("kid-{port}.txt")))
    }

    /// Scan until `pid` is listed (it takes the listener a moment to show up).
    async fn listed(&self, pid: u32) -> ExternalProc {
        let end = Instant::now() + Duration::from_secs(15);
        loop {
            let items = self.sup.refresh_external().await.unwrap();
            if let Some(i) = items.into_iter().find(|i| i.pid == pid) {
                return i;
            }
            assert!(Instant::now() < end, "pid {pid} never showed up in the list");
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
    }

    async fn status_of_web(&self) -> ServiceStatus {
        let view = self.sup.get_environments("t").await.unwrap();
        view.environments.iter().find(|e| e.is_main).unwrap().services.iter().find(|s| s.key == self.key()).unwrap().runtime.status
    }

    async fn wait_running(&self) {
        let end = Instant::now() + Duration::from_secs(40);
        while self.sup.runtime_of(&self.key()).status != ServiceStatus::Running {
            assert!(Instant::now() < end, "the service did not run: {:?}", self.sup.runtime_of(&self.key()));
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    fn events(&mut self) -> Vec<Event> {
        let mut v = vec![];
        while let Ok(e) = self.rx.try_recv() {
            v.push(e);
        }
        v
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_orphan_in_the_project_is_a_ghost_and_kill_external_ends_the_whole_tree() {
    let mut fx = Fx::new();
    let port = free_port();
    let o = fx.orphan(port);
    let kid = o.kid.as_ref().expect("the child of the orphan is up");
    assert!(o.me.alive() && kid.alive());

    let item = fx.listed(o.me.pid).await;
    assert!(item.ghost, "the parent (PowerShell) is gone: {item:?}");
    assert!(item.ports.contains(&port));
    assert!(item.services.is_empty(), "a port that is no service's");
    assert_eq!(item.dir.as_ref().map(|d| d.repo.as_str()), Some("app"));
    assert_eq!(item.tree.iter().map(|t| t.pid).collect::<Vec<_>>().first(), Some(&o.me.pid));
    assert!(item.tree.iter().any(|t| t.pid == kid.pid), "its child is in its tree: {:?}", item.tree);
    assert!(item.cmdline.as_deref().is_some_and(|c| c.contains("listen.js")));
    // the window was told
    assert!(fx.events().iter().any(|e| matches!(e, Event::ExternalChanged(l) if l.items.iter().any(|i| i.pid == o.me.pid))));

    // a wrong start time is refused and nothing is touched
    assert!(fx.sup.kill_external(item.pid, item.created_at + 1).await.is_err());
    assert!(o.me.alive() && kid.alive());

    let done = fx.sup.kill_external(item.pid, item.created_at).await.unwrap();
    assert!(done.iter().all(|d| d.is_ok()), "{done:?}");
    assert!(done.iter().any(|d| d.pid == kid.pid) && done.last().map(|d| d.pid) == Some(item.pid), "the child first, the root last: {done:?}");
    assert!(!o.me.alive() && !kid.alive());
    assert!(!fx.sup.refresh_external().await.unwrap().iter().any(|i| i.pid == o.me.pid), "gone from the list");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_what_the_scan_listed_can_be_ended() {
    let fx = Fx::new();
    // a process that is not in any list: this test's own helper, started outside the project
    let o = spawn_orphan(&fx.outside_script(), &fx.root.join("outside"), free_port(), &fx.root.join("kid-x.txt"));
    fx.sup.refresh_external().await.unwrap();
    let created = scan::created_ms(o.me.pid).unwrap();
    let err = fx.sup.kill_external(o.me.pid, created).await.unwrap_err();
    assert!(err.contains("不在外部进程列表里"), "{err}");
    assert!(o.me.alive());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_kovra_runs_itself_is_never_listed() {
    let fx = Fx::new();
    fx.sup.start_service(&fx.key()).await.unwrap();
    fx.wait_running().await;
    let items = fx.sup.refresh_external().await.unwrap();
    assert!(items.iter().all(|i| !i.ports.contains(&fx.port)), "the service of Kovra is not external: {items:?}");
    assert_eq!(fx.status_of_web().await, ServiceStatus::Running);
    fx.sup.stop_service(&fx.key()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_external_process_on_a_service_port_makes_it_external_blocks_the_start_and_can_be_taken_over() {
    let mut fx = Fx::new();
    let o = fx.orphan(fx.port);
    let item = fx.listed(o.me.pid).await;
    assert_eq!(item.services.len(), 1);
    assert_eq!(item.services[0].key, fx.key());

    // the service is "external", and the environment counts it as running
    assert_eq!(fx.status_of_web().await, ServiceStatus::External);
    let view = fx.sup.get_environments("t").await.unwrap();
    let main = view.environments.iter().find(|e| e.is_main).unwrap();
    let row = main.services.iter().find(|s| s.key == fx.key()).unwrap();
    assert_eq!(row.external.as_ref().map(|e| e.pid), Some(o.me.pid));
    assert_eq!(main.status, kovra_lib::supervisor::EnvStatus::Running);
    // the windows' rows are read again
    assert!(fx.events().iter().any(|e| matches!(e, Event::EnvsChanged(c) if c.project_id == "t")));

    // starting it is held back, and says by whom
    let r = fx.sup.start_service(&fx.key()).await.unwrap();
    assert!(!r.started);
    let b = r.blocked_by_external.expect("blocked");
    assert_eq!((b.port, b.process.pid), (fx.port, o.me.pid));
    assert!(o.me.alive(), "nothing was ended");
    assert_ne!(fx.sup.runtime_of(&fx.key()).status, ServiceStatus::Running);

    // take it over: the process (and its child) ends, the service runs in Kovra on the same port
    let t = fx.sup.take_over("t", "main", "app/web", item.pid, item.created_at).await.unwrap();
    assert!(t.ended.iter().all(|d| d.is_ok()), "{:?}", t.ended);
    assert!(!o.me.alive() && o.kid.as_ref().is_some_and(|k| !k.alive()));
    fx.wait_running().await;
    let rt = fx.sup.runtime_of(&fx.key());
    assert_eq!(rt.status, ServiceStatus::Running);
    assert!(kovra_lib::process::ready::port_in_use(fx.port));
    // and it is Kovra's now: not listed, not external
    let items = fx.sup.refresh_external().await.unwrap();
    assert!(items.iter().all(|i| !i.ports.contains(&fx.port)));
    assert_eq!(fx.status_of_web().await, ServiceStatus::Running);
    fx.sup.stop_service(&fx.key()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn taking_over_refuses_a_process_that_does_not_hold_the_port_and_a_service_that_runs() {
    let fx = Fx::new();
    let o = fx.orphan(free_port());
    let item = fx.listed(o.me.pid).await;
    // a ghost on another port: not the one that blocks `web`
    let err = fx.sup.take_over("t", "main", "app/web", item.pid, item.created_at).await.unwrap_err();
    assert!(err.contains("不占用"), "{err}");
    assert!(o.me.alive());
    // a service that runs in Kovra is not taken over
    fx.sup.start_service(&fx.key()).await.unwrap();
    fx.wait_running().await;
    let err = fx.sup.take_over("t", "main", "app/web", item.pid, item.created_at).await.unwrap_err();
    assert!(err.contains("已经在 Kovra 里运行"), "{err}");
    fx.sup.stop_service(&fx.key()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn starting_an_environment_with_a_blocked_port_asks_first_then_skips_or_ends_the_process() {
    let fx = Fx::new();
    let o = fx.orphan(fx.port);
    fx.listed(o.me.pid).await;

    // nothing starts until the choice is made
    let r = fx.sup.start_env("t", "main", false, None).await.unwrap();
    assert!(!r.started);
    assert_eq!(r.external.len(), 1);
    assert_eq!(r.external[0].key, fx.key());
    assert!(o.me.alive());
    assert_ne!(fx.sup.runtime_of(&fx.key()).status, ServiceStatus::Starting);

    // skip: the rest starts (here that is nothing), the process stays
    let r = fx.sup.start_env("t", "main", false, Some(ExternalChoice::Skip)).await.unwrap();
    assert!(r.started && r.external.is_empty());
    assert!(o.me.alive());
    assert_eq!(fx.sup.runtime_of(&fx.key()).status, ServiceStatus::NotStarted);

    // end them and start
    let r = fx.sup.start_env("t", "main", false, Some(ExternalChoice::Kill)).await.unwrap();
    assert!(r.started);
    assert!(!o.me.alive());
    fx.wait_running().await;
    fx.sup.stop_env("t", "main").await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_port_lookup_finds_any_listener_and_makes_it_something_kill_external_accepts() {
    let fx = Fx::new();
    // not in the project at all: outside the repository
    let port = free_port();
    let o = spawn_orphan(&fx.outside_script(), &fx.root.join("outside"), port, &fx.root.join("kid-l.txt"));
    let end = Instant::now() + Duration::from_secs(15);
    let h = loop {
        if let Some(h) = fx.sup.lookup_port(port).await.unwrap() {
            break h;
        }
        assert!(Instant::now() < end, "no listener found on {port}");
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    assert_eq!(h.pid, o.me.pid);
    assert!(h.protected.is_none());
    assert!(!fx.sup.refresh_external().await.unwrap().iter().any(|i| i.pid == h.pid), "unrelated to the project: not in the list");
    // the lookup made it something that can be ended, and a scan in between does not take that away
    let done = fx.sup.kill_external(h.pid, h.created_at).await.unwrap();
    assert!(done.iter().all(|d| d.is_ok()), "{done:?}");
    assert!(!o.me.alive());
    assert!(fx.sup.lookup_port(port).await.unwrap().is_none());
}

/// The shell's start-up (or `git status`) runs a short command while a program outside Kovra holds the service's port: that command
/// is not the service, so the service stays "external" instead of running and then "crashing" when the command ends.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_short_command_in_the_shell_does_not_become_the_service_when_someone_else_holds_the_port() {
    let fx = Fx::new();
    let o = fx.orphan(fx.port);
    fx.listed(o.me.pid).await;
    fx.sup.ensure_service_terminal(&fx.key(), 100, 30).await.unwrap();
    let term = fx.sup.runtime_of(&fx.key()).term.expect("a shell");
    tokio::time::sleep(Duration::from_secs(3)).await;
    fx.sup.terminals().write(&term, "node -e \"setTimeout(() => {}, 2500)\"\r").unwrap();
    tokio::time::sleep(Duration::from_secs(6)).await;
    let rt = fx.sup.runtime_of(&fx.key());
    assert!(!matches!(rt.status, ServiceStatus::Running | ServiceStatus::Starting | ServiceStatus::Crashed), "{rt:?}");
    assert_eq!(rt.exit_code, None, "{rt:?}");
    assert_eq!(fx.status_of_web().await, ServiceStatus::External);
    assert!(o.me.alive(), "nothing was ended");
}
