//! The Git module: stashes (list, files, push, apply / pop, branch, drop, store, clear) and the
//! conflicts of a merge, rebase, cherry-pick, revert or stash apply (the list of unmerged files, the three versions of one file, resolving
//! with one side or with the text the merge tool produced). Everything goes through `gitops::exec`.
//!
//! A stash is named by its commit hash everywhere: the number in `stash@{n}` changes when another stash is made or dropped while a
//! dialog is open, so the hash is looked up in the list again right before the command runs (and refused when it is gone).

use crate::gitbranch::{self, commit_of, current_branch, files_of, is_overwrite_error, overwritten_files, unmerged_files};
use crate::gitlog::{valid_hash, GitFile};
use crate::gitops::{self, dir_lock, eol_of, exec, has_head, identity_ok, looks_binary, operation_of, read, safe_rel, write_file, write_ok, Opts};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

const FS: char = '\u{1f}';
const RS: char = '\u{1e}';
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/// Stashes one list shows.
pub const MAX_STASHES: usize = 300;
/// Conflicted files one list shows.
pub const MAX_CONFLICTS: usize = 500;
/// Bytes of file contents the list of conflicts reads to tell which files the merge tool can open.
const READ_BUDGET: u64 = 32 * 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// the list
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct StashEntry {
    pub index: u32,
    /// `stash@{n}`
    pub name: String,
    pub sha: String,
    /// The commit the stash was made on (its first parent).
    pub base: String,
    /// The commit of the staged state, and the one of the untracked files (`-u`).
    pub index_sha: Option<String>,
    pub untracked_sha: Option<String>,
    pub time: i64,
    /// The branch it was made on (`None`: detached HEAD, or a message that does not say).
    pub branch: Option<String>,
    /// What the user sees: the message, or for the default one the subject of the commit it was made on.
    pub message: String,
    /// git's own message (`On main: x`): what `store` needs to bring a dropped stash back as it was.
    pub raw: String,
    /// Made without a message (`WIP on main: abc1234 subject`).
    pub wip: bool,
    /// Left by one of Kovra's smart operations (the message starts with `Kovra `).
    pub smart: bool,
}

/// `On main: x` / `WIP on main: abc1234 subject` into the branch, the message and whether it is the default one.
pub fn parse_subject(raw: &str) -> (Option<String>, String, bool) {
    let (rest, wip) = match (raw.strip_prefix("WIP on "), raw.strip_prefix("On ")) {
        (Some(r), _) => (r, true),
        (_, Some(r)) => (r, false),
        _ => return (None, raw.to_string(), false),
    };
    let Some((branch, msg)) = rest.split_once(": ") else { return (None, raw.to_string(), false) };
    let branch = Some(branch.to_string()).filter(|b| b != "(no branch)" && !b.is_empty());
    let msg = if wip {
        // `abc1234 subject`: the short hash says nothing here
        match msg.split_once(' ') {
            Some((h, s)) if h.len() >= 7 && h.bytes().all(|b| b.is_ascii_hexdigit()) => s.to_string(),
            _ => msg.to_string(),
        }
    } else {
        msg.to_string()
    };
    (branch, msg, wip)
}

pub fn list(dir: &str) -> Result<Vec<StashEntry>, String> {
    let fmt = format!("--format=%H{FS}%P{FS}%ct{FS}%gs{RS}");
    let out = read(dir, &["stash", "list", &fmt])?;
    let mut v = vec![];
    for (i, rec) in out.split(RS).map(|r| r.trim_matches(['\n', '\r'])).filter(|r| !r.is_empty()).enumerate() {
        let mut f = rec.splitn(4, FS);
        let sha = f.next().unwrap_or("").to_string();
        let parents: Vec<String> = f.next().unwrap_or("").split_whitespace().map(str::to_string).collect();
        let time = f.next().unwrap_or("0").trim().parse().unwrap_or(0);
        let raw = f.next().unwrap_or("").trim().to_string();
        let (branch, message, wip) = parse_subject(&raw);
        v.push(StashEntry {
            index: i as u32,
            name: format!("stash@{{{i}}}"),
            sha,
            base: parents.first().cloned().unwrap_or_default(),
            index_sha: parents.get(1).cloned(),
            untracked_sha: parents.get(2).cloned(),
            time,
            branch,
            smart: raw.contains("Kovra "),
            message,
            raw,
            wip,
        });
        if v.len() >= MAX_STASHES {
            break;
        }
    }
    Ok(v)
}

/// How many stashes there are (the badge of the tab).
pub fn count(dir: &str) -> u32 {
    exec(dir, &["rev-list", "--walk-reflogs", "--count", "refs/stash"], &Opts { read: true, ..Default::default() })
        .ok()
        .filter(|o| o.ok())
        .and_then(|o| o.out().trim().parse().ok())
        .unwrap_or(0)
}

/// The entry of the stash `sha` as it is listed now.
fn find(dir: &str, sha: &str) -> Result<StashEntry, String> {
    let sha = sha.trim();
    if !valid_hash(sha) {
        return Err(tr!("不是有效的储藏", "Not a valid stash").into());
    }
    list(dir)?.into_iter().find(|e| e.sha == sha || (sha.len() < 40 && e.sha.starts_with(sha))).ok_or_else(|| tr!("这个储藏已经不存在（可能已被应用、弹出或删除）", "This stash no longer exists (it may have been applied, popped or dropped)").to_string())
}

// ---------------------------------------------------------------------------------------------
// the files of a stash
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct StashFile {
    /// `tracked` (the changes of tracked files, staged ones included), `index` (what was staged) or `untracked`.
    pub group: &'static str,
    #[serde(flatten)]
    pub file: GitFile,
}

#[derive(Debug, Clone, Serialize)]
pub struct StashFiles {
    pub entry: StashEntry,
    pub files: Vec<StashFile>,
    pub total: usize,
    pub truncated: bool,
}

pub fn files(dir: &str, sha: &str) -> Result<StashFiles, String> {
    let e = find(dir, sha)?;
    let mut out: Vec<StashFile> = vec![];
    let mut total = 0;
    let mut truncated = false;
    let mut add = |group: &'static str, r: Result<(Vec<GitFile>, usize, bool), String>| -> Result<(), String> {
        let (files, t, tr) = r?;
        total += t;
        truncated |= tr;
        out.extend(files.into_iter().map(|file| StashFile { group, file }));
        Ok(())
    };
    add("tracked", files_of(dir, &[&e.base, &e.sha]))?;
    if let Some(i) = &e.index_sha {
        add("index", files_of(dir, &[&e.base, i]))?;
    }
    if let Some(u) = &e.untracked_sha {
        add("untracked", files_of(dir, &[EMPTY_TREE, u]))?;
    }
    Ok(StashFiles { entry: e, files: out, total, truncated })
}

// ---------------------------------------------------------------------------------------------
// push
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct StashRequest {
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub include_untracked: bool,
    #[serde(default)]
    pub keep_index: bool,
    /// Only these files (`git stash push -- <paths>`).
    #[serde(default)]
    pub paths: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StashOutcome {
    /// `false`: there was nothing to stash.
    pub created: bool,
    pub sha: Option<String>,
    pub output: String,
}

/// One line, trimmed: a reflog message cannot hold line breaks.
fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn check_push(dir: &str, req: &StashRequest) -> Result<(), String> {
    if !has_head(dir) {
        return Err(tr!("这个仓库还没有提交，不能储藏", "This repository has no commits yet, so nothing can be stashed").into());
    }
    identity_ok(dir)?;
    if !unmerged_files(dir).is_empty() {
        return Err(tr!("还有冲突的文件，先解决冲突再储藏", "Some files are still conflicted; resolve them before stashing").into());
    }
    if let Some(p) = &req.paths {
        if p.is_empty() {
            return Err(tr!("没有选中要储藏的文件", "No files selected to stash").into());
        }
        for x in p {
            safe_rel(dir, x)?;
        }
    }
    Ok(())
}

/// Staged changes of files outside a stash's path list, taken out of the index for the stash and put back after it.
#[derive(Default)]
struct Parked {
    /// `mode,sha,path` of the files that are added or modified in the index.
    entries: Vec<(String, String, String)>,
    /// Files whose deletion is staged.
    deleted: Vec<String>,
}

/// `f` is one of `paths` or lies in one of them.
fn covers(paths: &[String], f: &str) -> bool {
    paths.iter().map(|p| p.trim_end_matches('/')).any(|n| f.strip_prefix(n).is_some_and(|r| r.is_empty() || r.starts_with('/')))
}

/// `paths` with the old names of the staged renames among them: a rename is one change, half of it would leave a file missing.
fn with_old_names(dir: &str, paths: &[String]) -> Result<Vec<String>, String> {
    let mut out = paths.to_vec();
    let list = read(dir, &["diff", "--cached", "--name-status", "-M", "--diff-filter=R", "-z", "HEAD"])?;
    let mut it = list.split('\0');
    while let (Some(_), Some(old), Some(new)) = (it.next(), it.next(), it.next()) {
        if covers(paths, new) && !covers(&out, old) {
            out.push(old.to_string());
        }
    }
    Ok(out)
}

fn park_staged(dir: &str, paths: &[String]) -> Result<Parked, String> {
    let inside = |f: &str| covers(paths, f);
    // `:<src mode> <dst mode> <src sha> <dst sha> <status>` NUL `<path>` NUL
    let out = read(dir, &["diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z"])?;
    let mut it = out.split(' ').filter(|x| !x.is_empty());
    let mut parked = Parked::default();
    let mut paths_out: Vec<String> = vec![];
    while let (Some(meta), Some(path)) = (it.next(), it.next()) {
        if inside(path) {
            continue;
        }
        let f: Vec<&str> = meta.trim_start_matches(':').split(' ').collect();
        if f.len() < 5 {
            continue;
        }
        paths_out.push(format!(":(literal){path}"));
        if f[4].starts_with('D') {
            parked.deleted.push(path.to_string());
        } else {
            parked.entries.push((f[1].to_string(), f[3].to_string(), path.to_string()));
        }
    }
    if paths_out.is_empty() {
        return Ok(parked);
    }
    write_ok(dir, &["reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], Some(gitops::nul_list(&paths_out)))?;
    Ok(parked)
}

impl Parked {
    fn restore(&self, dir: &str) -> Result<(), String> {
        for (mode, sha, path) in &self.entries {
            write_ok(dir, &["update-index", "--add", "--cacheinfo", &format!("{mode},{sha},{path}")], None)?;
        }
        for path in &self.deleted {
            let spec = format!(":(literal){path}");
            write_ok(dir, &["rm", "-q", "--cached", "--ignore-unmatch", "--", &spec], None)?;
        }
        Ok(())
    }
}

pub fn push(dir: &str, req: &StashRequest) -> Result<StashOutcome, String> {
    check_push(dir, req)?;
    let msg = req.message.as_deref().map(one_line).unwrap_or_default();
    let mut args: Vec<String> = vec!["stash".into(), "push".into()];
    if req.include_untracked {
        args.push("--include-untracked".into());
    }
    if req.keep_index {
        args.push("--keep-index".into());
    }
    if !msg.is_empty() {
        args.push("-m".into());
        args.push(msg.clone());
    }
    let _g = dir_lock(dir);
    let _g = _g.lock().unwrap();
    let paths = match &req.paths {
        Some(p) => Some(with_old_names(dir, p)?),
        None => None,
    };
    // git does not know a path that has left the index; with its entry back, the deletion is a change of the worktree like any other
    // (and the content of a file that is still there is stashed, not overwritten)
    let gone = read(dir, &["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=D", "-z", "HEAD"])?;
    let removed: Vec<String> = gone.split('\0').filter(|f| !f.is_empty()).filter(|f| paths.as_ref().map_or_else(|| safe_rel(dir, f).is_ok_and(|p| p.is_file()), |p| covers(p, f))).map(str::to_string).collect();
    let mut stdin = None;
    if let Some(p) = &paths {
        args.push("--pathspec-from-file=-".into());
        args.push("--pathspec-file-nul".into());
        // (literally: a file name with a `*` in it is not a pattern)
        stdin = Some(gitops::nul_list(&p.iter().map(|x| format!(":(literal){}", x.trim_end_matches('/'))).collect::<Vec<_>>()));
    }
    let mut parked = Parked::default();
    let (sha, output) = gitbranch::stash_run(dir, &args, stdin, &msg, |dir| {
        // `git stash push -- <paths>` records the whole index in the stash, so the staged changes of the files that are not named would be
        // in it as well: they are unstaged for the duration and put back exactly as they were (partial staging included)
        if let Some(p) = &paths {
            parked = park_staged(dir, p)?;
        }
        gitbranch::track_again(dir, &removed)
    })?;
    if sha.is_some() {
        parked.restore(dir)?;
    }
    Ok(StashOutcome { created: sha.is_some(), sha, output })
}

// ---------------------------------------------------------------------------------------------
// apply, pop
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct ApplyRequest {
    pub sha: String,
    /// `--index`: bring the staged state back too.
    #[serde(default)]
    pub index: bool,
    /// Drop the stash when it applied cleanly.
    #[serde(default)]
    pub pop: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ApplyOutcome {
    /// `ok`, `conflict` (applied with conflicts; the stash stays) or `refused` (git did not touch anything: local changes are in the way).
    pub status: &'static str,
    pub files: Vec<String>,
    pub output: String,
    pub dropped: bool,
}

/// Files that would stand in the way of applying the stash: tracked files it changes that have local changes, files it adds that exist already,
/// untracked files it brings back that exist already. git restores the untracked files first and only then notices the other conflicts,
/// so a refusal from git itself would leave those files restored: the stash is checked here, before git runs.
fn blockers(dir: &str, e: &StashEntry) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = vec![];
    let (tracked, _, _) = files_of(dir, &[&e.base, &e.sha])?;
    let root = std::path::Path::new(dir);
    let mut paths: Vec<String> = vec![];
    for f in &tracked {
        paths.push(f.path.clone());
        if let Some(from) = &f.from {
            paths.push(from.clone());
        }
        if f.status == "A" && root.join(&f.path).exists() && !out.contains(&f.path) {
            out.push(f.path.clone());
        }
    }
    for chunk in paths.chunks(100) {
        let specs: Vec<String> = chunk.iter().map(|p| format!(":(literal){p}")).collect();
        let mut args: Vec<&str> = vec!["diff", "--name-only", "-z", "HEAD", "--"];
        args.extend(specs.iter().map(String::as_str));
        for p in read(dir, &args)?.split(' ').filter(|p| !p.is_empty()) {
            if !out.iter().any(|x| x == p) {
                out.push(p.to_string());
            }
        }
    }
    if let Some(u) = &e.untracked_sha {
        for p in read(dir, &["ls-tree", "-r", "-z", "--name-only", u])?.split(' ').filter(|p| !p.is_empty()) {
            if root.join(p).exists() && !out.iter().any(|x| x == p) {
                out.push(p.to_string());
            }
        }
    }
    out.truncate(1000);
    Ok(out)
}

pub fn apply(dir: &str, req: &ApplyRequest) -> Result<ApplyOutcome, String> {
    let _g = dir_lock(dir);
    let _g = _g.lock().unwrap();
    let list = gitbranch::stash_lock(dir);
    let _list = list.lock().unwrap();
    let e = find(dir, &req.sha)?;
    if operation_of(dir).is_some() && !unmerged_files(dir).is_empty() {
        return Err(tr!("还有冲突的文件，先解决冲突再应用储藏", "Some files are still conflicted; resolve them before applying a stash").into());
    }
    let in_the_way = blockers(dir, &e)?;
    if !in_the_way.is_empty() {
        let text = format!("error: Your local changes to the following files would be overwritten by merge:
{}
Please commit your changes or stash them before you merge.
Aborting
The stash entry is kept in case you need it again.", in_the_way.iter().map(|f| format!("	{f}")).collect::<Vec<_>>().join("
"));
        return Ok(ApplyOutcome { status: "refused", files: in_the_way, output: text, dropped: false });
    }
    let mut args = vec!["stash", if req.pop { "pop" } else { "apply" }];
    if req.index {
        args.push("--index");
    }
    args.push(&e.name);
    let o = exec(dir, &args, &Opts::default())?;
    let text = o.text();
    if o.ok() {
        return Ok(ApplyOutcome { status: "ok", files: vec![], output: text, dropped: req.pop });
    }
    let conflicts = unmerged_files(dir);
    if !conflicts.is_empty() || text.contains("CONFLICT") {
        return Ok(ApplyOutcome { status: "conflict", files: conflicts, output: text, dropped: false });
    }
    if is_overwrite_error(&text) || text.contains("already exists, no checkout") || text.contains("could not restore untracked files") {
        return Ok(ApplyOutcome { status: "refused", files: overwritten_files(&text), output: text, dropped: false });
    }
    Err(text)
}

// ---------------------------------------------------------------------------------------------
// branch from a stash
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct StashBranchRequest {
    pub sha: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct StashBranchOutcome {
    /// `ok`, `conflict` (the branch exists, the stash stays) or `refused` (local changes are in the way of the checkout).
    pub status: &'static str,
    pub branch: String,
    pub files: Vec<String>,
    pub output: String,
}

/// Everything that can be refused is refused here, before the services of the directory are stopped.
pub fn check_branch(dir: &str, req: &StashBranchRequest) -> Result<StashEntry, String> {
    let e = find(dir, &req.sha)?;
    if operation_of(dir).is_some() {
        return Err(tr!("正在进行合并 / 变基 / 优选，请先继续或中止它", "A merge / rebase / cherry-pick is in progress; continue or abort it first").into());
    }
    let c = gitbranch::check_name(dir, &req.name)?;
    if !c.valid {
        return Err(c.error.unwrap_or_else(|| tr!("不是合法的分支名", "Not a valid branch name").into()));
    }
    if c.exists {
        return Err(trf!("已经有名为 {} 的分支", "A branch named {} already exists", req.name.trim()));
    }
    if commit_of(dir, &e.base).is_none() {
        return Err(tr!("这个储藏基于的提交已经不存在", "The commit this stash is based on no longer exists").into());
    }
    Ok(e)
}

pub fn branch(dir: &str, req: &StashBranchRequest) -> Result<StashBranchOutcome, String> {
    let _g = dir_lock(dir);
    let _g = _g.lock().unwrap();
    let list = gitbranch::stash_lock(dir);
    let _list = list.lock().unwrap();
    let e = check_branch(dir, req)?;
    let name = req.name.trim().to_string();
    let o = exec(dir, &["stash", "branch", &name, &e.name], &Opts::default())?;
    let text = o.text();
    if o.ok() {
        return Ok(StashBranchOutcome { status: "ok", branch: name, files: vec![], output: text });
    }
    let conflicts = unmerged_files(dir);
    if current_branch(dir).as_deref() == Some(name.as_str()) && (!conflicts.is_empty() || text.contains("CONFLICT")) {
        return Ok(StashBranchOutcome { status: "conflict", branch: name, files: conflicts, output: text });
    }
    if is_overwrite_error(&text) {
        return Ok(StashBranchOutcome { status: "refused", branch: name, files: overwritten_files(&text), output: text });
    }
    Err(text)
}

// ---------------------------------------------------------------------------------------------
// drop, store, clear
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct DropOutcome {
    pub sha: String,
    /// git's own message of the stash: what `store` needs to put it back.
    pub raw: String,
    pub message: String,
}

pub fn drop(dir: &str, sha: &str) -> Result<DropOutcome, String> {
    let _g = dir_lock(dir);
    let _g = _g.lock().unwrap();
    let list = gitbranch::stash_lock(dir);
    let _list = list.lock().unwrap();
    let e = find(dir, sha)?;
    gitbranch::drop_stash(dir, &e.sha)?;
    Ok(DropOutcome { sha: e.sha, raw: e.raw, message: e.message })
}

/// Put a dropped stash back on top of the list (as long as git has not pruned its commit).
pub fn store(dir: &str, sha: &str, raw: &str) -> Result<(), String> {
    let sha = sha.trim();
    if !valid_hash(sha) {
        return Err(tr!("不是有效的储藏", "Not a valid stash").into());
    }
    let msg = one_line(raw);
    let mut args = vec!["stash", "store"];
    if !msg.is_empty() {
        args.push("-m");
        args.push(&msg);
    }
    args.push(sha);
    let _g = dir_lock(dir);
    let _g = _g.lock().unwrap();
    write_ok(dir, &args, None).map(|_| ())
}

/// Drop every stash; returns how many there were.
pub fn clear(dir: &str) -> Result<u32, String> {
    let n = count(dir);
    let _g = dir_lock(dir);
    let _g = _g.lock().unwrap();
    write_ok(dir, &["stash", "clear"], None)?;
    Ok(n)
}

// ---------------------------------------------------------------------------------------------
// conflicts
// ---------------------------------------------------------------------------------------------

/// The unmerged entries of one path: mode and blob of the stages 1 (base), 2 (ours) and 3 (theirs).
#[derive(Debug, Clone)]
struct Unmerged {
    path: String,
    stages: [Option<(String, String)>; 3],
}

fn unmerged(dir: &str) -> Result<Vec<Unmerged>, String> {
    let out = read(dir, &["ls-files", "-u", "-z"])?;
    let mut v: Vec<Unmerged> = vec![];
    for rec in out.split('\0').filter(|r| !r.is_empty()) {
        let Some((meta, path)) = rec.split_once('\t') else { continue };
        let mut f = meta.split(' ');
        let (Some(mode), Some(sha), Some(stage)) = (f.next(), f.next(), f.next().and_then(|s| s.parse::<usize>().ok())) else { continue };
        if !(1..=3).contains(&stage) {
            continue;
        }
        if v.last().is_none_or(|u| u.path != path) {
            v.push(Unmerged { path: path.to_string(), stages: [None, None, None] });
        }
        v.last_mut().unwrap().stages[stage - 1] = Some((mode.to_string(), sha.to_string()));
    }
    Ok(v)
}

/// `both_modified`, `both_added`, `deleted_by_us`, `deleted_by_them`, `both_deleted`, `added_by_us`, `added_by_them`.
pub fn kind_of(stages: [bool; 3]) -> &'static str {
    match stages {
        [true, true, true] => "both_modified",
        [false, true, true] => "both_added",
        [true, false, true] => "deleted_by_us",
        [true, true, false] => "deleted_by_them",
        [true, false, false] => "both_deleted",
        [false, true, false] => "added_by_us",
        _ => "added_by_them",
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ConflictFile {
    pub path: String,
    pub kind: &'static str,
    pub binary: bool,
    /// The merge tool can open it (a text file in the same line endings on both sides).
    pub mergeable: bool,
    /// Why it can only be taken whole from one side.
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Conflicts {
    pub files: Vec<ConflictFile>,
    pub total: usize,
    pub truncated: bool,
}

/// Blob sizes of `shas` in one process (`None`: no such object).
fn blob_sizes(dir: &str, shas: &[String]) -> Result<Vec<Option<u64>>, String> {
    if shas.is_empty() {
        return Ok(vec![]);
    }
    let input = shas.iter().map(|s| format!("{s}\n")).collect::<String>();
    let o = exec(dir, &["cat-file", "--batch-check"], &Opts { stdin: Some(input.into_bytes()), read: true, ..Default::default() })?;
    if !o.ok() {
        return Err(o.text());
    }
    Ok(o.out().lines().map(|l| l.split_whitespace().nth(2).and_then(|n| n.parse().ok())).collect())
}

/// The contents of `shas` in one process, in the same order.
fn blob_contents(dir: &str, shas: &[String]) -> Result<Vec<Option<Vec<u8>>>, String> {
    if shas.is_empty() {
        return Ok(vec![]);
    }
    let input = shas.iter().map(|s| format!("{s}\n")).collect::<String>();
    let o = exec(dir, &["cat-file", "--batch"], &Opts { stdin: Some(input.into_bytes()), read: true, ..Default::default() })?;
    if !o.ok() {
        return Err(o.text());
    }
    let b = &o.stdout;
    let mut pos = 0;
    let mut out = vec![];
    for _ in shas {
        let Some(nl) = b[pos..].iter().position(|&c| c == b'\n') else { out.push(None); continue };
        let head = String::from_utf8_lossy(&b[pos..pos + nl]).into_owned();
        pos += nl + 1;
        let size: Option<usize> = head.split_whitespace().nth(2).and_then(|n| n.parse().ok());
        match size {
            Some(n) if pos + n <= b.len() => {
                out.push(Some(b[pos..pos + n].to_vec()));
                pos += n + 1;
            }
            _ => out.push(None),
        }
    }
    Ok(out)
}

/// What the three versions say about the merge tool: `(mergeable, reason, binary)`.
fn judge(u: &Unmerged, sizes: &[Option<u64>; 3], texts: &[Option<Vec<u8>>; 3]) -> (bool, Option<String>, bool) {
    let kind = kind_of([u.stages[0].is_some(), u.stages[1].is_some(), u.stages[2].is_some()]);
    match kind {
        "both_modified" | "both_added" => {}
        "deleted_by_us" => return (false, Some(tr!("你这一边删除了这个文件，对方修改了它：保留对方的版本，或者删除文件", "You deleted this file and they modified it: keep their version, or delete the file").into()), false),
        "deleted_by_them" => return (false, Some(tr!("对方删除了这个文件，你修改了它：保留你的版本，或者删除文件", "They deleted this file and you modified it: keep your version, or delete the file").into()), false),
        "both_deleted" => return (false, Some(tr!("两边都删除了这个文件", "Both sides deleted this file").into()), false),
        _ => return (false, Some(tr!("只有一边新增了这个文件", "Only one side added this file").into()), false),
    }
    if u.stages.iter().flatten().any(|(mode, _)| mode == "120000" || mode == "160000") {
        return (false, Some(tr!("符号链接或子模块，只能整个接受一边", "A symbolic link or submodule; accept one side as a whole").into()), false);
    }
    if sizes.iter().flatten().any(|&n| n > gitops::MAX_DIFF_BYTES) {
        return (false, Some(tr!("文件太大（超过 2 MB），只能整个接受一边", "File too large (over 2 MB); accept one side as a whole").into()), false);
    }
    let present: Vec<&Vec<u8>> = texts.iter().flatten().collect();
    if present.len() < texts.iter().zip(&u.stages).filter(|(_, s)| s.is_some()).count() {
        // (a version was not read: over the budget)
        return (false, Some(tr!("没有读取这个文件的内容（冲突文件太多），只能整个接受一边", "Its content wasn't read (too many conflicted files); accept one side as a whole").into()), false);
    }
    if present.iter().any(|b| looks_binary(b)) {
        return (false, Some(tr!("二进制文件，只能整个接受一边", "Binary file; accept one side as a whole").into()), true);
    }
    let mut eols = vec![];
    for b in &present {
        match std::str::from_utf8(b) {
            Ok(t) => eols.push(eol_of(t)),
            Err(_) => return (false, Some(tr!("不是 UTF-8 文本，只能整个接受一边", "Not UTF-8 text; accept one side as a whole").into()), true),
        }
    }
    if eols.contains(&"mixed") {
        return (false, Some(tr!("换行符混用，只能整个接受一边", "Mixed line endings; accept one side as a whole").into()), false);
    }
    let real: Vec<&&str> = eols.iter().filter(|e| **e != "none").collect();
    if real.windows(2).any(|w| w[0] != w[1]) {
        return (false, Some(tr!("两边的换行符不同，只能整个接受一边", "The sides use different line endings; accept one side as a whole").into()), false);
    }
    (true, None, false)
}

/// Fetch what `judge` needs for `list` (sizes first, contents of what is small enough, within the budget).
/// Sizes and contents of the three versions of a file.
type Versions = ([Option<u64>; 3], [Option<Vec<u8>>; 3]);

fn gather(dir: &str, list: &[&Unmerged]) -> Result<Vec<Versions>, String> {
    let mut shas: Vec<String> = vec![];
    for u in list {
        for s in u.stages.iter().flatten() {
            shas.push(s.1.clone());
        }
    }
    let sizes = blob_sizes(dir, &shas)?;
    let mut budget = READ_BUDGET;
    let mut wanted: Vec<String> = vec![];
    let mut take: Vec<bool> = vec![];
    for (sha, n) in shas.iter().zip(&sizes) {
        let n = n.unwrap_or(0);
        let ok = n <= gitops::MAX_DIFF_BYTES && n <= budget;
        take.push(ok);
        if ok {
            budget -= n;
            wanted.push(sha.clone());
        }
    }
    let mut contents = blob_contents(dir, &wanted)?.into_iter();
    let mut flat: Vec<Option<Vec<u8>>> = vec![];
    for t in &take {
        flat.push(if *t { contents.next().flatten() } else { None });
    }
    let mut at = 0;
    let mut out = vec![];
    for u in list {
        let mut sz: [Option<u64>; 3] = [None, None, None];
        let mut tx: [Option<Vec<u8>>; 3] = [None, None, None];
        for (i, s) in u.stages.iter().enumerate() {
            if s.is_some() {
                sz[i] = sizes[at];
                tx[i] = flat[at].take();
                at += 1;
            }
        }
        out.push((sz, tx));
    }
    Ok(out)
}

/// The files with unresolved conflicts, what kind each is and whether the merge tool can open it.
pub fn conflicts(dir: &str) -> Result<Conflicts, String> {
    let all = unmerged(dir)?;
    let total = all.len();
    let shown: Vec<&Unmerged> = all.iter().take(MAX_CONFLICTS).collect();
    // only the files whose three versions are text can be opened: the others are judged by their kind
    let content: Vec<&Unmerged> = shown.iter().copied().filter(|u| matches!(kind_of([u.stages[0].is_some(), u.stages[1].is_some(), u.stages[2].is_some()]), "both_modified" | "both_added")).collect();
    let data = gather(dir, &content)?;
    let mut judged: HashMap<&str, (bool, Option<String>, bool)> = HashMap::new();
    for (u, (sz, tx)) in content.iter().zip(&data) {
        judged.insert(u.path.as_str(), judge(u, sz, tx));
    }
    let files = shown
        .iter()
        .map(|u| {
            let kind = kind_of([u.stages[0].is_some(), u.stages[1].is_some(), u.stages[2].is_some()]);
            let (mergeable, reason, binary) = judged.get(u.path.as_str()).cloned().unwrap_or_else(|| judge(u, &[None, None, None], &[None, None, None]));
            ConflictFile { path: u.path.clone(), kind, binary, mergeable, reason }
        })
        .collect();
    Ok(Conflicts { files, total, truncated: total > MAX_CONFLICTS })
}

#[derive(Debug, Clone, Serialize)]
pub struct ConflictSides {
    pub path: String,
    pub kind: &'static str,
    pub mergeable: bool,
    pub reason: Option<String>,
    pub binary: bool,
    /// `:1:`, `:2:` (ours: the branch you are on, or for a rebase the one you rebase onto) and `:3:` (theirs), only when `mergeable`.
    pub base: Option<String>,
    pub ours: Option<String>,
    pub theirs: Option<String>,
    /// `lf` or `crlf`: the line endings the result is written in.
    pub eol: &'static str,
    /// Sizes of the three versions (for the notice of a file that cannot be opened).
    pub sizes: [Option<u64>; 3],
}

pub fn conflict_sides(dir: &str, path: &str) -> Result<ConflictSides, String> {
    let abs = safe_rel(dir, path)?;
    let all = unmerged(dir)?;
    let Some(u) = all.iter().find(|u| u.path == path) else { return Err(trf!("{path} 没有冲突（可能已经解决）", "{path} has no conflicts (they may be resolved already)")) };
    let kind = kind_of([u.stages[0].is_some(), u.stages[1].is_some(), u.stages[2].is_some()]);
    let data = gather(dir, &[u])?;
    let (sizes, texts) = &data[0];
    let (mergeable, reason, binary) = judge(u, sizes, texts);
    let mut out = ConflictSides { path: path.to_string(), kind, mergeable, reason, binary, base: None, ours: None, theirs: None, eol: "lf", sizes: *sizes };
    if mergeable {
        let s = |i: usize| texts[i].as_ref().map(|b| String::from_utf8_lossy(b).into_owned());
        out.base = s(0);
        out.ours = s(1);
        out.theirs = s(2);
        // the files of the repository say their line endings; with autocrlf the blobs are LF and the file in the worktree is CRLF
        let own = [&out.ours, &out.theirs, &out.base].into_iter().flatten().map(|t| eol_of(t)).find(|e| *e != "none");
        let wt = std::fs::read(&abs).ok().is_some_and(|b| b.windows(2).any(|w| w == b"\r\n"));
        out.eol = match own {
            Some("crlf") => "crlf",
            Some(_) => if wt && autocrlf(dir) { "crlf" } else { "lf" },
            None => if wt { "crlf" } else { "lf" },
        };
    }
    Ok(out)
}

fn autocrlf(dir: &str) -> bool {
    matches!(read(dir, &["config", "--get", "core.autocrlf"]).unwrap_or_default().trim(), "true")
}

#[derive(Debug, Clone, Deserialize)]
pub struct ResolveItem {
    pub path: String,
    /// `ours`, `theirs` (a side that deleted the file deletes it), or `content` (the text the merge tool made).
    pub action: String,
    #[serde(default)]
    pub content: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResolveOutcome {
    pub resolved: Vec<String>,
    /// Files that still have conflicts.
    pub remaining: Vec<String>,
}

fn resolve_one(dir: &str, u: &Unmerged, item: &ResolveItem) -> Result<(), String> {
    let path = item.path.as_str();
    let spec = format!(":(literal){path}");
    match item.action.as_str() {
        "ours" | "theirs" => {
            let (flag, stage) = if item.action == "ours" { ("--ours", 1) } else { ("--theirs", 2) };
            if u.stages[stage].is_some() {
                write_ok(dir, &["checkout", flag, "--", &spec], None)?;
                write_ok(dir, &["add", "--", &spec], None)?;
            } else {
                // that side deleted the file: taking it means the file goes
                write_ok(dir, &["rm", "-q", "-f", "--", &spec], None)?;
            }
        }
        "content" => {
            let Some(text) = &item.content else { return Err(tr!("没有合并结果的内容", "The merge result has no content").into()) };
            write_file(dir, path, text, None)?;
            write_ok(dir, &["add", "--", &spec], None)?;
        }
        other => return Err(trf!("未知的操作：{other}", "Unknown operation: {other}")),
    }
    Ok(())
}

/// Settle conflicts: each file is taken whole from one side or written from the merge tool's result, then `git add`ed.
pub fn resolve(dir: &str, items: &[ResolveItem]) -> Result<ResolveOutcome, String> {
    if items.is_empty() {
        return Err(tr!("没有选中要处理的文件", "No files selected").into());
    }
    for i in items {
        safe_rel(dir, &i.path)?;
        if !matches!(i.action.as_str(), "ours" | "theirs" | "content") {
            return Err(trf!("未知的操作：{}", "Unknown operation: {}", i.action));
        }
    }
    let lock = dir_lock(dir);
    let _g = lock.lock().unwrap();
    let all = unmerged(dir)?;
    // everything is checked before the first file is touched
    let mut todo = vec![];
    for i in items {
        let Some(u) = all.iter().find(|u| u.path == i.path) else { return Err(trf!("{} 没有冲突（可能已经解决）", "{} has no conflicts (they may be resolved already)", i.path)) };
        todo.push((u, i));
    }
    let mut resolved = vec![];
    for (u, i) in todo {
        resolve_one(dir, u, i).map_err(|e| {
            if resolved.is_empty() {
                format!("{}：{e}", i.path)
            } else {
                trf!("{}：{e}\n（前面 {} 个文件已经处理）", "{}: {e}\n(the {} files before it are done)", i.path, resolved.len())
            }
        })?;
        resolved.push(i.path.clone());
    }
    Ok(ResolveOutcome { resolved, remaining: unmerged_files(dir) })
}

#[cfg(test)]
mod tests;
