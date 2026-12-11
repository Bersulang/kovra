//! End to end: the real binary against a fake app (a TCP server in the test, named by `agent-api.json` in a
//! temporary `KOVRA_HOME`).

use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;

const BIN: &str = env!("CARGO_BIN_EXE_kovra-cli");
const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

type Handler = Arc<dyn Fn(&Value) -> Value + Send + Sync>;

/// A fake app: answers every connection with `handler(request)` and records the requests.
struct FakeApp {
    home: tempfile::TempDir,
    requests: Arc<Mutex<Vec<Value>>>,
}

impl FakeApp {
    fn start(lang: &str, handler: impl Fn(&Value) -> Value + Send + Sync + 'static) -> FakeApp {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let handler: Handler = Arc::new(handler);
        let rec = requests.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(s) = stream else { continue };
                let mut line = String::new();
                BufReader::new(&s).read_line(&mut line).unwrap();
                assert!(line.ends_with('\n') && !line.trim_end().contains('\n'), "one line: {line:?}");
                let req: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(req["v"], 1);
                assert_eq!(req["token"], TOKEN);
                let reply = if req["token"] == TOKEN { handler(&req) } else { json!({ "ok": false, "error": { "code": "unauthorized", "message": "bad token" } }) };
                rec.lock().unwrap().push(req);
                let mut w = &s;
                w.write_all(format!("{reply}\n").as_bytes()).unwrap();
            }
        });
        let home = tempfile::tempdir().unwrap();
        std::fs::write(home.path().join("agent-api.json"), json!({ "api": 1, "port": port, "token": TOKEN, "pid": std::process::id(), "app_version": "1.2.0" }).to_string()).unwrap();
        std::fs::write(home.path().join("settings.json"), json!({ "language": lang }).to_string()).unwrap();
        FakeApp { home, requests }
    }

    fn requests(&self) -> Vec<Value> {
        self.requests.lock().unwrap().clone()
    }
}

fn kovra(home: &Path, cwd: &Path, args: &[&str]) -> Output {
    Command::new(BIN).args(args).env("KOVRA_HOME", home).current_dir(cwd).output().unwrap()
}

fn text(b: &[u8]) -> String {
    String::from_utf8(b.to_vec()).unwrap()
}

fn sv(name: &str, status: &str, port: Option<u16>) -> Value {
    let (repo, service) = name.split_once('/').unwrap();
    json!({
        "name": name, "repo": repo, "service": service, "key": format!("shop::fl::{name}"),
        "status": status, "ready": status == "running",
        "port": port, "url": port.map(|p| format!("http://localhost:{p}")), "pid": if status == "running" { json!(1234) } else { Value::Null },
        "worktree": "C:\\work\\shop-fl\\web", "branch": "feature/login",
        "started_at_ms": null, "exited_at_ms": null, "exit_code": null,
        "reason": null, "blocked_by": null, "listening_elsewhere": null, "external": null, "error": null,
        "outbound": []
    })
}

fn scope() -> Value {
    json!({ "project": { "id": "shop", "name": "Shop" }, "environment": { "id": "fl", "name": "feature-login", "is_main": false, "status": "running" } })
}

fn status_result() -> Value {
    let mut r = scope();
    r["services"] = json!([sv("web/dev", "running", Some(3010)), sv("api/server", "stopped", Some(8010))]);
    r
}

fn ok(result: Value) -> Value {
    json!({ "ok": true, "result": result })
}

fn some_dir() -> PathBuf {
    if cfg!(windows) { PathBuf::from("C:\\work\\shop-fl\\web") } else { PathBuf::from("/work/shop-fl/web") }
}

#[test]
fn status_human_and_json() {
    let app = FakeApp::start("en", |req| {
        assert_eq!(req["method"], "status");
        ok(status_result())
    });
    let cwd = tempfile::tempdir().unwrap();
    let o = kovra(app.home.path(), cwd.path(), &["status", "--cwd", some_dir().to_str().unwrap()]);
    assert_eq!(o.status.code(), Some(0), "{}", text(&o.stderr));
    assert_eq!(text(&o.stdout), "Shop · feature-login\n  web/dev     running  :3010  http://localhost:3010  PID 1234\n  api/server  stopped  :8010\n");
    assert_eq!(text(&o.stderr), "");

    let o = kovra(app.home.path(), cwd.path(), &["--json", "-p", "Shop", "status"]);
    assert_eq!(o.status.code(), Some(0));
    let printed: Value = serde_json::from_str(&text(&o.stdout)).unwrap();
    assert_eq!(printed, status_result());
    assert!(text(&o.stdout).contains("\n  \""), "pretty-printed");

    let reqs = app.requests();
    assert_eq!(reqs[0], json!({ "v": 1, "token": TOKEN, "method": "status", "params": { "cwd": some_dir().to_str().unwrap() } }));
    // without --cwd: the current directory, absolute
    assert_eq!(reqs[1]["params"]["project"], "Shop");
    let sent = PathBuf::from(reqs[1]["params"]["cwd"].as_str().unwrap());
    assert!(sent.is_absolute(), "{sent:?}");
    assert_eq!(sent.file_name(), cwd.path().file_name());
}

#[test]
fn status_in_chinese() {
    let app = FakeApp::start("zh", |_| ok(status_result()));
    let o = kovra(app.home.path(), app.home.path(), &["status"]);
    assert_eq!(o.status.code(), Some(0));
    assert_eq!(text(&o.stdout), "Shop · feature-login\n  web/dev     运行中  :3010  http://localhost:3010  PID 1234\n  api/server  已停止  :8010\n");
}

#[test]
fn an_ambiguous_service_lists_the_candidates_and_exits_2() {
    let app = FakeApp::start("en", |req| {
        assert_eq!(req["method"], "logs");
        json!({ "ok": false, "error": { "code": "ambiguous", "message": "This environment has several services; name one.", "details": { "kind": "service", "name": null, "candidates": ["web/dev", "api/server"] } } })
    });
    let o = kovra(app.home.path(), app.home.path(), &["logs"]);
    assert_eq!(o.status.code(), Some(2));
    assert_eq!(text(&o.stdout), "");
    assert_eq!(text(&o.stderr), "This environment has several services; name one.\nCandidates:\n  web/dev\n  api/server\n");

    let o = kovra(app.home.path(), app.home.path(), &["logs", "--json"]);
    assert_eq!(o.status.code(), Some(2));
    let printed: Value = serde_json::from_str(&text(&o.stdout)).unwrap();
    assert_eq!(printed["ok"], false);
    assert_eq!(printed["error"]["code"], "ambiguous");
    assert_eq!(printed["error"]["details"]["candidates"][1], "api/server");
    assert_eq!(app.requests()[0]["params"]["lines"], 200);
}

#[test]
fn a_wait_timeout_exits_4() {
    let app = FakeApp::start("en", |req| {
        assert_eq!(req["method"], "wait");
        json!({ "ok": false, "error": { "code": "timeout", "message": "web/dev is still not ready after 5 s.", "details": { "services": [sv("web/dev", "starting", Some(3010))] } } })
    });
    let o = kovra(app.home.path(), app.home.path(), &["wait", "web", "--timeout", "5"]);
    assert_eq!(o.status.code(), Some(4));
    assert_eq!(text(&o.stderr), "web/dev is still not ready after 5 s.\n  web/dev  starting  :3010  http://localhost:3010\n");
    let r = &app.requests()[0];
    assert_eq!(r["params"]["timeout_ms"], 5000);
    assert_eq!(r["params"]["service"], "web");
    let o = kovra(app.home.path(), app.home.path(), &["--json", "wait"]);
    assert_eq!(o.status.code(), Some(4));
    assert_eq!(app.requests()[1]["params"]["timeout_ms"], 60000);
}

#[test]
fn start_with_wait_makes_two_calls_and_prints_the_final_table() {
    let app = FakeApp::start("en", |req| match req["method"].as_str().unwrap() {
        "start" => {
            let mut r = scope();
            r["services"] = json!([sv("web/dev", "starting", Some(3010))]);
            ok(r)
        }
        "wait" => ok(status_result()),
        m => panic!("{m}"),
    });
    let o = kovra(app.home.path(), app.home.path(), &["start", "--wait", "--timeout", "30", "-e", "feature-login"]);
    assert_eq!(o.status.code(), Some(0), "{}", text(&o.stderr));
    assert!(text(&o.stdout).starts_with("Shop · feature-login\n  web/dev "));
    let reqs = app.requests();
    assert_eq!(reqs.len(), 2);
    assert_eq!((reqs[0]["method"].as_str(), reqs[1]["method"].as_str()), (Some("start"), Some("wait")));
    assert_eq!(reqs[1]["params"]["env"], "feature-login");
    assert_eq!(reqs[1]["params"]["timeout_ms"], 30000);

    // without --wait: one line per target
    let o = kovra(app.home.path(), app.home.path(), &["start", "web"]);
    assert_eq!(text(&o.stdout), "web/dev  starting  :3010  http://localhost:3010\n");
}

#[test]
fn no_discovery_file_means_not_running_exit_3() {
    let home = tempfile::tempdir().unwrap();
    std::fs::write(home.path().join("settings.json"), r#"{"language":"en"}"#).unwrap();
    let o = kovra(home.path(), home.path(), &["status"]);
    assert_eq!(o.status.code(), Some(3));
    assert_eq!(text(&o.stdout), "");
    assert_eq!(text(&o.stderr), "Kovra is not running. Open the Kovra app, then try again.\n");
    let o = kovra(home.path(), home.path(), &["status", "--json"]);
    assert_eq!(o.status.code(), Some(3));
    let printed: Value = serde_json::from_str(&text(&o.stdout)).unwrap();
    assert_eq!(printed["ok"], false);
    assert_eq!(printed["error"]["code"], "not_running_app");
}

#[test]
fn truncated_error_logs_note_the_full_log_on_stderr() {
    let app = FakeApp::start("zh", |req| {
        assert_eq!(req["params"]["errors"], true);
        assert_eq!(req["params"]["all_runs"], false);
        let mut r = scope();
        r["service"] = sv("api/server", "crashed", Some(8010));
        r["lines"] = json!([
            { "seq": 9, "ts_ms": 1, "text": "Error: listen EADDRINUSE :8010", "level": "error" },
            { "seq": 10, "ts_ms": 2, "text": "    at Server.listen", "level": "error" }
        ]);
        r["error_count"] = json!(7);
        r["truncated"] = json!(true);
        r["log_file"] = json!("C:\\kovra\\logs\\api-server.log");
        ok(r)
    });
    let o = kovra(app.home.path(), app.home.path(), &["logs", "api", "--errors", "-n", "2"]);
    assert_eq!(o.status.code(), Some(0));
    assert_eq!(text(&o.stdout), "Error: listen EADDRINUSE :8010\n    at Server.listen\n");
    assert_eq!(text(&o.stderr), "只显示了最后 2 行，完整日志：C:\\kovra\\logs\\api-server.log\n");
    assert_eq!(app.requests()[0]["params"]["lines"], 2);
}

#[test]
fn no_error_lines_is_a_note_not_a_failure() {
    let app = FakeApp::start("en", |_| {
        let mut r = scope();
        r["service"] = sv("web/dev", "running", Some(3010));
        r["lines"] = json!([]);
        r["error_count"] = json!(0);
        r["truncated"] = json!(false);
        r["log_file"] = Value::Null;
        ok(r)
    });
    let o = kovra(app.home.path(), app.home.path(), &["logs", "--errors"]);
    assert_eq!(o.status.code(), Some(0));
    assert_eq!(text(&o.stdout), "");
    assert_eq!(text(&o.stderr), "No error output in this run\n");
}

#[test]
fn usage_version_and_help() {
    let home = tempfile::tempdir().unwrap();
    std::fs::write(home.path().join("settings.json"), r#"{"language":"en"}"#).unwrap();
    let o = kovra(home.path(), home.path(), &["--version"]);
    assert_eq!((o.status.code(), text(&o.stdout)), (Some(0), format!("kovra {}\n", env!("CARGO_PKG_VERSION"))));
    let o = kovra(home.path(), home.path(), &["--help"]);
    assert_eq!(o.status.code(), Some(0));
    assert!(text(&o.stdout).contains("claude mcp add --scope user kovra -- kovra mcp"));
    let o = kovra(home.path(), home.path(), &[]);
    assert_eq!(o.status.code(), Some(2));
    assert!(text(&o.stderr).starts_with("Usage: kovra"));
    assert_eq!(text(&o.stdout), "");
    let o = kovra(home.path(), home.path(), &["status", "--bogus"]);
    assert_eq!(o.status.code(), Some(2));
    assert!(text(&o.stderr).contains("--bogus"));
    let o = kovra(home.path(), home.path(), &["logs", "-n", "x"]);
    assert_eq!(o.status.code(), Some(2));
    #[cfg(not(windows))]
    {
        let o = kovra(home.path(), home.path(), &["__path", "add"]);
        assert_eq!(o.status.code(), Some(2));
        assert!(text(&o.stderr).contains("only works on Windows"));
    }
}

#[test]
fn mcp_over_stdio() {
    let app = FakeApp::start("en", |req| {
        assert_eq!(req["method"], "status");
        ok(status_result())
    });
    let cwd = tempfile::tempdir().unwrap();
    let mut child = Command::new(BIN)
        .arg("mcp")
        .env("KOVRA_HOME", app.home.path())
        .current_dir(cwd.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let msgs = [
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "test", "version": "1" } } }),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
        json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "kovra_status", "arguments": {} } }),
    ];
    for m in &msgs {
        stdin.write_all(format!("{m}\n").as_bytes()).unwrap();
    }
    stdin.flush().unwrap();
    let mut read = || {
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        serde_json::from_str::<Value>(&line).unwrap_or_else(|e| panic!("{e}: {line:?}"))
    };
    let r1 = read();
    assert_eq!(r1["id"], 1);
    assert_eq!(r1["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(r1["result"]["serverInfo"]["name"], "kovra");
    let r2 = read();
    assert_eq!(r2["id"], 2, "the notification got no reply");
    assert_eq!(r2["result"]["tools"].as_array().unwrap().len(), 8);
    let r3 = read();
    assert_eq!(r3["id"], 3);
    assert_eq!(r3["result"]["structuredContent"], status_result());
    assert!(r3["result"].get("isError").is_none());
    let sent = &app.requests()[0];
    assert_eq!(sent["method"], "status");
    assert!(Path::new(sent["params"]["cwd"].as_str().unwrap()).is_absolute());

    drop(stdin);
    let status = child.wait().unwrap();
    assert_eq!(status.code(), Some(0));
    let mut rest = String::new();
    std::io::Read::read_to_string(&mut stdout, &mut rest).unwrap();
    assert_eq!(rest, "", "nothing else on stdout");
}
