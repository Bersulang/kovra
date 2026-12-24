//! Recognising which environment variable points at which service.
//!
//! For a service, we look for `http://<loopback host>:<default port of another service>` in the
//! files of its own repository (`.env*`, `vite.config.*`, `application*.yml|properties`, a few
//! Python settings files) and report the name of the variable that holds it, written in any of
//! these shapes:
//!
//! - `KEY=http://127.0.0.1:8001` (`.env`, YAML)
//! - `${KEY:http://localhost:9000}` (Spring placeholders)
//! - `env.KEY || 'http://127.0.0.1:8001'`, `process.env.KEY ?? "..."` (Vite / Node configs)
//! - `os.environ.get("KEY", "http://127.0.0.1:8001")` (Python)
//!
//! The files are only read, never written.

use crate::envs;
use crate::model::{Link, LinkMode, Project};
use indexmap::IndexMap;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Deserialize)]
pub struct HintRequest {
    /// `repo/service` that would receive the variable.
    pub target: String,
    /// `repo/service` whose address it would carry.
    pub source: String,
    /// Root of the target repository.
    pub path: String,
    /// Working directory of the target service (relative to `path`, may be empty).
    #[serde(default)]
    pub cwd: String,
    /// Default port of the source service.
    pub port: u16,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WiringHint {
    pub target: String,
    pub source: String,
    pub env: String,
    /// Host written next to the port (`localhost`, `127.0.0.1`).
    pub host: String,
    /// The variable holds a comma-separated list of URLs (append mode).
    pub list: bool,
}

const MAX_FILE: u64 = 256 * 1024;

const CONFIG_STEMS: &[&str] = &["vite.config", "next.config", "nuxt.config", "vue.config", "astro.config", "webpack.config", "rsbuild.config"];
const CONFIG_EXTS: &[&str] = &["js", "ts", "mjs", "mts", "cjs"];
const PY_FILES: &[&str] = &["run.py", "main.py", "app.py", "config.py", "settings.py"];

/// Text files of one directory that may mention another service's address.
fn candidate_files(dir: &Path) -> Vec<PathBuf> {
    let mut env_files: Vec<PathBuf> = vec![];
    let mut others: Vec<PathBuf> = vec![];
    let mut walk = |d: &Path, config_dirs: bool, py: bool| {
        let Ok(rd) = std::fs::read_dir(d) else { return };
        let mut names: Vec<String> = rd.flatten().filter(|e| e.path().is_file()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        for n in names {
            let p = d.join(&n);
            let lower = n.to_lowercase();
            if lower.starts_with(".env") {
                if !py {
                    env_files.push(p);
                }
            } else if config_dirs {
                if lower.starts_with("application") && (lower.ends_with(".yml") || lower.ends_with(".yaml") || lower.ends_with(".properties")) {
                    others.push(p);
                }
            } else if py {
                if PY_FILES.contains(&lower.as_str()) {
                    others.push(p);
                }
            } else if let Some((stem, ext)) = lower.rsplit_once('.')
                && CONFIG_STEMS.contains(&stem)
                && CONFIG_EXTS.contains(&ext)
            {
                others.push(p);
            }
        }
    };
    walk(dir, false, false);
    walk(dir, false, true);
    walk(&dir.join("src/main/resources"), true, false);
    walk(&dir.join("src/main/resources/config"), true, false);
    walk(&dir.join("config"), true, false);
    walk(&dir.join("src/environments"), true, false);
    walk(&dir.join("app"), false, true);
    walk(&dir.join("src"), false, true);
    env_files.extend(others);
    env_files
}

/// A variable that carries `<host>:<port>`.
#[derive(Debug, Clone, PartialEq)]
pub struct Hit {
    pub name: String,
    pub host: String,
    /// The value is a comma-separated list of several URLs.
    pub list: bool,
}

/// The URLs of a value such as `http://a:1,http://b:2` (quotes and a trailing ` # comment` are
/// ignored). `None` unless there are at least two, all of them `http(s)://` or `ws(s)://` addresses.
pub fn url_list(value: &str) -> Option<Vec<String>> {
    let v = clean_value(value);
    let items: Vec<String> = v.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect();
    (items.len() >= 2
        && items
            .iter()
            .all(|i| i.starts_with("http://") || i.starts_with("https://") || i.starts_with("ws://") || i.starts_with("wss://")))
    .then_some(items)
}

/// Value of an `.env` line: surrounding quotes removed, inline ` # comment` cut off.
fn clean_value(raw: &str) -> String {
    let t = raw.trim();
    for q in ['"', '\''] {
        if let Some(rest) = t.strip_prefix(q) {
            return match rest.find(q) {
                Some(end) => rest[..end].to_string(),
                None => rest.to_string(),
            };
        }
    }
    let cut = t.find(" #").or_else(|| t.find("\t#")).unwrap_or(t.len());
    t[..cut].trim().to_string()
}

/// Variables in `text` that carry a loopback address with `port`, in order of appearance.
pub fn env_hits_in(text: &str, port: u16) -> Vec<Hit> {
    let host = format!(r"(?P<h>localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):{port}\b");
    let scheme = r"(?:https?|wss?)";
    let patterns = [
        // KEY=http://localhost:8080 (.env)  /  KEY: http://localhost:8080 (upper-case names only)
        // (a list such as `A=http://x:1,http://localhost:8080` is found through any of its URLs)
        format!(r#"(?m)^\s*(?:export\s+)?(?P<n>[A-Z][A-Z0-9_]*)\s*[=:]\s*["']?(?P<v>(?:{scheme}://[^,\s"']+\s*,\s*)*?{scheme}://{host}[^\r\n]*)"#),
        // ${AUTH_URL:http://localhost:9000} (Spring placeholders)
        format!(r"\$\{{(?P<n>[A-Za-z_][A-Za-z0-9_]*):[^}}]*?{host}"),
        // env.API_URL || 'http://localhost:8080', process.env.API_URL ?? "..."
        format!(r#"(?P<n>[A-Z][A-Z0-9_]{{2,}})\s*(?:\|\||\?\?)\s*["'`]{scheme}://{host}"#),
        // os.environ.get("AUTH_URL", "http://localhost:9000")
        format!(r#"(?:environ\.get|getenv)\(\s*["'](?P<n>[A-Za-z_][A-Za-z0-9_]*)["']\s*,\s*["']{scheme}://{host}"#),
    ];
    let mut hits: Vec<(usize, Hit)> = vec![];
    for p in patterns {
        let Ok(re) = Regex::new(&p) else { continue };
        for c in re.captures_iter(text) {
            if let (Some(n), Some(h)) = (c.name("n"), c.name("h")) {
                let host = if h.as_str() == "0.0.0.0" { "127.0.0.1" } else { h.as_str() };
                let list = c.name("v").is_some_and(|v| url_list(v.as_str()).is_some());
                hits.push((n.start(), Hit { name: n.as_str().to_string(), host: host.to_string(), list }));
            }
        }
    }
    hits.sort_by_key(|(i, _)| *i);
    let mut out: Vec<Hit> = vec![];
    for (_, h) in hits {
        if !out.iter().any(|o| o.name == h.name) {
            out.push(h);
        }
    }
    out
}

/// Variable names only (see [`env_hits_in`]).
#[cfg(test)]
fn env_names_in(text: &str, port: u16) -> Vec<String> {
    env_hits_in(text, port).into_iter().map(|h| h.name).collect()
}

/// All `KEY=value` / `KEY: value` assignments in an `.env*` file, in order of appearance.
fn parse_env_assignments(text: &str) -> Vec<(String, String)> {
    let re = Regex::new(r"(?m)^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*[=:]\s*([^\r\n]*)").unwrap();
    re.captures_iter(text).map(|c| (c[1].to_string(), clean_value(&c[2]))).collect()
}

/// For every request, the variables in the target's files that carry the address (requests without a hit are omitted): the page's API
/// and its WebSocket often have one each. The service's own directory is looked at before the repository's root, and what a `.env*`
/// file says about a variable counts before the default in the code.
pub fn scan(requests: &[HintRequest]) -> Vec<WiringHint> {
    let mut out = vec![];
    for r in requests {
        let root = PathBuf::from(&r.path);
        let mut dirs = vec![root.clone()];
        let cwd = r.cwd.trim();
        if !cwd.is_empty() && cwd != "." {
            dirs.insert(0, root.join(cwd.replace('\\', "/")));
        }
        let mut seen: HashSet<String> = HashSet::new();
        for dir in dirs {
            let mut env_ranked: Vec<(u8, PathBuf)> = vec![];
            let mut others: Vec<PathBuf> = vec![];
            for f in candidate_files(&dir) {
                if std::fs::metadata(&f).map(|m| m.len() > MAX_FILE).unwrap_or(true) {
                    continue;
                }
                let fname = f.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                if fname.to_lowercase().starts_with(".env") {
                    if let Some(rank) = env_file_rank(&fname, None) {
                        env_ranked.push((rank, f));
                    }
                } else {
                    others.push(f);
                }
            }
            // Resolve each variable's highest-ranked effective value across `.env*` files
            // (so `.env.development.local` shadows `.env` and non-dev files like `.env.example` are skipped).
            env_ranked.sort_by_key(|(rank, _)| *rank);
            let mut effective_env: IndexMap<String, String> = IndexMap::new();
            for (_, f) in env_ranked {
                let Ok(text) = std::fs::read_to_string(&f) else { continue };
                for (k, v) in parse_env_assignments(&text) {
                    effective_env.insert(k, v);
                }
            }
            for (k, v) in &effective_env {
                if !seen.insert(k.clone()) {
                    continue;
                }
                if let Some(h) = env_hits_in(&format!("{k}={v}"), r.port).into_iter().next() {
                    out.push(WiringHint { target: r.target.clone(), source: r.source.clone(), env: h.name, host: h.host, list: h.list });
                }
            }
            for f in others {
                let Ok(text) = std::fs::read_to_string(&f) else { continue };
                for h in env_hits_in(&text, r.port) {
                    if seen.insert(h.name.clone()) {
                        out.push(WiringHint { target: r.target.clone(), source: r.source.clone(), env: h.name, host: h.host, list: h.list });
                    }
                }
            }
        }
    }
    out
}


// ---------------------------------------------------------------------------------------------
// current value of a variable in the project's own configuration
// ---------------------------------------------------------------------------------------------

/// Where the program would read a variable from when started by hand.
#[derive(Debug, Clone, PartialEq)]
pub struct ConfigValue {
    pub value: String,
    /// File name (not the full path) the value comes from.
    pub file: String,
}

/// Which `.env*` file wins, as the frameworks do it (higher = read later = overrides):
/// Vite, Nuxt, Astro, Vue CLI: `.env` < `.env.local` < `.env.development` < `.env.development.local`;
/// Next.js and Create React App: `.env` < `.env.development` < `.env.local` < `.env.development.local`.
/// Files for other modes (`.env.production`, `.env.example` ...) are not read in development.
fn env_file_rank(name: &str, launcher: Option<&str>) -> Option<u8> {
    let lower = name.to_lowercase();
    let rest = lower.strip_prefix(".env")?;
    let next_style = matches!(launcher, Some("next" | "cra"));
    let is_mode = |m: &str| matches!(m, "development" | "dev" | "develop");
    Some(match rest {
        "" => 1,
        ".local" => {
            if next_style {
                3
            } else {
                2
            }
        }
        r if r.strip_prefix('.').is_some_and(is_mode) => {
            if next_style {
                2
            } else {
                3
            }
        }
        r if r.strip_prefix('.').and_then(|x| x.strip_suffix(".local")).is_some_and(is_mode) => 4,
        _ => return None,
    })
}

/// Last `NAME=value` / `NAME: value` line of an env-style text.
fn assigned_value(text: &str, name: &str) -> Option<String> {
    let re = Regex::new(&format!(r"(?m)^\s*(?:export\s+)?{}\s*[=:]\s*([^\r\n]*)", regex::escape(name))).ok()?;
    re.captures_iter(text).last().map(|c| clean_value(&c[1]))
}

/// The address a program falls back to when the variable is not set: `${NAME:http://...}`,
/// `env.NAME || 'http://...'`, `os.environ.get("NAME", "http://...")`.
fn code_default(text: &str, name: &str) -> Option<String> {
    let n = regex::escape(name);
    let patterns = [
        format!(r"\$\{{{n}:([^}}\r\n]*)\}}"),
        format!(r#"\b{n}\s*(?:\|\||\?\?)\s*["'`]([^"'`\r\n]*)["'`]"#),
        format!(r#"(?:environ\.get|getenv)\(\s*["']{n}["']\s*,\s*["']([^"'\r\n]*)["']"#),
    ];
    patterns.iter().find_map(|p| Regex::new(p).ok()?.captures(text).map(|c| c[1].trim().to_string()))
}

fn is_code_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| matches!(ext.to_ascii_lowercase().as_str(), "py" | "js" | "ts" | "mjs" | "cjs" | "mts" | "jsx" | "tsx"))
}

fn is_kv_config_file(path: &Path) -> bool {
    let fname = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if fname.to_ascii_lowercase().starts_with(".env") {
        return true;
    }
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| matches!(ext.to_ascii_lowercase().as_str(), "properties" | "yml" | "yaml" | "toml" | "ini"))
}

/// The value `name` has in the files of the service at `root` (`cwd` is its sub-directory), looked
/// up in the files the recogniser scans: first the `.env*` files by the framework's priority, then
/// the other configuration files (YAML / properties / Vite config / Python settings) in scan order.
/// `None` when nothing defines it. Files are only read.
pub fn read_config_value(root: &Path, cwd: &str, name: &str, launcher: Option<&str>) -> Option<ConfigValue> {
    let mut dirs = vec![root.to_path_buf()];
    if !cwd.trim().is_empty() && cwd.trim() != "." {
        dirs.insert(0, root.join(cwd.trim().replace('\\', "/")));
    }
    for dir in dirs {
        let mut best: Option<(u8, ConfigValue)> = None;
        let mut others: Vec<(PathBuf, String)> = vec![];
        for f in candidate_files(&dir) {
            if std::fs::metadata(&f).map(|m| m.len() > MAX_FILE).unwrap_or(true) {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&f) else { continue };
            let fname = f.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            if fname.to_lowercase().starts_with(".env") {
                let Some(rank) = env_file_rank(&fname, launcher) else { continue };
                if let Some(v) = assigned_value(&text, name)
                    && best.as_ref().is_none_or(|(r, _)| rank >= *r)
                {
                    best = Some((rank, ConfigValue { value: v, file: fname }));
                }
            } else {
                others.push((f, text));
            }
        }
        if let Some((_, v)) = best {
            return Some(v);
        }
        for (f, text) in &others {
            let found = if is_code_file(f) {
                code_default(text, name)
            } else if is_kv_config_file(f) {
                code_default(text, name).or_else(|| assigned_value(text, name))
            } else {
                code_default(text, name)
            };
            if let Some(value) = found {
                let file = f.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                return Some(ConfigValue { value, file });
            }
        }
    }
    None
}

/// Links read from a file without `mode` (written before append mode existed): when the variable
/// holds a list of URLs in the repository's configuration, the link becomes `append`, otherwise
/// `replace`. The decision is stored, so the files are looked at once per link. Returns whether
/// anything changed.
pub fn upgrade_links(project: &mut Project) -> bool {
    let mut changed = false;
    for r in &mut project.repos {
        let root = PathBuf::from(&r.path);
        for def in r.services.values_mut() {
            let (cwd, launcher) = (def.cwd.clone(), def.launcher.clone());
            for l in def.links.iter_mut().filter(|l| l.mode.is_none()) {
                let list = read_config_value(&root, &cwd, &l.env, launcher.as_deref()).is_some_and(|v| url_list(&v.value).is_some());
                l.mode = Some(if list { LinkMode::Append } else { LinkMode::Replace });
                changed = true;
            }
        }
    }
    changed
}

/// Scan every service of the project against the default ports of the other services
/// (including sibling services in the same monorepo repository).
pub fn detect_links(project: &Project, windows: bool) -> Vec<WiringHint> {
    let mut sources: Vec<(String, u16)> = vec![]; // (repo/service, default port)
    for r in &project.repos {
        for (name, def) in &r.services {
            let res = envs::resolve(def, Path::new(&r.path), windows);
            if let Some(p) = res.default_port {
                sources.push((format!("{}/{name}", r.name), p));
            }
        }
    }
    let mut reqs = vec![];
    for r in &project.repos {
        for (name, def) in &r.services {
            let target = format!("{}/{name}", r.name);
            for (short, port) in &sources {
                if *short == target {
                    continue;
                }
                reqs.push(HintRequest {
                    target: target.clone(),
                    source: short.clone(),
                    path: r.path.clone(),
                    cwd: def.cwd.clone(),
                    port: *port,
                });
            }
        }
    }
    scan(&reqs)
}

/// Add the recognised links to the services (links already present for a variable are kept).
/// Returns how many were added.
pub fn fill_links(project: &mut Project, windows: bool) -> usize {
    fill_links_of(project, windows, &|_, _| true)
}

/// [`fill_links`] for the connections to and from new services only (`is_new(repo, service)`): what is stored for the services that were
/// there stays as it is, also a connection that the user removed.
pub fn fill_links_of(project: &mut Project, windows: bool, is_new: &dyn Fn(&str, &str) -> bool) -> usize {
    let new = |short: &str| short.split_once('/').is_some_and(|(r, s)| is_new(r, s));
    let mut found = detect_links(project, windows);
    found.retain(|h| new(&h.target) || new(&h.source));
    let mut added = 0;
    for h in found {
        let Some((repo, svc)) = h.target.split_once('/') else { continue };
        let Some(def) = project.repos.iter_mut().find(|r| r.name == repo).and_then(|r| r.services.get_mut(svc)) else {
            continue;
        };
        if def.links.iter().any(|l| l.env == h.env) {
            continue;
        }
        let host = (h.host != "127.0.0.1").then_some(h.host);
        let mode = if h.list { LinkMode::Append } else { LinkMode::Replace };
        def.links.push(Link { env: h.env, service: h.source, host, auto: true, mode: Some(mode) });
        added += 1;
    }
    added
}

// ---------------------------------------------------------------------------------------------
// proxy targets written as plain literals (no variable controls them)
// ---------------------------------------------------------------------------------------------

/// A dev-server proxy target written as a literal in a config file: no environment variable can change it, so Kovra
/// cannot point it at the environment's own service.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HardcodedTarget {
    /// Path relative to the service's worktree, with `/`.
    pub file: String,
    /// 1-based.
    pub line: u32,
    pub url: String,
    pub port: u16,
}

/// The text with its `//` and `/* */` comments replaced by spaces (line breaks kept), so that offsets and line numbers stay
/// the same. Quoted strings and template literals are left as they are; a `'` or `"` string ends at the end of its line.
pub(crate) fn blank_comments(text: &str) -> String {
    #[derive(PartialEq)]
    enum S {
        Code,
        Str(char),
        Line,
        Block,
    }
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut st = S::Code;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        match st {
            S::Code => {
                if c == '/' && next == Some('/') {
                    st = S::Line;
                    out.push_str("  ");
                    i += 2;
                    continue;
                }
                if c == '/' && next == Some('*') {
                    st = S::Block;
                    out.push_str("  ");
                    i += 2;
                    continue;
                }
                if matches!(c, '\'' | '"' | '`') {
                    st = S::Str(c);
                }
                out.push(c);
            }
            S::Str(q) => {
                out.push(c);
                if c == '\\' {
                    if let Some(n) = next {
                        out.push(n);
                        if n == '\n' && q != '`' {
                            st = S::Code;
                        }
                        i += 2;
                        continue;
                    }
                } else if c == q || (c == '\n' && q != '`') {
                    st = S::Code;
                }
            }
            S::Line => {
                if c == '\n' {
                    st = S::Code;
                    out.push('\n');
                } else {
                    out.push(' ');
                }
            }
            S::Block => {
                if c == '*' && next == Some('/') {
                    st = S::Code;
                    out.push_str("  ");
                    i += 2;
                    continue;
                }
                out.push(if c == '\n' { '\n' } else { ' ' });
            }
        }
        i += 1;
    }
    out
}

/// Byte ranges of the `<name>: { ... }` blocks of a (comment-free) config text (`names`: `proxy|preview`), braces inside strings not
/// counted.
pub(crate) fn named_blocks(code: &str, names: &str) -> Vec<(usize, usize)> {
    let re = Regex::new(&format!(r"\b(?:{names})\s*:\s*\{{")).unwrap();
    let bytes = code.as_bytes();
    let mut out = vec![];
    for m in re.find_iter(code) {
        let start = m.end() - 1;
        let (mut depth, mut quote, mut i) = (0usize, None::<u8>, start);
        while i < bytes.len() {
            let b = bytes[i];
            match quote {
                Some(q) => {
                    if b == b'\\' {
                        i += 1;
                    } else if b == q || (b == b'\n' && q != b'`') {
                        quote = None;
                    }
                }
                None => match b {
                    b'\'' | b'"' | b'`' => quote = Some(b),
                    b'{' => depth += 1,
                    b'}' => {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    _ => {}
                },
            }
            i += 1;
        }
        out.push((start, i.min(bytes.len())));
    }
    out
}

/// `(line, url, port)` of every proxy target in `text` that is a plain loopback literal: `target: 'http://localhost:8101'`, or
/// the short form `'/api': 'http://127.0.0.1:8101'`, inside a `proxy` block. `target: env.X || '...'`,
/// `process.env.X ?? "..."` and template strings with `${...}` are controlled by something else and are not reported.
pub fn literal_proxy_targets(text: &str) -> Vec<(u32, String, u16)> {
    let code = blank_comments(text);
    let url = r"(?P<u>(?:https?|wss?)://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(?P<p>\d{1,5})(?:/[^'`\x22\s]*)?)";
    let patterns = [
        format!(r#"\btarget\s*:\s*['"`]{url}['"`]"#),
        format!(r#"['"`][^'"`\r\n]*['"`]\s*:\s*['"`]{url}['"`]"#),
    ];
    let res: Vec<Regex> = patterns.iter().filter_map(|p| Regex::new(p).ok()).collect();
    let mut found: Vec<(usize, String, u16)> = vec![];
    for (from, to) in named_blocks(&code, "proxy") {
        let block = &code[from..to];
        for re in &res {
            for c in re.captures_iter(block) {
                let (Some(u), Some(p)) = (c.name("u"), c.name("p")) else { continue };
                let Ok(port) = p.as_str().parse::<u16>() else { continue };
                let at = from + u.start();
                if !found.iter().any(|(a, _, _)| *a == at) {
                    found.push((at, u.as_str().to_string(), port));
                }
            }
        }
    }
    found.sort_by_key(|(a, _, _)| *a);
    found.into_iter().map(|(at, url, port)| (code[..at].matches('\n').count() as u32 + 1, url, port)).collect()
}

/// The literal proxy targets in the `vite.config.*` files of a service (its working directory `cwd` below `root`, then
/// `root`). Files are only read.
pub fn hardcoded_targets(root: &Path, cwd: &str) -> Vec<HardcodedTarget> {
    let mut dirs = vec![root.to_path_buf()];
    let cwd = cwd.trim().replace('\\', "/");
    if !cwd.is_empty() && cwd != "." {
        dirs.insert(0, root.join(&cwd));
    }
    let mut out = vec![];
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        let mut files: Vec<PathBuf> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                let name = p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
                name.rsplit_once('.').is_some_and(|(stem, ext)| stem == "vite.config" && CONFIG_EXTS.contains(&ext)) && p.is_file()
            })
            .collect();
        files.sort();
        for f in files {
            if std::fs::metadata(&f).map(|m| m.len() > MAX_FILE).unwrap_or(true) {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&f) else { continue };
            let rel = f.strip_prefix(root).unwrap_or(&f).to_string_lossy().replace('\\', "/");
            for (line, url, port) in literal_proxy_targets(&text) {
                let t = HardcodedTarget { file: rel.clone(), line, url, port };
                if !out.contains(&t) {
                    out.push(t);
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod hardcoded_tests {
    use super::*;

    #[test]
    fn a_literal_target_is_reported_with_its_line() {
        let text = "import { defineConfig } from 'vite'\nexport default defineConfig({\n  server: {\n    proxy: {\n      '/api': {\n        target: 'http://localhost:8101',\n        changeOrigin: true,\n      },\n    },\n  },\n})\n";
        assert_eq!(literal_proxy_targets(text), vec![(6, "http://localhost:8101".to_string(), 8101)]);
        let dq = "server: { proxy: { '/api': { target: \"http://127.0.0.1:9000/v1\" } } }";
        assert_eq!(literal_proxy_targets(dq), vec![(1, "http://127.0.0.1:9000/v1".to_string(), 9000)]);
    }

    #[test]
    fn an_env_driven_target_is_not_reported() {
        let text = "const env = loadEnv(mode, process.cwd())\nexport default {\n  server: { proxy: {\n    '/api': { target: env.VITE_API_PROXY_TARGET || 'http://localhost:8101' },\n    '/auth': { target: process.env.AUTH_TARGET ?? \"http://127.0.0.1:9000\" },\n    '/ws': { target: `http://localhost:${process.env.WS_PORT}`, ws: true },\n  } },\n}\n";
        assert!(literal_proxy_targets(text).is_empty(), "{:?}", literal_proxy_targets(text));
        // a loopback address outside a proxy block is no proxy target
        assert!(literal_proxy_targets("const API = 'http://localhost:8101'\nexport default { server: { port: 5173 } }").is_empty());
        // a remote host is not a local service
        assert!(literal_proxy_targets("server: { proxy: { '/x': { target: 'https://example.com:443' } } }").is_empty());
    }

    #[test]
    fn several_proxies_and_the_short_form() {
        let text = "export default {\n  server: {\n    proxy: {\n      '/api': { target: 'http://localhost:8101', changeOrigin: true },\n      '/auth': {\n        target: env.AUTH || 'http://localhost:9000',\n      },\n      '/files': 'http://127.0.0.1:8200',\n      '/ws': { target: 'ws://[::1]:8300', ws: true },\n    },\n  },\n  preview: { proxy: { '/api': { target: 'http://localhost:8102' } } },\n}\n";
        let got = literal_proxy_targets(text);
        let ports: Vec<(u32, u16)> = got.iter().map(|(l, _, p)| (*l, *p)).collect();
        assert_eq!(ports, vec![(4, 8101), (8, 8200), (9, 8300), (12, 8102)]);
    }

    #[test]
    fn commented_out_targets_are_not_reported() {
        let text = "export default {\n  server: {\n    proxy: {\n      // '/old': { target: 'http://localhost:7000' },\n      /* '/older': {\n        target: 'http://localhost:7001',\n      }, */\n      '/api': { target: 'http://localhost:8101' }, // was 'http://localhost:7002'\n    },\n  },\n}\n";
        assert_eq!(literal_proxy_targets(text), vec![(8, "http://localhost:8101".to_string(), 8101)]);
        // `//` inside a string is no comment
        let s = "server: { proxy: {\n  '/api': { target: 'http://localhost:8101' }, rewrite: (p) => p.replace(/^\\/api/, '') } }";
        assert_eq!(literal_proxy_targets(s).len(), 1);
    }

    #[test]
    fn the_config_files_of_the_service_are_read() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("web")).unwrap();
        std::fs::write(d.path().join("web/vite.config.ts"), "export default {\n server: { proxy: { '/api': { target: 'http://localhost:8101' } } }\n}\n").unwrap();
        std::fs::write(d.path().join("vite.config.js"), "export default { server: { proxy: { '/api': { target: env.X || 'http://localhost:8101' } } } }").unwrap();
        std::fs::write(d.path().join("web/next.config.js"), "proxy: { target: 'http://localhost:1' }").unwrap();
        let got = hardcoded_targets(d.path(), "web");
        assert_eq!(got, vec![HardcodedTarget { file: "web/vite.config.ts".into(), line: 2, url: "http://localhost:8101".into(), port: 8101 }]);
        assert!(hardcoded_targets(d.path(), "").is_empty());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Repo, ServiceDef};
    use std::fs;

    fn dir_with(files: &[(&str, &str)]) -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        for (name, content) in files {
            let p = d.path().join(name);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, content).unwrap();
        }
        d
    }

    fn req(d: &tempfile::TempDir, cwd: &str, port: u16) -> HintRequest {
        HintRequest {
            target: "frontend/web".into(),
            source: "backend/api".into(),
            path: d.path().to_string_lossy().into_owned(),
            cwd: cwd.into(),
            port,
        }
    }

    #[test]
    fn env_file_variable() {
        let d = dir_with(&[(".env.development", "# api\nVITE_API_BASE_URL=http://localhost:8080\nVITE_OTHER=http://localhost:9999\n")]);
        let h = scan(&[req(&d, "", 8080)]);
        assert_eq!(h.len(), 1);
        assert_eq!((h[0].env.as_str(), h[0].host.as_str()), ("VITE_API_BASE_URL", "localhost"));
        assert_eq!(scan(&[req(&d, "", 9999)])[0].env, "VITE_OTHER");
    }

    #[test]
    fn quoted_exported_and_loopback_forms() {
        assert_eq!(env_names_in("export API_URL=\"http://127.0.0.1:8080/api\"", 8080), vec!["API_URL"]);
        assert_eq!(env_names_in("NEXT_PUBLIC_API_URL='https://localhost:3001'", 3001), vec!["NEXT_PUBLIC_API_URL"]);
        assert!(env_names_in("API_URL=http://localhost:80800", 8080).is_empty(), "port must match exactly");
        assert!(env_names_in("API_URL=http://localhost:8081", 8080).is_empty());
        assert!(env_names_in("# API_URL=http://example.com:8080", 8080).is_empty());
        assert_eq!(env_hits_in("A_URL=http://0.0.0.0:80", 80)[0].host, "127.0.0.1");
    }

    #[test]
    fn spring_placeholder_and_yaml() {
        let yml = "auth:\n  base-url: ${AUTH_URL:http://localhost:9000}\n";
        assert_eq!(env_names_in(yml, 9000), vec!["AUTH_URL"]);
        let d = dir_with(&[("src/main/resources/application-local.yml", yml)]);
        assert_eq!(scan(&[req(&d, "", 9000)])[0].env, "AUTH_URL");
        let d = dir_with(&[("src/main/resources/application.properties", "auth.url=${AUTH_BASE_URL:http://localhost:9000}\nplain.url=http://localhost:9000\n")]);
        assert_eq!(scan(&[req(&d, "", 9000)])[0].env, "AUTH_BASE_URL");
        let d = dir_with(&[("src/main/resources/application.yml", "app:\n  api: ${API_URL:http://localhost:8080}\n")]);
        assert_eq!(scan(&[req(&d, "", 8080)])[0].env, "API_URL");
    }

    #[test]
    fn vite_config_fallback_expression() {
        let cfg = "export default { server: { proxy: { '/api': { target: process.env.API_TARGET || 'http://localhost:8080' } } } }";
        let d = dir_with(&[("vite.config.ts", cfg)]);
        assert_eq!(scan(&[req(&d, "", 8080)])[0].env, "API_TARGET");
        // a bare URL without any variable gives nothing to pre-fill
        let d = dir_with(&[("vite.config.ts", "target: 'http://localhost:8080'")]);
        assert!(scan(&[req(&d, "", 8080)]).is_empty());
    }

    const VITE_LOADENV: &str = r#"
import { defineConfig, loadEnv } from 'vite'
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiTarget = env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:8001'
  const authTarget = env.VITE_AUTH_SERVICE_PROXY_TARGET || "http://127.0.0.1:8000"
  return {
    server: {
      port: Number(env.VITE_DEV_PORT) || 3000,
      proxy: {
        '/api': { target: apiTarget, changeOrigin: true },
        '/auth': { target: authTarget },
      },
    },
  }
})
"#;

    #[test]
    fn vite_config_with_loadenv_expressions() {
        let d = dir_with(&[("vite.config.ts", VITE_LOADENV)]);
        assert_eq!(scan(&[req(&d, "", 8001)])[0].env, "VITE_API_PROXY_TARGET");
        assert_eq!(scan(&[req(&d, "", 8000)])[0].env, "VITE_AUTH_SERVICE_PROXY_TARGET");
        assert!(scan(&[req(&d, "", 8002)]).is_empty());
        // nullish coalescing and backticks
        assert_eq!(env_names_in("const t = env.VITE_B ?? `http://localhost:7000`", 7000), vec!["VITE_B"]);
    }

    #[test]
    fn python_environ_get_default_address() {
        let py = "import os\nAUTH = os.environ.get(\"AUTH_SERVICE_URL\", \"http://127.0.0.1:8000\")\nOTHER = os.getenv('OTHER_URL', 'http://localhost:9000')\n";
        assert_eq!(env_names_in(py, 8000), vec!["AUTH_SERVICE_URL"]);
        assert_eq!(env_names_in(py, 9000), vec!["OTHER_URL"]);
        let d = dir_with(&[("config.py", py)]);
        assert_eq!(scan(&[req(&d, "", 8000)])[0].env, "AUTH_SERVICE_URL");
    }

    #[test]
    fn nothing_found_means_nothing_pre_filled() {
        let d = dir_with(&[(".env", "FOO=bar\n"), ("README.md", "VITE_API=http://localhost:8080")]);
        assert!(scan(&[req(&d, "", 8080)]).is_empty());
        let empty = dir_with(&[("a.txt", "x")]);
        assert!(scan(&[req(&empty, "", 8080)]).is_empty());
        let missing = HintRequest { target: "a/b".into(), source: "c/d".into(), path: "Z:/nope/nothing".into(), cwd: String::new(), port: 80 };
        assert!(scan(&[missing]).is_empty());
    }

    #[test]
    fn sub_project_directory_is_scanned_first() {
        let d = dir_with(&[(".env", "ROOT_API=http://localhost:8080\n"), ("apps/web/.env", "WEB_API=http://localhost:8080\n")]);
        assert_eq!(scan(&[req(&d, "apps/web", 8080)])[0].env, "WEB_API");
        assert_eq!(scan(&[req(&d, "", 8080)])[0].env, "ROOT_API");
    }

    #[test]
    fn scanning_is_read_only() {
        let d = dir_with(&[(".env", "A=http://localhost:1\n"), ("vite.config.ts", "x")]);
        let snap = |p: &Path| {
            let mut v: Vec<_> = fs::read_dir(p).unwrap().flatten().map(|e| (e.file_name(), fs::read(e.path()).unwrap())).collect();
            v.sort();
            v
        };
        let before = snap(d.path());
        let _ = scan(&[req(&d, "", 1), req(&d, "", 2)]);
        assert_eq!(before, snap(d.path()));
    }

    #[test]
    fn links_for_a_whole_project() {
        // the real-world shape: frontend reads three variables, backend reads IMAGE_API_PORT, auth is fixed
        let web = dir_with(&[("vite.config.ts", VITE_LOADENV), ("package.json", r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"5"}}"#)]);
        let api = dir_with(&[("run.py", "import os, uvicorn\nuvicorn.run(app, port=int(os.environ.get(\"IMAGE_API_PORT\", 8001)))\n")]);
        let auth = dir_with(&[("run.py", "import uvicorn\nuvicorn.run(app, host='0.0.0.0', port=8000)\n")]);
        let svc = |l: &str| ServiceDef { launcher: Some(l.into()), ..Default::default() };
        let mut p = Project {
            id: "p".into(),
            name: "P".into(),
            repos: vec![
                Repo { name: "web".into(), path: web.path().to_string_lossy().into(), services: [("web".to_string(), svc("vite"))].into() },
                Repo { name: "api".into(), path: api.path().to_string_lossy().into(), services: [("api".to_string(), svc("python-script"))].into() },
                Repo { name: "auth".into(), path: auth.path().to_string_lossy().into(), services: [("api".to_string(), svc("python-script"))].into() },
            ],
            ..Default::default()
        };
        let added = fill_links(&mut p, false);
        assert_eq!(added, 2);
        let links = &p.repos[0].services["web"].links;
        assert!(links.iter().any(|l| l.env == "VITE_API_PROXY_TARGET" && l.service == "api/api" && l.auto));
        assert!(links.iter().any(|l| l.env == "VITE_AUTH_SERVICE_PROXY_TARGET" && l.service == "auth/api"));
        assert!(p.repos[1].services["api"].links.is_empty());
        // running it again adds nothing; hand-made links are never duplicated
        assert_eq!(fill_links(&mut p, false), 0);
    }

    // ---- append mode / list variables ----

    /// The backend `.env` of the bug report.
    const BACKEND_ENV: &str = "AUTH_ALLOWED_ORIGINS=http://127.0.0.1:5174,http://localhost:5174,http://192.0.2.10:5174\nAUTH_SERVICE_BASE_URL=http://127.0.0.1:8000\n";

    #[test]
    fn url_lists_are_recognised() {
        assert_eq!(url_list("http://a:1,http://b:2").unwrap().len(), 2);
        assert_eq!(url_list("\"http://a:1, http://b:2\"  # origins").unwrap(), vec!["http://a:1", "http://b:2"]);
        assert!(url_list("http://a:1").is_none(), "one URL is not a list");
        assert!(url_list("http://a:1,not-a-url").is_none());
        assert!(url_list("").is_none());
    }

    #[test]
    fn a_list_variable_is_recognised_as_append_and_a_single_one_as_replace() {
        let hits = env_hits_in(BACKEND_ENV, 5174);
        assert_eq!(hits.len(), 1);
        assert_eq!((hits[0].name.as_str(), hits[0].host.as_str(), hits[0].list), ("AUTH_ALLOWED_ORIGINS", "127.0.0.1", true));
        let hits = env_hits_in(BACKEND_ENV, 8000);
        assert_eq!((hits[0].name.as_str(), hits[0].list), ("AUTH_SERVICE_BASE_URL", false));
        // the matching URL need not be the first one of the list
        let hits = env_hits_in("ORIGINS=http://10.0.0.1:3000,http://localhost:5174\n", 5174);
        assert_eq!((hits[0].name.as_str(), hits[0].list), ("ORIGINS", true));
        // a single URL with a path is no list
        assert!(!env_hits_in("API=http://localhost:5174/api\n", 5174)[0].list);
    }

    #[test]
    fn links_for_the_backend_env_get_their_modes() {
        let be = dir_with(&[(".env", BACKEND_ENV), ("run.py", "import uvicorn\nuvicorn.run(app, port=8001)\n")]);
        let fe = dir_with(&[("package.json", r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"5"}}"#), ("vite.config.ts", "export default { server: { port: 5174 } }")]);
        let auth = dir_with(&[("run.py", "import uvicorn\nuvicorn.run(app, port=8000)\n")]);
        let svc = |l: &str| ServiceDef { launcher: Some(l.into()), port: None, ..Default::default() };
        let mut fe_def = svc("vite");
        fe_def.port = Some(5174);
        let mut p = Project {
            id: "p".into(),
            name: "P".into(),
            repos: vec![
                Repo { name: "backend".into(), path: be.path().to_string_lossy().into(), services: [("api".to_string(), svc("python-script"))].into() },
                Repo { name: "frontend".into(), path: fe.path().to_string_lossy().into(), services: [("web".to_string(), fe_def)].into() },
                Repo { name: "auth".into(), path: auth.path().to_string_lossy().into(), services: [("api".to_string(), svc("python-script"))].into() },
            ],
            ..Default::default()
        };
        assert_eq!(fill_links(&mut p, false), 2);
        let links = &p.repos[0].services["api"].links;
        let origins = links.iter().find(|l| l.env == "AUTH_ALLOWED_ORIGINS").unwrap();
        assert_eq!((origins.service.as_str(), origins.mode, origins.host_or_default()), ("frontend/web", Some(LinkMode::Append), "127.0.0.1"));
        let base = links.iter().find(|l| l.env == "AUTH_SERVICE_BASE_URL").unwrap();
        assert_eq!((base.service.as_str(), base.mode), ("auth/api", Some(LinkMode::Replace)));
    }

    #[test]
    fn config_value_follows_the_framework_priority() {
        let files = [(".env", "A=http://base:1\n"), (".env.local", "A=http://local:2\n"), (".env.development", "A=http://dev:3\n"), (".env.production", "A=http://prod:4\n"), (".env.example", "A=http://example:5\n")];
        let d = dir_with(&files);
        let v = |launcher: Option<&str>| read_config_value(d.path(), "", "A", launcher).unwrap();
        assert_eq!((v(Some("vite")).value.as_str(), v(Some("vite")).file.as_str()), ("http://dev:3", ".env.development"));
        assert_eq!(v(None).value, "http://dev:3");
        // Next.js: `.env.local` beats `.env.development`
        assert_eq!(v(Some("next")).value, "http://local:2");
        // the most specific file wins
        let d2 = dir_with(&[(".env", "A=1\n"), (".env.development.local", "A=9\n"), (".env.local", "A=2\n")]);
        assert_eq!(read_config_value(d2.path(), "", "A", Some("next")).unwrap().value, "9");
        assert_eq!(read_config_value(d2.path(), "", "B", None), None);
    }

    #[test]
    fn config_value_cleaning_and_code_defaults() {
        let d = dir_with(&[(".env", "export A=\"http://a:1,http://b:2\" # note\nB='x y'\nC=plain # c\nA2=1\n")]);
        let get = |n: &str| read_config_value(d.path(), "", n, None).map(|v| v.value);
        assert_eq!(get("A").as_deref(), Some("http://a:1,http://b:2"));
        assert_eq!(get("B").as_deref(), Some("x y"));
        assert_eq!(get("C").as_deref(), Some("plain"));
        // the program's own fallback counts when no env file defines the variable
        let d = dir_with(&[("vite.config.ts", VITE_LOADENV)]);
        assert_eq!(read_config_value(d.path(), "", "VITE_API_PROXY_TARGET", Some("vite")).unwrap().value, "http://127.0.0.1:8001");
        let d = dir_with(&[("config.py", "AUTH = os.environ.get(\"AUTH_SERVICE_URL\", \"http://127.0.0.1:8000\")\n")]);
        assert_eq!(read_config_value(d.path(), "", "AUTH_SERVICE_URL", None).unwrap().value, "http://127.0.0.1:8000");
        let d = dir_with(&[("src/main/resources/application.yml", "a: ${AUTH_URL:http://localhost:9000}\n")]);
        assert_eq!(read_config_value(d.path(), "", "AUTH_URL", None).unwrap().value, "http://localhost:9000");
        // a sub-project directory is looked at first
        let d = dir_with(&[(".env", "A=root\n"), ("apps/web/.env", "A=web\n")]);
        assert_eq!(read_config_value(d.path(), "apps/web", "A", None).unwrap().value, "web");
        let before = fs::read(d.path().join(".env")).unwrap();
        let _ = read_config_value(d.path(), "", "A", None);
        assert_eq!(before, fs::read(d.path().join(".env")).unwrap(), "read only");
    }

    #[test]
    fn links_without_a_mode_are_upgraded_from_the_files() {
        let be = dir_with(&[(".env", BACKEND_ENV)]);
        let link = |env: &str| Link { env: env.into(), service: "x/y".into(), host: None, auto: true, mode: None };
        let mut p = Project {
            id: "p".into(),
            name: "P".into(),
            repos: vec![Repo {
                name: "backend".into(),
                path: be.path().to_string_lossy().into(),
                services: [("api".to_string(), ServiceDef { links: vec![link("AUTH_ALLOWED_ORIGINS"), link("AUTH_SERVICE_BASE_URL"), link("NOT_THERE")], ..Default::default() })].into(),
            }],
            ..Default::default()
        };
        assert!(upgrade_links(&mut p));
        let modes: Vec<_> = p.repos[0].services["api"].links.iter().map(|l| l.mode).collect();
        assert_eq!(modes, vec![Some(LinkMode::Append), Some(LinkMode::Replace), Some(LinkMode::Replace)]);
        assert!(!upgrade_links(&mut p), "decided once");
    }

    #[test]
    fn scan_respects_env_file_rank_and_supports_ws() {
        // .env.example and .env.production are ignored; .env.development.local shadows .env
        let d = dir_with(&[
            (".env", "API_URL=http://localhost:8000\nWS_URL=ws://localhost:8002/ws\n"),
            (".env.example", "EXAMPLE_URL=http://localhost:7777\n"),
            (".env.production", "PROD_URL=http://localhost:7778\n"),
            (".env.development.local", "API_URL=http://localhost:8001\n"),
        ]);
        assert!(scan(&[req(&d, "", 7777)]).is_empty(), ".env.example skipped");
        assert!(scan(&[req(&d, "", 7778)]).is_empty(), ".env.production skipped");
        assert!(scan(&[req(&d, "", 8000)]).is_empty(), "shadowed by .env.development.local");
        assert_eq!(scan(&[req(&d, "", 8001)])[0].env, "API_URL");
        assert_eq!(scan(&[req(&d, "", 8002)])[0].env, "WS_URL");
        assert_eq!(env_names_in("WSS=wss://127.0.0.1:9443/socket", 9443), vec!["WSS"]);
    }

    #[test]
    fn read_config_value_uses_code_default_for_source_files() {
        let d = dir_with(&[("config.py", "AUTH_SERVICE_URL = os.environ.get(\"AUTH_SERVICE_URL\", \"http://127.0.0.1:8000\")\nRAW_ONLY = some_fn()\n")]);
        assert_eq!(read_config_value(d.path(), "", "AUTH_SERVICE_URL", None).unwrap().value, "http://127.0.0.1:8000");
        assert_eq!(read_config_value(d.path(), "", "RAW_ONLY", None), None, "must not return raw code expression");
    }

    #[test]
    fn every_variable_that_points_at_the_service_is_found() {
        let d = dir_with(&[
            (".env", "VITE_API_URL=http://localhost:8000\nVITE_WS_URL=ws://localhost:8000/ws\nVITE_STAGING=https://staging.example.com\nOTHER=http://localhost:9000\n"),
            ("vite.config.ts", "const a = env.VITE_PROXY || 'http://127.0.0.1:8000'\nconst b = env.VITE_STAGING || 'http://localhost:8000'\nconst c = env.VITE_API_URL || 'http://localhost:8000'\n"),
        ]);
        let names = |port: u16| scan(&[req(&d, "", port)]).into_iter().map(|h| h.env).collect::<Vec<_>>();
        assert_eq!(names(8000), ["VITE_API_URL", "VITE_WS_URL", "VITE_PROXY"], "not the one that the .env file points elsewhere");
        assert_eq!(names(9000), ["OTHER"]);
    }

    #[test]
    fn links_of_new_services_leave_the_stored_ones_alone() {
        let web = dir_with(&[(".env", "VITE_API_URL=http://localhost:8000\nVITE_WS_URL=ws://localhost:8000/ws\nVITE_AUTH=http://localhost:9000\n")]);
        let other = dir_with(&[(".env", "BACK=http://localhost:8000\n")]);
        let svc = |port: u16| ServiceDef { launcher: Some("custom".into()), cmd: "x".into(), port: Some(port), ..Default::default() };
        let repo = |name: &str, d: &tempfile::TempDir, def: ServiceDef| Repo { name: name.into(), path: d.path().to_string_lossy().into(), services: [("s".to_string(), def)].into() };
        let mut web_def = svc(5173);
        web_def.links = vec![Link { env: "VITE_API_URL".into(), service: "api/s".into(), host: None, auto: true, mode: Some(LinkMode::Replace) }];
        let mut p = Project { name: "P".into(), repos: vec![repo("web", &web, web_def), repo("api", &other, svc(8000)), repo("auth", &other, svc(9000))], ..Default::default() };
        let envs = |p: &Project, r: usize| p.repos[r].services["s"].links.iter().map(|l| l.env.clone()).collect::<Vec<_>>();
        assert_eq!(fill_links_of(&mut p, false, &|r, _| r == "auth"), 2);
        assert_eq!(envs(&p, 0), ["VITE_API_URL", "VITE_AUTH"], "the new service is connected, the variable that was not linked stays that way");
        assert_eq!(envs(&p, 2), ["BACK"]);
        assert_eq!(fill_links(&mut p, false), 1);
        assert_eq!(envs(&p, 0), ["VITE_API_URL", "VITE_AUTH", "VITE_WS_URL"], "found when the user asks for it");
    }

    #[test]
    fn detect_links_allows_monorepo_intra_repo_links() {
        let mono = dir_with(&[
            ("apps/web/.env", "VITE_API_URL=http://localhost:8001\n"),
            ("apps/web/package.json", r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"5"}}"#),
            ("apps/api/run.py", "import uvicorn\nuvicorn.run(app, port=8001)\n"),
        ]);
        let web = ServiceDef { launcher: Some("vite".into()), cwd: "apps/web".into(), ..Default::default() };
        let api = ServiceDef { launcher: Some("python-script".into()), cwd: "apps/api".into(), ..Default::default() };
        let mut p = Project {
            id: "p".into(),
            name: "P".into(),
            repos: vec![Repo {
                name: "mono".into(),
                path: mono.path().to_string_lossy().into(),
                services: [("web".to_string(), web), ("api".to_string(), api)].into(),
            }],
            ..Default::default()
        };
        assert_eq!(fill_links(&mut p, false), 1);
        let link = &p.repos[0].services["web"].links[0];
        assert_eq!((link.env.as_str(), link.service.as_str()), ("VITE_API_URL", "mono/api"));
    }
}
