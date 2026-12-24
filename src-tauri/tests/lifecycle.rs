//! Starting, stopping and what is left of a service: real shells, `node` and `npm`, temp directories only.

use kovra_lib::envops::NewEnvRepo;
use kovra_lib::envs::{MAIN_ENV, service_key};
use kovra_lib::events::{ChannelSink, Event};
use kovra_lib::model::*;
use kovra_lib::process::ready;
use kovra_lib::store::Store;
use kovra_lib::supervisor::Supervisor;
use kovra_lib::terminals::TermRequest;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedReceiver;

// ------------------------------------------------------------------------------------------
// helpers
// ------------------------------------------------------------------------------------------

/// A free port below the range the system takes source ports from.
fn free_port() -> u16 {
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let seed = std::process::id() * 6007 + std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0) / 1000;
    loop {
        let p = 20000 + ((seed + NEXT.fetch_add(1, Ordering::SeqCst) * 53) % 27000) as u16;
        if (0..=3u16).all(|i| TcpListener::bind(("127.0.0.1", p + i * 10)).is_ok()) {
            return p;
        }
    }
}

struct Fx {
    root: PathBuf,
    _tmp: tempfile::TempDir,
    store: Store,
    sup: Supervisor,
    rx: UnboundedReceiver<Event>,
}

impl Drop for Fx {
    fn drop(&mut self) {
        self.sup.kill_all_now();
        std::thread::sleep(Duration::from_millis(300));
    }
}

fn def(cmd: &str, port: Option<u16>) -> ServiceDef {
    ServiceDef { launcher: Some("custom".into()), cmd: cmd.to_string(), port, port_env: port.map(|_| "PORT".to_string()), ..Default::default() }
}

impl Fx {
    fn new(ready_timeout: Option<Duration>) -> Self {
        // SAFETY: every test sets the same value.
        unsafe { std::env::set_var("KOVRA_HOME", std::env::temp_dir().join(format!("kovra-lifecycle-home-{}", std::process::id()))) };
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let store = Store::new(root.join("home"));
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let handle = tokio::runtime::Handle::current();
        let sup = Supervisor::with_ready_timeout(store.clone(), Arc::new(ChannelSink(tx)), handle, ready_timeout.unwrap_or(Duration::from_secs(60)));
        Fx { root, _tmp: tmp, store, sup, rx }
    }

    fn shell(&self, id: &str) {
        self.store.save_settings(&Settings { default_shell: Some(id.into()), ..Default::default() }).unwrap();
    }

    fn git(&self, dir: &Path, args: &[&str]) {
        let out = Command::new("git").args(["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false"]).args(args).current_dir(dir).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    fn repo(&self, files: &[(&str, &str)]) -> PathBuf {
        let dir = self.root.join("repos").join("app");
        std::fs::create_dir_all(&dir).unwrap();
        self.git(&dir, &["init", "-q", "-b", "main"]);
        std::fs::write(dir.join(".gitignore"), "node_modules\ninstalls.log\n").unwrap();
        for (f, content) in files {
            let p = dir.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, content).unwrap();
        }
        self.git(&dir, &["add", "."]);
        self.git(&dir, &["commit", "-q", "-m", "init"]);
        dir
    }

    fn save(&self, dir: &Path, services: Vec<(&str, ServiceDef)>) {
        let repo = Repo { name: "app".into(), path: dir.to_string_lossy().into_owned(), services: services.into_iter().map(|(n, d)| (n.to_string(), d)).collect() };
        self.store.save_project(Project { id: "t".into(), name: "T".into(), repos: vec![repo], ..Default::default() }).unwrap();
    }

    fn js(&self, name: &str, body: &str) -> String {
        let p = self.root.join(name);
        std::fs::write(&p, body).unwrap();
        format!("node \"{}\"", p.display())
    }

    fn rt(&self, svc: &str) -> ServiceRuntime {
        self.sup.runtime_of(&key(svc))
    }

    fn logs(&self, svc: &str) -> Vec<String> {
        std::thread::sleep(Duration::from_millis(350));
        self.sup.get_logs(&key(svc), None, 10_000).into_iter().map(|l| l.text).collect()
    }

    async fn until(&self, what: &str, secs: u64, f: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(secs);
        while !f() {
            if Instant::now() > end {
                let all: Vec<_> = self.sup.terminals().list().into_iter().filter_map(|t| t.owner.map(|k| (self.sup.runtime_of(&k), self.sup.get_logs(&k, None, 200).into_iter().map(|l| l.text).collect::<Vec<_>>()))).collect();
                panic!("not within {secs} s: {what}; {all:#?}");
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn status(&self, svc: &str, want: ServiceStatus, secs: u64) -> ServiceRuntime {
        self.until(&format!("{svc} {want:?}"), secs, || self.rt(svc).status == want).await;
        self.rt(svc)
    }

    async fn start(&self, svc: &str) {
        let r = self.sup.start_service(&key(svc)).await.unwrap();
        assert!(r.started, "{:?}", r.blocked_by_external);
    }

    /// The process id somebody writes to `name` (not taken from the log: a typed line that fills its row exactly runs on there).
    /// The file goes, so the next call waits for the next one.
    async fn pid(&self, name: &str) -> u32 {
        let file = self.root.join(name);
        let read = || std::fs::read_to_string(&file).ok().and_then(|s| s.trim().parse::<u32>().ok());
        self.until(name, 30, || read().is_some()).await;
        let pid = read().unwrap();
        std::fs::remove_file(&file).unwrap();
        pid
    }

    /// Every status the service has had since the last call.
    fn seen(&mut self, svc: &str) -> Vec<ServiceStatus> {
        let mut v = vec![];
        while let Ok(e) = self.rx.try_recv() {
            if let Event::ServiceStatus(s) = e
                && s.key == key(svc)
            {
                v.push(s.runtime.status);
            }
        }
        v.dedup();
        v
    }
}

fn key(svc: &str) -> String {
    service_key("t", MAIN_ENV, &format!("app/{svc}"))
}

fn alive(pid: u32) -> bool {
    kovra_lib::process::procs::start_time(pid).is_some() && kovra_lib::process::procs::snapshot().iter().any(|p| p.pid == pid)
}

fn end(pid: u32) {
    kovra_lib::process::procs::kill(pid);
}

const SERVER: &str = "require('http').createServer((q, r) => r.end('ok')).listen(+process.env.KOVRA_PORT, '127.0.0.1', () => console.log('listening'));\n";
/// A child in a process group (and without the console) of its own: it does not get Ctrl+C.
const DETACHED: &str = "const c = require('child_process').spawn(process.execPath, ['-e', process.env.CHILD], { detached: true, stdio: 'ignore', windowsHide: true }); c.unref(); require('fs').writeFileSync(process.env.CHILD_PID, String(c.pid));\n";
const LISTEN: &str = "require('http').createServer((q, r) => r.end('ok')).listen(+process.env.KOVRA_PORT, '127.0.0.1')";

// ------------------------------------------------------------------------------------------
// starting
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_service_without_a_port_that_failed_at_once_can_be_started_again() {
    let mut fx = Fx::new(None);
    let dir = fx.repo(&[]);
    fx.save(&dir, vec![("worker", def("this-command-does-not-exist-xyz", None))]);
    for _ in 0..2 {
        fx.start("worker").await;
        fx.status("worker", ServiceStatus::Crashed, 30).await;
        assert!(!fx.sup.start_pending(&key("worker")), "the start is over");
        let at = Instant::now();
        fx.sup.stop_service(&key("worker")).await.unwrap();
        assert!(at.elapsed() < Duration::from_secs(3), "nothing to stop, nothing to wait for: {:?}", at.elapsed());
        assert!(fx.seen("worker").contains(&ServiceStatus::Starting), "it was really started");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_start_that_keeps_printing_is_not_given_up_and_a_silent_one_is() {
    let fx = Fx::new(Some(Duration::from_secs(5)));
    let dir = fx.repo(&[]);
    let slow = fx.js("slow.js", &format!("let n = 0; const t = setInterval(() => {{ console.log('compiling ' + ++n); if (n === 26) {{ clearInterval(t); {LISTEN}; }} }}, 500);"));
    let silent = fx.js("silent.js", "setInterval(() => {}, 1000);");
    fx.save(&dir, vec![("slow", def(&slow, Some(free_port()))), ("silent", def(&silent, Some(free_port())))]);
    fx.start("slow").await;
    fx.start("silent").await;
    let r = fx.status("silent", ServiceStatus::Crashed, 30).await;
    assert_eq!(r.reason.as_deref(), Some("ready timeout"));
    fx.status("slow", ServiceStatus::Running, 40).await;
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn opening_the_page_of_a_service_while_it_starts_makes_one_shell() {
    let fx = Fx::new(None);
    let dir = fx.repo(&[]);
    let cmd = fx.js("server.js", SERVER);
    fx.save(&dir, vec![("web", def(&cmd, Some(free_port())))]);
    let k = key("web");
    let (a, b, c) = tokio::join!(fx.sup.ensure_service_terminal(&k, 100, 30), fx.sup.start_service(&k), fx.sup.ensure_service_terminal(&k, 100, 30));
    assert!(b.unwrap().started);
    assert_eq!(a.unwrap().id, c.unwrap().id);
    fx.status("web", ServiceStatus::Running, 40).await;
    assert_eq!(fx.sup.terminals().list().len(), 1, "{:?}", fx.sup.terminals().list());
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_server_on_another_address_of_this_machine_is_up() {
    if !cfg!(windows) {
        return; // (macOS has no 127.0.0.2)
    }
    let fx = Fx::new(Some(Duration::from_secs(8)));
    let dir = fx.repo(&[]);
    let cmd = fx.js("lan.js", "require('http').createServer((q, r) => r.end('ok')).listen(+process.env.KOVRA_PORT, '127.0.0.2');");
    let port = free_port();
    fx.save(&dir, vec![("web", def(&cmd, Some(port)))]);
    fx.start("web").await;
    let r = fx.status("web", ServiceStatus::Running, 30).await;
    assert_eq!(r.listening_elsewhere, None, "it is the configured port");
    assert!(!ready::port_open(port).await, "(and not on this machine's own address)");
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_port_that_somebody_else_holds_does_not_make_the_service_run() {
    let mut fx = Fx::new(None);
    let dir = fx.repo(&[]);
    let port = free_port();
    let taken = TcpListener::bind(("127.0.0.1", port)).unwrap();
    let mut fails = def(&fx.js("fails.js", "setTimeout(() => process.exit(3), 3000);"), Some(port));
    fails.change_port = Some(false);
    // tries again until the port is free
    let mut waits = def(&fx.js("waits.js", &format!("const go = () => require('http').createServer((q, r) => r.end('ok')).on('error', () => setTimeout(go, 300)).listen({port}, '127.0.0.1'); go();")), Some(port));
    waits.change_port = Some(false);
    fx.save(&dir, vec![("fails", fails)]);
    fx.start("fails").await;
    let r = fx.status("fails", ServiceStatus::Crashed, 30).await;
    assert_eq!(r.exit_code, Some(3));
    let seen = fx.seen("fails");
    assert!(!seen.contains(&ServiceStatus::Running), "{seen:?}");
    assert!(fx.logs("fails").iter().any(|l| l.contains(&port.to_string()) && l.contains(&std::process::id().to_string())), "says who has it: {:?}", fx.logs("fails"));

    fx.save(&dir, vec![("waits", waits)]);
    fx.start("waits").await;
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(fx.rt("waits").status, ServiceStatus::Starting);
    drop(taken);
    fx.status("waits", ServiceStatus::Running, 30).await;
    fx.sup.stop_all().await.unwrap();
}

/// The wrapper scripts of Java projects are named without a path in project files: every shell has to find them.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wrapper_script_of_the_folder_starts_in_every_shell() {
    let fx = Fx::new(None);
    let server = "@node \"%~dp0server.js\" %*\r\n";
    let dir = fx.repo(&[("mvnw.cmd", server), ("server.js", &format!("console.log('ARGS=' + JSON.stringify(process.argv.slice(2)));{SERVER}")), ("sub/keep", "")]);
    let have = kovra_lib::shells::detect();
    for sh in ["pwsh", "powershell", "cmd", "git-bash"] {
        if !have.iter().any(|s| s.id == sh) {
            continue;
        }
        fx.shell(sh);
        let here = def("mvnw.cmd spring-boot:run -Dspring-boot.run.profiles=local", Some(free_port()));
        let mut above = def(r"..\mvnw.cmd spring-boot:run", Some(free_port()));
        above.cwd = "sub".into();
        fx.save(&dir, vec![("here", here), ("above", above)]);
        for svc in ["here", "above"] {
            fx.start(svc).await;
            fx.status(svc, ServiceStatus::Running, 60).await;
        }
        assert_eq!(fx.sup.terminals().info(&fx.rt("here").term.unwrap()).unwrap().shell, sh);
        // (cmd's batch files split at `=` themselves, whoever starts them)
        let logs = fx.logs("here");
        assert!(logs.iter().any(|l| l.contains("ARGS=[\"spring-boot:run\",\"-Dspring-boot.run.profiles")), "{sh}: {logs:?}");
        fx.sup.stop_all().await.unwrap();
    }
}

// ------------------------------------------------------------------------------------------
// installing first
// ------------------------------------------------------------------------------------------

/// `npm install` of this takes `SECS` seconds, works offline and notes when it begins and ends.
fn package(secs: u32) -> Vec<(&'static str, String)> {
    let hook = "const f = require('fs'), log = require('path').join(__dirname, 'installs.log'); f.appendFileSync(log, 'begin\\n'); setTimeout(() => f.appendFileSync(log, 'end\\n'), SECS * 1000);";
    vec![
        ("package.json", r#"{"name":"app","version":"1.0.0","scripts":{"preinstall":"node hook.js"},"dependencies":{"localdep":"file:./localdep"}}"#.into()),
        ("localdep/package.json", r#"{"name":"localdep","version":"1.0.0"}"#.into()),
        ("hook.js", hook.replace("SECS", &secs.to_string())),
    ]
}

fn installs(dir: &Path) -> Vec<String> {
    std::fs::read_to_string(dir.join("installs.log")).unwrap_or_default().lines().map(str::to_string).collect()
}

/// Two services in the folder of [`package`].
fn two(fx: &Fx, secs: u32) -> PathBuf {
    let files = package(secs);
    let dir = fx.repo(&files.iter().map(|(n, c)| (*n, c.as_str())).collect::<Vec<_>>());
    let needs = fx.js("needs.js", &format!("require('fs').accessSync(require('path').join(process.cwd(), 'node_modules/localdep/package.json'));{SERVER}"));
    fx.save(&dir, vec![("web", def(&needs, Some(free_port()))), ("api", def(&needs, Some(free_port())))]);
    dir
}

/// The service that waits for the other one's install.
async fn waiter(fx: &Fx) -> (&'static str, &'static str) {
    let waits = |s: &str| fx.rt(s).reason.is_some_and(|r| r.contains("正在") && r.contains("安装依赖"));
    fx.until("one waits for the other's install", 40, || waits("web") || waits("api")).await;
    if waits("web") { ("web", "api") } else { ("api", "web") }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_install_may_take_longer_than_the_ready_timeout_and_runs_once_for_two_services() {
    let fx = Fx::new(Some(Duration::from_secs(6)));
    let dir = two(&fx, 9);
    assert!(fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap().started);
    let (waits, installer) = waiter(&fx).await;
    assert!(fx.rt(waits).reason.unwrap().contains(&format!("app/{installer}")), "says who installs");
    assert_eq!(fx.rt(waits).status, ServiceStatus::Starting);
    for s in ["web", "api"] {
        fx.status(s, ServiceStatus::Running, 90).await;
        assert_eq!(fx.rt(s).reason, None);
    }
    assert_eq!(installs(&dir), ["begin", "end"], "one install");
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_while_waiting_for_an_install_works_and_an_install_that_was_stopped_is_done_again() {
    let fx = Fx::new(None);
    let dir = two(&fx, 8);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let (waits, installer) = waiter(&fx).await;
    let at = Instant::now();
    fx.sup.stop_service(&key(waits)).await.unwrap();
    assert!(at.elapsed() < Duration::from_secs(3), "{:?}", at.elapsed());
    let r = fx.rt(waits);
    assert_eq!((r.status, r.reason), (ServiceStatus::Stopped, None));

    // the installer is stopped half way; what it left looks like a finished install
    fx.until("the install began", 30, || installs(&dir) == ["begin"]).await;
    fx.start(waits).await;
    fx.until("it waits again", 20, || fx.rt(waits).reason.is_some()).await;
    std::fs::create_dir_all(dir.join("node_modules")).unwrap();
    fx.sup.stop_service(&key(installer)).await.unwrap();
    // the one that waited has the turn now, and installs
    fx.status(waits, ServiceStatus::Running, 90).await;
    let log = installs(&dir);
    assert_eq!(log.iter().filter(|l| *l == "begin").count(), 2, "{log:?}");
    assert!(dir.join("node_modules/localdep").exists());
    // and now nothing is left to do
    fx.start(installer).await;
    fx.status(installer, ServiceStatus::Running, 60).await;
    assert_eq!(installs(&dir).len(), log.len());
    fx.sup.stop_all().await.unwrap();
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_end_of_an_install_is_seen_in_every_shell() {
    let have = kovra_lib::shells::detect();
    for sh in ["cmd", "git-bash"] {
        if !have.iter().any(|s| s.id == sh) {
            continue;
        }
        let fx = Fx::new(Some(Duration::from_secs(6)));
        fx.shell(sh);
        let dir = two(&fx, 8);
        fx.start("web").await;
        fx.status("web", ServiceStatus::Running, 90).await;
        fx.sup.stop_all().await.unwrap();
        fx.start("web").await;
        fx.status("web", ServiceStatus::Running, 60).await;
        assert_eq!(installs(&dir), ["begin", "end"], "{sh}: known as finished");
        fx.sup.stop_all().await.unwrap();
    }
}

// ------------------------------------------------------------------------------------------
// stopping, and what is left
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_a_run_left_behind_ends_with_the_stop_and_before_the_next_start() {
    let fx = Fx::new(None);
    let dir = fx.repo(&[]);
    let port = free_port();
    let mut web = def(&fx.js("parent.js", &format!("{DETACHED} process.stdin.on('data', () => process.exit(1)); setInterval(() => {{}}, 1000);")), Some(port));
    web.env.insert("CHILD".into(), LISTEN.into());
    web.env.insert("CHILD_PID".into(), fx.root.join("child.pid").display().to_string());
    fx.save(&dir, vec![("web", web)]);
    fx.start("web").await;
    fx.status("web", ServiceStatus::Running, 40).await;
    let child = fx.pid("child.pid").await;
    assert!(alive(child));
    fx.sup.stop_service(&key("web")).await.unwrap();
    assert!(!alive(child), "a child that does not get Ctrl+C ends with the stop");
    assert!(!ready::port_open(port).await);

    // the main process crashes and leaves its child on the port
    fx.start("web").await;
    fx.status("web", ServiceStatus::Running, 40).await;
    let term = fx.rt("web").term.unwrap();
    let child = fx.pid("child.pid").await;
    fx.sup.terminals().write(&term, "x\r").unwrap();
    fx.status("web", ServiceStatus::Crashed, 20).await;
    assert!(alive(child));
    fx.start("web").await;
    fx.status("web", ServiceStatus::Running, 40).await;
    assert!(!alive(child), "it is not in the way of the next start");
    assert_eq!(fx.rt("web").term.unwrap(), term, "in the same shell");
    fx.sup.stop_all().await.unwrap();
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_the_user_runs_in_the_background_of_the_terminal_stays() {
    let have = kovra_lib::shells::detect();
    // Git Bash: the real shell is a child of the `bash.exe` Kovra starts, and must stay too when a stop needs force
    for sh in ["powershell", "git-bash"] {
        if !have.iter().any(|s| s.id == sh) {
            continue;
        }
        let fx = Fx::new(None);
        fx.shell(sh);
        let dir = fx.repo(&[]);
        let stubborn = fx.js("stubborn.js", &format!("process.on('SIGINT', () => console.log('no'));{SERVER}"));
        fx.save(&dir, vec![("web", def(&stubborn, Some(free_port())))]);
        let mine = fx.root.join("mine.js");
        let out = fx.root.join("mine.pid");
        std::fs::write(&mine, format!("process.on('SIGINT', () => {{}}); require('fs').writeFileSync({:?}, String(process.pid)); setInterval(() => {{}}, 1000);", out.display().to_string())).unwrap();
        let t = fx.sup.ensure_service_terminal(&key("web"), 120, 30).await.unwrap();
        tokio::time::sleep(Duration::from_secs(4)).await;
        let line = if sh == "git-bash" { format!("node '{}' &\r", mine.display().to_string().replace('\\', "/")) } else { format!("Start-Process -WindowStyle Hidden node '{}'\r", mine.display()) };
        fx.sup.terminals().write(&t.id, &line).unwrap();
        let mine = fx.pid("mine.pid").await;

        fx.start("web").await;
        let r = fx.status("web", ServiceStatus::Running, 40).await;
        assert_ne!(r.pid, Some(mine));
        fx.sup.stop_service(&key("web")).await.unwrap();
        assert!(alive(mine), "{sh}: started by hand before the run");
        assert_eq!(fx.rt("web").status, ServiceStatus::Stopped);
        assert_eq!(fx.rt("web").term.as_deref(), Some(t.id.as_str()), "{sh}: the shell stays");
        assert!(fx.sup.terminals().info(&t.id).is_some_and(|i| !i.exited), "{sh}: the shell stays");
        end(mine);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_wins_over_a_restart_and_a_start_that_began_before_it() {
    let fx = Fx::new(None);
    let dir = fx.repo(&[]);
    let stubborn = fx.js("stubborn.js", &format!("process.on('SIGINT', () => console.log('no'));{SERVER}"));
    let quick = fx.js("quick.js", SERVER);
    fx.save(&dir, vec![("web", def(&stubborn, Some(free_port()))), ("api", def(&quick, Some(free_port())))]);
    for whole in [false, true] {
        fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
        for s in ["web", "api"] {
            fx.status(s, ServiceStatus::Running, 40).await;
        }
        // the restart is stopping the service (that takes five seconds) when the stop comes
        let sup = fx.sup.clone();
        let restart = tokio::spawn(async move {
            if whole { sup.restart_env("t", MAIN_ENV, false, None).await.map(|r| r.started) } else { sup.restart_service(&key("web")).await.map(|_| true) }
        });
        tokio::time::sleep(Duration::from_millis(1500)).await;
        fx.sup.stop_service(&key("web")).await.unwrap();
        assert_eq!(restart.await.unwrap(), Ok(true));
        fx.status("api", ServiceStatus::Running, 40).await;
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(fx.rt("web").status, ServiceStatus::Stopped, "whole environment: {whole}");
        fx.sup.stop_all().await.unwrap();
    }

    // a start that is still planning when the stop comes (nothing is queued yet, there is nothing to cancel)
    let ports = [key("web"), key("api")];
    let (a, b) = tokio::join!(biased_start(&fx.sup, &ports[1]), fx.sup.stop_service(&ports[1]));
    a.unwrap();
    b.unwrap();
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(!fx.rt("api").status.is_active(), "{:?}", fx.rt("api"));
    // and a start after the stop is a start
    fx.start("api").await;
    fx.status("api", ServiceStatus::Running, 40).await;
    fx.sup.stop_all().await.unwrap();
}

/// (`join!` polls in order: the start has begun when the stop is asked for)
async fn biased_start(sup: &Supervisor, key: &str) -> Result<(), String> {
    sup.start_service(key).await.map(|_| ())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_while_the_port_is_looked_at_is_a_stop() {
    let mut fx = Fx::new(None);
    let dir = fx.repo(&[]);
    let port = free_port();
    let cmd = fx.js("server.js", SERVER);
    fx.save(&dir, vec![("web", def(&cmd, Some(port)))]);
    let _taken = TcpListener::bind(("127.0.0.1", port)).unwrap();
    fx.start("web").await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    fx.sup.stop_service(&key("web")).await.unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(fx.rt("web").status, ServiceStatus::Stopped);
    assert!(!fx.seen("web").contains(&ServiceStatus::Crashed));
}

// ------------------------------------------------------------------------------------------
// deleting
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_environment_with_the_name_of_a_deleted_one_starts_from_nothing() {
    let fx = Fx::new(None);
    let dir = fx.repo(&[]);
    fx.save(&dir, vec![("worker", def("node -e \"console.log('old words'); process.exit(4)\"", None))]);
    // (the branch of a deleted environment stays, so each has its own)
    let new = |branch: &str| vec![NewEnvRepo { repo: "app".into(), base: Some("main".into()), branch: Some(branch.into()), dir: None }];
    let id = fx.sup.create_env("t", "again", new("first")).await.unwrap().id;
    let k = service_key("t", &id, "app/worker");
    fx.sup.start_service(&k).await.unwrap();
    fx.until("crashed", 40, || fx.sup.runtime_of(&k).status == ServiceStatus::Crashed).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let last = fx.sup.get_logs(&k, None, 1000).last().expect("a log").seq;
    fx.sup.delete_env("t", &id, true).await.unwrap();
    assert!(fx.sup.terminals().list().is_empty());

    let id2 = fx.sup.create_env("t", "again", new("second")).await.unwrap().id;
    assert_eq!(id2, id);
    assert_eq!(fx.sup.runtime_of(&k), ServiceRuntime::default());
    assert!(fx.sup.get_logs(&k, None, 1000).is_empty() && fx.sup.run_from(&k).is_none());
    // a window that remembers how far it read the old one gets the new lines
    fx.sup.start_service(&k).await.unwrap();
    fx.until("lines after the old ones", 40, || !fx.sup.get_logs(&k, Some(last), 1000).is_empty()).await;
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn removing_a_project_ends_its_shells_terminals_and_queued_starts() {
    let fx = Fx::new(Some(Duration::from_secs(60)));
    let dir = fx.repo(&[]);
    let cmd = fx.js("server.js", SERVER);
    let never = fx.js("never.js", "setInterval(() => {}, 1000);");
    let mut web = def(&cmd, Some(free_port()));
    web.wait_for = vec!["app/api".into()];
    fx.save(&dir, vec![("web", web), ("api", def(&never, Some(free_port())))]);
    fx.sup.ensure_service_terminal(&key("web"), 100, 30).await.unwrap();
    let shells = kovra_lib::shells::detect();
    let sh = kovra_lib::shells::pick(&shells, None).unwrap().clone();
    let of = |project: Option<&str>| TermRequest { project: project.map(str::to_string), ..TermRequest::plain(sh.clone(), dir.clone(), vec![], 100, 30) };
    fx.sup.terminals().create(of(Some("t"))).unwrap();
    let other = fx.sup.terminals().create(of(Some("another"))).unwrap();
    fx.start("web").await; // (waits for api)
    fx.until("queued", 20, || fx.sup.start_pending(&key("web")) && fx.rt("api").status == ServiceStatus::Starting).await;

    fx.sup.close_project("t").await.unwrap();
    let left: Vec<String> = fx.sup.terminals().list().into_iter().map(|t| t.id).collect();
    assert_eq!(left, [other.id], "only the terminal of the other project");
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(fx.sup.terminals().list().len(), 1, "nothing started afterwards");
    assert!(fx.sup.active_keys("t").is_empty() && !fx.sup.start_pending(&key("web")));
}
