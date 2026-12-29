//! Human output: plain aligned text, no colours (agents and pipes read it). Messages from the app are already in its
//! language and are printed as they are; the words the CLI adds follow [`Lang`].

use crate::client::{CallError, bad_response_message, not_running_message};
use crate::lang::Lang;
use serde_json::Value;

/// Columns a string takes in a terminal: East Asian wide and full-width characters count 2, combining marks 0.
pub fn display_width(s: &str) -> usize {
    s.chars().map(char_width).sum()
}

fn char_width(c: char) -> usize {
    let u = c as u32;
    if u == 0 || matches!(u, 0x0300..=0x036F | 0x200B..=0x200F | 0x20D0..=0x20FF | 0xFE00..=0xFE0F) {
        return 0;
    }
    if u < 0x1100 {
        return 1;
    }
    let wide = matches!(u,
        0x1100..=0x115F
        | 0x231A..=0x231B
        | 0x2329..=0x232A
        | 0x23E9..=0x23EC
        | 0x2E80..=0x303E
        | 0x3041..=0x33FF
        | 0x3400..=0x4DBF
        | 0x4E00..=0x9FFF
        | 0xA000..=0xA4CF
        | 0xA960..=0xA97F
        | 0xAC00..=0xD7A3
        | 0xF900..=0xFAFF
        | 0xFE10..=0xFE19
        | 0xFE30..=0xFE6F
        | 0xFF00..=0xFF60
        | 0xFFE0..=0xFFE6
        | 0x1F300..=0x1F64F
        | 0x1F900..=0x1F9FF
        | 0x20000..=0x2FFFD
        | 0x30000..=0x3FFFD);
    if wide { 2 } else { 1 }
}

/// `s` followed by spaces up to `width` columns.
pub fn pad(s: &str, width: usize) -> String {
    let w = display_width(s);
    let mut out = s.to_string();
    out.extend(std::iter::repeat_n(' ', width.saturating_sub(w)));
    out
}

/// Rows of cells, every column but the last padded to its widest cell plus two spaces. Trailing spaces are trimmed.
pub fn align(rows: &[Vec<String>], indent: &str) -> Vec<String> {
    let cols = rows.iter().map(Vec::len).max().unwrap_or(0);
    let mut widths = vec![0; cols];
    for r in rows {
        for (i, c) in r.iter().enumerate() {
            widths[i] = widths[i].max(display_width(c));
        }
    }
    rows.iter()
        .map(|r| {
            let mut line = indent.to_string();
            for (i, c) in r.iter().enumerate() {
                if widths[i] == 0 && i + 1 < cols {
                    // a column that is empty in every row takes no room
                    continue;
                }
                if i + 1 == r.len() {
                    line.push_str(c);
                } else {
                    line.push_str(&pad(c, widths[i] + 2));
                }
            }
            line.trim_end().to_string()
        })
        .collect()
}

fn s<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn n(v: &Value, key: &str) -> Option<i64> {
    v.get(key).and_then(Value::as_i64)
}

fn arr<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// The word for a `ServiceStatus`.
pub fn status_word(status: &str, lang: Lang) -> String {
    match status {
        "not_started" => lang.t("未启动", "not started"),
        "starting" => lang.t("启动中", "starting"),
        "running" => lang.t("运行中", "running"),
        "stopped" => lang.t("已停止", "stopped"),
        "crashed" => lang.t("崩溃", "crashed"),
        "external" => lang.t("外部进程", "external"),
        other => other,
    }
    .to_string()
}

/// The word for an `EnvStatus`.
pub fn env_status_word(status: &str, lang: Lang) -> String {
    match status {
        "stopped" => lang.t("已停止", "stopped"),
        "partial" => lang.t("部分运行", "partly running"),
        "running" => lang.t("运行中", "running"),
        "crashed" => lang.t("崩溃", "crashed"),
        other => other,
    }
    .to_string()
}

/// The main environment's mark, unless its name already says so (Kovra names it 主目录 / Main by default).
fn main_suffix(name: &str, lang: Lang) -> &'static str {
    if ["主目录", "main"].iter().any(|m| name.trim().eq_ignore_ascii_case(m)) { "" } else { lang.t("（主目录）", " (main)") }
}

fn pid_text(name: &str, pid: Option<i64>, lang: Lang) -> String {
    match (pid, lang) {
        (Some(p), Lang::Zh) => format!("{name}（PID {p}）"),
        (Some(p), Lang::En) => format!("{name} (PID {p})"),
        (None, _) => name.to_string(),
    }
}

/// `Shop · feature-login`, with the main environment marked.
pub fn env_header(result: &Value, lang: Lang) -> String {
    let project = result.get("project").map(|p| s(p, "name").or(s(p, "id")).unwrap_or("?")).unwrap_or("?");
    let env = result.get("environment").cloned().unwrap_or(Value::Null);
    let name = s(&env, "name").or(s(&env, "id")).unwrap_or("?");
    let mut h = format!("{project} · {name}");
    if env.get("is_main").and_then(Value::as_bool) == Some(true) {
        h.push_str(main_suffix(name, lang));
    }
    h
}

/// The facts after the columns: what applies to the service's state.
pub fn service_facts(sv: &Value, lang: Lang) -> String {
    let status = s(sv, "status").unwrap_or("");
    let mut parts: Vec<String> = Vec::new();
    let reason = s(sv, "reason").filter(|r| !r.is_empty());
    match status {
        "running" | "starting" => {
            if let Some(u) = s(sv, "url") {
                parts.push(u.to_string());
            }
            if let Some(p) = n(sv, "pid") {
                parts.push(format!("PID {p}"));
            }
        }
        "crashed" => {
            let code = n(sv, "exit_code").map(|c| if lang.is_en() { format!("exit code {c}") } else { format!("退出码 {c}") });
            let joined: Vec<String> = code.into_iter().chain(reason.map(str::to_string)).collect();
            if !joined.is_empty() {
                parts.push(joined.join(" · "));
            }
        }
        "external" => {
            if let Some(x) = sv.get("external").filter(|x| x.is_object()) {
                parts.push(pid_text(s(x, "name").unwrap_or("?"), n(x, "pid"), lang));
            }
        }
        _ => {}
    }
    if let Some(r) = reason.filter(|_| status != "crashed") {
        parts.push(r.to_string());
    }
    if let Some(b) = s(sv, "blocked_by") {
        parts.push(if lang.is_en() { format!("{b}, which it waits for, failed") } else { format!("等待的 {b} 失败") });
    }
    let port = n(sv, "port");
    let elsewhere: Vec<String> = arr(sv, "listening_elsewhere").iter().filter_map(Value::as_i64).filter(|p| Some(*p) != port).map(|p| format!(":{p}")).collect();
    if !elsewhere.is_empty() {
        let list = elsewhere.join(", ");
        parts.push(if lang.is_en() { format!("listening on {list} instead") } else { format!("实际监听 {list}") });
    }
    if let Some(e) = s(sv, "error").filter(|e| !e.is_empty()) {
        parts.push(e.to_string());
    }
    parts.join("  ")
}

fn service_row(sv: &Value, lang: Lang) -> Vec<String> {
    let name = s(sv, "name").map(str::to_string).unwrap_or_else(|| format!("{}/{}", s(sv, "repo").unwrap_or("?"), s(sv, "service").unwrap_or("?")));
    vec![
        name,
        status_word(s(sv, "status").unwrap_or("?"), lang),
        n(sv, "port").map(|p| format!(":{p}")).unwrap_or_default(),
        service_facts(sv, lang),
    ]
}

/// One aligned line per service.
pub fn service_rows(services: &[Value], lang: Lang, indent: &str) -> Vec<String> {
    let rows: Vec<Vec<String>> = services.iter().map(|sv| service_row(sv, lang)).collect();
    align(&rows, indent)
}

/// One link of `outbound`: where the service's requests go. `→ backend/api（dev :8101）`, `→ :5432 postgres.exe（PID 88）`,
/// with `⚠ 不是这个工作树的 backend/api` when it reaches another environment's instance of a service its own environment runs.
pub fn outbound_line(link: &Value, lang: Lang) -> String {
    let port = n(link, "port").unwrap_or(0);
    let mut line = match (s(link, "target"), link.get("external").filter(|x| x.is_object())) {
        (Some(target), _) => {
            let env = s(link, "target_env_name").or(s(link, "target_env")).unwrap_or("?");
            if lang.is_en() { format!("→ {target} ({env} :{port})") } else { format!("→ {target}（{env} :{port}）") }
        }
        (None, Some(x)) => format!("→ :{port} {}", pid_text(s(x, "name").filter(|n| !n.is_empty()).unwrap_or("?"), n(x, "pid"), lang)),
        (None, None) => format!("→ :{port}"),
    };
    if link.get("wrong_env").and_then(Value::as_bool) == Some(true) {
        let target = s(link, "target").unwrap_or("?");
        line.push_str("  ");
        line.push_str(&if lang.is_en() { format!("⚠ not this environment's {target}") } else { format!("⚠ 不是这个工作树的 {target}") });
        if let Some(h) = link.get("hardcoded").filter(|h| h.is_object()) {
            line.push_str(&format!(" · {}:{}", s(h, "file").unwrap_or("?"), n(h, "line").unwrap_or(0)));
        }
    }
    line
}

/// The environment header and its services (`status`, `wait`, `start --wait`), each followed by where its requests go.
pub fn status_table(result: &Value, lang: Lang) -> String {
    let mut out = vec![env_header(result, lang)];
    let services = arr(result, "services");
    if services.is_empty() {
        out.push(format!("  {}", lang.t("（没有服务）", "(no services)")));
    } else {
        for (row, sv) in service_rows(services, lang, "  ").into_iter().zip(services) {
            out.push(row);
            out.extend(arr(sv, "outbound").iter().map(|l| format!("    {}", outbound_line(l, lang))));
        }
    }
    out.join("\n")
}

/// The services a `service` argument names, by the rules of *Scope*; all of them when it names none here.
pub fn select_services<'a>(services: &'a [Value], selector: Option<&str>) -> Vec<&'a Value> {
    let Some(sel) = selector else { return services.iter().collect() };
    for ci in [false, true] {
        let eq = |a: Option<&str>| a.is_some_and(|a| if ci { a.eq_ignore_ascii_case(sel) } else { a == sel });
        let exact: Vec<&Value> = services.iter().filter(|v| eq(s(v, "name"))).collect();
        if !exact.is_empty() {
            return exact;
        }
        let by_service: Vec<&Value> = services.iter().filter(|v| eq(s(v, "service"))).collect();
        if !by_service.is_empty() {
            return by_service;
        }
        let by_repo: Vec<&Value> = services.iter().filter(|v| eq(s(v, "repo"))).collect();
        if !by_repo.is_empty() {
            return by_repo;
        }
    }
    services.iter().collect()
}

/// `start`/`stop`/`restart` without `--wait`: one line per target service with its new status.
pub fn changed(result: &Value, selector: Option<&str>, lang: Lang) -> String {
    let services = arr(result, "services");
    let targets: Vec<Value> = select_services(services, selector).into_iter().cloned().collect();
    if targets.is_empty() {
        return format!("{}  {}", env_header(result, lang), lang.t("（没有服务）", "(no services)"));
    }
    service_rows(&targets, lang, "").join("\n")
}

/// `projects`: every project, its environments with their status, and their worktrees.
pub fn projects(result: &Value, lang: Lang) -> String {
    let (projects, unreadable) = (arr(result, "projects"), arr(result, "unreadable"));
    if projects.is_empty() && unreadable.is_empty() {
        return lang.t("还没有项目。在 Kovra 里添加一个。", "No projects yet. Add one in Kovra.").to_string();
    }
    let mut out = Vec::new();
    for p in projects {
        let name = s(p, "name").unwrap_or("?");
        match s(p, "id").filter(|id| *id != name) {
            Some(id) => out.push(format!("{name}  [{id}]")),
            None => out.push(name.to_string()),
        }
        let envs = arr(p, "environments");
        let rows: Vec<Vec<String>> = envs
            .iter()
            .map(|e| {
                let mut label = s(e, "name").or(s(e, "id")).unwrap_or("?").to_string();
                if e.get("is_main").and_then(Value::as_bool) == Some(true) {
                    label.push_str(main_suffix(&label.clone(), lang));
                }
                vec![label, env_status_word(s(e, "status").unwrap_or("?"), lang)]
            })
            .collect();
        let lines = align(&rows, "  ");
        for (e, line) in envs.iter().zip(lines) {
            out.push(line);
            let wt: Vec<Vec<String>> = arr(e, "worktrees")
                .iter()
                .map(|w| {
                    let mut row = vec![s(w, "repo").unwrap_or("?").to_string(), s(w, "path").unwrap_or("").to_string()];
                    if let Some(b) = s(w, "branch") {
                        row.push(format!("({b})"));
                    }
                    row
                })
                .collect();
            out.extend(align(&wt, "    "));
        }
    }
    for u in unreadable {
        let (name, id) = (s(u, "name").unwrap_or("?"), s(u, "id").unwrap_or("?"));
        let label = if name == id { name.to_string() } else { format!("{name}  [{id}]") };
        out.push(format!("{label}  {}", lang.t("（项目文件读不出来）", "(the project file can't be read)")));
        out.extend(s(u, "error").filter(|e| !e.is_empty()).map(|e| format!("  {e}")));
    }
    out.join("\n")
}

/// `env`: what Kovra runs the service with.
pub fn env_config(result: &Value, lang: Lang) -> String {
    let sv = result.get("service").cloned().unwrap_or(Value::Null);
    let mut out = vec![s(&sv, "name").unwrap_or("?").to_string()];
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut field = |label: &str, value: Option<String>| {
        if let Some(v) = value.filter(|v| !v.is_empty()) {
            rows.push(vec![label.to_string(), v]);
        }
    };
    field(lang.t("命令", "command"), s(result, "command").map(str::to_string));
    field(lang.t("目录", "cwd"), s(result, "cwd").map(str::to_string));
    field(lang.t("端口", "port"), n(result, "port").map(|p| p.to_string()));
    field(lang.t("地址", "url"), s(result, "url").map(str::to_string));
    out.extend(align(&rows, "  "));

    let vars = arr(result, "vars");
    let ordered = vars.iter().filter(|v| s(v, "source") != Some("generic")).chain(vars.iter().filter(|v| s(v, "source") == Some("generic")));
    let mut lines = Vec::new();
    for v in ordered {
        let mut line = format!("  {}={}", s(v, "name").unwrap_or("?"), s(v, "value").unwrap_or(""));
        match (s(v, "source"), s(v, "from"), lang) {
            (Some("link"), Some(from), Lang::Zh) => line.push_str(&format!("  （来自 {from}）")),
            (Some("link"), Some(from), Lang::En) => line.push_str(&format!("  (from {from})")),
            (Some("link"), None, _) => line.push_str(lang.t("  （连接）", "  (link)")),
            (Some("service"), _, _) => line.push_str(lang.t("  （服务设置）", "  (service settings)")),
            _ => {}
        }
        lines.push(line);
    }
    if !lines.is_empty() {
        out.push(String::new());
        out.extend(lines);
    }
    out.join("\n")
}

fn candidate_text(c: &Value) -> String {
    match c {
        Value::String(x) => x.clone(),
        Value::Object(_) => match (s(c, "name"), s(c, "id")) {
            (Some(name), Some(id)) if name != id => format!("{name} [{id}]"),
            (Some(name), _) => name.to_string(),
            (None, Some(id)) => id.to_string(),
            _ => c.to_string(),
        },
        other => other.to_string(),
    }
}

/// What a failed call prints (to stderr) without `--json`.
pub fn error_text(e: &CallError, lang: Lang) -> String {
    let (code, message, details) = match e {
        CallError::NotRunning(_) => return not_running_message(lang).to_string(),
        CallError::Protocol(why) => return bad_response_message(lang, why),
        CallError::Api { code, message, details } => (code.as_str(), message.as_str(), details.clone().unwrap_or(Value::Null)),
    };
    let mut out = vec![if message.is_empty() { code.to_string() } else { message.to_string() }];
    match code {
        "ambiguous" | "not_found" => {
            let cands = arr(&details, "candidates");
            // the server's sentence may list them already ("可选的有：a, b")
            let listed = cands.iter().all(|c| message.contains(&candidate_text(c)));
            if !cands.is_empty() && !listed {
                out.push(lang.t("候选：", "Candidates:").to_string());
                out.extend(cands.iter().map(|c| format!("  {}", candidate_text(c))));
            }
        }
        "no_environment" => {
            let projects = arr(&details, "projects");
            if projects.is_empty() {
                out.push(lang.t("还没有项目。", "There are no projects yet.").to_string());
            } else {
                out.push(lang.t("项目：", "Projects:").to_string());
                out.extend(projects.iter().map(|p| format!("  {}", candidate_text(p))));
            }
            out.push(lang.t("用 -p/--project 和 -e/--env 指定工作树，或在某个工作树里运行。", "Pass -p/--project and -e/--env, or run inside an environment's worktree.").to_string());
        }
        "blocked" => {
            for c in arr(&details, "conflicts") {
                let services: Vec<&str> = arr(c, "services").iter().filter_map(Value::as_str).collect();
                let (wt, env, list) = (s(c, "worktree").unwrap_or("?"), s(c, "env").unwrap_or("?"), services.join(", "));
                out.push(if lang.is_en() { format!("  {wt} is in use by environment {env}: {list}") } else { format!("  目录 {wt} 正被工作树 {env} 使用：{list}") });
            }
            for x in arr(&details, "external") {
                let port = n(x, "port").map(|p| format!(" :{p}")).unwrap_or_default();
                out.push(format!("  {}{port} {}", s(x, "service").unwrap_or("?"), pid_text(s(x, "name").unwrap_or("?"), n(x, "pid"), lang)));
            }
        }
        "crashed" => {
            let empty = serde_json::Map::new();
            let errors = details.get("errors").and_then(Value::as_object).unwrap_or(&empty);
            let mut shown: Vec<String> = Vec::new();
            for sv in arr(&details, "services") {
                let failed = s(sv, "status") == Some("crashed") || s(sv, "blocked_by").is_some();
                let name = s(sv, "name").unwrap_or("?").to_string();
                if !failed && !errors.contains_key(&name) {
                    continue;
                }
                out.extend(service_rows(std::slice::from_ref(sv), lang, "  "));
                out.extend(error_lines(errors.get(&name)));
                shown.push(name);
            }
            for (name, lines) in errors {
                if !shown.contains(name) {
                    out.push(format!("  {name}"));
                    out.extend(error_lines(Some(lines)));
                }
            }
        }
        "not_running" | "timeout" => out.extend(service_rows(arr(&details, "services"), lang, "  ")),
        _ => {}
    }
    out.join("\n")
}

fn error_lines(lines: Option<&Value>) -> Vec<String> {
    lines.and_then(Value::as_array).map(|a| a.iter().map(|l| format!("    {}", s(l, "text").unwrap_or(""))).collect()).unwrap_or_default()
}

/// The note `logs` prints to stderr when lines were left out.
pub fn truncated_note(shown: usize, log_file: Option<&str>, lang: Lang) -> String {
    match (log_file, lang) {
        (Some(f), Lang::Zh) => format!("只显示了最后 {shown} 行，完整日志：{f}"),
        (Some(f), Lang::En) => format!("Showing the last {shown} lines; full log: {f}"),
        (None, Lang::Zh) => format!("只显示了最后 {shown} 行"),
        (None, Lang::En) => format!("Showing the last {shown} lines"),
    }
}

pub fn no_errors_note(lang: Lang) -> &'static str {
    lang.t("这次运行没有错误输出", "No error output in this run")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sv(name: &str, status: &str) -> Value {
        let (repo, service) = name.split_once('/').unwrap();
        json!({
            "name": name, "repo": repo, "service": service, "key": format!("p::e::{name}"),
            "status": status, "ready": status == "running" || status == "external",
            "port": null, "url": null, "pid": null, "worktree": "C:\\w", "branch": "main",
            "started_at_ms": null, "exited_at_ms": null, "exit_code": null,
            "reason": null, "blocked_by": null, "listening_elsewhere": null, "external": null, "error": null,
            "outbound": []
        })
    }

    fn example() -> Value {
        let mut web = sv("web/dev", "running");
        web["port"] = json!(3010);
        web["url"] = json!("http://localhost:3010");
        web["pid"] = json!(1234);
        let mut api = sv("api/server", "crashed");
        api["port"] = json!(8010);
        api["exit_code"] = json!(1);
        api["reason"] = json!("exited before ready");
        let mut db = sv("db/pg", "external");
        db["port"] = json!(5432);
        db["external"] = json!({ "pid": 88, "name": "postgres.exe" });
        json!({
            "project": { "id": "p1", "name": "Shop" },
            "environment": { "id": "e1", "name": "feature-login", "is_main": false, "status": "crashed" },
            "services": [web, api, db]
        })
    }

    #[test]
    fn a_main_environment_named_main_is_not_marked_twice() {
        let r = json!({ "project": { "id": "e2e", "name": "E2E" }, "environment": { "id": "main", "name": "主目录", "is_main": true } });
        assert_eq!(env_header(&r, Lang::Zh), "E2E · 主目录");
        let e = api("ambiguous", "有多个服务：a/x, b/y。", json!({ "kind": "service", "name": "", "candidates": ["a/x", "b/y"] }));
        assert_eq!(error_text(&e, Lang::Zh), "有多个服务：a/x, b/y。");
    }

    #[test]
    fn widths_count_cjk_and_full_width_as_two() {
        assert_eq!(display_width("abc"), 3);
        assert_eq!(display_width("运行中"), 6);
        assert_eq!(display_width("外部进程"), 8);
        assert_eq!(display_width("（PID 88）"), 10);
        assert_eq!(display_width("ＡＢ"), 4);
        assert_eq!(display_width("e\u{301}"), 1);
        assert_eq!(display_width("한국"), 4);
        assert_eq!(pad("运行中", 10), "运行中    ");
        assert_eq!(pad("abc", 2), "abc");
        let rows = vec![vec!["a".to_string(), "运行中".into(), "x".into()], vec!["bbbb".into(), "崩溃".into(), "y".into()]];
        let lines = align(&rows, "  ");
        assert_eq!(lines, vec!["  a     运行中  x", "  bbbb  崩溃    y"]);
        // the last column starts at the same display column in every line
        let col = |l: &str| display_width(&l[..l.rfind(' ').unwrap()]);
        assert_eq!(col(&lines[0]), col(&lines[1]));
    }

    #[test]
    fn the_status_table_in_chinese() {
        let out = status_table(&example(), Lang::Zh);
        let want = "Shop · feature-login\n  web/dev     运行中    :3010  http://localhost:3010  PID 1234\n  api/server  崩溃      :8010  退出码 1 · exited before ready\n  db/pg       外部进程  :5432  postgres.exe（PID 88）";
        assert_eq!(out, want);
    }

    #[test]
    fn the_status_table_in_english() {
        let mut r = example();
        r["environment"]["is_main"] = json!(true);
        let out = status_table(&r, Lang::En);
        let want = "Shop · feature-login (main)\n  web/dev     running   :3010  http://localhost:3010  PID 1234\n  api/server  crashed   :8010  exit code 1 · exited before ready\n  db/pg       external  :5432  postgres.exe (PID 88)";
        assert_eq!(out, want);
        r["environment"]["is_main"] = json!(true);
        assert!(status_table(&r, Lang::Zh).starts_with("Shop · feature-login（主目录）\n"));
    }

    fn link(port: u16, target: Option<(&str, &str)>, wrong: bool) -> Value {
        json!({
            "port": port,
            "target_key": target.map(|(t, e)| format!("p1::{e}::{t}")),
            "target": target.map(|(t, _)| t), "target_env": target.map(|(_, e)| e), "target_env_name": target.map(|(_, e)| e),
            "external": null, "last_seen_ms": 1764460000000u64, "wrong_env": wrong, "borrowed": false, "hardcoded": null
        })
    }

    #[test]
    fn the_status_table_says_where_requests_go() {
        let mut r = example();
        r["services"][0]["outbound"] = json!([link(8101, Some(("backend/api", "dev")), true), link(8000, Some(("auth/api", "主目录")), false)]);
        r["services"][0]["outbound"][0]["hardcoded"] = json!({ "file": "vite.config.ts", "line": 14, "url": "http://localhost:8101", "port": 8101 });
        let mut pg = link(5432, None, false);
        pg["external"] = json!({ "pid": 88, "name": "postgres.exe" });
        r["services"][1]["outbound"] = json!([pg]);
        let zh = status_table(&r, Lang::Zh);
        let want_zh = "Shop · feature-login\n  web/dev     运行中    :3010  http://localhost:3010  PID 1234\n    → backend/api（dev :8101）  ⚠ 不是这个工作树的 backend/api · vite.config.ts:14\n    → auth/api（主目录 :8000）\n  api/server  崩溃      :8010  退出码 1 · exited before ready\n    → :5432 postgres.exe（PID 88）\n  db/pg       外部进程  :5432  postgres.exe（PID 88）";
        assert_eq!(zh, want_zh);
        let en = status_table(&r, Lang::En);
        let want_en = "Shop · feature-login\n  web/dev     running   :3010  http://localhost:3010  PID 1234\n    → backend/api (dev :8101)  ⚠ not this environment's backend/api · vite.config.ts:14\n    → auth/api (主目录 :8000)\n  api/server  crashed   :8010  exit code 1 · exited before ready\n    → :5432 postgres.exe (PID 88)\n  db/pg       external  :5432  postgres.exe (PID 88)";
        assert_eq!(en, want_en);
        // without the field (an app from before it): no extra lines
        let mut old = example();
        for sv in old["services"].as_array_mut().unwrap() {
            sv.as_object_mut().unwrap().remove("outbound");
        }
        assert_eq!(status_table(&old, Lang::Zh), status_table(&example(), Lang::Zh));
    }

    #[test]
    fn every_status_has_a_word_and_its_facts() {
        for (status, zh, en) in [
            ("not_started", "未启动", "not started"),
            ("starting", "启动中", "starting"),
            ("running", "运行中", "running"),
            ("stopped", "已停止", "stopped"),
            ("crashed", "崩溃", "crashed"),
            ("external", "外部进程", "external"),
        ] {
            assert_eq!(status_word(status, Lang::Zh), zh);
            assert_eq!(status_word(status, Lang::En), en);
            let row = service_rows(&[sv("a/b", status)], Lang::Zh, "");
            assert!(row[0].contains(zh), "{row:?}");
        }
        let mut s1 = sv("api/server", "not_started");
        s1["blocked_by"] = json!("db/pg");
        assert_eq!(service_facts(&s1, Lang::Zh), "等待的 db/pg 失败");
        assert_eq!(service_facts(&s1, Lang::En), "db/pg, which it waits for, failed");
        let mut s2 = sv("web/dev", "starting");
        s2["port"] = json!(3010);
        s2["listening_elsewhere"] = json!([3010, 3011]);
        s2["pid"] = json!(7);
        assert_eq!(service_facts(&s2, Lang::Zh), "PID 7  实际监听 :3011");
        assert_eq!(service_facts(&s2, Lang::En), "PID 7  listening on :3011 instead");
        let mut s3 = sv("web/dev", "not_started");
        s3["error"] = json!("仓库不存在");
        assert_eq!(service_facts(&s3, Lang::En), "仓库不存在");
        let mut s4 = sv("web/dev", "crashed");
        s4["exit_code"] = json!(-1);
        assert_eq!(service_facts(&s4, Lang::Zh), "退出码 -1");
        let mut s5 = sv("web/dev", "stopped");
        s5["reason"] = json!("stopped by you");
        assert_eq!(service_facts(&s5, Lang::En), "stopped by you");
        let empty = json!({ "project": {"id":"p","name":"P"}, "environment": {"id":"e","name":"main","is_main":true,"status":"stopped"}, "services": [] });
        assert_eq!(status_table(&empty, Lang::En), "P · main\n  (no services)");
    }

    #[test]
    fn start_prints_the_targets_only() {
        let r = example();
        assert_eq!(changed(&r, Some("api"), Lang::En), "api/server  crashed  :8010  exit code 1 · exited before ready");
        assert_eq!(changed(&r, Some("WEB/DEV"), Lang::Zh), "web/dev  运行中  :3010  http://localhost:3010  PID 1234");
        assert_eq!(changed(&r, Some("pg"), Lang::En), "db/pg  external  :5432  postgres.exe (PID 88)");
        assert_eq!(changed(&r, None, Lang::En).lines().count(), 3);
    }

    #[test]
    fn projects_list_environments_and_worktrees() {
        let r = json!({ "projects": [ { "id": "shop", "name": "Shop", "environments": [
            { "id": "main", "name": "main", "is_main": true, "status": "running", "worktrees": [ { "repo": "web", "path": "C:\\shop\\web", "branch": "main" } ] },
            { "id": "e2", "name": "feature-login", "is_main": false, "status": "partial", "worktrees": [ { "repo": "web", "path": "C:\\shop-fl\\web", "branch": "feature/login" }, { "repo": "api", "path": "C:\\shop-fl\\api", "branch": null } ] }
        ] } ] });
        let zh = projects(&r, Lang::Zh);
        assert_eq!(zh, "Shop  [shop]\n  main           运行中\n    web  C:\\shop\\web  (main)\n  feature-login  部分运行\n    web  C:\\shop-fl\\web  (feature/login)\n    api  C:\\shop-fl\\api");
        let en = projects(&r, Lang::En);
        assert!(en.contains("  main           running"), "{en}");
        assert!(en.contains("  feature-login  partly running"), "{en}");
        assert_eq!(projects(&json!({ "projects": [] }), Lang::En), "No projects yet. Add one in Kovra.");
    }

    #[test]
    fn env_lists_the_config_then_the_variables_generic_last() {
        let mut web = sv("web/dev", "running");
        web["port"] = json!(3010);
        let r = json!({
            "project": {"id":"p","name":"Shop"}, "environment": {"id":"e","name":"main","is_main":true,"status":"running"},
            "service": web, "command": "npm run dev", "cwd": "C:\\shop\\web", "port": 3010, "url": "http://localhost:3010",
            "vars": [
                { "name": "KOVRA_ENV", "value": "e", "source": "generic", "from": null },
                { "name": "API_URL", "value": "http://localhost:8010", "source": "link", "from": "api/server" },
                { "name": "FOO", "value": "bar", "source": "service", "from": null },
                { "name": "PORT", "value": "3010", "source": "kovra", "from": null }
            ],
            "links": []
        });
        let zh = env_config(&r, Lang::Zh);
        assert_eq!(zh, "web/dev\n  命令  npm run dev\n  目录  C:\\shop\\web\n  端口  3010\n  地址  http://localhost:3010\n\n  API_URL=http://localhost:8010  （来自 api/server）\n  FOO=bar  （服务设置）\n  PORT=3010\n  KOVRA_ENV=e");
        let en = env_config(&r, Lang::En);
        assert!(en.contains("  command  npm run dev\n  cwd      C:\\shop\\web\n  port     3010\n  url      http://localhost:3010"), "{en}");
        assert!(en.contains("API_URL=http://localhost:8010  (from api/server)"));
        assert!(en.contains("FOO=bar  (service settings)"));
        assert!(en.ends_with("KOVRA_ENV=e"));
    }

    fn api(code: &str, message: &str, details: Value) -> CallError {
        CallError::Api { code: code.into(), message: message.into(), details: Some(details) }
    }

    #[test]
    fn every_error_code_reads_in_both_languages() {
        let e = api("ambiguous", "“web” 对应多个服务", json!({ "kind": "service", "name": "web", "candidates": ["web/dev", "web/storybook"] }));
        assert_eq!(error_text(&e, Lang::Zh), "“web” 对应多个服务\n候选：\n  web/dev\n  web/storybook");
        assert_eq!(error_text(&e, Lang::En), "“web” 对应多个服务\nCandidates:\n  web/dev\n  web/storybook");

        let e = api("not_found", "No project named shopp", json!({ "kind": "project", "name": "shopp", "candidates": [{"id": "s1", "name": "Shop"}] }));
        assert_eq!(error_text(&e, Lang::En), "No project named shopp\nCandidates:\n  Shop [s1]");
        let e = api("not_found", "No service x", json!({ "kind": "service", "name": "x", "candidates": [] }));
        assert_eq!(error_text(&e, Lang::Zh), "No service x");

        let e = api("no_environment", "这个目录不在任何工作树里", json!({ "cwd": "C:\\tmp", "projects": [{"id": "shop", "name": "Shop"}, {"id": "b", "name": "b"}] }));
        assert_eq!(error_text(&e, Lang::Zh), "这个目录不在任何工作树里\n项目：\n  Shop [shop]\n  b\n用 -p/--project 和 -e/--env 指定工作树，或在某个工作树里运行。");
        let en = error_text(&e, Lang::En);
        assert!(en.contains("Projects:\n  Shop [shop]") && en.ends_with("Pass -p/--project and -e/--env, or run inside an environment's worktree."), "{en}");

        let e = api("blocked", "Not started", json!({
            "conflicts": [{ "worktree": "C:\\shop\\web", "env": "main", "services": ["web/dev", "web/sb"] }],
            "external": [{ "service": "db/pg", "port": 5432, "pid": 88, "name": "postgres.exe" }]
        }));
        assert_eq!(error_text(&e, Lang::Zh), "Not started\n  目录 C:\\shop\\web 正被工作树 main 使用：web/dev, web/sb\n  db/pg :5432 postgres.exe（PID 88）");
        assert_eq!(error_text(&e, Lang::En), "Not started\n  C:\\shop\\web is in use by environment main: web/dev, web/sb\n  db/pg :5432 postgres.exe (PID 88)");

        let mut crashed = sv("api/server", "crashed");
        crashed["exit_code"] = json!(1);
        let mut blocked = sv("web/dev", "not_started");
        blocked["blocked_by"] = json!("api/server");
        let ok = sv("db/pg", "running");
        let e = api("crashed", "api/server crashed", json!({
            "services": [crashed, blocked, ok],
            "errors": { "api/server": [ { "seq": 1, "ts_ms": 1, "text": "Error: boom", "level": "error" }, { "seq": 2, "ts_ms": 2, "text": "  at main.js:1", "level": "error" } ] }
        }));
        assert_eq!(error_text(&e, Lang::En), "api/server crashed\n  api/server  crashed  exit code 1\n    Error: boom\n      at main.js:1\n  web/dev  not started  api/server, which it waits for, failed");
        assert!(error_text(&e, Lang::Zh).contains("  api/server  崩溃  退出码 1\n    Error: boom"));

        let mut starting = sv("web/dev", "starting");
        starting["port"] = json!(3010);
        let e = api("timeout", "Still not ready after 60 s", json!({ "services": [starting] }));
        assert_eq!(error_text(&e, Lang::En), "Still not ready after 60 s\n  web/dev  starting  :3010");
        assert_eq!(error_text(&e, Lang::Zh), "Still not ready after 60 s\n  web/dev  启动中  :3010");
        let e = api("not_running", "web/dev 没有在运行", json!({ "services": [sv("web/dev", "stopped")] }));
        assert_eq!(error_text(&e, Lang::Zh), "web/dev 没有在运行\n  web/dev  已停止");

        for code in ["unauthorized", "bad_request", "failed", "internal"] {
            assert_eq!(error_text(&CallError::Api { code: code.into(), message: "msg".into(), details: None }, Lang::En), "msg");
        }
        assert_eq!(error_text(&CallError::Api { code: "internal".into(), message: "".into(), details: None }, Lang::En), "internal");
        assert_eq!(error_text(&CallError::NotRunning("x".into()), Lang::Zh), not_running_message(Lang::Zh));
        assert_eq!(error_text(&CallError::NotRunning("x".into()), Lang::En), "Kovra is not running. Open the Kovra app, then try again.");
        assert!(error_text(&CallError::Protocol("eof".into()), Lang::En).contains("eof"));
    }

    #[test]
    fn log_notes() {
        assert_eq!(truncated_note(200, Some("C:\\l\\web.log"), Lang::Zh), "只显示了最后 200 行，完整日志：C:\\l\\web.log");
        assert_eq!(truncated_note(5, Some("/l/web.log"), Lang::En), "Showing the last 5 lines; full log: /l/web.log");
        assert_eq!(truncated_note(5, None, Lang::En), "Showing the last 5 lines");
        assert_eq!(no_errors_note(Lang::Zh), "这次运行没有错误输出");
        assert_eq!(no_errors_note(Lang::En), "No error output in this run");
    }
}
