//! Things that are done once: tests, a build, a migration. They run, end, and say how it went; nothing keeps an eye on a port.
//!
//! `list` reads what a repository offers (package.json, Makefile, justfile, Taskfile, composer.json) and, where a language has one command
//! everybody uses, that. `TaskManager` runs one with the variables of the repository's services and reports it with `task-status`.

use crate::events::{Event, EventSink, TaskStatus};
use crate::process::logbuf::{LogLine, LogSink};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct TaskDef {
    /// `<repo>:<name>`
    pub id: String,
    pub repo: String,
    pub name: String,
    pub cmd: String,
    /// relative to the repository
    pub cwd: String,
    /// where it was read from ("package.json"); empty: what everybody uses in this language
    pub from: String,
}

/// Scripts that do not end by themselves, or that a package manager runs on its own.
fn goes_on(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    let words: Vec<&str> = n.split([':', '-', '_', '.']).collect();
    words.iter().any(|w| matches!(*w, "dev" | "start" | "serve" | "server" | "watch" | "preview" | "storybook" | "run" | "up"))
        || matches!(n.as_str(), "prepare" | "prepack" | "postpack" | "preinstall" | "install" | "postinstall" | "prepublish" | "prepublishonly" | "publish" | "version" | "postversion" | "all" | "default" | "help" | ".phony")
        || matches!(words.as_slice(), ["deploy", ..] | ["release", ..])
}

/// What is wanted most often comes first; the rest stays in the order of the file.
fn rank(name: &str) -> usize {
    let n = name.to_ascii_lowercase();
    const FIRST: [&[&str]; 7] = [
        &["test", "tests", "check"],
        &["build", "compile"],
        &["lint", "clippy", "vet"],
        &["typecheck", "type-check", "types", "tsc"],
        &["migrate", "db:migrate", "migration", "db:push"],
        &["seed", "db:seed"],
        &["format", "fmt"],
    ];
    FIRST.iter().position(|l| l.contains(&n.as_str())).unwrap_or(FIRST.len())
}

fn read(dir: &Path, names: &[&str]) -> Option<(String, String)> {
    names.iter().find_map(|n| std::fs::read_to_string(dir.join(n)).ok().map(|t| (n.to_string(), t)))
}

fn plain_name(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_:./".contains(c))
}

/// The targets of a Makefile that can be asked for by name (no pattern rules, no files with a path).
fn make_targets(text: &str) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for line in text.lines() {
        if line.starts_with(['\t', ' ', '#']) {
            continue;
        }
        let Some((left, right)) = line.split_once(':') else { continue };
        if right.starts_with('=') || left.contains(['=', '$', '%']) {
            continue;
        }
        for t in left.split_whitespace() {
            if plain_name(t) && !t.contains(['/', '.', ':']) && !out.iter().any(|o| o == t) {
                out.push(t.to_string());
            }
        }
    }
    out
}

/// The recipes of a justfile without required parameters.
fn just_recipes(text: &str) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for line in text.lines() {
        if line.starts_with(['\t', ' ', '#', '[', '@']) || line.contains(":=") {
            continue;
        }
        let Some((left, _)) = line.split_once(':') else { continue };
        let mut words = left.split_whitespace();
        let Some(name) = words.next() else { continue };
        if plain_name(name) && !name.starts_with('_') && words.all(|w| w.contains('=') || w.starts_with('*')) && !out.iter().any(|o| o == name) {
            out.push(name.to_string());
        }
    }
    out
}

/// What can be done once in the repository at `root`.
pub fn list(root: &Path, repo: &str, windows: bool) -> Vec<TaskDef> {
    let mut out: Vec<TaskDef> = vec![];
    let mut push = |name: &str, cmd: String, from: &str| {
        if !goes_on(name) && !out.iter().any(|t| t.name == name) {
            out.push(TaskDef { id: format!("{repo}:{name}"), repo: repo.to_string(), name: name.to_string(), cmd, cwd: String::new(), from: from.to_string() });
        }
    };
    let has = |f: &str| root.join(f).exists();
    if let Some((_, text)) = read(root, &["package.json"])
        && let Ok(v) = serde_json::from_str::<serde_json::Value>(&text)
        && let Some(scripts) = v["scripts"].as_object()
    {
        let pm = if has("pnpm-lock.yaml") {
            "pnpm"
        } else if has("yarn.lock") {
            "yarn"
        } else if has("bun.lockb") || has("bun.lock") {
            "bun"
        } else {
            "npm"
        };
        for (name, body) in scripts {
            // `pretest` and `posttest` run with `test`
            let hook = ["pre", "post"].iter().any(|p| name.strip_prefix(p).is_some_and(|n| scripts.contains_key(n)));
            let body = body.as_str().unwrap_or_default();
            if !hook && plain_name(name) && !body.contains("--watch") && !body.contains("no test specified") {
                push(name, format!("{pm} run {name}"), "package.json");
            }
        }
    }
    if let Some((_, text)) = read(root, &["composer.json"])
        && let Ok(v) = serde_json::from_str::<serde_json::Value>(&text)
        && let Some(scripts) = v["scripts"].as_object()
    {
        for name in scripts.keys().filter(|n| plain_name(n) && !n.starts_with("pre-") && !n.starts_with("post-")) {
            push(name, format!("composer run {name}"), "composer.json");
        }
    }
    if let Some((_, text)) = read(root, &["justfile", "Justfile", ".justfile"]) {
        for name in just_recipes(&text) {
            push(&name, format!("just {name}"), "justfile");
        }
    }
    if let Some((_, text)) = read(root, &["Taskfile.yml", "Taskfile.yaml", "taskfile.yml"])
        && let Ok(v) = serde_yaml::from_str::<serde_yaml::Value>(&text)
        && let Some(tasks) = v["tasks"].as_mapping()
    {
        for (k, def) in tasks {
            if let Some(name) = k.as_str().filter(|n| plain_name(n) && !def["internal"].as_bool().unwrap_or(false)) {
                push(name, format!("task {name}"), "Taskfile.yml");
            }
        }
    }
    if let Some((file, text)) = read(root, &["Makefile", "makefile", "GNUmakefile"]) {
        for name in make_targets(&text) {
            push(&name, format!("make {name}"), &file);
        }
    }
    // the one command everybody uses, where nothing above says otherwise
    let wrapper = |unix: &str, win: &str, plain: &str| if windows && has(win) { format!(".\\{win}") } else if !windows && has(unix) { format!("./{unix}") } else { plain.to_string() };
    if has("Cargo.toml") {
        push("test", "cargo test".into(), "");
        push("clippy", "cargo clippy".into(), "");
    }
    if has("go.mod") {
        push("test", "go test ./...".into(), "");
        push("vet", "go vet ./...".into(), "");
    }
    if has("mix.exs") {
        push("test", "mix test".into(), "");
    }
    if has("pom.xml") {
        push("test", format!("{} test", wrapper("mvnw", "mvnw.cmd", "mvn")), "");
    }
    if has("build.gradle") || has("build.gradle.kts") {
        push("test", format!("{} test", wrapper("gradlew", "gradlew.bat", "gradle")), "");
    }
    if std::fs::read_dir(root).is_ok_and(|d| d.flatten().any(|e| e.path().extension().is_some_and(|x| x == "sln" || x == "slnx" || x == "csproj" || x == "fsproj"))) {
        push("test", "dotnet test".into(), "");
        push("build", "dotnet build".into(), "");
    }
    let py = read(root, &["pyproject.toml"]).is_some_and(|(_, t)| t.contains("pytest")) || has("pytest.ini") || has("conftest.py") || has("tests/conftest.py");
    if py {
        let cmd = if has("uv.lock") {
            "uv run pytest".to_string()
        } else if has("poetry.lock") {
            "poetry run pytest".to_string()
        } else {
            let own = [".venv/Scripts/python.exe", "venv/Scripts/python.exe", ".venv/bin/python", "venv/bin/python"].iter().find(|p| has(p));
            match own {
                Some(p) if windows => format!("{} -m pytest", p.replace('/', "\\")),
                Some(p) => format!("{p} -m pytest"),
                None => "python -m pytest".to_string(),
            }
        };
        push("test", cmd, "");
    }
    if has("manage.py") {
        push("migrate", "python manage.py migrate".into(), "");
    }
    if has("Gemfile") && has("bin/rails") {
        push("test", "ruby bin/rails test".into(), "");
        push("migrate", "ruby bin/rails db:migrate".into(), "");
    } else if has("Gemfile") && has("spec") {
        push("test", "bundle exec rspec".into(), "");
    }
    out.sort_by_key(|t| rank(&t.name));
    out.truncate(40);
    out
}

struct Run {
    pid: Option<u32>,
    asked_to_stop: bool,
    status: TaskStatus,
    log: Arc<LogSink>,
}

/// Runs them. One of the same kind at a time for each environment.
pub struct TaskManager {
    runs: Mutex<HashMap<String, Run>>,
    events: Arc<dyn EventSink>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub struct TaskRequest {
    pub project: String,
    pub env: String,
    pub def: TaskDef,
    pub cwd: PathBuf,
    pub vars: Vec<(String, String)>,
}

impl TaskManager {
    pub fn new(events: Arc<dyn EventSink>) -> Arc<Self> {
        Arc::new(Self { runs: Mutex::default(), events })
    }

    pub fn key(project: &str, env: &str, id: &str) -> String {
        format!("{project}::{env}::task:{id}")
    }

    /// Everything that ran since Kovra started (the last run of each).
    pub fn all(&self) -> Vec<TaskStatus> {
        self.runs.lock().unwrap().values().map(|r| r.status.clone()).collect()
    }

    pub fn logs(&self, key: &str) -> Vec<LogLine> {
        self.runs.lock().unwrap().get(key).map(|r| r.log.get(None, 10_000)).unwrap_or_default()
    }

    fn say(&self, status: TaskStatus) {
        self.events.emit(Event::Task(status));
    }

    pub fn start(self: &Arc<Self>, r: TaskRequest, handle: tokio::runtime::Handle) -> Result<TaskStatus, String> {
        let key = Self::key(&r.project, &r.env, &r.def.id);
        let mut runs = self.runs.lock().unwrap();
        if runs.get(&key).is_some_and(|x| x.status.state == "running") {
            return Err(trf!("{} 正在跑", "{} is already running", r.def.name));
        }
        let mut c = if cfg!(windows) {
            let mut c = tokio::process::Command::new("cmd");
            #[cfg(windows)]
            c.raw_arg(format!("/D /S /C \"{}\"", r.def.cmd)).creation_flags(0x0800_0000); // CREATE_NO_WINDOW
            c
        } else {
            let mut c = tokio::process::Command::new(std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()));
            c.args(["-lc", &r.def.cmd]);
            #[cfg(unix)]
            c.process_group(0);
            c
        };
        c.current_dir(&r.cwd).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        // plain text: it is read here, not in a terminal
        let mut vars = r.vars;
        vars.push(("NO_COLOR".into(), "1".into()));
        vars.extend(crate::process::encoding::injections(&vars, &crate::process::encoding::system_env));
        c.envs(vars);
        let mut child = {
            let _in_runtime = handle.enter();
            c.spawn().map_err(|e| trf!("无法运行 {}：{e}", "Could not run {}: {e}", r.def.cmd))?
        };
        // the lines go on from the last run, so that a reader never takes new ones for old ones
        let log = runs.remove(&key).map(|x| x.log).unwrap_or_else(|| LogSink::new(&key, self.events.clone(), handle.clone()));
        log.begin(None, 10_000);
        log.mark_run();
        let status = TaskStatus {
            key: key.clone(),
            project_id: r.project,
            env: r.env,
            id: r.def.id.clone(),
            name: r.def.name.clone(),
            cmd: r.def.cmd.clone(),
            state: "running",
            exit_code: None,
            started_at_ms: now_ms(),
            ended_at_ms: None,
            from_seq: log.next_seq(),
        };
        let out = child.stdout.take();
        let err = child.stderr.take();
        runs.insert(key.clone(), Run { pid: child.id(), asked_to_stop: false, status: status.clone(), log: log.clone() });
        drop(runs);
        self.say(status.clone());
        let me = self.clone();
        handle.spawn(async move {
            let a = tokio::spawn(pump(out, log.clone()));
            let b = tokio::spawn(pump(err, log.clone()));
            let ended = child.wait().await;
            // something it left behind may keep the pipes open: the outcome does not wait for that
            let _ = tokio::time::timeout(std::time::Duration::from_millis(800), async { (a.await, b.await) }).await;
            log.flush();
            let code = ended.ok().and_then(|s| s.code());
            let done = {
                let mut runs = me.runs.lock().unwrap();
                let Some(run) = runs.get_mut(&key) else { return };
                run.pid = None;
                run.status.state = if run.asked_to_stop { "stopped" } else if code == Some(0) { "done" } else { "failed" };
                run.status.exit_code = code;
                run.status.ended_at_ms = Some(now_ms());
                run.status.clone()
            };
            me.say(done);
        });
        Ok(status)
    }

    pub fn stop(&self, key: &str) {
        let pid = {
            let mut runs = self.runs.lock().unwrap();
            let Some(run) = runs.get_mut(key) else { return };
            run.asked_to_stop = true;
            run.pid
        };
        if let Some(pid) = pid {
            #[cfg(unix)]
            {
                // the whole group it was started as
                let _ = std::process::Command::new("kill").args(["-9", "--", &format!("-{pid}")]).status();
            }
            #[cfg(not(unix))]
            crate::gitops::kill_tree(pid);
        }
    }
}

async fn pump(from: Option<impl AsyncRead + Unpin>, to: Arc<LogSink>) {
    let Some(from) = from else { return };
    let mut r = BufReader::new(from);
    let mut buf = vec![];
    while let Ok(n) = r.read_until(b'\n', &mut buf).await {
        if n == 0 {
            break;
        }
        let text = String::from_utf8_lossy(&buf);
        let line = text.trim_end_matches(['\n', '\r']);
        // a progress bar that draws over itself: what stood there last
        let line = line.rsplit('\r').next().unwrap_or(line);
        to.push(crate::agentapi::logclass::strip_ansi(line));
        buf.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::ChannelSink;

    fn dir(files: &[(&str, &str)]) -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        for (n, t) in files {
            let p = d.path().join(n);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, t).unwrap();
        }
        d
    }
    fn names(l: &[TaskDef]) -> Vec<String> {
        l.iter().map(|t| format!("{}={}", t.name, t.cmd)).collect()
    }

    #[test]
    fn scripts_that_end_are_offered_and_what_goes_on_is_not() {
        let d = dir(&[
            ("package.json", r#"{"scripts":{"dev":"vite","format":"prettier -w .","build":"tsc && vite build","pretest":"x","test":"vitest run","test:watch":"vitest","typecheck":"tsc","postinstall":"x","unit":"vitest --watch"}}"#),
            ("pnpm-lock.yaml", ""),
        ]);
        assert_eq!(names(&list(d.path(), "web", true)), ["test=pnpm run test", "build=pnpm run build", "typecheck=pnpm run typecheck", "format=pnpm run format"]);
        assert_eq!(list(d.path(), "web", true)[0].id, "web:test");
    }

    #[test]
    fn makefiles_justfiles_and_taskfiles() {
        let d = dir(&[("Makefile", ".PHONY: test build\nCC := gcc\ntest: build\n\tgo test\nbuild:\n\tgo build\nbin/app: main.go\n%.o: %.c\nrun:\n\t./app\nmigrate: ; x\n")]);
        assert_eq!(names(&list(d.path(), "a", false)), ["test=make test", "build=make build", "migrate=make migrate"]);
        let d = dir(&[("justfile", "set shell := ['bash']\ndefault:\n  just -l\ntest *args:\n  cargo test\nbump version:\n  x\n_hidden:\n  x\nlint: test\n  x\n")]);
        assert_eq!(names(&list(d.path(), "a", false)), ["test=just test", "lint=just lint"]);
        let d = dir(&[("Taskfile.yml", "version: '3'\ntasks:\n  build:\n    cmds: [go build]\n  gen:\n    internal: true\n  seed:\n    cmds: [x]\n")]);
        assert_eq!(names(&list(d.path(), "a", false)), ["build=task build", "seed=task seed"]);
    }

    #[test]
    fn languages_with_one_command_for_it() {
        assert_eq!(names(&list(dir(&[("Cargo.toml", "")]).path(), "a", true)), ["test=cargo test", "clippy=cargo clippy"]);
        assert_eq!(names(&list(dir(&[("go.mod", "")]).path(), "a", true)), ["test=go test ./...", "vet=go vet ./..."]);
        assert_eq!(names(&list(dir(&[("pom.xml", ""), ("mvnw.cmd", "")]).path(), "a", true)), ["test=.\\mvnw.cmd test"]);
        assert_eq!(names(&list(dir(&[("shop.sln", "")]).path(), "a", true)), ["test=dotnet test", "build=dotnet build"]);
        assert_eq!(names(&list(dir(&[("pyproject.toml", "[tool.pytest]"), ("uv.lock", "")]).path(), "a", true)), ["test=uv run pytest"]);
        // the file says how it is done here
        assert_eq!(names(&list(dir(&[("Cargo.toml", ""), ("Makefile", "test:\n\tx\n")]).path(), "a", true)), ["test=make test", "clippy=cargo clippy"]);
        assert!(list(dir(&[]).path(), "a", true).is_empty());
    }

    #[tokio::test]
    async fn runs_reports_and_stops() {
        let d = dir(&[]);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let m = TaskManager::new(Arc::new(ChannelSink(tx)));
        let req = |name: &str, cmd: &str| TaskRequest {
            project: "p".into(),
            env: "main".into(),
            def: TaskDef { id: format!("a:{name}"), repo: "a".into(), name: name.into(), cmd: cmd.into(), cwd: String::new(), from: String::new() },
            cwd: d.path().to_path_buf(),
            vars: vec![("KOVRA_TASK_TEST".into(), "yes".into())],
        };
        let echo = if cfg!(windows) { "echo %KOVRA_TASK_TEST%" } else { "echo $KOVRA_TASK_TEST" };
        let h = tokio::runtime::Handle::current();
        let mut last = async |want: &str| loop {
            match tokio::time::timeout(std::time::Duration::from_secs(20), rx.recv()).await.expect("in time") {
                Some(Event::Task(t)) if t.state == want => return t,
                Some(_) => {}
                None => panic!("closed"),
            }
        };
        m.start(req("ok", echo), h.clone()).unwrap();
        let t = last("done").await;
        assert_eq!((t.exit_code, t.key.as_str()), (Some(0), "p::main::task:a:ok"));
        assert_eq!(m.logs(&t.key).iter().map(|l| l.text.trim()).collect::<Vec<_>>(), ["yes"]);
        m.start(req("bad", "exit 3"), h.clone()).unwrap();
        assert_eq!(last("failed").await.exit_code, Some(3));
        let long = if cfg!(windows) { "ping -n 60 127.0.0.1" } else { "sleep 60" };
        let s = m.start(req("long", long), h.clone()).unwrap();
        assert!(m.start(req("long", long), h.clone()).is_err(), "one at a time");
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        m.stop(&s.key);
        last("stopped").await;
        assert_eq!(m.all().len(), 3);
    }
}
