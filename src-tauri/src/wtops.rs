//! Creating and removing the worktrees of an environment.
//!
//! These functions only talk to git and the file system; recording the result in the project file
//! is the supervisor's job.

use crate::git;
use crate::paths::norm_path;
use serde::Serialize;
use std::path::{Path, PathBuf};

/// `*` matches any run of characters and `?` any single character; case-insensitive.
pub fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.to_lowercase().chars().collect();
    let t: Vec<char> = text.to_lowercase().chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Does a repo-relative path match one of the patterns? Patterns without `/` are matched against
/// the file name only.
pub fn matches_any(patterns: &[String], rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    patterns.iter().any(|p| {
        let p = p.trim();
        !p.is_empty() && if p.contains('/') { glob_match(p, rel) } else { glob_match(p, name) }
    })
}

/// Directories whose contents are never local configuration: dependencies, build output, caches, logs.
const SKIPPED_DIRS: &[&str] = &[
    "node_modules", ".venv", "venv", "vendor", "dist", "build", "target", "logs", "log", "__pycache__", ".git", ".next",
    ".nuxt", ".svelte-kit", ".output", ".turbo", ".cache", ".vite", ".pnpm-store", ".pytest_cache", ".mypy_cache",
    ".ruff_cache", ".gradle", ".idea", ".tox", "coverage", "out",
];

/// Single copied local config file size cap (10 MiB).
const MAX_COPY_BYTES: u64 = 10 * 1024 * 1024;

/// Does the repo-relative path sit inside one of [`SKIPPED_DIRS`]?
fn in_skipped_dir(rel: &str) -> bool {
    let mut parts: Vec<&str> = rel.split('/').collect();
    parts.pop(); // the file name itself
    parts.iter().any(|d| SKIPPED_DIRS.iter().any(|s| s.eq_ignore_ascii_case(d)))
}

/// True when any component under `root` for `rel` is non-normal or a symlink (checked on disk if present).
fn has_symlink_component(root: &Path, rel: &str) -> bool {
    let mut cur = root.to_path_buf();
    for c in Path::new(rel).components() {
        let std::path::Component::Normal(n) = c else {
            return true;
        };
        cur.push(n);
        if std::fs::symlink_metadata(&cur).is_ok_and(|m| m.file_type().is_symlink()) {
            return true;
        }
    }
    false
}

/// Collect git-ignored files of `main`, including files inside non-skipped ignored directories.
fn collect_ignored_files(main: &Path) -> Result<Vec<String>, String> {
    let (mut files, dirs) = git::ignored_entries(main)?;
    let mut budget = MAX_WALKED;
    for d in dirs {
        let skipped = d.split('/').any(|p| SKIPPED_DIRS.iter().any(|s| s.eq_ignore_ascii_case(p)));
        if !skipped {
            walk_ignored(main, &d, 0, &mut budget, &mut files);
        }
    }
    Ok(files)
}

/// The files "将会复制": git-ignored files of the main directory that match `patterns` (relative
/// paths, forward slashes). Committed files such as `.env.example` are not ignored, so they never
/// appear here; dependency, build and log directories are not entered.
pub fn local_files(main: &Path, patterns: &[String]) -> Result<Vec<String>, String> {
    let mut v: Vec<String> = collect_ignored_files(main)?
        .into_iter()
        .filter(|rel| matches_any(patterns, rel) && !in_skipped_dir(rel) && main.join(rel).is_file())
        .collect();
    v.sort();
    v.dedup();
    Ok(v)
}

/// Local files that exist in the main directory but not in `wt`.
pub fn missing_local_files(main: &Path, wt: &Path, patterns: &[String]) -> Result<Vec<String>, String> {
    Ok(local_files(main, patterns)?.into_iter().filter(|rel| !wt.join(rel).exists()).collect())
}

/// Copy the git-ignored local configuration files of `main` that match `patterns` into `dest`
/// (existing files and symlinks are never overwritten; symlinks and files over 10 MiB are skipped). Returns the copied relative paths.
pub fn copy_local_files(main: &Path, dest: &Path, patterns: &[String]) -> Result<Vec<String>, String> {
    let mut copied = vec![];
    for rel in local_files(main, patterns)? {
        if !safe_rel(&rel) || has_symlink_component(main, &rel) || has_symlink_component(dest, &rel) {
            continue;
        }
        let from = main.join(&rel);
        let to = dest.join(&rel);
        let Ok(md) = std::fs::symlink_metadata(&from) else { continue };
        if !md.is_file() || md.len() > MAX_COPY_BYTES {
            continue;
        }
        if to.symlink_metadata().is_ok() {
            continue;
        }
        if let Some(dir) = to.parent() {
            std::fs::create_dir_all(dir).map_err(|e| trf!("创建目录 {} 失败：{e}", "Couldn't create the folder {}: {e}", dir.display()))?;
        }
        std::fs::copy(&from, &to).map_err(|e| trf!("复制 {} 失败：{e}", "Couldn't copy {}: {e}", rel))?;
        copied.push(rel);
    }
    Ok(copied)
}

/// A file of the main directory the 补齐 dialog offers (a worktree lacks it).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LocalCandidate {
    /// Relative to the repository, forward slashes.
    pub path: String,
    pub size: u64,
    /// Matches the project's copy list: ticked from the start.
    pub suggested: bool,
}

/// Files above this size are not configuration (databases, dumps, archives).
const MAX_CANDIDATE: u64 = 1024 * 1024;
/// How many files are looked at inside the ignored directories at most (a runaway cache must not stall the dialog).
const MAX_WALKED: usize = 400;

/// Does a git-ignored file look like local configuration: `.env*`, `*.local.*`, settings, keys and certificates,
/// configuration formats? Logs, caches, lock files and OS litter do not.
pub fn looks_like_config(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel).to_lowercase();
    const NOISE: &[&str] = &[".ds_store", "thumbs.db", "desktop.ini", ".eslintcache"];
    const NOISE_ENDS: &[&str] = &[".log", ".tsbuildinfo", ".pyc", ".lock", ".cache", ".tmp", ".swp", ".bak", ".pid"];
    if NOISE.contains(&name.as_str()) || NOISE_ENDS.iter().any(|e| name.ends_with(e)) {
        return false;
    }
    if name.starts_with(".env") || name.ends_with(".env") {
        return true;
    }
    const WORDS: &[&str] = &["local", "secret", "credential", "config", "settings"];
    if WORDS.iter().any(|w| name.contains(w)) {
        return true;
    }
    const EXTS: &[&str] = &[
        "json", "yaml", "yml", "toml", "ini", "properties", "conf", "cfg", "config", "xml", "env", "pem", "key", "crt", "cer", "p12",
        "pfx", "jks", "keystore", "npmrc", "pypirc",
    ];
    name.rsplit_once('.').is_some_and(|(_, ext)| EXTS.contains(&ext))
}

/// Walk an ignored directory for files (skipping dependency and build directories), at most `budget` of them.
fn walk_ignored(main: &Path, rel_dir: &str, depth: usize, budget: &mut usize, out: &mut Vec<String>) {
    if depth > 4 || *budget == 0 {
        return;
    }
    let Ok(rd) = std::fs::read_dir(main.join(rel_dir)) else { return };
    for e in rd.flatten() {
        if *budget == 0 {
            return;
        }
        let name = e.file_name().to_string_lossy().to_string();
        let rel = format!("{rel_dir}/{name}");
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            if !SKIPPED_DIRS.iter().any(|s| s.eq_ignore_ascii_case(&name)) {
                walk_ignored(main, &rel, depth + 1, budget, out);
            }
        } else if ft.is_file() {
            *budget -= 1;
            out.push(rel);
        }
    }
}

/// What the 补齐 dialog offers for one worktree: git-ignored files of the main directory that match the
/// copy list or look like configuration, that the worktree does not have. Suggested ones first.
pub fn local_candidates(main: &Path, wt: &Path, patterns: &[String]) -> Result<Vec<LocalCandidate>, String> {
    let files = collect_ignored_files(main)?;
    let mut out: Vec<LocalCandidate> = files
        .into_iter()
        .filter(|rel| !in_skipped_dir(rel) && !wt.join(rel).exists())
        .filter_map(|rel| {
            let suggested = matches_any(patterns, &rel);
            if !suggested && !looks_like_config(&rel) {
                return None;
            }
            let md = std::fs::metadata(main.join(&rel)).ok().filter(|m| m.is_file())?;
            (suggested || md.len() <= MAX_CANDIDATE).then_some(LocalCandidate { path: rel, size: md.len(), suggested })
        })
        .collect();
    out.sort_by(|a, b| b.suggested.cmp(&a.suggested).then_with(|| a.path.cmp(&b.path)));
    out.dedup_by(|a, b| a.path == b.path);
    Ok(out)
}

/// A relative path that stays inside the directory it is joined to.
fn safe_rel(rel: &str) -> bool {
    let r = rel.trim();
    !r.is_empty() && !r.starts_with(['/', '\\']) && !r.contains(':') && !r.split(['/', '\\']).any(|p| p == ".." || p.is_empty())
}

/// Copy the chosen files of `main` into `dest` (never over an existing file or symlink; symlinks and
/// files over 10 MiB are skipped). Returns the copied ones.
pub fn copy_chosen(main: &Path, dest: &Path, files: &[String]) -> Result<Vec<String>, String> {
    let mut copied = vec![];
    for rel in files {
        if !safe_rel(rel) {
            return Err(trf!("不是仓库里的相对路径：{rel}", "Not a path relative to the repository: {rel}"));
        }
        if has_symlink_component(main, rel) || has_symlink_component(dest, rel) {
            continue;
        }
        let from = main.join(rel);
        let to = dest.join(rel);
        let md = match std::fs::symlink_metadata(&from) {
            Ok(m) if m.is_file() => m,
            Ok(_) => continue,
            Err(_) => return Err(trf!("主目录里没有 {rel}", "{rel} isn't in the main folder")),
        };
        if md.len() > MAX_COPY_BYTES {
            continue;
        }
        if to.symlink_metadata().is_ok() {
            continue;
        }
        if let Some(dir) = to.parent() {
            std::fs::create_dir_all(dir).map_err(|e| trf!("创建目录 {} 失败：{e}", "Couldn't create the folder {}: {e}", dir.display()))?;
        }
        std::fs::copy(&from, &to).map_err(|e| trf!("复制 {rel} 失败：{e}", "Couldn't copy {rel}: {e}"))?;
        copied.push(rel.clone());
    }
    Ok(copied)
}

/// Environment names become part of directory and branch names.
pub fn validate_env_name(name: &str) -> Result<String, String> {
    let n = name.trim();
    if n.is_empty() {
        return Err(tr!("请填写环境名", "Enter an environment name").into());
    }
    if n.chars().count() > 40 {
        return Err(tr!("环境名最长 40 个字符", "The environment name can be at most 40 characters").into());
    }
    if n.starts_with(['.', '-']) || n.ends_with('.') {
        return Err(tr!("环境名不能以 . 或 - 开头，不能以 . 结尾", "The environment name can't start with . or -, or end with .").into());
    }
    if !n.chars().all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.')) {
        return Err(tr!("环境名只能包含字母、数字、中文、- _ .（不能有空格或 / \\ 等符号）", "The environment name may contain letters, digits, Chinese characters and - _ . (no spaces or symbols like / \\)").into());
    }
    Ok(n.to_string())
}

/// Fill `{repo}` and `{env}` in a naming pattern.
pub fn render_pattern(pattern: &str, repo: &str, env: &str) -> String {
    pattern.replace("{repo}", repo).replace("{env}", env)
}

/// Target directory of a new worktree: `<folder containing the repo>/<pattern>`.
pub fn worktree_dir(repo_path: &str, pattern: &str, repo: &str, env: &str) -> Result<PathBuf, String> {
    let rel = render_pattern(pattern, repo, env);
    let rel = rel.trim();
    let rel_path = Path::new(rel);
    let valid = !rel.is_empty()
        && !rel.contains("..")
        && !rel.starts_with(['/', '\\'])
        && !rel.contains(':')
        && rel_path.components().next().is_some()
        && rel_path.components().all(|c| matches!(c, std::path::Component::Normal(_)));
    if !valid {
        return Err(trf!("目录命名规则“{pattern}”不合法（需要是相对于仓库所在文件夹的名称，不能含 ..）", "The folder naming pattern “{pattern}” is invalid (it must be a name relative to the repository's parent folder, without ..)"));
    }
    let parent = Path::new(repo_path)
        .parent()
        .ok_or_else(|| trf!("无法确定 {repo_path} 所在的文件夹", "Couldn't work out the folder that holds {repo_path}"))?;
    Ok(parent.join(rel_path))
}

#[derive(Debug, Clone)]
pub struct CreateRequest {
    pub repo: String,
    pub repo_path: String,
    pub base: String,
    pub branch: String,
    pub dir: PathBuf,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Created {
    pub repo: String,
    pub dir: PathBuf,
    pub branch: String,
    pub copied: Vec<String>,
}

fn undo(repo_path: &str, dir: &Path, branch: &str) {
    let _ = git::remove_worktree(repo_path, dir, true);
    if dir.exists() {
        let _ = std::fs::remove_dir_all(dir);
    }
    let _ = git::delete_branch(repo_path, branch);
    let _ = git::git_command().arg("-C").arg(repo_path).args(["worktree", "prune"]).output();
}

/// Create the worktrees (`git worktree add -b`) and copy the local configuration files. When any
/// step fails, everything created so far is removed again (worktrees, directories, new branches).
pub fn create_worktrees(reqs: &[CreateRequest], copy_patterns: &[String]) -> Result<Vec<Created>, String> {
    let mut done: Vec<(CreateRequest, Vec<String>)> = vec![];
    for r in reqs {
        let step = (|| -> Result<Vec<String>, String> {
            let branch_was_there = git::branch_exists(&r.repo_path, &r.branch);
            if let Err(e) = git::add_worktree(&r.repo_path, &r.dir, &r.branch, &r.base) {
                // git may have created the branch before it failed; the directory is not ours to touch
                if !branch_was_there && git::branch_exists(&r.repo_path, &r.branch) {
                    let _ = git::delete_branch(&r.repo_path, &r.branch);
                }
                let _ = git::git_command().arg("-C").arg(&r.repo_path).args(["worktree", "prune"]).output();
                return Err(trf!("为 {} 创建工作树失败：{e}", "Couldn't create the worktree for {}: {e}", r.repo));
            }
            // from here on the branch and the directory exist and must be undone on failure
            match copy_local_files(Path::new(&r.repo_path), &r.dir, copy_patterns) {
                Ok(c) => Ok(c),
                Err(e) => {
                    undo(&r.repo_path, &r.dir, &r.branch);
                    Err(trf!("为 {} 复制本地配置文件失败：{e}", "Couldn't copy the local config files for {}: {e}", r.repo))
                }
            }
        })();
        match step {
            Ok(copied) => done.push((r.clone(), copied)),
            Err(e) => {
                let n = done.len();
                for (d, _) in done.into_iter().rev() {
                    undo(&d.repo_path, &d.dir, &d.branch);
                }
                return Err(if n > 0 { trf!("{e}（已撤销前面创建的 {n} 个工作树）", "{e} (the {n} worktrees created before it were removed again)") } else { e });
            }
        }
    }
    Ok(done
        .into_iter()
        .map(|(r, copied)| Created { repo: r.repo, dir: r.dir, branch: r.branch, copied })
        .collect())
}

/// Refuse when any of the worktrees has uncommitted changes; otherwise remove them all. The
/// branches stay. Nothing is touched when the check fails.
pub fn remove_worktrees(items: &[(String, String, PathBuf)]) -> Result<(), String> {
    // (repo name, repo path, worktree dir)
    for (repo, _, dir) in items {
        if !dir.is_dir() {
            continue;
        }
        let dirty = git::dirty_files(dir)?;
        if !dirty.is_empty() {
            let shown: Vec<String> = dirty.iter().take(5).cloned().collect();
            return Err(trf!(
                "{repo} 的工作树 {} 里有未提交的改动，没有删除任何内容。请先提交或还原：\n{}{}", "The worktree {} of {repo} has uncommitted changes, so nothing was deleted. Commit or revert them first:\n{}{}",
                dir.display(),
                shown.join("\n"),
                if dirty.len() > 5 { trf!("\n…共 {} 项", "\n… {} in total", dirty.len()) } else { String::new() }
            ));
        }
    }
    for (repo, repo_path, dir) in items {
        if norm_path(&dir.to_string_lossy()) == norm_path(repo_path) {
            return Err(trf!("{repo} 的主目录不能删除", "The main folder of {repo} can't be deleted"));
        }
        if dir.is_dir() {
            git::remove_worktree(repo_path, dir, false).map_err(|e| trf!("删除 {repo} 的工作树失败：{e}", "Couldn't delete the worktree of {repo}: {e}"))?;
            // git (on Windows) can leave a `node_modules` behind when it holds symbolic links; the worktree is
            // registered no more and was clean, so finish the job (`remove_dir_all` removes links, not their targets)
            if dir.exists() {
                let _ = std::fs::remove_dir_all(dir);
                if dir.exists() {
                    return Err(trf!(
                        "{repo} 的工作树已从 git 里移除，但目录 {} 里还有文件没能删除（可能被某个程序占用），请手动删除。", "The worktree of {repo} was removed from git, but some files in {} couldn't be deleted (a program may be using them); delete them by hand.",
                        dir.display()
                    ));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_looks_like_configuration() {
        for yes in [".env", ".env.production", "dev.env", "config/app.yaml", "appsettings.Development.json", "local.properties", "certs/dev.pem", ".npmrc", "my-secrets.txt"] {
            assert!(looks_like_config(yes), "{yes}");
        }
        for no in ["app.log", "tsconfig.tsbuildinfo", ".DS_Store", "yarn.lock", "data.db", "notes.txt", "x.pyc"] {
            assert!(!looks_like_config(no), "{no}");
        }
    }

    #[test]
    fn chosen_paths_stay_inside() {
        assert!(safe_rel(".env") && safe_rel("config/a.json") && safe_rel("a\\b.json"));
        for bad in ["", "../x", "a/../../x", "/etc/passwd", "\\x", "C:/x", "a//b"] {
            assert!(!safe_rel(bad), "{bad}");
        }
    }

    #[test]
    fn globs() {
        assert!(glob_match(".env*.local", ".env.local"));
        assert!(glob_match(".env*.local", ".env.development.local"));
        assert!(!glob_match(".env*.local", ".env"));
        assert!(!glob_match(".env*.local", ".env.local.bak"));
        assert!(glob_match("application-local.*", "application-local.yml"));
        assert!(glob_match("config/?.json", "config/a.json"));
        assert!(!glob_match("a*b", "ac"));
        assert!(glob_match("*", ""));
    }

    #[test]
    fn the_default_list_selects_env_files_but_not_dependency_or_build_directories() {
        let pats = crate::model::default_copy_files();
        for yes in [".env", ".env.local", ".env.development", "api/.env", "application-local.yml", "config.local.json", "local.settings.json"] {
            assert!(matches_any(&pats, yes), "{yes}");
        }
        for no in ["env", "README.md", "envfile", "src/environment.ts", "application.yml"] {
            assert!(!matches_any(&pats, no), "{no}");
        }
        for skipped in ["node_modules/x/.env", ".venv/lib/.env", "venv/.env", "dist/.env", "build/.env", "target/debug/.env", "logs/app.env", "a/__pycache__/.env", "web/node_modules/.env"] {
            assert!(in_skipped_dir(skipped), "{skipped}");
        }
        for fine in [".env", "api/.env", "config/.env.local", "node_modules"] {
            assert!(!in_skipped_dir(fine), "{fine}");
        }
    }

    #[test]
    fn patterns_match_names_or_paths() {
        let pats: Vec<String> = vec![".env*.local".into(), "conf/*.secret".into(), "  ".into()];
        assert!(matches_any(&pats, ".env.local"));
        assert!(matches_any(&pats, "apps/web/.env.production.local"), "plain patterns match the file name anywhere");
        assert!(matches_any(&pats, "conf/db.secret"));
        assert!(!matches_any(&pats, "other/db.secret"));
        assert!(!matches_any(&pats, "README.md"));
    }

    #[test]
    fn env_names() {
        assert_eq!(validate_env_name(" 682-login ").unwrap(), "682-login");
        assert_eq!(validate_env_name("登录_v2").unwrap(), "登录_v2");
        for bad in ["", "a b", "a/b", ".x", "-x", "x.", "a:b", &"x".repeat(41)] {
            assert!(validate_env_name(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn naming_patterns() {
        assert_eq!(render_pattern("{repo}_{env}", "web", "682"), "web_682");
        assert_eq!(render_pattern("feature/{env}", "web", "682"), "feature/682");
        let d = worktree_dir("/code/web", "{repo}_{env}", "web", "682").unwrap();
        assert_eq!(norm_path(&d.to_string_lossy()), "/code/web_682");
        assert!(worktree_dir("/code/web", "../{env}", "web", "x").is_err());
        assert!(worktree_dir("/code/web", "", "web", "x").is_err());
    }
}
