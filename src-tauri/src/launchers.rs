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

/// A port number written into a Python script (`port=8000`, `PORT = 5000`).
pub fn py_hard_port(text: &str) -> Option<u16> {
    let hard = Regex::new(r"(?m)(?:\bport\s*=\s*|^\s*([A-Z_]*PORT)\s*=\s*)(\d{2,5})\b").unwrap();
    for c in hard.captures_iter(text) {
        if let Some(var) = c.get(1)
            && is_infra_port_env(var.as_str())
        {
            continue;
        }
        if let Ok(p) = c[2].parse() {
            return Some(p);
        }
    }
    None
}

/// `os.environ.get("APP_PORT", "8001")`, `uvicorn.run(app, port=8000)` and similar in a Python entry script.
pub fn scan_py_port(text: &str) -> PortFound {
    let env_re = Regex::new(
        r#"(?:environ\.get|getenv|environ\s*\[)\s*\(?\s*["']((?:[A-Za-z][A-Za-z0-9_]*_)?PORT(?:_[A-Za-z0-9_]+)?)["']"#,
    )
    .unwrap();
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
    if Regex::new(r"(?:uvicorn|app|server)\.run\(|serve\(|run_simple\(").unwrap().is_match(text) {
        return PortFound { env: None, port: Some(8000) };
    }
    PortFound::default()
}

const JS_CONFIG_STEMS: &[&str] = &["vite.config", "nuxt.config", "astro.config", "vue.config", "rsbuild.config"];
const JS_CONFIG_EXTS: &[&str] = &["ts", "js", "mjs", "mts", "cjs"];

fn scan_js_text(text: &str) -> Option<PortFound> {
    let env_re = Regex::new(r"(?:process\.env|import\.meta\.env|\benv)\.((?:[A-Z][A-Z0-9_]*_)?PORT(?:_[A-Z0-9_]+)?)\b").unwrap();
    let static_re = Regex::new(r"\bport\s*:\s*(\d{4,5})\b").unwrap();
    for c in env_re.captures_iter(text) {
        if is_infra_port_env(&c[1]) {
            continue;
        }
        let end = c.get(0).unwrap().end();
        let port = first_port_after(text, end, 4).or_else(|| static_re.captures(text).and_then(|s| s[1].parse().ok()));
        return Some(PortFound { env: Some(c[1].to_string()), port });
    }
    static_re.captures(text).map(|c| PortFound { env: None, port: c[1].parse().ok() })
}

/// `Number(env.PORT) || 3000`, `server: { port: 3001 }` ... in the dev-server config.
pub fn js_config_port(cx: &Ctx) -> PortFound {
    for stem in JS_CONFIG_STEMS {
        for ext in JS_CONFIG_EXTS {
            if let Some(mut f) = cx.read(&format!("{stem}.{ext}")).and_then(|t| scan_js_text(&t)) {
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

/// `process.env.APP_PORT || 8001` in the entry file of a Node service.
pub fn js_entry_port(cx: &Ctx) -> PortFound {
    for f in JS_ENTRIES {
        if let Some(found) = cx.read(f).and_then(|t| scan_js_text(&t)) {
            return found;
        }
    }
    PortFound::default()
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

/// `server.port` from application.{yml,yaml,properties}; 8080 when absent.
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
    if let Ok(p) = v.parse::<u16>() {
        return Some(p);
    }
    // ${SERVER_PORT:8081}
    let inner = v.strip_prefix("${")?.strip_suffix('}')?;
    inner.split_once(':')?.1.trim().parse().ok()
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
