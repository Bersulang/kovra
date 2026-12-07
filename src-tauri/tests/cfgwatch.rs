//! Integration tests of "配置文件变动时自动重启" (`cfgwatch`): a real `Supervisor`, real `node` services on free ports, temp
//! directories only (`KOVRA_HOME` points at a temp directory too, so the real `~/.kovra` is never touched).

use kovra_lib::envs::{service_key, MAIN_ENV};
use kovra_lib::events::{ChannelSink, Event};
use kovra_lib::model::*;
use kovra_lib::store::Store;
use kovra_lib::supervisor::{ServiceInfo, Supervisor};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Once};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedReceiver;

static INIT: Once = Once::new();

fn init_env() {
    INIT.call_once(|| {
        let dir = std::env::temp_dir().join(format!("kovra-cfgwatch-home-{}", std::process::id()));
        // SAFETY: runs exactly once, before any test touches the process environment.
        unsafe { std::env::set_var("KOVRA_HOME", &dir) };
    });
}

/// A free port below the range the system hands out as source ports.
fn free_port() -> u16 {
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let seed = std::process::id() * 7919 + std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0) / 1000;
    loop {
        let p = 20000 + ((seed + NEXT.fetch_add(1, Ordering::SeqCst) * 53) % 27000) as u16;
        if TcpListener::bind(("127.0.0.1", p)).is_ok() {
            return p;
        }
    }
}

/// Reads `.env` of its working folder once at start (as uvicorn, Spring Boot or `node server.js` do), exits 1 when it says
/// `BAD` (after 3 s for `LATEBAD`: long enough for the CPU sampler to report it), else listens on its port.
const SERVER_JS: &str = r#"
const http = require('http');
const fs = require('fs');
let env = '';
try { env = fs.readFileSync('.env', 'utf8'); } catch (e) {}
console.log('PID ' + process.pid);
console.log('ENV ' + env.trim().split(/\r?\n/).join(' '));
if (env.includes('LATEBAD')) { console.log('bad config, failing in 3 s'); setTimeout(() => process.exit(1), 3000); }
else if (env.includes('BAD')) { console.log('bad config'); process.exit(1); }
else http.createServer((q, r) => r.end('ok')).listen(+process.env.KOVRA_PORT, '127.0.0.1', () => console.log('listening'));
setInterval(() => {}, 1000);
"#;

const RESTART_MARK: &str = "已变动，重启服务";

struct Fx {
    root: PathBuf,
    _tmp: tempfile::TempDir,
    store: Store,
    sup: Supervisor,
    _rx: UnboundedReceiver<Event>,
}

impl Drop for Fx {
    fn drop(&mut self) {
        // whatever happens, no service process outlives its test
        self.sup.kill_all_now();
        std::thread::sleep(Duration::from_millis(300));
    }
}

impl Fx {
    fn new() -> Self {
        init_env();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let store = Store::new(root.join("home"));
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let sup = Supervisor::new(store.clone(), Arc::new(ChannelSink(tx)), tokio::runtime::Handle::current());
        Fx { root, _tmp: tmp, store, sup, _rx: rx }
    }

    fn git(&self, dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git runs");
        assert!(out.status.success(), "git {:?} failed: {}", args, String::from_utf8_lossy(&out.stderr));
    }

    /// A repository with `.env` (`A=1`) and one service per name, each on its own port, watching `patterns`.
    fn project(&self, services: &[&str], patterns: Option<&[&str]>) -> PathBuf {
        let dir = self.root.join("repos").join("api");
        std::fs::create_dir_all(&dir).unwrap();
        self.git(&dir, &["init", "-q"]);
        self.git(&dir, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        std::fs::write(dir.join("README.md"), "api").unwrap();
        std::fs::write(dir.join(".gitignore"), ".env\n").unwrap();
        self.git(&dir, &["add", "."]);
        self.git(&dir, &["commit", "-q", "-m", "init"]);
        std::fs::write(dir.join(".env"), "A=1\n").unwrap();
        let script = self.root.join("server.js");
        std::fs::write(&script, SERVER_JS).unwrap();
        let defs = services
            .iter()
            .map(|name| {
                let def = ServiceDef {
                    launcher: Some("custom".into()),
                    cmd: format!("node \"{}\"", script.display()),
                    port: Some(free_port()),
                    port_env: Some("PORT".into()),
                    restart_on_change: patterns.map(|p| p.iter().map(|s| s.to_string()).collect()),
                    ..Default::default()
                };
                (name.to_string(), def)
            })
            .collect();
        let repo = Repo { name: "api".into(), path: dir.to_string_lossy().into_owned(), services: defs };
        self.store.save_project(Project { id: "t".into(), name: "T".into(), repos: vec![repo], ..Default::default() }).unwrap();
        dir
    }

    fn key(&self, service: &str) -> String {
        service_key("t", MAIN_ENV, &format!("api/{service}"))
    }

    fn rt(&self, service: &str) -> ServiceRuntime {
        self.sup.runtime_of(&self.key(service))
    }

    fn logs(&self, service: &str) -> Vec<String> {
        self.sup.get_logs(&self.key(service), None, 10_000).into_iter().map(|l| l.text).collect()
    }

    fn restarts(&self, service: &str) -> usize {
        self.logs(service).iter().filter(|l| l.starts_with("[Kovra]") && l.contains(RESTART_MARK)).count()
    }

    async fn info(&self, service: &str) -> ServiceInfo {
        let view = self.sup.get_environments("t").await.unwrap();
        let key = self.key(service);
        view.environments.into_iter().flat_map(|e| e.services).find(|s| s.key == key).expect("the service is listed")
    }

    async fn start(&self, service: &str) {
        assert!(self.sup.start_service(&self.key(service)).await.unwrap().started);
    }

    /// Running with a known process; then a moment for the watcher to take its hashes.
    async fn running_pid(&self, service: &str, secs: u64) -> u32 {
        let pid = self.until(secs, || {
            let r = self.rt(service);
            (r.status == ServiceStatus::Running).then_some(r.pid).flatten()
        })
        .await
        .unwrap_or_else(|| panic!("{service} is not running: {:?}; logs: {:#?}", self.rt(service), self.logs(service)));
        pid
    }

    async fn until<T>(&self, secs: u64, mut f: impl FnMut() -> Option<T>) -> Option<T> {
        let end = Instant::now() + Duration::from_secs(secs);
        loop {
            if let Some(v) = f() {
                return Some(v);
            }
            if Instant::now() > end {
                return None;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    fn write_env(&self, dir: &Path, text: &str) {
        std::fs::write(dir.join(".env"), text).unwrap();
    }
}

/// Time for the watcher to start after the service is running.
const SETTLE: Duration = Duration::from_millis(1500);

// ------------------------------------------------------------------------------------------
// (a) a real change restarts once
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_real_change_restarts_the_service_once() {
    let fx = Fx::new();
    let dir = fx.project(&["api"], Some(&[".env"]));
    fx.start("api").await;
    let pid1 = fx.running_pid("api", 30).await;
    let info = fx.info("api").await;
    let ar = info.auto_restart.expect("the setting is on");
    assert_eq!((ar.patterns, ar.paused, ar.last_restart_ms), (vec![".env".to_string()], false, None));
    tokio::time::sleep(SETTLE).await;

    let t0 = Instant::now();
    fx.write_env(&dir, "A=2\n");
    // the [Kovra] line, then a new process that runs
    fx.until(10, || (fx.restarts("api") == 1).then_some(())).await.unwrap_or_else(|| panic!("no restart; logs: {:#?}", fx.logs("api")));
    let line_after = t0.elapsed();
    let pid2 = fx
        .until(20, || {
            let r = fx.rt("api");
            r.pid.filter(|p| r.status == ServiceStatus::Running && *p != pid1)
        })
        .await
        .unwrap_or_else(|| panic!("not running again with a new process: {:?}; logs: {:#?}", fx.rt("api"), fx.logs("api")));
    let running_after = t0.elapsed();
    eprintln!("[cfgwatch] restart line after {line_after:?}, running again (pid {pid1} -> {pid2}) after {running_after:?}");
    assert!(running_after < Duration::from_secs(8), "restarted within ~5 s: {running_after:?}");
    // (the terminal's text reaches the log a moment after the status moves)
    fx.until(5, || fx.logs("api").iter().any(|l| l == "ENV A=2").then_some(()))
        .await
        .unwrap_or_else(|| panic!("the new process read the new file: {:#?}", fx.logs("api")));
    let logs = fx.logs("api");
    assert!(logs.iter().any(|l| l == "[Kovra] .env 已变动，重启服务"), "{logs:#?}");
    // the line is in the log file as well
    let file = std::fs::read_to_string(fx.sup.log_file_path(&fx.key("api")).unwrap()).unwrap();
    assert!(file.contains("[Kovra] .env 已变动，重启服务"), "{file}");
    let ar = fx.info("api").await.auto_restart.unwrap();
    assert!(ar.last_restart_ms.is_some());
    assert_eq!(ar.last_files, [".env"]);
    // exactly once
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(fx.restarts("api"), 1);
    assert_eq!(fx.rt("api").pid, Some(pid2));
    fx.sup.stop_all().await.unwrap();
}

// ------------------------------------------------------------------------------------------
// (b) an unchanged save does not restart
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn saving_the_same_content_does_not_restart() {
    let fx = Fx::new();
    let dir = fx.project(&["api"], Some(&[".env"]));
    fx.start("api").await;
    let pid = fx.running_pid("api", 30).await;
    tokio::time::sleep(SETTLE).await;
    fx.write_env(&dir, "A=1\n");
    tokio::time::sleep(Duration::from_millis(200)).await;
    fx.write_env(&dir, "A=1\n");
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(fx.restarts("api"), 0, "{:#?}", fx.logs("api"));
    let r = fx.rt("api");
    assert_eq!((r.status, r.pid), (ServiceStatus::Running, Some(pid)));
    assert_eq!(fx.info("api").await.auto_restart.unwrap().last_restart_ms, None);
    // a file the patterns do not name changes nothing either
    std::fs::write(dir.join("notes.txt"), "x").unwrap();
    std::fs::write(dir.join(".env.local"), "B=1").unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(fx.restarts("api"), 0, "only .env is watched: {:#?}", fx.logs("api"));
    fx.sup.stop_all().await.unwrap();
}

// ------------------------------------------------------------------------------------------
// (c) a burst restarts once
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_burst_of_writes_restarts_once() {
    let fx = Fx::new();
    let dir = fx.project(&["api"], Some(&[".env"]));
    fx.start("api").await;
    let pid1 = fx.running_pid("api", 30).await;
    tokio::time::sleep(SETTLE).await;
    let t0 = Instant::now();
    for i in 2..7 {
        fx.write_env(&dir, &format!("A={i}\n"));
        tokio::time::sleep(Duration::from_millis(60)).await;
    }
    // (60 ms apart: one burst; a busy machine may stretch the sleeps, never to the quiet second)
    assert!(t0.elapsed() < Duration::from_millis(900), "five writes within ~300 ms: {:?}", t0.elapsed());
    fx.until(20, || {
        let r = fx.rt("api");
        (r.status == ServiceStatus::Running && r.pid.is_some_and(|p| p != pid1)).then_some(())
    })
    .await
    .unwrap_or_else(|| panic!("not restarted: {:?}; logs: {:#?}", fx.rt("api"), fx.logs("api")));
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(fx.restarts("api"), 1, "{:#?}", fx.logs("api"));
    let logs = fx.logs("api");
    assert!(logs.iter().any(|l| l == "ENV A=6"), "the last write is what the new process read: {logs:#?}");
    fx.sup.stop_all().await.unwrap();
}

// ------------------------------------------------------------------------------------------
// (d) Kovra's own git operation does not restart
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_change_made_by_a_kovra_git_operation_does_not_restart() {
    let fx = Fx::new();
    let dir = fx.project(&["api"], Some(&[".env"]));
    fx.start("api").await;
    fx.running_pid("api", 30).await;
    tokio::time::sleep(SETTLE).await;
    // what the Git page does (rollback, update): the folder is busy, its services are stopped around the operation
    let d = dir.clone();
    let ((), restarted) = fx
        .sup
        .with_dir_stopped("t", &dir.to_string_lossy(), move || {
            std::fs::write(d.join(".env"), "A=from-git\n").unwrap();
            std::thread::sleep(Duration::from_millis(1500));
        })
        .await
        .unwrap();
    assert_eq!(restarted, ["api/api"]);
    let pid = fx.running_pid("api", 30).await;
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(fx.restarts("api"), 0, "{:#?}", fx.logs("api"));
    let r = fx.rt("api");
    assert_eq!((r.status, r.pid), (ServiceStatus::Running, Some(pid)), "no automatic restart after the operation");
    assert_eq!(fx.info("api").await.auto_restart.unwrap().last_restart_ms, None);
    assert!(fx.logs("api").iter().any(|l| l == "ENV A=from-git"), "{:#?}", fx.logs("api"));
    // the hashes were taken again: a later real change restarts once
    fx.write_env(&dir, "A=3\n");
    fx.until(10, || (fx.restarts("api") == 1).then_some(())).await.unwrap_or_else(|| panic!("{:#?}", fx.logs("api")));
    fx.sup.stop_all().await.unwrap();
}

// ------------------------------------------------------------------------------------------
// (e) a crash loop pauses auto restart
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn crashing_twice_after_automatic_restarts_pauses_them() {
    let fx = Fx::new();
    let dir = fx.project(&["api"], Some(&[".env"]));
    fx.start("api").await;
    fx.running_pid("api", 30).await;
    tokio::time::sleep(SETTLE).await;
    let crashed_after = |n: usize| {
        let fx = &fx;
        async move {
            // (the [Kovra] line comes before the restart: count the runs that read the broken file as well)
            let bad = || fx.logs("api").iter().filter(|l| l.starts_with("bad config")).count();
            fx.until(30, || (fx.restarts("api") == n && bad() == n && fx.rt("api").status == ServiceStatus::Crashed).then_some(()))
                .await
                .unwrap_or_else(|| panic!("expected crash after restart {n}: {:?}; logs: {:#?}", fx.rt("api"), fx.logs("api")));
        }
    };

    // 1st automatic restart: the new configuration is broken, it crashes 3 s later (its CPU figures are cleared after the crash:
    // the same crash is not counted twice, and the watcher stays)
    fx.write_env(&dir, "LATEBAD=1\n");
    crashed_after(1).await;
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert!(!fx.info("api").await.auto_restart.unwrap().paused, "one quick crash does not pause");
    // 2nd: still broken, crashes again: paused
    fx.write_env(&dir, "BAD=2\n");
    crashed_after(2).await;
    fx.until(20, || fx.logs("api").iter().any(|l| l == "[Kovra] 自动重启后连续崩溃，已暂停自动重启").then_some(()))
        .await
        .unwrap_or_else(|| panic!("no pause line: {:#?}", fx.logs("api")));
    assert!(fx.info("api").await.auto_restart.unwrap().paused);
    // a 3rd change is not restarted
    fx.write_env(&dir, "BAD=3\n");
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(fx.restarts("api"), 2, "{:#?}", fx.logs("api"));
    assert_eq!(fx.rt("api").status, ServiceStatus::Crashed);
    assert!(fx.info("api").await.auto_restart.unwrap().paused);

    // the user fixes the file and starts it: the pause is over, and changes restart it again
    fx.write_env(&dir, "A=1\n");
    fx.start("api").await;
    let pid = fx.running_pid("api", 30).await;
    assert!(!fx.info("api").await.auto_restart.unwrap().paused, "a manual start ends the pause");
    tokio::time::sleep(SETTLE).await;
    fx.write_env(&dir, "A=2\n");
    fx.until(20, || {
        let r = fx.rt("api");
        (fx.restarts("api") == 3 && r.status == ServiceStatus::Running && r.pid.is_some_and(|p| p != pid)).then_some(())
    })
    .await
    .unwrap_or_else(|| panic!("not restarted after the pause ended: {:?}; logs: {:#?}", fx.rt("api"), fx.logs("api")));
    fx.sup.stop_all().await.unwrap();
}

// ------------------------------------------------------------------------------------------
// the setting
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn off_by_default_and_switched_on_while_running() {
    let fx = Fx::new();
    let dir = fx.project(&["api"], None);
    fx.start("api").await;
    let pid = fx.running_pid("api", 30).await;
    assert!(fx.info("api").await.auto_restart.is_none(), "off unless switched on");
    tokio::time::sleep(SETTLE).await;
    fx.write_env(&dir, "A=2\n");
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!((fx.restarts("api"), fx.rt("api").pid), (0, Some(pid)));

    // switched on in the service settings while it runs: watched from now on
    let mut def = fx.store.get_project("t").unwrap().repos[0].services["api"].clone();
    def.restart_on_change = Some(vec![".env".into(), ".env.*".into()]);
    kovra_lib::envops::save_service(&fx.store, "t", "api", "api", def.clone()).unwrap();
    fx.sup.emit_envs_changed("t");
    tokio::time::sleep(SETTLE).await;
    std::fs::write(dir.join(".env.local"), "B=1").unwrap();
    fx.until(10, || (fx.restarts("api") == 1).then_some(())).await.unwrap_or_else(|| panic!("{:#?}", fx.logs("api")));
    assert!(fx.logs("api").iter().any(|l| l == "[Kovra] .env.local 已变动，重启服务"));
    // (the line is written before the stop: wait for the new process)
    let old = pid;
    let pid = fx
        .until(20, || {
            let r = fx.rt("api");
            r.pid.filter(|p| r.status == ServiceStatus::Running && *p != old)
        })
        .await
        .unwrap_or_else(|| panic!("not running again: {:?}; logs: {:#?}", fx.rt("api"), fx.logs("api")));

    // and off again
    def.restart_on_change = None;
    kovra_lib::envops::save_service(&fx.store, "t", "api", "api", def).unwrap();
    fx.sup.emit_envs_changed("t");
    tokio::time::sleep(SETTLE).await;
    fx.write_env(&dir, "A=3\n");
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!((fx.restarts("api"), fx.rt("api").pid), (1, Some(pid)));
    // a pattern Kovra cannot use is refused when saving
    let mut bad = fx.store.get_project("t").unwrap().repos[0].services["api"].clone();
    bad.restart_on_change = Some(vec!["**/.env".into()]);
    assert!(kovra_lib::envops::save_service(&fx.store, "t", "api", "api", bad).is_err());
    fx.sup.stop_all().await.unwrap();
}

/// A project file written before the setting existed loads and is written back byte for byte the same.
#[test]
fn an_old_project_file_is_saved_back_byte_for_byte() {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().join("home"));
    std::fs::create_dir_all(tmp.path().join("home/projects")).unwrap();
    let file = store.project_path("old").unwrap();
    std::fs::write(&file, OLD_PROJECT).unwrap();
    let p = store.get_project("old").unwrap();
    assert!(p.repos.iter().flat_map(|r| r.services.values()).all(|s| s.restart_on_change.is_none()));
    // a change that is written back (and one that is not a change at all)
    store.update_project("old", |_| Ok(())).unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), OLD_PROJECT);
    kovra_lib::envops::save_service(&store, "old", "shop-api", "api", p.repos[0].services["api"].clone()).unwrap();
    let back = std::fs::read_to_string(&file).unwrap();
    assert_eq!(back, OLD_PROJECT);
    assert!(!back.contains("restart_on_change"));
}

/// As Kovra 1.2.0 writes a project file.
const OLD_PROJECT: &str = "id: old
name: Shop
repos:
- name: shop-api
  path: C:/work/shop/shop-api
  services:
    api:
      launcher: fastapi
      port: 8000
      env:
        DEBUG: '1'
      wait_for:
      - shop-auth/auth
- name: shop-web
  path: C:/work/shop/shop-web
  services:
    web:
      launcher: vite
      port: 5173
      links:
      - env: VITE_API_URL
        service: shop-api/api
        auto: true
        mode: replace
- name: shop-auth
  path: C:/work/shop/shop-auth
  services:
    auth:
      launcher: custom
      cmd: node server.js
      port: 9000
      change_port: false
envs:
- id: '682'
  name: Login
  members:
    shop-api: C:/work/shop/shop-api_682
    shop-web: null
ports:
  C:/work/shop/shop-api_682:
    shop-api/api: 8010
settings:
  dir_pattern: '{repo}_{env}'
  branch_pattern: feature/{env}
  copy_files:
  - .env
  - .env.*
  - application-local.*
  - config.local.*
  - local.settings.json
  auto_prepare: true
  last_repos: null
  base_branches: {}
";

// ------------------------------------------------------------------------------------------
// resources: ten watched services stay idle (run on its own: `cargo test --test cfgwatch -- --ignored`)
// ------------------------------------------------------------------------------------------

fn own_cpu_100ns() -> u64 {
    kovra_lib::process::stats::read(std::process::id()).map(|r| r.cpu_time).unwrap_or(0)
}

/// CPU of this process over `secs`, in percent of one core.
async fn idle_cpu(secs: u64) -> f64 {
    let (c0, t0) = (own_cpu_100ns(), Instant::now());
    tokio::time::sleep(Duration::from_secs(secs)).await;
    let (c1, wall) = (own_cpu_100ns(), t0.elapsed());
    (c1 - c0) as f64 / (wall.as_secs_f64() * 10_000_000.0) * 100.0
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "measures the CPU of the whole test process: run alone"]
async fn ten_watched_services_stay_idle() {
    let fx = Fx::new();
    let names: Vec<String> = (0..10).map(|i| format!("s{i}")).collect();
    let refs: Vec<&str> = names.iter().map(String::as_str).collect();
    fx.project(&refs, None);
    for n in &refs {
        fx.start(n).await;
    }
    for n in &refs {
        fx.running_pid(n, 60).await;
    }
    tokio::time::sleep(Duration::from_secs(3)).await;
    let off = idle_cpu(10).await;

    // the same ten services, each with its watcher
    let mut project = fx.store.get_project("t").unwrap();
    for d in project.repos[0].services.values_mut() {
        d.restart_on_change = Some(vec![".env".into(), ".env.*".into()]);
    }
    for (name, def) in project.repos[0].services.clone() {
        kovra_lib::envops::save_service(&fx.store, "t", "api", &name, def).unwrap();
    }
    fx.sup.emit_envs_changed("t");
    tokio::time::sleep(Duration::from_secs(3)).await;
    for n in &refs {
        assert!(fx.info(n).await.auto_restart.is_some());
    }
    let on = idle_cpu(10).await;
    eprintln!("[cfgwatch] idle CPU of the test process over 10 s, 10 running services: without watchers {off:.2}% of one core, with 10 watchers {on:.2}% (difference {:.2})", on - off);
    for n in &refs {
        assert_eq!(fx.restarts(n), 0);
    }
    // (no bound on the difference: the monitors of ten debug-build services alone vary by ±20 % of a core between runs; the
    // watchers on their own are measured by `cfgwatch::tests::ten_idle_watchers_use_no_cpu`)
    fx.sup.stop_all().await.unwrap();
}
