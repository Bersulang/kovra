//! Integration tests: real `git`, real `node` processes, temp directories only.
//!
//! Every test uses its own temp directory as the Kovra home (`Store::new`) and the whole
//! binary additionally points `KOVRA_HOME` at a temp directory, so the real `~/.kovra` is
//! never touched.

use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Once};
use std::time::{Duration, Instant};
use kovra_lib::envops::NewEnvRepo;
use kovra_lib::envs::{service_key, HintKind, LinkState, SingleReason, MAIN_ENV};
use kovra_lib::events::{ChannelSink, Event};
use kovra_lib::launchers::Category;
use kovra_lib::model::*;
use kovra_lib::process::ready;
use kovra_lib::store::Store;
use kovra_lib::supervisor::{EnvStatus, EnvironmentInfo, Supervisor};
use tokio::sync::mpsc::UnboundedReceiver;

// ------------------------------------------------------------------------------------------
// helpers
// ------------------------------------------------------------------------------------------

static INIT: Once = Once::new();

fn init_env() {
    INIT.call_once(|| {
        let dir = std::env::temp_dir().join(format!("kovra-test-home-{}", std::process::id()));
        // Points at a directory that is never created: any accidental use would fail loudly.
        // SAFETY: runs exactly once, before any test touches the process environment.
        unsafe { std::env::set_var("KOVRA_HOME", &dir) };
    });
}

/// A port that is free now and whose next three "+10" neighbours are free as well. It is taken from below the range the system
/// hands out as source ports of connections (49152 and up): the probes that look at a service's port would otherwise take
/// the neighbouring port now and then.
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

struct Fx {
    root: PathBuf,
    _tmp: tempfile::TempDir,
    store: Store,
    sup: Supervisor,
    rx: UnboundedReceiver<Event>,
    /// project id used by the key helpers below
    pid: String,
}

impl Drop for Fx {
    fn drop(&mut self) {
        // Safety net: whatever happens, no service process outlives its test.
        self.sup.kill_all_now();
        std::thread::sleep(Duration::from_millis(300));
    }
}

fn node_script(root: &Path, name: &str, body: &str) -> String {
    let dir = root.join("scripts");
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join(name);
    std::fs::write(&p, body).unwrap();
    format!("node \"{}\"", p.display())
}

/// A service that can be given another port (through `PORT`).
fn def(cmd: &str, port: Option<u16>) -> ServiceDef {
    ServiceDef {
        launcher: Some("custom".into()),
        cmd: cmd.to_string(),
        port,
        port_env: port.map(|_| "PORT".to_string()),
        ..Default::default()
    }
}

/// A service whose port cannot be given from outside ("只能运行一份").
fn fixed(cmd: &str, port: u16) -> ServiceDef {
    ServiceDef { launcher: Some("custom".into()), cmd: cmd.to_string(), port: Some(port), ..Default::default() }
}

fn link(env: &str, service: &str) -> Link {
    Link { env: env.into(), service: service.into(), host: None, auto: true, mode: None }
}

impl Fx {
    fn new(ready_timeout: Option<Duration>) -> Self {
        init_env();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let store = Store::new(root.join("home"));
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let sink = Arc::new(ChannelSink(tx));
        let handle = tokio::runtime::Handle::current();
        let sup = match ready_timeout {
            Some(t) => Supervisor::with_ready_timeout(store.clone(), sink, handle, t),
            None => Supervisor::new(store.clone(), sink, handle),
        };
        Fx { root, _tmp: tmp, store, sup, rx, pid: "t".into() }
    }

    fn git(&self, dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git runs");
        assert!(out.status.success(), "git {:?} failed: {}", args, String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// Repo `name` on branch main plus one sibling worktree `<name>_<tag>` per `(tag, branch)`.
    fn make_repo(&self, name: &str, worktrees: &[(&str, &str)]) -> PathBuf {
        self.make_repo_with(name, &[], worktrees)
    }

    /// Like [`Fx::make_repo`], with extra committed files (`(name, content)`).
    fn make_repo_with(&self, name: &str, files: &[(&str, &str)], worktrees: &[(&str, &str)]) -> PathBuf {
        let dir = self.root.join("repos").join(name);
        std::fs::create_dir_all(&dir).unwrap();
        self.git(&dir, &["init", "-q"]);
        self.git(&dir, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        std::fs::write(dir.join("README.md"), name).unwrap();
        for (f, content) in files {
            std::fs::write(dir.join(f), content).unwrap();
        }
        std::fs::write(dir.join(".gitignore"), "node_modules\n.env*.local\n").unwrap();
        self.git(&dir, &["add", "."]);
        self.git(&dir, &["commit", "-q", "-m", "init"]);
        for (tag, branch) in worktrees {
            let wt = self.root.join("repos").join(format!("{name}_{tag}"));
            self.git(&dir, &["worktree", "add", "-q", "-b", branch, &wt.to_string_lossy()]);
        }
        dir
    }

    fn repo(&self, name: &str, path: &Path, services: Vec<(&str, ServiceDef)>) -> Repo {
        Repo {
            name: name.into(),
            path: path.to_string_lossy().into_owned(),
            services: services.into_iter().map(|(n, d)| (n.to_string(), d)).collect(),
        }
    }

    fn save(&self, repos: Vec<Repo>) -> Project {
        self.store.save_project(Project { id: "t".into(), name: "T".into(), repos, ..Default::default() }).unwrap()
    }

    fn rt(&self, env: &str, short: &str) -> ServiceRuntime {
        self.sup.runtime_of(&service_key(&self.pid, env, short))
    }

    fn logs(&self, env: &str, short: &str) -> Vec<String> {
        // the terminal paints a moment after the status moves (the text of the console is rendered behind the shell's own events)
        std::thread::sleep(Duration::from_millis(350));
        self.sup
            .get_logs(&service_key(&self.pid, env, short), None, 10_000)
            .into_iter()
            .map(|l| l.text)
            .collect()
    }

    async fn wait_status(&self, env: &str, short: &str, want: ServiceStatus, secs: u64) -> ServiceRuntime {
        let key = service_key(&self.pid, env, short);
        let end = Instant::now() + Duration::from_secs(secs);
        loop {
            let r = self.sup.runtime_of(&key);
            if r.status == want {
                return r;
            }
            if Instant::now() > end {
                panic!("timeout waiting for {key} to be {want:?}; now {:?}; logs: {:#?}", r, self.logs(env, short));
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn env(&self, id: &str) -> EnvironmentInfo {
        let view = self.sup.get_environments("t").await.unwrap();
        view.environments
            .into_iter()
            .find(|e| e.id == id)
            .unwrap_or_else(|| panic!("no environment {id}"))
    }

    fn drain_events(&mut self) -> Vec<Event> {
        let mut v = Vec::new();
        while let Ok(e) = self.rx.try_recv() {
            v.push(e);
        }
        v
    }
}

fn pid_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let out = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).contains(&format!("\",\"{pid}\","))
    }
    #[cfg(unix)]
    {
        Command::new("kill").args(["-0", &pid.to_string()]).status().map(|s| s.success()).unwrap_or(false)
    }
}

/// Number of processes whose command line contains `marker`.
fn count_marker(marker: &str) -> usize {
    #[cfg(windows)]
    {
        let script = format!(
            "@(Get-CimInstance Win32_Process | Where-Object {{ $_.Name -eq 'node.exe' -and $_.CommandLine -like '*{marker}*' }}).Count"
        );
        let out = Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &script]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim().parse().unwrap_or(0)
    }
    #[cfg(unix)]
    {
        let out = Command::new("pgrep").args(["-fc", marker]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim().parse().unwrap_or(0)
    }
}

async fn wait_all_dead(pids: &[u32], secs: u64) -> Vec<u32> {
    let end = Instant::now() + Duration::from_secs(secs);
    loop {
        let alive: Vec<u32> = pids.iter().copied().filter(|p| pid_alive(*p)).collect();
        if alive.is_empty() || Instant::now() > end {
            return alive;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn pid_from_logs(logs: &[String], tag: &str) -> u32 {
    logs.iter()
        .find_map(|l| l.strip_prefix(&format!("{tag} ")).and_then(|r| r.trim().parse().ok()))
        .unwrap_or_else(|| panic!("no `{tag}` line in logs: {logs:?}"))
}

/// Listens on `KOVRA_PORT` and prints the variables the tests look at.
const SERVER_JS: &str = r#"
const http = require('http');
const port = +process.env.KOVRA_PORT;
const delay = +(process.env.DELAY_MS || 0);
console.log('starting ' + (process.env.NAME || ''));
console.log('PORT=' + port);
console.log('API=' + (process.env.VITE_API_PROXY_TARGET || ''));
console.log('AUTH=' + (process.env.VITE_AUTH_SERVICE_PROXY_TARGET || ''));
setTimeout(() => {
  http.createServer((q, r) => r.end('ok')).listen(port, '127.0.0.1', () => console.log('listening ' + port));
}, delay);
setInterval(() => {}, 1000);
"#;

const TREE_JS: &str = r#"
const { spawn, exec } = require('child_process');
const http = require('http');
const mark = process.env.MARK;
const g1 = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', mark], { stdio: 'ignore' });
const g2 = exec('node -e "setInterval(()=>{},1000)" ' + mark);
console.log('SELF ' + process.pid);
console.log('GRANDCHILD ' + g1.pid);
console.log('SHELLCHILD ' + g2.pid);
http.createServer((q, r) => r.end('ok')).listen(+process.env.KOVRA_PORT, '127.0.0.1', () => console.log('listening'));
setInterval(() => {}, 1000);
"#;

const CRASH_JS: &str = "console.log('boom'); process.exit(1);";

// ------------------------------------------------------------------------------------------
// a. an environment only contains its own services: no worktree of the backend, no backend in it
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_environment_without_a_backend_worktree_has_no_backend_and_sets_no_link() {
    let fx = Fx::new(None);
    let frontend = fx.make_repo("frontend", &[("x", "feature/682-login")]);
    let backend = fx.make_repo("backend", &[]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    let (fe_port, be_port) = (free_port(), free_port());
    let mut web = def(&server, Some(fe_port));
    web.links = vec![link("VITE_API_PROXY_TARGET", "backend/api")];
    fx.save(vec![fx.repo("frontend", &frontend, vec![("web", web)]), fx.repo("backend", &backend, vec![("api", def(&server, Some(be_port)))])]);

    // the environment: own frontend, no backend at all
    let env = fx.env("682-login").await;
    assert!(env.services.iter().all(|s| s.repo == "frontend"), "{:?}", env.services.iter().map(|s| &s.repo).collect::<Vec<_>>());
    let fe_row = env.services.iter().find(|s| s.repo == "frontend").unwrap();
    let fe_alloc = fe_row.port.unwrap();
    assert_eq!(fe_alloc, fe_port + 10, "default port plus step 10");
    assert!(env.members.iter().find(|m| m.repo == "backend").unwrap().worktree.is_none(), "not in this environment");
    assert_eq!(env.status, EnvStatus::Stopped);

    // starting it does not start the main environment's backend
    assert_eq!(fx.rt(MAIN_ENV, "backend/api").status, ServiceStatus::NotStarted);
    let r = fx.sup.start_env("t", "682-login", false, None).await.unwrap();
    assert!(r.started);
    fx.wait_status("682-login", "frontend/web", ServiceStatus::Running, 30).await;
    assert!(ready::port_open(fe_alloc).await);
    assert!(!ready::port_open(be_port).await, "the main backend was not started");
    assert_eq!(fx.rt(MAIN_ENV, "backend/api").status, ServiceStatus::NotStarted);
    assert_eq!(fx.rt(MAIN_ENV, "frontend/web").status, ServiceStatus::NotStarted);

    // the link is not set: the frontend got no address
    let logs = fx.logs("682-login", "frontend/web");
    assert!(logs.iter().any(|l| l == "API="), "no variable is set when the target is not in the environment: {logs:?}");
    assert!(logs.iter().any(|l| l == &format!("PORT={fe_alloc}")), "{logs:?}");
    let env = fx.env("682-login").await;
    assert_eq!(env.status, EnvStatus::Running);
    let cfg = fx.sup.get_effective_config("t", "682-login").await.unwrap();
    assert_eq!(cfg.len(), 1);
    assert!(cfg[0].env.iter().all(|v| v.name != "VITE_API_PROXY_TARGET"));
    assert_eq!(cfg[0].links[0].state, LinkState::NotInEnv);

    // stopping the environment touches nothing else; restarting reuses the same frontend port ("记住")
    fx.sup.stop_env("t", "682-login").await.unwrap();
    assert_eq!(fx.rt("682-login", "frontend/web").status, ServiceStatus::Stopped);
    fx.sup.start_env("t", "682-login", false, None).await.unwrap();
    fx.wait_status("682-login", "frontend/web", ServiceStatus::Running, 30).await;
    assert_eq!(fx.env("682-login").await.services.iter().find(|s| s.repo == "frontend").unwrap().port, Some(fe_alloc));
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_hint_for_a_link_to_the_main_environment_follows_what_runs_there() {
    let fx = Fx::new(None);
    let frontend = fx.make_repo("frontend", &[("x", "feature/682-login")]);
    let backend = fx.make_repo("backend", &[]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    let (fe_port, be_port) = (free_port(), free_port());
    let mut web = def(&server, Some(fe_port));
    web.links = vec![link("VITE_API_PROXY_TARGET", "backend/api")];
    fx.save(vec![fx.repo("frontend", &frontend, vec![("web", web)]), fx.repo("backend", &backend, vec![("api", def(&server, Some(be_port)))])]);
    // the worktree's own configuration says where the frontend sends its requests
    let wt = fx.env("682-login").await.members.iter().find(|m| m.repo == "frontend").unwrap().worktree.clone().unwrap();
    let write_cfg = |port: u16| std::fs::write(Path::new(&wt).join(".env"), format!("VITE_API_PROXY_TARGET=http://127.0.0.1:{port}
")).unwrap();
    let hint = || async {
        let cfg = fx.sup.get_effective_config("t", "682-login").await.unwrap();
        let l = cfg.into_iter().find(|s| s.repo == "frontend").unwrap().links.remove(0);
        assert_eq!(l.state, LinkState::NotInEnv);
        l.hint
    };

    // cannot be read
    let h = hint().await.unwrap();
    assert_eq!((h.kind, h.warn), (HintKind::Unknown, false));
    assert_eq!(h.message, "按项目配置，Kovra 不设置");

    // points at the main backend's port, which is not running: warning
    write_cfg(be_port);
    let h = hint().await.unwrap();
    assert_eq!((h.kind, h.warn), (HintKind::Stopped, true), "{h:?}");
    assert!(h.message.contains("主目录的 backend 没在运行"), "{}", h.message);

    // running: neutral
    assert!(fx.sup.start_service(&service_key("t", MAIN_ENV, "backend/api")).await.unwrap().started);
    fx.wait_status(MAIN_ENV, "backend/api", ServiceStatus::Running, 30).await;
    let h = hint().await.unwrap();
    assert_eq!((h.kind, h.warn), (HintKind::Running, false), "{h:?}");
    assert_eq!(h.message, format!("请求会发到主目录的 backend（端口 {be_port}，运行中）"));

    // the configuration points at another port than the main backend uses now: warning
    let other = free_port();
    write_cfg(other);
    let h = hint().await.unwrap();
    assert_eq!((h.kind, h.warn), (HintKind::OtherPort, true), "{h:?}");
    assert_eq!(h.message, format!("配置指向端口 {other}，但主目录的 backend 现在在端口 {be_port}"));
    fx.sup.stop_all().await.unwrap();
}

// ------------------------------------------------------------------------------------------
// b. the environment has its own backend as well: the frontend points at it
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forwarding_points_at_the_environments_own_backend() {
    let fx = Fx::new(None);
    let frontend = fx.make_repo("frontend", &[("x", "feature/682-login")]);
    let backend = fx.make_repo("backend", &[("x", "feature/682-login")]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    let (fe_port, be_port) = (free_port(), free_port());
    let mut web = def(&server, Some(fe_port));
    web.links = vec![link("VITE_API_PROXY_TARGET", "backend/api")];
    fx.save(vec![fx.repo("frontend", &frontend, vec![("web", web)]), fx.repo("backend", &backend, vec![("api", def(&server, Some(be_port)))])]);

    let env = fx.env("682-login").await;
    assert_eq!(env.services.len(), 2, "both repositories have their own worktree");
    let be_own = env.services.iter().find(|s| s.repo == "backend").unwrap().port.unwrap();
    assert_eq!(be_own, be_port + 10);

    fx.sup.start_env("t", "682-login", false, None).await.unwrap();
    fx.wait_status("682-login", "frontend/web", ServiceStatus::Running, 30).await;
    fx.wait_status("682-login", "backend/api", ServiceStatus::Running, 30).await;
    let logs = fx.logs("682-login", "frontend/web");
    assert!(logs.iter().any(|l| l == &format!("API=http://127.0.0.1:{be_own}")), "{logs:?}");
    assert!(logs.iter().all(|l| l != &format!("API=http://127.0.0.1:{be_port}")), "must not point at the main backend");
    // the main environment was not touched
    assert_eq!(fx.rt(MAIN_ENV, "backend/api").status, ServiceStatus::NotStarted);
    assert!(!ready::port_open(be_port).await);
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn services_carry_the_category_of_their_launch_preset() {
    let fx = Fx::new(None);
    let frontend = fx.make_repo("frontend", &[("x", "feature/a")]);
    let backend = fx.make_repo("backend", &[("x", "feature/a")]);
    let web = ServiceDef { launcher: Some("vite".into()), port: Some(free_port()), ..Default::default() };
    let api = ServiceDef { launcher: Some("fastapi".into()), port: Some(free_port()), ..Default::default() };
    let tool = ServiceDef { launcher: Some("custom".into()), cmd: "echo hi".into(), ..Default::default() };
    fx.save(vec![fx.repo("frontend", &frontend, vec![("web", web), ("tool", tool)]), fx.repo("backend", &backend, vec![("api", api)])]);
    let env = fx.env("a").await;
    let cat = |repo: &str, service: &str| env.services.iter().find(|s| s.repo == repo && s.service == service).unwrap().category;
    assert_eq!(cat("frontend", "web"), Some(Category::Frontend));
    assert_eq!(cat("backend", "api"), Some(Category::Backend));
    assert_eq!(cat("frontend", "tool"), None, "a hand-written command has no category");
}

// ------------------------------------------------------------------------------------------
// c. fixed-port services: the same port in every environment, one copy runs at a time
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_fixed_port_service_runs_in_one_environment_at_a_time() {
    let fx = Fx::new(None);
    let frontend = fx.make_repo("frontend", &[("x", "feature/a")]);
    let auth = fx.make_repo("auth", &[("x", "feature/a")]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    let (fe_port, auth_port) = (free_port(), free_port());
    let mut web = def(&server, Some(fe_port));
    web.links = vec![link("VITE_AUTH_SERVICE_PROXY_TARGET", "auth/api")];
    // the auth service writes its port into the program: no `PORT`, no `{{port}}`
    let auth_def = fixed(&format!("{server} --note"), auth_port);
    fx.save(vec![fx.repo("frontend", &frontend, vec![("web", web)]), fx.repo("auth", &auth, vec![("api", auth_def)])]);

    let main = fx.env(MAIN_ENV).await;
    let auth_main = main.services.iter().find(|s| s.repo == "auth").unwrap();
    assert_eq!(auth_main.single, Some(SingleReason::PortFixed), "marked 只能运行一份");
    // environment `a` has an auth worktree too: its service has the same port
    let env = fx.env("a").await;
    let auth_a = env.services.iter().find(|s| s.repo == "auth").unwrap();
    assert_eq!((auth_a.single, auth_a.port), (Some(SingleReason::PortFixed), Some(auth_port)));
    // the frontend is movable
    let web_row = env.services.iter().find(|s| s.repo == "frontend").unwrap();
    assert!(web_row.single.is_none());

    // the new-environment form still offers the repository, with the verdict and what it rests on
    let form = fx.sup.new_env_form("t").await.unwrap();
    let a = form.repos.iter().find(|r| r.repo == "auth").unwrap();
    assert!(a.selectable && !a.selected && a.reason.as_deref().unwrap().contains("只能运行一份"));
    assert!(a.reason.as_deref().unwrap().contains(&auth_port.to_string()), "{:?}", a.reason);
    assert!(auth_main.single_basis.as_deref().unwrap().contains(&auth_port.to_string()), "{:?}", auth_main.single_basis);
    assert!(form.repos.iter().find(|r| r.repo == "frontend").unwrap().selectable);
    let id = fx
        .sup
        .create_env("t", "code-only", vec![NewEnvRepo { repo: "auth".into(), base: None, branch: None, dir: None }])
        .await
        .unwrap()
        .id;
    let e = fx.env(&id).await;
    assert_eq!(e.services.iter().map(|s| s.port).collect::<Vec<_>>(), [Some(auth_port)], "it can be run from there");
    assert!(e.members.iter().find(|m| m.repo == "auth").unwrap().worktree.is_some());

    // the main environment runs auth: starting `a` starts the frontend, which uses that one
    let key = |env: &str| service_key("t", env, "auth/api");
    assert!(fx.sup.start_service(&key(MAIN_ENV)).await.unwrap().started);
    fx.wait_status(MAIN_ENV, "auth/api", ServiceStatus::Running, 30).await;
    fx.sup.start_env("t", "a", false, None).await.unwrap();
    fx.wait_status("a", "frontend/web", ServiceStatus::Running, 30).await;
    assert_eq!(fx.rt("a", "auth/api").status, ServiceStatus::NotStarted, "one copy at a time");
    let logs = fx.logs("a", "frontend/web");
    assert!(logs.iter().any(|l| *l == format!("AUTH=http://127.0.0.1:{auth_port}")), "{logs:?}");
    assert_eq!(fx.sup.running_summary().count, 2);
    // changing over: the main one stops, the one of `a` starts, and then the main environment leaves that one alone
    fx.sup.stop_service(&key(MAIN_ENV)).await.unwrap();
    assert!(fx.sup.start_service(&key("a")).await.unwrap().started);
    fx.wait_status("a", "auth/api", ServiceStatus::Running, 30).await;
    assert!(ready::port_open(auth_port).await);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "frontend/web", ServiceStatus::Running, 30).await;
    assert_ne!(fx.rt(MAIN_ENV, "auth/api").status, ServiceStatus::Crashed);
    assert!(!fx.rt(MAIN_ENV, "auth/api").status.is_active());
    assert_eq!(fx.rt("a", "auth/api").status, ServiceStatus::Running);
    fx.sup.stop_all().await.unwrap();
}

// ------------------------------------------------------------------------------------------
// c2. list variables: the backend's `.env` lists its allowed origins (append mode)
// ------------------------------------------------------------------------------------------

/// Prints what it was given for the two variables of the backend `.env`, then listens.
const ORIGINS_JS: &str = r#"
const http = require('http');
const show = (n) => n + '=' + (process.env[n] === undefined ? '<unset>' : process.env[n]);
console.log(show('AUTH_ALLOWED_ORIGINS'));
console.log(show('AUTH_SERVICE_BASE_URL'));
const port = +process.env.KOVRA_PORT;
http.createServer((q, r) => r.end('ok')).listen(port, '127.0.0.1', () => console.log('listening ' + port));
setInterval(() => {}, 1000);
"#;

fn mode_link(env: &str, service: &str, mode: LinkMode) -> Link {
    Link { env: env.into(), service: service.into(), host: None, auto: true, mode: Some(mode) }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_list_variable_gets_the_new_origin_appended_and_unchanged_values_are_not_set() {
    let fx = Fx::new(None);
    let (fe_port, be_port, auth_port) = (free_port(), free_port(), free_port());
    // the backend's `.env` (committed, so every worktree of it has the same file)
    let env_file = format!(
        "AUTH_ALLOWED_ORIGINS=http://127.0.0.1:{fe_port},http://localhost:{fe_port},http://10.10.10.237:{fe_port}\nAUTH_SERVICE_BASE_URL=http://127.0.0.1:{auth_port}\n"
    );
    let backend = fx.make_repo_with("backend", &[(".env", env_file.as_str())], &[("x", "feature/682-login")]);
    let frontend = fx.make_repo("frontend", &[("x", "feature/682-login")]);
    let auth = fx.make_repo("auth", &[]);
    let server = node_script(&fx.root, "origins.js", ORIGINS_JS);
    let mut api = def(&server, Some(be_port));
    api.links = vec![
        mode_link("AUTH_ALLOWED_ORIGINS", "frontend/web", LinkMode::Append),
        mode_link("AUTH_SERVICE_BASE_URL", "auth/api", LinkMode::Replace),
    ];
    fx.save(vec![
        fx.repo("backend", &backend, vec![("api", api)]),
        fx.repo("frontend", &frontend, vec![("web", def(&server, Some(fe_port)))]),
        fx.repo("auth", &auth, vec![("api", fixed(&server, auth_port))]),
    ]);

    // main environment: both values are what the project already says -> nothing is set
    let main_cfg = fx.sup.get_effective_config("t", MAIN_ENV).await.unwrap();
    let be = main_cfg.iter().find(|s| s.repo == "backend").unwrap();
    assert!(be.env.iter().all(|v| v.name != "AUTH_ALLOWED_ORIGINS" && v.name != "AUTH_SERVICE_BASE_URL"), "{:?}", be.env);
    assert_eq!(be.links.len(), 2);
    assert!(be.links.iter().all(|l| l.state == LinkState::Same && l.value.is_none()), "{:?}", be.links);
    assert_eq!(be.links[0].mode, LinkMode::Append);
    assert_eq!(be.links[1].mode, LinkMode::Replace);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "backend/api", ServiceStatus::Running, 30).await;
    let logs = fx.logs(MAIN_ENV, "backend/api");
    assert!(logs.iter().any(|l| l == "AUTH_ALLOWED_ORIGINS=<unset>"), "{logs:?}");
    assert!(logs.iter().any(|l| l == "AUTH_SERVICE_BASE_URL=<unset>"), "{logs:?}");

    // environment 682-login: own frontend (moved to another port) and own backend
    let env = fx.env("682-login").await;
    let fe_new = env.services.iter().find(|s| s.repo == "frontend").unwrap().port.unwrap();
    assert_ne!(fe_new, fe_port);
    assert!(env.services.iter().all(|s| s.repo != "auth"), "auth only exists in the main environment");
    let cfg = fx.sup.get_effective_config("t", "682-login").await.unwrap();
    let be = cfg.iter().find(|s| s.repo == "backend").unwrap();
    let origins = be.env.iter().find(|v| v.name == "AUTH_ALLOWED_ORIGINS").unwrap();
    let expected = format!(
        "http://127.0.0.1:{fe_port},http://localhost:{fe_port},http://10.10.10.237:{fe_port},http://localhost:{fe_new},http://127.0.0.1:{fe_new}"
    );
    assert_eq!((origins.value.as_str(), origins.mode, origins.from.as_deref()), (expected.as_str(), Some(LinkMode::Append), Some("frontend/web")));
    assert!(be.env.iter().all(|v| v.name != "AUTH_SERVICE_BASE_URL"), "replace mode, same value: not set");
    assert_eq!(be.links[0].state, LinkState::Set);
    assert_eq!(be.links[1].state, LinkState::NotInEnv, "auth is not in this environment: nothing is set");
    assert_eq!(be.links[0].project_file.as_deref(), Some(".env"));

    fx.sup.start_env("t", "682-login", false, None).await.unwrap();
    fx.wait_status("682-login", "backend/api", ServiceStatus::Running, 30).await;
    let logs = fx.logs("682-login", "backend/api");
    assert!(logs.iter().any(|l| l == &format!("AUTH_ALLOWED_ORIGINS={expected}")), "{logs:?}");
    assert!(logs.iter().any(|l| l == "AUTH_SERVICE_BASE_URL=<unset>"), "{logs:?}");
    fx.sup.stop_all().await.unwrap();

    // the user's `.env` is untouched
    assert_eq!(std::fs::read_to_string(backend.join(".env")).unwrap(), env_file);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn replace_mode_sets_a_different_address_and_append_without_a_readable_value_sets_nothing() {
    let fx = Fx::new(None);
    let (fe_port, be_port) = (free_port(), free_port());
    // the frontend's own .env points at some other backend port
    let env_file = format!("AUTH_SERVICE_BASE_URL=http://127.0.0.1:{}
", be_port + 5);
    let frontend = fx.make_repo_with("frontend", &[(".env", env_file.as_str())], &[]);
    let backend = fx.make_repo("backend", &[]);
    let server = node_script(&fx.root, "origins.js", ORIGINS_JS);
    let mut web = def(&server, Some(fe_port));
    web.links = vec![
        mode_link("AUTH_SERVICE_BASE_URL", "backend/api", LinkMode::Replace),
        mode_link("NOT_IN_ANY_FILE", "backend/api", LinkMode::Append),
    ];
    fx.save(vec![fx.repo("frontend", &frontend, vec![("web", web)]), fx.repo("backend", &backend, vec![("api", def(&server, Some(be_port)))])]);
    // the main environment leaves the links of a service on its default port alone (the project's own setting stands);
    // a port the user chose is no longer the project's, so the connection follows it
    let chosen = free_port();
    fx.sup.set_service_port("t", MAIN_ENV, "backend/api", Some(chosen as i64)).await.unwrap();
    let cfg = fx.sup.get_effective_config("t", MAIN_ENV).await.unwrap();
    let web = cfg.iter().find(|s| s.repo == "frontend").unwrap();
    // the value differs from the file's: replace sets the address; append has no list to extend
    let v = web.env.iter().find(|v| v.name == "AUTH_SERVICE_BASE_URL").unwrap();
    assert_eq!(v.value, format!("http://127.0.0.1:{chosen}"));
    assert!(web.env.iter().all(|v| v.name != "NOT_IN_ANY_FILE"));
    assert_eq!(web.links[0].state, LinkState::Set);
    assert_eq!(web.links[1].state, LinkState::NoValue);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_busy_port_is_reported_clearly() {
    let fx = Fx::new(None);
    let app = fx.make_repo("app", &[]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    let port = free_port();
    let _held = TcpListener::bind(("127.0.0.1", port)).unwrap();
    fx.save(vec![fx.repo("app", &app, vec![("web", def(&server, Some(port)))])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let r = fx.wait_status(MAIN_ENV, "app/web", ServiceStatus::Crashed, 20).await;
    assert!(r.reason.unwrap().contains("已被占用"));
    assert!(fx.logs(MAIN_ENV, "app/web").iter().any(|l| l.contains(&format!("端口 {port} 已被其它程序占用"))));
}

// ------------------------------------------------------------------------------------------
// d. creating and deleting environments
// ------------------------------------------------------------------------------------------

fn branches(fx: &Fx, repo: &Path) -> Vec<String> {
    fx.git(repo, &["branch", "--format=%(refname:short)"]).lines().map(|l| l.trim().to_string()).collect()
}

fn worktree_count(fx: &Fx, repo: &Path) -> usize {
    fx.git(repo, &["worktree", "list", "--porcelain"]).lines().filter(|l| l.starts_with("worktree ")).count()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn creating_an_environment_makes_worktree_branch_and_copies_local_files() {
    let fx = Fx::new(None);
    let frontend = fx.make_repo("frontend", &[]);
    let backend = fx.make_repo("backend", &[]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    // git-ignored local configuration in the main directories
    std::fs::write(frontend.join(".env.local"), "SECRET=1\n").unwrap();
    std::fs::write(frontend.join(".env.production.local"), "SECRET=2\n").unwrap();
    std::fs::write(frontend.join("notes.txt"), "not ignored, not copied").unwrap();
    std::fs::create_dir_all(frontend.join("node_modules/dep")).unwrap();
    std::fs::write(frontend.join("node_modules/dep/index.js"), "x").unwrap();
    fx.save(vec![
        fx.repo("frontend", &frontend, vec![("web", def(&server, Some(free_port())))]),
        fx.repo("backend", &backend, vec![("api", def(&server, Some(free_port())))]),
    ]);

    let form = fx.sup.new_env_form("t").await.unwrap();
    assert_eq!(form.dir_pattern, "{repo}_{env}");
    assert_eq!(form.branch_pattern, "feature/{env}");
    assert!(form.repos.iter().all(|r| r.selectable && r.base == "main" && r.branches.contains(&"main".to_string())));

    let id = fx
        .sup
        .create_env("t", "682-pay", vec![NewEnvRepo { repo: "frontend".into(), base: None, branch: None, dir: None }])
        .await
        .unwrap()
        .id;
    assert_eq!(id, "682-pay");
    let wt = fx.root.join("repos/frontend_682-pay");
    assert!(wt.join("README.md").is_file(), "worktree created next to the repository");
    assert!(branches(&fx, &frontend).contains(&"feature/682-pay".to_string()));
    assert_eq!(fx.git(&wt, &["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "feature/682-pay");
    assert_eq!(std::fs::read_to_string(wt.join(".env.local")).unwrap(), "SECRET=1\n", "local files are copied");
    assert!(wt.join(".env.production.local").is_file());
    assert!(!wt.join("notes.txt").exists(), "only ignored files that match the patterns");
    assert!(!wt.join("node_modules").exists());
    assert!(!fx.root.join("repos/backend_682-pay").exists(), "unticked repositories get no worktree");
    assert_eq!(worktree_count(&fx, &backend), 1);
    // copying did not make the worktree dirty (copied files are git-ignored)
    assert!(kovra_lib::git::dirty_files(&wt).unwrap().is_empty());

    // the environment is there, with a port of its own, and without the backend
    let env = fx.env("682-pay").await;
    assert_eq!(env.name, "682-pay");
    assert!(env.services.iter().all(|s| s.repo != "backend"), "not in this environment");
    assert!(env.members.iter().find(|m| m.repo == "backend").unwrap().worktree.is_none());
    assert!(env.services.iter().find(|s| s.repo == "frontend").unwrap().port.is_some());
    // choices are remembered
    let form = fx.sup.new_env_form("t").await.unwrap();
    assert_eq!(form.repos.iter().filter(|r| r.selected).map(|r| r.repo.as_str()).collect::<Vec<_>>(), vec!["frontend"]);
    // a name that exists is refused before anything is created
    let err = fx.sup.create_env("t", "682-pay", vec![NewEnvRepo { repo: "frontend".into(), base: None, branch: None, dir: None }]).await.unwrap_err();
    assert!(err.contains("已经有"), "{err}");
    for bad in ["", "a b", "a/b"] {
        assert!(fx.sup.create_env("t", bad, vec![NewEnvRepo { repo: "frontend".into(), base: None, branch: None, dir: None }]).await.is_err());
    }
    assert!(fx.sup.create_env("t", "empty", vec![]).await.is_err());
    assert_eq!(worktree_count(&fx, &frontend), 2);
}

/// The new-environment dialog lets the user rename the branch and the directory of each repository.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_environment_can_use_its_own_branch_and_directory_names() {
    let fx = Fx::new(None);
    let frontend = fx.make_repo("frontend", &[]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    fx.save(vec![fx.repo("frontend", &frontend, vec![("web", def(&server, Some(free_port())))])]);
    let pick = |branch: Option<&str>, dir: Option<&str>| vec![NewEnvRepo { repo: "frontend".into(), base: None, branch: branch.map(Into::into), dir: dir.map(Into::into) }];
    // names that break the rules are refused before anything exists
    for (b, d) in [(Some("bad name"), None), (None, Some("../escape")), (None, Some("C:/abs"))] {
        assert!(fx.sup.create_env("t", "custom", pick(b, d)).await.is_err(), "{b:?} {d:?}");
    }
    assert_eq!(worktree_count(&fx, &frontend), 1);
    fx.sup.create_env("t", "custom", pick(Some("fix/pay-timeout"), Some("pay-fix"))).await.unwrap();
    let wt = fx.root.join("repos/pay-fix");
    assert!(wt.join("README.md").is_file(), "the directory name was used");
    assert_eq!(fx.git(&wt, &["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "fix/pay-timeout");
    assert!(!fx.root.join("repos/frontend_custom").exists());
    // blank fields fall back to the project's rules
    fx.sup.create_env("t", "plain", pick(Some("  "), Some(""))).await.unwrap();
    assert!(fx.root.join("repos/frontend_plain").is_dir());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failure_while_creating_rolls_everything_back() {
    let fx = Fx::new(None);
    let frontend = fx.make_repo("frontend", &[]);
    let backend = fx.make_repo("backend", &[]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    std::fs::write(frontend.join(".env.local"), "X=1\n").unwrap();
    fx.save(vec![
        fx.repo("frontend", &frontend, vec![("web", def(&server, Some(free_port())))]),
        fx.repo("backend", &backend, vec![("api", def(&server, Some(free_port())))]),
    ]);
    // the second repository cannot be created: its base branch does not exist
    let err = fx
        .sup
        .create_env(
            "t",
            "boom",
            vec![
                NewEnvRepo { repo: "frontend".into(), base: None, branch: None, dir: None },
                NewEnvRepo { repo: "backend".into(), base: Some("no-such-branch".into()), branch: None, dir: None },
            ],
        )
        .await
        .unwrap_err();
    assert!(err.contains("backend"), "the reason names the repository: {err}");
    assert!(err.contains("已撤销"), "{err}");
    // nothing is left: no directories, no branches, no worktrees, no record
    assert!(!fx.root.join("repos/frontend_boom").exists());
    assert!(!fx.root.join("repos/backend_boom").exists());
    assert_eq!(branches(&fx, &frontend), vec!["main"]);
    assert_eq!(branches(&fx, &backend), vec!["main"]);
    assert_eq!(worktree_count(&fx, &frontend), 1);
    assert_eq!(worktree_count(&fx, &backend), 1);
    assert!(fx.store.get_project("t").unwrap().envs.is_empty());
    let view = fx.sup.get_environments("t").await.unwrap();
    assert_eq!(view.environments.len(), 1);
    // the same name works afterwards
    fx.sup.create_env("t", "boom", vec![NewEnvRepo { repo: "frontend".into(), base: None, branch: None, dir: None }]).await.unwrap();
    assert!(fx.root.join("repos/frontend_boom").is_dir());

    // a failure after the worktree exists (copying) is rolled back too: the target path is taken by a file
    let r = kovra_lib::wtops::create_worktrees(
        &[kovra_lib::wtops::CreateRequest {
            repo: "frontend".into(),
            repo_path: frontend.to_string_lossy().into_owned(),
            base: "main".into(),
            branch: "feature/direct".into(),
            dir: fx.root.join("repos/frontend_boom"), // exists already
        }],
        &[".env*.local".to_string()],
    );
    assert!(r.is_err());
    assert!(!branches(&fx, &frontend).contains(&"feature/direct".to_string()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn deleting_an_environment_refuses_uncommitted_changes_and_keeps_the_branch() {
    let fx = Fx::new(None);
    let frontend = fx.make_repo("frontend", &[]);
    let backend = fx.make_repo("backend", &[]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    fx.save(vec![
        fx.repo("frontend", &frontend, vec![("web", def(&server, Some(free_port())))]),
        fx.repo("backend", &backend, vec![("api", def(&server, Some(free_port())))]),
    ]);
    fx.sup
        .create_env(
            "t",
            "tmp",
            vec![NewEnvRepo { repo: "frontend".into(), base: None, branch: None, dir: None }, NewEnvRepo { repo: "backend".into(), base: None, branch: None, dir: None }],
        )
        .await
        .unwrap();
    let (fwt, bwt) = (fx.root.join("repos/frontend_tmp"), fx.root.join("repos/backend_tmp"));
    assert!(fwt.is_dir() && bwt.is_dir());

    // services of the environment are running; an uncommitted change in the *second* worktree
    fx.sup.start_env("t", "tmp", false, None).await.unwrap();
    fx.wait_status("tmp", "frontend/web", ServiceStatus::Running, 30).await;
    std::fs::write(bwt.join("work-in-progress.txt"), "unsaved").unwrap();
    let err = fx.sup.delete_env("t", "tmp", true).await.unwrap_err();
    assert!(err.contains("未提交"), "{err}");
    assert!(fwt.is_dir() && bwt.is_dir(), "nothing is deleted when one worktree is dirty");
    assert_eq!(fx.rt("tmp", "frontend/web").status, ServiceStatus::Running, "and nothing is stopped");
    assert!(fx.sup.get_environments("t").await.unwrap().environments.iter().any(|e| e.id == "tmp"));

    // after committing (or removing) the change the deletion goes through
    std::fs::remove_file(bwt.join("work-in-progress.txt")).unwrap();
    fx.sup.delete_env("t", "tmp", true).await.unwrap();
    assert!(!fwt.exists() && !bwt.exists());
    assert_eq!(fx.rt("tmp", "frontend/web"), ServiceRuntime::default(), "nothing is remembered of its services");
    assert!(branches(&fx, &frontend).contains(&"feature/tmp".to_string()), "branches are kept");
    assert!(branches(&fx, &backend).contains(&"feature/tmp".to_string()));
    assert_eq!(worktree_count(&fx, &frontend), 1);
    assert_eq!(fx.sup.get_environments("t").await.unwrap().environments.len(), 1);
    assert!(fx.store.get_project("t").unwrap().envs.is_empty());
    // the main environment cannot be deleted or hidden
    assert!(fx.sup.delete_env("t", MAIN_ENV, true).await.is_err());
    assert!(fx.sup.hide_env("t", MAIN_ENV).await.is_err());
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn hiding_renaming_and_reassigning_are_remembered() {
    let fx = Fx::new(None);
    let frontend = fx.make_repo("frontend", &[("a", "feature/aa"), ("b", "feature/bb")]);
    let backend = fx.make_repo("backend", &[("a", "feature/aa")]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    fx.save(vec![
        fx.repo("frontend", &frontend, vec![("web", def(&server, Some(free_port())))]),
        fx.repo("backend", &backend, vec![("api", def(&server, Some(free_port())))]),
    ]);
    let ids = |v: &kovra_lib::supervisor::EnvironmentsView| v.environments.iter().map(|e| e.id.clone()).collect::<Vec<_>>();
    let view = fx.sup.get_environments("t").await.unwrap();
    assert_eq!(view.environments[0].id, MAIN_ENV, "main first");
    let mut got = ids(&view);
    got.sort();
    assert_eq!(got, vec!["aa", "bb", "main"]);
    assert!(view.environments.iter().find(|e| e.id == "aa").unwrap().members.iter().all(|m| m.worktree.is_some()));

    // manual adjustment: the backend leaves environment aa; bb takes over the backend worktree
    fx.sup.set_member("t", "aa", "backend", None).await.unwrap();
    let aa = fx.env("aa").await;
    assert!(aa.services.iter().all(|s| s.repo != "backend"));
    assert!(aa.members.iter().find(|m| m.repo == "backend").unwrap().worktree.is_none());
    let be_wt = fx.root.join("repos/backend_a").to_string_lossy().into_owned();
    fx.sup.set_member("t", "bb", "backend", Some(be_wt.clone())).await.unwrap();
    let bb = fx.env("bb").await;
    assert!(bb.services.iter().any(|s| s.repo == "backend"));
    assert!(bb.members.iter().find(|m| m.repo == "backend").unwrap().worktree.is_some());
    // a path that is not a worktree of the repository is refused
    assert!(fx.sup.set_member("t", "bb", "backend", Some(fx.root.to_string_lossy().into_owned())).await.is_err());
    // an environment must keep at least one worktree
    assert!(fx.sup.set_member("t", "aa", "frontend", None).await.is_err());
    // it all survives a fresh Supervisor (everything is in the project file)
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let sup2 = Supervisor::new(fx.store.clone(), Arc::new(ChannelSink(tx)), tokio::runtime::Handle::current());
    let v2 = sup2.get_environments("t").await.unwrap();
    assert!(v2.environments.iter().find(|e| e.id == "aa").unwrap().services.iter().all(|s| s.repo != "backend"));
    assert!(v2.environments.iter().find(|e| e.id == "bb").unwrap().services.iter().any(|s| s.repo == "backend"));

    // rename
    fx.sup.rename_env("t", "bb", "支付").await.unwrap();
    assert_eq!(fx.env("bb").await.name, "支付");
    assert!(fx.sup.rename_env("t", "bb", "  ").await.is_err());
    assert!(fx.sup.rename_env("t", MAIN_ENV, "x").await.is_err());

    // hide / show; worktrees stay
    fx.sup.delete_env("t", "aa", false).await.unwrap();
    let view = fx.sup.get_environments("t").await.unwrap();
    assert!(!ids(&view).contains(&"aa".to_string()));
    assert_eq!(view.hidden.len(), 1);
    assert!(fx.root.join("repos/frontend_a").is_dir());
    fx.sup.unhide_env("t", "aa").await.unwrap();
    assert!(ids(&fx.sup.get_environments("t").await.unwrap()).contains(&"aa".to_string()));
}

// ------------------------------------------------------------------------------------------
// discovery: worktrees made outside Kovra appear on the next look
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn worktrees_created_elsewhere_are_discovered_and_ports_stay_put() {
    let fx = Fx::new(None);
    let frontend = fx.make_repo("frontend", &[]);
    let backend = fx.make_repo("backend", &[]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    let fe_port = free_port();
    fx.save(vec![
        fx.repo("frontend", &frontend, vec![("web", def(&server, Some(fe_port)))]),
        fx.repo("backend", &backend, vec![("api", def(&server, Some(free_port())))]),
    ]);
    assert_eq!(fx.sup.get_environments("t").await.unwrap().environments.len(), 1);
    // `git worktree add` in a terminal, any place, any name: grouped by the number in the branch
    let other = fx.root.join("elsewhere/web_682");
    fx.git(&frontend, &["worktree", "add", "-q", "-b", "feature/682-login", &other.to_string_lossy()]);
    let view = fx.sup.get_environments("t").await.unwrap();
    assert_eq!(view.environments.len(), 2);
    let e = &view.environments[1];
    assert_eq!(e.name, "682-login");
    let port = e.services.iter().find(|s| s.repo == "frontend").unwrap().port;
    assert_eq!(port, Some(fe_port + 10));
    assert!(e.services.iter().all(|s| s.repo != "backend"), "no backend worktree: not in the environment");
    // the backend worktree shows up later and joins the same environment (same number)
    fx.git(&backend, &["worktree", "add", "-q", "-b", "fix/682-api", &fx.root.join("elsewhere/api_682").to_string_lossy()]);
    let view = fx.sup.get_environments("t").await.unwrap();
    assert_eq!(view.environments.len(), 2);
    let e = &view.environments[1];
    assert!(e.services.iter().any(|s| s.repo == "backend"));
    assert_eq!(e.services.iter().find(|s| s.repo == "frontend").unwrap().port, port, "remembered");
    // the worktree disappears: so does the environment and its remembered port
    fx.git(&frontend, &["worktree", "remove", "--force", &other.to_string_lossy()]);
    let view = fx.sup.get_environments("t").await.unwrap();
    assert!(view.environments.iter().all(|e| e.services.iter().filter(|s| s.repo == "frontend").all(|s| s.port == Some(fe_port))));
    let project = fx.store.get_project("t").unwrap();
    assert!(project.ports.keys().all(|k| !k.contains("web_682")), "{:?}", project.ports);
}

// ------------------------------------------------------------------------------------------
// preparation before start
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn missing_dependencies_are_installed_before_the_service_starts() {
    let fx = Fx::new(None);
    let app = fx.make_repo("app", &[]);
    // a dependency that npm can install offline
    std::fs::create_dir_all(app.join("localdep")).unwrap();
    std::fs::write(app.join("localdep/package.json"), r#"{"name":"localdep","version":"1.0.0"}"#).unwrap();
    std::fs::write(app.join("package.json"), r#"{"name":"app","version":"1.0.0","dependencies":{"localdep":"file:./localdep"}}"#).unwrap();
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    let port = free_port();
    fx.save(vec![fx.repo("app", &app, vec![("web", def(&server, Some(port)))])]);

    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "app/web", ServiceStatus::Running, 120).await;
    // the install runs in the terminal, in the line that was typed: "install; if it worked, say so and start"
    let installs = |fx: &Fx| fx.logs(MAIN_ENV, "app/web").iter().filter(|l| l.ends_with(kovra_lib::svcrun::installed_mark())).count();
    let first = installs(&fx);
    assert_eq!(first, 1, "{:?}", fx.logs(MAIN_ENV, "app/web"));
    assert!(app.join("node_modules/localdep").exists(), "installed into the worktree");
    fx.sup.stop_all().await.unwrap();

    // second start: nothing is missing any more, the line is just the command
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "app/web", ServiceStatus::Running, 30).await;
    assert_eq!(installs(&fx), first, "no second install: {:?}", fx.logs(MAIN_ENV, "app/web"));
    fx.sup.stop_all().await.unwrap();

    // and the switch turns it off
    std::fs::remove_dir_all(app.join("node_modules")).unwrap();
    fx.store.update_project("t", |p| { p.settings.auto_prepare = false; Ok(()) }).unwrap();
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "app/web", ServiceStatus::Running, 30).await;
    assert!(!app.join("node_modules").exists());
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failing_installation_crashes_the_service_with_the_reason() {
    let fx = Fx::new(None);
    let app = fx.make_repo("app", &[]);
    // not valid JSON: `npm install` fails right away, without touching the network
    std::fs::write(app.join("package.json"), r#"{"name":"app","dependencies": {"#).unwrap();
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    fx.save(vec![fx.repo("app", &app, vec![("web", def(&server, Some(free_port())))])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let r = fx.wait_status(MAIN_ENV, "app/web", ServiceStatus::Crashed, 120).await;
    assert!(r.reason.unwrap().contains("依赖安装失败"));
    let logs = fx.logs(MAIN_ENV, "app/web");
    assert!(logs.iter().any(|l| l.contains("npm") && l.contains("package.json")), "npm's own complaint is in the terminal: {logs:?}");
    assert!(logs.iter().all(|l| !l.starts_with("starting")), "the server was never started: {logs:?}");
}

// ------------------------------------------------------------------------------------------
// running a service: logs, ports, stop
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn service_runs_logs_and_releases_port() {
    let mut fx = Fx::new(None);
    let app = fx.make_repo("app", &[]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    let port = free_port();
    fx.save(vec![fx.repo("app", &app, vec![("web", def(&server, Some(port)))])]);

    let res = fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    assert!(res.started);
    let r = fx.wait_status(MAIN_ENV, "app/web", ServiceStatus::Running, 20).await;
    assert!(r.pid.is_some() && r.started_at_ms.is_some());
    assert!(ready::port_open(port).await, "the main environment uses the default port");

    let logs = fx.logs(MAIN_ENV, "app/web");
    assert!(logs.iter().any(|l| l.contains(&format!("listening {port}"))), "{logs:?}");

    // log file written, events emitted
    let file = fx.sup.log_file_path(&service_key("t", MAIN_ENV, "app/web")).unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(std::fs::read_to_string(&file).unwrap().contains("listening"));
    let events = fx.drain_events();
    assert!(events.iter().any(|e| matches!(e, Event::LogBatch(b) if b.lines.iter().any(|l| l.text.contains("listening")))));
    let statuses: Vec<_> = events
        .iter()
        .filter_map(|e| match e {
            Event::ServiceStatus(s) => Some(s.runtime.status),
            _ => None,
        })
        .collect();
    assert!(statuses.contains(&ServiceStatus::Starting) && statuses.contains(&ServiceStatus::Running));

    let view = fx.sup.get_environments("t").await.unwrap();
    assert_eq!(view.environments[0].status, EnvStatus::Running);
    assert_eq!(fx.sup.running_summary().count, 1);

    fx.sup.stop_env("t", MAIN_ENV).await.unwrap();
    let r = fx.rt(MAIN_ENV, "app/web");
    assert_eq!(r.status, ServiceStatus::Stopped);
    assert!(r.pid.is_none());
    assert!(!ready::port_open(port).await, "port must be released after stop");
    assert_eq!(fx.sup.running_summary().count, 0);

    fx.sup.start_service(&service_key("t", MAIN_ENV, "app/web")).await.unwrap();
    fx.wait_status(MAIN_ENV, "app/web", ServiceStatus::Running, 20).await;
    fx.sup.stop_all().await.unwrap();
    assert!(!ready::port_open(port).await);
}

/// A program that picks its port itself (here: from a variable Kovra does not know about), ignoring the one it is given.
const OWN_PORT_JS: &str = r#"
require('http').createServer((q, r) => r.end('ok')).listen(+process.env.OWN_PORT, '127.0.0.1', () => console.log('listening ' + process.env.OWN_PORT));
setInterval(() => {}, 1000);
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_service_that_listens_on_another_port_than_configured_runs_and_says_where() {
    let fx = Fx::new(None);
    let app = fx.make_repo("app", &[]);
    let server = node_script(&fx.root, "own.js", OWN_PORT_JS);
    let (port, actual) = (free_port(), free_port());
    assert_ne!(port, actual);
    let mut d = fixed(&server, port);
    d.env.insert("OWN_PORT".into(), actual.to_string());
    fx.save(vec![fx.repo("app", &app, vec![("api", d)])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    // it never listens on the configured port; it is running all the same (not "starting" until a timeout, not "crashed")
    let r = fx.wait_status(MAIN_ENV, "app/api", ServiceStatus::Running, 30).await;
    assert_eq!(r.listening_elsewhere, Some(vec![actual]), "{r:?}");
    assert!(!ready::port_open(port).await);
    fx.sup.stop_all().await.unwrap();
}

// ------------------------------------------------------------------------------------------
// e. the whole process tree dies (Job Object on Windows)
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_a_service_kills_the_whole_process_tree() {
    let fx = Fx::new(None);
    let app = fx.make_repo("app", &[]);
    let tree_cmd = node_script(&fx.root, "tree.js", TREE_JS);
    let mark = format!("KOVRAMARK{}", std::process::id());
    let mut d = def(&tree_cmd, Some(free_port()));
    d.env.insert("MARK".into(), mark.clone());
    fx.save(vec![fx.repo("app", &app, vec![("tree", d)])]);

    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let r = fx.wait_status(MAIN_ENV, "app/tree", ServiceStatus::Running, 20).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let logs = fx.logs(MAIN_ENV, "app/tree");
    let me = pid_from_logs(&logs, "SELF");
    let g1 = pid_from_logs(&logs, "GRANDCHILD");
    let g2 = pid_from_logs(&logs, "SHELLCHILD");
    let shell = fx.sup.terminals().info(r.term.as_deref().unwrap()).and_then(|i| i.pid).expect("the shell's pid");
    assert_eq!(r.pid, Some(me), "the pid of a service is its command's process, the first thing that runs below the shell");
    for p in [shell, me, g1, g2] {
        assert!(pid_alive(p), "pid {p} should be alive while running");
    }
    assert!(count_marker(&mark) >= 2, "grandchild node processes should exist");

    // Ctrl+C reaches the console's process group; what ignores it is ended with the tree after the grace period.
    // Either way the shell itself stays, at its prompt.
    fx.sup.stop_service(&service_key("t", MAIN_ENV, "app/tree")).await.unwrap();
    let alive = wait_all_dead(&[me, g1, g2], 10).await;
    assert!(alive.is_empty(), "processes survived stop: {alive:?}");
    assert_eq!(count_marker(&mark), 0, "grandchild node processes must be gone");
    let r = fx.rt(MAIN_ENV, "app/tree");
    assert_eq!(r.status, ServiceStatus::Stopped, "a stop is not a crash");
    assert!(pid_alive(shell), "the shell of the service is still there");
    assert!(r.term.is_some());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn kill_all_now_also_kills_the_tree() {
    let fx = Fx::new(None);
    let app = fx.make_repo("app", &[]);
    let tree_cmd = node_script(&fx.root, "tree.js", TREE_JS);
    let mark = format!("KOVRAKILL{}", std::process::id());
    let mut d = def(&tree_cmd, Some(free_port()));
    d.env.insert("MARK".into(), mark.clone());
    fx.save(vec![fx.repo("app", &app, vec![("tree", d)])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "app/tree", ServiceStatus::Running, 20).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(count_marker(&mark) >= 2);
    let r = fx.rt(MAIN_ENV, "app/tree");
    let shell = fx.sup.terminals().info(r.term.as_deref().unwrap()).and_then(|i| i.pid).unwrap();
    fx.sup.kill_all_now();
    fx.wait_status(MAIN_ENV, "app/tree", ServiceStatus::Stopped, 10).await;
    assert_eq!(count_marker(&mark), 0);
    assert!(wait_all_dead(&[shell], 10).await.is_empty(), "the shell goes too");
}

// (what happens when Kovra itself exits or is killed: `tests/terminals.rs`, `kovra_exit_ends_every_shell_and_what_it_started`)

// ------------------------------------------------------------------------------------------
// "wait for another service", crash propagation
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn services_start_in_parallel_unless_told_to_wait() {
    let mut fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    let mut a = def(&server, Some(free_port()));
    a.env.insert("DELAY_MS".into(), "1500".into());
    a.env.insert("NAME".into(), "A".into());
    let mut b = def(&server, Some(free_port()));
    b.env.insert("NAME".into(), "B".into());
    let mut c = def(&server, Some(free_port()));
    c.wait_for = vec!["svc/a".into()];
    c.env.insert("NAME".into(), "C".into());
    fx.save(vec![fx.repo("svc", &repo, vec![("a", a), ("b", b), ("c", c)])]);

    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    // B does not wait for A: it is up while A still starts
    fx.wait_status(MAIN_ENV, "svc/b", ServiceStatus::Running, 20).await;
    assert_eq!(fx.rt(MAIN_ENV, "svc/a").status, ServiceStatus::Starting, "A is slow");
    // C was told to wait
    let c_now = fx.rt(MAIN_ENV, "svc/c");
    assert_eq!(c_now.status, ServiceStatus::NotStarted, "C must wait for A");
    assert!(c_now.pid.is_none() && c_now.blocked_by.is_none());
    fx.wait_status(MAIN_ENV, "svc/c", ServiceStatus::Running, 20).await;
    assert_eq!(fx.rt(MAIN_ENV, "svc/a").status, ServiceStatus::Running);

    let events = fx.drain_events();
    let pos = |short: &str, st: ServiceStatus| {
        events.iter().position(|e| matches!(e, Event::ServiceStatus(s) if s.key.ends_with(short) && s.runtime.status == st))
    };
    assert!(pos("svc/a", ServiceStatus::Running).unwrap() < pos("svc/c", ServiceStatus::Starting).unwrap());
    assert!(pos("svc/b", ServiceStatus::Starting).unwrap() < pos("svc/a", ServiceStatus::Running).unwrap(), "B started before A was ready");

    // restarting only C keeps A untouched
    let a_pid = fx.rt(MAIN_ENV, "svc/a").pid;
    fx.sup.restart_service(&service_key("t", MAIN_ENV, "svc/c")).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/c", ServiceStatus::Running, 20).await;
    assert_eq!(fx.rt(MAIN_ENV, "svc/a").pid, a_pid);
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn crashed_upstream_blocks_the_services_waiting_for_it() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let crash = node_script(&fx.root, "crash.js", CRASH_JS);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    let a = def(&crash, Some(free_port())); // has a port, never listens: dies in `starting`
    let mut b = def(&server, Some(free_port()));
    b.wait_for = vec!["svc/a".into()];
    let mut c = def(&server, Some(free_port()));
    c.wait_for = vec!["svc/b".into()];
    let free = def(&server, Some(free_port())); // independent service still starts
    fx.save(vec![fx.repo("svc", &repo, vec![("a", a), ("b", b), ("c", c), ("free", free)])]);

    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let ra = fx.wait_status(MAIN_ENV, "svc/a", ServiceStatus::Crashed, 20).await;
    assert_eq!(ra.exit_code, Some(1));
    assert!(ra.reason.as_deref().unwrap_or("").contains("before ready"), "{:?}", ra.reason);
    assert!(fx.logs(MAIN_ENV, "svc/a").iter().any(|l| l == "boom"));

    let end = Instant::now() + Duration::from_secs(10);
    loop {
        let (b, c) = (fx.rt(MAIN_ENV, "svc/b"), fx.rt(MAIN_ENV, "svc/c"));
        if b.blocked_by.is_some() && c.blocked_by.is_some() {
            assert_eq!(b.status, ServiceStatus::NotStarted);
            assert_eq!(b.blocked_by.as_deref(), Some("svc/a"));
            assert_eq!(c.blocked_by.as_deref(), Some("svc/a"), "root cause is propagated");
            break;
        }
        assert!(Instant::now() < end, "downstream never got blocked: {b:?} {c:?}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    fx.wait_status(MAIN_ENV, "svc/free", ServiceStatus::Running, 20).await;
    assert_eq!(fx.env(MAIN_ENV).await.status, EnvStatus::Crashed);
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wait_for_cycles_and_unknown_services_are_rejected() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let mut a = def("node -v", None);
    a.wait_for = vec!["svc/b".into()];
    let mut b = def("node -v", None);
    b.wait_for = vec!["svc/a".into()];
    fx.save(vec![fx.repo("svc", &repo, vec![("a", a), ("b", b)])]);
    let err = fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap_err();
    assert!(err.contains("环"), "{err}");
    let mut c = def("node -v", None);
    c.wait_for = vec!["svc/ghost".into()];
    fx.save(vec![fx.repo("svc", &repo, vec![("c", c)])]);
    let err = fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap_err();
    assert!(err.contains("不存在"), "{err}");
    assert!(fx.sup.start_env("t", "does-not-exist", false, None).await.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_a_waiting_service_cancels_its_start() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    let mut a = def(&server, Some(free_port()));
    a.env.insert("DELAY_MS".into(), "3000".into());
    let mut b = def(&server, Some(free_port()));
    b.wait_for = vec!["svc/a".into()];
    fx.save(vec![fx.repo("svc", &repo, vec![("a", a), ("b", b)])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/a", ServiceStatus::Starting, 10).await;
    fx.sup.stop_env("t", MAIN_ENV).await.unwrap();
    assert_eq!(fx.rt(MAIN_ENV, "svc/a").status, ServiceStatus::Stopped);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let b = fx.rt(MAIN_ENV, "svc/b");
    assert_eq!(b.status, ServiceStatus::NotStarted, "B must never start after the environment was stopped");
    assert!(b.blocked_by.is_none());
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/b", ServiceStatus::Running, 30).await;
    fx.sup.stop_all().await.unwrap();
}

// ------------------------------------------------------------------------------------------
// output decoding, readiness variants, conflicts, errors
// ------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn console_output_in_chinese_and_without_a_final_newline_is_kept() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    // the console is UTF-8 (code page 65001): what a program prints arrives as it is, Chinese included, and the last line
    // of a program that does not end it with a newline is not lost
    let js = r#"
process.stdout.write('before\n');
process.stdout.write('你好 utf8\n');
process.stderr.write('中文 on stderr\n');
process.stdout.write('after');                                               // no trailing newline
"#;
    let cmd = node_script(&fx.root, "gbk.js", js);
    fx.save(vec![fx.repo("svc", &repo, vec![("g", def(&cmd, None))])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let r = fx.wait_status(MAIN_ENV, "svc/g", ServiceStatus::Stopped, 20).await;
    assert_eq!(r.exit_code, Some(0));
    let logs = fx.logs(MAIN_ENV, "svc/g");
    let joined = logs.join("\n");
    for want in ["before", "你好 utf8", "中文 on stderr", "after"] {
        assert!(logs.iter().any(|l| l.contains(want)), "{want} is in the terminal's text: {joined}");
    }
    assert!(!joined.contains('\u{FFFD}'), "nothing was garbled: {joined}");
    assert!(!joined.contains('\r'));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ready_log_marks_running_without_a_port() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let js = "console.log('booting'); setTimeout(() => console.log('\\x1b[32mApp Started in 1s\\x1b[0m'), 800); setInterval(()=>{},1000);";
    let cmd = node_script(&fx.root, "log.js", js);
    let mut d = def(&cmd, None);
    d.ready_log = Some("App Started in".into());
    fx.save(vec![fx.repo("svc", &repo, vec![("l", d)])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/l", ServiceStatus::Starting, 10).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(fx.rt(MAIN_ENV, "svc/l").status, ServiceStatus::Starting);
    fx.wait_status(MAIN_ENV, "svc/l", ServiceStatus::Running, 10).await;
    assert!(fx.logs(MAIN_ENV, "svc/l").iter().any(|l| l.contains("App Started in 1s")), "the text is plain: colours are the terminal's business");
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ready_timeout_crashes_and_kills_the_process() {
    // (6 s: under the load of a full run node can take over 2 s to print its pid)
    let fx = Fx::new(Some(Duration::from_secs(6)));
    let repo = fx.make_repo("svc", &[]);
    let js = "console.log('SELF ' + process.pid); setInterval(()=>{},1000);";
    let cmd = node_script(&fx.root, "never.js", js);
    fx.save(vec![fx.repo("svc", &repo, vec![("n", def(&cmd, Some(free_port())))])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let r = fx.wait_status(MAIN_ENV, "svc/n", ServiceStatus::Crashed, 25).await;
    assert_eq!(r.reason.as_deref(), Some("ready timeout"));
    let me = pid_from_logs(&fx.logs(MAIN_ENV, "svc/n"), "SELF");
    assert!(wait_all_dead(&[me], 10).await.is_empty(), "timed-out process must be terminated");
}

/// Two environments pointed at the same directory by hand: starting the second needs a confirmation.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn directory_conflict_needs_force() {
    let fx = Fx::new(None);
    let frontend = fx.make_repo("frontend", &[("x", "feature/x")]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    fx.save(vec![fx.repo("frontend", &frontend, vec![("web", def(&server, Some(free_port())))])]);
    // environment `x` uses the main directory (a manual choice)
    fx.sup.set_member("t", "x", "frontend", Some(frontend.to_string_lossy().into_owned())).await.unwrap();

    let r = fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    assert!(r.started && r.conflicts.is_empty());
    fx.wait_status(MAIN_ENV, "frontend/web", ServiceStatus::Running, 20).await;

    let r = fx.sup.start_env("t", "x", false, None).await.unwrap();
    assert!(!r.started);
    assert_eq!(r.conflicts.len(), 1, "{:?}", r.conflicts);
    assert_eq!(r.conflicts[0].env, MAIN_ENV);
    assert_eq!(r.conflicts[0].services, vec!["frontend/web".to_string()]);
    assert_eq!(fx.rt("x", "frontend/web").status, ServiceStatus::NotStarted, "nothing started");

    // forced: the same directory means the same default port, so the second one cannot get its port
    let r = fx.sup.start_env("t", "x", true, None).await.unwrap();
    assert!(r.started);
    let crashed = fx.wait_status("x", "frontend/web", ServiceStatus::Crashed, 20).await;
    assert!(crashed.reason.unwrap().contains("已被占用"));
    assert_eq!(fx.rt(MAIN_ENV, "frontend/web").status, ServiceStatus::Running, "the first one is not disturbed");
    fx.sup.stop_all().await.unwrap();
    assert_eq!(fx.sup.running_summary().count, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn missing_cwd_and_bad_command_crash_cleanly() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let mut d = def("node -v", None);
    d.cwd = "no/such/dir".into();
    let bad = def("this-command-does-not-exist-xyz", None);
    fx.save(vec![fx.repo("svc", &repo, vec![("a", d), ("b", bad)])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let a = fx.wait_status(MAIN_ENV, "svc/a", ServiceStatus::Crashed, 10).await;
    assert!(a.reason.unwrap().contains("工作目录"));
    let b = fx.wait_status(MAIN_ENV, "svc/b", ServiceStatus::Crashed, 10).await;
    assert_ne!(b.exit_code, Some(0));
    assert!(!fx.logs(MAIN_ENV, "svc/b").is_empty(), "shell error output is captured");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn broken_repo_path_does_not_break_the_whole_view() {
    let fx = Fx::new(None);
    let ok = fx.make_repo("ok", &[("a", "feat/a")]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    let gone = fx.root.join("repos/vanished");
    fx.save(vec![
        fx.repo("ok", &ok, vec![("web", def(&server, Some(free_port())))]),
        fx.repo("gone", &gone, vec![("api", def(&server, Some(free_port())))]),
    ]);
    let view = fx.sup.get_environments("t").await.unwrap();
    assert_eq!(view.environments.len(), 2);
    for e in &view.environments {
        assert!(e.services.iter().find(|s| s.repo == "ok").unwrap().error.is_none());
    }
    let bad = view.environments[0].services.iter().find(|s| s.repo == "gone").unwrap();
    assert!(bad.error.as_deref().unwrap().contains("目录不存在"), "{:?}", bad.error);
    assert!(view.environments[1].services.iter().all(|s| s.repo != "gone"), "no worktree of it in the environment");
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "ok/web", ServiceStatus::Running, 20).await;
    let r = fx.wait_status(MAIN_ENV, "gone/api", ServiceStatus::Crashed, 10).await;
    assert!(r.reason.unwrap().contains("仓库不可用"));
    fx.sup.stop_all().await.unwrap();
}

/// `git worktree remove` can leave a `node_modules` with symbolic links behind on Windows; the directory must go.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn deleting_an_environment_also_removes_an_installed_node_modules() {
    let fx = Fx::new(None);
    let app = fx.make_repo("app", &[]);
    std::fs::create_dir_all(app.join("localdep")).unwrap();
    std::fs::write(app.join("localdep/package.json"), r#"{"name":"localdep","version":"1.0.0"}"#).unwrap();
    std::fs::write(app.join("package.json"), r#"{"name":"app","version":"1.0.0","dependencies":{"localdep":"file:./localdep"}}"#).unwrap();
    std::fs::write(app.join(".gitignore"), "node_modules
package-lock.json
").unwrap();
    fx.git(&app, &["add", "."]);
    fx.git(&app, &["commit", "-q", "-m", "package"]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    fx.save(vec![fx.repo("app", &app, vec![("web", def(&server, Some(free_port())))])]);
    let id = fx.sup.create_env("t", "linked", vec![NewEnvRepo { repo: "app".into(), base: None, branch: None, dir: None }]).await.unwrap().id;
    // starting the environment installs the dependencies into its worktree (a symlink / junction in node_modules)
    fx.sup.start_env("t", &id, false, None).await.unwrap();
    fx.wait_status(&id, "app/web", ServiceStatus::Running, 120).await;
    let wt = fx.root.join("repos/app_linked");
    assert!(wt.join("node_modules/localdep").exists(), "dependencies installed in the worktree");
    fx.sup.stop_env("t", &id).await.unwrap();
    assert!(kovra_lib::git::dirty_files(&wt).unwrap().is_empty(), "node_modules and the lock file are ignored / not tracked changes");
    fx.sup.delete_env("t", &id, true).await.unwrap();
    assert!(!wt.exists(), "the worktree directory is gone, node_modules included");
    assert_eq!(worktree_count(&fx, &app), 1);
}

// ------------------------------------------------------------------------------------------
// UTF-8 output on pipes, colours, `\r` progress
// ------------------------------------------------------------------------------------------

fn tool_exists(name: &str) -> bool {
    Command::new(name).arg(if name == "java" { "-version" } else { "--version" }).output().map(|o| o.status.success()).unwrap_or(false)
}

fn script_file(root: &Path, name: &str, body: &str) -> String {
    let dir = root.join("scripts");
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join(name);
    std::fs::write(&p, body).unwrap();
    p.display().to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn python_print_and_logging_emit_real_emoji_and_do_not_crash() {
    if !tool_exists("python") {
        eprintln!("skipped: no python on PATH");
        return;
    }
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let py = r#"
import logging, sys
logging.basicConfig(level=logging.INFO, stream=sys.stderr, format="%(levelname)s %(message)s")
print("print ✅ \U0001f680 中文", flush=True)
logging.info("logging ✅ \U0001f680 中文")
print("after print", flush=True)
"#;
    let file = script_file(&fx.root, "svc.py", py);
    fx.save(vec![fx.repo("svc", &repo, vec![("p", def(&format!("python \"{file}\""), None))])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let r = fx.wait_status(MAIN_ENV, "svc/p", ServiceStatus::Stopped, 30).await;
    let logs = fx.logs(MAIN_ENV, "svc/p");
    assert_eq!(r.exit_code, Some(0), "the service must not die of UnicodeEncodeError: {logs:?}");
    // (the text is what the console showed: the painting of a line can share a row with the one before it)
    assert!(logs.iter().any(|l| l.ends_with("print ✅ 🚀 中文")), "print: {logs:?}");
    assert!(logs.iter().any(|l| l == "INFO logging ✅ 🚀 中文"), "logging: {logs:?}");
    assert!(logs.iter().any(|l| l == "after print"), "{logs:?}");
    let all = logs.join("\n");
    assert!(!all.contains("\\u2705") && !all.contains("\\U0001f680") && !all.contains("UnicodeEncodeError"), "{all}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn carriage_return_progress_is_one_line_in_the_log_and_the_file_keeps_the_final_state() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let js = r#"
const w = (s) => process.stdout.write(s);
w('start\n');
let i = 0;
const steps = ['下载 10%\r', '下载 50%\r', '\x1b[2K下载 80%\r', '下载 100%\n'];
const t = setInterval(() => {
  w(steps[i++]);
  if (i === steps.length) { clearInterval(t); w('done\n'); }
}, 250);
"#;
    let cmd = node_script(&fx.root, "progress.js", js);
    fx.save(vec![fx.repo("svc", &repo, vec![("g", def(&cmd, None))])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let r = fx.wait_status(MAIN_ENV, "svc/g", ServiceStatus::Stopped, 20).await;
    assert_eq!(r.exit_code, Some(0));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let texts = fx.logs(MAIN_ENV, "svc/g");
    let at = texts.iter().position(|l| l == "start").expect("start line");
    assert_eq!(&texts[at..at + 3], ["start", "下载 100%", "done"], "one line for the whole progress: {texts:?}");
    // the log file only has the final state
    let file = fx.sup.log_file_path(&service_key("t", MAIN_ENV, "svc/g")).unwrap();
    let on_disk = std::fs::read_to_string(file).unwrap().replace("\r\n", "\n");
    assert!(on_disk.contains("start\n下载 100%\ndone\n"), "{on_disk}");
    assert!(!on_disk.contains("下载 10%") && !on_disk.contains("下载 50%"), "{on_disk}");
}

/// What is typed into the terminal of a service reaches the program that runs in it, and when the program has ended it is the shell that answers.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_is_typed_into_a_service_reaches_the_program_and_afterwards_the_shell() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let js = r#"
const rl = require('readline').createInterface({ input: process.stdin });
console.log('ready for input');
rl.on('line', (l) => { console.log('got: ' + l); if (l === 'quit') process.exit(0); });
"#;
    let cmd = node_script(&fx.root, "stdin.js", js);
    let mut d = def(&cmd, None);
    d.ready_log = Some("ready for input".into());
    fx.save(vec![fx.repo("svc", &repo, vec![("g", d)])]);
    let key = service_key("t", MAIN_ENV, "svc/g");
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/g", ServiceStatus::Running, 20).await;
    let term = fx.rt(MAIN_ENV, "svc/g").term.expect("the service has a terminal");
    fx.sup.terminals().write(&term, "rs\r").unwrap();
    fx.sup.terminals().write(&term, "中文 input\r").unwrap();
    let end = Instant::now() + Duration::from_secs(10);
    while !fx.logs(MAIN_ENV, "svc/g").iter().any(|l| l.contains("got: 中文 input")) && Instant::now() < end {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let logs = fx.logs(MAIN_ENV, "svc/g");
    assert!(logs.iter().any(|l| l == "got: rs") && logs.iter().any(|l| l == "got: 中文 input"), "{logs:?}");
    // the program decides when it ends: the service is stopped (it ended by itself, with 0), and the shell is at its prompt again
    fx.sup.terminals().write(&term, "quit\r").unwrap();
    fx.wait_status(MAIN_ENV, "svc/g", ServiceStatus::Stopped, 20).await;
    fx.sup.terminals().write(&term, "echo shell-answers\r").unwrap();
    let end = Instant::now() + Duration::from_secs(10);
    while fx.logs(MAIN_ENV, "svc/g").iter().filter(|l| l.contains("shell-answers")).count() < 2 && Instant::now() < end {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(fx.logs(MAIN_ENV, "svc/g").iter().any(|l| l == "shell-answers"), "{:?}", fx.logs(MAIN_ENV, "svc/g"));
    assert_eq!(fx.rt(MAIN_ENV, "svc/g").status, ServiceStatus::Stopped, "a command the user ran that is not the service changes nothing");
    let _ = key;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn encoding_and_colour_variables_follow_the_priority_rules() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let js = r#"
for (const n of ['PYTHONUTF8','PYTHONIOENCODING','FORCE_COLOR','CLICOLOR_FORCE','PY_COLORS','UVICORN_USE_COLORS','SPRING_OUTPUT_ANSI_ENABLED','JAVA_TOOL_OPTIONS']) console.log(n + '=' + (process.env[n] ?? '<unset>'));
"#;
    let cmd = node_script(&fx.root, "env.js", js);
    let mut d = def(&cmd, None);
    d.env.insert("FORCE_COLOR".into(), "0".into());
    d.env.insert("JAVA_TOOL_OPTIONS".into(), "-Dmine=1".into());
    fx.save(vec![fx.repo("svc", &repo, vec![("e", d)])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/e", ServiceStatus::Stopped, 20).await;
    let logs = fx.logs(MAIN_ENV, "svc/e");
    let get = |n: &str| logs.iter().find_map(|l| l.strip_prefix(&format!("{n}="))).unwrap_or_else(|| panic!("{n} missing: {logs:?}")).to_string();
    assert_eq!(get("FORCE_COLOR"), "0", "service setting beats the added default");
    // everything else: the system value if there is one, otherwise ours
    for (n, v) in [("PYTHONUTF8", "1"), ("PYTHONIOENCODING", "utf-8"), ("CLICOLOR_FORCE", "1"), ("PY_COLORS", "1"), ("UVICORN_USE_COLORS", "1"), ("SPRING_OUTPUT_ANSI_ENABLED", "ALWAYS")] {
        let want = std::env::var(n).unwrap_or_else(|_| v.to_string());
        assert_eq!(get(n), want, "{n}");
    }
    // the console is UTF-8 itself: the JVM options are the user's own and nothing is appended
    assert_eq!(get("JAVA_TOOL_OPTIONS"), "-Dmine=1");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn java_output_reaches_the_terminal_in_the_code_page_of_the_console() {
    if !tool_exists("java") {
        eprintln!("skipped: no java on PATH");
        return;
    }
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    // unicode escapes: the source launcher reads the file in the platform charset
    let java = r#"
public class Hello {
    public static void main(String[] a) {
        System.out.println("out ✅ 中文");
        System.err.println("err ✅ 中文");
        System.out.println("mine=" + System.getProperty("mine"));
    }
}
"#;
    let file = script_file(&fx.root, "Hello.java", java);
    let mut d = def(&format!("java \"{file}\""), None);
    d.env.insert("JAVA_TOOL_OPTIONS".into(), "-Dmine=yes".into());
    fx.save(vec![fx.repo("svc", &repo, vec![("j", d)])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let r = fx.wait_status(MAIN_ENV, "svc/j", ServiceStatus::Stopped, 60).await;
    let logs = fx.logs(MAIN_ENV, "svc/j");
    assert_eq!(r.exit_code, Some(0), "{logs:?}");
    // a JVM writes in the code page of the console (GBK on Chinese Windows) and the terminal shows what the console shows,
    // exactly as in any terminal: the Chinese text arrives, a character the code page cannot hold (the emoji) is a `?`
    assert!(logs.iter().any(|l| l.starts_with("out ") && l.ends_with(" 中文")), "{logs:?}");
    assert!(logs.iter().any(|l| l.starts_with("err ") && l.ends_with(" 中文")), "{logs:?}");
    assert!(logs.iter().any(|l| l == "mine=yes"), "the user's options are kept: {logs:?}");
    // the JVM tells about JAVA_TOOL_OPTIONS on stderr: that is the user's own variable, and the line stays
    assert!(logs.iter().any(|l| l.starts_with("Picked up JAVA_TOOL_OPTIONS: -Dmine=yes")), "{logs:?}");
}

// ------------------------------------------------------------------------------------------
// local configuration files: `.env` is git-ignored and has to travel
// ------------------------------------------------------------------------------------------

/// A repository like the one that failed: `.gitignore` lists `.env`, `.env.example` is committed.
fn make_env_repo(fx: &Fx, name: &str) -> PathBuf {
    let dir = fx.make_repo_with(name, &[("app.py", "print('hi')")], &[]);
    std::fs::write(dir.join(".gitignore"), ".env\nnode_modules/\n.venv/\nlogs/\n").unwrap();
    std::fs::write(dir.join(".env.example"), "DIFY_API_URL=\nDIFY_API_KEY_TOOLS=\n").unwrap();
    fx.git(&dir, &["add", "."]);
    fx.git(&dir, &["commit", "-q", "-m", "env example"]);
    std::fs::write(dir.join(".env"), "DIFY_API_URL=http://x\nDIFY_API_KEY_TOOLS=k1\nDIFY_API_KEY_PROMPT=k2\n").unwrap();
    // things that must never be copied
    for d in ["node_modules/pkg", ".venv/lib", "logs"] {
        std::fs::create_dir_all(dir.join(d)).unwrap();
        std::fs::write(dir.join(d).join(".env"), "NOT=copied").unwrap();
    }
    dir
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_environment_gets_the_ignored_dot_env_and_the_committed_example_is_left_alone() {
    let fx = Fx::new(None);
    let api = make_env_repo(&fx, "api");
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    fx.save(vec![fx.repo("api", &api, vec![("svc", def(&server, Some(free_port())))])]);
    // an uncommitted edit of the example in the main directory must not leak into the new worktree
    std::fs::write(api.join(".env.example"), "EDITED_IN_MAIN=1\n").unwrap();

    // the preview in the settings lists only what exists in the main directory and is ignored
    let project = fx.store.get_project("t").unwrap();
    assert_eq!(project.settings.copy_files, default_copy_files());
    let preview = kovra_lib::envops::preview_local_files(&project, &project.settings.copy_files).unwrap();
    assert_eq!(preview.len(), 1);
    assert_eq!(preview[0].files, vec![".env".to_string()], "no .env.example (committed), nothing from node_modules/.venv/logs");

    let id = fx.sup.create_env("t", "682-pay", vec![NewEnvRepo { repo: "api".into(), base: None, branch: None, dir: None }]).await.unwrap().id;
    assert_eq!(id, "682-pay");
    let wt = fx.root.join("repos/api_682-pay");
    assert!(std::fs::read_to_string(wt.join(".env")).unwrap().contains("DIFY_API_KEY_PROMPT=k2"), ".env was copied");
    assert_eq!(
        std::fs::read_to_string(wt.join(".env.example")).unwrap().replace("\r\n", "\n"),
        "DIFY_API_URL=\nDIFY_API_KEY_TOOLS=\n",
        "the committed example is the committed one, not copied over"
    );
    assert!(!wt.join("node_modules").exists() && !wt.join(".venv").exists() && !wt.join("logs").exists());
    assert!(kovra_lib::git::dirty_files(&wt).unwrap().is_empty(), "copied files are ignored: the worktree is clean");
    assert!(fx.sup.missing_local_files("t", "682-pay").await.unwrap().is_empty(), "nothing is missing right after creating");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn missing_local_files_are_found_and_filled_without_overwriting_anything() {
    let fx = Fx::new(None);
    let api = make_env_repo(&fx, "api");
    std::fs::write(api.join("application-local.yml"), "a: 1\n").unwrap();
    std::fs::write(api.join(".gitignore"), ".env\nnode_modules/\n.venv/\nlogs/\napplication-local.yml\n").unwrap();
    fx.git(&api, &["add", "."]);
    fx.git(&api, &["commit", "-q", "-m", "ignore"]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    fx.save(vec![fx.repo("api", &api, vec![("svc", def(&server, Some(free_port())))])]);
    // an environment that exists since before (made with git, no copying happened)
    let wt = fx.root.join("repos/api_old");
    fx.git(&api, &["worktree", "add", "-q", "-b", "feature/old", &wt.to_string_lossy()]);
    let view = fx.sup.get_environments("t").await.unwrap();
    let env = view.environments.iter().find(|e| !e.is_main).unwrap().id.clone();

    let missing = fx.sup.missing_local_files("t", &env).await.unwrap();
    assert_eq!(missing.len(), 1);
    assert_eq!(missing[0].repo, "api");
    let mut files = missing[0].files.clone();
    files.sort();
    assert_eq!(files, vec![".env".to_string(), "application-local.yml".to_string()]);

    // the worktree already has its own application-local.yml: it is neither reported nor overwritten
    std::fs::write(wt.join("application-local.yml"), "mine: true\n").unwrap();
    let missing = fx.sup.missing_local_files("t", &env).await.unwrap();
    assert_eq!(missing[0].files, vec![".env".to_string()]);
    let copied = fx.sup.sync_local_files("t", &env, None).await.unwrap();
    assert_eq!(copied[0].files, vec![".env".to_string()]);
    assert!(std::fs::read_to_string(wt.join(".env")).unwrap().contains("DIFY_API_KEY_PROMPT=k2"));
    assert_eq!(std::fs::read_to_string(wt.join("application-local.yml")).unwrap(), "mine: true\n", "never overwritten");
    assert!(fx.sup.missing_local_files("t", &env).await.unwrap().is_empty());
    assert!(fx.sup.sync_local_files("t", &env, None).await.unwrap().is_empty(), "idempotent");

    // a worktree file that differs from the main directory's is the worktree's own business
    std::fs::write(wt.join(".env"), "CHANGED=1\n").unwrap();
    fx.sup.sync_local_files("t", &env, None).await.unwrap();
    assert_eq!(std::fs::read_to_string(wt.join(".env")).unwrap(), "CHANGED=1\n");
    // removed again: found again; a different repository filter finds nothing
    std::fs::remove_file(wt.join(".env")).unwrap();
    assert_eq!(fx.sup.missing_local_files("t", &env).await.unwrap().len(), 1);
    assert!(fx.sup.sync_local_files("t", &env, Some("other".into())).await.unwrap().is_empty());
    assert!(!wt.join(".env").exists());
    assert_eq!(fx.sup.sync_local_files("t", &env, Some("api".into())).await.unwrap().len(), 1);
    // the main environment never has anything to fill
    assert!(fx.sup.missing_local_files("t", MAIN_ENV).await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_fill_dialog_offers_ignored_config_files_and_copies_only_the_ticked_ones() {
    let fx = Fx::new(None);
    let api = make_env_repo(&fx, "api");
    std::fs::write(api.join(".gitignore"), ".env\nnode_modules/\nlogs/\nsecrets/\napp.log\nkeys.pem\n").unwrap();
    fx.git(&api, &["add", "."]);
    fx.git(&api, &["commit", "-q", "-m", "ignore"]);
    std::fs::create_dir_all(api.join("secrets/dev")).unwrap();
    std::fs::write(api.join("secrets/dev/db.json"), "{}").unwrap();
    std::fs::write(api.join("keys.pem"), "PEM").unwrap();
    std::fs::write(api.join("app.log"), "noise").unwrap();
    std::fs::create_dir_all(api.join("node_modules/x")).unwrap();
    std::fs::write(api.join("node_modules/x/config.json"), "{}").unwrap();
    std::fs::create_dir_all(api.join("logs")).unwrap();
    std::fs::write(api.join("logs/settings.json"), "{}").unwrap();
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    fx.save(vec![fx.repo("api", &api, vec![("svc", def(&server, Some(free_port())))])]);
    let wt = fx.root.join("repos/api_fill");
    fx.git(&api, &["worktree", "add", "-q", "-b", "feature/fill", &wt.to_string_lossy()]);
    let view = fx.sup.get_environments("t").await.unwrap();
    let env = view.environments.iter().find(|e| !e.is_main).unwrap().id.clone();

    let scan = fx.sup.scan_local_files("t", &env).await.unwrap();
    assert_eq!(scan.len(), 1);
    let got: Vec<(&str, bool)> = scan[0].files.iter().map(|f| (f.path.as_str(), f.suggested)).collect();
    assert_eq!(got, vec![(".env", true), ("keys.pem", false), ("secrets/dev/db.json", false)], "the copy list first, then what looks like configuration; logs, dependencies and log directories are left out");

    let picks = vec![kovra_lib::envops::RepoPick { repo: "api".into(), files: vec!["secrets/dev/db.json".into()] }];
    let copied = fx.sup.copy_chosen_local_files("t", &env, picks).await.unwrap();
    assert_eq!(copied[0].files, vec!["secrets/dev/db.json".to_string()]);
    assert!(wt.join("secrets/dev/db.json").is_file() && !wt.join(".env").exists() && !wt.join("keys.pem").exists(), "only the ticked file is copied");
    let again = fx.sup.scan_local_files("t", &env).await.unwrap();
    assert!(!again[0].files.iter().any(|f| f.path == "secrets/dev/db.json"), "a copied file is no longer offered");

    let bad = vec![kovra_lib::envops::RepoPick { repo: "api".into(), files: vec!["../outside.txt".into()] }];
    assert!(fx.sup.copy_chosen_local_files("t", &env, bad).await.is_err(), "a path that leaves the repository is refused");
    let other = vec![kovra_lib::envops::RepoPick { repo: "nope".into(), files: vec![".env".into()] }];
    assert!(fx.sup.copy_chosen_local_files("t", &env, other).await.is_err(), "a repository outside the environment is refused");
    assert!(fx.sup.scan_local_files("t", MAIN_ENV).await.unwrap().is_empty(), "the main environment has nothing to fill");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_old_project_file_is_upgraded_to_the_new_default_list_but_an_edited_one_is_not() {
    let fx = Fx::new(None);
    let api = make_env_repo(&fx, "api");
    let mut old = Project { id: "t".into(), name: "T".into(), repos: vec![fx.repo("api", &api, vec![])], ..Default::default() };
    old.settings.copy_files = kovra_lib::model::old_default_copy_files();
    fx.store.save_project(old.clone()).unwrap();
    let p = fx.store.get_project("t").unwrap();
    assert_eq!(p.settings.copy_files, default_copy_files(), "the old default now includes .env");
    // the same through a worktree that is created afterwards: .env is copied
    fx.sup.create_env("t", "up", vec![NewEnvRepo { repo: "api".into(), base: None, branch: None, dir: None }]).await.unwrap();
    assert!(fx.root.join("repos/api_up/.env").is_file());
    old.id = "e".into();
    old.settings.copy_files = vec![".env*.local".into()];
    fx.store.save_project(old).unwrap();
    assert_eq!(fx.store.get_project("e").unwrap().settings.copy_files, vec![".env*.local".to_string()]);
}

// ------------------------------------------------------------------------------------------
// switching branches
// ------------------------------------------------------------------------------------------

/// Prints which `marker.txt` it started with and listens on its port.
const MARKER_JS: &str = r#"
const fs = require('fs'), http = require('http');
const port = +(process.env.KOVRA_PORT || process.env.PORT);
const m = fs.readFileSync('marker.txt', 'utf8').trim();
console.log('marker=' + m + ' pid=' + process.pid);
http.createServer((q, r) => r.end(m)).listen(port, '127.0.0.1', () => console.log('listening ' + port));
setInterval(() => {}, 1000);
"#;

/// Branch `branch` (from main) whose `file` holds `content`; back on main afterwards.
fn commit_branch(fx: &Fx, dir: &Path, branch: &str, file: &str, content: &str) {
    fx.git(dir, &["checkout", "-q", "-b", branch]);
    std::fs::write(dir.join(file), content).unwrap();
    fx.git(dir, &["add", "."]);
    fx.git(dir, &["commit", "-q", "-m", branch]);
    fx.git(dir, &["checkout", "-q", "main"]);
}

fn current_branch(fx: &Fx, dir: &Path) -> String {
    fx.git(dir, &["rev-parse", "--abbrev-ref", "HEAD"]).trim().to_string()
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

impl Fx {
    async fn wait_log(&self, env: &str, short: &str, needle: &str, secs: u64) {
        let end = Instant::now() + Duration::from_secs(secs);
        loop {
            if self.logs(env, short).iter().any(|l| l.contains(needle)) {
                return;
            }
            if Instant::now() > end {
                panic!("no `{needle}` in the logs of {env} {short}: {:#?}", self.logs(env, short));
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

fn plain(branch: &str) -> kovra_lib::branchops::SwitchRequest {
    kovra_lib::branchops::SwitchRequest { branch: branch.into(), ..Default::default() }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn switching_the_main_directory_restarts_the_running_service_on_the_new_branch() {
    let fx = Fx::new(None);
    let app = fx.make_repo_with("app", &[("marker.txt", "main")], &[]);
    commit_branch(&fx, &app, "dev", "marker.txt", "dev");
    let server = node_script(&fx.root, "marker.js", MARKER_JS);
    fx.save(vec![fx.repo("app", &app, vec![("svc", def(&server, Some(free_port())))])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let before = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    fx.wait_log(MAIN_ENV, "app/svc", "marker=main", 5).await;

    let pre = fx.sup.switch_preflight("t", "app", &s(&app)).await.unwrap();
    assert_eq!(pre.running, vec!["app/svc"]);
    assert!(pre.dirty.is_empty());
    let list = fx.sup.list_branches("t", "app", &s(&app)).await.unwrap();
    assert_eq!(list.current.as_deref(), Some("main"));
    assert!(list.branches.iter().any(|b| b.name == "dev" && !b.current && b.used_in.is_none()));

    let res = fx.sup.switch_branch("t", "app", &s(&app), plain("dev")).await.unwrap();
    assert!(res.changed);
    assert_eq!(res.restarted, vec!["app/svc"]);
    let after = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    assert_ne!(before.pid, after.pid, "a new process");
    fx.wait_log(MAIN_ENV, "app/svc", "marker=dev", 5).await;
    // the terminal keeps its history: the earlier run's output is still above the new one
    let logs = fx.logs(MAIN_ENV, "app/svc");
    let (old, new) = (logs.iter().position(|l| l.contains("marker=main")), logs.iter().position(|l| l.contains("marker=dev")));
    assert!(old.is_some() && new.is_some() && old < new, "{logs:?}");
    assert!(wait_all_dead(&[before.pid.unwrap()], 10).await.is_empty(), "the old process is gone");
    assert_eq!(current_branch(&fx, &app), "dev");
    assert_eq!(fx.env(MAIN_ENV).await.members[0].branch.as_deref(), Some("dev"));
    // already there: nothing happens, nothing restarts
    let again = fx.sup.switch_branch("t", "app", &s(&app), plain("dev")).await.unwrap();
    assert!(!again.changed && again.restarted.is_empty());
    assert_eq!(fx.rt(MAIN_ENV, "app/svc").pid, after.pid);
    // a stopped service stays stopped
    fx.sup.stop_env("t", MAIN_ENV).await.unwrap();
    let res = fx.sup.switch_branch("t", "app", &s(&app), plain("main")).await.unwrap();
    assert!(res.changed && res.restarted.is_empty());
    assert_ne!(fx.rt(MAIN_ENV, "app/svc").status, ServiceStatus::Running);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn switching_a_worktree_keeps_the_environment_its_name_port_and_running_services() {
    let fx = Fx::new(None);
    let web = fx.make_repo_with("web", &[("marker.txt", "web-main")], &[("x", "feature/x")]);
    let api = fx.make_repo_with("api", &[("marker.txt", "api-main")], &[("x", "feature/x")]);
    commit_branch(&fx, &web, "dev", "marker.txt", "web-dev");
    let server = node_script(&fx.root, "marker.js", MARKER_JS);
    fx.save(vec![
        fx.repo("web", &web, vec![("svc", def(&server, Some(free_port())))]),
        fx.repo("api", &api, vec![("svc", def(&server, Some(free_port())))]),
    ]);
    let view = fx.sup.get_environments("t").await.unwrap();
    assert_eq!(view.environments.len(), 2);
    let x = fx.env("x").await;
    assert_eq!(x.name, "x");
    let ports: Vec<(String, Option<u16>)> = x.services.iter().map(|s| (s.key.clone(), s.port)).collect();
    fx.sup.start_env("t", "x", false, None).await.unwrap();
    let web_before = fx.wait_status("x", "web/svc", ServiceStatus::Running, 20).await;
    let api_before = fx.wait_status("x", "api/svc", ServiceStatus::Running, 20).await;
    fx.wait_log("x", "web/svc", "marker=web-main", 5).await;

    let web_x = fx.root.join("repos/web_x");
    // poll like the window does while the switch is under way: the environment must not flicker
    let sup = fx.sup.clone();
    let wt = s(&web_x);
    let task = tokio::spawn(async move { sup.switch_branch("t", "web", &wt, plain("dev")).await });
    let mut polls = 0;
    while !task.is_finished() {
        let v = fx.sup.get_environments("t").await.unwrap();
        let ids: Vec<&str> = v.environments.iter().map(|e| e.id.as_str()).collect();
        assert!(ids.contains(&"main") && ids.contains(&"x") && ids.len() == 2, "{ids:?}");
        let e = v.environments.iter().find(|e| e.id == "x").unwrap();
        assert_eq!(e.name, "x");
        assert_ne!(e.services.iter().find(|s| s.repo == "api").unwrap().runtime.status, ServiceStatus::Crashed);
        polls += 1;
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(polls > 0);
    let res = task.await.unwrap().unwrap();
    assert_eq!(res.restarted, vec!["web/svc"], "only the services of that directory restart");
    let web_after = fx.wait_status("x", "web/svc", ServiceStatus::Running, 20).await;
    fx.wait_log("x", "web/svc", "marker=web-dev", 5).await;
    assert_ne!(web_before.pid, web_after.pid);
    assert_eq!(fx.rt("x", "api/svc").pid, api_before.pid, "the other repository's service was not touched");

    assert_eq!(current_branch(&fx, &web_x), "dev");
    let view = fx.sup.get_environments("t").await.unwrap();
    assert_eq!(view.environments.len(), 2, "no new environment appeared");
    let x2 = view.environments.iter().find(|e| e.id == "x").unwrap();
    assert_eq!(x2.name, "x", "the name does not follow the branch");
    assert_eq!(x2.members.iter().find(|m| m.repo == "web").unwrap().branch.as_deref(), Some("dev"));
    assert_eq!(ports, x2.services.iter().map(|s| (s.key.clone(), s.port)).collect::<Vec<_>>(), "keys and ports are the same");
    assert_eq!(x2.status, EnvStatus::Running);
    // it is the directory that is remembered, not the branch
    let project = fx.store.get_project("t").unwrap();
    assert_eq!(project.envs.len(), 1);
    assert!(project.envs[0].auto);
    assert!(project.envs[0].members["web"].as_deref().unwrap().ends_with("web_x"));
    // also for a new Kovra process reading the same file
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let sup2 = Supervisor::new(fx.store.clone(), Arc::new(ChannelSink(tx)), tokio::runtime::Handle::current());
    let v2 = sup2.get_environments("t").await.unwrap();
    assert_eq!(v2.environments.iter().map(|e| e.id.clone()).collect::<Vec<_>>(), vec!["main".to_string(), "x".to_string()]);
    // a switch made in a terminal changes nothing either
    fx.git(&web_x, &["switch", "-q", "-c", "elsewhere"]);
    let v3 = fx.sup.get_environments("t").await.unwrap();
    assert_eq!(v3.environments.len(), 2);
    let x3 = v3.environments.iter().find(|e| e.id == "x").unwrap();
    let web_member = x3.members.iter().find(|m| m.repo == "web").unwrap();
    assert_eq!((x3.name.as_str(), web_member.branch.as_deref()), ("x", Some("elsewhere")));
    assert_eq!(x3.services.iter().find(|s| s.repo == "web").unwrap().port, x2.services.iter().find(|s| s.repo == "web").unwrap().port);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_branch_checked_out_in_another_directory_is_refused_with_the_reason_and_nothing_is_stopped() {
    let fx = Fx::new(None);
    let app = fx.make_repo_with("app", &[("marker.txt", "main")], &[("x", "feature/x")]);
    commit_branch(&fx, &app, "dev", "marker.txt", "dev");
    let server = node_script(&fx.root, "marker.js", MARKER_JS);
    fx.save(vec![fx.repo("app", &app, vec![("svc", def(&server, Some(free_port())))])]);
    let app_x = fx.root.join("repos/app_x");
    fx.sup.start_env("t", "x", false, None).await.unwrap();
    let before = fx.wait_status("x", "app/svc", ServiceStatus::Running, 20).await;

    // the list says so ...
    let list = fx.sup.list_branches("t", "app", &s(&app_x)).await.unwrap();
    let main = list.branches.iter().find(|b| b.name == "main").unwrap();
    let used = main.used_in.as_ref().expect("main is checked out in the main directory");
    assert_eq!((used.label.as_str(), used.is_main_dir), ("主目录", true));
    assert!(list.branches.iter().find(|b| b.name == "feature/x").unwrap().current);
    let from_main = fx.sup.list_branches("t", "app", &s(&app)).await.unwrap();
    let fx_used = from_main.branches.iter().find(|b| b.name == "feature/x").unwrap().used_in.clone().unwrap();
    assert_eq!((fx_used.label.as_str(), fx_used.is_main_dir), ("app_x", false));
    // ... and so does a switch that is tried anyway
    let err = fx.sup.switch_branch("t", "app", &s(&app_x), plain("main")).await.unwrap_err();
    assert!(err.contains("已在 主目录 中使用"), "{err}");
    let err = fx.sup.switch_branch("t", "app", &s(&app), plain("feature/x")).await.unwrap_err();
    assert!(err.contains("已在 app_x 中使用"), "{err}");
    assert_eq!(current_branch(&fx, &app_x), "feature/x");
    assert_eq!(current_branch(&fx, &app), "main");
    let after = fx.rt("x", "app/svc");
    assert_eq!((after.status, after.pid), (ServiceStatus::Running, before.pid), "refused before anything was stopped");
    // other refusals
    assert!(fx.sup.switch_branch("t", "app", &s(&app_x), plain("nope")).await.is_err());
    assert!(fx.sup.switch_branch("t", "app", &s(&app_x), plain("  ")).await.is_err());
    assert!(fx.sup.switch_branch("t", "app", &s(&fx.root), plain("dev")).await.unwrap_err().contains("不是 app 的工作树"));
    assert!(fx.sup.switch_branch("t", "other", &s(&app), plain("dev")).await.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn git_refusing_a_switch_with_conflicting_changes_leaves_everything_as_it_was() {
    let fx = Fx::new(None);
    let app = fx.make_repo_with("app", &[("marker.txt", "main"), ("notes.txt", "n0")], &[]);
    commit_branch(&fx, &app, "dev", "marker.txt", "dev");
    let server = node_script(&fx.root, "marker.js", MARKER_JS);
    fx.save(vec![fx.repo("app", &app, vec![("svc", def(&server, Some(free_port())))])]);
    // an uncommitted edit of the file the other branch changes
    std::fs::write(app.join("marker.txt"), "local-edit").unwrap();
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let before = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    fx.wait_log(MAIN_ENV, "app/svc", "marker=local-edit", 5).await;

    let pre = fx.sup.switch_preflight("t", "app", &s(&app)).await.unwrap();
    assert!(pre.dirty.iter().any(|l| l.contains("marker.txt")), "{:?}", pre.dirty);
    assert_eq!(pre.running, vec!["app/svc"]);

    let err = fx.sup.switch_branch("t", "app", &s(&app), plain("dev")).await.unwrap_err();
    assert!(err.contains("marker.txt"), "git's own message comes back unchanged: {err}");
    assert!(!err.contains("内部错误"), "{err}");
    // the service is back in its original state: running, on the same branch, with the edit
    let after = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    assert_ne!(before.pid, after.pid, "it was stopped and started again");
    fx.wait_log(MAIN_ENV, "app/svc", "marker=local-edit", 5).await;
    assert_eq!(current_branch(&fx, &app), "main");
    assert_eq!(std::fs::read_to_string(app.join("marker.txt")).unwrap(), "local-edit", "nothing discarded");
    assert!(fx.git(&app, &["stash", "list"]).trim().is_empty(), "nothing stashed");

    // changes that do not collide with the target branch travel along (git allows it)
    std::fs::write(app.join("marker.txt"), "main").unwrap();
    std::fs::write(app.join("notes.txt"), "n1-uncommitted").unwrap();
    let res = fx.sup.switch_branch("t", "app", &s(&app), plain("dev")).await.unwrap();
    assert!(res.changed);
    assert_eq!(current_branch(&fx, &app), "dev");
    assert_eq!(std::fs::read_to_string(app.join("notes.txt")).unwrap(), "n1-uncommitted");
    assert!(fx.git(&app, &["stash", "list"]).trim().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_branch_is_created_from_the_chosen_base_and_switched_to() {
    let fx = Fx::new(None);
    let app = fx.make_repo_with("app", &[("marker.txt", "main")], &[]);
    commit_branch(&fx, &app, "dev", "marker.txt", "dev");
    fx.save(vec![fx.repo("app", &app, vec![])]);
    let dev_sha = fx.git(&app, &["rev-parse", "dev"]);
    let req = |b: &str, base: &str| kovra_lib::branchops::SwitchRequest {
        branch: b.into(),
        create: true,
        base: Some(base.into()),
        ..Default::default()
    };
    let res = fx.sup.switch_branch("t", "app", &s(&app), req("feature/new", "dev")).await.unwrap();
    assert_eq!(res.branch, "feature/new");
    assert_eq!(current_branch(&fx, &app), "feature/new");
    assert_eq!(fx.git(&app, &["rev-parse", "feature/new"]), dev_sha, "created at the base");
    assert!(branches(&fx, &app).contains(&"main".to_string()));
    // refused: existing name, invalid name, unknown base, no base
    assert!(fx.sup.switch_branch("t", "app", &s(&app), req("main", "dev")).await.unwrap_err().contains("已经有"));
    assert!(fx.sup.switch_branch("t", "app", &s(&app), req("bad name", "dev")).await.unwrap_err().contains("不是合法"));
    assert!(fx.sup.switch_branch("t", "app", &s(&app), req("ok", "ghost")).await.unwrap_err().contains("不存在"));
    let mut no_base = req("ok2", "dev");
    no_base.base = None;
    assert!(fx.sup.switch_branch("t", "app", &s(&app), no_base).await.is_err());
    assert_eq!(current_branch(&fx, &app), "feature/new");
    assert!(!branches(&fx, &app).iter().any(|b| b == "ok" || b == "ok2" || b == "bad name"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_new_environment_form_offers_remote_branches_as_bases_after_the_local_ones() {
    let fx = Fx::new(None);
    let app = fx.make_repo_with("app", &[("marker.txt", "main")], &[]);
    commit_branch(&fx, &app, "dev", "marker.txt", "remote-content");
    let bare = fx.root.join("remote.git");
    std::fs::create_dir_all(&bare).unwrap();
    fx.git(&bare, &["init", "-q", "--bare"]);
    fx.git(&bare, &["symbolic-ref", "HEAD", "refs/heads/main"]);
    fx.git(&app, &["remote", "add", "origin", &s(&bare)]);
    fx.git(&app, &["push", "-q", "origin", "main"]);
    fx.git(&app, &["push", "-q", "origin", "dev:feature/remote"]);
    fx.git(&app, &["fetch", "-q", "origin"]);
    fx.git(&app, &["remote", "set-head", "origin", "main"]);
    fx.save(vec![fx.repo("app", &app, vec![])]);

    let form = fx.sup.new_env_form("t").await.unwrap();
    let r = &form.repos[0];
    assert_eq!(r.base, "main", "the default base is still a local branch");
    let at = |n: &str| r.branches.iter().position(|b| b == n);
    assert!(at("main").is_some() && at("dev").is_some(), "{:?}", r.branches);
    assert!(at("origin/feature/remote").is_some(), "a remote branch without a local one is offered: {:?}", r.branches);
    assert!(at("origin/feature/remote") > at("dev"), "remote ones come after the local ones");
    assert!(!r.branches.iter().any(|b| b == "origin/HEAD" || b == "origin/main"), "{:?}", r.branches);

    // and such a base really works
    let id = fx.sup.create_env("t", "from-remote", vec![NewEnvRepo { repo: "app".into(), base: Some("origin/feature/remote".into()), branch: None, dir: None }]).await.unwrap().id;
    let wt = fx.root.join("repos/app_from-remote");
    assert_eq!(std::fs::read_to_string(wt.join("marker.txt")).unwrap(), "remote-content", "the worktree starts at the remote branch ({id})");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_remote_branch_becomes_a_local_tracking_branch() {
    let fx = Fx::new(None);
    let app = fx.make_repo_with("app", &[("marker.txt", "main")], &[("w", "wtbranch")]);
    commit_branch(&fx, &app, "dev", "marker.txt", "remote-content");
    // a local bare repository plays the remote
    let bare = fx.root.join("remote.git");
    std::fs::create_dir_all(&bare).unwrap();
    fx.git(&bare, &["init", "-q", "--bare"]);
    fx.git(&bare, &["symbolic-ref", "HEAD", "refs/heads/main"]);
    fx.git(&app, &["remote", "add", "origin", &s(&bare)]);
    fx.git(&app, &["push", "-q", "origin", "main"]);
    fx.git(&app, &["push", "-q", "origin", "dev:feature/remote"]);
    fx.git(&app, &["fetch", "-q", "origin"]);
    fx.git(&app, &["remote", "set-head", "origin", "main"]);
    fx.save(vec![fx.repo("app", &app, vec![])]);

    let list = fx.sup.list_branches("t", "app", &s(&app)).await.unwrap();
    let names: Vec<(&str, bool)> = list.branches.iter().map(|b| (b.name.as_str(), b.remote)).collect();
    assert!(names.contains(&("origin/feature/remote", true)), "{names:?}");
    assert!(!names.iter().any(|(n, _)| *n == "origin/HEAD" || *n == "origin/main" || *n == "origin"), "{names:?}");
    let remote = list.branches.iter().find(|b| b.remote).unwrap();
    assert_eq!(remote.local_name, "feature/remote");
    assert!(list.branches.iter().find(|b| b.name == "wtbranch").unwrap().used_in.as_ref().unwrap().label == "app_w");
    assert!(!branches(&fx, &app).contains(&"feature/remote".to_string()));

    let req = kovra_lib::branchops::SwitchRequest { branch: "origin/feature/remote".into(), remote: true, ..Default::default() };
    let res = fx.sup.switch_branch("t", "app", &s(&app), req.clone()).await.unwrap();
    assert_eq!(res.branch, "feature/remote");
    assert_eq!(current_branch(&fx, &app), "feature/remote");
    assert_eq!(fx.git(&app, &["rev-parse", "--abbrev-ref", "feature/remote@{upstream}"]).trim(), "origin/feature/remote");
    assert_eq!(std::fs::read_to_string(app.join("marker.txt")).unwrap(), "remote-content");
    // now a local branch exists: the remote entry is gone from the list and asking again is refused
    let list = fx.sup.list_branches("t", "app", &s(&app)).await.unwrap();
    assert!(!list.branches.iter().any(|b| b.remote));
    assert!(list.branches.iter().any(|b| b.name == "feature/remote" && b.current));
    assert!(fx.sup.switch_branch("t", "app", &s(&app), req).await.is_err());
    // the same works in a worktree
    fx.git(&app, &["switch", "-q", "main"]);
    fx.git(&app, &["branch", "-q", "-D", "feature/remote"]);
    let wt = fx.root.join("repos/app_w");
    let req = kovra_lib::branchops::SwitchRequest { branch: "origin/feature/remote".into(), remote: true, ..Default::default() };
    fx.sup.switch_branch("t", "app", &s(&wt), req).await.unwrap();
    assert_eq!(current_branch(&fx, &wt), "feature/remote");
}

// ------------------------------------------------------------------------------------------
// a service is a terminal: stop with Ctrl+C, type your own command, restart with it
// ------------------------------------------------------------------------------------------

/// Listens on `KOVRA_PORT` and prints its command-line arguments.
const ARGS_JS: &str = r#"
const http = require('http');
console.log('ARGS=' + process.argv.slice(2).join(' '));
http.createServer((q, r) => r.end('ok')).listen(+process.env.KOVRA_PORT, '127.0.0.1', () => console.log('listening ' + process.env.KOVRA_PORT));
setInterval(() => {}, 1000);
"#;

impl Fx {
    fn term_of(&self, env: &str, short: &str) -> String {
        self.rt(env, short).term.expect("the service has a terminal")
    }

    fn type_into(&self, env: &str, short: &str, text: &str) {
        self.sup.terminals().write(&self.term_of(env, short), text).unwrap();
    }

    async fn wait_count(&self, env: &str, short: &str, needle: &str, n: usize, secs: u64) {
        let end = Instant::now() + Duration::from_secs(secs);
        while self.logs(env, short).iter().filter(|l| l.contains(needle)).count() < n {
            assert!(Instant::now() < end, "fewer than {n} lines with `{needle}`: {:#?}", self.logs(env, short));
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// The first prompt has been drawn (the terminal's own history has it: a prompt has no line break after it, the log has no line yet).
    async fn wait_prompt(&self, env: &str, short: &str, prompt: &str) {
        let term = self.term_of(env, short);
        let end = Instant::now() + Duration::from_secs(20);
        while !self.sup.terminals().snapshot(&term).is_some_and(|(t, _)| t.contains(prompt)) {
            assert!(Instant::now() < end, "no prompt");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ctrl_c_in_the_terminal_stops_the_service_and_a_command_typed_by_hand_becomes_the_current_one() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let cmd = node_script(&fx.root, "args.js", ARGS_JS);
    let port = free_port();
    fx.save(vec![fx.repo("svc", &repo, vec![("web", def(&cmd, Some(port)))])]);
    let key = service_key("t", MAIN_ENV, "svc/web");

    // started by Kovra: the command is typed into the terminal, where it can be seen
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let r = fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Running, 30).await;
    assert_eq!(r.custom_command, None, "Kovra's own command is the default one");
    fx.wait_log(MAIN_ENV, "svc/web", "ARGS=", 10).await;
    assert!(fx.logs(MAIN_ENV, "svc/web").iter().any(|l| l.contains("args.js")), "the command line is in the terminal");
    let term = fx.term_of(MAIN_ENV, "svc/web");
    let old_pid = r.pid.unwrap();

    // Ctrl+C in the terminal, pressed by the user: stopped, not crashed, and the shell is still there
    fx.type_into(MAIN_ENV, "svc/web", "\x03");
    let r = fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Stopped, 20).await;
    assert_eq!((r.exit_code, r.reason.clone()), (None, None), "{r:?}");
    assert!(!ready::port_open(port).await);
    assert!(wait_all_dead(&[old_pid], 10).await.is_empty());
    assert_eq!(r.term.as_deref(), Some(term.as_str()), "same shell");
    assert!(fx.sup.terminals().info(&term).is_some_and(|i| !i.exited));
    tokio::time::sleep(Duration::from_millis(500)).await;

    // the user types their own start command (with an argument): it runs, the port listens, so it is the service now
    let typed = format!("{cmd} --flag one");
    fx.type_into(MAIN_ENV, "svc/web", &format!("{typed}\r"));
    let r = fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Running, 30).await;
    assert_eq!(r.custom_command.as_deref(), Some(typed.as_str()), "{r:?}");
    fx.wait_log(MAIN_ENV, "svc/web", "ARGS=--flag one", 10).await;
    assert!(fx.env(MAIN_ENV).await.services[0].default_command.contains("args.js"));

    // restart: Ctrl+C, then the current command again
    fx.sup.restart_service(&key).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Running, 30).await;
    fx.wait_count(MAIN_ENV, "svc/web", "ARGS=--flag one", 2, 10).await;
    assert_eq!(fx.rt(MAIN_ENV, "svc/web").custom_command.as_deref(), Some(typed.as_str()));
    assert_eq!(fx.term_of(MAIN_ENV, "svc/web"), term, "the same terminal");

    // "设为固定启动命令" writes it into the project file
    fx.sup.pin_command(&key).await.unwrap();
    let def_now = fx.store.get_project("t").unwrap().repos[0].services["web"].clone();
    assert_eq!((def_now.launcher.as_deref(), def_now.cmd.as_str()), (Some("custom"), typed.as_str()));
    assert_eq!(fx.rt(MAIN_ENV, "svc/web").custom_command, None, "it is the default now");
    assert_eq!(fx.env(MAIN_ENV).await.services[0].default_command, typed);

    // "恢复默认命令": after typing something else by hand, back to Kovra's (which is the pinned one now: change it back first)
    let mut back = def_now.clone();
    back.cmd = cmd.clone();
    kovra_lib::envops::save_service(&fx.store, "t", "svc", "web", back).unwrap();
    fx.sup.stop_service(&key).await.unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    fx.type_into(MAIN_ENV, "svc/web", &format!("{cmd} --other\r"));
    fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Running, 30).await;
    assert!(fx.rt(MAIN_ENV, "svc/web").custom_command.unwrap().ends_with("--other"));
    fx.sup.reset_command(&key);
    assert_eq!(fx.rt(MAIN_ENV, "svc/web").custom_command, None);
    fx.sup.restart_service(&key).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Running, 30).await;
    let end = Instant::now() + Duration::from_secs(10);
    while !fx.logs(MAIN_ENV, "svc/web").iter().any(|l| l == "ARGS=") {
        assert!(Instant::now() < end, "the default command ran again, without the flag: {:?}", fx.logs(MAIN_ENV, "svc/web"));
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_the_user_runs_that_is_not_the_service_changes_nothing() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let cmd = node_script(&fx.root, "args.js", ARGS_JS);
    fx.save(vec![fx.repo("svc", &repo, vec![("web", def(&cmd, Some(free_port())))])]);
    fx.sup.ensure_service_terminal(&service_key("t", MAIN_ENV, "svc/web"), 100, 30).await.unwrap();
    assert_eq!(fx.rt(MAIN_ENV, "svc/web").status, ServiceStatus::NotStarted, "a shell is only a prompt");
    fx.wait_prompt(MAIN_ENV, "svc/web", "]633;A").await;
    fx.type_into(MAIN_ENV, "svc/web", "git status\r");
    fx.wait_log(MAIN_ENV, "svc/web", "On branch", 15).await;
    fx.type_into(MAIN_ENV, "svc/web", "node -e \"process.exit(3)\"\r");
    tokio::time::sleep(Duration::from_millis(2000)).await;
    let r = fx.rt(MAIN_ENV, "svc/web");
    assert_eq!((r.status, r.exit_code, r.custom_command.clone()), (ServiceStatus::NotStarted, None, None), "{r:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_that_ignores_ctrl_c_is_ended_with_its_tree_after_five_seconds_and_the_shell_stays() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let js = r#"
process.on('SIGINT', () => console.log('ignoring ctrl+c'));
require('http').createServer((q, r) => r.end('ok')).listen(+process.env.KOVRA_PORT, '127.0.0.1', () => console.log('SELF ' + process.pid));
setInterval(() => {}, 1000);
"#;
    let cmd = node_script(&fx.root, "stubborn.js", js);
    let port = free_port();
    fx.save(vec![fx.repo("svc", &repo, vec![("web", def(&cmd, Some(port)))])]);
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Running, 30).await;
    fx.wait_log(MAIN_ENV, "svc/web", "SELF ", 10).await;
    let me = pid_from_logs(&fx.logs(MAIN_ENV, "svc/web"), "SELF");
    // (with its start time: another program may get the id as soon as it is free)
    let me = kovra_lib::process::procs::Seen { pid: me, started: kovra_lib::process::procs::start_time(me).unwrap() };
    let term = fx.term_of(MAIN_ENV, "svc/web");
    let began = Instant::now();
    fx.sup.stop_service(&service_key("t", MAIN_ENV, "svc/web")).await.unwrap();
    let took = began.elapsed();
    assert!(took >= Duration::from_secs(4) && took < Duration::from_secs(16), "Ctrl+C gets five seconds first: {took:?}");
    assert!(fx.logs(MAIN_ENV, "svc/web").iter().any(|l| l.contains("ignoring ctrl+c")), "the program did get the Ctrl+C");
    for _ in 0..50 {
        if !kovra_lib::process::procs::is_same(&me) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(!kovra_lib::process::procs::is_same(&me), "the tree is ended");
    assert_eq!(fx.rt(MAIN_ENV, "svc/web").status, ServiceStatus::Stopped);
    assert!(fx.sup.terminals().info(&term).is_some_and(|i| !i.exited), "the shell stays");
    assert!(!ready::port_open(port).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_shell_that_was_exited_comes_back_with_the_next_start() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let cmd = node_script(&fx.root, "args.js", ARGS_JS);
    fx.save(vec![fx.repo("svc", &repo, vec![("web", def(&cmd, Some(free_port())))])]);
    let key = service_key("t", MAIN_ENV, "svc/web");
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Running, 30).await;
    let first = fx.term_of(MAIN_ENV, "svc/web");
    fx.sup.terminals().write(&first, "\x03").unwrap();
    fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Stopped, 20).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    fx.type_into(MAIN_ENV, "svc/web", "exit\r");
    let end = Instant::now() + Duration::from_secs(15);
    while fx.rt(MAIN_ENV, "svc/web").term.is_some() && Instant::now() < end {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(fx.rt(MAIN_ENV, "svc/web").term, None, "no shell any more");
    assert_eq!(fx.rt(MAIN_ENV, "svc/web").status, ServiceStatus::Stopped);
    fx.sup.start_service(&key).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Running, 30).await;
    assert_ne!(fx.term_of(MAIN_ENV, "svc/web"), first, "a new shell");
    fx.sup.stop_all().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn changed_variables_are_reported_and_the_next_start_gets_a_new_shell_with_them() {
    let fx = Fx::new(None);
    let repo = fx.make_repo("svc", &[]);
    let js = "console.log('GREETING=' + (process.env.GREETING ?? '<unset>')); require('http').createServer((q,r)=>r.end('ok')).listen(+process.env.KOVRA_PORT,'127.0.0.1'); setInterval(()=>{},1000);";
    let cmd = node_script(&fx.root, "greet.js", js);
    let mut d = def(&cmd, Some(free_port()));
    d.env.insert("GREETING".into(), "hello".into());
    fx.save(vec![fx.repo("svc", &repo, vec![("web", d.clone())])]);
    let key = service_key("t", MAIN_ENV, "svc/web");
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Running, 30).await;
    fx.wait_log(MAIN_ENV, "svc/web", "GREETING=hello", 10).await;
    let first = fx.term_of(MAIN_ENV, "svc/web");
    assert!(!fx.env(MAIN_ENV).await.services[0].env_stale);

    // a variable of the service changes: the shell that runs has the old one
    d.env.insert("GREETING".into(), "bonjour".into());
    kovra_lib::envops::save_service(&fx.store, "t", "svc", "web", d).unwrap();
    assert!(fx.env(MAIN_ENV).await.services[0].env_stale, "the toolbar says the variables changed");
    // the restart builds a new shell first
    fx.sup.restart_service(&key).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Running, 30).await;
    assert_ne!(fx.term_of(MAIN_ENV, "svc/web"), first, "a new shell");
    fx.wait_log(MAIN_ENV, "svc/web", "GREETING=bonjour", 10).await;
    assert!(!fx.env(MAIN_ENV).await.services[0].env_stale);
    fx.sup.stop_all().await.unwrap();
}

// ---- cmd as the default shell: no integration, so the process tree and the port tell ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn with_cmd_as_the_shell_start_stop_restart_and_the_status_work_without_exit_codes() {
    let fx = Fx::new(None);
    fx.store.save_settings(&Settings { default_shell: Some("cmd".into()), ..Default::default() }).unwrap();
    let repo = fx.make_repo("svc", &[]);
    // `serve.cmd` is a batch file (npm is one): Ctrl+C makes cmd ask "Terminate batch job (Y/N)?", which Kovra answers
    let js = node_script(&fx.root, "args.js", ARGS_JS);
    let bat = fx.root.join("scripts").join("serve.cmd");
    std::fs::write(&bat, format!("@echo off\r\n{js}\r\n")).unwrap();
    let port = free_port();
    fx.save(vec![fx.repo("svc", &repo, vec![("web", def(&format!("\"{}\"", bat.display()), Some(port))), ("crash", def("node -e \"process.exit(4)\"", Some(free_port())))])]);
    let key = service_key("t", MAIN_ENV, "svc/web");

    fx.sup.start_service(&key).await.unwrap();
    let r = fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Running, 40).await;
    assert!(ready::port_open(port).await);
    let term = r.term.clone().unwrap();
    assert_eq!(fx.sup.terminals().info(&term).unwrap().shell, "cmd");
    fx.wait_log(MAIN_ENV, "svc/web", "ARGS=", 10).await;
    assert!(fx.logs(MAIN_ENV, "svc/web").iter().any(|l| l.contains("serve.cmd")), "typed into the terminal");

    // stop: Ctrl+C, the batch job question is answered, the shell is at its prompt again
    fx.sup.stop_service(&key).await.unwrap();
    let r = fx.rt(MAIN_ENV, "svc/web");
    assert_eq!((r.status, r.exit_code), (ServiceStatus::Stopped, None));
    assert!(!ready::port_open(port).await);
    assert!(fx.sup.terminals().info(&term).is_some_and(|i| !i.exited));

    // restart works, in the same shell
    fx.sup.restart_service(&key).await.unwrap();
    fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Running, 40).await;
    assert_eq!(fx.term_of(MAIN_ENV, "svc/web"), term);
    fx.wait_count(MAIN_ENV, "svc/web", "ARGS=", 2, 10).await;

    // a command that dies at once: crashed (there is no exit code to show: cmd tells none)
    let crash = service_key("t", MAIN_ENV, "svc/crash");
    fx.sup.start_service(&crash).await.unwrap();
    let r = fx.wait_status(MAIN_ENV, "svc/crash", ServiceStatus::Crashed, 40).await;
    assert!(r.reason.as_deref().unwrap_or("").contains("before ready"), "{r:?}");

    // the user's own command in cmd: the port begins to listen, so it is the service (the text of the line is not known in cmd)
    fx.sup.stop_service(&key).await.unwrap();
    fx.type_into(MAIN_ENV, "svc/web", &format!("{js}\r"));
    fx.wait_status(MAIN_ENV, "svc/web", ServiceStatus::Running, 40).await;
    fx.sup.stop_all().await.unwrap();
    assert_eq!(fx.rt(MAIN_ENV, "svc/web").status, ServiceStatus::Stopped);
}

// ------------------------------------------------------------------------------------------
// ports chosen by the user
// ------------------------------------------------------------------------------------------

fn var(eff: &[kovra_lib::envs::EffectiveService], svc: &str, name: &str) -> Option<String> {
    eff.iter().find(|s| s.service == svc)?.env.iter().find(|v| v.name == name).map(|v| v.value.clone())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chosen_port_is_checked_saved_followed_by_connections_and_restorable() {
    let fx = Fx::new(None);
    let frontend = fx.make_repo("frontend", &[("aa", "feature/aa")]);
    let backend = fx.make_repo("backend", &[("aa", "feature/aa")]);
    let server = node_script(&fx.root, "server.js", SERVER_JS);
    let (fe, be) = (free_port(), free_port());
    let mut web = def(&server, Some(fe));
    web.links = vec![link("API_URL", "backend/api")];
    fx.save(vec![fx.repo("frontend", &frontend, vec![("web", web)]), fx.repo("backend", &backend, vec![("api", def(&server, Some(be))), ("fixed", fixed(&server, free_port()))])]);
    let api = "backend/api";
    let auto = fx.env("aa").await.services.iter().find(|s| s.service == "api").unwrap().port;
    assert_eq!(auto, Some(be + 10));

    // not valid
    for bad in [0, -5, 65536, 700000] {
        let c = fx.sup.check_service_port("t", "aa", api, bad).await.unwrap();
        assert!(c.error.as_deref().is_some_and(|e| e.contains("1–65535")), "{bad}: {c:?}");
        assert!(fx.sup.set_service_port("t", "aa", api, Some(bad)).await.is_err());
    }
    // taken by another service of the project, in the main environment or in another one
    let c = fx.sup.check_service_port("t", "aa", api, fe as i64).await.unwrap();
    assert!(c.error.as_deref().is_some_and(|e| e.contains("已被 主目录 / web 使用")), "{c:?}");
    let e = fx.sup.set_service_port("t", "aa", api, Some(fe as i64 + 10)).await.unwrap_err();
    assert!(e.contains("已被 aa / web 使用"), "{e}");
    // the service's own port is not a conflict; ports below 1024 only warn
    assert!(fx.sup.check_service_port("t", "aa", api, auto.unwrap() as i64).await.unwrap().error.is_none());
    assert!(fx.sup.check_service_port("t", "aa", api, 1000).await.unwrap().warnings.iter().any(|w| w.contains("管理员")));
    // a port something listens on: allowed, with a warning
    let busy = TcpListener::bind("127.0.0.1:0").unwrap();
    let busy_port = busy.local_addr().unwrap().port();
    let c = fx.sup.check_service_port("t", "aa", api, busy_port as i64).await.unwrap();
    assert!(c.error.is_none() && c.warnings.iter().any(|w| w.contains("占用")), "{c:?}");
    drop(busy);
    // a service without a port variable (it only exists in the main environment): said in terms of its settings
    let e = fx.sup.set_service_port("t", MAIN_ENV, "backend/fixed", Some(9999)).await.unwrap_err();
    assert!(e.contains("没有设置端口变量"), "{e}");
    assert!(fx.sup.set_service_port("t", "aa", "nope/x", Some(9999)).await.is_err());

    // save: the connection of the frontend follows, and the port is kept
    let chosen = free_port() as i64;
    let ch = fx.sup.set_service_port("t", "aa", api, Some(chosen)).await.unwrap();
    assert_eq!((ch.port, ch.source), (Some(chosen as u16), PortSource::User));
    assert_eq!(ch.affected.len(), 1);
    assert_eq!((ch.affected[0].service.as_str(), ch.affected[0].env.as_str(), ch.affected[0].running), ("frontend/web", "aa", false));
    let eff = fx.sup.get_effective_config("t", "aa").await.unwrap();
    assert_eq!(var(&eff, "web", "API_URL"), Some(format!("http://127.0.0.1:{chosen}")));
    assert_eq!(var(&eff, "api", "PORT"), Some(chosen.to_string()));
    let p = fx.store.get_project("t").unwrap();
    assert_eq!(p.user_ports.values().next().unwrap()["backend/api"], chosen as u16);
    assert!(p.ports.values().all(|m| !m.contains_key("backend/api")), "{:?}", p.ports);
    let sv = fx.env("aa").await.services.into_iter().find(|s| s.service == "api").unwrap();
    assert_eq!((sv.port, sv.port_source), (Some(chosen as u16), PortSource::User));
    // another environment's allocation steers clear of it
    fx.git(&frontend, &["worktree", "add", "-q", "-b", "feature/bb", &fx.root.join("repos/frontend_bb").to_string_lossy()]);
    assert!(fx.env("bb").await.services.iter().all(|s| s.port != Some(chosen as u16)));
    // bb has no backend: there is nothing to change there
    let e = fx.sup.set_service_port("t", "bb", api, Some(9999)).await.unwrap_err();
    assert!(e.contains("不存在"), "{e}");

    // restore: back to an allocated port, the frontend follows again
    let ch = fx.sup.set_service_port("t", "aa", api, None).await.unwrap();
    assert_eq!(ch.source, PortSource::Auto);
    assert_eq!(ch.affected.len(), 1);
    let eff = fx.sup.get_effective_config("t", "aa").await.unwrap();
    assert_eq!(var(&eff, "web", "API_URL"), Some(format!("http://127.0.0.1:{}", ch.port.unwrap())));
    assert!(fx.store.get_project("t").unwrap().user_ports.is_empty());

    // the main environment can choose one too: its start variable and the connection of the main frontend follow
    let main_port = free_port() as i64;
    let ch = fx.sup.set_service_port("t", MAIN_ENV, api, Some(main_port)).await.unwrap();
    assert_eq!((ch.port, ch.source), (Some(main_port as u16), PortSource::User));
    let eff = fx.sup.get_effective_config("t", MAIN_ENV).await.unwrap();
    assert_eq!(var(&eff, "api", "PORT"), Some(main_port.to_string()));
    assert_eq!(var(&eff, "web", "API_URL"), Some(format!("http://127.0.0.1:{main_port}")));
    let eff_bb = fx.sup.get_effective_config("t", "bb").await.unwrap();
    assert_eq!(var(&eff_bb, "web", "API_URL"), None, "bb has no backend: the link is not set, whatever the main backend's port is");
    let ch = fx.sup.set_service_port("t", MAIN_ENV, api, None).await.unwrap();
    assert_eq!((ch.port, ch.source), (Some(be), PortSource::Default), "back to the project default");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn git_operations_that_change_files_restart_the_running_service_around_them() {
    use kovra_lib::gitops::{begin_op, end_op, ChangeRef};
    let fx = Fx::new(None);
    let app = fx.make_repo_with("app", &[("marker.txt", "main")], &[]);
    let server = node_script(&fx.root, "marker.js", MARKER_JS);
    fx.save(vec![fx.repo("app", &app, vec![("svc", def(&server, Some(free_port())))])]);
    // a local bare repository is the remote
    let bare = fx.root.join("remote.git");
    std::fs::create_dir_all(&bare).unwrap();
    fx.git(&bare, &["init", "-q", "--bare", "-b", "main"]);
    fx.git(&app, &["remote", "add", "origin", &s(&bare)]);
    fx.git(&app, &["push", "-q", "-u", "origin", "main"]);

    // 1. rollback: the service runs on the edited file, rolling back restarts it on HEAD's
    std::fs::write(app.join("marker.txt"), "edited").unwrap();
    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let before = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    fx.wait_log(MAIN_ENV, "app/svc", "marker=edited", 5).await;
    assert_eq!(fx.sup.git_running("t", &s(&app)).await.unwrap(), vec!["app/svc"]);
    let item = |p: &str| ChangeRef { path: p.into(), from: None, kind: "modified".into() };
    // a path outside the worktree is refused before anything is stopped
    assert!(fx.sup.git_discard("t", &s(&app), vec![item("../escape.txt")]).await.is_err());
    assert_eq!(fx.rt(MAIN_ENV, "app/svc").pid, before.pid, "nothing was stopped for a refused operation");
    let r = fx.sup.git_discard("t", &s(&app), vec![item("marker.txt")]).await.unwrap();
    assert_eq!((r.count, r.restarted.clone()), (1, vec!["app/svc".to_string()]));
    let after = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    assert_ne!(before.pid, after.pid, "a new process");
    fx.wait_log(MAIN_ENV, "app/svc", "marker=main", 5).await;
    assert_eq!(std::fs::read_to_string(app.join("marker.txt")).unwrap(), "main");

    // 2. update: somebody else pushed; the fast-forward changes the file under the running service
    let other = fx.root.join("other");
    fx.git(&fx.root, &["clone", "-q", &s(&bare), &s(&other)]);
    std::fs::write(other.join("marker.txt"), "updated").unwrap();
    fx.git(&other, &["commit", "-q", "-am", "update marker"]);
    fx.git(&other, &["push", "-q"]);
    let op = begin_op("it-update");
    let u = fx.sup.git_update("t", &s(&app), op, None).await.unwrap();
    end_op("it-update");
    assert!(u.sync.ok, "{}", u.sync.output);
    assert_eq!(u.restarted, vec!["app/svc"]);
    let third = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    assert_ne!(after.pid, third.pid);
    fx.wait_log(MAIN_ENV, "app/svc", "marker=updated", 5).await;

    // 3. a stopped service stays stopped; git refusing (nothing to fast-forward onto a diverged branch) still restores the state
    fx.sup.stop_env("t", MAIN_ENV).await.unwrap();
    assert!(fx.sup.git_running("t", &s(&app)).await.unwrap().is_empty());
    std::fs::write(app.join("marker.txt"), "local").unwrap();
    fx.git(&app, &["commit", "-q", "-am", "local change"]);
    std::fs::write(other.join("marker.txt"), "elsewhere").unwrap();
    fx.git(&other, &["commit", "-q", "-am", "other change"]);
    fx.git(&other, &["push", "-q"]);
    let op = begin_op("it-update2");
    let u = fx.sup.git_update("t", &s(&app), op, None).await.unwrap();
    end_op("it-update2");
    assert!(!u.sync.ok && u.restarted.is_empty(), "diverged: a fast-forward is refused ({})", u.sync.output);
    assert_ne!(fx.rt(MAIN_ENV, "app/svc").status, ServiceStatus::Running);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn branch_operations_restart_the_service_and_hint_at_changed_dependencies() {
    use kovra_lib::gitbranch::{CheckoutRequest, IntegrateRequest};
    use kovra_lib::gitops::{begin_op, end_op};
    let fx = Fx::new(None);
    let app = fx.make_repo_with("app", &[("marker.txt", "main"), ("package.json", "{\"name\":\"app\"}")], &[]);
    let server = node_script(&fx.root, "marker.js", MARKER_JS);
    fx.save(vec![fx.repo("app", &app, vec![("svc", def(&server, Some(free_port())))])]);
    fx.git(&app, &["switch", "-q", "-c", "feature"]);
    std::fs::write(app.join("marker.txt"), "feature").unwrap();
    std::fs::write(app.join("package.json"), "{\"name\":\"app\",\"version\":\"2.0.0\"}").unwrap();
    fx.git(&app, &["commit", "-q", "-am", "feature changes the manifest"]);
    fx.git(&app, &["switch", "-q", "main"]);
    let req = |kind: &str, target: &str, strategy: &str| CheckoutRequest { target: target.into(), kind: kind.into(), base: None, overwrite: false, checkout: true, strategy: strategy.into() };

    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let before = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    fx.wait_log(MAIN_ENV, "app/svc", "marker=main", 5).await;
    // a refused request (no such branch) stops nothing
    assert!(fx.sup.git_checkout("t", &s(&app), req("local", "ghost", "normal")).await.is_err());
    assert_eq!(fx.rt(MAIN_ENV, "app/svc").pid, before.pid);

    // 1. a local change in the way: git refuses, the service is back as it was, the answer names the file
    std::fs::write(app.join("marker.txt"), "dirty").unwrap();
    let f = fx.sup.git_checkout("t", &s(&app), req("local", "feature", "normal")).await.unwrap();
    assert_eq!(f.outcome.status, "would_overwrite");
    assert_eq!(f.outcome.files, vec!["marker.txt"]);
    assert_eq!(f.restarted, vec!["app/svc"], "stopped and started again around the refused attempt");
    let again = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    assert_ne!(again.pid, before.pid);

    // 2. smart checkout: the branch changed, the service runs on its files, the manifest change is reported
    let f = fx.sup.git_checkout("t", &s(&app), req("local", "feature", "smart")).await.unwrap();
    assert!(f.outcome.stashed && f.outcome.stash_conflict, "marker.txt was changed on both sides: {:?}", f.outcome);
    assert_eq!(f.restarted, vec!["app/svc"]);
    assert_eq!(f.deps.len(), 1);
    assert_eq!(f.deps[0].service, "app/svc");
    assert_eq!(f.deps[0].files, vec!["package.json"]);
    assert_eq!(f.deps[0].install.as_deref(), Some("npm install"));
    fx.git(&app, &["reset", "-q", "--hard"]);
    fx.git(&app, &["stash", "drop", "-q"]);

    // 3. back to main by force; merging feature changes the files under the service again
    let f = fx.sup.git_checkout("t", &s(&app), req("local", "main", "force")).await.unwrap();
    assert_eq!(f.outcome.branch.as_deref(), Some("main"));
    assert_eq!(f.deps.len(), 1, "going back changes the manifest as well");
    let m = fx.sup.git_integrate("t", &s(&app), IntegrateRequest::simple("merge", "feature")).await.unwrap();
    assert_eq!(m.outcome.status, "ok", "{}", m.outcome.output);
    assert_eq!(m.restarted, vec!["app/svc"]);
    assert_eq!(m.deps.len(), 1);
    let last = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    assert_ne!(last.pid, again.pid);
    fx.wait_log(MAIN_ENV, "app/svc", "marker=feature", 5).await;

    // 4. a service that is stopped stays stopped; update has nothing to do without an upstream
    fx.sup.stop_env("t", MAIN_ENV).await.unwrap();
    let op = begin_op("it-upd-branch");
    let e = fx.sup.git_update_project("t", &s(&app), "merge".into(), op, None).await.unwrap_err();
    end_op("it-upd-branch");
    assert!(e.contains("没有上游"), "{e}");
    let f = fx.sup.git_checkout("t", &s(&app), req("local", "feature", "normal")).await.unwrap();
    assert!(f.restarted.is_empty());
    assert_ne!(fx.rt(MAIN_ENV, "app/svc").status, ServiceStatus::Running);
    // a refused abort
    assert!(fx.sup.git_abort("t", &s(&app)).await.unwrap_err().contains("没有正在进行"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn log_operations_restart_the_service_and_refusals_leave_it_alone() {
    use kovra_lib::gitlogops::{PickRequest, ResetRequest};
    let fx = Fx::new(None);
    let app = fx.make_repo_with("app", &[("marker.txt", "main")], &[]);
    let server = node_script(&fx.root, "marker.js", MARKER_JS);
    fx.save(vec![fx.repo("app", &app, vec![("svc", def(&server, Some(free_port())))])]);
    fx.git(&app, &["config", "user.name", "Tester"]);
    fx.git(&app, &["config", "user.email", "t@example.com"]);
    fx.git(&app, &["switch", "-q", "-c", "feature"]);
    std::fs::write(app.join("marker.txt"), "feature").unwrap();
    fx.git(&app, &["commit", "-q", "-am", "feature changes the marker"]);
    let feature = fx.git(&app, &["rev-parse", "HEAD"]).trim().to_string();
    fx.git(&app, &["switch", "-q", "main"]);
    let base = fx.git(&app, &["rev-parse", "HEAD"]).trim().to_string();
    let pick = |kind: &str, hashes: &[&str]| PickRequest { kind: kind.into(), hashes: hashes.iter().map(|h| h.to_string()).collect(), mainline: None, smart: false };
    let reset = |target: &str, mode: &str| ResetRequest { target: target.into(), mode: mode.into(), expect_head: None };

    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let before = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    fx.wait_log(MAIN_ENV, "app/svc", "marker=main", 5).await;

    // refused requests stop nothing: a hash that is not there, a commit that is on the branch already
    assert!(fx.sup.git_pick("t", &s(&app), pick("cherry-pick", &["ffffffffff"])).await.is_err());
    assert!(fx.sup.git_pick("t", &s(&app), pick("cherry-pick", &[&base])).await.is_err());
    assert!(fx.sup.git_reset("t", &s(&app), reset("ffffffffff", "hard")).await.is_err());
    assert!(fx.sup.git_reset("t", &s(&app), reset(&base, "banana")).await.is_err());
    assert_eq!(fx.rt(MAIN_ENV, "app/svc").pid, before.pid, "nothing was stopped by a refusal");

    // cherry-pick changes the files under the service: it restarts and reads the new file
    let p = fx.sup.git_pick("t", &s(&app), pick("cherry-pick", &[&feature])).await.unwrap();
    assert_eq!(p.outcome.status, "ok", "{}", p.outcome.output);
    assert_eq!(p.restarted, vec!["app/svc"]);
    let after = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    assert_ne!(after.pid, before.pid);
    fx.wait_log(MAIN_ENV, "app/svc", "marker=feature", 5).await;

    // a soft reset does not touch the files: the service keeps running
    let r = fx.sup.git_reset("t", &s(&app), reset(&base, "soft")).await.unwrap();
    assert!(r.restarted.is_empty());
    assert_eq!(fx.rt(MAIN_ENV, "app/svc").pid, after.pid);
    // a hard reset does: the service restarts on HEAD's file
    let r = fx.sup.git_reset("t", &s(&app), reset(&base, "hard")).await.unwrap();
    assert_eq!(r.restarted, vec!["app/svc"]);
    assert_eq!(fx.git(&app, &["rev-parse", "HEAD"]).trim(), base);
    let last = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    assert_ne!(last.pid, after.pid);
    // revert with the service stopped: it stays stopped
    fx.sup.stop_env("t", MAIN_ENV).await.unwrap();
    let r = fx.sup.git_pick("t", &s(&app), pick("cherry-pick", &[&feature])).await.unwrap();
    assert!(r.restarted.is_empty());
    let v = fx.sup.git_pick("t", &s(&app), pick("revert", &[fx.git(&app, &["rev-parse", "HEAD"]).trim()])).await.unwrap();
    assert_eq!(v.outcome.status, "ok", "{}", v.outcome.output);
    assert_ne!(fx.rt(MAIN_ENV, "app/svc").status, ServiceStatus::Running);
    // a refused skip
    assert!(fx.sup.git_skip("t", &s(&app)).await.unwrap_err().contains("没有正在进行"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rebase_restarts_the_service_and_a_refused_request_leaves_it_alone() {
    use kovra_lib::gitrebase::{RebaseItem, RebaseRequest};
    let fx = Fx::new(None);
    let app = fx.make_repo_with("app", &[("marker.txt", "main")], &[]);
    let server = node_script(&fx.root, "marker.js", MARKER_JS);
    fx.save(vec![fx.repo("app", &app, vec![("svc", def(&server, Some(free_port())))])]);
    fx.git(&app, &["config", "user.name", "Tester"]);
    fx.git(&app, &["config", "user.email", "t@example.com"]);
    std::fs::write(app.join("marker.txt"), "changed").unwrap();
    fx.git(&app, &["commit", "-q", "-am", "change the marker"]);
    let c1 = fx.git(&app, &["rev-parse", "HEAD"]).trim().to_string();
    std::fs::write(app.join("other.txt"), "x").unwrap();
    fx.git(&app, &["add", "-A"]);
    fx.git(&app, &["commit", "-q", "-m", "add other"]);
    let c2 = fx.git(&app, &["rev-parse", "HEAD"]).trim().to_string();
    let req = |items: Vec<(&str, &str)>| RebaseRequest { hash: c1.clone(), expect_head: c2.clone(), items: items.into_iter().map(|(h, a)| RebaseItem { hash: h.to_string(), action: a.to_string(), message: None }).collect(), onto: None };

    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let before = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    fx.wait_log(MAIN_ENV, "app/svc", "marker=changed", 5).await;

    // refused requests stop nothing: nothing changes, the first row cannot be squashed, a hash that is not on the branch
    let op = || kovra_lib::gitops::begin_op("rebase-test");
    assert!(fx.sup.git_rebase("t", &s(&app), req(vec![(&c1, "pick"), (&c2, "pick")]), op()).await.unwrap_err().contains("没有任何更改"));
    assert!(fx.sup.git_rebase("t", &s(&app), req(vec![(&c1, "squash"), (&c2, "pick")]), op()).await.is_err());
    assert!(fx.sup.git_rebase("t", &s(&app), req(vec![(&c1, "pick"), ("ffffffffffffffffffffffffffffffffffffffff", "pick")]), op()).await.is_err());
    assert_eq!(fx.rt(MAIN_ENV, "app/svc").pid, before.pid, "nothing was stopped by a refusal");

    // dropping the commit that changed the marker changes the files under the service: it restarts and reads the old one
    let r = fx.sup.git_rebase("t", &s(&app), req(vec![(&c1, "drop"), (&c2, "pick")]), op()).await.unwrap();
    assert_eq!(r.outcome.status, "ok", "{}", r.outcome.output);
    assert_eq!(r.restarted, vec!["app/svc"]);
    assert_eq!((r.outcome.before, r.outcome.after, r.outcome.orig.as_str()), (2, 1, c2.as_str()));
    let after = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    assert_ne!(after.pid, before.pid);
    fx.wait_log(MAIN_ENV, "app/svc", "marker=main", 5).await;
    assert_eq!(fx.git(&app, &["log", "--format=%s", "-2"]).lines().collect::<Vec<_>>(), vec!["add other", "init"]);
    // the stopped service stays stopped by a rebase
    fx.sup.stop_env("t", MAIN_ENV).await.unwrap();
    let head = fx.git(&app, &["rev-parse", "HEAD"]).trim().to_string();
    let base = fx.git(&app, &["rev-parse", "HEAD~1"]).trim().to_string();
    let reword = RebaseRequest { hash: head.clone(), expect_head: head.clone(), items: vec![RebaseItem { hash: head.clone(), action: "reword".into(), message: Some("renamed commit".into()) }], onto: None };
    let r = fx.sup.git_rebase("t", &s(&app), reword, op()).await.unwrap();
    assert!(r.restarted.is_empty());
    assert_eq!(fx.git(&app, &["log", "-1", "--format=%s"]).trim(), "renamed commit");
    assert_eq!(fx.git(&app, &["rev-parse", "HEAD~1"]).trim(), base);
    assert_ne!(fx.rt(MAIN_ENV, "app/svc").status, ServiceStatus::Running);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stash_branch_restarts_the_service_and_other_stash_commands_leave_it_alone() {
    use kovra_lib::gitstash::{ApplyRequest, StashBranchRequest, StashRequest};
    let fx = Fx::new(None);
    let app = fx.make_repo_with("app", &[("marker.txt", "main")], &[]);
    let server = node_script(&fx.root, "marker.js", MARKER_JS);
    fx.save(vec![fx.repo("app", &app, vec![("svc", def(&server, Some(free_port())))])]);
    fx.git(&app, &["config", "user.name", "Tester"]);
    fx.git(&app, &["config", "user.email", "t@example.com"]);
    let push = |msg: &str| StashRequest { message: Some(msg.into()), include_untracked: false, keep_index: false, paths: None };

    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let before = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    fx.wait_log(MAIN_ENV, "app/svc", "marker=main", 5).await;

    // stashing and applying change files like an edit by hand: nothing stops, nothing restarts
    std::fs::write(app.join("marker.txt"), "stashed").unwrap();
    let o = kovra_lib::gitstash::push(&s(&app), &push("work")).unwrap();
    assert!(o.created);
    assert_eq!(fx.rt(MAIN_ENV, "app/svc").pid, before.pid);
    let sha = kovra_lib::gitstash::list(&s(&app)).unwrap()[0].sha.clone();
    let a = kovra_lib::gitstash::apply(&s(&app), &ApplyRequest { sha: sha.clone(), index: false, pop: false }).unwrap();
    assert_eq!(a.status, "ok");
    assert_eq!(fx.rt(MAIN_ENV, "app/svc").pid, before.pid);
    fx.git(&app, &["checkout", "--", "."]);

    // refused requests stop nothing: a stash that is gone, a branch that exists, a bad name
    let bad = |name: &str, sha: &str| StashBranchRequest { sha: sha.into(), name: name.into() };
    assert!(fx.sup.git_stash_branch("t", &s(&app), bad("new-one", "ffffffffffffffffffffffffffffffffffffffff")).await.is_err());
    assert!(fx.sup.git_stash_branch("t", &s(&app), bad("main", &sha)).await.is_err());
    assert!(fx.sup.git_stash_branch("t", &s(&app), bad("bad name", &sha)).await.is_err());
    assert_eq!(fx.rt(MAIN_ENV, "app/svc").pid, before.pid, "nothing was stopped by a refusal");

    // a branch from the stash is a checkout: the service restarts and reads the stashed file
    let r = fx.sup.git_stash_branch("t", &s(&app), bad("from-stash", &sha)).await.unwrap();
    assert_eq!(r.outcome.status, "ok", "{}", r.outcome.output);
    assert_eq!(r.restarted, vec!["app/svc"]);
    let after = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    assert_ne!(after.pid, before.pid);
    fx.wait_log(MAIN_ENV, "app/svc", "marker=stashed", 5).await;
    assert_eq!(fx.git(&app, &["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "from-stash");
    assert!(kovra_lib::gitstash::list(&s(&app)).unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn services_stay_stopped_while_a_rebase_waits_at_an_edit_and_start_when_it_ends() {
    use kovra_lib::gitrebase::{RebaseItem, RebaseRequest};
    let fx = Fx::new(None);
    let app = fx.make_repo_with("app", &[("marker.txt", "main")], &[]);
    let server = node_script(&fx.root, "marker.js", MARKER_JS);
    fx.save(vec![fx.repo("app", &app, vec![("svc", def(&server, Some(free_port())))])]);
    fx.git(&app, &["config", "user.name", "Tester"]);
    fx.git(&app, &["config", "user.email", "t@example.com"]);
    std::fs::write(app.join("marker.txt"), "changed").unwrap();
    fx.git(&app, &["commit", "-q", "-am", "change the marker"]);
    let c1 = fx.git(&app, &["rev-parse", "HEAD"]).trim().to_string();
    std::fs::write(app.join("other.txt"), "x").unwrap();
    fx.git(&app, &["add", "-A"]);
    fx.git(&app, &["commit", "-q", "-m", "add other"]);
    let c2 = fx.git(&app, &["rev-parse", "HEAD"]).trim().to_string();
    let item = |h: &str, a: &str| RebaseItem { hash: h.to_string(), action: a.to_string(), message: None };
    let op = || kovra_lib::gitops::begin_op("edit-test");

    fx.sup.start_env("t", MAIN_ENV, false, None).await.unwrap();
    let before = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    fx.wait_log(MAIN_ENV, "app/svc", "marker=changed", 5).await;

    // edit the first commit: the rebase stops, the service was stopped for it and stays stopped (the files are in between)
    let req = RebaseRequest { hash: c1.clone(), expect_head: c2.clone(), items: vec![item(&c1, "edit"), item(&c2, "pick")], onto: None };
    let r = fx.sup.git_rebase("t", &s(&app), req, op()).await.unwrap();
    assert_eq!(r.outcome.status, "edit", "{}", r.outcome.output);
    assert!(r.restarted.is_empty());
    assert_eq!(r.held, vec!["app/svc"]);
    assert_ne!(fx.rt(MAIN_ENV, "app/svc").status, ServiceStatus::Running);

    // a refused continue (changes in the worktree, not folded) does not start it either
    std::fs::write(app.join("marker.txt"), "edited").unwrap();
    let dirty = fx.sup.git_continue("t", &s(&app), false).await.unwrap();
    assert_eq!(dirty.outcome.status, "dirty");
    assert_eq!(dirty.held, vec!["app/svc"], "still waiting");
    assert_ne!(fx.rt(MAIN_ENV, "app/svc").status, ServiceStatus::Running);

    // folding the change in and continuing ends the rebase: the held service starts again and reads the edited file
    let done = fx.sup.git_continue("t", &s(&app), true).await.unwrap();
    assert_eq!(done.outcome.status, "ok", "{}", done.outcome.output);
    assert_eq!(done.restarted, vec!["app/svc"]);
    assert!(done.held.is_empty());
    let after = fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    assert_ne!(after.pid, before.pid);
    fx.wait_log(MAIN_ENV, "app/svc", "marker=edited", 5).await;
    assert_eq!(fx.git(&app, &["log", "--format=%s", "-3"]).lines().collect::<Vec<_>>(), vec!["add other", "change the marker", "init"]);

    // aborting a stopped rebase also brings the service back
    let head = fx.git(&app, &["rev-parse", "HEAD"]).trim().to_string();
    let first = fx.git(&app, &["rev-parse", "HEAD~1"]).trim().to_string();
    let req = RebaseRequest { hash: first.clone(), expect_head: head.clone(), items: vec![item(&first, "edit"), item(&head, "pick")], onto: None };
    let r = fx.sup.git_rebase("t", &s(&app), req, op()).await.unwrap();
    assert_eq!(r.held, vec!["app/svc"]);
    let a = fx.sup.git_abort("t", &s(&app)).await.unwrap();
    assert_eq!(a.restarted, vec!["app/svc"]);
    fx.wait_status(MAIN_ENV, "app/svc", ServiceStatus::Running, 20).await;
    assert_eq!(fx.git(&app, &["rev-parse", "HEAD"]).trim(), head);
}
