//! Where a service's requests actually go, seen in the real connection table: real `git`, real `node` services, temp
//! directories only. Windows only: the connection table is read on Windows only for now.
#![cfg(windows)]

use kovra_lib::envs::{service_key, MAIN_ENV};
use kovra_lib::events::NullSink;
use kovra_lib::model::*;
use kovra_lib::outbound::OutboundLink;
use kovra_lib::store::Store;
use kovra_lib::supervisor::Supervisor;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Once};
use std::time::{Duration, Instant};

static INIT: Once = Once::new();

fn init_env() {
    INIT.call_once(|| {
        let dir = std::env::temp_dir().join(format!("kovra-test-home-{}", std::process::id()));
        // Points at a directory that is never created: any accidental use would fail loudly.
        // SAFETY: runs exactly once, before any test touches the process environment.
        unsafe { std::env::set_var("KOVRA_HOME", &dir) };
    });
}

/// A port that is free now and whose next three "+10" neighbours are free as well, below the range of the system's source
/// ports (probes would take a neighbouring port now and then).
fn free_port() -> u16 {
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let seed = std::process::id() * 7919 + std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0) / 1000;
    loop {
        let p = 20000 + ((seed + NEXT.fetch_add(1, Ordering::SeqCst) * 53) % 27000) as u16;
        if (0..=3u16).all(|i| TcpListener::bind(("127.0.0.1", p + i * 10)).is_ok()) {
            return p;
        }
    }
}

/// The backend: answers on its port (`KOVRA_PORT`, which Kovra sets).
const BACKEND_JS: &str = r#"
const port = +process.env.KOVRA_PORT;
require('http').createServer((q, r) => r.end('backend ' + port)).listen(port, '127.0.0.1', () => console.log('listening ' + port));
setInterval(() => {}, 1000);
"#;

/// The frontend: a dev server on its own port, and a proxy that sends requests to the port given on the command line over
/// one keep-alive connection (the target written as a literal, as in a `vite.config` that no variable controls).
const FRONTEND_JS: &str = r#"
const http = require('http');
const port = +process.env.KOVRA_PORT;
const target = +process.argv[2];
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
http.createServer((q, r) => r.end('frontend')).listen(port, '127.0.0.1', () => console.log('listening ' + port));
function tick() {
  http.get({ host: '127.0.0.1', port: target, path: '/', agent }, (r) => { r.resume(); r.on('end', () => setTimeout(tick, 400)); })
    .on('error', () => setTimeout(tick, 400));
}
tick();
"#;

struct Fx {
    root: PathBuf,
    _tmp: tempfile::TempDir,
    store: Store,
    sup: Supervisor,
}

impl Drop for Fx {
    fn drop(&mut self) {
        // whatever an assertion did, no service outlives its test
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
        .expect("git runs");
    assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
}

impl Fx {
    fn new() -> Self {
        init_env();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let store = Store::new(root.join("home"));
        let sup = Supervisor::new(store.clone(), Arc::new(NullSink), tokio::runtime::Handle::current());
        Fx { root, _tmp: tmp, store, sup }
    }

    /// Repo `name` on branch main with `files` committed, plus one worktree `<name>_<tag>` per `(tag, branch)`.
    fn make_repo(&self, name: &str, files: &[(&str, &str)], worktrees: &[(&str, &str)]) -> PathBuf {
        let dir = self.root.join("repos").join(name);
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q"]);
        git(&dir, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        std::fs::write(dir.join("README.md"), name).unwrap();
        for (f, content) in files {
            std::fs::write(dir.join(f), content).unwrap();
        }
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-q", "-m", "init"]);
        for (tag, branch) in worktrees {
            let wt = self.root.join("repos").join(format!("{name}_{tag}"));
            git(&dir, &["worktree", "add", "-q", "-b", branch, &wt.to_string_lossy()]);
        }
        dir
    }

    fn script(&self, name: &str, body: &str) -> PathBuf {
        let dir = self.root.join("scripts");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join(name);
        std::fs::write(&p, body).unwrap();
        p
    }

    async fn wait_running(&self, key: &str, secs: u64) {
        let end = Instant::now() + Duration::from_secs(secs);
        loop {
            let r = self.sup.runtime_of(key);
            if r.status == ServiceStatus::Running {
                return;
            }
            assert!(Instant::now() < end, "{key} did not start: {r:?}; logs: {:?}", self.sup.get_logs(key, None, 200).into_iter().map(|l| l.text).collect::<Vec<_>>());
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// The links of a service as the window reads them (`ServiceInfo.outbound`).
    async fn outbound(&self, key: &str) -> Vec<OutboundLink> {
        let view = self.sup.get_environments("t").await.unwrap();
        view.environments.iter().flat_map(|e| e.services.iter()).find(|s| s.key == key).map(|s| s.outbound.clone()).unwrap_or_default()
    }

    /// Wait until the service has a link to `port`.
    async fn wait_link(&self, key: &str, port: u16, secs: u64) -> OutboundLink {
        let end = Instant::now() + Duration::from_secs(secs);
        loop {
            let links = self.outbound(key).await;
            if let Some(l) = links.iter().find(|l| l.port == port) {
                return l.clone();
            }
            assert!(Instant::now() < end, "no link of {key} to :{port} within {secs} s; links: {links:?}");
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }
}

fn service(cmd: String, port: u16) -> ServiceDef {
    ServiceDef { launcher: Some("custom".into()), cmd, port: Some(port), port_env: Some("PORT".into()), ..Default::default() }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_frontend_that_reaches_another_environments_backend_is_flagged() {
    let fx = Fx::new();
    let (be_port, fe_port) = (free_port(), free_port());
    // the proxy target written as a literal: the main environment's backend
    let vite = format!("export default {{\n  server: {{\n    proxy: {{\n      '/api': {{ target: 'http://localhost:{be_port}', changeOrigin: true }},\n    }},\n  }},\n}}\n");
    let backend = fx.make_repo("backend", &[], &[("t", "feature/test-env")]);
    let frontend = fx.make_repo("frontend", &[("vite.config.ts", &vite)], &[("t", "feature/test-env")]);
    let be_js = fx.script("backend.js", BACKEND_JS);
    let fe_js = fx.script("frontend.js", FRONTEND_JS);
    let repo = |name: &str, path: &Path, svc: &str, def: ServiceDef| Repo { name: name.into(), path: path.to_string_lossy().into_owned(), services: [(svc.to_string(), def)].into_iter().collect() };
    fx.store
        .save_project(Project {
            id: "t".into(),
            name: "T".into(),
            repos: vec![
                repo("backend", &backend, "api", service(format!("node \"{}\"", be_js.display()), be_port)),
                repo("frontend", &frontend, "web", service(format!("node \"{}\" {be_port}", fe_js.display()), fe_port)),
            ],
            ..Default::default()
        })
        .unwrap();
    fx.sup.start_outbound_monitor(|| true);

    let view = fx.sup.get_environments("t").await.unwrap();
    let test_env = view.environments.iter().find(|e| !e.is_main).expect("the second environment");
    let test_id = test_env.id.clone();
    let own_be = test_env.services.iter().find(|s| s.repo == "backend").and_then(|s| s.port).expect("the second environment runs its own backend");
    assert_ne!(own_be, be_port);
    let (be_main, be_test, fe_test, fe_main) = (
        service_key("t", MAIN_ENV, "backend/api"),
        service_key("t", &test_id, "backend/api"),
        service_key("t", &test_id, "frontend/web"),
        service_key("t", MAIN_ENV, "frontend/web"),
    );

    // the main backend, the second environment's backend, and its frontend, which goes to the main backend
    for k in [&be_main, &be_test, &fe_test] {
        assert!(fx.sup.start_service(k).await.unwrap().started, "{k}");
    }
    for k in [&be_main, &be_test, &fe_test] {
        fx.wait_running(k, 60).await;
    }
    let l = fx.wait_link(&fe_test, be_port, 10).await;
    assert_eq!(l.target_key.as_deref(), Some(be_main.as_str()));
    assert_eq!(l.target.as_deref(), Some("backend/api"));
    assert_eq!(l.target_env.as_deref(), Some(MAIN_ENV));
    assert!(l.wrong_env, "the second environment runs its own backend: {l:?}");
    assert!(!l.borrowed);
    assert!(l.external.is_none());
    let h = l.hardcoded.as_ref().expect("the literal in vite.config.ts");
    assert_eq!((h.file.as_str(), h.line, h.port), ("vite.config.ts", 4, be_port));
    // what the backends receive is inbound: they have no links
    assert!(fx.outbound(&be_main).await.is_empty());
    assert!(fx.outbound(&be_test).await.is_empty());

    // the main environment's frontend goes to its own environment's backend
    assert!(fx.sup.start_service(&fe_main).await.unwrap().started);
    fx.wait_running(&fe_main, 60).await;
    let l = fx.wait_link(&fe_main, be_port, 10).await;
    assert_eq!(l.target_key.as_deref(), Some(be_main.as_str()));
    assert_eq!(l.target_env.as_deref(), Some(MAIN_ENV));
    assert!(!l.wrong_env && !l.borrowed, "{l:?}");

    // a stopped service loses its links
    fx.sup.stop_service(&fe_test).await.unwrap();
    let end = Instant::now() + Duration::from_secs(10);
    while !fx.outbound(&fe_test).await.is_empty() {
        assert!(Instant::now() < end, "the links of a stopped service stay");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// What one tick costs with about 300 established connections on the machine (loopback pairs of this process on top of
/// whatever the machine has), while a service is up.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_tick_reads_the_tables_once_and_is_cheap() {
    let fx = Fx::new();
    let be_port = free_port();
    let backend = fx.make_repo("backend", &[], &[]);
    let be_js = fx.script("backend.js", BACKEND_JS);
    fx.store
        .save_project(Project {
            id: "t".into(),
            name: "T".into(),
            repos: vec![Repo { name: "backend".into(), path: backend.to_string_lossy().into_owned(), services: [("api".to_string(), service(format!("node \"{}\"", be_js.display()), be_port))].into_iter().collect() }],
            ..Default::default()
        })
        .unwrap();
    let key = service_key("t", MAIN_ENV, "backend/api");
    assert!(fx.sup.start_service(&key).await.unwrap().started);
    fx.wait_running(&key, 60).await;

    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    // topped up to about 300 established connections on the machine (each pair is two of them)
    let have = kovra_lib::process::conns::connections().len();
    let mut keep = vec![];
    for _ in 0..300usize.saturating_sub(have) / 2 {
        let c = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let (s, _) = l.accept().unwrap();
        keep.push((c, s));
    }
    let sup = fx.sup.clone();
    let reports = tokio::task::spawn_blocking(move || {
        // the first tick reads the plan (git) and the config files: the ones after it are the steady cost
        let first = sup.outbound_tick();
        let rest: Vec<_> = (0..10).map(|_| sup.outbound_tick()).collect();
        (first, rest)
    })
    .await
    .unwrap();
    let (first, rest) = reports;
    let mut ms: Vec<f64> = rest.iter().map(|r| r.elapsed.as_secs_f64() * 1000.0).collect();
    ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let conns = rest.iter().map(|r| r.conns).min().unwrap();
    println!(
        "outbound tick: {} sources, {} established connections; first {:.2} ms; steady median {:.2} ms, max {:.2} ms",
        rest[0].sources,
        conns,
        first.elapsed.as_secs_f64() * 1000.0,
        ms[ms.len() / 2],
        ms[ms.len() - 1]
    );
    assert_eq!(rest[0].sources, 1);
    assert!(conns >= 290, "{conns}");
    assert!(ms[ms.len() / 2] < 500.0, "a tick takes {ms:?} ms");
    drop(keep);
}
