//! Repository auto detection used by the 添加项目 wizard.
//!
//! Detection is read only: it never writes into the user's repository. The list of launch presets
//! lives in `launchers.rs`; this module decides which of them match a project directory.

use crate::git::{self, Worktree};
use crate::launchers::{self, Category, Ctx};
use crate::model::{ServiceDef, KovraFile};
use crate::paths::{native_path, norm_path};
use indexmap::IndexMap;
use serde::Serialize;
use std::path::{Path, PathBuf};

/// Which preset a detected service matched.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LauncherMatch {
    /// Preset id from `launchers::SPECS` (also returned by `list_launchers`).
    pub launcher: String,
    pub category: Category,
}

#[derive(Debug, Clone, Serialize)]
pub struct RepoInspection {
    /// Directory name of the main worktree.
    pub name: String,
    /// Main worktree root.
    pub path: String,
    pub worktrees: Vec<Worktree>,
    /// `kovra` (services come from `.kovra.yaml`), `unknown`, or the preset id of the first service.
    pub kind: String,
    pub services: IndexMap<String, ServiceDef>,
    /// Service name -> matched preset. Services without an entry were not recognised.
    pub matched: IndexMap<String, LauncherMatch>,
}

/// Result of looking at one project directory.
#[derive(Debug, Clone, Default)]
pub struct Detection {
    pub kind: String,
    pub services: IndexMap<String, ServiceDef>,
    pub matched: IndexMap<String, LauncherMatch>,
}

/// Nearest ancestor directory (excluding `dir` itself) that is a git repository root.
pub fn find_parent_repo(dir: &Path) -> Option<String> {
    let abs = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let mut cur = abs.parent();
    while let Some(p) = cur {
        if p.join(".git").exists() {
            return Some(native_path(&p.to_string_lossy()));
        }
        cur = p.parent();
    }
    None
}

/// A git repository found below a folder the user picked.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RepoFound {
    pub name: String,
    pub path: String,
}

/// The repositories at `path`: the folder itself when it is a repository root, otherwise the git
/// repositories among its sub-folders (two levels deep; hidden and dependency folders skipped).
pub fn find_repos(path: &str) -> Result<Vec<RepoFound>, String> {
    let dir = Path::new(path);
    if !dir.is_dir() {
        return Err(trf!("目录不存在：{path}", "Folder does not exist: {path}"));
    }
    // below the picked folder only real repositories count (`.git` is a folder); linked worktrees
    // (a `.git` file) belong to their repository
    let is_repo = |d: &Path| d.join(".git").is_dir();
    let found = |d: &Path| RepoFound {
        name: d.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "repo".into()),
        path: native_path(&d.to_string_lossy()),
    };
    if dir.join(".git").exists() {
        return Ok(vec![found(dir)]);
    }
    let mut out = vec![];
    for (_, sub) in subdirs(dir) {
        if is_repo(&sub) {
            out.push(found(&sub));
            continue;
        }
        for (_, sub2) in subdirs(&sub) {
            if is_repo(&sub2) {
                out.push(found(&sub2));
            }
        }
    }
    out.truncate(40);
    Ok(out)
}

/// Inspect a directory chosen by the user.
pub fn inspect_repo(path: &str) -> Result<RepoInspection, String> {
    let dir = Path::new(path);
    if !dir.is_dir() {
        return Err(trf!("目录不存在：{path}", "Folder does not exist: {path}"));
    }
    let top = git::toplevel(dir);
    let is_root = top
        .as_deref()
        .map(|t| norm_path(t) == norm_path(&std::fs::canonicalize(dir).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| path.to_string())))
        .unwrap_or(false);
    if !is_root {
        let hint = top
            .map(|t| native_path(&t))
            .or_else(|| find_parent_repo(dir));
        return Err(match hint {
            Some(p) => trf!("所选目录不是 git 仓库的根目录。最近的上级仓库：{p}", "The chosen folder isn't the root of a git repository. The nearest repository above it: {p}"),
            None => tr!("所选目录不是 git 仓库，且未找到上级仓库。", "The chosen folder is not a git repository, and none was found above it.").to_string(),
        });
    }
    let worktrees = git::list_worktrees(path)?;
    let main = worktrees
        .iter()
        .find(|w| !w.bare)
        .ok_or(tr!("该仓库没有可用的 worktree（bare 仓库不受支持）", "This repository has no usable worktree (bare repositories aren't supported)"))?;
    let main_path = native_path(&main.path);
    let name = Path::new(&main_path)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "repo".into());
    let d = detect_dir(Path::new(&main_path), cfg!(windows))?;
    Ok(RepoInspection { name, path: main_path, worktrees, kind: d.kind, services: d.services, matched: d.matched })
}

/// Detect services from a project directory. `windows` selects `mvnw.cmd`-style wrappers.
pub fn detect_dir(dir: &Path, windows: bool) -> Result<Detection, String> {
    let kovra = dir.join(".kovra.yaml");
    if kovra.is_file() {
        let text = std::fs::read_to_string(&kovra).map_err(|e| trf!("读取 {} 失败：{e}", "Couldn't read {}: {e}", kovra.display()))?;
        let f: KovraFile =
            serde_yaml::from_str(&text).map_err(|e| trf!("解析 {} 失败：{e}", "Couldn't parse {}: {e}", kovra.display()))?;
        let mut matched = IndexMap::new();
        for (name, def) in &f.services {
            if let Some(m) = match_launcher(dir, def, windows) {
                matched.insert(name.clone(), m);
            }
        }
        return Ok(Detection { kind: "kovra".into(), services: f.services, matched });
    }

    let found = detect_services(dir, windows);
    let kind = found.first().map(|d| d.launcher.to_string()).unwrap_or_else(|| "unknown".into());
    let mut out = Detection { kind, ..Default::default() };
    for d in found {
        let category = launchers::find_spec(d.launcher).map(|s| s.category).unwrap_or(Category::Backend);
        out.matched.insert(d.name.clone(), LauncherMatch { launcher: d.launcher.into(), category });
        out.services.insert(d.name, d.def);
    }
    Ok(out)
}

pub struct Detected {
    pub name: String,
    pub launcher: &'static str,
    pub def: ServiceDef,
}

/// Every startable service found in `dir`, in the order Java → Python → Go / .NET / Ruby / PHP / Rust →
/// JavaScript / TypeScript (Rails and Laravel projects carry a `package.json` too, so they are tried before it).
pub fn detect_services(dir: &Path, windows: bool) -> Vec<Detected> {
    let java = detect_java(dir, windows);
    if !java.is_empty() {
        return java;
    }
    let py = detect_python(dir, windows);
    if !py.is_empty() {
        return py;
    }
    let native = detect_native(dir, windows);
    if !native.is_empty() {
        return native;
    }
    detect_js(dir, windows)
}

fn single(cx: &Ctx, launcher: &'static str) -> Option<Detected> {
    let def = launchers::build(launcher, cx)?;
    let category = launchers::find_spec(launcher)?.category;
    Some(Detected { name: category.default_service_name().into(), launcher, def })
}

/// A sub-directory as a service: named after the directory, run with `cwd` set to it.
fn module(cx: &Ctx, launcher: &'static str, rel: &str, taken: &[String]) -> Option<Detected> {
    let mut def = launchers::build(launcher, cx)?;
    def.cwd = rel.to_string();
    let base: String = Path::new(rel)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| rel.to_string())
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '-' })
        .collect();
    let mut name = base.clone();
    let mut i = 2;
    while taken.contains(&name) {
        name = format!("{base}-{i}");
        i += 1;
    }
    Some(Detected { name, launcher, def })
}

const SKIP_DIRS: &[&str] = &["node_modules", "target", "build", "src", "out", "bin", "dist", "gradle", "vendor"];

/// Immediate sub-directories worth looking into (sorted, no hidden or build-output directories).
pub fn subdirs(dir: &Path) -> Vec<(String, PathBuf)> {
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    let mut v: Vec<(String, PathBuf)> = rd
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
        .filter(|(n, _)| !n.starts_with('.') && !SKIP_DIRS.contains(&n.as_str()))
        .collect();
    v.sort_by(|a, b| a.0.cmp(&b.0));
    v
}

// ---- Java --------------------------------------------------------------------------------------

fn is_pom_packaging(pom: &str) -> bool {
    pom.contains("<packaging>pom</packaging>")
}

/// Preset of the Maven project in `pom` when it is a runnable application. `root` = the repository
/// root (a parent POM that only aggregates modules is not runnable).
fn maven_app(pom: &str, root: bool) -> Option<&'static str> {
    let p = pom.to_lowercase();
    if root && is_pom_packaging(&p) {
        return None;
    }
    let (spring, quarkus, micronaut) = if root {
        ("spring-boot", "quarkus", "micronaut")
    } else {
        ("spring-boot-maven-plugin", "quarkus-maven-plugin", "micronaut-maven-plugin")
    };
    if p.contains(spring) {
        Some("spring-boot-maven")
    } else if p.contains(quarkus) {
        Some("quarkus-maven")
    } else if p.contains(micronaut) {
        Some("micronaut")
    } else {
        None
    }
}

fn gradle_app(text: &str, root: bool) -> Option<&'static str> {
    let l = text.to_lowercase();
    let spring = if root {
        l.contains("spring-boot") || l.contains("springframework.boot") || l.contains("spring boot")
    } else {
        l.contains("org.springframework.boot") || l.contains("spring-boot-gradle-plugin")
    };
    if spring {
        Some("spring-boot-gradle")
    } else if l.contains("io.quarkus") || (root && l.contains("quarkus")) {
        Some("quarkus-gradle")
    } else if l.contains("io.micronaut.application") || (root && l.contains("micronaut")) {
        Some("micronaut")
    } else {
        None
    }
}

fn read_gradle(cx: &Ctx) -> Option<String> {
    cx.read("build.gradle").or_else(|| cx.read("build.gradle.kts"))
}

/// A Gradle root that only configures sub-projects (`include` in settings, no sources of its own).
fn gradle_root_runnable(cx: &Ctx) -> bool {
    let includes = ["settings.gradle", "settings.gradle.kts"]
        .iter()
        .filter_map(|f| cx.read(f))
        .any(|t| t.lines().any(|l| l.trim_start().starts_with("include")));
    !includes || cx.dir.is_some_and(|d| d.join("src/main").is_dir())
}

fn detect_java(dir: &Path, windows: bool) -> Vec<Detected> {
    let cx = Ctx::at(dir, dir, windows);
    let pom = cx.read("pom.xml");
    let gradle = read_gradle(&cx);
    if pom.is_none() && gradle.is_none() {
        return vec![];
    }
    // the repository root itself
    let mut parent_hint: Option<&'static str> = None;
    if let Some(p) = &pom {
        if let Some(id) = maven_app(p, true) {
            return single(&cx, id).into_iter().collect();
        }
        if is_pom_packaging(&p.to_lowercase()) && p.to_lowercase().contains("spring-boot") {
            parent_hint = Some("spring-boot-maven");
        }
    }
    if let Some(g) = &gradle
        && let Some(id) = gradle_app(g, true)
    {
        if gradle_root_runnable(&cx) {
            return single(&cx, id).into_iter().collect();
        }
        parent_hint = Some(id);
    }
    // multi-module projects: look one level down
    let mut out: Vec<Detected> = vec![];
    for (name, sub) in subdirs(dir) {
        let scx = Ctx::at(&sub, dir, windows);
        let id = scx
            .read("pom.xml")
            .and_then(|t| maven_app(&t, false))
            .or_else(|| read_gradle(&scx).and_then(|t| gradle_app(&t, false)));
        if let Some(id) = id {
            let taken: Vec<String> = out.iter().map(|d| d.name.clone()).collect();
            out.extend(module(&scx, id, &name, &taken));
        }
        if out.len() >= 12 {
            break;
        }
    }
    if out.is_empty()
        && let Some(id) = parent_hint
    {
        // nothing found below: fall back to the root so the user at least sees a command to fix
        return single(&cx, id).into_iter().collect();
    }
    out
}

// ---- Python ------------------------------------------------------------------------------------

fn detect_python(dir: &Path, windows: bool) -> Vec<Detected> {
    let cx = Ctx::at(dir, dir, windows);
    let id = if cx.exists("manage.py") {
        Some("django")
    } else if cx.exists("run.py") {
        // a `run.py` is the author's own entry point: it decides the port and how the server starts
        Some("python-script")
    } else {
        let deps = launchers::python_dependency_text(&cx);
        let framework = ["fastapi", "flask", "streamlit", "uvicorn"].into_iter().find(|n| launchers::has_python_dep(&deps, n));
        framework.or_else(|| {
            // an entry script: `main.py`, or any other root script with a `__main__` guard in a Python project
            (cx.exists("main.py") || (is_python_project(&cx) && launchers::py_entry(&cx).is_some())).then_some("python-script")
        })
    };
    id.and_then(|id| single(&cx, id)).into_iter().collect()
}

/// Is there a Python dependency / environment file in the directory?
fn is_python_project(cx: &Ctx) -> bool {
    let Some(dir) = cx.dir else { return false };
    let reqs = std::fs::read_dir(dir)
        .map(|rd| rd.flatten().any(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            n.starts_with("requirements") && n.ends_with(".txt")
        }))
        .unwrap_or(false);
    reqs || ["pyproject.toml", "Pipfile", "uv.lock", "poetry.lock"].iter().any(|f| cx.exists(f))
}

// ---- Go / .NET / Ruby / PHP / Rust --------------------------------------------------------------

/// A `.go` file of the directory declares `package main` (test files do not count).
fn has_go_main(cx: &Ctx) -> bool {
    let Some(dir) = cx.dir else { return false };
    let Ok(rd) = std::fs::read_dir(dir) else { return false };
    let re = regex::Regex::new(r"(?m)^package\s+main\b").unwrap();
    rd.flatten().any(|e| {
        let n = e.file_name().to_string_lossy().into_owned();
        n.ends_with(".go") && !n.ends_with("_test.go") && cx.read(&n).is_some_and(|t| re.is_match(&t))
    })
}

/// A `*.csproj` of the directory uses the ASP.NET Core web SDK.
fn has_dotnet_web(cx: &Ctx) -> bool {
    let Some(dir) = cx.dir else { return false };
    let Ok(rd) = std::fs::read_dir(dir) else { return false };
    rd.flatten().any(|e| {
        let n = e.file_name().to_string_lossy().into_owned();
        n.ends_with(".csproj") && cx.read(&n).is_some_and(|t| t.contains("Microsoft.NET.Sdk.Web"))
    })
}

/// A Rust crate with a binary target that depends on one of the common web frameworks.
fn has_rust_web(cx: &Ctx) -> bool {
    let Some(text) = cx.read("Cargo.toml") else { return false };
    let has_bin = text.contains("[[bin]]") || cx.exists("src/main.rs");
    let dep = regex::Regex::new(r"(?m)^\s*(?:actix-web|axum|rocket|warp)\s*[=.]|^\s*\[(?:[\w-]+\.)?dependencies\.(?:actix-web|axum|rocket|warp)\]").unwrap();
    has_bin && dep.is_match(&text)
}

/// Which of Laravel / Rails / .NET / Go / Rust preset the directory is, from marker files in the directory itself.
fn native_launcher(cx: &Ctx) -> Option<&'static str> {
    if cx.exists("artisan") {
        Some("laravel")
    } else if cx.exists("bin/rails") && cx.read("Gemfile").is_some_and(|g| regex::Regex::new(r#"(?m)^\s*gem\s+["']rails["']"#).unwrap().is_match(&g)) {
        Some("rails")
    } else if has_dotnet_web(cx) {
        Some("dotnet")
    } else if cx.exists("go.mod") && has_go_main(cx) {
        Some("go")
    } else if has_rust_web(cx) {
        Some("rust")
    } else {
        None
    }
}

fn detect_native(dir: &Path, windows: bool) -> Vec<Detected> {
    let cx = Ctx::at(dir, dir, windows);
    if let Some(id) = native_launcher(&cx) {
        return single(&cx, id).into_iter().collect();
    }
    // modules: one level down, and the projects of a `src/` folder (the usual .NET layout)
    let mut candidates: Vec<(String, PathBuf)> = subdirs(dir);
    candidates.extend(subdirs(&dir.join("src")).into_iter().map(|(n, p)| (format!("src/{n}"), p)));
    let mut out: Vec<Detected> = vec![];
    for (rel, sub) in candidates {
        let scx = Ctx::at(&sub, dir, windows);
        if let Some(id) = native_launcher(&scx) {
            let taken: Vec<String> = out.iter().map(|d| d.name.clone()).collect();
            out.extend(module(&scx, id, &rel, &taken));
        }
        if out.len() >= 12 {
            break;
        }
    }
    out
}

// ---- JavaScript / TypeScript -------------------------------------------------------------------

/// Which JS preset a `package.json` belongs to. More specific frameworks are tested first: a Next.js
/// project that also depends on `vite` (for tests) is still Next.js.
fn node_launcher(cx: &Ctx) -> Option<&'static str> {
    let pkg: serde_json::Value = serde_json::from_str(&cx.read("package.json")?).ok()?;
    let has = |name: &str| {
        ["dependencies", "devDependencies", "peerDependencies"]
            .iter()
            .any(|k| pkg.get(k).and_then(|d| d.get(name)).is_some())
    };
    let order: &[(&str, &[&str])] = &[
        ("next", &["next"]),
        ("nuxt", &["nuxt", "nuxt3"]),
        ("astro", &["astro"]),
        ("remix", &["@remix-run/dev"]),
        ("umi", &["umi", "@umijs/max"]),
        ("nestjs", &["@nestjs/core"]),
        ("cra", &["react-scripts"]),
        ("vue-cli", &["@vue/cli-service"]),
        ("angular", &["@angular/cli"]),
        ("vite", &["vite"]),
    ];
    for (id, deps) in order {
        if deps.iter().any(|d| has(d)) {
            // needs a script to run; the generic fallback below handles the rest
            return launchers::node_script(cx, id).map(|_| *id);
        }
    }
    // express / koa / fastify / hono ..., or simply a dev / start script
    launchers::node_script(cx, "node").map(|_| "node")
}

fn workspace_patterns(dir: &Path) -> Vec<String> {
    let mut pats: Vec<String> = vec![];
    if let Ok(t) = std::fs::read_to_string(dir.join("pnpm-workspace.yaml"))
        && let Ok(v) = serde_yaml::from_str::<serde_yaml::Value>(&t)
        && let Some(seq) = v.get("packages").and_then(|p| p.as_sequence())
    {
        pats.extend(seq.iter().filter_map(|s| s.as_str().map(String::from)));
    }
    if let Ok(t) = std::fs::read_to_string(dir.join("package.json"))
        && let Ok(v) = serde_json::from_str::<serde_json::Value>(&t)
    {
        let ws = v.get("workspaces");
        let list = ws.and_then(|w| w.as_array().or_else(|| w.get("packages").and_then(|p| p.as_array())));
        if let Some(a) = list {
            pats.extend(a.iter().filter_map(|s| s.as_str().map(String::from)));
        }
    }
    pats
}

fn is_workspace_root(dir: &Path) -> bool {
    !workspace_patterns(dir).is_empty()
}

/// Candidate project directories of a monorepo: `apps/*`, `packages/*` and the configured globs of
/// the form `dir/*`.
fn workspace_children(dir: &Path) -> Vec<(String, PathBuf)> {
    let mut parents: Vec<String> = vec!["apps".into(), "packages".into()];
    for p in workspace_patterns(dir) {
        let p = p.trim_start_matches("./").trim_end_matches('/');
        let base = p.trim_end_matches("/**").trim_end_matches("/*");
        if base != p && !base.is_empty() && !base.contains('*') && !parents.iter().any(|x| x == base) {
            parents.push(base.to_string());
        }
    }
    let mut out = vec![];
    for parent in parents {
        for (name, path) in subdirs(&dir.join(&parent)) {
            out.push((format!("{parent}/{name}"), path));
        }
    }
    out
}

fn detect_js(dir: &Path, windows: bool) -> Vec<Detected> {
    let cx = Ctx::at(dir, dir, windows);
    if let Some(id) = node_launcher(&cx) {
        return single(&cx, id).into_iter().collect();
    }
    if !is_workspace_root(dir) {
        return vec![];
    }
    let mut out: Vec<Detected> = vec![];
    for (rel, sub) in workspace_children(dir) {
        let scx = Ctx::at(&sub, dir, windows);
        if let Some(id) = node_launcher(&scx) {
            let taken: Vec<String> = out.iter().map(|d| d.name.clone()).collect();
            out.extend(module(&scx, id, &rel, &taken));
        }
        if out.len() >= 12 {
            break;
        }
    }
    out
}

// ---- start commands offered by 添加服务 ---------------------------------------------------------

/// A start command the 「在现有仓库里加一个服务」 form offers for a repository.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CommandChoice {
    /// The command as the drop-down shows it: without the port arguments (the port has its own field).
    pub label: String,
    /// The whole command, `{{port}}` included (what 高级选项 starts from).
    pub cmd: String,
    /// The heading of the drop-down group.
    pub group: String,
    /// A name for the service.
    pub name: String,
    pub def: ServiceDef,
}

fn choice_name(s: &str) -> String {
    let n: String = s.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') { c } else { '-' }).collect();
    let n = n.trim_matches('-').to_string();
    if n.is_empty() { "service".into() } else { n }
}

/// (the command without its port arguments, the whole command)
fn shown_cmd(def: &ServiceDef, root: &Path, windows: bool) -> (String, String) {
    let whole = crate::envs::resolve(def, root, windows).cmd.split_whitespace().collect::<Vec<_>>().join(" ");
    (crate::envs::without_port_args(&whole), whole)
}

/// Everything that can be started in the repository at `root`: the services detection finds, every `package.json` script
/// (of the root and of the detected JS modules), and the Python entry files (`if __name__ == "__main__"`).
pub fn command_choices(root: &Path, windows: bool) -> Vec<CommandChoice> {
    let mut out: Vec<CommandChoice> = vec![];
    let push = |out: &mut Vec<CommandChoice>, group: String, name: String, def: ServiceDef| {
        let (label, cmd) = shown_cmd(&def, root, windows);
        let key = (label.to_lowercase(), def.cwd.clone());
        if !label.is_empty() && !out.iter().any(|c| (c.label.to_lowercase(), c.def.cwd.clone()) == key) {
            out.push(CommandChoice { label, cmd, group, name, def });
        }
    };
    let found = detect_services(root, windows);
    for d in &found {
        push(&mut out, tr!("识别到的服务", "Detected services").into(), d.name.clone(), d.def.clone());
    }
    // package.json scripts: the root and every JS module detection found
    let mut js_dirs: Vec<(String, Option<&'static str>)> = vec![(String::new(), None)];
    for d in &found {
        let js = launchers::find_spec(d.launcher).is_some_and(|s| s.group == launchers::GROUP_JS);
        if js {
            match js_dirs.iter_mut().find(|(c, _)| *c == d.def.cwd) {
                Some(e) => e.1 = Some(d.launcher),
                None => js_dirs.push((d.def.cwd.clone(), Some(d.launcher))),
            }
        }
    }
    for (cwd, launcher) in js_dirs {
        let dir = if cwd.is_empty() { root.to_path_buf() } else { root.join(&cwd) };
        let cx = Ctx::at(&dir, root, windows);
        let id = launcher.or_else(|| node_launcher(&cx)).unwrap_or("node");
        let group = if cwd.is_empty() { tr!("package.json 脚本", "package.json scripts").to_string() } else { trf!("{cwd}/package.json 脚本", "{cwd}/package.json scripts") };
        for script in launchers::package_scripts(&cx) {
            if let Some(mut def) = launchers::build_with(id, &cx, Some(&script)) {
                def.cwd = cwd.clone();
                def.script = Some(script.clone());
                push(&mut out, group.clone(), choice_name(&script), def);
            }
        }
    }
    // Python entry files at the root
    let cx = Ctx::at(root, root, windows);
    let mut py: Vec<String> = std::fs::read_dir(root)
        .map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    py.retain(|n| n.ends_with(".py") && !matches!(n.as_str(), "setup.py" | "conftest.py" | "manage.py"));
    py.sort();
    for file in py {
        let Some(text) = cx.read(&file) else { continue };
        if !text.contains("__name__") {
            continue;
        }
        let found = launchers::scan_py_port(&text);
        let def = ServiceDef {
            launcher: Some("custom".into()),
            cmd: cx.py_script(&file, "").trim_end().to_string(),
            port: found.port,
            port_env: found.env,
            ..Default::default()
        };
        push(&mut out, tr!("Python 入口文件", "Python entry files").into(), choice_name(file.trim_end_matches(".py")), def);
    }
    out.truncate(60);
    out
}

// ---- identification of existing definitions (edit mode) ----------------------------------------

fn norm_cmd(cmd: &str) -> String {
    let mut s = cmd.trim().to_lowercase().replace('\\', "/");
    while let Some(rest) = s.strip_prefix("../").or_else(|| s.strip_prefix("./")) {
        s = rest.to_string();
    }
    s.replace("mvnw.cmd", "mvnw").replace("gradlew.bat", "gradlew").split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Which preset produced `def`? Used to fill the drop-down when an existing workspace is edited; `None`
/// means the command was written by hand (the wizard shows it as a custom command and keeps it).
pub fn match_launcher(dir: &Path, def: &ServiceDef, windows: bool) -> Option<LauncherMatch> {
    let want = norm_cmd(&def.cmd);
    if want.is_empty() {
        return None;
    }
    let service_dir = if def.cwd.trim().is_empty() { dir.to_path_buf() } else { dir.join(def.cwd.trim()) };
    let root_cx = Ctx::at(&service_dir, dir, windows);
    let generic = Ctx::generic(windows);
    let same = |id: &str| {
        [&root_cx, &generic]
            .iter()
            .any(|cx| launchers::build(id, cx).is_some_and(|d| norm_cmd(&d.cmd) == want))
    };
    // presets detected in this very directory win (Vite, Nuxt and Astro share a command line)
    let detected = detect_services(dir, windows);
    let id = detected
        .iter()
        .map(|d| d.launcher)
        .find(|id| same(id))
        .or_else(|| {
            // several presets share a command line (Remix / Umi / Node all run `<pm> dev`): the plain
            // Node service is the most neutral reading, so it is tried first
            let mut ids: Vec<&str> = launchers::SPECS.iter().map(|s| s.id).collect();
            ids.sort_by_key(|id| u8::from(*id != "node"));
            ids.into_iter().find(|id| same(id))
        })?;
    let category = launchers::find_spec(id)?.category;
    Some(LauncherMatch { launcher: id.into(), category })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn command_choices_list_detected_services_scripts_and_python_entries() {
        let d = dir_with(&[
            ("package.json", r#"{"scripts":{"dev":"vite","worker":"node worker.js","build":"vite build"},"devDependencies":{"vite":"5"}}"#),
            ("jobs.py", "import os\nPORT = int(os.environ.get('JOBS_PORT', '9100'))\nif __name__ == '__main__':\n    run()\n"),
            ("util.py", "def helper(): pass\n"),
        ]);
        let c = command_choices(d.path(), true);
        let labels: Vec<(&str, &str)> = c.iter().map(|x| (x.group.as_str(), x.label.as_str())).collect();
        assert_eq!(c[0].group, "识别到的服务", "{labels:?}");
        assert!(c[0].label.contains("npm run dev"), "{labels:?}");
        assert!(c.iter().any(|x| x.group == "package.json 脚本" && x.label == "npm run worker" && x.name == "worker" && x.def.script.as_deref() == Some("worker")), "{labels:?}");
        assert_eq!(c.iter().filter(|x| x.label.contains("npm run dev")).count(), 1, "the detected one is not listed twice: {labels:?}");
        let jobs = c.iter().find(|x| x.group == "Python 入口文件").expect("jobs.py");
        assert_eq!((jobs.name.as_str(), jobs.def.port, jobs.def.port_env.as_deref()), ("jobs", Some(9100), Some("JOBS_PORT")));
        assert!(jobs.label.ends_with("jobs.py"), "{}", jobs.label);
        assert!(!c.iter().any(|x| x.label.contains("util.py")), "a module without a __main__ guard is no entry");
        assert!(command_choices(dir_with(&[]).path(), true).is_empty());
    }

    fn dir_with(files: &[(&str, &str)]) -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        for (name, content) in files {
            let p = d.path().join(name);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, content).unwrap();
        }
        d
    }

    /// First detected service as (preset id, definition).
    fn one(d: &tempfile::TempDir, windows: bool) -> (String, ServiceDef) {
        let det = detect_dir(d.path(), windows).unwrap();
        let (name, def) = det.services.iter().next().map(|(k, v)| (k.clone(), v.clone())).expect("a service");
        let m = &det.matched[&name];
        assert_eq!(det.kind, m.launcher);
        (m.launcher.clone(), def)
    }

    fn kind_of(d: &tempfile::TempDir) -> String {
        detect_dir(d.path(), false).unwrap().kind
    }

    // ---- Java ----

    #[test]
    fn spring_maven_with_wrapper_per_platform() {
        let d = dir_with(&[
            ("pom.xml", "<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent></project>"),
            ("mvnw", ""),
            ("mvnw.cmd", ""),
            ("src/main/resources/application.yml", "server:\n  port: 9100\n"),
        ]);
        let (id, def) = one(&d, false);
        assert_eq!(id, "spring-boot-maven");
        assert_eq!(def.cmd, "./mvnw spring-boot:run");
        assert_eq!(def.port, Some(9100));
        assert_eq!(def.port_env.as_deref(), Some("SERVER_PORT"));
        assert_eq!(one(&d, true).1.cmd, "mvnw.cmd spring-boot:run");
        let det = detect_dir(d.path(), false).unwrap();
        assert_eq!(det.matched["api"].category, Category::Backend);
    }

    #[test]
    fn spring_maven_without_wrapper_defaults() {
        let d = dir_with(&[("pom.xml", "<dependency>spring-boot-starter-web</dependency>")]);
        let (_, def) = one(&d, true);
        assert_eq!(def.cmd, "mvn spring-boot:run");
        assert_eq!(def.port, Some(8080));
    }

    #[test]
    fn plain_maven_is_not_recognised() {
        let d = dir_with(&[("pom.xml", "<project/>")]);
        let det = detect_dir(d.path(), false).unwrap();
        assert_eq!(det.kind, "unknown");
        assert!(det.services.is_empty() && det.matched.is_empty());
    }

    #[test]
    fn spring_gradle() {
        let d = dir_with(&[
            ("build.gradle.kts", "plugins { id(\"org.springframework.boot\") version \"3.2.0\" }"),
            ("gradlew", ""),
            ("src/main/resources/application.properties", "# c\nserver.port=7001\n"),
        ]);
        let (id, def) = one(&d, false);
        assert_eq!(id, "spring-boot-gradle");
        assert_eq!(def.cmd, "./gradlew bootRun");
        assert_eq!(def.port, Some(7001));
        assert_eq!(one(&d, true).1.cmd, "gradlew.bat bootRun");
        let d = dir_with(&[("build.gradle", "id 'org.springframework.boot'")]);
        assert_eq!(one(&d, false).1.cmd, "gradle bootRun");
    }

    #[test]
    fn quarkus_maven_and_gradle() {
        let d = dir_with(&[("pom.xml", "<plugin>quarkus-maven-plugin</plugin>"), ("mvnw", "")]);
        let (id, def) = one(&d, false);
        assert_eq!(id, "quarkus-maven");
        assert_eq!(def.cmd, "./mvnw quarkus:dev");
        assert_eq!(def.port_env.as_deref(), Some("QUARKUS_HTTP_PORT"));
        assert_eq!(def.port, Some(8080));
        let d = dir_with(&[("build.gradle", "plugins { id 'io.quarkus' }")]);
        let (id, def) = one(&d, true);
        assert_eq!(id, "quarkus-gradle");
        assert_eq!(def.cmd, "gradle quarkusDev");
        assert_eq!(def.port_env.as_deref(), Some("QUARKUS_HTTP_PORT"));
    }

    #[test]
    fn micronaut_maven_and_gradle() {
        let d = dir_with(&[("pom.xml", "<parent>micronaut-parent</parent>")]);
        let (id, def) = one(&d, false);
        assert_eq!(id, "micronaut");
        assert_eq!(def.cmd, "mvn mn:run");
        assert_eq!(def.port_env.as_deref(), Some("MICRONAUT_SERVER_PORT"));
        let d = dir_with(&[("build.gradle", "plugins { id(\"io.micronaut.application\") }"), ("gradlew.bat", "")]);
        let (id, def) = one(&d, true);
        assert_eq!(id, "micronaut");
        assert_eq!(def.cmd, "gradlew.bat run");
    }

    #[test]
    fn multi_module_maven_finds_runnable_modules() {
        let d = dir_with(&[
            ("pom.xml", "<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent><packaging>pom</packaging><modules><module>core</module><module>web</module></modules></project>"),
            ("mvnw", ""),
            ("mvnw.cmd", ""),
            ("core/pom.xml", "<project><artifactId>core</artifactId></project>"),
            ("web/pom.xml", "<project><build><plugins><plugin>spring-boot-maven-plugin</plugin></plugins></build></project>"),
            ("web/src/main/resources/application.properties", "server.port=8090"),
            ("admin/pom.xml", "<project><build><plugin>spring-boot-maven-plugin</plugin></build></project>"),
        ]);
        let det = detect_dir(d.path(), true).unwrap();
        let names: Vec<_> = det.services.keys().cloned().collect();
        assert_eq!(names, vec!["admin", "web"], "only modules with the Spring Boot plugin, library modules are skipped");
        let web = &det.services["web"];
        assert_eq!(web.cwd, "web");
        assert_eq!(web.cmd, "..\\mvnw.cmd spring-boot:run", "the wrapper lives in the root");
        assert_eq!(web.port, Some(8090));
        let det = detect_dir(d.path(), false).unwrap();
        assert_eq!(det.services["web"].cmd, "../mvnw spring-boot:run");
        assert_eq!(det.matched["web"].launcher, "spring-boot-maven");
    }

    #[test]
    fn multi_module_gradle_root_with_include_is_not_runnable() {
        let d = dir_with(&[
            ("build.gradle", "plugins { id 'org.springframework.boot' version '3.2.0' apply false }"),
            ("settings.gradle", "rootProject.name = 'x'\ninclude 'app', 'lib'\n"),
            ("gradlew", ""),
            ("app/build.gradle", "plugins { id 'org.springframework.boot' }"),
            ("lib/build.gradle", "plugins { id 'java-library' }"),
        ]);
        let det = detect_dir(d.path(), false).unwrap();
        assert_eq!(det.services.keys().collect::<Vec<_>>(), vec!["app"]);
        assert_eq!(det.services["app"].cmd, "../gradlew bootRun");
        assert_eq!(det.services["app"].cwd, "app");
        // a single-module Gradle project that has sources is still the root itself
        let d = dir_with(&[
            ("build.gradle", "plugins { id 'org.springframework.boot' }"),
            ("settings.gradle", "include 'x'\n"),
            ("src/main/java/A.java", ""),
        ]);
        assert!(detect_dir(d.path(), false).unwrap().services.contains_key("api"));
    }

    // ---- Python ----

    #[test]
    fn django_by_manage_py() {
        let d = dir_with(&[("manage.py", "#!/usr/bin/env python\n")]);
        let (id, def) = one(&d, false);
        assert_eq!(id, "django");
        assert_eq!(def.cmd, "python3 manage.py runserver {{port}}");
        assert_eq!(def.port, Some(8000));
        assert_eq!(def.port_env, None);
        assert_eq!(one(&d, true).1.cmd, "python manage.py runserver {{port}}");
    }

    #[test]
    fn fastapi_finds_module_and_variable() {
        let d = dir_with(&[
            ("requirements.txt", "fastapi>=0.110\nuvicorn[standard]\n"),
            ("app/main.py", "from fastapi import FastAPI\n\napi = FastAPI(title='x')\n"),
        ]);
        let (id, def) = one(&d, true);
        assert_eq!(id, "fastapi");
        assert_eq!(def.cmd, "python -m uvicorn app.main:api --reload --port {{port}}");
        assert_eq!(def.port, Some(8000));
        let d = dir_with(&[("pyproject.toml", "[project]\ndependencies = [\"fastapi\"]\n")]);
        assert_eq!(one(&d, true).1.cmd, "python -m uvicorn main:app --reload --port {{port}}", "no entry file found: main:app");
    }

    #[test]
    fn flask_with_and_without_entry() {
        let d = dir_with(&[("requirements.txt", "Flask==3.0\n"), ("app.py", "from flask import Flask\napp = Flask(__name__)\n")]);
        let (id, def) = one(&d, false);
        assert_eq!(id, "flask");
        assert_eq!(def.cmd, "python3 -m flask --app app run --port {{port}}");
        assert_eq!(def.port, Some(5000));
        let d = dir_with(&[("requirements.txt", "flask\n")]);
        assert_eq!(one(&d, false).1.cmd, "python3 -m flask run --port {{port}}");
        let d = dir_with(&[("requirements.txt", "flask\n"), ("wsgi.py", "application = Flask(__name__)\n")]);
        assert_eq!(one(&d, false).1.cmd, "python3 -m flask --app wsgi:application run --port {{port}}");
    }

    #[test]
    fn streamlit_entry() {
        let d = dir_with(&[("Pipfile", "[packages]\nstreamlit = \"*\"\n"), ("streamlit_app.py", "")]);
        let (id, def) = one(&d, false);
        assert_eq!(id, "streamlit");
        assert_eq!(def.cmd, "pipenv run streamlit run streamlit_app.py --server.port {{port}}");
        assert_eq!(def.port, Some(8501));
    }

    #[test]
    fn uvicorn_without_fastapi() {
        let d = dir_with(&[("requirements.txt", "starlette\nuvicorn\n"), ("main.py", "")]);
        let (id, def) = one(&d, false);
        assert_eq!(id, "uvicorn");
        assert_eq!(def.cmd, "python3 -m uvicorn main:app --port {{port}}");
        // fastapi takes precedence over uvicorn
        let d = dir_with(&[("requirements.txt", "uvicorn\nfastapi\n")]);
        assert_eq!(kind_of(&d), "fastapi");
    }

    #[test]
    fn python_runner_prefix() {
        let deps = ("requirements.txt", "fastapi\n");
        let cmd = |extra: &[(&str, &str)], windows| {
            let mut files = vec![deps];
            files.extend_from_slice(extra);
            one(&dir_with(&files), windows).1.cmd
        };
        assert_eq!(cmd(&[("uv.lock", "")], false), "uv run uvicorn main:app --reload --port {{port}}");
        assert_eq!(cmd(&[("poetry.lock", "")], false), "poetry run uvicorn main:app --reload --port {{port}}");
        assert_eq!(cmd(&[("Pipfile", "")], true), "pipenv run uvicorn main:app --reload --port {{port}}");
        assert_eq!(cmd(&[(".venv/Scripts/python.exe", "")], true), ".venv\\Scripts\\python.exe -m uvicorn main:app --reload --port {{port}}");
        assert_eq!(cmd(&[("venv/bin/python", "")], false), "venv/bin/python -m uvicorn main:app --reload --port {{port}}");
        assert_eq!(cmd(&[], true), "python -m uvicorn main:app --reload --port {{port}}");
        // a Windows venv does not count on Unix
        assert_eq!(cmd(&[(".venv/Scripts/python.exe", "")], false), "python3 -m uvicorn main:app --reload --port {{port}}");
        // uv wins over a venv directory
        assert_eq!(cmd(&[("uv.lock", ""), (".venv/bin/python", "")], false), "uv run uvicorn main:app --reload --port {{port}}");
        // django through the runner
        let d = dir_with(&[("manage.py", ""), ("poetry.lock", "")]);
        assert_eq!(one(&d, false).1.cmd, "poetry run python manage.py runserver {{port}}");
    }

    #[test]
    fn python_entry_script_other_than_run_or_main() {
        let guard = "import os\nif __name__ == \"__main__\":\n    run(int(os.environ.get('SERVER_PORT', 9300)))\n";
        // a Python project (dependency file) with a guarded `server.py`
        let d = dir_with(&[("requirements.txt", "requests\n"), ("server.py", guard), ("helpers.py", "x = 1\n")]);
        let det = detect_dir(d.path(), false).unwrap();
        assert_eq!(det.kind, "python-script");
        let def = &det.services["api"];
        assert_eq!(def.cmd.trim(), "python3 server.py");
        assert_eq!((def.port, def.port_env.as_deref()), (Some(9300), Some("SERVER_PORT")));
        // without any Python dependency file a stray script with a guard is not a service
        let d = dir_with(&[("build.py", guard), ("README.md", "x")]);
        assert_eq!(kind_of(&d), "unknown");
        // and it does not hide a JS project
        let d = dir_with(&[("build.py", guard), ("package.json", r#"{"scripts":{"dev":"x"},"devDependencies":{"vite":"5"}}"#)]);
        assert_eq!(kind_of(&d), "vite");
    }

    // ---- Go / .NET / Ruby / PHP / Rust ----

    #[test]
    fn go_needs_go_mod_and_a_main_package() {
        let d = dir_with(&[("go.mod", "module example.com/x\n\ngo 1.22\n"), ("main.go", "package main\n\nfunc main() {}\n")]);
        let (id, def) = one(&d, false);
        assert_eq!(id, "go");
        assert_eq!(def.cmd, "go run .");
        assert_eq!((def.port, def.port_env.as_deref()), (Some(8080), Some("PORT")));
        assert_eq!(detect_dir(d.path(), false).unwrap().matched["api"].category, Category::Backend);
        // a library: go.mod, no main package (a test file does not count)
        let d = dir_with(&[("go.mod", "module x\n"), ("lib.go", "package lib\n"), ("main_test.go", "package main\n")]);
        assert_eq!(kind_of(&d), "unknown");
        // a main package without go.mod is not a module
        assert_eq!(kind_of(&dir_with(&[("main.go", "package main\n")])), "unknown");
        // a module below the root
        let d = dir_with(&[("server/go.mod", "module x\n"), ("server/main.go", "package main\n")]);
        let det = detect_dir(d.path(), false).unwrap();
        assert_eq!(det.services.keys().collect::<Vec<_>>(), vec!["server"]);
        assert_eq!(det.services["server"].cwd, "server");
        assert_eq!(det.matched["server"].launcher, "go");
    }

    #[test]
    fn dotnet_needs_the_web_sdk() {
        let web = "<Project Sdk=\"Microsoft.NET.Sdk.Web\">\n  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>\n</Project>";
        let d = dir_with(&[("Shop.csproj", web), ("Program.cs", "")]);
        let (id, def) = one(&d, true);
        assert_eq!(id, "dotnet");
        assert_eq!(def.cmd, "dotnet run --urls http://127.0.0.1:{{port}}");
        assert_eq!((def.port, def.port_env.as_deref()), (Some(5000), None));
        assert_eq!(crate::envs::without_port_args(&def.cmd), "dotnet run");
        // a console / library project is not a web service
        let d = dir_with(&[("Tool.csproj", "<Project Sdk=\"Microsoft.NET.Sdk\"></Project>")]);
        assert_eq!(kind_of(&d), "unknown");
        // the usual `src/<Project>/<Project>.csproj` layout
        let d = dir_with(&[("src/Shop.Api/Shop.Api.csproj", web), ("src/Shop.Core/Shop.Core.csproj", "<Project Sdk=\"Microsoft.NET.Sdk\"/>")]);
        let det = detect_dir(d.path(), false).unwrap();
        assert_eq!(det.services.keys().collect::<Vec<_>>(), vec!["Shop.Api"]);
        assert_eq!(det.services["Shop.Api"].cwd, "src/Shop.Api");
        assert_eq!(det.matched["Shop.Api"].launcher, "dotnet");
    }

    #[test]
    fn rails_needs_the_rails_gem_and_bin_rails() {
        let gemfile = "source 'https://rubygems.org'\ngem 'rails', '~> 7.1'\n";
        let d = dir_with(&[("Gemfile", gemfile), ("bin/rails", "#!/usr/bin/env ruby\n"), ("package.json", r#"{"scripts":{"dev":"x"}}"#)]);
        let (id, def) = one(&d, false);
        assert_eq!(id, "rails", "a package.json next to it does not turn it into a JS project");
        assert_eq!(def.cmd, "bin/rails server -p {{port}}");
        assert_eq!((def.port, def.port_env.as_deref()), (Some(3000), None));
        assert_eq!(crate::envs::without_port_args(&def.cmd), "bin/rails server");
        // Gemfile without rails (sinatra), or rails without bin/rails
        assert_eq!(kind_of(&dir_with(&[("Gemfile", "gem 'sinatra'\n"), ("bin/rails", "")])), "unknown");
        assert_eq!(kind_of(&dir_with(&[("Gemfile", gemfile)])), "unknown");
    }

    #[test]
    fn laravel_by_artisan() {
        let d = dir_with(&[("artisan", "#!/usr/bin/env php\n"), ("composer.json", "{}"), ("package.json", r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"5"}}"#)]);
        let (id, def) = one(&d, true);
        assert_eq!(id, "laravel", "Laravel ships a Vite package.json too");
        assert_eq!(def.cmd, "php artisan serve --port={{port}}");
        assert_eq!((def.port, def.port_env.as_deref()), (Some(8000), None));
        assert_eq!(crate::envs::without_port_args(&def.cmd), "php artisan serve");
        assert_eq!(kind_of(&dir_with(&[("composer.json", "{}")])), "unknown");
    }

    #[test]
    fn rust_needs_a_binary_and_a_web_framework() {
        let cargo = |deps: &str| format!("[package]\nname = \"svc\"\nversion = \"0.1.0\"\n\n[dependencies]\n{deps}\n");
        for dep in ["axum = \"0.7\"", "actix-web = { version = \"4\" }", "rocket = \"0.5\"", "warp = \"0.3\""] {
            let d = dir_with(&[("Cargo.toml", &cargo(dep)), ("src/main.rs", "fn main() {}")]);
            let (id, def) = one(&d, false);
            assert_eq!(id, "rust", "{dep}");
            assert_eq!(def.cmd, "cargo run");
            assert_eq!((def.port, def.port_env.as_deref()), (Some(8080), Some("PORT")));
        }
        // a table-style dependency
        let d = dir_with(&[("Cargo.toml", "[package]\nname = \"s\"\n[dependencies.axum]\nversion = \"0.7\"\n"), ("src/main.rs", "")]);
        assert_eq!(kind_of(&d), "rust");
        // a library crate, or a binary without a web framework (a CLI, Tauri)
        assert_eq!(kind_of(&dir_with(&[("Cargo.toml", &cargo("axum = \"0.7\"")), ("src/lib.rs", "")])), "unknown");
        assert_eq!(kind_of(&dir_with(&[("Cargo.toml", &cargo("clap = \"4\"")), ("src/main.rs", "")])), "unknown");
        // an explicit [[bin]] target counts
        let d = dir_with(&[("Cargo.toml", &format!("{}\n[[bin]]\nname = \"x\"\npath = \"bin/x.rs\"\n", cargo("axum = \"0.7\"")))]);
        assert_eq!(kind_of(&d), "rust");
        // a crate below the root of a workspace
        let d = dir_with(&[("Cargo.toml", "[workspace]\nmembers = [\"api\"]\n"), ("api/Cargo.toml", &cargo("axum = \"0.7\"")), ("api/src/main.rs", "")]);
        let det = detect_dir(d.path(), false).unwrap();
        assert_eq!(det.services.keys().collect::<Vec<_>>(), vec!["api"]);
        assert_eq!(det.services["api"].cwd, "api");
    }

    // ---- JavaScript / TypeScript ----

    fn node(deps: &str, lock: Option<&str>) -> tempfile::TempDir {
        node_with_scripts(r#""dev":"x""#, deps, lock)
    }

    fn node_with_scripts(scripts: &str, deps: &str, lock: Option<&str>) -> tempfile::TempDir {
        let pkg = format!(r#"{{"scripts":{{{scripts}}},"devDependencies":{{{deps}}}}}"#);
        match lock {
            Some(l) => dir_with(&[("package.json", &pkg), (l, "")]),
            None => dir_with(&[("package.json", &pkg)]),
        }
    }

    #[test]
    fn vite_per_package_manager() {
        let d = node(r#""vite":"^5""#, None);
        let (id, def) = one(&d, false);
        assert_eq!(id, "vite");
        assert_eq!(def.cmd, "npm run dev -- --port {{port}}");
        assert_eq!(def.port, Some(5173));
        assert_eq!(def.port_env, None);
        assert_eq!(one(&node(r#""vite":"^5""#, Some("pnpm-lock.yaml")), false).1.cmd, "pnpm dev --port {{port}}");
        assert_eq!(one(&node(r#""vite":"^5""#, Some("yarn.lock")), false).1.cmd, "yarn dev --port {{port}}");
        assert_eq!(one(&node(r#""vite":"^5""#, Some("bun.lockb")), false).1.cmd, "bun run dev --port {{port}}");
        assert_eq!(one(&node(r#""vite":"^5""#, Some("bun.lock")), false).1.cmd, "bun run dev --port {{port}}");
        // SvelteKit & co. are Vite projects
        assert_eq!(kind_of(&node(r#""@sveltejs/kit":"2","vite":"5""#, None)), "vite");
        assert_eq!(detect_dir(d.path(), false).unwrap().matched["web"].category, Category::Frontend);
    }

    #[test]
    fn next_with_vite_for_tests_is_still_next() {
        let d = node(r#""next":"14","vite":"5""#, Some("package-lock.json"));
        let (id, def) = one(&d, false);
        assert_eq!(id, "next");
        assert_eq!(def.cmd, "npm run dev -- -p {{port}}");
        assert_eq!(def.port, Some(3000));
        assert_eq!(def.port_env, None);
    }

    #[test]
    fn nuxt_astro_and_script_lookup() {
        let (id, def) = one(&node(r#""nuxt":"3""#, Some("pnpm-lock.yaml")), false);
        assert_eq!((id.as_str(), def.cmd.as_str(), def.port), ("nuxt", "pnpm dev --port {{port}}", Some(3000)));
        let (id, def) = one(&node(r#""astro":"4""#, None), false);
        assert_eq!((id.as_str(), def.cmd.as_str(), def.port), ("astro", "npm run dev -- --port {{port}}", Some(4321)));
        // the script that really exists is used
        let d = node_with_scripts(r#""start":"astro dev""#, r#""astro":"4""#, None);
        assert_eq!(one(&d, false).1.cmd, "npm run start -- --port {{port}}");
    }

    #[test]
    fn create_react_app_uses_port_env() {
        let d = node_with_scripts(r#""start":"react-scripts start""#, r#""react-scripts":"5""#, None);
        let (id, def) = one(&d, false);
        assert_eq!(id, "cra");
        assert_eq!(def.cmd, "npm run start");
        assert_eq!(def.port_env.as_deref(), Some("PORT"));
        assert_eq!(def.port, Some(3000));
    }

    #[test]
    fn vue_cli_prefers_serve() {
        let d = node_with_scripts(r#""serve":"vue-cli-service serve","build":"x""#, r#""@vue/cli-service":"5""#, Some("yarn.lock"));
        let (id, def) = one(&d, false);
        assert_eq!(id, "vue-cli");
        assert_eq!(def.cmd, "yarn serve --port {{port}}");
        assert_eq!(def.port, Some(8080));
    }

    #[test]
    fn angular_uses_start() {
        let d = node_with_scripts(r#""start":"ng serve""#, r#""@angular/cli":"17""#, None);
        let (id, def) = one(&d, false);
        assert_eq!(id, "angular");
        assert_eq!(def.cmd, "npm run start -- --port {{port}}");
        assert_eq!(def.port, Some(4200));
    }

    #[test]
    fn remix_and_umi_use_port_env() {
        let (id, def) = one(&node(r#""@remix-run/dev":"2""#, None), false);
        assert_eq!((id.as_str(), def.cmd.as_str(), def.port_env.as_deref(), def.port), ("remix", "npm run dev", Some("PORT"), Some(3000)));
        let (id, def) = one(&node(r#""@umijs/max":"4""#, Some("pnpm-lock.yaml")), false);
        assert_eq!((id.as_str(), def.cmd.as_str(), def.port_env.as_deref(), def.port), ("umi", "pnpm dev", Some("PORT"), Some(8000)));
        assert_eq!(kind_of(&node(r#""umi":"3""#, None)), "umi");
    }

    #[test]
    fn nestjs_is_a_backend_with_start_dev() {
        let d = node_with_scripts(r#""start":"nest start","start:dev":"nest start --watch""#, r#""@nestjs/core":"10""#, None);
        let (id, def) = one(&d, false);
        assert_eq!(id, "nestjs");
        assert_eq!(def.cmd, "npm run start:dev");
        assert_eq!(def.port_env.as_deref(), Some("PORT"));
        assert_eq!(detect_dir(d.path(), false).unwrap().matched["api"].category, Category::Backend);
    }

    #[test]
    fn plain_node_servers() {
        let d = node(r#""express":"4""#, Some("pnpm-lock.yaml"));
        let det = detect_dir(d.path(), false).unwrap();
        assert_eq!(det.kind, "node");
        let s = &det.services["api"];
        assert_eq!(s.cmd, "pnpm dev");
        assert_eq!(s.port_env.as_deref(), Some("PORT"));
        assert_eq!(s.port, Some(3000));
        assert_eq!(det.matched["api"].category, Category::Backend);
        // no dev script: start is used
        let d = node_with_scripts(r#""start":"node server.js""#, r#""fastify":"4""#, None);
        assert_eq!(one(&d, false).1.cmd, "npm run start");
    }

    #[test]
    fn node_without_a_startable_script_is_unknown() {
        let d = dir_with(&[("package.json", r#"{"scripts":{"build":"x"}}"#)]);
        assert_eq!(detect_dir(d.path(), false).unwrap().kind, "unknown");
        let d = dir_with(&[("README.md", "x")]);
        assert_eq!(detect_dir(d.path(), false).unwrap().kind, "unknown");
    }

    #[test]
    fn pnpm_monorepo_without_root_script_lists_sub_projects() {
        let d = dir_with(&[
            ("package.json", r#"{"private":true,"scripts":{"build":"turbo build"}}"#),
            ("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n  - 'packages/*'\n"),
            ("pnpm-lock.yaml", ""),
            ("apps/web/package.json", r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"5"}}"#),
            ("apps/api/package.json", r#"{"scripts":{"start:dev":"nest start --watch"},"dependencies":{"@nestjs/core":"10"}}"#),
            ("packages/ui/package.json", r#"{"scripts":{"build":"tsc"}}"#),
        ]);
        let det = detect_dir(d.path(), false).unwrap();
        assert_eq!(det.services.keys().collect::<Vec<_>>(), vec!["api", "web"]);
        assert_eq!(det.services["web"].cwd, "apps/web");
        assert_eq!(det.services["web"].cmd, "pnpm dev --port {{port}}", "package manager from the root lock file");
        assert_eq!(det.services["api"].cmd, "pnpm start:dev");
        assert_eq!(det.matched["api"].launcher, "nestjs");
        assert_eq!(det.matched["web"].category, Category::Frontend);
        // with a usable root script the root is the service
        let d = dir_with(&[
            ("package.json", r#"{"workspaces":["apps/*"],"scripts":{"dev":"turbo dev"}}"#),
            ("apps/web/package.json", r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"5"}}"#),
        ]);
        assert_eq!(detect_dir(d.path(), false).unwrap().services.keys().collect::<Vec<_>>(), vec!["api"]);
    }

    #[test]
    fn npm_workspaces_use_configured_directories() {
        let d = dir_with(&[
            ("package.json", r#"{"workspaces":{"packages":["services/*"]},"scripts":{}}"#),
            ("services/gateway/package.json", r#"{"scripts":{"dev":"node ."},"dependencies":{"express":"4"}}"#),
        ]);
        let det = detect_dir(d.path(), true).unwrap();
        assert_eq!(det.services.keys().collect::<Vec<_>>(), vec!["gateway"]);
        assert_eq!(det.services["gateway"].cwd, "services/gateway");
    }

    // ---- priorities, .kovra.yaml, identification ----

    #[test]
    fn java_wins_over_python_and_js() {
        let d = dir_with(&[
            ("pom.xml", "spring-boot"),
            ("requirements.txt", "flask"),
            ("package.json", r#"{"scripts":{"dev":"x"},"devDependencies":{"vite":"5"}}"#),
        ]);
        assert_eq!(kind_of(&d), "spring-boot-maven");
        let d = dir_with(&[
            ("requirements.txt", "flask"),
            ("package.json", r#"{"scripts":{"dev":"x"},"devDependencies":{"vite":"5"}}"#),
        ]);
        assert_eq!(kind_of(&d), "flask");
    }

    #[test]
    fn kovra_yaml_wins_and_is_matched_when_possible() {
        let d = dir_with(&[
            ("pom.xml", "spring-boot"),
            (".kovra.yaml", "services:\n  custom:\n    cmd: run-it\n    port: 1234\n  web:\n    cmd: npm run dev -- --port {{port}}\n"),
        ]);
        let det = detect_dir(d.path(), false).unwrap();
        assert_eq!(det.kind, "kovra");
        assert_eq!(det.services["custom"].cmd, "run-it");
        assert_eq!(det.services["custom"].port, Some(1234));
        assert!(!det.matched.contains_key("custom"));
        assert_eq!(det.matched["web"].launcher, "vite");
    }

    #[test]
    fn identify_existing_definitions() {
        let d = dir_with(&[
            ("pom.xml", "spring-boot"),
            ("mvnw", ""),
            ("mvnw.cmd", ""),
        ]);
        let def = |cmd: &str| ServiceDef { cmd: cmd.into(), ..Default::default() };
        // the command the wizard itself generated, on either platform, and the plain command
        for cmd in ["mvnw.cmd spring-boot:run", "./mvnw spring-boot:run", "mvn spring-boot:run"] {
            assert_eq!(match_launcher(d.path(), &def(cmd), true).unwrap().launcher, "spring-boot-maven", "{cmd}");
        }
        // hand-edited commands are not presets
        assert!(match_launcher(d.path(), &def("mvnw.cmd spring-boot:run -Dspring-boot.run.profiles=local"), true).is_none());
        assert!(match_launcher(d.path(), &def(""), true).is_none());
        // Vite, Nuxt and Astro share one command: the project decides
        let d = node(r#""astro":"4""#, Some("pnpm-lock.yaml"));
        assert_eq!(match_launcher(d.path(), &def("pnpm dev --port {{port}}"), false).unwrap().launcher, "astro");
        let empty = dir_with(&[("README.md", "")]);
        assert_eq!(match_launcher(empty.path(), &def("npm run dev -- --port {{port}}"), false).unwrap().launcher, "vite");
        assert_eq!(match_launcher(empty.path(), &def("npm run dev -- -p {{port}}"), false).unwrap().launcher, "next");
        // a sub-project definition is identified inside its cwd
        let m = dir_with(&[
            ("pnpm-lock.yaml", ""),
            ("apps/web/package.json", r#"{"scripts":{"dev":"x"}}"#),
        ]);
        let mut web = def("pnpm dev");
        web.cwd = "apps/web".into();
        assert_eq!(match_launcher(m.path(), &web, false).unwrap().launcher, "node");
    }

    #[test]
    fn every_preset_is_reachable_through_detection_or_identification() {
        // each preset's generic command identifies itself (modulo presets that share a command line)
        let empty = dir_with(&[("README.md", "")]);
        for s in launchers::SPECS {
            let d = launchers::build(s.id, &Ctx::generic(true)).unwrap();
            let m = match_launcher(empty.path(), &d, true).unwrap_or_else(|| panic!("{} is not identified", s.id));
            let same = launchers::build(&m.launcher, &Ctx::generic(true)).unwrap();
            assert_eq!(same.cmd, d.cmd, "{} -> {}", s.id, m.launcher);
        }
    }

    #[test]
    fn non_git_directory_is_an_error_with_hint() {
        let d = tempfile::tempdir().unwrap();
        let sub = d.path().join("sub");
        fs::create_dir_all(&sub).unwrap();
        let err = inspect_repo(&sub.to_string_lossy()).unwrap_err();
        assert!(err.contains("不是 git 仓库") || err.contains("上级仓库"), "{err}");
        assert!(inspect_repo("Z:/definitely/not/here").unwrap_err().contains("不存在"));
    }

    #[test]
    fn parent_repo_lookup() {
        let d = tempfile::tempdir().unwrap();
        fs::create_dir_all(d.path().join(".git")).unwrap();
        let sub = d.path().join("a/b");
        fs::create_dir_all(&sub).unwrap();
        let p = find_parent_repo(&sub).unwrap();
        assert_eq!(
            norm_path(&p),
            norm_path(&fs::canonicalize(d.path()).unwrap().to_string_lossy())
        );
    }

    #[test]
    fn detection_never_writes_into_the_project() {
        let d = dir_with(&[
            ("pom.xml", "spring-boot"),
            ("requirements.txt", "flask"),
            ("package.json", r#"{"scripts":{"dev":"x"}}"#),
        ]);
        let list = |p: &Path| {
            let mut v: Vec<_> = fs::read_dir(p).unwrap().flatten().map(|e| (e.file_name(), e.metadata().unwrap().len())).collect();
            v.sort();
            v
        };
        let before = list(d.path());
        let _ = detect_dir(d.path(), true).unwrap();
        let _ = detect_dir(d.path(), false).unwrap();
        assert_eq!(before, list(d.path()));
    }
}

/// More detection: entry scripts, ports written in files, non-standard scripts.
#[cfg(test)]
mod v2_tests {
    use super::*;
    use crate::envs::{resolve, single_info, PortControl, SingleReason};
    use crate::launchers::{js_config_port, scan_py_port, PortFound};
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

    const RUN_ENV_PORT: &str = "import os\nimport uvicorn\nfrom app import app\n\nif __name__ == \"__main__\":\n    port = int(os.environ.get(\"IMAGE_API_PORT\", \"8001\"))\n    uvicorn.run(app, host=\"0.0.0.0\", port=port)\n";
    const RUN_FIXED_PORT: &str = "import uvicorn\nfrom app import app\n\nif __name__ == \"__main__\":\n    uvicorn.run(app, host=\"0.0.0.0\", port=8000)\n";

    #[test]
    fn python_port_scanning() {
        assert_eq!(scan_py_port(RUN_ENV_PORT), PortFound { env: Some("IMAGE_API_PORT".into()), port: Some(8001) });
        assert_eq!(scan_py_port(RUN_FIXED_PORT), PortFound { env: None, port: Some(8000) });
        assert_eq!(scan_py_port("PORT = 5000\napp.run(port=PORT)"), PortFound { env: None, port: Some(5000) });
        assert_eq!(scan_py_port("p = os.getenv('SERVER_PORT')").env.as_deref(), Some("SERVER_PORT"));
        assert_eq!(scan_py_port("os.environ.get(\"X_PORT\", 9100)").port, Some(9100));
        assert_eq!(scan_py_port("print('hi')"), PortFound::default(), "no server, no port");
        assert_eq!(scan_py_port("uvicorn.run(app)").port, Some(8000), "framework default");
    }

    #[test]
    fn run_py_with_an_environment_variable_port_can_change_port() {
        for (extra, want) in [
            (vec![("uv.lock", "")], "uv run python run.py"),
            (vec![("poetry.lock", "")], "poetry run python run.py"),
            (vec![(".venv/Scripts/python.exe", "")], ".venv\\Scripts\\python.exe run.py"),
            (vec![], "python run.py"),
        ] {
            let mut files = vec![("run.py", RUN_ENV_PORT)];
            files.extend(extra);
            let d = dir_with(&files);
            let det = detect_dir(d.path(), true).unwrap();
            assert_eq!(det.kind, "python-script", "{want}");
            let def = &det.services["api"];
            assert_eq!(def.cmd.trim(), want);
            assert_eq!(def.port, Some(8001));
            assert_eq!(def.port_env.as_deref(), Some("IMAGE_API_PORT"));
            let r = resolve(def, d.path(), true);
            assert_eq!(r.control, PortControl::Env("IMAGE_API_PORT".into()));
            assert_eq!(single_info(def, &r), None);
        }
    }

    #[test]
    fn run_py_with_a_hard_coded_port_is_single_instance() {
        let d = dir_with(&[("run.py", RUN_FIXED_PORT), ("requirements.txt", "fastapi\nuvicorn\n")]);
        let det = detect_dir(d.path(), false).unwrap();
        assert_eq!(det.kind, "python-script", "run.py wins over the framework guess");
        let def = &det.services["api"];
        assert_eq!(def.port, Some(8000));
        assert_eq!(def.port_env, None);
        let r = resolve(def, d.path(), false);
        assert_eq!(r.control, PortControl::None);
        assert_eq!(single_info(def, &r), Some(SingleReason::PortFixed));
        assert_eq!(det.matched["api"].category, Category::Backend);
    }

    #[test]
    fn main_py_is_an_entry_script_unless_a_framework_is_declared() {
        let d = dir_with(&[("main.py", RUN_ENV_PORT)]);
        assert_eq!(detect_dir(d.path(), false).unwrap().kind, "python-script");
        let d = dir_with(&[("main.py", "from fastapi import FastAPI\napp = FastAPI()\n"), ("requirements.txt", "fastapi\n")]);
        assert_eq!(detect_dir(d.path(), false).unwrap().kind, "fastapi");
        let d = dir_with(&[("manage.py", ""), ("run.py", RUN_FIXED_PORT)]);
        assert_eq!(detect_dir(d.path(), false).unwrap().kind, "django");
    }

    #[test]
    fn a_worker_script_without_any_port_has_no_port() {
        let d = dir_with(&[("main.py", "print('working')\n")]);
        let det = detect_dir(d.path(), false).unwrap();
        let def = &det.services["api"];
        assert_eq!(def.port, None);
        assert_eq!(single_info(def, &resolve(def, d.path(), false)), None);
    }

    #[test]
    fn vite_config_port_variable_and_default() {
        let cfg = "export default defineConfig(({mode}) => { const env = loadEnv(mode, process.cwd(), '')\n return { server: { port: Number(env.VITE_DEV_PORT) || 3000 } } })";
        let d = dir_with(&[("vite.config.ts", cfg), ("package.json", r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"5"}}"#)]);
        let cx = Ctx::at(d.path(), d.path(), false);
        assert_eq!(js_config_port(&cx), PortFound { env: Some("VITE_DEV_PORT".into()), port: Some(3000) });
        let det = detect_dir(d.path(), false).unwrap();
        let def = &det.services["web"];
        assert_eq!(def.port, Some(3000));
        assert_eq!(def.port_env.as_deref(), Some("VITE_DEV_PORT"));
        assert!(def.cmd.contains("--port {{port}}"));
        // static port in the config
        let d = dir_with(&[("vite.config.js", "export default { server: { port: 4001 } }"), ("package.json", r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"5"}}"#)]);
        assert_eq!(detect_dir(d.path(), false).unwrap().services["web"].port, Some(4001));
    }

    #[test]
    fn non_standard_script_names_are_found_and_selectable() {
        let d = dir_with(&[("package.json", r#"{"scripts":{"build":"x","start:local":"vite --mode local","lint":"y"},"devDependencies":{"vite":"5"}}"#)]);
        let det = detect_dir(d.path(), false).unwrap();
        assert_eq!(det.kind, "vite");
        assert!(det.services["web"].cmd.starts_with("npm run start:local"), "{}", det.services["web"].cmd);
        let cx = Ctx::at(d.path(), d.path(), false);
        assert_eq!(launchers::package_scripts(&cx), vec!["build", "start:local", "lint"]);
        // the user's choice wins
        let def = ServiceDef { launcher: Some("vite".into()), script: Some("build".into()), ..Default::default() };
        let cmd = resolve(&def, d.path(), false).cmd;
        assert!(cmd.starts_with("npm run build -- --port"), "{cmd}");
        // a project without anything runnable stays unrecognised
        let d = dir_with(&[("package.json", r#"{"scripts":{"build":"x","lint":"y"},"devDependencies":{"vite":"5"}}"#)]);
        assert_eq!(detect_dir(d.path(), false).unwrap().kind, "unknown");
    }

    #[test]
    fn spring_profiles_from_files() {
        let d = dir_with(&[
            ("src/main/resources/application.yml", ""),
            ("src/main/resources/application-dev.yml", ""),
            ("src/main/resources/application-local.properties", ""),
            ("src/main/resources/application-dev.properties", ""),
        ]);
        assert_eq!(launchers::spring_profiles(d.path()), vec!["dev", "local"]);
    }

    #[test]
    fn find_repos_in_a_parent_folder() {
        let d = dir_with(&[
            ("web/.git/HEAD", ""),
            ("api/.git/HEAD", ""),
            ("docs/readme.md", ""),
            ("group/auth/.git/HEAD", ""),
            ("web_682/.git", "gitdir: x"),
            ("node_modules/x/.git/HEAD", ""),
        ]);
        let found = find_repos(&d.path().to_string_lossy()).unwrap();
        let names: Vec<_> = found.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, vec!["api", "auth", "web"], "linked worktrees (a .git file) and dependency folders are not repositories");
        let one = find_repos(&d.path().join("web").to_string_lossy()).unwrap();
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].name, "web");
        assert!(find_repos("Z:/definitely/not/here").is_err());
    }
}
