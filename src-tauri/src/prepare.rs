//! "启动前准备": install dependencies that are missing in a worktree before a
//! service starts. Only decides *what* to run; the supervisor runs it and logs the output.

use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq)]
pub struct PrepareStep {
    /// Shown in the service log (`准备依赖：…`).
    pub label: String,
    pub cmd: String,
    pub dir: PathBuf,
}

fn has_dependencies(package_json: &str) -> bool {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(package_json) else { return true };
    ["dependencies", "devDependencies", "optionalDependencies"]
        .iter()
        .any(|k| v.get(k).and_then(|d| d.as_object()).is_some_and(|o| !o.is_empty()))
}

/// What has to run before the service in `cwd` (inside `worktree`) can start. Empty when nothing
/// is missing.
pub fn prepare_steps(cwd: &Path, worktree: &Path) -> Vec<PrepareStep> {
    let mut steps = vec![];

    // JavaScript: package.json with dependencies but no node_modules
    if let Ok(pkg) = std::fs::read_to_string(cwd.join("package.json"))
        && has_dependencies(&pkg)
        && !cwd.join("node_modules").exists()
        && !worktree.join("node_modules").exists()
    {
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
        } else {
            ("npm", cwd)
        };
        steps.push(PrepareStep {
            label: trf!("缺少 node_modules，执行 {pm} install", "node_modules missing: running {pm} install"),
            cmd: format!("{pm} install"),
            dir: dir.to_path_buf(),
        });
    }

    // Python: lock file but no virtual environment
    for dir in [cwd, worktree] {
        let venv = dir.join(".venv").exists() || dir.join("venv").exists();
        if venv {
            break;
        }
        if dir.join("uv.lock").exists() {
            steps.push(PrepareStep { label: tr!("缺少虚拟环境，执行 uv sync", "Virtual environment missing: running uv sync").into(), cmd: "uv sync".into(), dir: dir.to_path_buf() });
            break;
        }
        if dir.join("poetry.lock").exists() {
            steps.push(PrepareStep {
                label: tr!("缺少虚拟环境，执行 poetry install", "Virtual environment missing: running poetry install").into(),
                cmd: "poetry install".into(),
                dir: dir.to_path_buf(),
            });
            break;
        }
        if cwd == worktree {
            break;
        }
    }
    steps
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
            return Some("poetry install".into());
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
            let s = prepare_steps(d.path(), d.path());
            assert_eq!(s.len(), 1, "{lock}");
            assert_eq!(s[0].cmd, format!("{pm} install"));
            assert_eq!(s[0].dir, d.path());
        }
        let d = dir_with(&[("package.json", PKG)]);
        assert_eq!(prepare_steps(d.path(), d.path())[0].cmd, "npm install");
    }

    #[test]
    fn nothing_to_do_when_dependencies_are_there_or_not_needed() {
        let d = dir_with(&[("package.json", PKG), ("node_modules/.keep", "")]);
        assert!(prepare_steps(d.path(), d.path()).is_empty());
        let d = dir_with(&[("package.json", r#"{"scripts":{"dev":"node x.js"}}"#)]);
        assert!(prepare_steps(d.path(), d.path()).is_empty(), "no declared dependencies, nothing to install");
        let d = dir_with(&[("a.txt", "x")]);
        assert!(prepare_steps(d.path(), d.path()).is_empty());
        // monorepo: node_modules at the root serves the sub project
        let d = dir_with(&[("apps/web/package.json", PKG), ("node_modules/.keep", "")]);
        assert!(prepare_steps(&d.path().join("apps/web"), d.path()).is_empty());
    }

    #[test]
    fn workspace_root_lock_file_is_used_for_sub_projects() {
        let d = dir_with(&[("apps/web/package.json", PKG), ("pnpm-lock.yaml", "")]);
        let s = prepare_steps(&d.path().join("apps/web"), d.path());
        assert_eq!(s[0].cmd, "pnpm install");
        assert_eq!(s[0].dir, d.path(), "installed from the workspace root");
    }

    #[test]
    fn python_lock_files_without_a_virtual_environment() {
        let d = dir_with(&[("uv.lock", ""), ("run.py", "")]);
        let s = prepare_steps(d.path(), d.path());
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].cmd, "uv sync");
        let d = dir_with(&[("poetry.lock", "")]);
        assert_eq!(prepare_steps(d.path(), d.path())[0].cmd, "poetry install");
        let d = dir_with(&[("uv.lock", ""), (".venv/pyvenv.cfg", "")]);
        assert!(prepare_steps(d.path(), d.path()).is_empty());
        let d = dir_with(&[("poetry.lock", ""), ("venv/pyvenv.cfg", "")]);
        assert!(prepare_steps(d.path(), d.path()).is_empty());
        // no lock file: not our business
        let d = dir_with(&[("requirements.txt", "flask")]);
        assert!(prepare_steps(d.path(), d.path()).is_empty());
    }
}
