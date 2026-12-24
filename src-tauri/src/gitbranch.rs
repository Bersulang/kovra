//! The Git module: branches (list, check out, create, rename, delete), merge / rebase and their
//! state, update project, push, compare. Everything goes through `gitops::exec` (console, English messages, no prompts); the functions that
//! change the files of a directory are wrapped by `gitflow` (services stop, the operation runs, services start again).

use crate::git;
use crate::gitlog::{self, GitCommit, GitFile};
use crate::gitops::{self, exec, identity_ok, operation_of, read, write_ok, Op, Opts, Output, Progress, SyncResult};
use crate::paths::norm_path;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;

/// Branches that are never force-pushed.
pub const PROTECTED: &[&str] = &["main", "master", "develop"];
/// Commits of one list (push, compare).
pub const MAX_COMMITS: usize = 300;

const FS: char = '\u{1f}';

pub fn is_protected(branch: &str) -> bool {
    PROTECTED.contains(&branch)
}

pub(crate) fn short(h: &str) -> String {
    h.chars().take(7).collect()
}

fn text_of(o: &Output) -> String {
    o.text()
}

/// A branch / revision as a command argument: no option, no whitespace or control characters.
pub fn safe_ref(r: &str) -> Result<String, String> {
    let t = r.trim();
    if t.is_empty() {
        return Err(tr!("请填写分支名或修订", "Enter a branch name or revision").into());
    }
    if t.starts_with('-') || t.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(trf!("不是有效的分支或修订：{r}", "Not a valid branch or revision: {r}"));
    }
    Ok(t.to_string())
}

pub(crate) fn commit_of(dir: &str, rev: &str) -> Option<String> {
    let spec = format!("{rev}^{{commit}}");
    read(dir, &["rev-parse", "--verify", "--quiet", &spec]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

pub(crate) fn current_branch(dir: &str) -> Option<String> {
    read(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

pub fn head_of(dir: &str) -> Option<String> {
    read(dir, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

pub(crate) fn remotes_of(dir: &str) -> Vec<String> {
    read(dir, &["remote"]).unwrap_or_default().lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect()
}

pub(crate) fn local_exists(dir: &str, name: &str) -> bool {
    read(dir, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{name}")]).is_ok()
}

pub(crate) fn remote_ref_exists(dir: &str, name: &str) -> bool {
    read(dir, &["rev-parse", "--verify", "--quiet", &format!("refs/remotes/{name}")]).is_ok()
}

/// `(ahead, behind)` of `a` against `b`.
fn ahead_behind(dir: &str, a: &str, b: &str) -> (u32, u32) {
    let r = read(dir, &["rev-list", "--left-right", "--count", &format!("{a}...{b}")]).unwrap_or_default();
    let mut f = r.split_whitespace();
    (f.next().and_then(|x| x.parse().ok()).unwrap_or(0), f.next().and_then(|x| x.parse().ok()).unwrap_or(0))
}

pub(crate) fn count(dir: &str, range: &str) -> u32 {
    read(dir, &["rev-list", "--count", range]).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0)
}

/// Uncommitted changes (untracked files included, whatever `status.showUntrackedFiles` says), `git status --porcelain` lines.
pub fn dirty_lines(dir: &str) -> Vec<String> {
    read(dir, &["status", "--porcelain", "--untracked-files=all"]).unwrap_or_default().lines().map(str::to_string).filter(|l| !l.trim().is_empty()).collect()
}

pub(crate) fn dirty_paths(lines: &[String]) -> Vec<String> {
    lines.iter().map(|l| l.get(3..).unwrap_or(l).trim().trim_matches('"').to_string()).collect()
}

// ---------------------------------------------------------------------------------------------
// the branch list
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UsedIn {
    pub path: String,
    /// `主目录` or the name of the worktree directory.
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LocalBranch {
    pub name: String,
    pub sha: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// The upstream branch was deleted on the remote.
    pub gone: bool,
    pub current: bool,
    pub used_in: Option<UsedIn>,
    pub subject: String,
    pub author: String,
    pub time: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RemoteBranch {
    /// `origin/feature/x`
    pub name: String,
    pub remote: String,
    /// `feature/x`
    pub short: String,
    pub sha: String,
    pub subject: String,
    pub author: String,
    pub time: i64,
    /// The local branch of the same name, when there is one.
    pub local: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BranchesInfo {
    pub current: Option<String>,
    pub detached: bool,
    /// Short hash of HEAD.
    pub head: Option<String>,
    pub head_subject: Option<String>,
    /// Recently checked out local branches (not the current one), newest first, at most 5.
    pub recent: Vec<String>,
    pub local: Vec<LocalBranch>,
    pub remote: Vec<RemoteBranch>,
    pub remotes: Vec<String>,
}

fn parse_track(t: &str) -> (u32, u32, bool) {
    let mut a = 0;
    let mut b = 0;
    let gone = t.contains("gone");
    for part in t.trim_matches(['[', ']']).split(',') {
        let p = part.trim();
        if let Some(n) = p.strip_prefix("ahead ") {
            a = n.trim().parse().unwrap_or(0);
        } else if let Some(n) = p.strip_prefix("behind ") {
            b = n.trim().parse().unwrap_or(0);
        }
    }
    (a, b, gone)
}

fn dir_label(path: &str, main: &str) -> String {
    if norm_path(path) == norm_path(main) {
        tr!("主目录", "main folder").into()
    } else {
        crate::paths::native_path(path).rsplit(['\\', '/']).next().unwrap_or(path).to_string()
    }
}

/// `checkout: moving from A to B` lines of the reflog of HEAD, B of each (newest first).
pub fn recent_from_reflog(reflog: &str) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for l in reflog.lines() {
        if let Some(rest) = l.strip_prefix("checkout: moving from ")
            && let Some((_, to)) = rest.rsplit_once(" to ")
        {
            let to = to.trim().to_string();
            if !to.is_empty() && !out.contains(&to) {
                out.push(to);
            }
        }
    }
    out
}

pub fn branches(dir: &str) -> Result<BranchesInfo, String> {
    let fmt = format!("--format=%(refname){FS}%(objectname){FS}%(upstream:short){FS}%(upstream:track){FS}%(contents:subject){FS}%(authorname){FS}%(committerdate:unix)");
    let out = read(dir, &["for-each-ref", &fmt, "--sort=-committerdate", "refs/heads", "refs/remotes"])?;
    let cur = current_branch(dir);
    let list = git::list_worktrees(dir).unwrap_or_default();
    let main = list.first().map(|w| w.path.clone()).unwrap_or_else(|| dir.to_string());
    let me = norm_path(dir);
    let remotes = remotes_of(dir);
    let mut local: Vec<LocalBranch> = vec![];
    let mut remote: Vec<RemoteBranch> = vec![];
    for line in out.lines() {
        let f: Vec<&str> = line.trim_end_matches('\r').split(FS).collect();
        if f.len() < 7 {
            continue;
        }
        let time = f[6].trim().parse().unwrap_or(0);
        if let Some(name) = f[0].strip_prefix("refs/heads/") {
            let (ahead, behind, gone) = parse_track(f[3]);
            let used_in = list.iter().filter(|w| !w.bare && !w.prunable).find(|w| w.branch.as_deref() == Some(name) && norm_path(&w.path) != me).map(|w| UsedIn { path: crate::paths::native_path(&w.path), label: dir_label(&w.path, &main) });
            local.push(LocalBranch {
                name: name.to_string(),
                sha: f[1].to_string(),
                upstream: Some(f[2].to_string()).filter(|s| !s.is_empty()),
                ahead,
                behind,
                gone,
                current: cur.as_deref() == Some(name),
                used_in,
                subject: f[4].to_string(),
                author: f[5].to_string(),
                time,
            });
        } else if let Some(name) = f[0].strip_prefix("refs/remotes/") {
            if name.ends_with("/HEAD") {
                continue;
            }
            let Some(rem) = remotes.iter().filter(|r| name.starts_with(&format!("{r}/"))).max_by_key(|r| r.len()) else { continue };
            let short = name[rem.len() + 1..].to_string();
            if short.is_empty() {
                continue;
            }
            remote.push(RemoteBranch { name: name.to_string(), remote: rem.clone(), short, sha: f[1].to_string(), subject: f[4].to_string(), author: f[5].to_string(), time, local: None });
        }
    }
    for r in &mut remote {
        if local.iter().any(|l| l.name == r.short) {
            r.local = Some(r.short.clone());
        }
    }
    let recent: Vec<String> = recent_from_reflog(&read(dir, &["reflog", "show", "--format=%gs", "-n", "500", "HEAD"]).unwrap_or_default())
        .into_iter()
        .filter(|b| cur.as_deref() != Some(b.as_str()) && local.iter().any(|l| &l.name == b))
        .take(5)
        .collect();
    let head = head_of(dir);
    let head_subject = head.as_ref().and_then(|_| read(dir, &["log", "-1", "--format=%s"]).ok()).map(|s| s.trim().to_string());
    Ok(BranchesInfo { detached: cur.is_none() && head.is_some(), current: cur, head: head.as_deref().map(short), head_subject, recent, local, remote, remotes })
}

// ---------------------------------------------------------------------------------------------
// names and revisions
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct NameCheck {
    pub valid: bool,
    pub error: Option<String>,
    /// A local branch of this name exists.
    pub exists: bool,
    /// ... and is checked out in another directory.
    pub used_in: Option<UsedIn>,
}

/// Is `name` a legal branch name, and is it taken?
pub fn check_name(dir: &str, name: &str) -> Result<NameCheck, String> {
    let n = name.trim();
    if n.is_empty() {
        return Ok(NameCheck { valid: false, error: Some(tr!("请填写分支名", "Enter a branch name").into()), exists: false, used_in: None });
    }
    let bad = |e: &str| NameCheck { valid: false, error: Some(e.to_string()), exists: false, used_in: None };
    if n.starts_with('-') || n.starts_with("@{") || n == "@" || n.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Ok(bad(&trf!("“{n}”不是合法的分支名", "“{n}” isn't a valid branch name")));
    }
    let o = exec(dir, &["check-ref-format", "--branch", n], &Opts { read: true, ..Default::default() })?;
    if !o.ok() {
        return Ok(bad(&trf!("“{n}”不是合法的分支名", "“{n}” isn't a valid branch name")));
    }
    // `git check-ref-format --branch` also accepts `@{-1}`: only a name that stays itself is a name
    if o.out().trim() != n {
        return Ok(bad(&trf!("“{n}”不是合法的分支名", "“{n}” isn't a valid branch name")));
    }
    let exists = local_exists(dir, n);
    let used_in = if exists {
        let list = git::list_worktrees(dir).unwrap_or_default();
        let main = list.first().map(|w| w.path.clone()).unwrap_or_else(|| dir.to_string());
        let me = norm_path(dir);
        list.iter().filter(|w| !w.bare && !w.prunable).find(|w| w.branch.as_deref() == Some(n) && norm_path(&w.path) != me).map(|w| UsedIn { path: crate::paths::native_path(&w.path), label: dir_label(&w.path, &main) })
    } else {
        None
    };
    Ok(NameCheck { valid: true, error: None, exists, used_in })
}

#[derive(Debug, Clone, Serialize)]
pub struct RevInfo {
    pub ok: bool,
    pub error: Option<String>,
    pub hash: Option<String>,
    pub subject: Option<String>,
    /// `branch`, `remote`, `tag` or `commit`.
    pub kind: Option<&'static str>,
}

/// What a revision typed in "签出标签或修订…" resolves to.
pub fn resolve_rev(dir: &str, rev: &str) -> Result<RevInfo, String> {
    let r = match safe_ref(rev) {
        Ok(r) => r,
        Err(e) => return Ok(RevInfo { ok: false, error: Some(e), hash: None, subject: None, kind: None }),
    };
    let Some(hash) = commit_of(dir, &r) else {
        return Ok(RevInfo { ok: false, error: Some(trf!("找不到“{r}”：它不是分支、标签或提交", "Couldn't find “{r}”: it's not a branch, tag or commit")), hash: None, subject: None, kind: None });
    };
    let kind = if local_exists(dir, &r) {
        "branch"
    } else if remote_ref_exists(dir, &r) {
        "remote"
    } else if read(dir, &["rev-parse", "--verify", "--quiet", &format!("refs/tags/{r}")]).is_ok() {
        "tag"
    } else {
        "commit"
    };
    let subject = read(dir, &["log", "-1", "--format=%s", &hash]).ok().map(|s| s.trim().to_string());
    Ok(RevInfo { ok: true, error: None, hash: Some(short(&hash)), subject, kind: Some(kind) })
}

// ---------------------------------------------------------------------------------------------
// checking out
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct CheckoutRequest {
    /// A local branch, `origin/x`, any revision (`ref`), or with `create` the name of the new branch.
    pub target: String,
    /// `local`, `remote`, `ref` or `create`.
    pub kind: String,
    #[serde(default)]
    pub base: Option<String>,
    /// `create`: replace a branch of that name (`git switch -C`).
    #[serde(default)]
    pub overwrite: bool,
    /// `create`: switch to it (default); `false` only creates it.
    #[serde(default = "yes")]
    pub checkout: bool,
    /// `normal` (git decides), `smart` (stash, switch, pop) or `force` (`git switch -f`).
    #[serde(default = "normal")]
    pub strategy: String,
}

fn yes() -> bool {
    true
}
fn normal() -> String {
    "normal".into()
}

#[derive(Debug, Clone, Serialize)]
pub struct FastForwardOffer {
    pub remote_ref: String,
    pub behind: u32,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct CheckoutOutcome {
    /// `ok`, or `would_overwrite` (git refused: `files` would be overwritten; nothing changed).
    pub status: String,
    pub branch: Option<String>,
    pub detached: bool,
    /// The directory was on the branch already.
    pub unchanged: bool,
    pub files: Vec<String>,
    pub output: String,
    /// The changes were stashed for the switch.
    pub stashed: bool,
    /// Popping the stash hit conflicts: the stash is still there, the conflicting files are in the change list.
    pub stash_conflict: bool,
    /// The changes are still in the stash, for whatever reason (`stash_sha` names it).
    pub stash_kept: bool,
    pub stash_sha: Option<String>,
    pub ff: Option<FastForwardOffer>,
}

/// The files git names in "would be overwritten" errors (tab-indented lines).
pub fn overwritten_files(text: &str) -> Vec<String> {
    text.lines().filter(|l| l.starts_with('\t')).map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect()
}

pub fn is_overwrite_error(text: &str) -> bool {
    let t = text.to_lowercase();
    t.contains("would be overwritten by checkout")
        || t.contains("would be overwritten by merge")
        || t.contains("would be overwritten by cherry-pick")
        || t.contains("would be overwritten by revert")
        || t.contains("commit your changes or stash them")
        || t.contains("please commit your changes or stash them")
        || t.contains("you have unstaged changes")
        || t.contains("your index contains uncommitted changes")
        || t.contains("cannot rebase: you have")
        || t.contains("untracked working tree files would be")
}

pub(crate) fn short_label(dir: &str) -> String {
    current_branch(dir).or_else(|| head_of(dir).map(|h| short(&h))).unwrap_or_else(|| "HEAD".into())
}

/// The stash one of Kovra's operations made for the local changes. The list of stashes belongs to all worktrees of the repository, and
/// anybody can add to it meanwhile: the stash is known by its hash, never by its place in the list.
#[derive(Debug, Clone)]
pub(crate) struct Stash {
    pub sha: String,
    /// Files that had left the index but were still on the disk (`git rm --cached`): a pop alone would track them again.
    removed: Vec<String>,
}

/// Why a stash is still in the list after its changes should have come back.
#[derive(Debug)]
pub(crate) struct NotRestored {
    pub conflict: bool,
    pub text: String,
}

/// The list of stashes is changed by one at a time (a `stash@{n}` has to mean the same stash until the command that names it has run).
pub(crate) fn stash_lock(dir: &str) -> Arc<std::sync::Mutex<()>> {
    let common = read(dir, &["rev-parse", "--path-format=absolute", "--git-common-dir"]).unwrap_or_default();
    gitops::dir_lock(&format!("{}/refs/stash", common.trim()))
}

fn stash_hashes(dir: &str) -> Vec<String> {
    read(dir, &["stash", "list", "--format=%H"]).unwrap_or_default().lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect()
}

/// `git stash push -u`; `None` when there was nothing to stash. After an error the changes are in the files as before, or the error says
/// which stash holds them.
pub(crate) fn stash_push(dir: &str, message: &str) -> Result<Option<Stash>, String> {
    // (their content is stashed like that of any file, not left to be overwritten)
    let removed: Vec<String> = removed_on_disk(dir)?;
    let args: Vec<String> = ["stash", "push", "--include-untracked", "-m", message].map(String::from).to_vec();
    let (sha, _) = stash_run(dir, &args, None, message, |dir| track_again(dir, &removed))?;
    Ok(sha.map(|sha| Stash { sha, removed }))
}

/// Files that have left the index but not the disk: `git rm --cached`.
pub(crate) fn removed_on_disk(dir: &str) -> Result<Vec<String>, String> {
    if head_of(dir).is_none() {
        return Ok(vec![]);
    }
    let out = read(dir, &["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=D", "-z", "HEAD"])?;
    Ok(out.split('\0').filter(|p| !p.is_empty() && gitops::safe_rel(dir, p).is_ok_and(|f| f.is_file())).map(str::to_string).collect())
}

/// Put HEAD's entries of `paths` back into the index (the files stay as they are).
pub(crate) fn track_again(dir: &str, paths: &[String]) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    write_ok(dir, &["reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], Some(gitops::literal_nul(paths))).map(|_| ())
}

/// Run a `git stash push` after `prepare` and find the stash it made (`None`: nothing to stash). When git made the stash and then failed
/// to clean the worktree (a file in use), everything is put back: files, index, list of stashes.
pub(crate) fn stash_run(dir: &str, args: &[String], stdin: Option<Vec<u8>>, message: &str, prepare: impl FnOnce(&str) -> Result<(), String>) -> Result<(Option<String>, String), String> {
    let lock = stash_lock(dir);
    let _g = lock.lock().unwrap();
    let index = read(dir, &["rev-parse", "--path-format=absolute", "--git-path", "index"]).ok().map(|p| PathBuf::from(p.trim()));
    let index = index.and_then(|p| std::fs::read(&p).ok().map(|b| (p, b)));
    let before = stash_hashes(dir);
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let o = prepare(dir).and_then(|()| exec(dir, &refs, &Opts { stdin, ..Default::default() }));
    // one that is new, was made here (on this HEAD) and carries this message; a program that stashes at the same moment has another
    let head = head_of(dir).unwrap_or_default();
    let index_back = || match &index {
        Some((p, b)) => {
            let l = p.with_extension("lock");
            std::fs::File::create_new(&l).and_then(|mut f| std::io::Write::write_all(&mut f, b)).and_then(|()| std::fs::rename(&l, p)).is_ok()
        }
        None => true,
    };
    let sha = match &o {
        Ok(_) => {
            let new: Vec<String> = stash_hashes(dir).into_iter().filter(|h| !before.contains(h)).collect();
            let mine = |h: &&String| read(dir, &["log", "-1", "--format=%P %s", h]).is_ok_and(|s| s.starts_with(&head) && s.trim_end().ends_with(message.trim_end()));
            new.iter().find(mine).cloned()
        }
        Err(_) => None,
    };
    let (sha, o) = match (sha, o) {
        (Some(sha), Ok(o)) if o.ok() => return Ok((Some(sha), text_of(&o))),
        (None, Ok(o)) if o.ok() => {
            let text = text_of(&o);
            if !text.contains("No local changes to save") {
                return Err(trf!("更改已经储藏，但认不出是哪一个储藏，没有继续。请在「储藏」标签里应用它\n{text}", "The changes were stashed, but it isn't clear which stash is theirs, so nothing else was done. Apply it on the “Stash” tab\n{text}"));
            }
            index_back();
            return Ok((None, text));
        }
        (sha, o) => (sha, o.map(|o| text_of(&o)).unwrap_or_else(|e| e)),
    };
    let Some(sha) = sha else {
        index_back();
        return Err(o);
    };
    if index_back() && restore_from(dir, &sha) && drop_stash(dir, &sha).is_ok() {
        return Err(trf!("没能储藏更改，文件都已放回原样（有文件可能正被别的程序占用）：\n{o}", "The changes couldn't be stashed and the files are back as they were (another program may be using one of them):\n{o}"));
    }
    Err(format!("{o}\n{}", kept_note(&sha)))
}

pub(crate) fn kept_note(sha: &str) -> String {
    trf!("你的更改没有丢：它们在储藏 {} 里，还没有放回工作区。可以在「储藏」标签里应用它", "Your changes are safe: they're in stash {} and not back in the working tree yet. You can apply it on the “Stash” tab", short(sha))
}

/// Bring back what a half-finished `git stash push` took out of the worktree. The files it did not get to still have their content.
fn restore_from(dir: &str, sha: &str) -> bool {
    let differ = |rev: &str| read(dir, &["diff", "--name-only", "--no-renames", "-z", rev]).map(|s| s.split('\0').filter(|p| !p.is_empty()).map(str::to_string).collect::<Vec<_>>());
    let back = |rev: &str, paths: &[String]| paths.is_empty() || write_ok(dir, &["restore", &format!("--source={rev}"), "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], Some(gitops::literal_nul(paths))).is_ok();
    let Ok(tracked) = differ(sha) else { return false };
    if !back(sha, &tracked) || !differ(sha).is_ok_and(|l| l.is_empty()) {
        return false;
    }
    let others = format!("{sha}^3");
    let missing = || -> Vec<String> {
        let all = read(dir, &["ls-tree", "-r", "-z", "--name-only", &others]).unwrap_or_default();
        all.split('\0').filter(|p| !p.is_empty() && gitops::safe_rel(dir, p).is_ok_and(|f| std::fs::symlink_metadata(f).is_err())).map(str::to_string).collect()
    };
    back(&others, &missing()) && missing().is_empty()
}

/// Take the stash `sha` out of the list (nothing happens when it is not in it any more).
pub(crate) fn drop_stash(dir: &str, sha: &str) -> Result<(), String> {
    for _ in 0..3 {
        let Some(n) = stash_hashes(dir).iter().position(|h| h == sha) else { return Ok(()) };
        let name = format!("stash@{{{n}}}");
        let raw = read(dir, &["log", "-g", "-1", "--format=%H %gs", &name]).unwrap_or_default();
        let out = write_ok(dir, &["stash", "drop", &name], None)?;
        // `Dropped stash@{0} (<hash>)`: git in a terminal can have moved the numbers in between; that one goes back into the list
        match out.rsplit_once('(').and_then(|(_, h)| h.split_once(')')).map(|(h, _)| h) {
            Some(h) if h != sha => {
                let msg = raw.split_once(' ').filter(|(r, _)| *r == h).map(|(_, m)| m.trim().to_string()).or_else(|| read(dir, &["log", "-1", "--format=%s", h]).ok()).unwrap_or_default();
                write_ok(dir, &["stash", "store", "-m", msg.trim(), h], None)?;
            }
            _ => return Ok(()),
        }
    }
    Err(tr!("储藏列表一直在变，没能删除这个储藏", "The list of stashes keeps changing, so this stash couldn't be dropped").into())
}

/// Put the changes of a stash back and take it out of the list; it stays there when they do not apply cleanly.
pub(crate) fn stash_pop(dir: &str, stash: &Stash) -> Result<(), NotRestored> {
    let failed = |text: String| NotRestored { conflict: !unmerged_files(dir).is_empty(), text: format!("{text}\n{}", kept_note(&stash.sha)) };
    let o = exec(dir, &["stash", "apply", &stash.sha], &Opts::default()).map_err(failed)?;
    if !o.ok() {
        return Err(failed(text_of(&o)));
    }
    if !stash.removed.is_empty() {
        let _ = write_ok(dir, &["rm", "--cached", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"], Some(gitops::literal_nul(&stash.removed)));
    }
    let lock = stash_lock(dir);
    let _g = lock.lock().unwrap();
    // (the changes are back: a stash too many is no failure)
    let _ = drop_stash(dir, &stash.sha);
    Ok(())
}

/// The message of an operation that failed, after its stash was put back (or not: then it says where the changes are).
pub(crate) fn failed_with(dir: &str, text: String, stash: &Option<Stash>) -> String {
    match stash.as_ref().map(|s| stash_pop(dir, s)) {
        Some(Err(e)) => format!("{text}\n{}", e.text),
        _ => text,
    }
}

/// A checkout that is checked and ready: nothing has changed in the directory yet.
pub enum Prepared {
    /// Nothing to run (already on the branch, or the branch was only created).
    Done(CheckoutOutcome),
    Run(Box<RunPlan>),
}

pub struct RunPlan {
    args: Vec<String>,
    end: Option<String>,
    target: String,
    ff: Option<FastForwardOffer>,
    strategy: String,
}

pub fn checkout(dir: &str, req: &CheckoutRequest) -> Result<CheckoutOutcome, String> {
    match prepare_checkout(dir, req)? {
        Prepared::Done(o) => Ok(o),
        Prepared::Run(p) => run_checkout(dir, *p),
    }
}

/// Everything that can be refused is refused here, before the services of the directory are stopped.
pub fn prepare_checkout(dir: &str, req: &CheckoutRequest) -> Result<Prepared, String> {
    if let Some(why) = gitops::busy_refusal(dir, tr!("切换分支或签出", "switch branches or check out")) {
        return Err(why);
    }
    // (a name to create is judged by `check_name`)
    let target = if req.kind == "create" { req.target.trim().to_string() } else { safe_ref(&req.target)? };
    let strategy = req.strategy.as_str();
    if !matches!(strategy, "normal" | "smart" | "force") {
        return Err(trf!("未知的签出方式：{strategy}", "Unknown checkout mode: {strategy}"));
    }
    let list = git::list_worktrees(dir).unwrap_or_default();
    let me = norm_path(dir);
    let elsewhere = |b: &str| list.iter().filter(|w| !w.bare && !w.prunable).find(|w| w.branch.as_deref() == Some(b) && norm_path(&w.path) != me).map(|w| (w.path.clone(), dir_label(&w.path, list.first().map(|x| x.path.as_str()).unwrap_or(dir))));
    let taken = |b: &str| -> Result<(), String> {
        if let Some((path, label)) = elsewhere(b) {
            return Err(trf!("分支 {b} 已在 {label} 中使用（{}），同一个分支不能同时在两个目录签出。", "Branch {b} is in use in {label} ({}); a branch can't be checked out in two folders at once.", crate::paths::native_path(&path)));
        }
        Ok(())
    };
    let cur = current_branch(dir);
    let mut ff = None;
    // the git command and the branch name the directory ends up on
    let (mut args, end): (Vec<String>, Option<String>) = match req.kind.as_str() {
        "local" => {
            if !local_exists(dir, &target) {
                return Err(trf!("分支 {target} 不存在", "Branch {target} does not exist"));
            }
            if cur.as_deref() == Some(target.as_str()) {
                return Ok(Prepared::Done(CheckoutOutcome { status: "ok".into(), branch: cur, unchanged: true, ..Default::default() }));
            }
            taken(&target)?;
            (vec!["switch".into(), target.clone()], Some(target.clone()))
        }
        "remote" => {
            if !remote_ref_exists(dir, &target) {
                return Err(trf!("远程分支 {target} 不存在", "The remote branch {target} does not exist"));
            }
            let remotes = remotes_of(dir);
            let rem = remotes.iter().filter(|r| target.starts_with(&format!("{r}/"))).max_by_key(|r| r.len()).ok_or_else(|| trf!("{target} 不是远程分支", "{target} is not a remote branch"))?;
            let local = target[rem.len() + 1..].to_string();
            if local_exists(dir, &local) {
                if cur.as_deref() == Some(local.as_str()) {
                    return Ok(Prepared::Done(CheckoutOutcome { status: "ok".into(), branch: cur, unchanged: true, ..Default::default() }));
                }
                taken(&local)?;
                let (a, b) = ahead_behind(dir, &local, &target);
                if a == 0 && b > 0 {
                    ff = Some(FastForwardOffer { remote_ref: target.clone(), behind: b });
                }
                (vec!["switch".into(), local.clone()], Some(local))
            } else {
                (vec!["switch".into(), "--track".into(), target.clone()], Some(local))
            }
        }
        "ref" => {
            if commit_of(dir, &target).is_none() {
                return Err(trf!("找不到“{target}”：它不是分支、标签或提交", "Couldn't find “{target}”: it's not a branch, tag or commit"));
            }
            (vec!["switch".into(), "--detach".into(), target.clone()], None)
        }
        "create" => {
            let c = check_name(dir, &target)?;
            if !c.valid {
                return Err(c.error.unwrap_or_default());
            }
            if c.exists && !req.overwrite {
                return Err(trf!("已经有名为 {target} 的分支，请换一个名字，或勾选「覆盖已有分支」", "A branch named {target} already exists; pick another name, or check “Overwrite the existing branch”"));
            }
            if let Some(u) = &c.used_in {
                return Err(trf!("分支 {target} 已在 {} 中使用（{}），不能覆盖它。", "Branch {target} is in use in {} ({}) and can't be overwritten.", u.label, u.path));
            }
            let base = safe_ref(req.base.as_deref().unwrap_or("HEAD"))?;
            if commit_of(dir, &base).is_none() {
                return Err(trf!("基准 {base} 不存在", "The base {base} does not exist"));
            }
            // (its own name on the remote: a push must not go to the branch it only started from)
            let no_track = git::tracks_other_branch(dir, &target, &base).then(|| "--no-track".to_string());
            if !req.checkout {
                let mut a = vec!["branch".to_string()];
                a.extend(no_track);
                if req.overwrite {
                    a.push("-f".into());
                }
                a.extend([target.clone(), base]);
                let refs: Vec<&str> = a.iter().map(String::as_str).collect();
                write_ok(dir, &refs, None)?;
                return Ok(Prepared::Done(CheckoutOutcome { status: "ok".into(), branch: cur, unchanged: true, ..Default::default() }));
            }
            let mut a = vec!["switch".to_string()];
            a.extend(no_track);
            a.extend([if req.overwrite { "-C".into() } else { "-c".into() }, target.clone(), base]);
            (a, Some(target.clone()))
        }
        other => return Err(trf!("未知的签出对象：{other}", "Unknown checkout target: {other}")),
    };
    if strategy == "force" {
        args.insert(1, "-f".into());
    }
    Ok(Prepared::Run(Box::new(RunPlan { args, end, target, ff, strategy: req.strategy.clone() })))
}

pub fn run_checkout(dir: &str, plan: RunPlan) -> Result<CheckoutOutcome, String> {
    let RunPlan { args, end, target, ff, strategy } = plan;
    let strategy = strategy.as_str();
    let from = short_label(dir);
    let to = end.clone().unwrap_or_else(|| target.clone());
    let run = |a: &[String]| -> Result<Output, String> {
        let refs: Vec<&str> = a.iter().map(String::as_str).collect();
        exec(dir, &refs, &Opts::default())
    };
    let lock = gitops::dir_lock(dir);
    let _g = lock.lock().unwrap();
    let mut stash = None;
    if strategy == "smart" && !dirty_lines(dir).is_empty() {
        stash = stash_push(dir, &trf!("Kovra 智能签出 {from} → {to}", "Kovra smart checkout {from} → {to}"))?;
    }
    let o = run(&args)?;
    if !o.ok() {
        // back to how it was: the changes return to the files
        let text = failed_with(dir, text_of(&o), &stash);
        if strategy == "normal" && is_overwrite_error(&text) {
            return Ok(CheckoutOutcome { status: "would_overwrite".into(), files: overwritten_files(&text), output: text, ..Default::default() });
        }
        return Err(text);
    }
    let mut out = CheckoutOutcome { status: "ok".into(), branch: current_branch(dir), detached: current_branch(dir).is_none(), output: text_of(&o), stashed: stash.is_some(), ff, ..Default::default() };
    if let Some(s) = &stash
        && let Err(e) = stash_pop(dir, s)
    {
        out.stash_conflict = e.conflict;
        out.stash_kept = true;
        out.stash_sha = Some(s.sha.clone());
        out.output = format!("{}\n{}", out.output, e.text).trim().to_string();
    }
    Ok(out)
}

// ---------------------------------------------------------------------------------------------
// rename, delete, restore
// ---------------------------------------------------------------------------------------------

/// `git branch -m`; `true` when the branch has an upstream (it keeps its name there).
pub fn rename(dir: &str, old: &str, new: &str) -> Result<bool, String> {
    let old = safe_ref(old)?;
    let new = new.trim();
    if !local_exists(dir, &old) {
        return Err(trf!("分支 {old} 不存在", "Branch {old} does not exist"));
    }
    let c = check_name(dir, new)?;
    if !c.valid {
        return Err(c.error.unwrap_or_default());
    }
    if c.exists {
        return Err(trf!("已经有名为 {new} 的分支", "A branch named {new} already exists"));
    }
    let up = read(dir, &["for-each-ref", "--format=%(upstream:short)", &format!("refs/heads/{old}")]).unwrap_or_default().trim().to_string();
    write_ok(dir, &["branch", "-m", &old, new], None)?;
    Ok(!up.is_empty())
}

#[derive(Debug, Clone, Serialize)]
pub struct DeleteOutcome {
    /// `ok` or `unmerged` (nothing was deleted: `-d` refused; ask, then delete with `force`).
    pub status: String,
    /// The commit the branch pointed at (for 恢复).
    pub sha: String,
    /// `origin/x` when the branch tracked a remote branch that still exists.
    pub remote: Option<String>,
    /// Commits of the branch that are not in the current branch.
    pub unmerged: u32,
    /// What it was compared with.
    pub base: String,
}

pub fn delete_local(dir: &str, name: &str, force: bool) -> Result<DeleteOutcome, String> {
    let name = safe_ref(name)?;
    if !local_exists(dir, &name) {
        return Err(trf!("分支 {name} 不存在", "Branch {name} does not exist"));
    }
    if current_branch(dir).as_deref() == Some(name.as_str()) {
        return Err(tr!("不能删除当前所在的分支，请先签出别的分支", "Can't delete the current branch; check out another one first").into());
    }
    let list = git::list_worktrees(dir).unwrap_or_default();
    if let Some(w) = list.iter().find(|w| w.branch.as_deref() == Some(name.as_str())) {
        return Err(trf!("分支 {name} 正在 {} 中使用，不能删除", "Branch {name} is in use in {} and can't be deleted", crate::paths::native_path(&w.path)));
    }
    let sha = read(dir, &["rev-parse", &format!("refs/heads/{name}")])?.trim().to_string();
    let up = read(dir, &["for-each-ref", "--format=%(upstream:short)", &format!("refs/heads/{name}")]).unwrap_or_default().trim().to_string();
    let remote = Some(up).filter(|u| !u.is_empty() && remote_ref_exists(dir, u));
    let base = short_label(dir);
    let o = exec(dir, &["branch", if force { "-D" } else { "-d" }, &name], &Opts::default())?;
    if o.ok() {
        return Ok(DeleteOutcome { status: "ok".into(), sha, remote, unmerged: 0, base });
    }
    let text = text_of(&o);
    if !force && text.contains("not fully merged") {
        let unmerged = count(dir, &format!("HEAD..{sha}"));
        return Ok(DeleteOutcome { status: "unmerged".into(), sha, remote, unmerged, base });
    }
    Err(text)
}

pub fn restore(dir: &str, name: &str, sha: &str) -> Result<(), String> {
    let c = check_name(dir, name)?;
    if !c.valid {
        return Err(c.error.unwrap_or_default());
    }
    if c.exists {
        return Err(trf!("分支 {name} 已经存在，不能恢复", "Branch {name} already exists and can't be restored"));
    }
    if !(7..=64).contains(&sha.len()) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(tr!("不是有效的提交哈希", "Not a valid commit hash").into());
    }
    write_ok(dir, &["branch", name.trim(), sha], None).map(|_| ())
}

pub(crate) fn known_remote(dir: &str, remote: &str) -> Result<String, String> {
    let r = remote.trim();
    if remotes_of(dir).iter().any(|x| x == r) { Ok(r.to_string()) } else { Err(trf!("没有名为 {r} 的远程仓库", "No remote named {r}")) }
}

/// `git push <remote> --delete <branch>`
pub fn delete_remote(dir: &str, remote: &str, branch: &str, op: Option<Arc<Op>>, progress: Option<Progress>) -> Result<SyncResult, String> {
    let remote = known_remote(dir, remote)?;
    let branch = safe_ref(branch)?;
    let o = exec(dir, &["push", &remote, "--delete", &branch], &Opts { op, progress, network: true, ..Default::default() })?;
    Ok(sync_of(&o, &format!("git push {remote} --delete {branch}")))
}

pub(crate) fn sync_of(o: &Output, command: &str) -> SyncResult {
    let text = text_of(o);
    SyncResult { ok: o.ok(), cancelled: o.cancelled, auth: !o.ok() && gitops::is_auth_error(&text), output: text, set_upstream: false, command: command.to_string(), fetched: None }
}

/// Fast-forward the local branch `name` (not the current one) to its upstream: `git fetch <remote> <b>:<b>`.
pub fn update_other_branch(dir: &str, name: &str, op: Option<Arc<Op>>, progress: Option<Progress>) -> Result<SyncResult, String> {
    let name = safe_ref(name)?;
    if !local_exists(dir, &name) {
        return Err(trf!("分支 {name} 不存在", "Branch {name} does not exist"));
    }
    if current_branch(dir).as_deref() == Some(name.as_str()) {
        return Err(tr!("当前分支请用「更新项目」", "Use “Update Project” for the current branch").into());
    }
    let remote = read(dir, &["config", "--get", &format!("branch.{name}.remote")]).unwrap_or_default().trim().to_string();
    let merge = read(dir, &["config", "--get", &format!("branch.{name}.merge")]).unwrap_or_default().trim().to_string();
    let theirs = merge.strip_prefix("refs/heads/").unwrap_or("").to_string();
    if remote.is_empty() || remote == "." || theirs.is_empty() {
        return Err(trf!("分支 {name} 没有上游，无法更新", "Branch {name} has no upstream and can't be updated"));
    }
    let remote = known_remote(dir, &remote)?;
    let spec = format!("{theirs}:{name}");
    let o = exec(dir, &["fetch", "--progress", &remote, &spec], &Opts { op, progress, network: true, ..Default::default() })?;
    Ok(sync_of(&o, &format!("git fetch {remote} {spec}")))
}

// ---------------------------------------------------------------------------------------------
// update project, merge, rebase
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct UpdateOutcome {
    pub sync: SyncResult,
    /// `merge`, `rebase` or `ff`.
    pub method: String,
    pub stashed: bool,
    /// Restoring the stash hit conflicts (the stash is still there).
    pub stash_conflict: bool,
    /// The update stopped on conflicts (`merge` / `rebase` in progress); the stash, if any, waits.
    pub conflicts: bool,
    /// The changes are still in the stash, for whatever reason: conflicts of the update or of the stash, or git could not put them back
    /// (`stash_sha` names it).
    pub stash_kept: bool,
    pub stash_sha: Option<String>,
    pub commits: u32,
    pub files: u32,
    pub up_to_date: bool,
}

/// What an update needs: a branch with an upstream and no merge / rebase in the way. Returns the flag of `git pull` and the branch.
pub fn check_update(dir: &str, method: &str) -> Result<(&'static str, String), String> {
    let flag = match method {
        "merge" => "--no-rebase",
        "rebase" => "--rebase",
        "ff" => "--ff-only",
        other => return Err(trf!("未知的更新方式：{other}", "Unknown update method: {other}")),
    };
    let Some(branch) = current_branch(dir) else { return Err(tr!("现在不在任何分支上（detached HEAD），不能更新", "Not on any branch (detached HEAD); can't update").into()) };
    if read(dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).is_err() {
        return Err(trf!("分支 {branch} 还没有上游，不能更新。先推送一次（会设置上游）。", "Branch {branch} has no upstream yet, so it can't be updated. Push it once first (that sets the upstream)."));
    }
    if operation_of(dir).is_some() {
        return Err(tr!("正在进行合并 / 变基 / 优选，请先继续或中止它", "A merge / rebase / cherry-pick is in progress; continue or abort it first").into());
    }
    Ok((flag, branch))
}

/// What a fetch brought for the current branch, ready to be merged.
pub(crate) struct Fetched {
    branch: Option<String>,
    /// The lines of `FETCH_HEAD` that are for the current branch, and their commits.
    lines: String,
    heads: Vec<String>,
    /// Where the branch left its upstream, as known before the fetch (the upstream can have been rewritten since).
    fork_point: Option<String>,
    output: String,
}

/// `git pull` in two halves, so that only the network half can be cancelled: killing git while it writes the files leaves a half-written
/// worktree and an `index.lock` that nobody removes. This half changes no file, no index and no local branch; `Err`: it failed or was
/// cancelled.
pub(crate) fn pull_fetch(dir: &str, method: &str, opts: &Opts) -> Result<Result<Fetched, Output>, String> {
    let branch = current_branch(dir);
    let fork_point = if method == "rebase" {
        let up = read(dir, &["rev-parse", "--symbolic-full-name", "@{u}"]).unwrap_or_default();
        read(dir, &["merge-base", "--fork-point", up.trim(), "HEAD"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    } else {
        None
    };
    let o = exec(dir, &["fetch", "--progress"], opts)?;
    if !o.ok() {
        return Ok(Err(o));
    }
    let file = read(dir, &["rev-parse", "--path-format=absolute", "--git-path", "FETCH_HEAD"])?;
    let all = std::fs::read(file.trim()).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    let lines: String = all.split_inclusive('\n').filter(|l| !l.contains("\tnot-for-merge\t")).collect();
    let heads = lines.lines().filter_map(|l| l.split('\t').next()).map(str::to_string).filter(|h| !h.is_empty()).collect();
    // (cancelled just after git had finished: nothing has been merged yet, so it still counts)
    if opts.op.as_ref().is_some_and(|op| op.is_cancelled()) {
        return Ok(Err(Output { cancelled: true, ..o }));
    }
    Ok(Ok(Fetched { branch, lines, heads, fork_point, output: text_of(&o) }))
}

/// The other half: merge, rebase or fast-forward like `git pull <flag>` does after its fetch.
pub(crate) fn pull_integrate(dir: &str, method: &str, f: Fetched) -> Result<Output, String> {
    let refused = |why: String| Output { code: Some(1), stdout: vec![], stderr: format!("{}\n{why}", f.output).trim().to_string(), cancelled: false };
    if f.branch != current_branch(dir) {
        return Ok(refused(tr!("更新的过程中切换了分支，没有合并取回的提交。请再更新一次", "The branch was switched during the update, so the fetched commits weren't merged. Update again").into()));
    }
    if f.heads.is_empty() {
        return Ok(refused(match &f.branch {
            Some(b) => trf!("没有取到分支 {b} 的上游：它还没有上游，或者远程上的那个分支已经被删除", "Nothing was fetched for the upstream of {b}: it has no upstream, or the branch was deleted on the remote"),
            None => tr!("现在不在任何分支上（detached HEAD），不能更新", "Not on any branch (detached HEAD); can't update").into(),
        }));
    }
    if method == "rebase" && f.heads.len() > 1 {
        return Ok(refused(tr!("这个分支有多个上游，不能变基到多个分支上", "This branch has several upstreams, and it can't be rebased onto more than one").into()));
    }
    let config = |k: &str| read(dir, &["config", "--get", k]).unwrap_or_default().trim().to_lowercase();
    let is_ancestor = crate::gitlogops::is_ancestor;
    let mut args: Vec<String> = vec![];
    if method == "rebase" && !is_ancestor(dir, "HEAD", &f.heads[0]) {
        let onto = f.heads[0].clone();
        // commits the upstream had when the branch left it and has thrown away since are not the user's
        let from = f.fork_point.filter(|p| !is_ancestor(dir, p, &onto)).unwrap_or_else(|| onto.clone());
        args.extend(["rebase".into(), "--onto".into(), onto, from]);
    } else {
        args.extend(["merge".into(), "--no-edit".into()]);
        match (method, config("pull.ff").as_str()) {
            ("merge", "false") => args.push("--no-ff".into()),
            // (choosing to merge overrides a `pull.ff=only`)
            ("merge", "true" | "only") => args.push("--ff".into()),
            ("merge", _) => {}
            _ => args.push("--ff-only".into()),
        }
        if method == "merge" {
            // the message names the branch and the remote, not the bare hash
            let m = exec(dir, &["fmt-merge-msg"], &Opts { stdin: Some(f.lines.clone().into_bytes()), read: true, ..Default::default() })?;
            if m.ok() && !m.out().trim().is_empty() {
                args.extend(["-m".into(), m.out().trim_end().to_string()]);
            }
        }
        args.extend(f.heads.iter().cloned());
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let mut o = exec(dir, &refs, &Opts { env: vec![("GIT_REFLOG_ACTION".into(), "pull".into())], ..Default::default() })?;
    if o.ok() && config("submodule.recurse") == "true" {
        let s = exec(dir, &["submodule", "update", "--recursive", if method == "rebase" { "--rebase" } else { "--merge" }], &Opts { network: true, ..Default::default() })?;
        o = Output { stdout: [o.stdout, s.stdout].concat(), stderr: format!("{}\n{}", o.stderr, s.stderr).trim().to_string(), ..s };
    }
    if !f.output.is_empty() {
        o.stdout = format!("{}\n{}", f.output, o.out()).into_bytes();
    }
    Ok(o)
}

/// Fetch the upstream and bring the current branch up to it: merge, rebase or fast-forward only. Local changes are stashed and restored.
/// `op` can be cancelled until the fetch is done; until then nothing in the directory has changed.
pub fn update_project(dir: &str, method: &str, op: Option<Arc<Op>>, progress: Option<Progress>) -> Result<UpdateOutcome, String> {
    let (flag, _) = check_update(dir, method)?;
    let command = format!("git pull {flag}");
    let mut out = UpdateOutcome { sync: SyncResult { ok: false, cancelled: false, auth: false, output: String::new(), set_upstream: false, command: command.clone(), fetched: None }, method: method.to_string(), stashed: false, stash_conflict: false, conflicts: false, stash_kept: false, stash_sha: None, commits: 0, files: 0, up_to_date: false };
    let fetched = match pull_fetch(dir, method, &Opts { op, progress, network: true, ..Default::default() })? {
        Ok(f) => f,
        Err(o) => {
            out.sync = sync_of(&o, &command);
            return Ok(out);
        }
    };
    let lock = gitops::dir_lock(dir);
    let _g = lock.lock().unwrap();
    // (the fetch can take a while: the state of the directory is looked at again)
    let (_, branch) = check_update(dir, method)?;
    let old = head_of(dir);
    let mut stash = None;
    if method != "ff" && !dirty_lines(dir).is_empty() {
        stash = stash_push(dir, &trf!("Kovra 更新项目 {branch}", "Kovra update project {branch}"))?;
    }
    out.stashed = stash.is_some();
    let o = match pull_integrate(dir, method, fetched) {
        Ok(o) => o,
        Err(e) => return Err(failed_with(dir, e, &stash)),
    };
    let text = text_of(&o);
    out.sync = sync_of(&o, &command);
    if !o.ok() && (operation_of(dir).is_some() || text.contains("CONFLICT")) {
        out.conflicts = true;
        out.stash_kept = stash.is_some();
        out.stash_sha = stash.map(|s| s.sha);
        return Ok(out);
    }
    if let Some(s) = &stash {
        match stash_pop(dir, s) {
            // (after a failure: as if nothing had been stashed)
            Ok(()) => out.stashed = o.ok(),
            Err(e) => {
                out.stash_conflict = e.conflict;
                out.stash_kept = true;
                out.stash_sha = Some(s.sha.clone());
                out.sync.output = format!("{}\n{}", out.sync.output, e.text).trim().to_string();
            }
        }
    }
    if !o.ok() {
        return Ok(out);
    }
    out.up_to_date = text.contains("Already up to date") || text.contains("Already up-to-date");
    if let Some(old) = old {
        out.commits = count(dir, &format!("{old}..@{{u}}"));
        out.files = read(dir, &["diff", "--name-only", &format!("{old}...@{{u}}")]).map(|s| s.lines().filter(|l| !l.trim().is_empty()).count() as u32).unwrap_or(0);
    }
    Ok(out)
}

#[derive(Debug, Clone, Deserialize)]
pub struct IntegrateRequest {
    /// `merge` (merge `target` into the current branch), `rebase` (the current branch onto `target`), `ff` (`merge --ff-only`) or
    /// `checkout_rebase` (switch to `target`, rebase it onto `base`).
    pub kind: String,
    pub target: String,
    #[serde(default)]
    pub base: Option<String>,
    /// Stash local changes first and restore them afterwards.
    #[serde(default)]
    pub smart: bool,
    /// The options of the merge dialog (`merge` only): `--no-ff`, `--ff-only`, `--squash`, `--no-commit`, `-m <message>`.
    #[serde(default)]
    pub no_ff: bool,
    #[serde(default)]
    pub ff_only: bool,
    #[serde(default)]
    pub squash: bool,
    #[serde(default)]
    pub no_commit: bool,
    #[serde(default)]
    pub message: Option<String>,
    /// The options of the rebase dialog (`rebase` only): `git rebase --onto <target> <upstream>`, `--rebase-merges`, `--keep-empty`.
    #[serde(default)]
    pub upstream: Option<String>,
    #[serde(default)]
    pub rebase_merges: bool,
    #[serde(default)]
    pub keep_empty: bool,
}

impl IntegrateRequest {
    pub fn simple(kind: &str, target: &str) -> Self {
        IntegrateRequest { kind: kind.into(), target: target.into(), base: None, smart: false, no_ff: false, ff_only: false, squash: false, no_commit: false, message: None, upstream: None, rebase_merges: false, keep_empty: false }
    }
}

/// Why the options of a merge cannot be combined (`None`: they can).
pub fn merge_options_problem(r: &IntegrateRequest) -> Option<&'static str> {
    if r.ff_only && r.no_ff {
        return Some(tr!("--ff-only 和 --no-ff 互相矛盾", "--ff-only and --no-ff contradict each other"));
    }
    if r.ff_only && r.squash {
        return Some(tr!("--ff-only 和 --squash 不能同时使用（压缩合并不会快进）", "--ff-only and --squash can't be used together (a squash merge never fast-forwards)"));
    }
    if r.squash && r.no_ff {
        return Some(tr!("--squash 和 --no-ff 不能同时使用", "--squash and --no-ff can't be used together"));
    }
    if r.squash && r.message.as_deref().is_some_and(|m| !m.trim().is_empty()) {
        return Some(tr!("--squash 不会创建提交，自定义消息用不上（去提交页写）", "--squash makes no commit, so there's no use for a message (write it on the commit tab)"));
    }
    if r.ff_only && r.message.as_deref().is_some_and(|m| !m.trim().is_empty()) {
        return Some(tr!("--ff-only 不会创建合并提交，自定义消息用不上", "--ff-only makes no merge commit, so there's no use for a message"));
    }
    None
}

/// The arguments of `git merge` for the options (the target is last).
pub fn merge_args(r: &IntegrateRequest, target: &str) -> Vec<String> {
    let mut a: Vec<String> = vec!["merge".into()];
    for (on, f) in [(r.no_ff, "--no-ff"), (r.ff_only, "--ff-only"), (r.squash, "--squash"), (r.no_commit, "--no-commit")] {
        if on {
            a.push(f.into());
        }
    }
    match r.message.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) if !r.squash && !r.ff_only => {
            a.push("-m".into());
            a.push(m.into());
        }
        _ => {
            if !r.squash {
                a.push("--no-edit".into());
            }
        }
    }
    a.push(target.into());
    a
}

/// The arguments of `git rebase` for the options of the rebase dialog.
pub fn rebase_args(r: &IntegrateRequest, target: &str) -> Vec<String> {
    let mut a: Vec<String> = vec!["rebase".into()];
    if r.rebase_merges {
        a.push("--rebase-merges".into());
    }
    if r.keep_empty {
        a.push("--keep-empty".into());
    }
    if let Some(u) = r.upstream.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
        a.push("--onto".into());
        a.push(target.into());
        a.push(u.into());
    } else {
        a.push(target.into());
    }
    a
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct IntegrateOutcome {
    /// `ok`, `conflict` (merge / rebase in progress), or `would_overwrite` (local changes are in the way: nothing happened).
    pub status: String,
    pub files: Vec<String>,
    pub output: String,
    pub stashed: bool,
    /// Putting the stash back hit conflicts of its own.
    pub stash_conflict: bool,
    /// The changes are still in the stash, for whatever reason: the operation waits for the user, or git could not put them back
    /// (`stash_sha` names it).
    pub stash_kept: bool,
    pub stash_sha: Option<String>,
    /// The branch the directory is on afterwards.
    pub branch: Option<String>,
    /// `--squash` / `--no-commit`: the result waits in the worktree for a commit (the message git prepared is in `message`).
    pub pending_commit: bool,
    pub message: Option<String>,
}

/// The checks that need no change; the services are stopped only after they passed.
pub fn check_integrate(dir: &str, req: &IntegrateRequest) -> Result<String, String> {
    let target = safe_ref(&req.target)?;
    if commit_of(dir, &target).is_none() {
        return Err(trf!("找不到“{target}”：它不是分支、标签或提交", "Couldn't find “{target}”: it's not a branch, tag or commit"));
    }
    if operation_of(dir).is_some() {
        return Err(tr!("正在进行合并 / 变基 / 优选，请先继续或中止它", "A merge / rebase / cherry-pick is in progress; continue or abort it first").into());
    }
    if !matches!(req.kind.as_str(), "merge" | "ff" | "rebase" | "checkout_rebase") {
        return Err(trf!("未知的操作：{}", "Unknown operation: {}", req.kind));
    }
    if req.kind == "merge"
        && let Some(p) = merge_options_problem(req)
    {
        return Err(p.into());
    }
    if let Some(u) = req.upstream.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
        if req.kind != "rebase" {
            return Err(tr!("起点（upstream）只用于变基", "A starting point (upstream) is only for rebasing").into());
        }
        let u = safe_ref(u)?;
        if commit_of(dir, &u).is_none() {
            return Err(trf!("找不到“{u}”：它不是分支、标签或提交", "Couldn't find “{u}”: it's not a branch, tag or commit"));
        }
    }
    if req.kind != "checkout_rebase" && current_branch(dir).is_none() {
        return Err(tr!("现在不在任何分支上（detached HEAD），不能合并或变基", "Not on any branch (detached HEAD); can't merge or rebase").into());
    }
    if req.kind == "checkout_rebase" {
        safe_ref(req.base.as_deref().ok_or(tr!("缺少变基的目标分支", "The branch to rebase onto is missing"))?)?;
        if !local_exists(dir, &target) {
            return Err(trf!("分支 {target} 不存在", "Branch {target} does not exist"));
        }
        let list = git::list_worktrees(dir).unwrap_or_default();
        let me = norm_path(dir);
        if list.iter().any(|w| !w.bare && !w.prunable && w.branch.as_deref() == Some(target.as_str()) && norm_path(&w.path) != me) {
            return Err(trf!("分支 {target} 已在另一个目录中使用，不能在这里签出", "Branch {target} is in use in another folder and can't be checked out here"));
        }
    }
    Ok(target)
}

pub fn integrate(dir: &str, req: &IntegrateRequest) -> Result<IntegrateOutcome, String> {
    let target = check_integrate(dir, req)?;
    let cur = current_branch(dir);
    let from = short_label(dir);
    let lock = gitops::dir_lock(dir);
    let _g = lock.lock().unwrap();
    let head = head_of(dir);
    if req.kind == "checkout_rebase" && !req.smart && cur.as_deref() != Some(target.as_str()) && read(dir, &["config", "--get", "--type=bool", "rebase.autoStash"]).unwrap_or_default().trim() != "true" {
        // the switch could take the changes along, the rebase after it would refuse them
        let files = tracked_changes(dir);
        if !files.is_empty() {
            return Ok(IntegrateOutcome { status: "would_overwrite".into(), files, output: tr!("有未提交的更改，变基需要干净的工作区", "There are uncommitted changes, and a rebase needs a clean working tree").into(), ..Default::default() });
        }
    }
    let mut stash = None;
    if req.smart && !dirty_lines(dir).is_empty() {
        stash = stash_push(dir, &trf!("Kovra 智能{} {from}", "Kovra smart {} {from}", if req.kind.contains("rebase") { tr!("变基", "rebase") } else { tr!("合并", "merge") }))?;
    }
    // what runs: (command words), the files named if git refuses
    let mut outputs: Vec<String> = vec![];
    let mut cmds: Vec<Vec<String>> = vec![];
    match req.kind.as_str() {
        "merge" => cmds.push(merge_args(req, &target)),
        "ff" => cmds.push(vec!["merge".into(), "--ff-only".into(), target.clone()]),
        "rebase" => cmds.push(rebase_args(req, &target)),
        "checkout_rebase" => {
            let base = safe_ref(req.base.as_deref().unwrap_or(""))?;
            if cur.as_deref() != Some(target.as_str()) {
                cmds.push(vec!["switch".into(), target.clone()]);
            }
            cmds.push(vec!["rebase".into(), base]);
        }
        other => return Err(trf!("未知的操作：{other}", "Unknown operation: {other}")),
    }
    let mut result = IntegrateOutcome { status: "ok".into(), stashed: stash.is_some(), ..Default::default() };
    for (i, c) in cmds.iter().enumerate() {
        let refs: Vec<&str> = c.iter().map(String::as_str).collect();
        let o = exec(dir, &refs, &Opts::default())?;
        let text = text_of(&o);
        outputs.push(text.clone());
        if o.ok() {
            continue;
        }
        let in_progress = operation_of(dir).is_some();
        if in_progress || text.contains("CONFLICT") {
            result.status = "conflict".into();
            result.stash_kept = stash.is_some();
            result.stash_sha = stash.map(|s| s.sha);
            result.output = outputs.join("\n");
            result.branch = current_branch(dir);
            return Ok(result);
        }
        if i > 0 {
            // the rebase was refused after the switch: back to where the user was
            let back: Vec<&str> = match (&cur, &head) {
                (Some(b), _) => vec!["switch", b],
                (None, Some(h)) => vec!["switch", "--detach", h],
                _ => vec![],
            };
            if !back.is_empty() {
                let _ = exec(dir, &back, &Opts::default());
            }
        }
        let text = failed_with(dir, text, &stash);
        if !req.smart && is_overwrite_error(&text) {
            let mut files = overwritten_files(&text);
            if files.is_empty() {
                files = dirty_paths(&dirty_lines(dir));
            }
            return Ok(IntegrateOutcome { status: "would_overwrite".into(), files, output: text, ..Default::default() });
        }
        return Err(text);
    }
    result.output = outputs.join("\n").trim().to_string();
    result.branch = current_branch(dir);
    // (`--no-commit` does not hold back a fast-forward: the branch has moved and there is nothing to commit)
    let waits = req.squash || req.no_commit && operation_of(dir).as_deref() == Some("merge");
    if req.kind == "merge" && waits && !result.output.contains("Already up to date") {
        // the result waits for a commit: with `--no-commit` the merge is in progress (the state bar), with `--squash` only the message is left
        result.pending_commit = true;
        let msg = git_dir(dir).and_then(|g| std::fs::read_to_string(g.join(if req.squash { "SQUASH_MSG" } else { "MERGE_MSG" })).ok());
        result.message = msg.map(|m| m.lines().filter(|l| !l.starts_with('#')).collect::<Vec<_>>().join("\n").trim().to_string()).filter(|m| !m.is_empty());
    }
    if let Some(s) = &stash
        && let Err(e) = stash_pop(dir, s)
    {
        result.stash_conflict = e.conflict;
        result.stash_kept = true;
        result.stash_sha = Some(s.sha.clone());
        result.output = format!("{}\n{}", result.output, e.text).trim().to_string();
    }
    Ok(result)
}

// ---------------------------------------------------------------------------------------------
// merge / rebase in progress
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OpDetail {
    /// `merge`, `rebase` or `cherry-pick`.
    pub kind: String,
    /// The branch merged in, the base of the rebase, or the commit picked.
    pub target: Option<String>,
    /// The branch the operation is on (the one being rebased; the current one for a merge).
    pub branch: Option<String>,
    pub step: u32,
    pub total: u32,
    /// `MERGE_MSG`, to prefill the commit message of a merge.
    pub message: Option<String>,
    /// The commit a rebase, cherry-pick or revert is applying right now (`abc1234 subject`): the "theirs" side of its conflicts.
    pub applying: Option<String>,
    /// A rebase waiting for the user in the middle (`edit` / `break`).
    pub stop: Option<gitops::StopInfo>,
    /// The rebase holds local changes it set aside (`--autostash`); git puts them back when it ends.
    pub autostash: bool,
}

/// `'x'` of `Merge branch 'x' into y`.
pub fn merged_name(msg_first_line: &str) -> Option<String> {
    let a = msg_first_line.find('\'')?;
    let b = msg_first_line[a + 1..].find('\'')?;
    Some(msg_first_line[a + 1..a + 1 + b].to_string()).filter(|s| !s.is_empty())
}

fn git_dir(dir: &str) -> Option<PathBuf> {
    read(dir, &["rev-parse", "--absolute-git-dir"]).ok().map(|s| PathBuf::from(s.trim()))
}

fn name_of(dir: &str, sha: &str) -> String {
    // a branch that points at the commit (local ones first); the symbolic `origin/HEAD` says nothing
    let names = read(dir, &["for-each-ref", &format!("--points-at={sha}"), "--format=%(refname:short)", "refs/heads", "refs/remotes"]).unwrap_or_default();
    names.lines().map(str::trim).find(|n| !n.is_empty() && !n.ends_with("/HEAD") && *n != "origin").map(str::to_string).unwrap_or_else(|| short(sha))
}

/// `abc1234 subject` of the commit a rebase / cherry-pick / revert is applying (`rev` is `REBASE_HEAD`, `CHERRY_PICK_HEAD` or `REVERT_HEAD`).
fn applying_of(dir: &str, rev: &str) -> Option<String> {
    read(dir, &["log", "-1", "--format=%h %s", rev]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

pub fn op_detail(dir: &str, kind: &str) -> Option<OpDetail> {
    let gd = git_dir(dir)?;
    let file = |p: &str| std::fs::read_to_string(gd.join(p)).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    match kind {
        "merge" => {
            let msg = std::fs::read_to_string(gd.join("MERGE_MSG")).ok();
            let first = msg.as_deref().map(|m| m.lines().next().unwrap_or("")).unwrap_or("");
            // `Merge branch 'x' of <url>` is what a pull writes: the branch is the remote one
            let by_hash = file("MERGE_HEAD").map(|h| name_of(dir, &h));
            let target = if first.contains("' of ") { by_hash } else { merged_name(first).or(by_hash) };
            Some(OpDetail { kind: kind.into(), target, branch: current_branch(dir), step: 0, total: 0, message: msg.map(|m| m.trim_end().to_string()).filter(|m| !m.is_empty()), applying: None, stop: None, autostash: false })
        }
        "rebase" => {
            let (d, step, total) = if gd.join("rebase-merge").exists() { ("rebase-merge", "msgnum", "end") } else { ("rebase-apply", "next", "last") };
            let num = |n: &str| file(&format!("{d}/{n}")).and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
            let target = file(&format!("{d}/onto")).map(|h| name_of(dir, &h));
            let branch = file(&format!("{d}/head-name")).map(|h| h.strip_prefix("refs/heads/").unwrap_or(&h).to_string()).filter(|h| h != "detached HEAD");
            Some(OpDetail { kind: kind.into(), target, branch, step: num(step), total: num(total), message: None, applying: applying_of(dir, "REBASE_HEAD"), stop: gitops::rebase_stop(dir), autostash: autostash_of(dir).is_some() })
        }
        "cherry-pick" => Some(OpDetail { kind: kind.into(), target: file("CHERRY_PICK_HEAD").map(|h| short(&h)), branch: current_branch(dir), step: 0, total: 0, message: None, applying: applying_of(dir, "CHERRY_PICK_HEAD"), stop: None, autostash: false }),
        "revert" => Some(OpDetail { kind: kind.into(), target: file("REVERT_HEAD").map(|h| short(&h)), branch: current_branch(dir), step: 0, total: 0, message: None, applying: applying_of(dir, "REVERT_HEAD"), stop: None, autostash: false }),
        "am" => {
            let num = |n: &str| file(&format!("rebase-apply/{n}")).and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
            Some(OpDetail { kind: kind.into(), target: None, branch: current_branch(dir), step: num("next"), total: num("last"), message: None, applying: am_subject(&gd), stop: None, autostash: false })
        }
        _ => None,
    }
}

/// The subject of the patch `git am` is applying (the `Subject:` line of its `rebase-apply/info` or the first line of `final-commit`).
fn am_subject(gd: &std::path::Path) -> Option<String> {
    let t = std::fs::read_to_string(gd.join("rebase-apply/final-commit")).ok()?;
    t.lines().next().map(|l| l.trim().to_string()).filter(|l| !l.is_empty())
}

/// How many commits `a..b` has.
pub fn range_count(dir: &str, a: &str, b: &str) -> Result<u32, String> {
    let a = safe_ref(a)?;
    let b = safe_ref(b)?;
    let n = read(dir, &["rev-list", "--count", &format!("{a}..{b}")]).map_err(|_| trf!("找不到 {a} 或 {b}", "Couldn't find {a} or {b}"))?;
    Ok(n.trim().parse().unwrap_or(0))
}

/// Files with unresolved conflicts.
pub fn unmerged_files(dir: &str) -> Vec<String> {
    read(dir, &["diff", "--name-only", "--diff-filter=U"]).unwrap_or_default().lines().map(str::to_string).filter(|l| !l.trim().is_empty()).collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct AbortOutcome {
    /// `merge`, `rebase`, `cherry-pick`, `revert` or `am`: what was given up.
    pub kind: String,
    /// The local changes a rebase had set aside (`--autostash`) could not be put back: they are in the stash list (`stash_sha` names them).
    pub stash_kept: bool,
    pub stash_sha: Option<String>,
    /// Putting them back left conflicts in files.
    pub stash_conflict: bool,
}

/// `merge --abort`, `rebase --abort` or `cherry-pick --abort`, whichever is in progress.
pub fn abort_operation(dir: &str) -> Result<AbortOutcome, String> {
    let Some(kind) = operation_of(dir) else { return Err(tr!("没有正在进行的合并 / 变基 / 优选", "No merge / rebase / cherry-pick in progress").into()) };
    let held = autostash_of(dir);
    let o = exec(dir, &[kind.as_str(), "--abort"], &Opts::default())?;
    if !o.ok() {
        return Err(o.text());
    }
    crate::gitrebase::cleanup(dir);
    let stash_sha = autostash_left(dir, held, &text_of(&o));
    Ok(AbortOutcome { kind, stash_kept: stash_sha.is_some(), stash_conflict: stash_sha.is_some() && !unmerged_files(dir).is_empty(), stash_sha })
}

#[derive(Debug, Clone, Serialize)]
pub struct ContinueOutcome {
    /// `ok`, `conflict` (the next commit conflicts too), `unresolved` (there are still conflicted files), `dirty` (a rebase that waits at an
    /// `edit` has changes in the worktree: nothing was done, `files` are the changed ones) or `stopped` (the rebase went on and stopped
    /// at the next `edit` / `break`; `stop` says where).
    pub status: String,
    pub files: Vec<String>,
    pub output: String,
    pub stop: Option<gitops::StopInfo>,
    /// The rebase is over, and the local changes it had set aside (`--autostash`) could not be put back: they are in the stash list
    /// (`stash_sha` names them).
    pub stash_kept: bool,
    pub stash_sha: Option<String>,
    /// Putting them back left conflicts in files.
    pub stash_conflict: bool,
}

impl ContinueOutcome {
    fn new(status: &str, files: Vec<String>, output: String) -> Self {
        ContinueOutcome { status: status.into(), files, stash_kept: false, stash_sha: None, stash_conflict: false, output, stop: None }
    }
}

/// The local changes a rebase had set aside, when they are in the stash list now that it is over: they did not go back into the files.
/// (git says so too, but the words differ from version to version.) `held`: `autostash_of` before the last command; a rebase that was
/// started and ended by one command names them in its `output` (`Created autostash: <short hash>`).
pub(crate) fn autostash_left(dir: &str, held: Option<String>, output: &str) -> Option<String> {
    let made = || output.split("Created autostash: ").nth(1).and_then(|t| t.split_whitespace().next()).and_then(|h| commit_of(dir, h));
    held.or_else(made).filter(|h| stash_hashes(dir).contains(h))
}

/// The commit with the local changes that the rebase in progress has set aside. It has the same hash in the stash list, if it ends up there.
pub(crate) fn autostash_of(dir: &str) -> Option<String> {
    let gd = git_dir(dir)?;
    ["rebase-merge/autostash", "rebase-apply/autostash"].iter().find_map(|f| std::fs::read_to_string(gd.join(f)).ok()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// `rebase --continue` / `cherry-pick --continue`. A merge is finished with a commit (the commit panel).
pub fn check_continue(dir: &str) -> Result<String, String> {
    let Some(kind) = operation_of(dir) else { return Err(tr!("没有正在进行的合并 / 变基 / 优选", "No merge / rebase / cherry-pick in progress").into()) };
    if kind == "merge" {
        return Err(tr!("合并要在「提交」标签里提交（消息已预先填好）", "Commit the merge on the “Commit” tab (the message is filled in)").into());
    }
    Ok(kind)
}

/// `rebase --skip` / `cherry-pick --skip` / `revert --skip`: give up the commit the operation stopped at and go on.
pub fn check_skip(dir: &str) -> Result<String, String> {
    match operation_of(dir).as_deref() {
        Some(k @ ("rebase" | "cherry-pick" | "revert" | "am")) => Ok(k.to_string()),
        Some(_) => Err(tr!("合并不能跳过，只能提交或中止", "A merge can't be skipped, only committed or aborted").into()),
        None => Err(tr!("没有正在进行的变基 / 优选 / 还原", "No rebase / cherry-pick / revert in progress").into()),
    }
}

pub fn skip_operation(dir: &str) -> Result<ContinueOutcome, String> {
    let kind = check_skip(dir)?;
    let held = autostash_of(dir);
    let o = exec(dir, &[kind.as_str(), "--skip"], &Opts::default())?;
    let text = text_of(&o);
    if o.ok() {
        if let Some(stop) = gitops::rebase_stop(dir) {
            return Ok(ContinueOutcome { stop: Some(stop), ..ContinueOutcome::new("stopped", vec![], text) });
        }
        crate::gitrebase::cleanup(dir);
        let stash_sha = autostash_left(dir, held, &text);
        return Ok(ContinueOutcome { stash_kept: stash_sha.is_some(), stash_conflict: stash_sha.is_some() && !unmerged_files(dir).is_empty(), stash_sha, ..ContinueOutcome::new("ok", vec![], text) });
    }
    if operation_of(dir).is_some() && (text.contains("CONFLICT") || !unmerged_files(dir).is_empty()) {
        return Ok(ContinueOutcome::new("conflict", unmerged_files(dir), text));
    }
    Err(text)
}

/// Tracked files that differ from HEAD (staged or not): what `rebase --continue` refuses to go on with.
pub fn tracked_changes(dir: &str) -> Vec<String> {
    let out = read(dir, &["status", "--porcelain=v1", "-z", "--untracked-files=no"]).unwrap_or_default();
    let mut it = out.split('\0');
    let mut changed = Vec::new();
    while let Some(r) = it.next() {
        if r.as_bytes().get(0..2).is_some_and(|xy| xy.contains(&b'R') || xy.contains(&b'C')) {
            let _ = it.next();
        }
        if r.len() > 3 && r.is_char_boundary(3) {
            changed.push(r[3..].to_string());
        }
    }
    changed
}

/// How a rebase that waits at an `edit` goes on when the worktree has changes: `fold` amends them into the commit it stopped at.
pub fn continue_operation(dir: &str) -> Result<ContinueOutcome, String> {
    continue_with(dir, false)
}

pub fn continue_with(dir: &str, fold: bool) -> Result<ContinueOutcome, String> {
    let kind = check_continue(dir)?;
    let files = unmerged_files(dir);
    if !files.is_empty() {
        return Ok(ContinueOutcome::new("unresolved", files, String::new()));
    }
    let stop = gitops::rebase_stop(dir);
    if stop.is_some() {
        let changed = tracked_changes(dir);
        if !changed.is_empty() {
            if !fold {
                return Ok(ContinueOutcome::new("dirty", changed, String::new()));
            }
            identity_ok(dir)?;
            write_ok(dir, &["add", "-u"], None)?;
            write_ok(dir, &["commit", "--amend", "--no-edit", "--no-verify", "--allow-empty", "--cleanup=verbatim"], None)?;
        }
    }
    let held = autostash_of(dir);
    let o = exec(dir, &[kind.as_str(), "--continue"], &Opts::default())?;
    let text = text_of(&o);
    if o.ok() {
        if let Some(stop) = gitops::rebase_stop(dir) {
            return Ok(ContinueOutcome { stop: Some(stop), ..ContinueOutcome::new("stopped", vec![], text) });
        }
        crate::gitrebase::cleanup(dir);
        let stash_sha = autostash_left(dir, held, &text);
        return Ok(ContinueOutcome { stash_kept: stash_sha.is_some(), stash_conflict: stash_sha.is_some() && !unmerged_files(dir).is_empty(), stash_sha, ..ContinueOutcome::new("ok", vec![], text) });
    }
    if operation_of(dir).is_some() && (text.contains("CONFLICT") || !unmerged_files(dir).is_empty()) {
        return Ok(ContinueOutcome::new("conflict", unmerged_files(dir), text));
    }
    Err(text)
}

// ---------------------------------------------------------------------------------------------
// push
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct PushPreview {
    pub branch: String,
    pub upstream: Option<String>,
    pub remotes: Vec<String>,
    pub remote: String,
    pub target: String,
    /// The target branch does not exist on the remote yet.
    pub new_branch: bool,
    pub commits: Vec<GitCommit>,
    pub total: u32,
    pub protected: bool,
    /// Commits the remote branch has that this one has not.
    pub behind: u32,
}

const LOG_FMT: &str = "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1e";

pub(crate) fn log_of(dir: &str, args: &[&str]) -> Vec<GitCommit> {
    let mut a = vec!["log", "--no-color", LOG_FMT, "--max-count", "300"];
    a.extend_from_slice(args);
    read(dir, &a).map(|s| gitlog::parse_log(&s)).unwrap_or_default()
}

/// The local branch a push is about: the one asked for, else the current one.
fn push_branch(dir: &str, branch: Option<&str>) -> Result<String, String> {
    match branch.map(str::trim).filter(|b| !b.is_empty()) {
        Some(b) => {
            let b = safe_ref(b)?;
            if local_exists(dir, &b) { Ok(b) } else { Err(trf!("分支 {b} 不存在", "Branch {b} does not exist")) }
        }
        None => current_branch(dir).ok_or_else(|| tr!("现在不在任何分支上（detached HEAD），不能推送", "Not on any branch (detached HEAD); can't push").to_string()),
    }
}

pub fn push_preview(dir: &str, branch: Option<&str>, remote: Option<&str>, target: Option<&str>) -> Result<PushPreview, String> {
    push_preview_upto(dir, branch, remote, target, None)
}

/// A commit `upto` of the branch that is pushed instead of its tip (`git push <remote> <hash>:refs/heads/<target>`).
pub fn push_upto(dir: &str, branch: &str, upto: &str) -> Result<String, String> {
    if !gitlog::valid_hash(upto) {
        return Err(tr!("不是有效的提交哈希", "Not a valid commit hash").into());
    }
    let Some(full) = commit_of(dir, upto) else { return Err(tr!("找不到这个提交", "Commit not found").into()) };
    let tip = commit_of(dir, &format!("refs/heads/{branch}")).ok_or_else(|| trf!("分支 {branch} 不存在", "Branch {branch} does not exist"))?;
    let o = exec(dir, &["merge-base", "--is-ancestor", &full, &tip], &Opts { read: true, ..Default::default() })?;
    if o.code != Some(0) {
        return Err(trf!("这个提交不在分支 {branch} 上，不能只推送到它", "This commit isn't on branch {branch}, so you can't push up to it"));
    }
    Ok(full)
}

pub fn push_preview_upto(dir: &str, branch: Option<&str>, remote: Option<&str>, target: Option<&str>, upto: Option<&str>) -> Result<PushPreview, String> {
    let branch = push_branch(dir, branch)?;
    let tip = match upto.map(str::trim).filter(|u| !u.is_empty()) {
        Some(u) => push_upto(dir, &branch, u)?,
        None => branch.clone(),
    };
    let remotes = remotes_of(dir);
    if remotes.is_empty() {
        return Err(tr!("这个仓库没有配置远程仓库，不能推送", "This repository has no remote; can't push").into());
    }
    let upstream = read(dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", &format!("{branch}@{{u}}")]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let cfg = |k: &str| read(dir, &["config", "--get", &format!("branch.{branch}.{k}")]).unwrap_or_default().trim().to_string();
    let up_remote = Some(cfg("remote")).filter(|r| remotes.contains(r));
    let remote = match remote.map(str::trim).filter(|r| !r.is_empty()) {
        Some(r) => known_remote(dir, r)?,
        None => up_remote.clone().or_else(|| remotes.iter().find(|r| *r == "origin").cloned()).unwrap_or_else(|| remotes[0].clone()),
    };
    let target = match target.map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => safe_ref(t)?,
        None => {
            let m = cfg("merge");
            if up_remote.as_deref() == Some(remote.as_str()) && m.starts_with("refs/heads/") { m["refs/heads/".len()..].to_string() } else { branch.clone() }
        }
    };
    let rref = format!("{remote}/{target}");
    let exists = remote_ref_exists(dir, &rref);
    let (commits, total, behind) = if exists {
        let range = format!("{rref}..{tip}");
        (log_of(dir, &[&range, "--"]), count(dir, &range), count(dir, &format!("{branch}..{rref}")))
    } else {
        let not = format!("--remotes={remote}");
        let c = log_of(dir, &[&tip, "--not", &not, "--"]);
        let n = read(dir, &["rev-list", "--count", &tip, "--not", &not]).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(c.len() as u32);
        (c, n, 0)
    };
    Ok(PushPreview { protected: is_protected(&target) || is_protected(&branch), branch, upstream, remotes, remote, target, new_branch: !exists, commits, total, behind })
}

#[derive(Debug, Clone, Deserialize)]
pub struct PushRequest {
    /// The local branch to push; absent: the current one.
    #[serde(default)]
    pub branch: Option<String>,
    pub remote: String,
    pub target: String,
    #[serde(default)]
    pub set_upstream: bool,
    #[serde(default)]
    pub tags: bool,
    #[serde(default)]
    pub force_lease: bool,
    /// Push only up to this commit of the branch.
    #[serde(default)]
    pub commit: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Rejected {
    /// `behind` (the remote has commits this branch lacks) or `stale` (a forced push was refused because the remote has commits that were
    /// never part of this branch, fetched or not).
    pub kind: String,
    /// New commits on the remote branch, when they could be fetched and counted.
    pub behind: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PushOutcome {
    pub sync: SyncResult,
    pub rejected: Option<Rejected>,
}

pub fn push(dir: &str, req: &PushRequest, op: Option<Arc<Op>>, progress: Option<Progress>) -> Result<PushOutcome, String> {
    if let Some(why) = gitops::busy_refusal(dir, tr!("推送", "push")) {
        return Err(why);
    }
    let branch = push_branch(dir, req.branch.as_deref())?;
    let remote = known_remote(dir, &req.remote)?;
    let target = req.target.trim().to_string();
    let c = check_name(dir, &target)?;
    if !c.valid {
        return Err(c.error.unwrap_or_default());
    }
    if req.force_lease && (is_protected(&target) || is_protected(&branch)) {
        return Err(trf!("受保护的分支（{}）不能强制推送", "Protected branches ({}) can't be force pushed", PROTECTED.join(" / ")));
    }
    let upto = match req.commit.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
        Some(u) => Some(push_upto(dir, &branch, u)?),
        None => None,
    };
    let source = upto.clone().unwrap_or_else(|| branch.clone());
    let dest = format!("{source}:refs/heads/{target}");
    // (the lease alone protects only until the next fetch; as a setting, because older versions of git do not know the option)
    let mut args = if req.force_lease { vec!["-c", "push.useForceIfIncludes=true", "push", "--progress"] } else { vec!["push", "--progress"] };
    let mut command = String::from("git push");
    // (a commit is not a branch: there is no upstream to set for it)
    for (on, flag) in [(req.set_upstream && upto.is_none(), "-u"), (req.tags, "--follow-tags"), (req.force_lease, "--force-with-lease")] {
        if on {
            args.push(flag);
            command.push(' ');
            command.push_str(flag);
        }
    }
    args.extend([remote.as_str(), dest.as_str()]);
    command.push_str(&format!(" {remote} {}:{target}", if upto.is_some() { short(&source) } else { branch.clone() }));
    let o = exec(dir, &args, &Opts { op: op.clone(), progress: progress.clone(), network: true, ..Default::default() })?;
    let sync = {
        let mut s = sync_of(&o, &command);
        s.set_upstream = o.ok() && req.set_upstream && upto.is_none();
        s
    };
    let mut rejected = None;
    if !o.ok() && !o.cancelled && sync.output.contains("[rejected]") {
        let low = sync.output.to_lowercase();
        let kind = if low.contains("stale info") || low.contains("remote ref updated since checkout") { "stale" } else { "behind" };
        // how many commits are new there: fetch the branch (the remote-tracking ref follows) and count
        let fetched = exec(dir, &["fetch", &remote, &target], &Opts { op, progress, network: true, ..Default::default() }).map(|f| f.ok()).unwrap_or(false);
        let behind = fetched.then(|| count(dir, &format!("{branch}..{remote}/{target}")));
        rejected = Some(Rejected { kind: kind.into(), behind });
    }
    Ok(PushOutcome { sync, rejected })
}

// ---------------------------------------------------------------------------------------------
// compare
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct CompareResult {
    /// What the current side is called (branch name or short hash).
    pub cur: String,
    pub x: String,
    /// The commit the files are compared from (`HEAD...x`: where the two sides parted); `None` when that is `cur` itself.
    pub base: Option<String>,
    /// Commits of `x` that the current branch lacks.
    pub only_x: Vec<GitCommit>,
    pub count_x: u32,
    pub only_cur: Vec<GitCommit>,
    pub count_cur: u32,
    pub files: Vec<GitFile>,
    pub total_files: usize,
    pub truncated: bool,
}

pub(crate) fn files_of(dir: &str, range: &[&str]) -> Result<(Vec<GitFile>, usize, bool), String> {
    files_of_paths(dir, range, &[])
}

/// `files_of`, limited to some paths (literal).
pub(crate) fn files_of_paths(dir: &str, range: &[&str], paths: &[String]) -> Result<(Vec<GitFile>, usize, bool), String> {
    let mut a = vec!["diff", "--no-color", "-M"];
    a.extend_from_slice(range);
    let mut st = a.clone();
    st.insert(2, "--name-status");
    let mut ns = a.clone();
    ns.insert(2, "--numstat");
    st.push("--");
    ns.push("--");
    let lit: Vec<String> = paths.iter().map(|p| format!(":(literal){p}")).collect();
    st.extend(lit.iter().map(String::as_str));
    ns.extend(lit.iter().map(String::as_str));
    let mut files = gitlog::parse_name_status(&read(dir, &st)?);
    let counts = gitlog::parse_numstat(&read(dir, &ns)?);
    let total = files.len();
    if counts.len() == files.len() {
        for (f, (x, y)) in files.iter_mut().zip(counts) {
            f.added = x;
            f.removed = y;
        }
    }
    let truncated = files.len() > gitlog::MAX_FILES;
    files.truncate(gitlog::MAX_FILES);
    Ok((files, total, truncated))
}

/// `x` against HEAD: the commits each side has alone and the files `HEAD...x` changes.
pub fn compare(dir: &str, x: &str) -> Result<CompareResult, String> {
    let x = safe_ref(x)?;
    if commit_of(dir, &x).is_none() {
        return Err(trf!("找不到“{x}”", "Couldn't find “{x}”"));
    }
    let only_x_range = format!("HEAD..{x}");
    let only_cur_range = format!("{x}..HEAD");
    let (files, total_files, truncated) = files_of(dir, &[&format!("HEAD...{x}")])?;
    Ok(CompareResult {
        cur: short_label(dir),
        base: read(dir, &["merge-base", "HEAD", &x]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        only_x: log_of(dir, &[&only_x_range, "--"]),
        count_x: count(dir, &only_x_range),
        only_cur: log_of(dir, &[&only_cur_range, "--"]),
        count_cur: count(dir, &only_cur_range),
        x,
        files,
        total_files,
        truncated,
    })
}

/// Two commits against each other: what each has alone, and the files between them (`a` is the older / left side).
pub fn compare_commits(dir: &str, a: &str, b: &str) -> Result<CompareResult, String> {
    let (a, b) = (safe_ref(a)?, safe_ref(b)?);
    let (Some(ca), Some(cb)) = (commit_of(dir, &a), commit_of(dir, &b)) else { return Err(tr!("找不到所选的提交", "The selected commits can't be found").into()) };
    let (only_x, only_cur) = (format!("{ca}..{cb}"), format!("{cb}..{ca}"));
    let (files, total_files, truncated) = files_of(dir, &[&ca, &cb])?;
    Ok(CompareResult { cur: short(&ca), x: short(&cb), base: None, only_x: log_of(dir, &[&only_x, "--"]), count_x: count(dir, &only_x), only_cur: log_of(dir, &[&only_cur, "--"]), count_cur: count(dir, &only_cur), files, total_files, truncated })
}

/// The files changed between two revisions (`from` `None`: the empty tree, for a root commit).
pub fn rev_files(dir: &str, from: Option<&str>, to: &str) -> Result<(Vec<GitFile>, usize, bool), String> {
    const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    let to = safe_ref(to)?;
    if commit_of(dir, &to).is_none() {
        return Err(trf!("找不到“{to}”", "Couldn't find “{to}”"));
    }
    let from = match from {
        Some(f) => {
            let f = safe_ref(f)?;
            if commit_of(dir, &f).is_none() {
                return Err(trf!("找不到“{f}”", "Couldn't find “{f}”"));
            }
            f
        }
        None => EMPTY_TREE.to_string(),
    };
    files_of(dir, &[&from, &to])
}

/// `x` against the worktree (tracked files).
pub fn compare_worktree_paths(dir: &str, x: &str, paths: &[String]) -> Result<(Vec<GitFile>, usize, bool), String> {
    let x = safe_ref(x)?;
    if commit_of(dir, &x).is_none() {
        return Err(trf!("找不到“{x}”", "Couldn't find “{x}”"));
    }
    for p in paths {
        gitops::safe_rel(dir, p)?;
    }
    files_of_paths(dir, &[&x], paths)
}

pub fn compare_worktree(dir: &str, x: &str) -> Result<(Vec<GitFile>, usize, bool), String> {
    let x = safe_ref(x)?;
    if commit_of(dir, &x).is_none() {
        return Err(trf!("找不到“{x}”", "Couldn't find “{x}”"));
    }
    files_of(dir, &[&x])
}

#[cfg(test)]
mod tests;
