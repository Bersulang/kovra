//! Launch presets ("启动方式预置清单"): how to start the common Java / Python / JS / TS / Go / .NET / Ruby / PHP / Rust frameworks.
//!
//! The same list drives both automatic detection (`detect.rs`) and the drop-down in the wizard.
//! Platform differences (`mvnw.cmd`, `gradlew.bat`, virtualenv paths) are handled here. Nothing in
//! this module writes to the user's files.

use crate::model::ServiceDef;
use regex::Regex;
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Category {
    Frontend,
    Backend,
}

impl Category {
    /// Default service name for a single-service repository.
    pub fn default_service_name(self) -> &'static str {
        match self {
            Category::Frontend => "web",
            Category::Backend => "api",
        }
    }
}

pub const GROUP_JAVA: &str = "Java";
pub const GROUP_PYTHON: &str = "Python";
pub const GROUP_JS: &str = "JavaScript / TypeScript";
pub const GROUP_GO: &str = "Go";
pub const GROUP_DOTNET: &str = ".NET";
pub const GROUP_RUBY: &str = "Ruby";
pub const GROUP_PHP: &str = "PHP";
pub const GROUP_RUST: &str = "Rust";

/// One entry of the preset list. `port_env = None` means the port is passed as `{{port}}` in the command.
pub struct Spec {
    pub id: &'static str,
    pub name: &'static str,
    pub group: &'static str,
    pub category: Category,
    pub port_env: Option<&'static str>,
    pub default_port: u16,
}

const fn spec(
    id: &'static str,
    name: &'static str,
    group: &'static str,
    category: Category,
    port_env: Option<&'static str>,
    default_port: u16,
) -> Spec {
    Spec { id, name, group, category, port_env, default_port }
}

use Category::{Backend, Frontend};

pub const SPECS: &[Spec] = &[
    // Java
    spec("spring-boot-maven", "Spring Boot · Maven", GROUP_JAVA, Backend, Some("SERVER_PORT"), 8080),
    spec("spring-boot-gradle", "Spring Boot · Gradle", GROUP_JAVA, Backend, Some("SERVER_PORT"), 8080),
    spec("quarkus-maven", "Quarkus · Maven", GROUP_JAVA, Backend, Some("QUARKUS_HTTP_PORT"), 8080),
    spec("quarkus-gradle", "Quarkus · Gradle", GROUP_JAVA, Backend, Some("QUARKUS_HTTP_PORT"), 8080),
    spec("micronaut", "Micronaut", GROUP_JAVA, Backend, Some("MICRONAUT_SERVER_PORT"), 8080),
    // Python
    spec("django", "Django", GROUP_PYTHON, Backend, None, 8000),
    spec("fastapi", "FastAPI", GROUP_PYTHON, Backend, None, 8000),
    spec("flask", "Flask", GROUP_PYTHON, Backend, None, 5000),
    spec("streamlit", "Streamlit", GROUP_PYTHON, Backend, None, 8501),
    spec("uvicorn", "ASGI · Uvicorn", GROUP_PYTHON, Backend, None, 8000),
    spec("python-script", "Python 脚本", GROUP_PYTHON, Backend, None, 8000),
    // JavaScript / TypeScript
    spec("vite", "Vite", GROUP_JS, Frontend, None, 5173),
    spec("next", "Next.js", GROUP_JS, Frontend, None, 3000),
    spec("nuxt", "Nuxt", GROUP_JS, Frontend, None, 3000),
    spec("cra", "Create React App", GROUP_JS, Frontend, Some("PORT"), 3000),
    spec("vue-cli", "Vue CLI", GROUP_JS, Frontend, None, 8080),
    spec("angular", "Angular", GROUP_JS, Frontend, None, 4200),
    spec("astro", "Astro", GROUP_JS, Frontend, None, 4321),
    spec("remix", "Remix", GROUP_JS, Frontend, Some("PORT"), 3000),
    spec("umi", "Umi", GROUP_JS, Frontend, Some("PORT"), 8000),
    spec("nestjs", "NestJS", GROUP_JS, Backend, Some("PORT"), 3000),
    spec("node", "Node 服务", GROUP_JS, Backend, Some("PORT"), 3000),
    // Go
    spec("go", "Go", GROUP_GO, Backend, Some("PORT"), 8080),
    // .NET
    spec("dotnet", "ASP.NET Core", GROUP_DOTNET, Backend, None, 5000),
    // Ruby
    spec("rails", "Ruby on Rails", GROUP_RUBY, Backend, None, 3000),
    // PHP
    spec("laravel", "PHP Laravel", GROUP_PHP, Backend, None, 8000),
    // Rust
    spec("rust", "Rust（actix-web / axum / rocket / warp）", GROUP_RUST, Backend, Some("PORT"), 8080),
];

pub fn find_spec(id: &str) -> Option<&'static Spec> {
    SPECS.iter().find(|s| s.id == id)
}

/// What the front end needs for the "启动方式" drop-down.
#[derive(Debug, Clone, Serialize)]
pub struct LauncherInfo {
    pub id: String,
    pub name: String,
    pub group: String,
    pub category: Category,
    /// `env` (port written into `port_env`), `arg` (`{{port}}` inside the command) or `script` (read from the script).
    pub port_mode: String,
    pub port_env: Option<String>,
    pub default_port: u16,
    /// Command with nothing detected from a repository (plain `npm`, `mvn`, `python`, ...).
    pub cmd: String,
    /// What "配置文件变动时自动重启" watches when it is switched on (empty: the dev server reads its configuration again itself).
    pub restart_patterns: Vec<String>,
}

/// The name the interface shows: the table is `const`, so the two names that are words (not product names) are put in
/// the interface language here.
fn shown_name(s: &Spec) -> &'static str {
    match s.id {
        "python-script" => crate::tr!("Python 脚本", "Python script"),
        "node" => crate::tr!("Node 服务", "Node service"),
        _ => s.name,
    }
}

pub fn list(windows: bool) -> Vec<LauncherInfo> {
    let generic = Ctx::generic(windows);
    SPECS
        .iter()
        .map(|s| LauncherInfo {
            id: s.id.into(),
            name: shown_name(s).into(),
            group: s.group.into(),
            category: s.category,
            port_mode: match (s.port_env, s.id) {
                (_, "python-script") => "script",
                (Some(_), _) => "env",
                _ => "arg",
            }
            .into(),
            port_env: s.port_env.map(Into::into),
            default_port: s.default_port,
            cmd: build(s.id, &generic).map(|d| d.cmd).unwrap_or_default(),
            restart_patterns: crate::cfgwatch::restart_patterns_for(Some(s.id)).iter().map(|p| p.to_string()).collect(),
        })
        .collect()
}

// ---------------------------------------------------------------------------------------------
// context: what is in the project directory (read only)
// ---------------------------------------------------------------------------------------------

/// `dir` is the directory the service runs in; `root` the repository root (wrappers and lock files
/// are also looked up there). With `dir = None` nothing is read: the result is the generic command.
pub struct Ctx<'a> {
    pub dir: Option<&'a Path>,
    pub root: Option<&'a Path>,
    pub windows: bool,
}

#[derive(Clone, Copy)]
enum Tool {
    Maven,
    Gradle,
}

enum Runner {
    Uv,
    Poetry,
    Pipenv,
    Venv(String),
    Plain(String),
}

impl<'a> Ctx<'a> {
    pub fn generic(windows: bool) -> Ctx<'static> {
        Ctx { dir: None, root: None, windows }
    }

    pub fn at(dir: &'a Path, root: &'a Path, windows: bool) -> Ctx<'a> {
        Ctx { dir: Some(dir), root: Some(root), windows }
    }

    pub fn read(&self, name: &str) -> Option<String> {
        std::fs::read_to_string(self.dir?.join(name)).ok()
    }

    pub fn exists(&self, name: &str) -> bool {
        self.dir.is_some_and(|d| d.join(name).exists())
    }

    fn exists_up(&self, name: &str) -> bool {
        self.exists(name) || self.root.is_some_and(|r| r.join(name).exists())
    }

    fn rel_depth(dir: &Path, root: &Path) -> usize {
        dir.strip_prefix(root)
            .map(|p| p.components().filter(|c| matches!(c, std::path::Component::Normal(_))).count())
            .unwrap_or(1)
    }

    fn wrapper(&self, tool: Tool) -> String {
        let (unix, win, plain) = match tool {
            Tool::Maven => ("mvnw", "mvnw.cmd", "mvn"),
            Tool::Gradle => ("gradlew", "gradlew.bat", "gradle"),
        };
        let here = |d: &Path| d.join(unix).exists() || d.join(win).exists();
        let Some(dir) = self.dir else { return plain.into() };
        if here(dir) {
            return if self.windows { win.into() } else { format!("./{unix}") };
        }
        if let Some(root) = self.root
            && root != dir
            && here(root)
        {
            let depth = Self::rel_depth(dir, root);
            if depth == 0 {
                return if self.windows { win.into() } else { format!("./{unix}") };
            }
            return if self.windows {
                format!("{}{win}", "..\\".repeat(depth))
            } else {
                format!("{}{unix}", "../".repeat(depth))
            };
        }
        plain.into()
    }

    fn package_manager(&self) -> &'static str {
        if self.exists_up("pnpm-lock.yaml") {
            "pnpm"
        } else if self.exists_up("yarn.lock") {
            "yarn"
        } else if self.exists_up("bun.lockb") || self.exists_up("bun.lock") {
            "bun"
        } else {
            "npm"
        }
    }

    /// `<pm> <script> [extra]`; npm needs `run` and `--` before extra arguments.
    fn run_script(&self, script: &str, extra: Option<&str>) -> String {
        match (self.package_manager(), extra) {
            ("npm", None) => format!("npm run {script}"),
            ("npm", Some(e)) => format!("npm run {script} -- {e}"),
            ("bun", None) => format!("bun run {script}"),
            ("bun", Some(e)) => format!("bun run {script} {e}"),
            (pm, None) => format!("{pm} {script}"),
            (pm, Some(e)) => format!("{pm} {script} {e}"),
        }
    }

    fn python(&self) -> &'static str {
        if self.windows { "python" } else { "python3" }
    }

    fn runner(&self) -> Runner {
        if self.exists_up("uv.lock") {
            return Runner::Uv;
        }
        if self.exists_up("poetry.lock") {
            return Runner::Poetry;
        }
        if self.exists_up("Pipfile") {
            return Runner::Pipenv;
        }
        for venv in [".venv", "venv"] {
            let (rel, shown) = if self.windows {
                (format!("{venv}/Scripts/python.exe"), format!("{venv}\\Scripts\\python.exe"))
            } else {
                (format!("{venv}/bin/python"), format!("{venv}/bin/python"))
            };
            if self.exists(&rel) {
                return Runner::Venv(shown);
            }
            if let (Some(dir), Some(root)) = (self.dir, self.root)
                && root != dir
                && root.join(&rel).exists()
            {
                let depth = Self::rel_depth(dir, root);
                if depth == 0 {
                    return Runner::Venv(shown);
                }
                let up = if self.windows {
                    format!("{}{shown}", "..\\".repeat(depth))
                } else {
                    format!("{}{shown}", "../".repeat(depth))
                };
                return Runner::Venv(up);
            }
        }
        Runner::Plain(self.python().into())
    }

    /// Run a Python module that also installs a console script (`uvicorn`, `flask`, `streamlit`).
    fn py_module(&self, module: &str, args: &str) -> String {
        match self.runner() {
            Runner::Uv => format!("uv run {module} {args}"),
            Runner::Poetry => format!("poetry run {module} {args}"),
            Runner::Pipenv => format!("pipenv run {module} {args}"),
            Runner::Venv(py) | Runner::Plain(py) => format!("{py} -m {module} {args}"),
        }
    }

    pub fn py_script(&self, script: &str, args: &str) -> String {
        match self.runner() {
            Runner::Uv => format!("uv run python {script} {args}"),
            Runner::Poetry => format!("poetry run python {script} {args}"),
            Runner::Pipenv => format!("pipenv run python {script} {args}"),
            Runner::Venv(py) | Runner::Plain(py) => format!("{py} {script} {args}"),
        }
    }
}

// ---------------------------------------------------------------------------------------------
// building a service definition for a preset
// ---------------------------------------------------------------------------------------------

/// The service definition for preset `id` in the project described by `cx` (`cwd` is left empty).
pub fn build(id: &str, cx: &Ctx) -> Option<ServiceDef> {
    build_with(id, cx, None)
}

/// Like [`build`], with the `package.json` script chosen by the user (JS presets only).
pub fn build_with(id: &str, cx: &Ctx, script: Option<&str>) -> Option<ServiceDef> {
    let spec = find_spec(id)?;
    let mut port_env_found: Option<String> = None;
    let mut port_is_none = false;
    let (cmd, port) = match id {
        "spring-boot-maven" => (format!("{} spring-boot:run", cx.wrapper(Tool::Maven)), spring_port_in(cx)),
        "spring-boot-gradle" => (format!("{} bootRun", cx.wrapper(Tool::Gradle)), spring_port_in(cx)),
        "quarkus-maven" => (format!("{} quarkus:dev", cx.wrapper(Tool::Maven)), spec.default_port),
        "quarkus-gradle" => (format!("{} quarkusDev", cx.wrapper(Tool::Gradle)), spec.default_port),
        "micronaut" => {
            let gradle = cx.exists("build.gradle") || cx.exists("build.gradle.kts");
            let cmd = if gradle && !cx.exists("pom.xml") {
                format!("{} run", cx.wrapper(Tool::Gradle))
            } else {
                format!("{} mn:run", cx.wrapper(Tool::Maven))
            };
            (cmd, spec.default_port)
        }
        "django" => (cx.py_script("manage.py", "runserver {{port}}").trim_end().to_string(), spec.default_port),
        "fastapi" => {
            let (module, var) = find_py_entry(cx, &["FastAPI(", "Starlette("], &["main.py", "app.py", "app/main.py", "src/main.py"]).unwrap_or(("main".into(), "app".into()));
            (cx.py_module("uvicorn", &format!("{module}:{var} --reload --port {{{{port}}}}")), spec.default_port)
        }
        "flask" => {
            let app_arg = match find_py_entry(cx, &["Flask("], &["app.py", "main.py", "wsgi.py", "app/__init__.py", "src/app.py"]) {
                Some((module, var)) if var == "app" => format!("--app {module} "),
                Some((module, var)) => format!("--app {module}:{var} "),
                None => String::new(),
            };
            (cx.py_module("flask", &format!("{app_arg}run --port {{{{port}}}}")), spec.default_port)
        }
        "streamlit" => {
            let entry = ["streamlit_app.py", "app.py", "main.py", "Home.py"]
                .into_iter()
                .find(|f| cx.exists(f))
                .unwrap_or("app.py");
            (cx.py_module("streamlit", &format!("run {entry} --server.port {{{{port}}}}")), spec.default_port)
        }
        "uvicorn" => {
            let module = ["main", "app", "app.main", "src.main"]
                .into_iter()
                .find(|m| cx.exists(&format!("{}.py", m.replace('.', "/"))))
                .unwrap_or("main");
            (cx.py_module("uvicorn", &format!("{module}:app --port {{{{port}}}}")), spec.default_port)
        }
        "python-script" => {
            let entry = py_entry(cx).unwrap_or_else(|| "run.py".into());
            let entry = entry.as_str();
            let found = cx.read(entry).map(|t| scan_py_port(&t)).unwrap_or_default();
            port_env_found = found.env;
            port_is_none = found.port.is_none() && port_env_found.is_none();
            (cx.py_script(entry, "").trim_end().to_string(), found.port.unwrap_or(spec.default_port))
        }
        "vite" | "nuxt" | "astro" | "vue-cli" => {
            let found = js_config_port(cx);
            port_env_found = found.env;
            (node_cmd(cx, id, script, Some("--port {{port}}")), found.port.unwrap_or(spec.default_port))
        }
        "next" => (node_cmd(cx, id, script, Some("-p {{port}}")), spec.default_port),
        "angular" => (node_cmd(cx, id, script, Some("--port {{port}}")), spec.default_port),
        "cra" | "remix" | "umi" | "nestjs" | "node" => {
            let found = js_entry_port(cx);
            port_env_found = found.env;
            (node_cmd(cx, id, script, None), found.port.unwrap_or(spec.default_port))
        }
        "go" => ("go run .".to_string(), spec.default_port),
        "dotnet" => ("dotnet run --urls http://127.0.0.1:{{port}}".to_string(), spec.default_port),
        "rails" => ("bin/rails server -p {{port}}".to_string(), spec.default_port),
        "laravel" => ("php artisan serve --port={{port}}".to_string(), spec.default_port),
        "rust" => ("cargo run".to_string(), spec.default_port),
        _ => return None,
    };
    Some(ServiceDef {
        launcher: Some(id.to_string()),
        cmd,
        port: if port_is_none { None } else { Some(port) },
        port_env: port_env_found.or(spec.port_env.map(Into::into)),
        ..Default::default()
    })
}

fn spring_port_in(cx: &Ctx) -> u16 {
    cx.dir.map(spring_port).unwrap_or(8080)
}

/// Script names to try for a JS preset, most likely first.
fn script_candidates(id: &str) -> &'static [&'static str] {
    match id {
        "vue-cli" => &["serve", "dev", "start"],
        "cra" | "angular" => &["start", "dev", "serve"],
        "nestjs" => &["start:dev", "dev", "start"],
        _ => &["dev", "serve", "start"],
    }
}

/// The scripts of `package.json`, in file order.
pub fn package_scripts(cx: &Ctx) -> Vec<String> {
    let Some(text) = cx.read("package.json") else { return vec![] };
    let Ok(pkg) = serde_json::from_str::<serde_json::Value>(&text) else { return vec![] };
    pkg.get("scripts")
        .and_then(|s| s.as_object())
        .map(|o| o.keys().cloned().collect())
        .unwrap_or_default()
}

/// The first of the preferred scripts that exists in `package.json`; failing that, a script whose
/// name starts with `dev`, `start` or `serve` (`dev:local`, `start:dev` ...).
pub fn node_script(cx: &Ctx, id: &str) -> Option<String> {
    let scripts = package_scripts(cx);
    if scripts.is_empty() {
        return None;
    }
    if let Some(s) = script_candidates(id).iter().find(|s| scripts.iter().any(|x| x == **s)) {
        return Some(s.to_string());
    }
    scripts.iter().find(|s| ["dev", "start", "serve"].iter().any(|p| s.starts_with(p))).cloned()
}

fn node_cmd(cx: &Ctx, id: &str, script: Option<&str>, extra: Option<&str>) -> String {
    let script = script
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .or_else(|| node_script(cx, id))
        .unwrap_or_else(|| script_candidates(id)[0].to_string());
    cx.run_script(&script, extra)
}

// ---------------------------------------------------------------------------------------------
// ports written in project files
// ---------------------------------------------------------------------------------------------

/// What a project file says about the port its program listens on.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PortFound {
    /// The variable the program reads (`APP_PORT`).
    pub env: Option<String>,
    /// The default port (the fallback of that variable, or a hard-coded port).
    pub port: Option<u16>,
}

/// Prefixes of variables that name the port of some infrastructure (database, cache, queue ...), not of the
/// service itself. Only generic infrastructure belongs here: a project's own service names do not.
const INFRA_PORT_PREFIXES: &[&str] = &[
    "DB_", "PG_", "POSTGRES_", "MYSQL_", "REDIS_", "MONGO_", "SMTP_", "MAIL_",
    "KAFKA_", "RABBIT", "AMQP_", "PROXY_", "MINIO_", "S3_", "ELASTIC", "ES_",
    "NATS_", "ETCD_", "CONSUL_", "ZOOKEEPER_", "MEMCACHED_", "CLICKHOUSE_", "MSSQL_", "ORACLE_",
];

fn is_infra_port_env(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    INFRA_PORT_PREFIXES.iter().any(|p| upper.starts_with(p))
}

fn first_port_after(text: &str, from: usize, min_digits: usize) -> Option<u16> {
    let end = text[from..].find('\n').map(|i| from + i).unwrap_or(text.len());
    let re = Regex::new(&format!(r"\b(\d{{{min_digits},5}})\b")).ok()?;
    re.captures(&text[from..end]).and_then(|c| c[1].parse().ok())
}

/// Ports of databases, caches and queues: a `port=` with one of them is a connection to it, not what a service listens on.
const INFRA_PORTS: &[u16] = &[1433, 1521, 3306, 5432, 5672, 6379, 9092, 9200, 11211, 27017];

/// The text with its whole-line comments left empty.
fn without_py_comments(text: &str) -> String {
    text.lines().map(|l| if l.trim_start().starts_with('#') { "" } else { l }).collect::<Vec<_>>().join("\n")
}

/// What is between the parenthesis at `open` and the one that closes it.
fn call_args(text: &str, open: usize) -> &str {
    let (mut depth, mut quote) = (0usize, None::<u8>);
    let bytes = text.as_bytes();
    let mut i = open;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(_) if b == b'\\' => i += 1,
            Some(q) if b == q => quote = None,
            Some(_) => {}
            None => match b {
                b'\'' | b'"' => quote = Some(b),
                b'(' | b'[' | b'{' => depth += 1,
                b')' | b']' | b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        return &text[open + 1..i];
                    }
                }
                _ => {}
            },
        }
        i += 1;
    }
    &text[(open + 1).min(text.len())..]
}

/// The arguments of a call, cut at the commas between them.
fn split_args(args: &str) -> Vec<&str> {
    let (mut depth, mut quote, mut from, mut escaped) = (0i32, None::<char>, 0, false);
    let mut out = vec![];
    for (i, c) in args.char_indices() {
        if std::mem::take(&mut escaped) {
            continue;
        }
        match (quote, c) {
            (Some(_), '\\') => escaped = true,
            (Some(q), _) if c == q => quote = None,
            (Some(_), _) => {}
            (None, '\'' | '"') => quote = Some(c),
            (None, '(' | '[' | '{') => depth += 1,
            (None, ')' | ']' | '}') => depth -= 1,
            (None, ',') if depth == 0 => {
                out.push(args[from..i].trim());
                from = i + 1;
            }
            _ => {}
        }
    }
    out.push(args[from..].trim());
    out
}

/// The function that the argument at `at` is given to: `redis.Redis` for `redis.Redis(host="x", port=6379)`.
fn callee_at(text: &str, at: usize) -> &str {
    let mut depth = 0;
    for (i, c) in text[..at].char_indices().rev() {
        match c {
            ')' | ']' | '}' => depth += 1,
            '(' | '[' | '{' if depth > 0 => depth -= 1,
            '(' => {
                let before = text[..i].trim_end();
                let from = before.rfind(|c: char| !(c.is_alphanumeric() || c == '_' || c == '.')).map(|k| k + before[k..].chars().next().map_or(1, char::len_utf8)).unwrap_or(0);
                return &before[from..];
            }
            '[' | '{' => return "",
            _ => {}
        }
    }
    ""
}

/// Names of what connects to a database, cache, queue or mail server: a port given to one of these is not the program's own.
const CLIENT_NAMES: &str = r"(?i)redis|connect|client|engine|pool|smtp|mongo|kafka|rabbit|sentinel|database";

/// A port number written into a Python script (`port=8000`, `PORT = 5000`), other than the port of a database, cache or queue the
/// program connects to.
pub fn py_hard_port(text: &str) -> Option<u16> {
    let hard = Regex::new(r"(?m)(?:\bport\s*=\s*|^\s*([A-Z_]*PORT)\s*=\s*)(\d{2,5})\b").unwrap();
    let client = Regex::new(&format!("{CLIENT_NAMES}|^dict$")).unwrap();
    for c in hard.captures_iter(text) {
        let Ok(p) = c[2].parse::<u16>() else { continue };
        let other = match c.get(1) {
            Some(var) => is_infra_port_env(var.as_str()),
            None => INFRA_PORTS.contains(&p) || client.is_match(callee_at(text, c.get(0).unwrap().start())),
        };
        if !other {
            return Some(p);
        }
    }
    None
}

/// The variable names that can carry a port, as Python reads them: `environ.get("APP_PORT"`, `getenv('PORT'`, `environ["PORT"`.
const PY_ENV_PORT: &str = r#"(?:environ\.get|getenv|environ\s*\[)\s*\(?\s*["']((?:[A-Za-z][A-Za-z0-9_]*_)?PORT(?:_[A-Za-z0-9_]+)?)["']"#;

/// The port an expression stands for: a number, a variable of the environment with its default, or a name the script gives one of
/// these (`PORT = int(os.getenv("APP_PORT", 8001))`).
fn py_port_value(text: &str, expr: &str, hops: u8) -> Option<PortFound> {
    if let Some(c) = Regex::new(PY_ENV_PORT).unwrap().captures(expr) {
        let after = &expr[c.get(0).unwrap().end()..];
        let def = Regex::new(r"\b(\d{2,5})\b").unwrap().captures(after).and_then(|d| d[1].parse().ok());
        return Some(PortFound { env: Some(c[1].to_string()), port: def });
    }
    if let Some(c) = Regex::new(r#"^\s*(?:int\s*\(\s*)?["']?(\d{2,5})\b"#).unwrap().captures(expr) {
        return c[1].parse().ok().map(|p| PortFound { env: None, port: Some(p) });
    }
    if hops == 0 {
        return None;
    }
    let name = Regex::new(r"^\s*(?:int\s*\(\s*)?([A-Za-z_]\w*)\s*\)?\s*$").unwrap().captures(expr)?[1].to_string();
    let given = Regex::new(&format!(r"(?m)^[ \t]*{name}\s*(?::[^=\n]+)?=[ \t]*([^=\n][^\n]*)")).ok()?;
    given.captures_iter(text).find_map(|c| py_port_value(text, &c[1], hops - 1))
}

/// Where a Python script starts its server: `None` when it does not, `Some(None)` when the call says nothing (readable) about the port.
fn py_server_port(text: &str) -> Option<Option<PortFound>> {
    let call = Regex::new(r"\b(?:(?:uvicorn|app|application|server|socketio)\.run|uvicorn\.Config|web\.run_app|(serve)|(run_simple|make_server))\s*\(").unwrap();
    let named = Regex::new(r"(?s)^port\s*=\s*(.+)$").unwrap();
    let mut started = None;
    for m in call.captures_iter(text) {
        let args = split_args(call_args(text, m.get(0).unwrap().end() - 1));
        let port = args.iter().find_map(|a| named.captures(a).map(|c| c.get(1).unwrap().as_str())).or_else(|| m.get(2).and_then(|_| args.get(1).copied()));
        if let Some(found) = port.and_then(|e| py_port_value(text, e, 3)) {
            return Some(Some(found));
        }
        started = Some(None);
    }
    started
}

/// `os.environ.get("APP_PORT", "8001")`, `uvicorn.run(app, port=8000)` and similar in a Python entry script. What the call that starts
/// the server is given counts first: the script may connect to other services, and their ports are not its own.
pub fn scan_py_port(text: &str) -> PortFound {
    let text = &without_py_comments(text);
    let server = py_server_port(text);
    if let Some(Some(found)) = server {
        return found;
    }
    let env_re = Regex::new(PY_ENV_PORT).unwrap();
    // `, "8001"` / `, 8001` right behind the name
    let def_re = Regex::new(r#"^\s*,\s*["']?(\d{2,5})["']?"#).unwrap();
    for c in env_re.captures_iter(text) {
        if is_infra_port_env(&c[1]) {
            continue;
        }
        let m = c.get(0).unwrap();
        let after = &text[m.end()..];
        let def = def_re
            .captures(after)
            .and_then(|d| d[1].parse().ok());
        return PortFound { env: Some(c[1].to_string()), port: def };
    }
    if let Some(port) = py_hard_port(text) {
        return PortFound { env: None, port: Some(port) };
    }
    // a server is started but nothing about the port is written down: framework default
    if server.is_some() {
        let flask = Regex::new(r"\bFlask\s*\(").unwrap().is_match(text) && !text.contains("uvicorn.");
        return PortFound { env: None, port: Some(if flask { 5000 } else { 8000 }) };
    }
    PortFound::default()
}

const JS_CONFIG_STEMS: &[&str] = &["vite.config", "nuxt.config", "astro.config", "vue.config", "rsbuild.config"];
const JS_CONFIG_EXTS: &[&str] = &["ts", "js", "mjs", "mts", "cjs"];

/// The value of `name` right inside the object that opens at `open` (a `{` of code without comments); `name` itself for the short
/// form `{ port }`. Objects further in (`hmr: { port: 24678 }`) do not count.
fn object_value<'a>(code: &'a str, open: usize, name: &'a str) -> Option<&'a str> {
    let (mut depth, mut quote, mut escaped) = (0usize, None::<char>, false);
    // where the current entry of the object begins
    let mut from = open + 1;
    let entry = |e: &'a str| -> Option<&'a str> {
        let e = e.trim();
        let rest = e.strip_prefix(['\'', '"']).unwrap_or(e).strip_prefix(name)?;
        let rest = rest.strip_prefix(['\'', '"']).unwrap_or(rest).trim_start();
        if rest.is_empty() { Some(name) } else { rest.strip_prefix(':').map(str::trim) }
    };
    for (i, c) in code[open..].char_indices().map(|(i, c)| (i + open, c)) {
        if std::mem::take(&mut escaped) {
            continue;
        }
        match (quote, c) {
            (Some(_), '\\') => escaped = true,
            (Some(q), _) if c == q => quote = None,
            (Some(_), _) => {}
            (None, '\'' | '"' | '`') => quote = Some(c),
            (None, '{' | '(' | '[') => depth += 1,
            (None, '}' | ')' | ']') => {
                depth -= 1;
                if depth == 0 {
                    return entry(&code[from..i]);
                }
            }
            (None, ',') if depth == 1 => {
                if let Some(v) = entry(&code[from..i]) {
                    return Some(v);
                }
                from = i + 1;
            }
            _ => {}
        }
    }
    None
}

/// The port an expression of a JS config stands for: a number, a variable of the environment with its default
/// (`Number(env.VITE_PORT) || 3000`), or a name the file gives one of these.
fn js_port_value(code: &str, expr: &str, hops: u8) -> Option<PortFound> {
    let number = |t: &str| Regex::new(r"\b(\d{4,5})\b").unwrap().captures(t).and_then(|c| c[1].parse::<u16>().ok());
    // `env.X`, `process.env.X`, `viteEnv['X']`, `loadEnv(mode, process.cwd()).X`
    let env_re = Regex::new(r#"\b\w*[eE]nv(?:\((?:[^()]|\([^()]*\))*\))?(?:\.|\[\s*['"])([A-Z][A-Z0-9_]*)"#).unwrap();
    let named = Regex::new(r"[A-Za-z_$][\w$]*").unwrap();
    let lookup = |t: &str| (hops > 0).then(|| named.find_iter(t).find_map(|n| js_named_port(code, n.as_str(), hops - 1))).flatten();
    if let Some(c) = env_re.captures_iter(expr).find(|c| c[1].contains("PORT")) {
        let rest = &expr[c.get(0).unwrap().end()..];
        return Some(PortFound { env: Some(c[1].to_string()), port: number(rest).or_else(|| lookup(rest).and_then(|f| f.port)) });
    }
    if let Ok(p) = expr.trim().parse::<u16>() {
        return (p > 0).then_some(PortFound { env: None, port: Some(p) });
    }
    // the name first: `port || 3000` with `const port = Number(env.PORT)`
    let own = number(expr);
    match lookup(expr) {
        Some(f) => Some(PortFound { port: f.port.or(own), ..f }),
        None => own.map(|p| PortFound { env: None, port: Some(p) }),
    }
}

/// The port that `name` stands for in a JS config: `const name = Number(env.VITE_PORT) || 3000`, or
/// `const { VITE_PORT: name = 3000 } = loadEnv(...)`.
fn js_named_port(code: &str, name: &str, hops: u8) -> Option<PortFound> {
    let n = regex::escape(name);
    let given = Regex::new(&format!(r"\b(?:const|let|var)\s+{n}\s*(?::\s*[\w.]+\s*)?=\s*([^;\n]+)")).ok()?;
    if let Some(c) = given.captures(code) {
        return js_port_value(code, &c[1], hops);
    }
    let unpacked = Regex::new(r"\{([^{}]*)\}\s*(?::[^=;]+)?=\s*[^;\n]*[eE]nv\b").unwrap();
    let one = Regex::new(&format!(r"^\s*(?:([A-Z][A-Z0-9_]*)\s*:\s*{n}|({n}))\s*(?:=\s*\D{{0,2}}(\d{{2,5}}).*)?$")).ok()?;
    unpacked.captures_iter(code).flat_map(|c| c.get(1).unwrap().as_str().split(',')).find_map(|part| {
        let c = one.captures(part)?;
        let var = c.get(1).or(c.get(2))?.as_str();
        var.contains("PORT").then(|| PortFound { env: Some(var.to_string()), port: c.get(3).and_then(|p| p.as_str().parse().ok()) })
    })
}

/// The dev server's port in a config file: `server.port` (Vite, Astro), `devServer.port` (Vue CLI, Nuxt). Only what is given there is
/// the port of this program: a proxy target, `preview` or the HMR socket have ports (and variables) of their own.
fn scan_js_config(text: &str) -> Option<PortFound> {
    let code = &crate::hints::blank_comments(text);
    for key in ["devServer", "server"] {
        let block = Regex::new(&format!(r"\b{key}\s*(?::\s*[\w.]+\s*)?[:=]\s*(?:\([^()]*\)\s*=>\s*)?\(?\s*\{{")).unwrap();
        let mut opens: Vec<usize> = block.find_iter(code).map(|m| m.end() - 1).collect();
        // `server: serverOptions`
        let named = Regex::new(&format!(r"\b{key}\s*:\s*([A-Za-z_$][\w$]*)\s*[,}}\n]")).unwrap();
        for c in named.captures_iter(code) {
            let given = Regex::new(&format!(r"\b{}\s*(?::\s*[\w.]+\s*)?=\s*\{{", regex::escape(&c[1]))).unwrap();
            opens.extend(given.find_iter(code).map(|m| m.end() - 1));
        }
        if let Some(found) = opens.into_iter().filter_map(|at| object_value(code, at, "port")).find_map(|e| js_port_value(code, e, 3)) {
            return Some(found);
        }
    }
    // put together in a way this does not follow: a plain number that is not one of the others'
    let others = crate::hints::named_blocks(code, "proxy|preview|hmr");
    let static_re = Regex::new(r"\bport\s*:\s*(\d{4,5})\b").unwrap();
    static_re.captures_iter(code).find(|c| !others.iter().any(|(a, b)| (*a..*b).contains(&c.get(0).unwrap().start()))).map(|c| PortFound { env: None, port: c[1].parse().ok() })
}

/// Where a Node program starts its server: `app.listen(PORT)`, `fastify.listen({ port: PORT })`, `serve({ port: 8787 })`,
/// `export default { port: 3000, fetch }`. `None` when it does not, or says it in a way that cannot be read here.
fn js_server_port(code: &str) -> Option<PortFound> {
    let call = Regex::new(r"\.listen\s*\(|\bserve\s*\(|\bexport\s+default\s*\{").unwrap();
    call.find_iter(code).find_map(|m| {
        let at = m.end() - 1;
        let expr = if m.as_str().ends_with('{') {
            object_value(code, at, "port")?
        } else {
            let first = *split_args(call_args(code, at)).first()?;
            if first.starts_with('{') { object_value(code, first.as_ptr() as usize - code.as_ptr() as usize, "port")? } else { first }
        };
        js_port_value(code, expr, 3)
    })
}

/// Is what stands at `at` part of the settings of a client: inside `createClient({ ... })`, `redis: { ... }` or `const db = { ... }`?
fn for_a_client(code: &str, at: usize) -> bool {
    let client = Regex::new(&format!(r"{CLIENT_NAMES}|\bdb\b|mysql|postgres|\bpg\b|\bsql|cache|queue|broker|mail")).unwrap();
    let mut depth = 0;
    for (i, c) in code[..at].char_indices().rev() {
        match c {
            ')' | ']' | '}' => depth += 1,
            '(' | '[' | '{' if depth > 0 => depth -= 1,
            '(' | '[' | '{' => {
                // the name in front: `name(`, `name: {`, `name = {`
                let before = code[..i].trim_end().trim_end_matches([':', '=']).trim_end();
                let from = before.rfind(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '.' | '$'))).map(|k| k + before[k..].chars().next().map_or(1, char::len_utf8)).unwrap_or(0);
                if client.is_match(&before[from..]) {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

/// Any port in a Node program that is not the one of something it connects to.
fn scan_js_text(text: &str) -> Option<PortFound> {
    let env_re = Regex::new(r"(?:process\.env|import\.meta\.env|\benv)\.((?:[A-Z][A-Z0-9_]*_)?PORT(?:_[A-Z0-9_]+)?)\b").unwrap();
    let static_re = Regex::new(r"\bport\s*:\s*(\d{4,5})\b").unwrap();
    let fixed = || {
        static_re.captures_iter(text).find_map(|c| {
            let p = c[1].parse::<u16>().ok()?;
            (!INFRA_PORTS.contains(&p) && !for_a_client(text, c.get(0).unwrap().start())).then_some(p)
        })
    };
    for c in env_re.captures_iter(text) {
        if is_infra_port_env(&c[1]) || for_a_client(text, c.get(0).unwrap().start()) {
            continue;
        }
        let end = c.get(0).unwrap().end();
        let port = first_port_after(text, end, 4).or_else(fixed);
        return Some(PortFound { env: Some(c[1].to_string()), port });
    }
    fixed().map(|p| PortFound { env: None, port: Some(p) })
}

/// `Number(env.PORT) || 3000`, `server: { port: 3001 }` ... in the dev-server config.
pub fn js_config_port(cx: &Ctx) -> PortFound {
    for stem in JS_CONFIG_STEMS {
        for ext in JS_CONFIG_EXTS {
            if let Some(mut f) = cx.read(&format!("{stem}.{ext}")).and_then(|t| scan_js_config(&t)) {
                if let (Some(env_name), Some(dir)) = (&f.env, cx.dir) {
                    let (root, cwd) = match cx.root.and_then(|r| dir.strip_prefix(r).ok().map(|p| (r, p))) {
                        Some((r, rel)) => (r, rel.to_string_lossy().replace('\\', "/")),
                        None => (dir, String::new()),
                    };
                    let launcher = match *stem {
                        "vite.config" => Some("vite"),
                        "nuxt.config" => Some("nuxt"),
                        "astro.config" => Some("astro"),
                        "vue.config" => Some("vue-cli"),
                        _ => None,
                    };
                    if let Some(cfg) = crate::hints::read_config_value(root, &cwd, env_name, launcher)
                        && let Ok(p) = cfg.value.trim().parse::<u16>()
                        && p > 0
                    {
                        f.port = Some(p);
                    }
                }
                return f;
            }
        }
    }
    PortFound::default()
}

const JS_ENTRIES: &[&str] = &[
    "server.js", "index.js", "main.js", "app.js", "src/server.js", "src/index.js", "src/main.js", "server.ts", "index.ts",
    "src/main.ts", "src/index.ts", "src/server.ts",
];

/// `process.env.APP_PORT || 8001` in the entry file of a Node service. What the call that starts the server is given counts first, in
/// whichever of the files it is: the program may connect to other services, and their ports are not its own.
pub fn js_entry_port(cx: &Ctx) -> PortFound {
    let files: Vec<String> = JS_ENTRIES.iter().filter_map(|f| cx.read(f)).map(|t| crate::hints::blank_comments(&t)).collect();
    files.iter().find_map(|t| js_server_port(t)).or_else(|| files.iter().find_map(|t| scan_js_text(t))).unwrap_or_default()
}

/// Spring Boot profiles that have their own `application-<profile>` file.
pub fn spring_profiles(dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let re = Regex::new(r"^application-(.+)\.(?:ya?ml|properties)$").unwrap();
    for sub in ["src/main/resources", "src/main/resources/config", "config"] {
        let Ok(rd) = std::fs::read_dir(dir.join(sub)) else { continue };
        let mut names: Vec<String> = rd.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        for n in names {
            if let Some(c) = re.captures(&n)
                && !out.contains(&c[1].to_string())
            {
                out.push(c[1].to_string());
            }
        }
    }
    out
}

/// Does the Python source have a `if __name__ == "__main__":` guard?
pub fn has_main_guard(text: &str) -> bool {
    Regex::new(r#"(?m)^if\s+__name__\s*==\s*["']__main__["']"#).map(|r| r.is_match(text)).unwrap_or(false)
}

/// The `.py` files in the service directory that are not entry points of anything (setup, test config, Django's manage).
const NOT_ENTRY_PY: &[&str] = &["setup.py", "conftest.py", "manage.py"];

/// Entry file of a plain Python script service: a `run.py` if there is one (what earlier versions picked), otherwise
/// the `.py` file in the directory with a `__main__` guard, in the order `main.py`, `app.py`, `server.py`, then the rest
/// alphabetically; failing that an existing `main.py`.
pub fn py_entry(cx: &Ctx) -> Option<String> {
    if cx.exists("run.py") {
        return Some("run.py".into());
    }
    let dir = cx.dir?;
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .map(|rd| rd.flatten().filter(|e| e.path().is_file()).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    names.retain(|n| n.ends_with(".py") && !NOT_ENTRY_PY.contains(&n.as_str()));
    names.sort();
    let rank = |n: &str| ["main.py", "app.py", "server.py"].iter().position(|f| *f == n).unwrap_or(3);
    names.sort_by_key(|n| rank(n));
    let guarded = names.into_iter().find(|n| cx.read(n).is_some_and(|t| has_main_guard(&t)));
    guarded.or_else(|| cx.exists("main.py").then(|| "main.py".to_string()))
}

/// Entry module of a Python web app: the first of `files` with a top-level assignment matching one
/// of `markers`, as `(module, variable)`.
fn find_py_entry(cx: &Ctx, markers: &[&str], files: &[&str]) -> Option<(String, String)> {
    let alt = markers.iter().map(|m| regex::escape(m)).collect::<Vec<_>>().join("|");
    let var_re = Regex::new(&format!(r"(?m)^([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]+)?=\s*(?:{alt})")).ok()?;
    for f in files {
        let Some(text) = cx.read(f) else { continue };
        if let Some(c) = var_re.captures(&text) {
            let module = f.trim_end_matches(".py").trim_end_matches("/__init__").replace('/', ".");
            return Some((module, c[1].to_string()));
        }
    }
    None
}

// ---------------------------------------------------------------------------------------------
// Spring Boot port
// ---------------------------------------------------------------------------------------------

/// `server.port` from application.{yml,yaml,properties}; 8080 when absent, or 0 (a random port on every start).
pub fn spring_port(dir: &Path) -> u16 {
    for sub in ["config", "src/main/resources/config", "src/main/resources"] {
        let res = dir.join(sub);
        for f in ["application.yml", "application.yaml"] {
            if let Ok(t) = std::fs::read_to_string(res.join(f))
                && let Some(p) = port_from_yaml(&t)
            {
                return p;
            }
        }
        if let Ok(t) = std::fs::read_to_string(res.join("application.properties"))
            && let Some(p) = port_from_properties(&t)
        {
            return p;
        }
    }
    8080
}

fn parse_port_value(v: &str) -> Option<u16> {
    let v = v.split('#').next().unwrap_or("").trim().trim_matches(|c| c == '"' || c == '\'');
    let number = v.parse::<u16>().ok().or_else(|| {
        // ${SERVER_PORT:8081}
        let inner = v.strip_prefix("${")?.strip_suffix('}')?;
        inner.split_once(':')?.1.trim().parse().ok()
    });
    number.filter(|p| *p > 0)
}

pub fn port_from_properties(text: &str) -> Option<u16> {
    for line in text.lines() {
        let l = line.trim();
        if l.starts_with('#') || l.starts_with('!') {
            continue;
        }
        if let Some(rest) = l.strip_prefix("server.port") {
            let rest = rest.trim_start();
            if let Some(v) = rest.strip_prefix('=').or_else(|| rest.strip_prefix(':')) {
                return parse_port_value(v);
            }
        }
    }
    None
}

pub fn port_from_yaml(text: &str) -> Option<u16> {
    let mut in_server = false;
    let mut server_child_indent: Option<usize> = None;
    for line in text.lines() {
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        let l = line.trim();
        if indent == 0 {
            in_server = false;
            server_child_indent = None;
            if let Some(v) = l.strip_prefix("server.port:") {
                return parse_port_value(v);
            }
            if l == "server:" || l.starts_with("server: ") && l[7..].trim().starts_with('#') {
                in_server = true;
            }
        } else if in_server {
            let child_indent = *server_child_indent.get_or_insert(indent);
            if indent == child_indent
                && let Some(v) = l.strip_prefix("port:")
            {
                return parse_port_value(v);
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------------------------
// Python dependencies
// ---------------------------------------------------------------------------------------------

/// Lower-cased text of `pyproject.toml`, `requirements*.txt` and `Pipfile` (comments removed).
pub fn python_dependency_text(cx: &Ctx) -> String {
    let Some(dir) = cx.dir else { return String::new() };
    let mut files = vec!["pyproject.toml".to_string(), "Pipfile".to_string()];
    if let Ok(rd) = std::fs::read_dir(dir) {
        let mut reqs: Vec<String> = rd
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with("requirements") && n.ends_with(".txt"))
            .collect();
        reqs.sort();
        files.extend(reqs);
    }
    let mut out = String::new();
    for f in files {
        if let Some(t) = cx.read(&f) {
            out.push_str(&clean_dependency_text(&t));
        }
    }
    out
}

/// Drop comments and lower-case.
pub fn clean_dependency_text(text: &str) -> String {
    let mut out = String::new();
    for line in text.lines() {
        out.push_str(line.split('#').next().unwrap_or(""));
        out.push('\n');
    }
    out.to_lowercase()
}

/// Is `name` listed as a dependency in the text from [`python_dependency_text`]?
pub fn has_python_dep(text: &str, name: &str) -> bool {
    let re = format!(r#"(?m)(^|[\s"',\[]){}(\[[^\]]*\])?([\s"',\]<>=!~^;]|$)"#, regex::escape(name));
    Regex::new(&re).map(|r| r.is_match(text)).unwrap_or(false)
}

// ---------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_unique_and_every_preset_builds() {
        let mut ids: Vec<_> = SPECS.iter().map(|s| s.id).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), SPECS.len());
        for s in SPECS {
            let d = build(s.id, &Ctx::generic(true)).unwrap_or_else(|| panic!("{} does not build", s.id));
            assert!(!d.cmd.trim().is_empty(), "{}", s.id);
            assert_eq!(d.port_env.as_deref(), s.port_env, "{}", s.id);
            // every preset passes the port somehow
            assert!(s.port_env.is_some() || d.cmd.contains("{{port}}") || s.id == "python-script", "{}", s.id);
        }
        assert_eq!(list(true).len(), SPECS.len());
    }

    #[test]
    fn port_parsers() {
        assert_eq!(port_from_properties("server.port = 8123"), Some(8123));
        assert_eq!(port_from_properties("#server.port=1\nfoo=2"), None);
        assert_eq!(port_from_yaml("spring:\n  x: 1\nserver:\n  port: 8200\n"), Some(8200));
        assert_eq!(port_from_yaml("server.port: 8300\n"), Some(8300));
        assert_eq!(port_from_yaml("server:\n  port: ${SERVER_PORT:8400}\n"), Some(8400));
        assert_eq!(port_from_yaml("other:\n  port: 1\n"), None);
        // 0 is a random port on every start: not a port to know the service by
        assert_eq!(port_from_yaml("server:\n  port: 0\n"), None);
        assert_eq!(port_from_yaml("server:\n  port: ${PORT:0}\n"), None);
        assert_eq!(port_from_properties("server.port=0"), None);
        assert_eq!(port_from_properties("server.port=${PORT:0}"), None);
        assert_eq!(port_from_yaml("server:\n  servlet:\n    x: 1\n  port: 8500 # comment\n"), Some(8500));
        assert_eq!(port_from_yaml("server:\n  ssl:\n    port: 8443\n  port: 8600\n"), Some(8600));
        assert_eq!(port_from_yaml("server:\n  tomcat:\n    port: 9999\n"), None);
    }

    #[test]
    fn infra_port_prefixes_are_ignored() {
        let py = "DB_PORT = os.environ.get('DB_PORT', 5432)\nREDIS_PORT = os.getenv('REDIS_PORT', '6379')\nAPP_PORT = os.environ.get('APP_PORT', 8081)\n";
        let f = scan_py_port(py);
        assert_eq!(f.env.as_deref(), Some("APP_PORT"));
        assert_eq!(f.port, Some(8081));

        let py_only_infra = "REDIS_PORT = 6379\nuvicorn.run(app, port=8005)\n";
        assert_eq!(scan_py_port(py_only_infra), PortFound { env: None, port: Some(8005) });

        let js = "const pg = process.env.POSTGRES_PORT || 5432;\nconst p = process.env.APP_PORT || 4000;\n";
        let jf = scan_js_text(js).unwrap();
        assert_eq!(jf.env.as_deref(), Some("APP_PORT"));
        assert_eq!(jf.port, Some(4000));
    }

    #[test]
    fn the_port_of_a_node_server_is_not_that_of_what_it_connects_to() {
        let found = |files: &[(&str, &str)]| {
            let d = tempfile::tempdir().unwrap();
            for (name, text) in files {
                let p = d.path().join(name);
                std::fs::create_dir_all(p.parent().unwrap()).unwrap();
                std::fs::write(p, text).unwrap();
            }
            let f = js_entry_port(&Ctx { dir: Some(d.path()), root: Some(d.path()), windows: true });
            (f.env, f.port)
        };
        let env = |n: &str| Some(n.to_string());
        let redis = "const redis = new Redis({ host: 'localhost', port: 6380 });\n";
        for (text, want) in [
            (format!("{redis}app.listen(3100, () => {{}});"), (None, Some(3100))),
            (format!("{redis}app.listen(process.env.PORT || 3100);"), (env("PORT"), Some(3100))),
            (format!("{redis}const port = normalizePort(process.env.APP_PORT || '3100');\nserver.listen(port);"), (env("APP_PORT"), Some(3100))),
            (format!("{redis}const {{ PORT = 3100 }} = process.env;\nawait fastify.listen({{ port: PORT, host: '0.0.0.0' }});"), (env("PORT"), Some(3100))),
            ("const c = createClient({ socket: { host: 'x', port: 6380 } });\nserve({ fetch: app.fetch, port: 8787 });".into(), (None, Some(8787))),
            ("export default { port: 3200, fetch: app.fetch }".into(), (None, Some(3200))),
            ("const url = process.env.CACHE_PORT || 6380;\n// app.listen(1234)\napp.listen(Number(process.env.API_PORT) || 3100)".into(), (env("API_PORT"), Some(3100))),
            // the call says nothing readable: whatever else is there, but not the client's
            (format!("{redis}app.listen(config.port);"), (None, None)),
            ("const db = { host: 'x', port: 5433 };\nconst config = { port: 3300 };\napp.listen(config.http);".into(), (None, Some(3300))),
            ("const r = new Redis({ port: process.env.CACHE_PORT || 6380 });\nconst p = process.env.PORT || 3100;\nstart(p);".into(), (env("PORT"), Some(3100))),
        ] {
            assert_eq!(found(&[("server.js", &text)]), want, "{text}");
        }
        // the file that starts the server decides, also when another one is looked at first
        assert_eq!(found(&[("index.js", redis), ("src/main.ts", "await app.listen(process.env.PORT ?? 3400);")]), (env("PORT"), Some(3400)));
    }

    #[test]
    fn a_projects_own_service_names_are_not_infrastructure() {
        // `AUTH_SERVICE_PORT` / `RAG_PORT` can be the port of the service itself in someone else's project
        let py = "p = int(os.environ.get('AUTH_SERVICE_PORT', 9000))
";
        assert_eq!(scan_py_port(py), PortFound { env: Some("AUTH_SERVICE_PORT".into()), port: Some(9000) });
        assert_eq!(scan_py_port("PORT = os.getenv('RAG_PORT', '7000')
").env.as_deref(), Some("RAG_PORT"));
        assert_eq!(py_hard_port("AUTH_SERVICE_PORT = 9000
"), Some(9000));
        let js = scan_js_text("const p = process.env.AUTH_SERVICE_PORT || 9000;").unwrap();
        assert_eq!((js.env.as_deref(), js.port), (Some("AUTH_SERVICE_PORT"), Some(9000)));
        // real infrastructure is still skipped
        for name in ["NATS_PORT", "ETCD_PORT", "CONSUL_PORT", "ZOOKEEPER_PORT", "MEMCACHED_PORT", "CLICKHOUSE_PORT", "MSSQL_PORT", "ORACLE_PORT", "RABBITMQ_PORT", "REDIS_PORT"] {
            assert!(is_infra_port_env(name), "{name}");
        }
        assert!(!is_infra_port_env("AUTH_SERVICE_PORT") && !is_infra_port_env("RAG_PORT"));
    }

    #[test]
    fn python_script_entry_is_chosen_by_main_guard() {
        let guard = "if __name__ == \"__main__\":
    main()
";
        let dir = |files: &[(&str, &str)]| {
            let d = tempfile::tempdir().unwrap();
            for (n, c) in files {
                std::fs::write(d.path().join(n), c).unwrap();
            }
            d
        };
        let entry = |d: &tempfile::TempDir| py_entry(&Ctx::at(d.path(), d.path(), false));
        // run.py keeps winning (also without a guard): projects saved with an earlier version run the same command
        let d = dir(&[("run.py", "print(1)"), ("app.py", guard)]);
        assert_eq!(entry(&d).as_deref(), Some("run.py"));
        assert_eq!(build("python-script", &Ctx::at(d.path(), d.path(), false)).unwrap().cmd, "python3 run.py");
        // otherwise main.py, app.py, server.py, then the rest alphabetically; only files with a guard count
        let d = dir(&[("zeta.py", guard), ("server.py", guard), ("app.py", "x = 1"), ("alpha.py", guard), ("setup.py", guard)]);
        assert_eq!(entry(&d).as_deref(), Some("server.py"));
        let d = dir(&[("zeta.py", guard), ("alpha.py", guard), ("util.py", "x = 1")]);
        assert_eq!(entry(&d).as_deref(), Some("alpha.py"));
        let d = dir(&[("main.py", guard), ("app.py", guard)]);
        assert_eq!(entry(&d).as_deref(), Some("main.py"));
        // the earlier fallback: an existing main.py without a guard; nothing at all: the generic `run.py`
        assert_eq!(entry(&dir(&[("main.py", "print(1)")])).as_deref(), Some("main.py"));
        assert_eq!(entry(&dir(&[("util.py", "x = 1")])), None);
        assert_eq!(build("python-script", &Ctx::generic(true)).unwrap().cmd, "python run.py");
        let d = dir(&[("start.py", "if __name__ == '__main__':
    uvicorn.run(app, port=8123)
")]);
        let def = build("python-script", &Ctx::at(d.path(), d.path(), true)).unwrap();
        assert_eq!((def.cmd.as_str(), def.port), ("python start.py", Some(8123)));
    }

    fn found(env: Option<&str>, port: Option<u16>) -> PortFound {
        PortFound { env: env.map(Into::into), port }
    }

    #[test]
    fn the_port_of_a_dev_server_comes_from_its_own_block() {
        let load = "import { defineConfig, loadEnv } from 'vite'\nexport default defineConfig(({ mode }) => {\n  const env = loadEnv(mode, process.cwd(), '')\n";
        let proxy = "proxy: { '/api': { target: `http://localhost:${env.VITE_API_PORT || 8000}`, changeOrigin: true } }";
        for (what, file, text, want) in [
            ("vite, proxy with a port variable, own port", "vite.config.ts", format!("{load}  return {{ server: {{ port: 5173, {proxy} }} }}\n}})"), found(None, Some(5173))),
            ("the proxy first", "vite.config.ts", format!("{load}  return {{ server: {{ {proxy}, port: 5174 }} }}\n}})"), found(None, Some(5174))),
            ("no port of its own", "vite.config.ts", format!("{load}  return {{ server: {{ {proxy} }} }}\n}})"), found(None, None)),
            ("both from variables", "vite.config.ts", format!("{load}  return {{ server: {{ {proxy}, port: Number(env.VITE_PORT) || 3000 }} }}\n}})"), found(Some("VITE_PORT"), Some(3000))),
            ("parseInt with a radix", "vite.config.ts", format!("{load}  return {{ server: {{ host: true, port: parseInt(env.VITE_PORT || '3100', 10) }} }}\n}})"), found(Some("VITE_PORT"), Some(3100))),
            ("radix only", "vite.config.ts", format!("{load}  return {{ server: {{ port: parseInt(env.VITE_PORT, 10) || 3200 }} }}\n}})"), found(Some("VITE_PORT"), Some(3200))),
            ("through a constant", "vite.config.ts", format!("{load}  const port = Number(env.VITE_PORT ?? 3300)\n  const apiPort = env.VITE_API_PORT || 8000\n  return {{ server: {{ port, {proxy} }} }}\n}})"), found(Some("VITE_PORT"), Some(3300))),
            ("unpacked", "vite.config.ts", "export default ({ mode }) => {\n  const { VITE_API_PORT, VITE_PORT = '3400' } = loadEnv(mode, '.')\n  return { server: { port: Number(VITE_PORT) } }\n}".into(), found(Some("VITE_PORT"), Some(3400))),
            ("a condition", "vite.config.ts", format!("{load}  return {{ server: {{ port: env.NODE_ENV === 'test' ? 4100 : 4200 }} }}\n}})"), found(None, Some(4100))),
            ("hmr and preview", "vite.config.js", "export default { preview: { port: 4173 }, server: { hmr: { port: 24678 } } }".into(), found(None, None)),
            ("options in a constant", "vite.config.ts", "const serverOptions: ServerOptions = {\n  port: 4300,\n}\nexport default { server: serverOptions }".into(), found(None, Some(4300))),
            ("commented out", "vite.config.js", "export default { server: { // port: 4400\n  port: 4500 } }".into(), found(None, Some(4500))),
            ("nuxt 3", "nuxt.config.ts", "export default defineNuxtConfig({ devServer: { port: 3001 }, nitro: { devProxy: { '/api': { target: `http://localhost:${process.env.API_PORT || 8080}` } } }, vite: { server: { port: 5999 } } })".into(), found(None, Some(3001))),
            ("nuxt 2", "nuxt.config.js", "export default { server: { port: process.env.NUXT_PORT || 3002, host: '0.0.0.0' }, proxy: { '/api': `http://localhost:${process.env.API_PORT}` } }".into(), found(Some("NUXT_PORT"), Some(3002))),
            ("astro", "astro.config.mjs", "export default defineConfig({ server: { port: 4322, host: true }, vite: { server: { proxy: { '/api': `http://localhost:${process.env.API_PORT}` } } } })".into(), found(None, Some(4322))),
            ("astro, a function", "astro.config.mjs", "export default defineConfig({ server: ({ command }) => ({ port: command === 'dev' ? 4323 : 4000 }) })".into(), found(None, Some(4323))),
            ("vue-cli", "vue.config.js", "module.exports = { devServer: { proxy: { '^/api': { target: 'http://localhost:' + (process.env.VUE_APP_API_PORT || 8000) } }, port: process.env.DEV_PORT || 8081 } }".into(), found(Some("DEV_PORT"), Some(8081))),
            ("vue-cli, a constant", "vue.config.js", "const port = process.env.port || process.env.npm_config_port || 9528\nmodule.exports = { devServer: { port: port, open: true } }".into(), found(None, Some(9528))),
        ] {
            let d = tempfile::tempdir().unwrap();
            std::fs::write(d.path().join(file), &text).unwrap();
            assert_eq!(js_config_port(&Ctx::at(d.path(), d.path(), false)), want, "{what}: {text}");
        }
    }

    #[test]
    fn a_frontend_does_not_take_the_port_of_the_backend_it_proxies_to() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("vite.config.ts"), "export default { server: { proxy: { '/api': `http://localhost:${env.VITE_API_PORT || 8000}` } } }").unwrap();
        std::fs::write(d.path().join(".env"), "VITE_API_PORT=8000\n").unwrap();
        let def = build("vite", &Ctx::at(d.path(), d.path(), false)).unwrap();
        assert_eq!((def.port, def.port_env), (Some(5173), None));
    }

    #[test]
    fn the_port_of_a_python_server_is_not_that_of_its_database() {
        for (what, text, want) in [
            ("redis before", "r = redis.Redis(host='localhost', port=6379)\nuvicorn.run(app, port=8000)\n", found(None, Some(8000))),
            ("redis after", "uvicorn.run(\n    'main:app',\n    host='0.0.0.0',\n    port=8010,\n)\nr = redis.Redis(port=6379)\n", found(None, Some(8010))),
            ("a database with a port of its own", "db = psycopg2.connect(host='x', port=6543)\nif __name__ == '__main__':\n    app.run(debug=True, port=5001)\n", found(None, Some(5001))),
            ("a variable for the database", "db = connect(port=int(os.getenv('DATABASE_PORT', 5432)))\nuvicorn.run(app, port=int(os.environ.get('APP_PORT', '8002')))\n", found(Some("APP_PORT"), Some(8002))),
            ("through a name", "AUTH_PORT = os.getenv('AUTH_PORT', 9000)\nPORT = int(os.getenv('APP_PORT', 8003))\nuvicorn.run(app, host='0.0.0.0', port=PORT)\n", found(Some("APP_PORT"), Some(8003))),
            ("another service's variable, own number", "AUTH_PORT = os.getenv('AUTH_PORT', 9000)\nuvicorn.run(app, port=8004)\n", found(None, Some(8004))),
            ("flask without a port", "app = Flask(__name__)\ncache = Redis(host='h', port=6380)\napp.run(debug=True)\n", found(None, Some(5000))),
            ("uvicorn without a port", "pool = create_pool(host='h', port=3307)\nuvicorn.run(app)\n", found(None, Some(8000))),
            ("commented out", "# uvicorn.run(app, port=9999)\nuvicorn.run(app, port=8005)\n", found(None, Some(8005))),
            ("a config object", "config = uvicorn.Config(app, port=8006)\nuvicorn.Server(config).run()\n", found(None, Some(8006))),
            ("werkzeug", "run_simple('localhost', 4000, app)\n", found(None, Some(4000))),
            ("clients only", "r = redis.Redis(host='h', port=6379)\ndb = pymysql.connect(port=3310)\nwhile True: pass\n", found(None, None)),
            ("a server of another kind", "r = redis.Redis(port=6379)\nsrv = MyServer(host='', port=7000)\n", found(None, Some(7000))),
            ("strings with brackets", "print('(')\nuvicorn.run(app, log_config=cfg('a)b'), port=8007)\n", found(None, Some(8007))),
        ] {
            assert_eq!(scan_py_port(text), want, "{what}: {text}");
        }
    }

    #[test]
    fn js_config_port_reads_env_value_before_fallback() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("vite.config.ts"), "export default { server: { port: Number(env.DEV_PORT) || 3000 } }").unwrap();
        std::fs::write(d.path().join(".env.development"), "DEV_PORT=5179\n").unwrap();
        let cx = Ctx::at(d.path(), d.path(), false);
        let f = js_config_port(&cx);
        assert_eq!(f.env.as_deref(), Some("DEV_PORT"));
        assert_eq!(f.port, Some(5179));
    }

    #[test]
    fn python_runner_checks_repo_root_and_py_entry_requires_top_level() {
        let d = tempfile::tempdir().unwrap();
        let sub = d.path().join("services/api");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(d.path().join(".venv/bin")).unwrap();
        std::fs::write(d.path().join(".venv/bin/python"), "").unwrap();
        let cx = Ctx::at(&sub, d.path(), false);
        assert_eq!(cx.py_script("run.py", "").trim(), "../../.venv/bin/python run.py");

        // indented Flask() inside factory function must not match
        std::fs::write(sub.join("app.py"), "def create_app():\n    app = Flask(__name__)\n    return app\n").unwrap();
        assert_eq!(find_py_entry(&cx, &["Flask("], &["app.py"]), None);
        std::fs::write(sub.join("main.py"), "server = FastAPI()\n").unwrap();
        assert_eq!(find_py_entry(&cx, &["FastAPI(", "Starlette("], &["app.py", "main.py"]), Some(("main".into(), "server".into())));
    }

    #[test]
    fn spring_port_searches_config_subdirs() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("config")).unwrap();
        std::fs::write(d.path().join("config/application.yml"), "server:\n  port: 9091\n").unwrap();
        assert_eq!(spring_port(d.path()), 9091);
        std::fs::write(d.path().join("config/application.yml"), "server:\n  port: 0\n").unwrap();
        assert_eq!(spring_port(d.path()), 8080);
    }

    #[test]
    fn python_dependency_matching() {
        let t = clean_dependency_text("fastapi==0.110\nuvicorn[standard]>=0.2\n# flask\nflask-cors\n");
        assert!(has_python_dep(&t, "fastapi"));
        assert!(has_python_dep(&t, "uvicorn"));
        assert!(!has_python_dep(&t, "flask"), "comments and similarly named packages must not match");
        let toml = "[project]\nname = \"fastapi-demo\"\ndependencies = [\"Flask>=3\", 'streamlit']\n";
        let t = toml.to_lowercase();
        assert!(has_python_dep(&t, "flask"));
        assert!(has_python_dep(&t, "streamlit"));
        assert!(!has_python_dep(&t, "fastapi"));
        assert!(has_python_dep("django = \"^5\"\n", "django"));
    }
}
