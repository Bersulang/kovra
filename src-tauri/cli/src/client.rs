//! The client side of the local API (`PROTOCOL.md`): the discovery file, one request line, one response line.

use crate::lang::Lang;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
/// Every call but `wait`: a `stop` can take ~20 s per service.
pub const DEFAULT_READ_TIMEOUT: Duration = Duration::from_secs(60);
/// What a `wait` may take beyond its own timeout.
pub const WAIT_SLACK: Duration = Duration::from_secs(15);

/// The read timeout for a `wait` of `timeout_secs`.
pub fn wait_read_timeout(timeout_secs: u64) -> Duration {
    Duration::from_secs(timeout_secs) + WAIT_SLACK
}

/// `KOVRA_HOME`, else `~/.kovra`.
pub fn home_dir() -> PathBuf {
    if let Some(h) = std::env::var_os("KOVRA_HOME").filter(|h| !h.is_empty()) {
        return PathBuf::from(h);
    }
    let user = if cfg!(windows) { std::env::var_os("USERPROFILE") } else { std::env::var_os("HOME") };
    let user = user.filter(|h| !h.is_empty()).or_else(|| std::env::var_os("HOME")).unwrap_or_else(|| ".".into());
    PathBuf::from(user).join(".kovra")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Discovery {
    pub port: u16,
    pub token: String,
    pub pid: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CallError {
    /// Kovra is not running: no discovery file, or nothing answers on its port. The text says which (English, for
    /// diagnostics); the message shown is [`not_running_message`].
    NotRunning(String),
    /// The app answered with an error.
    Api { code: String, message: String, details: Option<Value> },
    /// The answer was missing or not what the protocol says.
    Protocol(String),
}

/// The code `--json` and MCP use for "Kovra is not running".
pub const NOT_RUNNING_CODE: &str = "not_running_app";
/// The code `--json` and MCP use for a broken answer.
pub const BAD_RESPONSE_CODE: &str = "bad_response";

pub fn not_running_message(lang: Lang) -> &'static str {
    lang.t("Kovra 没有运行。请先打开 Kovra 应用，再试一次。", "Kovra is not running. Open the Kovra app, then try again.")
}

pub fn bad_response_message(lang: Lang, why: &str) -> String {
    if lang.is_en() { format!("Kovra gave no usable answer: {why}") } else { format!("Kovra 没有给出可用的回答：{why}") }
}

impl CallError {
    /// The CLI exit code (`PROTOCOL.md`).
    pub fn exit_code(&self) -> i32 {
        match self {
            CallError::NotRunning(_) => 3,
            CallError::Protocol(_) => 1,
            CallError::Api { code, .. } => exit_code_for(code),
        }
    }

    /// `{ code, message, details? }` as `--json` and MCP print it.
    pub fn to_error_object(&self, lang: Lang) -> Value {
        match self {
            CallError::NotRunning(_) => json!({ "code": NOT_RUNNING_CODE, "message": not_running_message(lang) }),
            CallError::Protocol(why) => json!({ "code": BAD_RESPONSE_CODE, "message": bad_response_message(lang, why) }),
            CallError::Api { code, message, details } => {
                let mut o = json!({ "code": code, "message": message });
                if let Some(d) = details {
                    o["details"] = d.clone();
                }
                o
            }
        }
    }
}

/// The exit code of an API error code.
pub fn exit_code_for(code: &str) -> i32 {
    match code {
        "bad_request" | "no_environment" | "not_found" | "ambiguous" => 2,
        "timeout" => 4,
        _ => 1,
    }
}

/// Read `<home>/agent-api.json`.
pub fn read_discovery(home: &Path) -> Result<Discovery, CallError> {
    let file = home.join("agent-api.json");
    let text = std::fs::read_to_string(&file).map_err(|e| CallError::NotRunning(format!("{}: {e}", file.display())))?;
    let v: Value = serde_json::from_str(&text).map_err(|e| CallError::NotRunning(format!("{}: {e}", file.display())))?;
    let api = v.get("api").and_then(Value::as_u64);
    if api != Some(1) {
        return Err(CallError::Protocol(format!("{} names API version {}, this kovra speaks 1", file.display(), v.get("api").unwrap_or(&Value::Null))));
    }
    let port = v.get("port").and_then(Value::as_u64).filter(|p| (1..=65535).contains(p));
    let token = v.get("token").and_then(Value::as_str);
    match (port, token) {
        (Some(port), Some(token)) => Ok(Discovery { port: port as u16, token: token.to_string(), pid: v.get("pid").and_then(Value::as_u64) }),
        _ => Err(CallError::NotRunning(format!("{}: no port or token", file.display()))),
    }
}

/// The request line, without the newline.
pub fn request_line(token: &str, method: &str, params: &Value) -> String {
    json!({ "v": 1, "token": token, "method": method, "params": params }).to_string()
}

/// One request to the app the discovery file names.
pub fn request(disc: &Discovery, method: &str, params: &Value, read_timeout: Duration) -> Result<Value, CallError> {
    let addr = SocketAddr::from(([127, 0, 0, 1], disc.port));
    let stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT).map_err(|e| CallError::NotRunning(format!("connect to {addr}: {e}")))?;
    let _ = stream.set_nodelay(true);
    stream.set_read_timeout(Some(read_timeout)).map_err(|e| CallError::Protocol(e.to_string()))?;
    stream.set_write_timeout(Some(CONNECT_TIMEOUT.max(Duration::from_secs(10)))).map_err(|e| CallError::Protocol(e.to_string()))?;

    let mut line = request_line(&disc.token, method, params);
    line.push('\n');
    (&stream).write_all(line.as_bytes()).map_err(|e| match e.kind() {
        // the app went away between the connect and the write
        std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted | std::io::ErrorKind::BrokenPipe => CallError::NotRunning(format!("write: {e}")),
        _ => CallError::Protocol(format!("write: {e}")),
    })?;
    let _ = (&stream).flush();

    let mut reply = Vec::new();
    let mut reader = BufReader::new(&stream);
    match reader.read_until(b'\n', &mut reply) {
        Ok(_) => {}
        Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
            return Err(CallError::Protocol(format!("no answer within {} s", read_timeout.as_secs())));
        }
        Err(e) => return Err(CallError::Protocol(format!("read: {e}"))),
    }
    if reply.iter().all(u8::is_ascii_whitespace) {
        return Err(CallError::Protocol("the connection closed without an answer".into()));
    }
    parse_response(&reply)
}

/// `{ok: true, result}` → the result; `{ok: false, error}` → [`CallError::Api`].
pub fn parse_response(bytes: &[u8]) -> Result<Value, CallError> {
    let v: Value = serde_json::from_slice(bytes).map_err(|e| CallError::Protocol(format!("not JSON: {e}")))?;
    match v.get("ok").and_then(Value::as_bool) {
        Some(true) => Ok(v.get("result").cloned().unwrap_or(Value::Null)),
        Some(false) => {
            let err = v.get("error").cloned().unwrap_or(Value::Null);
            let code = err.get("code").and_then(Value::as_str).unwrap_or("internal").to_string();
            let message = err.get("message").and_then(Value::as_str).unwrap_or_default().to_string();
            let details = err.get("details").filter(|d| !d.is_null()).cloned();
            Err(CallError::Api { code, message, details })
        }
        None => Err(CallError::Protocol("the answer has no \"ok\"".into())),
    }
}

/// A fresh discovery-file read, then one request.
pub fn call(home: &Path, method: &str, params: &Value, read_timeout: Duration) -> Result<Value, CallError> {
    let disc = read_discovery(home)?;
    request(&disc, method, params, read_timeout)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpListener;
    use std::thread;

    /// A one-connection fake server: hands the request line it got to the test and writes `reply` (unless `None`:
    /// then it closes without answering).
    pub fn fake_server(reply: Option<String>) -> (u16, thread::JoinHandle<String>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let h = thread::spawn(move || {
            let (s, _) = l.accept().unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let mut line = String::new();
            r.read_line(&mut line).unwrap();
            if let Some(reply) = reply {
                (&s).write_all(reply.as_bytes()).unwrap();
                (&s).write_all(b"\n").unwrap();
            }
            drop(s);
            line
        });
        (port, h)
    }

    fn write_discovery(home: &Path, port: u16) {
        std::fs::write(home.join("agent-api.json"), format!(r#"{{ "api": 1, "port": {port}, "token": "{}", "pid": 4242, "app_version": "1.2.0" }}"#, "ab".repeat(32))).unwrap();
    }

    #[test]
    fn the_request_is_one_exact_line_and_the_result_comes_back() {
        let home = tempfile::tempdir().unwrap();
        let (port, h) = fake_server(Some(r#"{"ok":true,"result":{"services":[]}}"#.into()));
        write_discovery(home.path(), port);
        let cwd = if cfg!(windows) { "C:\\work\\shop-feature-login" } else { "/work/shop-feature-login" };
        let params = json!({ "project": "Shop", "cwd": cwd });
        let got = call(home.path(), "status", &params, DEFAULT_READ_TIMEOUT).unwrap();
        assert_eq!(got, json!({ "services": [] }));
        let line = h.join().unwrap();
        let want = format!(r#"{{"v":1,"token":"{}","method":"status","params":{{"project":"Shop","cwd":{}}}}}"#, "ab".repeat(32), serde_json::to_string(cwd).unwrap());
        assert_eq!(line, format!("{want}\n"));
        let v: Value = serde_json::from_str(&line).unwrap();
        assert!(Path::new(v["params"]["cwd"].as_str().unwrap()).is_absolute());
    }

    #[test]
    fn an_api_error_carries_code_message_details_and_exit_code() {
        let home = tempfile::tempdir().unwrap();
        let (port, h) = fake_server(Some(r#"{"ok":false,"error":{"code":"ambiguous","message":"两个","details":{"kind":"service","name":"web","candidates":["web/a","web/b"]}}}"#.into()));
        write_discovery(home.path(), port);
        let e = call(home.path(), "logs", &json!({}), DEFAULT_READ_TIMEOUT).unwrap_err();
        h.join().unwrap();
        assert_eq!(e.exit_code(), 2);
        let CallError::Api { code, message, details } = &e else { panic!("{e:?}") };
        assert_eq!((code.as_str(), message.as_str()), ("ambiguous", "两个"));
        assert_eq!(details.as_ref().unwrap()["candidates"][1], "web/b");
        assert_eq!(e.to_error_object(Lang::En)["details"]["kind"], "service");
    }

    #[test]
    fn a_server_that_closes_without_answering_is_an_error_not_a_hang() {
        let home = tempfile::tempdir().unwrap();
        let (port, h) = fake_server(None);
        write_discovery(home.path(), port);
        let e = call(home.path(), "status", &json!({}), Duration::from_secs(5)).unwrap_err();
        h.join().unwrap();
        assert!(matches!(e, CallError::Protocol(_)), "{e:?}");
        assert_eq!(e.exit_code(), 1);
    }

    #[test]
    fn garbage_is_a_protocol_error() {
        assert!(matches!(parse_response(b"HTTP/1.1 400 Bad Request\r\n"), Err(CallError::Protocol(_))));
        assert!(matches!(parse_response(b"{\"result\":1}"), Err(CallError::Protocol(_))));
        assert_eq!(parse_response(b"{\"ok\":true,\"result\":{\"a\":1}}\n").unwrap(), json!({"a": 1}));
    }

    #[test]
    fn a_slow_server_hits_the_read_timeout() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let h = thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf);
            thread::sleep(Duration::from_millis(2500));
        });
        let disc = Discovery { port, token: "t".into(), pid: None };
        let e = request(&disc, "status", &json!({}), Duration::from_secs(1)).unwrap_err();
        assert!(matches!(e, CallError::Protocol(_)), "{e:?}");
        h.join().unwrap();
    }

    #[test]
    fn a_refused_connection_or_no_file_means_not_running() {
        let home = tempfile::tempdir().unwrap();
        // no discovery file
        let e = call(home.path(), "status", &json!({}), DEFAULT_READ_TIMEOUT).unwrap_err();
        assert!(matches!(e, CallError::NotRunning(_)), "{e:?}");
        assert_eq!(e.exit_code(), 3);
        assert_eq!(e.to_error_object(Lang::En)["code"], NOT_RUNNING_CODE);
        // a stale file: the port is closed
        let port = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        write_discovery(home.path(), port);
        let e = call(home.path(), "status", &json!({}), DEFAULT_READ_TIMEOUT).unwrap_err();
        assert!(matches!(e, CallError::NotRunning(_)), "{e:?}");
        assert_eq!(e.exit_code(), 3);
        // a broken file
        std::fs::write(home.path().join("agent-api.json"), "{").unwrap();
        assert!(matches!(read_discovery(home.path()), Err(CallError::NotRunning(_))));
    }

    #[test]
    fn exit_codes_follow_the_contract() {
        for (code, exit) in [
            ("unauthorized", 1),
            ("bad_request", 2),
            ("no_environment", 2),
            ("not_found", 2),
            ("ambiguous", 2),
            ("blocked", 1),
            ("crashed", 1),
            ("not_running", 1),
            ("timeout", 4),
            ("failed", 1),
            ("internal", 1),
            ("something_new", 1),
        ] {
            assert_eq!(exit_code_for(code), exit, "{code}");
        }
    }
}
