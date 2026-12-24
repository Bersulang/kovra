//! `kovra mcp`: a Model Context Protocol server over stdio (newline-delimited JSON-RPC 2.0). Every tool is one or two
//! calls of the local API; stdout carries protocol messages only.

use crate::client::{self, CallError};
use crate::lang::Lang;
use serde_json::{Map, Value, json};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const SUPPORTED_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
pub const FALLBACK_VERSION: &str = "2025-06-18";

const INSTRUCTIONS: &str = "Kovra runs this project's dev services for each git worktree (an environment), on ports it assigns, and is the source of truth about them. Use kovra_status to see the services of the worktree you are working in, with their status, ports and URLs. After changing code or configuration, use kovra_restart (or kovra_start) with wait to apply the change and confirm the services are ready. When a service fails, read kovra_logs with errors: true, and use kovra_env for its port, URL and environment variables. Do not start dev servers yourself: Kovra already runs them, and a second copy would collide on the ports.";

/// The local API, as the MCP server uses it (a trait so the tests need no process and no socket).
pub trait Api {
    fn call(&self, method: &str, params: &Value, read_timeout: Duration) -> Result<Value, CallError>;
}

/// The real API: a fresh discovery-file read for every call (Kovra may restart while the MCP server lives).
pub struct HomeApi {
    pub home: PathBuf,
}

impl Api for HomeApi {
    fn call(&self, method: &str, params: &Value, read_timeout: Duration) -> Result<Value, CallError> {
        client::call(&self.home, method, params, read_timeout)
    }
}

/// The scope a tool call uses when it names none: the command line of `kovra mcp`.
#[derive(Debug, Clone)]
pub struct Defaults {
    /// Absolute.
    pub cwd: PathBuf,
    pub project: Option<String>,
    pub env: Option<String>,
}

#[derive(Clone)]
pub struct State {
    pub defaults: Defaults,
    pub lang: Lang,
    /// The negotiated protocol version, once `initialize` came.
    pub version: Option<String>,
}

impl State {
    pub fn new(defaults: Defaults, lang: Lang) -> State {
        State { defaults, lang, version: None }
    }

    /// `structuredContent` exists from 2025-06-18 on (the versions are dates, so they compare as strings).
    fn structured(&self) -> bool {
        self.version.as_deref().is_none_or(|v| v >= "2025-06-18")
    }
}

// ---- tools ----------------------------------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum Kind {
    Str,
    Bool,
    Int(i64, i64),
}

struct Prop {
    name: &'static str,
    kind: Kind,
    desc: &'static str,
    default: Option<Value>,
}

struct Tool {
    name: &'static str,
    title: &'static str,
    desc: &'static str,
    method: &'static str,
    scoped: bool,
    props: Vec<Prop>,
    read_only: bool,
}

fn scope_props() -> Vec<Prop> {
    vec![
        Prop { name: "cwd", kind: Kind::Str, desc: "Absolute path of the worktree (or any directory inside it) you are working in. Kovra picks the environment that contains it. Default: the directory the MCP server was started in.", default: None },
        Prop { name: "project", kind: Kind::Str, desc: "Project id or name. Without env: the project's main environment. Overrides cwd.", default: None },
        Prop { name: "env", kind: Kind::Str, desc: "Environment id or name (within project, or searched in every project). Overrides cwd.", default: None },
    ]
}

fn service_prop(what: &'static str) -> Prop {
    Prop { name: "service", kind: Kind::Str, desc: what, default: None }
}

fn wait_props(default_wait: bool) -> Vec<Prop> {
    let mut v = Vec::new();
    if default_wait {
        v.push(Prop { name: "wait", kind: Kind::Bool, desc: "Wait until the services are ready (or crash, or the timeout passes) before returning. Default true.", default: Some(json!(true)) });
    }
    v.push(Prop { name: "timeout_seconds", kind: Kind::Int(1, 600), desc: "How long to wait for readiness, in seconds (1-600). Default 120.", default: Some(json!(120)) });
    v
}

fn tools() -> Vec<Tool> {
    let with = |mut a: Vec<Prop>, b: Vec<Prop>| {
        a.extend(b);
        a
    };
    vec![
        Tool {
            name: "kovra_projects",
            title: "List Kovra projects",
            desc: "List every project Kovra knows, with its environments (one per set of git worktrees), their status and worktree paths. Use it to find the project/env names to pass to the other tools when cwd is not inside a worktree.",
            method: "projects",
            scoped: false,
            props: vec![],
            read_only: true,
        },
        Tool {
            name: "kovra_status",
            title: "Service status",
            desc: "Show the dev services of the environment you are working in: for each service its status (not_started, starting, running, stopped, crashed, external), readiness, assigned port, URL, PID, exit code and why it stopped or failed. Call this first to learn the ports and URLs instead of guessing them.",
            method: "status",
            scoped: true,
            props: scope_props(),
            read_only: true,
        },
        Tool {
            name: "kovra_start",
            title: "Start services",
            desc: "Start the environment's dev services, or one service, the way Kovra runs them (assigned ports, environment variables, dependencies). By default it waits until they are ready and reports crashes with their error lines. Starting what already runs changes nothing. If Kovra refuses the start (a port held by an outside process, a worktree in use by another environment), the result says why; nothing is forced.",
            method: "start",
            scoped: true,
            props: with(with(scope_props(), vec![service_prop("One service to start: repo/service, the service name, or the repo name. Default: the whole environment.")]), wait_props(true)),
            read_only: false,
        },
        Tool {
            name: "kovra_stop",
            title: "Stop services",
            desc: "Stop the environment's dev services, or one service, and return once they are down. Only processes Kovra started are stopped.",
            method: "stop",
            scoped: true,
            props: with(scope_props(), vec![service_prop("One service to stop: repo/service, the service name, or the repo name. Default: the whole environment.")]),
            read_only: false,
        },
        Tool {
            name: "kovra_restart",
            title: "Restart services",
            desc: "Restart the environment's dev services, or one service, to apply code or configuration changes that need a restart. By default it waits until they are ready and reports crashes with their error lines.",
            method: "restart",
            scoped: true,
            props: with(with(scope_props(), vec![service_prop("One service to restart: repo/service, the service name, or the repo name. Default: the whole environment.")]), wait_props(true)),
            read_only: false,
        },
        Tool {
            name: "kovra_wait",
            title: "Wait until ready",
            desc: "Wait until the environment's services (or one service) are ready. Fails with crashed (and the error lines), not_running (nothing is starting it), or timeout.",
            method: "wait",
            scoped: true,
            props: with(with(scope_props(), vec![service_prop("One service to wait for. Default: every service of the environment.")]), wait_props(false)),
            read_only: true,
        },
        Tool {
            name: "kovra_logs",
            title: "Service logs",
            desc: "Read a service's output (ANSI stripped), by default only its current run. Use errors: true to get just the error lines when something fails. The result includes error_count and, when lines were left out, the path of the full log file.",
            method: "logs",
            scoped: true,
            props: with(
                scope_props(),
                vec![
                    service_prop("The service: repo/service, the service name, or the repo name. Required when the environment has more than one service."),
                    Prop { name: "lines", kind: Kind::Int(1, 5000), desc: "How many of the last lines to return (1-5000). Default 100.", default: Some(json!(100)) },
                    Prop { name: "errors", kind: Kind::Bool, desc: "Only lines classified as errors (with their continuation lines). Default false.", default: Some(json!(false)) },
                    Prop { name: "all_runs", kind: Kind::Bool, desc: "Include earlier runs of the service, not just the current one. Default false.", default: Some(json!(false)) },
                ],
            ),
            read_only: true,
        },
        Tool {
            name: "kovra_env",
            title: "Service configuration",
            desc: "Show what Kovra runs a service with: the command, working directory, port, URL, every environment variable with its source (service settings, links to other services, Kovra, generic), and the links to other services.",
            method: "env",
            scoped: true,
            props: with(scope_props(), vec![service_prop("The service: repo/service, the service name, or the repo name. Required when the environment has more than one service.")]),
            read_only: true,
        },
    ]
}

fn tool_json(t: &Tool) -> Value {
    let mut props = Map::new();
    for p in &t.props {
        let mut o = match p.kind {
            Kind::Str => json!({ "type": "string" }),
            Kind::Bool => json!({ "type": "boolean" }),
            Kind::Int(min, max) => json!({ "type": "integer", "minimum": min, "maximum": max }),
        };
        o["description"] = json!(p.desc);
        if let Some(d) = &p.default {
            o["default"] = d.clone();
        }
        props.insert(p.name.to_string(), o);
    }
    let mut annotations = json!({ "title": t.title, "readOnlyHint": t.read_only, "openWorldHint": false });
    if !t.read_only {
        annotations["destructiveHint"] = json!(false);
        annotations["idempotentHint"] = json!(true);
    }
    json!({
        "name": t.name,
        "title": t.title,
        "description": t.desc,
        "inputSchema": { "type": "object", "properties": props, "additionalProperties": false },
        "annotations": annotations,
    })
}

// ---- JSON-RPC ---------------------------------------------------------------------------------------------------

struct RpcError {
    code: i64,
    message: String,
}

fn rpc_err(code: i64, message: impl Into<String>) -> RpcError {
    RpcError { code, message: message.into() }
}

fn reply_ok(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn reply_err(id: &Value, e: RpcError) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": e.code, "message": e.message } })
}

/// One line from the client, or the reply to one that cannot be read.
fn parse_line(line: &str) -> Result<Option<Value>, String> {
    let line = line.trim();
    if line.is_empty() {
        return Ok(None);
    }
    serde_json::from_str(line).map(Some).map_err(|e| reply_err(&Value::Null, rpc_err(-32700, format!("Parse error: {e}"))).to_string())
}

/// One message from the client → the line to answer with (`None` for notifications, responses and requests that were cancelled).
fn answer(state: &mut State, msg: Value, api: &dyn Api, marks: &[Mark]) -> Option<String> {
    match msg {
        Value::Array(items) => {
            if items.is_empty() {
                return Some(reply_err(&Value::Null, rpc_err(-32600, "Invalid Request: empty batch")).to_string());
            }
            let replies: Vec<Value> = items.into_iter().filter_map(|m| handle_value(state, m, api, marks)).collect();
            (!replies.is_empty()).then(|| Value::Array(replies).to_string())
        }
        m => handle_value(state, m, api, marks).map(|v| v.to_string()),
    }
}

fn handle_value(state: &mut State, msg: Value, api: &dyn Api, marks: &[Mark]) -> Option<Value> {
    let Value::Object(obj) = msg else {
        return Some(reply_err(&Value::Null, rpc_err(-32600, "Invalid Request: not an object")));
    };
    let id = obj.get("id").cloned();
    let Some(method) = obj.get("method").and_then(Value::as_str) else {
        // a response to a request of ours (there are none), or garbage without an id: nothing to answer
        if obj.contains_key("result") || obj.contains_key("error") {
            return None;
        }
        return id.map(|id| reply_err(&id, rpc_err(-32600, "Invalid Request: no method")));
    };
    // a notification (initialized, cancelled, …): never answered
    let id = id?;
    let params = obj.get("params").cloned().unwrap_or(Value::Null);
    let res = match method {
        "initialize" => Ok(initialize(state, &params)),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools().iter().map(tool_json).collect::<Vec<_>>() })),
        "tools/call" => {
            let cancelled = marks.iter().find(|(i, _)| *i == id).map(|(_, c)| c.clone()).unwrap_or_default();
            let res = call_tool(state, &params, api, &cancelled);
            if cancelled.load(Ordering::SeqCst) {
                return None;
            }
            res
        }
        other => Err(rpc_err(-32601, format!("Method not found: {other}"))),
    };
    Some(match res {
        Ok(r) => reply_ok(&id, r),
        Err(e) => reply_err(&id, e),
    })
}

fn initialize(state: &mut State, params: &Value) -> Value {
    let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or("");
    let version = if SUPPORTED_VERSIONS.contains(&asked) { asked } else { FALLBACK_VERSION };
    state.version = Some(version.to_string());
    json!({
        "protocolVersion": version,
        "capabilities": { "tools": { "listChanged": false } },
        "serverInfo": { "name": "kovra", "version": env!("CARGO_PKG_VERSION") },
        "instructions": INSTRUCTIONS,
    })
}

fn call_tool(state: &State, params: &Value, api: &dyn Api, cancelled: &AtomicBool) -> Result<Value, RpcError> {
    let name = params.get("name").and_then(Value::as_str).ok_or_else(|| rpc_err(-32602, "Invalid params: \"name\" must be a string"))?;
    let all = tools();
    let tool = all.iter().find(|t| t.name == name).ok_or_else(|| rpc_err(-32602, format!("Invalid params: unknown tool {name}")))?;
    let empty = Map::new();
    let args = match params.get("arguments") {
        None | Some(Value::Null) => &empty,
        Some(Value::Object(o)) => o,
        Some(_) => return Err(rpc_err(-32602, "Invalid params: \"arguments\" must be an object")),
    };
    for (k, v) in args {
        let p = tool.props.iter().find(|p| p.name == k).ok_or_else(|| rpc_err(-32602, format!("Invalid params: {name} has no argument \"{k}\"")))?;
        let fine = match p.kind {
            Kind::Str => v.is_string(),
            Kind::Bool => v.is_boolean(),
            Kind::Int(min, max) => v.as_i64().is_some_and(|n| (min..=max).contains(&n)),
        };
        if !fine {
            let want = match p.kind {
                Kind::Str => "a string".to_string(),
                Kind::Bool => "a boolean".to_string(),
                Kind::Int(min, max) => format!("an integer from {min} to {max}"),
            };
            return Err(rpc_err(-32602, format!("Invalid params: \"{k}\" must be {want}")));
        }
    }
    let arg_str = |k: &str| args.get(k).and_then(Value::as_str).map(str::to_string);
    let arg_bool = |k: &str, d: bool| args.get(k).and_then(Value::as_bool).unwrap_or(d);
    let arg_int = |k: &str, d: i64| args.get(k).and_then(Value::as_i64).unwrap_or(d);

    let mut p = Map::new();
    if tool.scoped {
        let d = &state.defaults;
        let explicit = ["cwd", "project", "env"].iter().any(|k| args.contains_key(*k));
        let (project, env) = if explicit { (arg_str("project"), arg_str("env")) } else { (d.project.clone(), d.env.clone()) };
        if let Some(v) = project {
            p.insert("project".into(), json!(v));
        }
        if let Some(v) = env {
            p.insert("env".into(), json!(v));
        }
        let cwd = match arg_str("cwd") {
            Some(c) => absolute_from(&d.cwd, &c),
            None => d.cwd.clone(),
        };
        p.insert("cwd".into(), json!(cwd.to_string_lossy()));
        if let Some(s) = arg_str("service") {
            p.insert("service".into(), json!(s));
        }
    }

    let timeout_s = arg_int("timeout_seconds", 120) as u64;
    let outcome = match tool.method {
        "logs" => {
            p.insert("lines".into(), json!(arg_int("lines", 100)));
            p.insert("errors".into(), json!(arg_bool("errors", false)));
            p.insert("all_runs".into(), json!(arg_bool("all_runs", false)));
            api.call("logs", &Value::Object(p), client::DEFAULT_READ_TIMEOUT)
        }
        "wait" => {
            p.insert("timeout_ms".into(), json!(timeout_s * 1000));
            api.call("wait", &Value::Object(p), client::wait_read_timeout(timeout_s))
        }
        "start" | "restart" => {
            let first = api.call(tool.method, &Value::Object(p.clone()), client::DEFAULT_READ_TIMEOUT);
            if first.is_ok() && arg_bool("wait", true) && !cancelled.load(Ordering::SeqCst) {
                p.insert("timeout_ms".into(), json!(timeout_s * 1000));
                api.call("wait", &Value::Object(p), client::wait_read_timeout(timeout_s))
            } else {
                first
            }
        }
        m => api.call(m, &Value::Object(p), client::DEFAULT_READ_TIMEOUT),
    };
    Ok(match outcome {
        Ok(result) => {
            let text = serde_json::to_string_pretty(&result).unwrap_or_default();
            let mut r = json!({ "content": [{ "type": "text", "text": text }] });
            if state.structured() && result.is_object() {
                r["structuredContent"] = result;
            }
            r
        }
        Err(e) => {
            let o = e.to_error_object(state.lang);
            let mut text = format!("{}: {}", o["code"].as_str().unwrap_or(""), o["message"].as_str().unwrap_or(""));
            if let Some(d) = o.get("details") {
                text.push('\n');
                text.push_str(&serde_json::to_string_pretty(d).unwrap_or_default());
            }
            json!({ "content": [{ "type": "text", "text": text }], "isError": true })
        }
    })
}

/// `path`, absolute: relative paths are taken from `base`.
fn absolute_from(base: &Path, path: &str) -> PathBuf {
    let p = Path::new(path);
    let joined = if p.is_absolute() { p.to_path_buf() } else { base.join(p) };
    std::path::absolute(&joined).unwrap_or(joined)
}

/// A tool call that is being worked on: its request id, and whether the client no longer wants the answer.
type Mark = (Value, Arc<AtomicBool>);

#[derive(Default)]
struct Calls(Mutex<Vec<Mark>>);

impl Calls {
    fn locked(&self) -> std::sync::MutexGuard<'_, Vec<Mark>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn begin(&self, id: &Value) -> Mark {
        let mark = (id.clone(), Arc::default());
        self.locked().push(mark.clone());
        mark
    }

    fn done(&self, mark: &Mark) {
        self.locked().retain(|(_, c)| !Arc::ptr_eq(c, &mark.1));
    }

    /// `notifications/cancelled`: the answer is dropped, and nobody waits for the call any more.
    fn cancel(&self, id: &Value) {
        self.locked().retain(|(i, c)| {
            if i == id {
                c.store(true, Ordering::SeqCst);
            }
            i != id
        });
    }
}

/// The ids of the tool calls in a message (a batch may have several).
fn tool_calls(msg: &Value) -> Vec<&Value> {
    let one = std::slice::from_ref(msg);
    let items = msg.as_array().map_or(one, Vec::as_slice);
    items.iter().filter(|m| m.get("method").and_then(Value::as_str) == Some("tools/call")).filter_map(|m| m.get("id")).collect()
}

/// How long calls that are still running may finish after the client closed stdin (`printf ... | kovra mcp`).
const LAST_CALLS: Duration = Duration::from_secs(3);

/// Serve stdin until it ends. Returns the exit code.
///
/// Every message with a tool call is answered on a thread of its own: a call can wait for minutes, and meanwhile the client may ping,
/// cancel it or make other calls. Everything else is answered here, in order.
pub fn run(defaults: Defaults, lang: Lang, api: Arc<dyn Api + Send + Sync>) -> i32 {
    let mut state = State::new(defaults, lang);
    let calls = Arc::new(Calls::default());
    // one whole line at a time; `false`: the client is gone
    let out = Arc::new(Mutex::new(std::io::stdout()));
    let send = move |reply: &str| -> bool {
        let mut line = Vec::with_capacity(reply.len() + 1);
        line.extend_from_slice(reply.as_bytes());
        line.push(b'\n');
        let mut o = out.lock().unwrap_or_else(|e| e.into_inner());
        o.write_all(&line).and_then(|_| o.flush()).is_ok()
    };
    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match input.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {}
            Err(e) => {
                eprintln!("kovra mcp: stdin: {e}");
                return 1;
            }
        }
        let msg = match parse_line(&String::from_utf8_lossy(&buf)) {
            Ok(Some(m)) => m,
            Ok(None) => continue,
            Err(reply) => {
                if !send(&reply) {
                    return 0;
                }
                continue;
            }
        };
        if msg.get("method").and_then(Value::as_str) == Some("notifications/cancelled") {
            if let Some(id) = msg.pointer("/params/requestId") {
                calls.cancel(id);
            }
            continue;
        }
        let ids: Vec<Value> = tool_calls(&msg).into_iter().cloned().collect();
        if ids.is_empty() {
            if answer(&mut state, msg, &*api, &[]).is_some_and(|r| !send(&r)) {
                return 0;
            }
            continue;
        }
        // (known before the next line is read: that may be the cancellation)
        let marks: Vec<Mark> = ids.iter().map(|id| calls.begin(id)).collect();
        let (mut state, api, calls, send) = (state.clone(), api.clone(), calls.clone(), send.clone());
        std::thread::spawn(move || {
            let reply = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| answer(&mut state, msg, &*api, &marks)));
            let reply = reply.unwrap_or_else(|_| Some(reply_err(&ids[0], rpc_err(-32603, "Internal error")).to_string()));
            if let Some(r) = reply {
                send(&r);
            }
            // (only now: the process may end as soon as no call is left)
            marks.iter().for_each(|m| calls.done(m));
        });
    }
    let end = Instant::now() + LAST_CALLS;
    while !calls.locked().is_empty() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(20));
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// Answers every method from a table, and records the calls.
    struct FakeApi {
        answers: Vec<(&'static str, Result<Value, CallError>)>,
        calls: RefCell<Vec<(String, Value, Duration)>>,
    }

    impl FakeApi {
        fn new(answers: Vec<(&'static str, Result<Value, CallError>)>) -> FakeApi {
            FakeApi { answers, calls: RefCell::new(Vec::new()) }
        }
    }

    impl Api for FakeApi {
        fn call(&self, method: &str, params: &Value, read_timeout: Duration) -> Result<Value, CallError> {
            self.calls.borrow_mut().push((method.to_string(), params.clone(), read_timeout));
            self.answers.iter().find(|(m, _)| *m == method).map(|(_, r)| r.clone()).unwrap_or_else(|| Err(CallError::NotRunning("no answer".into())))
        }
    }

    fn handle_message(state: &mut State, line: &str, api: &dyn Api) -> Option<String> {
        match parse_line(line) {
            Ok(m) => answer(state, m?, api, &[]),
            Err(reply) => Some(reply),
        }
    }

    fn cwd() -> PathBuf {
        std::path::absolute(if cfg!(windows) { "C:\\work\\shop-feature-login" } else { "/work/shop-feature-login" }).unwrap()
    }

    fn state() -> State {
        State::new(Defaults { cwd: cwd(), project: None, env: None }, Lang::En)
    }

    fn send(state: &mut State, api: &FakeApi, msg: Value) -> Value {
        let r = handle_message(state, &msg.to_string(), api).expect("a reply");
        assert!(!r.contains('\n'), "one line");
        serde_json::from_str(&r).unwrap()
    }

    fn init(state: &mut State, api: &FakeApi, version: &str) -> Value {
        send(state, api, json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": version, "capabilities": {}, "clientInfo": { "name": "t", "version": "0" } } }))
    }

    #[test]
    fn initialize_negotiates_the_version() {
        let api = FakeApi::new(vec![]);
        for v in SUPPORTED_VERSIONS {
            let mut s = state();
            let r = init(&mut s, &api, v);
            assert_eq!(r["id"], 1);
            assert_eq!(r["result"]["protocolVersion"], *v);
        }
        let mut s = state();
        let r = init(&mut s, &api, "1999-01-01");
        assert_eq!(r["result"]["protocolVersion"], FALLBACK_VERSION);
        assert_eq!(r["result"]["capabilities"], json!({ "tools": { "listChanged": false } }));
        assert_eq!(r["result"]["serverInfo"], json!({ "name": "kovra", "version": env!("CARGO_PKG_VERSION") }));
        let instr = r["result"]["instructions"].as_str().unwrap();
        assert!(instr.contains("kovra_status") && instr.contains("kovra_logs") && instr.contains("kovra_env") && instr.contains("kovra_restart"));
        let sentences = instr.matches(". ").count() + 1;
        assert!((3..=5).contains(&sentences), "{sentences}");
        assert!(api.calls.borrow().is_empty());
    }

    #[test]
    fn notifications_and_responses_get_no_reply() {
        let api = FakeApi::new(vec![]);
        let mut s = state();
        assert_eq!(handle_message(&mut s, r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#, &api), None);
        assert_eq!(handle_message(&mut s, r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":3}}"#, &api), None);
        assert_eq!(handle_message(&mut s, r#"{"jsonrpc":"2.0","method":"tools/call","params":{"name":"kovra_status"}}"#, &api), None);
        assert_eq!(handle_message(&mut s, r#"{"jsonrpc":"2.0","id":9,"result":{}}"#, &api), None);
        assert_eq!(handle_message(&mut s, "", &api), None);
        assert_eq!(handle_message(&mut s, "  \r", &api), None);
    }

    #[test]
    fn protocol_errors() {
        let api = FakeApi::new(vec![]);
        let mut s = state();
        let r: Value = serde_json::from_str(&handle_message(&mut s, "{not json", &api).unwrap()).unwrap();
        assert_eq!(r["error"]["code"], -32700);
        assert_eq!(r["id"], Value::Null);
        assert_eq!(r["jsonrpc"], "2.0");
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": "a", "method": "resources/list" }));
        assert_eq!(r["error"]["code"], -32601);
        assert_eq!(r["id"], "a");
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "kovra_nope" } }));
        assert_eq!(r["error"]["code"], -32602);
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "kovra_logs", "arguments": { "lines": "ten" } } }));
        assert_eq!(r["error"]["code"], -32602);
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": { "name": "kovra_logs", "arguments": { "lines": 0 } } }));
        assert_eq!(r["error"]["code"], -32602);
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": { "name": "kovra_start", "arguments": { "wait": "yes" } } }));
        assert_eq!(r["error"]["code"], -32602);
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": { "name": "kovra_status", "arguments": { "verbose": true } } }));
        assert_eq!(r["error"]["code"], -32602);
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": { "name": "kovra_projects", "arguments": { "cwd": "/x" } } }));
        assert_eq!(r["error"]["code"], -32602);
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": { "arguments": {} } }));
        assert_eq!(r["error"]["code"], -32602);
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": { "name": "kovra_status", "arguments": [1] } }));
        assert_eq!(r["error"]["code"], -32602);
        let r = send(&mut s, &api, json!([1]));
        assert_eq!(r[0]["error"]["code"], -32600);
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 10, "method": "ping" }));
        assert_eq!(r["result"], json!({}));
        assert!(api.calls.borrow().is_empty(), "invalid calls reach no API");
    }

    #[test]
    fn tools_list_has_every_tool_with_a_closed_schema_and_annotations() {
        let api = FakeApi::new(vec![]);
        let mut s = state();
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }));
        let tools = r["result"]["tools"].as_array().unwrap();
        let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["kovra_projects", "kovra_status", "kovra_start", "kovra_stop", "kovra_restart", "kovra_wait", "kovra_logs", "kovra_env"]);
        for t in tools {
            let name = t["name"].as_str().unwrap();
            assert!(t["description"].as_str().unwrap().len() > 40, "{name}");
            let schema = &t["inputSchema"];
            assert_eq!(schema["type"], "object");
            assert_eq!(schema["additionalProperties"], false);
            assert!(schema["properties"].is_object());
            let props = schema["properties"].as_object().unwrap();
            if name != "kovra_projects" {
                for k in ["cwd", "project", "env"] {
                    assert_eq!(props[k]["type"], "string", "{name}.{k}");
                }
            } else {
                assert!(props.is_empty());
            }
            let a = &t["annotations"];
            assert_eq!(a["openWorldHint"], false);
            let writes = matches!(name, "kovra_start" | "kovra_stop" | "kovra_restart");
            assert_eq!(a["readOnlyHint"], !writes, "{name}");
            if writes {
                assert_eq!(a["destructiveHint"], false);
                assert_eq!(a["idempotentHint"], true);
            }
        }
        let start = &tools[2]["inputSchema"]["properties"];
        assert_eq!(start["wait"], json!({ "type": "boolean", "description": start["wait"]["description"], "default": true }));
        assert_eq!(start["timeout_seconds"]["minimum"], 1);
        assert_eq!(start["timeout_seconds"]["maximum"], 600);
        assert_eq!(start["timeout_seconds"]["default"], 120);
        let logs = &tools[6]["inputSchema"]["properties"];
        assert_eq!((logs["lines"]["minimum"].clone(), logs["lines"]["maximum"].clone(), logs["lines"]["default"].clone()), (json!(1), json!(5000), json!(100)));
        assert_eq!(logs["errors"]["default"], false);
        assert_eq!(logs["all_runs"]["default"], false);
        assert!(tools[5]["inputSchema"]["properties"].get("wait").is_none());
    }

    fn status_result() -> Value {
        json!({ "project": { "id": "p", "name": "Shop" }, "environment": { "id": "e", "name": "main", "is_main": true, "status": "running" }, "services": [] })
    }

    #[test]
    fn tools_call_success_returns_text_and_structured_content() {
        let api = FakeApi::new(vec![("status", Ok(status_result()))]);
        let mut s = state();
        init(&mut s, &api, "2025-06-18");
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "kovra_status", "arguments": {} } }));
        let res = &r["result"];
        assert_eq!(res["content"][0]["type"], "text");
        assert_eq!(serde_json::from_str::<Value>(res["content"][0]["text"].as_str().unwrap()).unwrap(), status_result());
        assert!(res["content"][0]["text"].as_str().unwrap().contains("\n  "), "pretty");
        assert_eq!(res["structuredContent"], status_result());
        assert!(res.get("isError").is_none());
        let calls = api.calls.borrow();
        assert_eq!(calls[0].0, "status");
        assert_eq!(calls[0].1, json!({ "cwd": cwd().to_string_lossy() }));

        // an older protocol has no structuredContent
        let api = FakeApi::new(vec![("status", Ok(status_result()))]);
        let mut s = state();
        init(&mut s, &api, "2025-03-26");
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "kovra_status" } }));
        assert!(r["result"].get("structuredContent").is_none());
    }

    #[test]
    fn tools_map_to_api_calls_with_defaults() {
        let api = FakeApi::new(vec![("start", Ok(status_result())), ("restart", Ok(status_result())), ("wait", Ok(status_result())), ("logs", Ok(json!({ "lines": [] }))), ("projects", Ok(json!({ "projects": [] })))]);
        let mut s = State::new(Defaults { cwd: cwd(), project: Some("Shop".into()), env: None }, Lang::En);
        init(&mut s, &api, "2025-11-25");
        let call = |s: &mut State, name: &str, args: Value| send(s, &api, json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": { "name": name, "arguments": args } }));
        call(&mut s, "kovra_start", json!({ "service": "web" }));
        call(&mut s, "kovra_restart", json!({ "wait": false, "env": "feature-login" }));
        call(&mut s, "kovra_wait", json!({ "timeout_seconds": 5 }));
        call(&mut s, "kovra_logs", json!({ "errors": true }));
        call(&mut s, "kovra_projects", json!({}));
        let calls = api.calls.borrow();
        let c = cwd().to_string_lossy().to_string();
        let got: Vec<(&str, &Value, u64)> = calls.iter().map(|(m, p, t)| (m.as_str(), p, t.as_secs())).collect();
        assert_eq!(
            got,
            vec![
                ("start", &json!({ "project": "Shop", "cwd": c, "service": "web" }), 60),
                ("wait", &json!({ "project": "Shop", "cwd": c, "service": "web", "timeout_ms": 120000 }), 135),
                // explicit scope arguments replace the command line's
                ("restart", &json!({ "env": "feature-login", "cwd": c }), 60),
                ("wait", &json!({ "project": "Shop", "cwd": c, "timeout_ms": 5000 }), 20),
                ("logs", &json!({ "project": "Shop", "cwd": c, "lines": 100, "errors": true, "all_runs": false }), 60),
                ("projects", &json!({}), 60),
            ]
        );
    }

    #[test]
    fn api_errors_and_not_running_are_tool_errors() {
        let details = json!({ "services": [] });
        let api = FakeApi::new(vec![
            ("start", Ok(status_result())),
            ("wait", Err(CallError::Api { code: "timeout".into(), message: "Not ready after 120 s".into(), details: Some(details.clone()) })),
        ]);
        let mut s = state();
        init(&mut s, &api, "2025-06-18");
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "kovra_start" } }));
        assert!(r.get("error").is_none(), "a tool error, not a JSON-RPC error");
        assert_eq!(r["result"]["isError"], true);
        let text = r["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.starts_with("timeout: Not ready after 120 s\n"), "{text}");
        assert_eq!(serde_json::from_str::<Value>(text.split_once('\n').unwrap().1).unwrap(), details);

        // not running: the second call of a long-lived server reads the discovery file again (HomeApi), here: fails
        let r = send(&mut s, &api, json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": { "name": "kovra_env", "arguments": { "cwd": "sub" } } }));
        assert_eq!(r["result"]["isError"], true);
        assert_eq!(r["result"]["content"][0]["text"], format!("not_running_app: {}", client::not_running_message(Lang::En)));
        // a relative cwd is taken from the server's directory
        let last = api.calls.borrow().last().unwrap().1.clone();
        assert_eq!(last["cwd"], json!(cwd().join("sub").to_string_lossy()));
    }

    #[test]
    fn home_api_reads_the_discovery_file_on_every_call() {
        let home = tempfile::tempdir().unwrap();
        let api = HomeApi { home: home.path().to_path_buf() };
        assert!(matches!(api.call("ping", &json!({}), Duration::from_secs(5)), Err(CallError::NotRunning(_))));
        let (port, h) = crate::client::tests::fake_server(Some(r#"{"ok":true,"result":{"api":1}}"#.into()));
        std::fs::write(home.path().join("agent-api.json"), format!(r#"{{"api":1,"port":{port},"token":"t","pid":1}}"#)).unwrap();
        assert_eq!(api.call("ping", &json!({}), Duration::from_secs(5)).unwrap(), json!({ "api": 1 }));
        h.join().unwrap();
    }
}
