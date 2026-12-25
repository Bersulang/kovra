//! "启动前准备": install dependencies that are missing in a worktree before a
//! service starts. Only decides *what* to run; the supervisor runs it and logs the output.

use crate::paths::norm_path;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq)]
pub struct PrepareStep {
    /// Shown in the service log (`准备依赖：…`).
    pub label: String,
    pub cmd: String,
    pub dir: PathBuf,
}

/// What Kovra remembers about the installs it ran: small files in its own folder, one per directory and command.
///
/// * `unfinished`: written before an install is typed and removed when it succeeded. While it is there the install was cut
///   short (stopped, failed, Kovra ended), and a `node_modules` or `.venv` that exists is half a one.
/// * `done`: the install succeeded and left nothing in the project (Poetry keeps its environments elsewhere, Yarn PnP has no
///   `node_modules`), so its absence says nothing. Holds a fingerprint of the lock files: when they change it runs again.
#[derive(Debug, Clone, Default)]
pub struct Installs {
    /// `None`: nothing is remembered.
    dir: Option<PathBuf>,
}

impl Installs {
    pub fn at(dir: PathBuf) -> Self {
        Installs { dir: Some(dir) }
    }

    fn file(&self, s: &PrepareStep, kind: &str) -> Option<PathBuf> {
        let mut h = DefaultHasher::new();
        norm_path(&s.dir.to_string_lossy()).hash(&mut h);
        s.cmd.hash(&mut h);
        Some(self.dir.as_ref()?.join(format!("{:016x}.{kind}", h.finish())))
    }

    /// The steps are about to run.
    pub fn begin(&self, steps: &[PrepareStep]) {
        if let Some(d) = &self.dir {
            let _ = std::fs::create_dir_all(d);
        }
        for s in steps {
            if let Some(f) = self.file(s, "unfinished") {
                let _ = std::fs::write(f, format!("{}\n{}\n", s.dir.display(), s.cmd));
            }
        }
    }

    /// The steps ran and succeeded.
    pub fn finish(&self, steps: &[PrepareStep], cwd: &Path, worktree: &Path) {
        let still_missing: Vec<PrepareStep> = candidates(cwd, worktree).into_iter().filter(|(_, missing)| *missing).map(|(s, _)| s).collect();
        for s in steps {
            let (Some(unfinished), Some(done)) = (self.file(s, "unfinished"), self.file(s, "done")) else { continue };
            let _ = std::fs::remove_file(unfinished);
            if still_missing.iter().any(|m| m.dir == s.dir && m.cmd == s.cmd) {
                let _ = std::fs::write(done, lock_print(&s.dir));
            } else {
                let _ = std::fs::remove_file(done);
            }
        }
    }

    fn unfinished(&self, s: &PrepareStep) -> bool {
        self.file(s, "unfinished").is_some_and(|f| f.exists())
    }

    fn done(&self, s: &PrepareStep) -> bool {
        self.file(s, "done").and_then(|f| std::fs::read_to_string(f).ok()).is_some_and(|p| p == lock_print(&s.dir))
    }
}

/// A fingerprint of the files that say what an install in `dir` installs.
fn lock_print(dir: &Path) -> String {
    let mut h = DefaultHasher::new();
    for f in ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock", "pyproject.toml", "poetry.lock", "uv.lock"] {
        std::fs::read(dir.join(f)).ok().hash(&mut h);
    }
    format!("{:016x}", h.finish())
}

fn has_dependencies(package_json: &str) -> bool {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(package_json) else { return true };
    ["dependencies", "devDependencies", "optionalDependencies"]
        .iter()
        .any(|k| v.get(k).and_then(|d| d.as_object()).is_some_and(|o| !o.is_empty()))
}

/// `cwd` is one of the npm workspaces that the `package.json` of `worktree` declares: they are installed together, from there.
fn npm_workspace(cwd: &Path, worktree: &Path) -> bool {
    let Ok(rel) = cwd.strip_prefix(worktree) else { return false };
    let rel: Vec<String> = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
    let Some(pkg) = std::fs::read_to_string(worktree.join("package.json")).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok()) else { return false };
    let ws = &pkg["workspaces"];
    let Some(list) = ws.as_array().or_else(|| ws["packages"].as_array()) else { return false };
    !rel.is_empty()
        && list.iter().filter_map(|p| p.as_str()).any(|p| {
            let want: Vec<&str> = p.trim_start_matches("./").trim_end_matches('/').split('/').collect();
            let ends_open = want.last() == Some(&"**");
            let fixed = if ends_open { &want[..want.len() - 1] } else { &want[..] };
            (rel.len() == fixed.len() || (ends_open && rel.len() > fixed.len())) && fixed.iter().zip(&rel).all(|(w, r)| crate::cfgwatch::glob_match(w, r, cfg!(windows)))
        })
}

/// What has to run before the service in `cwd` (inside `worktree`) can start. Empty when nothing
/// is missing.
pub fn prepare_steps(cwd: &Path, worktree: &Path, installs: &Installs) -> Vec<PrepareStep> {
    candidates(cwd, worktree)
        .into_iter()
        .filter(|(s, missing)| installs.unfinished(s) || (*missing && !installs.done(s)))
        .map(|(s, _)| s)
        .collect()
}

/// The installs that belong to the service, and whether what they make is missing.
fn candidates(cwd: &Path, worktree: &Path) -> Vec<(PrepareStep, bool)> {
    let mut steps = vec![];

    // JavaScript: package.json with dependencies but no node_modules (Yarn PnP: its loader file is what an install makes)
    if let Ok(pkg) = std::fs::read_to_string(cwd.join("package.json"))
        && has_dependencies(&pkg)
    {
        let installed = |d: &Path| ["node_modules", ".pnp.cjs", ".pnp.js"].iter().any(|f| d.join(f).exists());
        let has = |d: &Path, f: &str| d.join(f).exists();
        let (pm, dir): (&str, &Path) = if has(cwd, "pnpm-lock.yaml") {
            ("pnpm", cwd)
        } else if has(worktree, "pnpm-lock.yaml") {
            ("pnpm", worktree)
        } else if has(cwd, "yarn.lock") {
            ("yarn", cwd)
        } else if has(worktree, "yarn.lock") {
            ("yarn", worktree)
        } else if has(cwd, "bun.lockb") || has(cwd, "bun.lock") {
            ("bun", cwd)
        } else if has(worktree, "bun.lockb") || has(worktree, "bun.lock") {
            ("bun", worktree)
        } else if cwd != worktree && (npm_workspace(cwd, worktree) || (!installed(cwd) && installed(worktree) && has(worktree, "package.json"))) {
            // (also: what the service uses is the node_modules of the root)
            ("npm", worktree)
        } else {
            ("npm", cwd)
        };
        let step = PrepareStep {
            label: trf!("缺少 node_modules，执行 {pm} install", "node_modules missing: running {pm} install"),
            cmd: format!("{pm} install"),
            dir: dir.to_path_buf(),
        };
        steps.push((step, !installed(cwd) && !installed(worktree)));
    }

    // Python: lock file but no virtual environment
    for dir in [cwd, worktree] {
        let venv = dir.join(".venv").exists() || dir.join("venv").exists();
        if dir.join("uv.lock").exists() {
            let step = PrepareStep { label: tr!("缺少虚拟环境，执行 uv sync", "Virtual environment missing: running uv sync").into(), cmd: "uv sync".into(), dir: dir.to_path_buf() };
            steps.push((step, !venv));
            break;
        }
        if dir.join("poetry.lock").exists() {
            let step = PrepareStep {
                label: tr!("缺少虚拟环境，执行 poetry install", "Virtual environment missing: running poetry install").into(),
                cmd: poetry_install(dir).into(),
                dir: dir.to_path_buf(),
            };
            steps.push((step, !venv));
            break;
        }
        if venv || cwd == worktree {
            break;
        }
    }
    steps
}

/// `poetry install` also installs the project itself, and ends with an error when that is no package (an application: a `run.py` beside a
/// `pyproject.toml`), although every dependency is there by then. For such a project only the dependencies are asked for.
fn poetry_install(dir: &Path) -> &'static str {
    let text = std::fs::read_to_string(dir.join("pyproject.toml")).unwrap_or_default();
    if poetry_can_package(dir, &text) { "poetry install" } else { "poetry install --no-root" }
}

/// Would Poetry find what it needs to install the project in `dir`: its readme, and a module or folder of its name (in `dir` or `src`)?
/// A project that says itself what to package, or that it is none, is left to Poetry.
fn poetry_can_package(dir: &Path, pyproject: &str) -> bool {
    let mut section = "";
    let (mut name, mut readme) = (None::<String>, None::<String>);
    for line in pyproject.lines().map(str::trim) {
        if line.starts_with('[') {
            section = line;
            if matches!(line, "[[tool.poetry.packages]]" | "[[tool.poetry.include]]") {
                return true;
            }
            continue;
        }
        if !matches!(section, "[project]" | "[tool.poetry]") {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else { continue };
        let value = value.trim();
        let text = || value.strip_prefix(['"', '\'']).and_then(|v| v.split(['"', '\'']).next()).map(str::to_string);
        match key.trim() {
            "packages" | "package-mode" if section == "[tool.poetry]" => return true,
            "name" => name = name.or(text()),
            "readme" => readme = readme.or(text()),
            _ => {}
        }
    }
    let Some(name) = name else { return true };
    if readme.is_some_and(|r| !dir.join(r).exists()) {
        return false;
    }
    let module = name.to_lowercase().replace(['-', '.', ' '], "_");
    ["", "src"].iter().map(|d| dir.join(d)).any(|d| d.join(&module).is_dir() || d.join(format!("{module}.py")).is_file())
}

/// The command that installs what changed files ask for (`pnpm install`, `poetry install` ...), when it follows from the lock files that
/// are there. `files` are paths relative to `worktree`; `cwd` is the directory of the service.
pub fn install_hint(cwd: &Path, worktree: &Path, files: &[String]) -> Option<String> {
    let name = |f: &String| f.rsplit('/').next().unwrap_or(f).to_string();
    let names: Vec<String> = files.iter().map(name).collect();
    let any = |list: &[&str]| names.iter().any(|n| list.contains(&n.as_str()));
    let has = |f: &str| cwd.join(f).exists() || worktree.join(f).exists();
    if any(&["package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock"]) {
        let pm = if has("pnpm-lock.yaml") {
            "pnpm"
        } else if has("yarn.lock") {
            "yarn"
        } else if has("bun.lockb") || has("bun.lock") {
            "bun"
        } else {
            "npm"
        };
        return Some(format!("{pm} install"));
    }
    if any(&["pyproject.toml", "poetry.lock", "uv.lock"]) {
        if has("uv.lock") {
            return Some("uv sync".into());
        }
        if has("poetry.lock") {
            let dir = if cwd.join("poetry.lock").exists() { cwd } else { worktree };
            return Some(poetry_install(dir).into());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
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

    const PKG: &str = r#"{"scripts":{"dev":"vite"},"dependencies":{"react":"18"}}"#;

    #[test]
    fn node_modules_missing_picks_the_package_manager_by_lock_file() {
        for (lock, pm) in [("pnpm-lock.yaml", "pnpm"), ("yarn.lock", "yarn"), ("bun.lockb", "bun"), ("package-lock.json", "npm")] {
            let d = dir_with(&[("package.json", PKG), (lock, "")]);
            let s = prepare_steps(d.path(), d.path(), &Installs::default());
            assert_eq!(s.len(), 1, "{lock}");
            assert_eq!(s[0].cmd, format!("{pm} install"));
            assert_eq!(s[0].dir, d.path());
        }
        let d = dir_with(&[("package.json", PKG)]);
        assert_eq!(prepare_steps(d.path(), d.path(), &Installs::default())[0].cmd, "npm install");
    }

    #[test]
    fn nothing_to_do_when_dependencies_are_there_or_not_needed() {
        let d = dir_with(&[("package.json", PKG), ("node_modules/.keep", "")]);
        assert!(prepare_steps(d.path(), d.path(), &Installs::default()).is_empty());
        let d = dir_with(&[("package.json", r#"{"scripts":{"dev":"node x.js"}}"#)]);
        assert!(prepare_steps(d.path(), d.path(), &Installs::default()).is_empty(), "no declared dependencies, nothing to install");
        let d = dir_with(&[("a.txt", "x")]);
        assert!(prepare_steps(d.path(), d.path(), &Installs::default()).is_empty());
        // monorepo: node_modules at the root serves the sub project
        let d = dir_with(&[("apps/web/package.json", PKG), ("node_modules/.keep", "")]);
        assert!(prepare_steps(&d.path().join("apps/web"), d.path(), &Installs::default()).is_empty());
    }

    #[test]
    fn workspace_root_lock_file_is_used_for_sub_projects() {
        let d = dir_with(&[("apps/web/package.json", PKG), ("pnpm-lock.yaml", "")]);
        let s = prepare_steps(&d.path().join("apps/web"), d.path(), &Installs::default());
        assert_eq!(s[0].cmd, "pnpm install");
        assert_eq!(s[0].dir, d.path(), "installed from the workspace root");
    }

    #[test]
    fn python_lock_files_without_a_virtual_environment() {
        let d = dir_with(&[("uv.lock", ""), ("run.py", "")]);
        let s = prepare_steps(d.path(), d.path(), &Installs::default());
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].cmd, "uv sync");
        let d = dir_with(&[("poetry.lock", "")]);
        assert_eq!(prepare_steps(d.path(), d.path(), &Installs::default())[0].cmd, "poetry install");
        let d = dir_with(&[("uv.lock", ""), (".venv/pyvenv.cfg", "")]);
        assert!(prepare_steps(d.path(), d.path(), &Installs::default()).is_empty());
        let d = dir_with(&[("poetry.lock", ""), ("venv/pyvenv.cfg", "")]);
        assert!(prepare_steps(d.path(), d.path(), &Installs::default()).is_empty());
        // no lock file: not our business
        let d = dir_with(&[("requirements.txt", "flask")]);
        assert!(prepare_steps(d.path(), d.path(), &Installs::default()).is_empty());
    }

    #[test]
    fn poetry_installs_only_the_dependencies_of_a_project_that_is_no_package() {
        let cmd = |files: &[(&str, &str)]| {
            let d = dir_with(&[files, &[("poetry.lock", "")]].concat());
            let s = prepare_steps(d.path(), d.path(), &Installs::default());
            assert_eq!(install_hint(d.path(), d.path(), &["poetry.lock".into()]).as_deref(), Some(s[0].cmd.as_str()));
            s[0].cmd.clone()
        };
        const APP: &str = "[tool.poetry]\nname = \"my-app\"\nversion = \"0.1.0\"\n\n[tool.poetry.dependencies]\npython = \"^3.12\"\n";
        assert_eq!(cmd(&[("pyproject.toml", APP), ("run.py", "")]), "poetry install --no-root");
        assert_eq!(cmd(&[("pyproject.toml", "[project]\nname = 'my.app'\n"), ("run.py", "")]), "poetry install --no-root");
        for package in ["my_app/__init__.py", "src/my_app/__init__.py", "my_app.py"] {
            assert_eq!(cmd(&[("pyproject.toml", APP), (package, "")]), "poetry install", "{package}");
        }
        // a readme that is named but missing stops Poetry as well
        let readme = APP.replace("version", "readme = \"README.md\"\nversion");
        assert_eq!(cmd(&[("pyproject.toml", &readme), ("my_app/__init__.py", "")]), "poetry install --no-root");
        assert_eq!(cmd(&[("pyproject.toml", &readme), ("my_app/__init__.py", ""), ("README.md", "")]), "poetry install");
        // the project says what it is
        assert_eq!(cmd(&[("pyproject.toml", &APP.replace("version", "package-mode = false\nversion"))]), "poetry install");
        assert_eq!(cmd(&[("pyproject.toml", &APP.replace("version", "packages = [{ include = \"app\" }]\nversion"))]), "poetry install");
        // nothing to go by
        assert_eq!(cmd(&[]), "poetry install");
    }

    #[test]
    fn yarn_pnp_has_no_node_modules_and_is_installed_all_the_same() {
        let d = dir_with(&[("package.json", PKG), ("yarn.lock", ""), (".pnp.cjs", "")]);
        assert!(prepare_steps(d.path(), d.path(), &Installs::default()).is_empty());
        let d = dir_with(&[("apps/web/package.json", PKG), ("yarn.lock", ""), (".pnp.cjs", "")]);
        assert!(prepare_steps(&d.path().join("apps/web"), d.path(), &Installs::default()).is_empty());
    }

    #[test]
    fn an_install_that_leaves_nothing_in_the_project_runs_again_only_when_its_lock_file_changed() {
        let home = tempfile::tempdir().unwrap();
        let mem = Installs::at(home.path().join("installs"));
        let d = dir_with(&[("poetry.lock", "a")]);
        let s = prepare_steps(d.path(), d.path(), &mem);
        assert_eq!(s.len(), 1);
        mem.begin(&s);
        mem.finish(&s, d.path(), d.path());
        assert!(prepare_steps(d.path(), d.path(), &mem).is_empty(), "installed, somewhere else");
        fs::write(d.path().join("poetry.lock"), "b").unwrap();
        assert_eq!(prepare_steps(d.path(), d.path(), &mem).len(), 1, "other dependencies");
        // node_modules that were there after the install and are gone now have to be installed again
        let d = dir_with(&[("package.json", PKG)]);
        let s = prepare_steps(d.path(), d.path(), &mem);
        mem.begin(&s);
        fs::create_dir(d.path().join("node_modules")).unwrap();
        mem.finish(&s, d.path(), d.path());
        assert!(prepare_steps(d.path(), d.path(), &mem).is_empty());
        fs::remove_dir(d.path().join("node_modules")).unwrap();
        assert_eq!(prepare_steps(d.path(), d.path(), &mem).len(), 1);
    }

    #[test]
    fn an_install_that_was_cut_short_is_not_taken_for_a_finished_one() {
        let home = tempfile::tempdir().unwrap();
        let mem = Installs::at(home.path().join("installs"));
        let d = dir_with(&[("apps/a/package.json", PKG), ("apps/b/package.json", PKG), ("package.json", r#"{"workspaces":["apps/*"]}"#)]);
        let (a, b) = (d.path().join("apps/a"), d.path().join("apps/b"));
        let s = prepare_steps(&a, d.path(), &mem);
        assert_eq!((s.len(), s[0].dir.as_path()), (1, d.path()), "the workspaces are installed together");
        mem.begin(&s);
        fs::create_dir(d.path().join("node_modules")).unwrap();
        // a new Kovra reads the same files
        let mem = Installs::at(home.path().join("installs"));
        assert_eq!(prepare_steps(&a, d.path(), &mem), s);
        assert_eq!(prepare_steps(&b, d.path(), &mem), s, "the other service of the workspace sees it too");
        mem.finish(&s, &a, d.path());
        assert!(prepare_steps(&a, d.path(), &mem).is_empty() && prepare_steps(&b, d.path(), &mem).is_empty());
        // the same for a virtual environment
        let d = dir_with(&[("uv.lock", "")]);
        let s = prepare_steps(d.path(), d.path(), &mem);
        mem.begin(&s);
        fs::create_dir(d.path().join(".venv")).unwrap();
        assert_eq!(prepare_steps(d.path(), d.path(), &mem), s);
    }

    #[test]
    fn a_folder_that_is_no_npm_workspace_is_installed_by_itself() {
        let d = dir_with(&[("apps/a/package.json", PKG), ("tools/x/package.json", PKG), ("package.json", r#"{"workspaces":{"packages":["./apps/**"]}}"#)]);
        assert_eq!(prepare_steps(&d.path().join("apps/a"), d.path(), &Installs::default())[0].dir, d.path());
        assert_eq!(prepare_steps(&d.path().join("tools/x"), d.path(), &Installs::default())[0].dir, d.path().join("tools/x"));
    }
}
