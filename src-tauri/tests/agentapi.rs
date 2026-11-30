//! The local API over a real loopback connection: real `git`, real `node` services, temp directories only.
//!
//! Every test has its own Kovra home, supervisor and API server; the port and the token come from the discovery file,
//! as the command line reads them.

use kovra_lib::agentapi::{self, ApiServer};
use kovra_lib::events::NullSink;
use kovra_lib::model::*;
use kovra_lib::store::Store;
use kovra_lib::supervisor::Supervisor;
use serde_json::{json, Value};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Once};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

static INIT: Once = Once::new();

fn init_env() {
    INIT.call_once(|| {
        let dir = std::env::temp_dir().join(format!("kovra-test-home-{}", std::process::id()));
        // Points at a directory that is never created: any accidental use would fail loudly.
        // SAFETY: runs exactly once, before any test touches the process environment.
        unsafe { std::env::set_var("KOVRA_HOME", &dir) };
    });
}

/// A free port below the range of the system's source ports (probes would take a neighbouring port now and then).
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

/// Listens on `PORT` (the variable Kovra sets for it).
const SERVER_JS: &str = r#"
const port = +process.env.PORT;
console.log('hello from web');
require('http').createServer((q, r) => r.end('ok')).listen(port, '127.0.0.1', () => console.log('listening ' + port));
setInterval(() => {}, 1000);
"#;

const CRASH_JS: &str = r#"
console.log('starting up');
console.log('Error: database refused the connection');
process.exit(3);
"#;

/// Runs, but never opens its port.
const NEVER_JS: &str = "console.log('waiting forever'); setInterval(() => {}, 1000);";

struct Fx {
    root: PathBuf,
    _tmp: tempfile::TempDir,
    store: Store,
    sup: Supervisor,
    api: ApiServer,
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
    /// Project `t` ("Shop") with the repo `web` and its `services`; `worktree`: a second worktree `web_feat` (branch `feat/login`).
    fn new(services: &[(&str, &str)], worktree: bool) -> Fx {
        init_env();
        let tmp = tempfile::tempdir().unwrap();
        // macOS: /var is a link to /private/var, and git reports worktrees by their real path
        #[cfg(unix)]
        let root = tmp.path().canonicalize().unwrap();
        #[cfg(not(unix))]
        let root = tmp.path().to_path_buf();
        let store = Store::new(root.join("home"));
        let handle = tokio::runtime::Handle::current();
        let sup = Supervisor::new(store.clone(), Arc::new(NullSink), handle.clone());
        let api = agentapi::start(sup.clone(), store.clone(), handle, "1.2.0-test").unwrap();

        let repo = root.join("repos").join("web");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q"]);
        git(&repo, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        std::fs::write(repo.join("README.md"), "web").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);
        if worktree {
            let wt = root.join("repos").join("web_feat");
            git(&repo, &["worktree", "add", "-q", "-b", "feat/login", &wt.to_string_lossy()]);
        }
        let scripts = root.join("scripts");
        std::fs::create_dir_all(&scripts).unwrap();
        let mut defs = indexmap::IndexMap::new();
        for (name, js) in services {
            let file = scripts.join(format!("{name}.js"));
            std::fs::write(&file, js).unwrap();
            let def = ServiceDef {
                launcher: Some("custom".into()),
                cmd: format!("node \"{}\"", file.display()),
                port: Some(free_port()),
                port_env: Some("PORT".into()),
                ..Default::default()
            };
            defs.insert(name.to_string(), def);
        }
        let project = Project {
            id: "t".into(),
            name: "Shop".into(),
            repos: vec![Repo { name: "web".into(), path: repo.to_string_lossy().into_owned(), services: defs }],
            ..Default::default()
        };
        store.save_project(project).unwrap();
        Fx { root, _tmp: tmp, store, sup, api }
    }

    fn discovery(&self) -> Value {
        let text = std::fs::read_to_string(self.store.home().join("agent-api.json")).unwrap();
        serde_json::from_str(&text).unwrap()
    }

    /// One raw request line; the raw response.
    async fn raw(&self, line: &str) -> String {
        let port = self.discovery()["port"].as_u64().unwrap() as u16;
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(line.as_bytes()).await.unwrap();
        let mut out = String::new();
        tokio::time::timeout(Duration::from_secs(120), s.read_to_string(&mut out)).await.expect("the server answers").unwrap();
        out
    }

    async fn call(&self, method: &str, params: Value) -> Value {
        let token = self.discovery()["token"].as_str().unwrap().to_string();
        let line = format!("{}\n", json!({ "v": 1, "token": token, "method": method, "params": params }));
        let out = self.raw(&line).await;
        assert!(out.ends_with('\n') && out.matches('\n').count() == 1, "one line: {out:?}");
        serde_json::from_str(out.trim_end()).unwrap()
    }

    async fn ok(&self, method: &str, params: Value) -> Value {
        let r = self.call(method, params).await;
        assert_eq!(r["ok"], true, "{method}: {r:#}");
        r["result"].clone()
    }

    async fn err(&self, method: &str, params: Value, code: &str) -> Value {
        let r = self.call(method, params).await;
        assert_eq!((r["ok"].as_bool(), r["error"]["code"].as_str()), (Some(false), Some(code)), "{method}: {r:#}");
        assert!(!r["error"]["message"].as_str().unwrap().is_empty());
        r["error"].clone()
    }

    fn path(&self, rel: &str) -> String {
        self.root.join(rel).to_string_lossy().into_owned()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn framing_auth_and_the_discovery_file() {
    let fx = Fx::new(&[("dev", SERVER_JS)], false);
    let d = fx.discovery();
    assert_eq!(d["api"], 1);
    assert_eq!(d["pid"], std::process::id());
    assert_eq!(d["app_version"], "1.2.0-test");
    assert_eq!(d["port"], fx.api.port());
    let token = d["token"].as_str().unwrap();
    assert_eq!(token, fx.api.token());
    assert!(token.len() == 64 && token.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)));
    let mut shown = d.clone();
    shown["token"] = json!("<redacted>");
    println!("discovery file {}: {shown}", fx.api.discovery_path().display());

    let ping = fx.ok("ping", json!({})).await;
    assert_eq!((ping["api"].as_u64(), ping["app_version"].as_str(), ping["pid"].as_u64()), (Some(1), Some("1.2.0-test"), Some(u64::from(std::process::id()))));
    assert!(matches!(ping["lang"].as_str(), Some("zh" | "en")));

    let bad_token = fx.raw(&format!("{}\n", json!({ "v": 1, "token": "0".repeat(64), "method": "ping" }))).await;
    assert_eq!(serde_json::from_str::<Value>(bad_token.trim()).unwrap()["error"]["code"], "unauthorized");
    let no_token = fx.raw("{\"v\":1,\"method\":\"ping\"}\n").await;
    assert_eq!(serde_json::from_str::<Value>(no_token.trim()).unwrap()["error"]["code"], "unauthorized");
    let v2 = fx.raw(&format!("{}\n", json!({ "v": 2, "token": token, "method": "ping" }))).await;
    assert_eq!(serde_json::from_str::<Value>(v2.trim()).unwrap()["error"]["code"], "bad_request");
    let http = fx.raw("GET / HTTP/1.1\r\n").await;
    assert_eq!(serde_json::from_str::<Value>(http.trim()).unwrap()["error"]["code"], "bad_request", "{http}");
    let no_newline = fx.raw("{\"v\":1}").await;
    assert_eq!(serde_json::from_str::<Value>(no_newline.trim()).unwrap()["error"]["code"], "bad_request");
    fx.err("frobnicate", json!({}), "bad_request").await;
    fx.err("wait", json!({ "project": "t", "timeout_ms": 10 }), "bad_request").await;

    // the file goes only while it holds our pid
    let path = fx.api.discovery_path().to_path_buf();
    let original = std::fs::read_to_string(&path).unwrap();
    let mut other = d.clone();
    other["pid"] = json!(std::process::id() + 1);
    std::fs::write(&path, other.to_string()).unwrap();
    fx.api.remove_discovery_file();
    assert!(path.exists(), "another instance's file stays");
    std::fs::write(&path, original).unwrap();
    fx.api.remove_discovery_file();
    assert!(!path.exists(), "our own file is removed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_environment_follows_the_current_folder() {
    let fx = Fx::new(&[("dev", SERVER_JS)], true);
    std::fs::create_dir_all(fx.root.join("repos/web_feat/src/deep")).unwrap();
    std::fs::create_dir_all(fx.root.join("repos/web_feat2")).unwrap();

    let projects = fx.ok("projects", json!({})).await;
    let envs = projects["projects"][0]["environments"].as_array().unwrap().clone();
    assert_eq!(projects["projects"][0]["name"], "Shop");
    assert_eq!(envs.len(), 2, "{projects:#}");
    let feat = envs.iter().find(|e| e["is_main"] == false).unwrap();
    let feat_id = feat["id"].as_str().unwrap();
    assert_eq!(feat["worktrees"][0]["repo"], "web");
    assert_eq!(feat["worktrees"][0]["branch"], "feat/login");

    for cwd in [fx.path("repos/web_feat"), fx.path("repos/web_feat/src/deep"), fx.path("repos/web_feat/src").replace('/', "\\")] {
        let s = fx.ok("status", json!({ "cwd": cwd })).await;
        assert_eq!(s["environment"]["id"], feat_id, "{cwd}");
        assert_eq!(s["environment"]["is_main"], false);
        assert_eq!(s["project"], json!({ "id": "t", "name": "Shop" }));
        let svc = &s["services"][0];
        assert_eq!((svc["name"].as_str(), svc["status"].as_str(), svc["ready"].as_bool()), (Some("web/dev"), Some("not_started"), Some(false)));
        assert_eq!(svc["branch"], "feat/login");
        for field in ["pid", "started_at_ms", "exited_at_ms", "exit_code", "reason", "blocked_by", "listening_elsewhere", "external", "error"] {
            assert!(svc.get(field).is_some_and(Value::is_null), "{field} is present and null: {svc:#}");
        }
    }
    let main = fx.ok("status", json!({ "cwd": fx.path("repos/web") })).await;
    assert_eq!((main["environment"]["id"].as_str(), main["environment"]["is_main"].as_bool(), main["environment"]["status"].as_str()), (Some("main"), Some(true), Some("stopped")));

    // a folder whose name only starts like a worktree's, and a folder outside every worktree
    for cwd in [fx.path("repos/web_feat2"), fx.path("scripts")] {
        let e = fx.err("status", json!({ "cwd": cwd }), "no_environment").await;
        assert_eq!(e["details"]["cwd"], cwd.as_str());
        assert_eq!(e["details"]["projects"], json!([{ "id": "t", "name": "Shop" }]));
    }
    // names instead of the folder: the project's name in another case means its main environment
    let by_name = fx.ok("status", json!({ "project": "shop", "cwd": fx.path("repos/web_feat") })).await;
    assert_eq!(by_name["environment"]["id"], "main", "project wins over cwd");
    let by_env = fx.ok("status", json!({ "env": feat_id })).await;
    assert_eq!(by_env["environment"]["id"], feat_id);
    let missing = fx.err("status", json!({ "project": "t", "env": "nope" }), "not_found").await;
    assert_eq!(missing["details"]["kind"], "environment");
    let svc = fx.err("logs", json!({ "project": "t", "service": "nope" }), "not_found").await;
    assert_eq!(svc["details"], json!({ "kind": "service", "name": "nope", "candidates": ["web/dev"] }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn start_wait_logs_env_and_stop_a_service() {
    let fx = Fx::new(&[("dev", SERVER_JS)], false);
    let cwd = fx.path("repos/web");

    let started = fx.ok("start", json!({ "cwd": cwd })).await;
    assert_eq!(started["environment"]["id"], "main");
    assert!(matches!(started["services"][0]["status"].as_str(), Some("not_started" | "starting" | "running")), "{started:#}");

    let ready = fx.ok("wait", json!({ "cwd": cwd, "service": "dev", "timeout_ms": 60_000 })).await;
    assert_eq!(ready["services"][0]["ready"], true, "{ready:#}");

    let status = fx.ok("status", json!({ "cwd": cwd })).await;
    let svc = &status["services"][0];
    let port = svc["port"].as_u64().unwrap();
    assert_eq!(svc["status"], "running");
    assert!(svc["pid"].as_u64().is_some() && svc["started_at_ms"].as_u64().is_some(), "{svc:#}");
    assert_eq!(svc["url"].as_str().map(|u| u.contains(&port.to_string())), Some(true), "{svc:#}");
    assert_eq!(status["environment"]["status"], "running");

    let env = fx.ok("env", json!({ "cwd": cwd })).await;
    assert_eq!(env["port"], port);
    assert!(env["command"].as_str().unwrap().contains("dev.js"), "{env:#}");
    assert!(Path::new(env["cwd"].as_str().unwrap()).ends_with("web"));
    let var = env["vars"].as_array().unwrap().iter().find(|v| v["name"] == "PORT").cloned().unwrap_or_else(|| panic!("no PORT: {env:#}"));
    assert_eq!(var, json!({ "name": "PORT", "value": port.to_string(), "source": "kovra", "from": null }));
    assert!(env["links"].as_array().unwrap().is_empty());
    assert_eq!(env["service"]["name"], "web/dev");

    // the terminal paints a moment after the status moves
    let mut logs = Value::Null;
    for _ in 0..40 {
        logs = fx.ok("logs", json!({ "cwd": cwd })).await;
        if logs["lines"].as_array().unwrap().iter().any(|l| l["text"] == format!("listening {port}")) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let lines = logs["lines"].as_array().unwrap();
    assert!(lines.iter().any(|l| l["text"] == format!("listening {port}")), "{logs:#}");
    assert!(lines.iter().any(|l| l["text"] == "hello from web"));
    assert!(lines.windows(2).all(|w| w[0]["seq"].as_u64() < w[1]["seq"].as_u64()));
    assert_eq!((logs["error_count"].as_u64(), logs["truncated"].as_bool()), (Some(0), Some(false)));
    assert!(Path::new(logs["log_file"].as_str().unwrap()).is_file(), "{logs:#}");
    let one = fx.ok("logs", json!({ "cwd": cwd, "lines": 1 })).await;
    assert_eq!(one["lines"].as_array().unwrap().len(), 1);
    assert_eq!(one["truncated"], true);

    let stopped = fx.ok("stop", json!({ "cwd": cwd, "service": "web/dev" })).await;
    assert_eq!(stopped["services"][0]["status"], "stopped", "{stopped:#}");
    let begun = std::time::Instant::now();
    let after = fx.err("wait", json!({ "cwd": cwd, "timeout_ms": 10_000 }), "not_running").await;
    assert!(begun.elapsed() >= Duration::from_millis(1900), "after the grace period");
    assert_eq!(after["details"]["services"][0]["status"], "stopped");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_crash_is_reported_with_its_error_lines() {
    let fx = Fx::new(&[("dev", SERVER_JS), ("crash", CRASH_JS)], false);
    let scope = json!({ "project": "t", "service": "crash" });
    let started = fx.ok("start", scope.clone()).await;
    assert_eq!(started["services"].as_array().unwrap().len(), 1, "only the named service: {started:#}");

    let e = fx.err("wait", json!({ "project": "t", "service": "crash", "timeout_ms": 60_000 }), "crashed").await;
    let svc = &e["details"]["services"][0];
    assert_eq!((svc["name"].as_str(), svc["status"].as_str(), svc["exit_code"].as_i64()), (Some("web/crash"), Some("crashed"), Some(3)), "{e:#}");
    let errors = e["details"]["errors"]["web/crash"].as_array().unwrap();
    assert!(errors.iter().any(|l| l["text"] == "Error: database refused the connection" && l["level"] == "error"), "{e:#}");

    let all = fx.ok("logs", scope.clone()).await;
    assert!(all["lines"].as_array().unwrap().iter().any(|l| l["text"] == "starting up" && l["level"].is_null()), "{all:#}");
    assert!(all["error_count"].as_u64().unwrap() >= 1);
    let only = fx.ok("logs", json!({ "project": "t", "service": "crash", "errors": true })).await;
    let lines = only["lines"].as_array().unwrap();
    assert!(!lines.is_empty() && lines.iter().all(|l| l["level"] == "error"), "{only:#}");
    assert!(lines.iter().any(|l| l["text"] == "Error: database refused the connection"));
    assert_eq!(only["error_count"].as_u64(), Some(lines.len() as u64));

    // several services and none named: the ones that need a single service ask which
    let which = fx.err("logs", json!({ "project": "t" }), "ambiguous").await;
    assert_eq!(which["details"]["candidates"], json!(["web/dev", "web/crash"]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn waiting_for_a_service_that_never_gets_ready_times_out() {
    let fx = Fx::new(&[("never", NEVER_JS)], false);
    fx.ok("start", json!({ "project": "t" })).await;
    let begun = std::time::Instant::now();
    let e = fx.err("wait", json!({ "project": "t", "timeout_ms": 1_000 }), "timeout").await;
    assert!(begun.elapsed() >= Duration::from_millis(1000));
    assert!(matches!(e["details"]["services"][0]["status"].as_str(), Some("not_started" | "starting")), "{e:#}");
    assert_eq!(e["details"]["services"][0]["ready"], false);
}
