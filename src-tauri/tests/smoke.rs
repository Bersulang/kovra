//! End-to-end smoke test driven by the test repository generator (`scripts/test-repos.mjs`):
//! add the repositories like "添加项目" does (real detection) -> environments (own services only /
//! "只能运行一份" only in main) -> start -> everything running -> HTTP answers, forwarding goes to the right
//! backend -> stop -> no leftover processes.
//!
//! Temp directories only; the real `~/.kovra` is never touched.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};
use kovra_lib::detect;
use kovra_lib::envops;
use kovra_lib::envs::{service_key, MAIN_ENV, SingleReason};
use kovra_lib::events::ChannelSink;
use kovra_lib::model::*;
use kovra_lib::store::Store;
use kovra_lib::supervisor::{EnvStatus, Supervisor};

fn port_free(p: u16) -> bool {
    TcpListener::bind(("127.0.0.1", p)).is_ok()
}

/// A base port whose +0, +10, +20 neighbours are free (below the range of the system's source ports, which probes would take).
fn pick_port() -> u16 {
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let seed = std::process::id() * 7919 + std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0) / 1000;
    loop {
        let p = 20000 + ((seed + NEXT.fetch_add(1, Ordering::SeqCst) * 53) % 27000) as u16;
        if (0..=3u16).all(|i| port_free(p + i * 10)) {
            return p;
        }
    }
}

fn http_get(port: u16, path: &str) -> String {
    let mut s = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    s.write_all(format!("GET {path} HTTP/1.0\r\nHost: localhost\r\n\r\n").as_bytes()).unwrap();
    let mut out = String::new();
    let _ = s.read_to_string(&mut out);
    out
}

async fn get(port: u16, path: &'static str) -> String {
    tokio::task::spawn_blocking(move || http_get(port, path)).await.unwrap()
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

struct Guard(Supervisor);
impl Drop for Guard {
    fn drop(&mut self) {
        self.0.kill_all_now();
        std::thread::sleep(Duration::from_millis(300));
    }
}

async fn wait_for(sup: &Supervisor, key: &str, want: ServiceStatus, secs: u64) -> ServiceRuntime {
    let end = Instant::now() + Duration::from_secs(secs);
    loop {
        let r = sup.runtime_of(key);
        if r.status == want {
            return r;
        }
        assert!(Instant::now() < end, "timeout waiting for {key} to become {want:?}; now {r:?}; logs {:?}", sup.get_logs(key, None, 50).into_iter().map(|l| l.text).collect::<Vec<_>>());
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn generate_demo(tmp: &Path, fe: u16, be: u16, au: u16) -> PathBuf {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/test-repos.mjs");
    let target = tmp.join("demo");
    let out = Command::new("node")
        .arg(&script)
        .arg(&target)
        .args(["--frontend-port", &fe.to_string(), "--backend-port", &be.to_string(), "--auth-port", &au.to_string()])
        .output()
        .expect("node runs");
    assert!(out.status.success(), "setup.mjs failed: {}", String::from_utf8_lossy(&out.stderr));
    target.join("repos")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn demo_project_end_to_end() {
    let tmp = tempfile::tempdir().unwrap();
    let (fe_port, be_port, au_port) = (pick_port(), pick_port(), pick_port());
    let repos = generate_demo(tmp.path(), fe_port, be_port, au_port);
    let store = Store::new(tmp.path().join("home"));
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let sup = Supervisor::new(store.clone(), Arc::new(ChannelSink(tx)), tokio::runtime::Handle::current());
    let _guard = Guard(sup.clone());

    // "添加项目": pick the folder, find the repositories, inspect each, save
    let found = detect::find_repos(&repos.to_string_lossy()).unwrap();
    assert_eq!(found.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), vec!["auth", "backend", "frontend"]);
    let mut draft = Project { name: "Demo".into(), ..Default::default() };
    for name in ["frontend", "backend", "auth"] {
        let ins = detect::inspect_repo(&repos.join(name).to_string_lossy()).unwrap();
        assert!(!ins.services.is_empty(), "{name} is recognised: {:?}", ins.kind);
        draft.repos.push(Repo { name: ins.name.clone(), path: ins.path.clone(), services: ins.services.clone() });
    }
    let project = envops::create_project(&store, draft).unwrap();
    assert_eq!(project.id, "demo");
    let web = &project.repos[0].services["web"];
    assert_eq!((web.launcher.as_deref(), web.port, web.port_env.as_deref()), (Some("vite"), Some(fe_port), Some("VITE_DEV_PORT")));
    assert!(web.cmd.is_empty(), "presets store no command");
    let api = &project.repos[1].services["api"];
    assert_eq!((api.launcher.as_deref(), api.port, api.port_env.as_deref()), (Some("node"), Some(be_port), Some("IMAGE_API_PORT")));
    let mut links: Vec<_> = web.links.iter().map(|l| (l.env.as_str(), l.service.as_str())).collect();
    links.sort();
    assert_eq!(links, vec![("VITE_API_PROXY_TARGET", "backend/api"), ("VITE_AUTH_SERVICE_PROXY_TARGET", "auth/api")]);

    // environments
    let view = sup.get_environments("demo").await.unwrap();
    let ids: Vec<_> = view.environments.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(ids[0], MAIN_ENV);
    let mut rest: Vec<_> = ids[1..].to_vec();
    rest.sort();
    assert_eq!(rest, vec!["682-login", "pay-page"]);
    let main = &view.environments[0];
    let auth_main = main.services.iter().find(|s| s.repo == "auth").unwrap();
    assert_eq!(auth_main.single, Some(SingleReason::PortFixed));
    let login = view.environments.iter().find(|e| e.id == "682-login").unwrap();
    let repos_of = |e: &'_ kovra_lib::supervisor::EnvironmentInfo| -> Vec<String> {
        let mut v: Vec<String> = e.services.iter().map(|s| s.repo.clone()).collect();
        v.sort();
        v
    };
    assert_eq!(repos_of(login), vec!["backend", "frontend"], "own frontend and backend; auth runs once, in the main environment");
    let auth_member = login.members.iter().find(|m| m.repo == "auth").unwrap();
    assert!(auth_member.worktree.is_some() && auth_member.single_omitted.len() == 1);
    let pay = view.environments.iter().find(|e| e.id == "pay-page").unwrap();
    assert_eq!(repos_of(pay), vec!["frontend"], "no worktree of the backend or auth: they are not in the environment");

    // start 682-login: own frontend + own backend; the main environment's auth is not started
    let k = |env: &str, short: &str| service_key("demo", env, short);
    assert!(sup.start_env("demo", "682-login", false, None).await.unwrap().started);
    let fe = wait_for(&sup, &k("682-login", "frontend/web"), ServiceStatus::Running, 120).await;
    let be = wait_for(&sup, &k("682-login", "backend/api"), ServiceStatus::Running, 60).await;
    assert!(port_free(au_port), "starting an environment does not start the main environment's services");
    assert_eq!(sup.runtime_of(&k(MAIN_ENV, "auth/api")).status, ServiceStatus::NotStarted);
    // the user starts auth in the main environment; the frontend forwards to it as the project configures
    assert!(sup.start_service(&k(MAIN_ENV, "auth/api")).await.unwrap().started);
    let au = wait_for(&sup, &k(MAIN_ENV, "auth/api"), ServiceStatus::Running, 60).await;
    let view = sup.get_environments("demo").await.unwrap();
    let login = view.environments.iter().find(|e| e.id == "682-login").unwrap();
    assert_eq!(login.status, EnvStatus::Running);
    let port_of = |env: &kovra_lib::supervisor::EnvironmentInfo, repo: &str| env.services.iter().find(|s| s.repo == repo).unwrap().port.unwrap();
    let (fe_login, be_login) = (port_of(login, "frontend"), port_of(login, "backend"));
    assert_eq!((fe_login, be_login), (fe_port + 10, be_port + 10));
    assert!(get(fe_login, "/").await.contains("frontend ok (682-login)"));
    // the forwarding reaches the environment's own backend, auth is the one of the main environment
    let via_api = get(fe_login, "/api/ping").await;
    assert!(via_api.contains(&format!("backend ok (682-login) port {be_login}")), "{via_api}");
    let via_auth = get(fe_login, "/auth/ping").await;
    assert!(via_auth.contains("auth ok"), "{via_auth}");
    assert!(get(fe_login, "/__config").await.contains(&format!("http://127.0.0.1:{be_login}")));
    assert!(port_free(be_port), "the main backend is not running");
    // dependencies were installed first (the frontend lists a local dependency)
    let logs: Vec<String> = sup.get_logs(&k("682-login", "frontend/web"), None, 1000).into_iter().map(|l| l.text).collect();
    assert!(logs.iter().any(|l| l.contains("npm install")), "the install was typed into the terminal first: {logs:?}");

    // pay-page: own frontend only; starting it does not start the main environment's backend
    sup.start_env("demo", "pay-page", false, None).await.unwrap();
    wait_for(&sup, &k("pay-page", "frontend/web"), ServiceStatus::Running, 120).await;
    assert!(port_free(be_port), "the main backend is not started by pay-page");
    assert!(sup.start_service(&k(MAIN_ENV, "backend/api")).await.unwrap().started);
    let main_be = wait_for(&sup, &k(MAIN_ENV, "backend/api"), ServiceStatus::Running, 60).await;
    let fe_pay = fe_port + 20;
    let via_api = get(fe_pay, "/api/ping").await;
    assert!(via_api.contains(&format!("backend ok (main) port {be_port}")), "{via_api}");
    assert!(get(fe_pay, "/auth/ping").await.contains("auth ok"));
    assert_eq!(sup.running_summary().count, 5, "frontend x2, backend x2, auth x1");

    // stopping an environment leaves the main environment's services alone
    sup.stop_env("demo", "pay-page").await.unwrap();
    assert_eq!(sup.runtime_of(&k(MAIN_ENV, "backend/api")).status, ServiceStatus::Running);
    assert!(port_free(fe_pay));
    sup.stop_env("demo", "682-login").await.unwrap();
    assert_eq!(sup.runtime_of(&k(MAIN_ENV, "auth/api")).status, ServiceStatus::Running);

    // stop everything: processes gone, ports free
    sup.stop_all().await.unwrap();
    let pids = [fe.pid.unwrap(), be.pid.unwrap(), au.pid.unwrap(), main_be.pid.unwrap()];
    let end = Instant::now() + Duration::from_secs(10);
    while pids.iter().any(|p| pid_alive(*p)) && Instant::now() < end {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(pids.iter().all(|p| !pid_alive(*p)), "leftover processes: {:?} of {pids:?}", pids.iter().filter(|p| pid_alive(**p)).collect::<Vec<_>>());
    for p in [fe_login, be_login, fe_pay, be_port, au_port] {
        assert!(port_free(p), "port {p} still busy");
    }
    assert_eq!(sup.running_summary().count, 0);

    // new environment from the dialog's backend: worktree, branch, local file copied; then delete it
    let id = sup
        .create_env("demo", "e2e-new", vec![envops::NewEnvRepo { repo: "frontend".into(), base: None, branch: None, dir: None }])
        .await
        .unwrap()
        .id;
    let wt = repos.join("frontend_e2e-new");
    assert!(wt.join(".env.local").is_file(), "ignored local file copied");
    sup.delete_env("demo", &id, true).await.unwrap();
    assert!(!wt.exists());
}
