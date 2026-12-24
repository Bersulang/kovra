//! `kovra`: the command line of the running Kovra app (status, start/stop, logs, env) and an MCP server for AI coding
//! agents. It talks to the app over the local API described in `PROTOCOL.md`.
//!
//! Exit codes: 0 success, 1 failure, 2 usage / not found / ambiguous / no environment, 3 Kovra is not running,
//! 4 `wait` timed out.

mod args;
mod client;
mod help;
mod lang;
mod mcp;
mod output;
mod winpath;

use args::{ArgError, Cli, Command, Global};
use client::CallError;
use lang::Lang;
use serde_json::{Map, Value, json};
use std::io::Write;
use std::path::{Path, PathBuf};

fn main() {
    let code = run();
    std::process::exit(code);
}

/// Print to stdout, ignoring a closed pipe (`kovra logs | head`).
fn out(text: &str) {
    let stdout = std::io::stdout();
    let mut o = stdout.lock();
    let _ = o.write_all(text.as_bytes());
    if !text.ends_with('\n') {
        let _ = o.write_all(b"\n");
    }
    let _ = o.flush();
}

fn err(text: &str) {
    let stderr = std::io::stderr();
    let mut e = stderr.lock();
    let _ = e.write_all(text.as_bytes());
    if !text.ends_with('\n') {
        let _ = e.write_all(b"\n");
    }
}

fn run() -> i32 {
    let argv: Vec<String> = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
    let home = client::home_dir();
    let lang = lang::detect(&home);
    let cli = match args::parse(&argv) {
        Ok(c) => c,
        Err(ArgError::NoCommand) => {
            err(help::short(lang));
            return 2;
        }
        Err(e) => {
            err(&format!("kovra: {}\n{}", e.message(lang), lang.t("运行 kovra --help 查看用法。", "Run kovra --help for usage.")));
            return 2;
        }
    };
    match &cli.command {
        Command::Version => {
            out(&format!("kovra {}", env!("CARGO_PKG_VERSION")));
            0
        }
        Command::Help(None) => {
            out(help::full(lang));
            0
        }
        Command::Help(Some(c)) => {
            out(&help::command(c, lang));
            0
        }
        Command::Path(op, dir) => path_command(*op, dir.as_deref(), lang),
        Command::Mcp => {
            let cwd = match resolve_cwd(cli.global.cwd.as_deref()) {
                Ok(c) => c,
                Err(e) => {
                    err(&format!("kovra mcp: {e}"));
                    return 1;
                }
            };
            let defaults = mcp::Defaults { cwd, project: cli.global.project.clone(), env: cli.global.env.clone() };
            mcp::run(defaults, lang, std::sync::Arc::new(mcp::HomeApi { home }))
        }
        _ => api_command(&cli, &home, lang),
    }
}

#[cfg(windows)]
fn path_command(op: args::PathOp, dir: Option<&str>, _lang: Lang) -> i32 {
    winpath::run(op, dir)
}

#[cfg(not(windows))]
fn path_command(_op: args::PathOp, _dir: Option<&str>, lang: Lang) -> i32 {
    err(lang.t("kovra __path 只在 Windows 上可用。", "kovra __path only works on Windows."));
    2
}

/// The directory as an absolute path: `--cwd` (relative to the current directory), or the current directory.
fn resolve_cwd(given: Option<&str>) -> Result<PathBuf, String> {
    let here = std::env::current_dir().map_err(|e| e.to_string())?;
    let p = match given {
        Some(c) => std::path::absolute(here.join(c)).map_err(|e| e.to_string())?,
        None => here,
    };
    Ok(plain(p))
}

/// Without the `\\?\` prefix Windows sometimes adds (the app compares plain paths).
fn plain(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    p
}

/// `project` / `env` when given, and always `cwd`.
fn scope_params(g: &Global, cwd: &Path, service: Option<&str>) -> Map<String, Value> {
    let mut p = Map::new();
    if let Some(v) = &g.project {
        p.insert("project".into(), json!(v));
    }
    if let Some(v) = &g.env {
        p.insert("env".into(), json!(v));
    }
    p.insert("cwd".into(), json!(cwd.to_string_lossy()));
    if let Some(s) = service {
        p.insert("service".into(), json!(s));
    }
    p
}

fn api_command(cli: &Cli, home: &Path, lang: Lang) -> i32 {
    let g = &cli.global;
    let cwd = match resolve_cwd(g.cwd.as_deref()) {
        Ok(c) => c,
        Err(e) => {
            err(&format!("kovra: {e}"));
            return 1;
        }
    };
    let call = |method: &str, params: Map<String, Value>, timeout| client::call(home, method, &Value::Object(params), timeout);
    let default_timeout = client::DEFAULT_READ_TIMEOUT;

    // the call(s), then the human form of a success
    let (outcome, human): (Result<Value, CallError>, HumanForm) = match &cli.command {
        Command::Status => (call("status", scope_params(g, &cwd, None), default_timeout), |r, _, l| Human::Out(output::status_table(r, l))),
        Command::Projects => (call("projects", Map::new(), default_timeout), |r, _, l| Human::Out(output::projects(r, l))),
        Command::Start { service, wait } | Command::Restart { service, wait } => {
            let method = if matches!(cli.command, Command::Start { .. }) { "start" } else { "restart" };
            let first = call(method, scope_params(g, &cwd, service.as_deref()), default_timeout);
            match (first, wait) {
                (Ok(_), Some(secs)) => {
                    let mut p = scope_params(g, &cwd, service.as_deref());
                    p.insert("timeout_ms".into(), json!(secs * 1000));
                    (call("wait", p, client::wait_read_timeout(*secs)), |r, _, l| Human::Out(output::status_table(r, l)))
                }
                (first, _) => (first, |r, c, l| Human::Out(output::changed(r, service_of(c), l))),
            }
        }
        Command::Stop { service } => (call("stop", scope_params(g, &cwd, service.as_deref()), default_timeout), |r, c, l| Human::Out(output::changed(r, service_of(c), l))),
        Command::Wait { service, timeout } => {
            let mut p = scope_params(g, &cwd, service.as_deref());
            p.insert("timeout_ms".into(), json!(timeout * 1000));
            (call("wait", p, client::wait_read_timeout(*timeout)), |r, _, l| Human::Out(output::status_table(r, l)))
        }
        Command::Logs { service, lines, errors, all_runs } => {
            let mut p = scope_params(g, &cwd, service.as_deref());
            p.insert("lines".into(), json!(lines));
            p.insert("errors".into(), json!(errors));
            p.insert("all_runs".into(), json!(all_runs));
            (call("logs", p, default_timeout), logs_human)
        }
        Command::Env { service } => (call("env", scope_params(g, &cwd, service.as_deref()), default_timeout), |r, _, l| Human::Out(output::env_config(r, l))),
        Command::Mcp | Command::Version | Command::Help(_) | Command::Path(..) => unreachable!("handled in run"),
    };

    match outcome {
        Ok(result) => {
            if g.json {
                out(&serde_json::to_string_pretty(&result).unwrap_or_default());
            } else {
                match human(&result, cli, lang) {
                    Human::Out(text) => out(&text),
                    Human::Logs { lines, note } => {
                        if !lines.is_empty() {
                            out(&lines);
                        }
                        if let Some(n) = note {
                            err(&n);
                        }
                    }
                }
            }
            0
        }
        Err(e) => {
            if g.json {
                out(&serde_json::to_string_pretty(&json!({ "ok": false, "error": e.to_error_object(lang) })).unwrap_or_default());
            } else {
                err(&output::error_text(&e, lang));
            }
            e.exit_code()
        }
    }
}

/// How a successful result reads without `--json`.
type HumanForm = fn(&Value, &Cli, Lang) -> Human;

enum Human {
    Out(String),
    /// Log lines to stdout, a note to stderr.
    Logs { lines: String, note: Option<String> },
}

fn service_of(cli: &Cli) -> Option<&str> {
    match &cli.command {
        Command::Start { service, .. } | Command::Stop { service } | Command::Restart { service, .. } => service.as_deref(),
        _ => None,
    }
}

fn logs_human(r: &Value, cli: &Cli, lang: Lang) -> Human {
    let lines: Vec<&str> = r.get("lines").and_then(Value::as_array).map(|a| a.iter().map(|l| l.get("text").and_then(Value::as_str).unwrap_or("")).collect()).unwrap_or_default();
    let errors_only = matches!(cli.command, Command::Logs { errors: true, .. });
    let note = if r.get("truncated").and_then(Value::as_bool) == Some(true) {
        Some(output::truncated_note(lines.len(), r.get("log_file").and_then(Value::as_str), lang))
    } else if errors_only && lines.is_empty() {
        Some(output::no_errors_note(lang).to_string())
    } else {
        None
    };
    Human::Logs { lines: lines.join("\n"), note }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cwd_is_always_absolute() {
        let here = std::env::current_dir().unwrap();
        assert_eq!(resolve_cwd(None).unwrap(), plain(here.clone()));
        let sub = resolve_cwd(Some("sub")).unwrap();
        assert!(sub.is_absolute());
        assert_eq!(sub, plain(std::path::absolute(here.join("sub")).unwrap()));
        let abs = if cfg!(windows) { "C:\\work\\shop" } else { "/work/shop" };
        assert_eq!(resolve_cwd(Some(abs)).unwrap(), PathBuf::from(abs));
        #[cfg(windows)]
        {
            assert_eq!(plain(PathBuf::from(r"\\?\C:\work")), PathBuf::from(r"C:\work"));
            assert_eq!(plain(PathBuf::from(r"\\?\UNC\srv\share\x")), PathBuf::from(r"\\srv\share\x"));
        }
    }

    #[test]
    fn scope_params_send_project_env_and_always_cwd() {
        let g = Global { json: false, project: Some("Shop".into()), env: Some("main".into()), cwd: None };
        let p = scope_params(&g, Path::new("/w"), Some("web"));
        assert_eq!(Value::Object(p), json!({ "project": "Shop", "env": "main", "cwd": "/w", "service": "web" }));
        let p = scope_params(&Global::default(), Path::new("/w"), None);
        assert_eq!(Value::Object(p), json!({ "cwd": "/w" }));
    }
}
