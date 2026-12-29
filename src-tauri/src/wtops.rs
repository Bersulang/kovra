//! Creating and removing the worktrees of an environment.
//!
//! These functions only talk to git and the file system; recording the result in the project file
//! is the supervisor's job.

use crate::git;
use crate::paths::{dir_key, future_dir_key};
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

/// Collect git-ignored files of `main`: those that are ignored one by one, and those inside non-skipped ignored directories.
fn collect_ignored_files(main: &Path) -> Result<(Vec<String>, Vec<String>), String> {
    let (single, dirs) = git::ignored_entries(main)?;
    let mut files = vec![];
    let mut budget = MAX_WALKED;
    for d in dirs {
        let skipped = d.split('/').any(|p| SKIPPED_DIRS.iter().any(|s| s.eq_ignore_ascii_case(p)));
        if !skipped {
            walk_ignored(main, &d, 0, &mut budget, &mut files);
        }
    }
    Ok((single, files))
}

/// Is the file of an ignored directory meant by the patterns? What lies in a hidden directory (`.local/`, `.archive/`: notes, tools, old
/// copies) is only meant by a pattern that has its path; a bare `.env` means the one of the project.
fn meant_inside(patterns: &[String], rel: &str) -> bool {
    let hidden = rel.rsplit_once('/').is_some_and(|(dirs, _)| dirs.split('/').any(|d| d.starts_with('.')));
    if !hidden {
        return matches_any(patterns, rel);
    }
    let by_path: Vec<String> = patterns.iter().filter(|p| p.contains('/')).cloned().collect();
    matches_any(&by_path, rel)
}

/// The files "将会复制": git-ignored files of the main directory that match `patterns` (relative
/// paths, forward slashes). Committed files such as `.env.example` are not ignored, so they never
/// appear here; dependency, build and log directories are not entered.
pub fn local_files(main: &Path, patterns: &[String]) -> Result<Vec<String>, String> {
    let (single, inside) = collect_ignored_files(main)?;
    let mut v: Vec<String> = single
        .into_iter()
        .filter(|rel| matches_any(patterns, rel))
        .chain(inside.into_iter().filter(|rel| meant_inside(patterns, rel)))
        .filter(|rel| !in_skipped_dir(rel) && main.join(rel).is_file())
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
    // (a checkout of its own, such as a worktree that is kept inside the repository, is no part of this one)
    if depth > 4 || *budget == 0 || main.join(rel_dir).join(".git").exists() {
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
    let (single, inside) = collect_ignored_files(main)?;
    let marked = single.into_iter().map(|rel| (matches_any(patterns, &rel), rel)).chain(inside.into_iter().map(|rel| (meant_inside(patterns, &rel), rel)));
    let mut out: Vec<LocalCandidate> = marked
        .filter(|(_, rel)| !in_skipped_dir(rel) && !wt.join(rel).exists())
        .filter_map(|(suggested, rel)| {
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
        return Err(tr!("请填写工作树名", "Enter a worktree name").into());
    }
    if n.chars().count() > 40 {
        return Err(tr!("工作树名最长 40 个字符", "The worktree name can be at most 40 characters").into());
    }
    if n.starts_with(['.', '-']) || n.ends_with('.') {
        return Err(tr!("工作树名不能以 . 或 - 开头，不能以 . 结尾", "The worktree name can't start with . or -, or end with .").into());
    }
    if !n.chars().all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.')) {
        return Err(tr!("工作树名只能包含字母、数字、中文、- _ .（不能有空格或 / \\ 等符号）", "The worktree name may contain letters, digits, Chinese characters and - _ . (no spaces or symbols like / \\)").into());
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
    /// The worktree is there, but something about it did not go well (its `post-checkout` hook failed).
    pub warning: Option<String>,
}

/// Remove a worktree that Kovra has just created, and its branch. (No `git worktree prune`: it would also forget worktrees of others
/// whose drive is not plugged in.)
pub fn undo(repo_path: &str, dir: &Path, branch: &str) {
    let _ = git::remove_worktree(repo_path, dir, true);
    if dir.exists() {
        let _ = std::fs::remove_dir_all(dir);
        let _ = git::remove_worktree(repo_path, dir, true);
    }
    let _ = git::delete_branch(repo_path, branch);
}

/// The entry of the worktree at `dir` in `git worktree list`.
fn listed(repo_path: &str, dir: &Path) -> Result<Option<git::Worktree>, String> {
    let key = future_dir_key(dir);
    Ok(git::list_worktrees(repo_path)?.into_iter().find(|w| future_dir_key(Path::new(&w.path)) == key))
}

/// What a hook printed: the end of git's error output, without git's own progress line.
fn hook_words(e: &str) -> String {
    let lines: Vec<&str> = e.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("Preparing worktree") && !l.starts_with("HEAD is now at")).collect();
    lines[lines.len().saturating_sub(3)..].join("\n")
}

/// `git worktree add -b`. Returns a warning when git reports an error although the worktree is finished.
///
/// Git takes a worktree back itself when it could not check it out. One that is still registered after an error is complete, and what
/// failed is the repository's `post-checkout` hook, which runs last (git-lfs, husky or node is not on the PATH, say). Git keeps the
/// worktree then, and so does Kovra: a hook that always fails would otherwise make every new environment impossible, and what it left
/// undone can be done by hand.
fn add_worktree(r: &CreateRequest) -> Result<Option<String>, String> {
    if r.dir.exists() {
        return Err(trf!("目录 {} 已存在", "The folder {} already exists", r.dir.display()));
    }
    if listed(&r.repo_path, &r.dir)?.is_some() {
        // git remembers a worktree here whose folder was deleted by hand: its place is needed
        git::remove_worktree(&r.repo_path, &r.dir, false)?;
    }
    let branch_was_there = git::branch_exists(&r.repo_path, &r.branch);
    let Err(e) = git::add_worktree(&r.repo_path, &r.dir, &r.branch, &r.base) else { return Ok(None) };
    let made = listed(&r.repo_path, &r.dir).ok().flatten().filter(|w| !w.prunable && w.branch.as_deref() == Some(r.branch.as_str()));
    if !branch_was_there && made.is_some() {
        return Ok(Some(trf!(
            "{}：工作树已建好，但仓库的 post-checkout 钩子执行失败，它负责的事（例如下载 LFS 文件、安装依赖）没有做完，需要时请在工作树里手动运行。钩子的输出：{}",
            "{}: the worktree is ready, but the repository's post-checkout hook failed. What it takes care of (downloading LFS files or installing dependencies, for example) isn't done; run it by hand in the worktree if you need it. The hook said: {}",
            r.repo,
            hook_words(&e)
        )));
    }
    // git may have created the branch before it failed; the directory is not ours to touch
    if !branch_was_there && git::branch_exists(&r.repo_path, &r.branch) {
        let _ = git::delete_branch(&r.repo_path, &r.branch);
    }
    Err(e)
}

/// Create the worktrees (`git worktree add -b`) and copy the local configuration files. When any
/// step fails, everything created so far is removed again (worktrees, directories, new branches). A `post-checkout` hook that fails is
/// no such failure (see [`add_worktree`]).
pub fn create_worktrees(reqs: &[CreateRequest], copy_patterns: &[String]) -> Result<Vec<Created>, String> {
    let mut done: Vec<Created> = vec![];
    let undo_all = |done: Vec<Created>| {
        for d in done.iter().rev() {
            if let Some(r) = reqs.iter().find(|r| r.repo == d.repo) {
                undo(&r.repo_path, &d.dir, &d.branch);
            }
        }
    };
    for r in reqs {
        let step = (|| -> Result<Created, String> {
            let warning = add_worktree(r).map_err(|e| trf!("为 {} 创建工作树失败：{e}", "Couldn't create the worktree for {}: {e}", r.repo))?;
            // from here on the branch and the directory exist and must be undone on failure
            match copy_local_files(Path::new(&r.repo_path), &r.dir, copy_patterns) {
                Ok(copied) => Ok(Created { repo: r.repo.clone(), dir: r.dir.clone(), branch: r.branch.clone(), copied, warning }),
                Err(e) => {
                    undo(&r.repo_path, &r.dir, &r.branch);
                    Err(trf!("为 {} 复制本地配置文件失败：{e}", "Couldn't copy the local config files for {}: {e}", r.repo))
                }
            }
        })();
        match step {
            Ok(c) => done.push(c),
            Err(e) => {
                let n = done.len();
                undo_all(done);
                return Err(if n > 0 { trf!("{e}（已撤销前面创建的 {n} 个工作树）", "{e} (the {n} worktrees created before it were removed again)") } else { e });
            }
        }
    }
    Ok(done)
}

// ---------------------------------------------------------------------------------------------
// removing
// ---------------------------------------------------------------------------------------------

/// One worktree of an environment that is to be deleted.
#[derive(Debug, Clone)]
pub struct RemoveItem {
    pub repo: String,
    pub repo_path: String,
    pub dir: PathBuf,
    /// Git has given the worktree up already (at this moment, Unix milliseconds): only its folder is left.
    pub leftover_since: Option<u64>,
}

/// Why a worktree is still there, or a part of it.
#[derive(Debug, Clone, PartialEq)]
pub struct NotRemoved {
    pub why: String,
    /// Git has given it up, the folder could not be emptied: when that was.
    pub leftover_since: Option<u64>,
}

/// Files below `dir` that appeared or changed after `since` (links are not followed), at most `max`.
fn newer_files(dir: &Path, since: u64, max: usize, out: &mut Vec<String>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        if out.len() >= max {
            return;
        }
        let Ok(md) = std::fs::symlink_metadata(e.path()) else { continue };
        if md.is_dir() {
            newer_files(&e.path(), since, max, out);
            continue;
        }
        // a file that was copied here keeps the time it was changed: the time it was created (Windows, macOS) tells
        let times = [md.modified().ok(), md.created().ok()];
        let newest = times.into_iter().flatten().filter_map(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).max();
        if newest.is_none_or(|t| t > since) {
            out.push(e.path().display().to_string());
        }
    }
}

/// Why this worktree cannot be deleted, as far as that can be known before anything is touched.
fn obstacle(item: &RemoveItem, locked: &[(String, String)]) -> Result<Option<String>, String> {
    let (repo, dir) = (&item.repo, &item.dir);
    let shown = |l: &[String]| {
        let more = if l.len() > 5 { trf!("\n…共 {} 项", "\n… {} in total", l.len()) } else { String::new() };
        format!("{}{more}", l.iter().take(5).cloned().collect::<Vec<_>>().join("\n"))
    };
    if dir_key(&dir.to_string_lossy()) == dir_key(&item.repo_path) {
        return Ok(Some(trf!("{repo} 的主目录不能删除", "The main folder of {repo} can't be deleted")));
    }
    if let Some(since) = item.leftover_since {
        let mut newer = vec![];
        newer_files(dir, since, 6, &mut newer);
        return Ok((!newer.is_empty()).then(|| {
            trf!("{repo} 剩下的目录 {} 里有上次删除之后新出现或改过的文件，请看过以后手动删除：\n{}", "The folder {} left over from {repo} has files that are new or changed since the last deletion; look at them and delete it by hand:\n{}", dir.display(), shown(&newer))
        }));
    }
    let key = dir_key(&dir.to_string_lossy());
    if let Some((_, why)) = locked.iter().find(|(p, _)| dir_key(p) == key) {
        let why = if why.is_empty() { String::new() } else { trf!("（{why}）", " ({why})") };
        return Ok(Some(trf!(
            "{repo} 的工作树 {} 已被锁定{why}。要删除它，请先运行 git worktree unlock。",
            "The worktree {} of {repo} is locked{why}. To delete it, run git worktree unlock first.",
            dir.display()
        )));
    }
    if !dir.is_dir() {
        return Ok(None);
    }
    let dirty = git::unsaved(dir)?;
    Ok((!dirty.is_empty()).then(|| {
        trf!("{repo} 的工作树 {} 里有未提交的改动，请先提交或还原：\n{}", "The worktree {} of {repo} has uncommitted changes; commit or revert them first:\n{}", dir.display(), shown(&dirty))
    }))
}

/// Can all of these be deleted? The error names every worktree that is in the way, and nothing has been touched.
pub fn check_removable(items: &[RemoveItem]) -> Result<(), String> {
    let mut problems = vec![];
    for i in items {
        // (a repository that cannot be read will not let go of its worktree either)
        let found = git::locked_worktrees(&i.repo_path).and_then(|locked| obstacle(i, &locked));
        problems.extend(found.unwrap_or_else(|e| Some(trf!("{}：{e}", "{}: {e}", i.repo))));
    }
    if problems.is_empty() {
        return Ok(());
    }
    Err(trf!("没有删除任何内容。{}", "Nothing was deleted. {}", problems.join("\n")))
}

/// Delete the folder, for a while: an indexer or a program that is just ending lets go of a file after a moment.
fn remove_folder(dir: &Path) -> bool {
    for wait in [0, 100, 200, 400, 800, 1500] {
        std::thread::sleep(std::time::Duration::from_millis(wait));
        // (`remove_dir_all` removes links, not their targets)
        let _ = std::fs::remove_dir_all(dir);
        if !dir.exists() {
            return true;
        }
    }
    false
}

fn remove_one(item: &RemoveItem) -> Result<(), NotRemoved> {
    let intact = |why: String| NotRemoved { why, leftover_since: item.leftover_since };
    if item.leftover_since.is_none() {
        // git does not delete a worktree with submodules unless it is forced; `check_removable` has looked into them
        let force = item.dir.is_dir() && !git::submodules(&item.dir).map_err(intact)?.is_empty();
        if let Err(e) = git::remove_worktree(&item.repo_path, &item.dir, force) {
            match listed(&item.repo_path, &item.dir) {
                Ok(None) => {}
                // the folder is not a worktree any more: only git's note of it is left
                Ok(Some(w)) if w.prunable => {}
                _ => return Err(intact(e)),
            }
        }
    }
    // git gives a worktree up as soon as it begins to delete it. What it could not delete then (a file that a program has open; on
    // Windows also a `node_modules` with links in it) was clean a moment ago: finish the job
    if item.dir.exists() && !remove_folder(&item.dir) {
        return Err(NotRemoved {
            why: trf!("目录 {} 里还有文件没能删除，可能正被某个程序使用。关掉它以后再删除一次。", "Some files in {} couldn't be deleted; a program may be using them. Close it, then delete the environment again.", item.dir.display()),
            leftover_since: Some(item.leftover_since.unwrap_or_else(crate::supervisor::now_ms)),
        });
    }
    if item.leftover_since.is_none() && matches!(listed(&item.repo_path, &item.dir), Ok(Some(_))) {
        let _ = git::remove_worktree(&item.repo_path, &item.dir, true);
    }
    Ok(())
}

/// Delete the worktrees; their branches stay. Everything is checked once more first, and then nothing is touched if one of them is in
/// the way (`Err`). After that each one is on its own: one that cannot be deleted does not stop the others.
pub fn remove_worktrees(items: &[RemoveItem]) -> Result<Vec<Result<(), NotRemoved>>, String> {
    check_removable(items)?;
    Ok(items.iter().map(remove_one).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::norm_path;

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

    #[test]
    fn other_checkouts_and_hidden_folders_are_no_configuration_of_the_project() {
        let d = tempfile::tempdir().unwrap();
        let main = d.path();
        let g = |a: &[&str]| assert!(std::process::Command::new("git").args(a).current_dir(main).output().unwrap().status.success());
        g(&["init", "-q"]);
        let put = |rel: &str| {
            let f = main.join(rel);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, "A=1\n").unwrap();
        };
        put("app/main.ts");
        std::fs::write(main.join(".gitignore"), ".env\n.env.*\n/.local/\n/conf/\n/trees/\n").unwrap();
        g(&["add", "."]);
        for f in [".env", "app/.env.local", "conf/.env", ".local/old/.env", ".local/notes/.env.staging", "trees/login/.env"] {
            put(f);
        }
        // a worktree has a `.git` file
        std::fs::write(main.join("trees/login/.git"), "gitdir: x\n").unwrap();
        let pats = crate::model::default_copy_files();
        assert_eq!(local_files(main, &pats).unwrap(), [".env", "app/.env.local", "conf/.env"]);
        let named = [".env".to_string(), ".local/old/.env".to_string()];
        assert_eq!(local_files(main, &named).unwrap(), [".env", ".local/old/.env", "conf/.env"], "a path that is written out is meant");
        let wt = tempfile::tempdir().unwrap();
        let c = local_candidates(main, wt.path(), &pats).unwrap();
        let of = |s: bool| c.iter().filter(|x| x.suggested == s).map(|x| x.path.as_str()).collect::<Vec<_>>();
        assert_eq!(of(true), [".env", "app/.env.local", "conf/.env"]);
        assert_eq!(of(false), [".local/notes/.env.staging", ".local/old/.env"], "offered, not ticked");
    }
}
