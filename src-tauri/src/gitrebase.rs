//! The Git module: interactive rebase from the log ("从这里开始交互式变基").
//!
//! How it runs without an editor : the real `git rebase -i` does the work, so a conflict leaves an ordinary
//! rebase in progress (state bar, merge tool, 继续 / 跳过 / 中止) — but git never asks anybody for anything:
//! - the todo list is Kovra's own file; `GIT_SEQUENCE_EDITOR` is `cp '<file>'`, which copies it over the list git generated (a command
//!   made of `sh` and `cp` only, both of which Git for Windows brings, no helper exe, no quoting of the editor of the user);
//! - `reword` and `squash` are written as `pick` / `fixup` followed by `exec … git commit --amend --cleanup=verbatim -F <file>` with the
//!   message in a file of Kovra (only when the pick happened: after a skipped or dropped one HEAD is somebody else's commit): no message editor opens (it would be `GIT_EDITOR`, which is `:` anyway) and `commit.cleanup`,
//!   `core.commentChar`, `#` lines and line endings of a message cannot change what is written;
//! - `rebase.autoSquash`, `rebase.updateRefs`, `rebase.missingCommitsCheck` are switched off for this one command.

use crate::gitbranch::{current_branch, head_of, short, IntegrateOutcome};
use crate::gitlogops::{ctx_of, facts_one, full_hash};
use crate::gitops::{self, exec, identity_ok, operation_of, read, Op, Opts};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;

/// Commits an interactive rebase may list.
pub const MAX_COMMITS: usize = 200;

#[derive(Debug, Clone, Serialize)]
pub struct RebaseCommit {
    pub hash: String,
    pub short: String,
    pub subject: String,
    /// The whole message (without the final line break).
    pub message: String,
    pub author: String,
    pub email: String,
    pub time: i64,
    /// It can be reached from the upstream (rewriting it needs a force push afterwards).
    pub pushed: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct RebasePlan {
    pub branch: Option<String>,
    pub head: String,
    pub upstream: Option<String>,
    /// The parent of the first commit (`None`: it is a root commit and the rebase runs with `--root`).
    pub base: Option<String>,
    /// From the chosen commit up to HEAD, oldest first (the order of the todo list of git).
    pub commits: Vec<RebaseCommit>,
    pub pushed: u32,
    /// Tracked or untracked changes: they are stashed (`--autostash`) and restored.
    pub dirty: bool,
    /// The commits are rebased onto this instead of staying where they are (the rebase dialog with 交互式 ticked).
    pub onto: Option<String>,
}

const RS: char = '\u{1e}';
const US: char = '\u{1f}';

/// The commits of an interactive rebase that starts at `hash`: the checks and the list.
pub fn plan(dir: &str, hash: &str) -> Result<RebasePlan, String> {
    let h = full_hash(dir, hash)?;
    if let Some(op) = operation_of(dir) {
        return Err(trf!("正在进行{}，请先继续或中止它", "A {} is in progress; continue or abort it first", crate::gitlogops::op_name(&op)));
    }
    let Some(head) = head_of(dir) else { return Err(tr!("这个仓库还没有提交", "This repository has no commits yet").into()) };
    let c = ctx_of(dir);
    let f = facts_one(dir, &c, &h);
    if !f.on_head {
        return Err(tr!("这个提交不在当前分支上，不能从它开始变基", "This commit isn't on the current branch, so a rebase can't start from it").into());
    }
    if f.merge {
        return Err(tr!("这个提交是合并提交，交互式变基不能改写合并", "This is a merge commit, and an interactive rebase can't rewrite merges").into());
    }
    if f.merge_above {
        return Err(tr!("这个提交和 HEAD 之间有合并提交，交互式变基不能改写合并", "There's a merge commit between this commit and HEAD, and an interactive rebase can't rewrite merges").into());
    }
    let n = f.above + 1;
    if n as usize > MAX_COMMITS {
        return Err(trf!("从这里到 HEAD 有 {n} 个提交，一次最多 {MAX_COMMITS} 个", "There are {n} commits from here to HEAD; at most {MAX_COMMITS} at once"));
    }
    let parents = crate::gitlogops::parents_of(dir, &h);
    let range = if parents.is_empty() { "HEAD".to_string() } else { format!("{h}^..HEAD") };
    let fmt = format!("--format=%H{US}%an{US}%ae{US}%at{US}%B{RS}");
    let out = read(dir, &["log", "--reverse", "--no-merges", &fmt, &range])?;
    let mut commits = vec![];
    for rec in out.split(RS).filter(|r| !r.trim().is_empty()) {
        let f: Vec<&str> = rec.trim_start_matches('\n').splitn(5, US).collect();
        if f.len() < 5 {
            continue;
        }
        let message = f[4].trim_end_matches('\n').to_string();
        let hash = f[0].trim().to_string();
        let pushed = crate::gitlogops::pushed(dir, &c, &hash);
        commits.push(RebaseCommit { short: short(&hash), subject: message.lines().next().unwrap_or("").to_string(), message, author: f[1].to_string(), email: f[2].to_string(), time: f[3].parse().unwrap_or(0), hash, pushed });
    }
    if commits.len() != n as usize || commits.first().map(|c| c.hash.as_str()) != Some(h.as_str()) {
        return Err(tr!("读不到这些提交（历史里有合并提交？）", "Couldn't read these commits (is there a merge commit in the history?)").into());
    }
    let upstream = read(dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let pushed = commits.iter().filter(|c| c.pushed).count() as u32;
    let dirty = !crate::gitbranch::dirty_lines(dir).is_empty();
    Ok(RebasePlan { branch: current_branch(dir), head, upstream, base: parents.first().cloned(), commits, pushed, dirty, onto: None })
}

/// The plan of an interactive rebase of the commits `upstream..HEAD` onto `onto` (the rebase dialog).
pub fn plan_range(dir: &str, upstream: &str, onto: &str) -> Result<RebasePlan, String> {
    let u = crate::gitbranch::safe_ref(upstream)?;
    let o = crate::gitbranch::safe_ref(onto)?;
    if crate::gitbranch::commit_of(dir, &o).is_none() {
        return Err(trf!("找不到“{o}”：它不是分支、标签或提交", "Couldn't find “{o}”: it's not a branch, tag or commit"));
    }
    if crate::gitbranch::commit_of(dir, &u).is_none() {
        return Err(trf!("找不到“{u}”：它不是分支、标签或提交", "Couldn't find “{u}”: it's not a branch, tag or commit"));
    }
    let list = read(dir, &["rev-list", "--reverse", "--topo-order", &format!("{u}..HEAD")])?;
    let Some(first) = list.lines().next().map(str::trim).filter(|l| !l.is_empty()) else {
        return Err(trf!("{u} 到 HEAD 之间没有提交，没有什么可以变基的", "There are no commits between {u} and HEAD; nothing to rebase"));
    };
    let mut p = plan(dir, first)?;
    p.onto = Some(o);
    Ok(p)
}

#[derive(Debug, Clone, Deserialize)]
pub struct RebaseItem {
    pub hash: String,
    /// `pick`, `reword`, `edit`, `squash`, `fixup` or `drop`.
    pub action: String,
    /// `reword`: the new message. The first commit of a group that has `squash` / `fixup` after it: the message of the whole group
    /// (without it, the messages of the commit and of its `squash` commits one after the other).
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RebaseRequest {
    /// The first commit of the list (the one the dialog was opened on).
    pub hash: String,
    /// HEAD when the dialog was opened: a branch that moved since is refused.
    pub expect_head: String,
    /// In the order they are to be applied (oldest first).
    pub items: Vec<RebaseItem>,
    /// Rebase onto this commit / branch (`git rebase -i --onto <onto> <base>`).
    #[serde(default)]
    pub onto: Option<String>,
}

/// One group of the result: a `pick` / `reword` and the `squash` / `fixup` commits folded into it.
struct Group<'a> {
    head: &'a RebaseItem,
    squashed: Vec<&'a RebaseItem>,
}

fn groups(items: &[RebaseItem]) -> Result<Vec<Group<'_>>, String> {
    let mut out: Vec<Group<'_>> = vec![];
    for it in items {
        match it.action.as_str() {
            "pick" | "reword" | "edit" => out.push(Group { head: it, squashed: vec![] }),
            "squash" | "fixup" => match out.last_mut() {
                Some(g) => g.squashed.push(it),
                None => return Err(tr!("squash / fixup 不能用在第一个保留的提交上：它前面没有可以合并进去的提交", "squash / fixup can't be used on the first kept commit: there's no commit before it to fold into").into()),
            },
            "drop" => {}
            other => return Err(trf!("未知的动作：{other}", "Unknown action: {other}")),
        }
    }
    Ok(out)
}

/// The message of a group when it is written again (`None`: the message of its first commit stays as it is).
fn group_message(g: &Group<'_>, original: &dyn Fn(&str) -> String) -> Option<String> {
    if let Some(m) = &g.head.message {
        return Some(m.clone());
    }
    let squashes: Vec<&&RebaseItem> = g.squashed.iter().filter(|s| s.action == "squash").collect();
    if g.head.action == "reword" || squashes.is_empty() {
        return None;
    }
    let mut parts = vec![original(&g.head.hash)];
    parts.extend(squashes.iter().map(|s| s.message.clone().unwrap_or_else(|| original(&s.hash))));
    Some(parts.join("\n\n"))
}

/// The checks that need no change; the services are stopped only after they passed. Returns the plan the request was checked against.
pub fn check(dir: &str, req: &RebaseRequest) -> Result<RebasePlan, String> {
    let p = plan(dir, &req.hash)?;
    let expect = full_hash(dir, &req.expect_head)?;
    if expect != p.head {
        return Err(tr!("分支在你打开这个对话框之后又移动过，请关闭后重新打开", "The branch moved since you opened this dialog; close it and open it again").into());
    }
    if req.items.len() != p.commits.len() {
        return Err(tr!("提交列表和分支上的不一致，请关闭后重新打开", "The commit list no longer matches the branch; close and open it again").into());
    }
    let mut seen = std::collections::HashSet::new();
    for it in &req.items {
        if !p.commits.iter().any(|c| c.hash == it.hash) || !seen.insert(it.hash.clone()) {
            return Err(tr!("提交列表和分支上的不一致，请关闭后重新打开", "The commit list no longer matches the branch; close and open it again").into());
        }
        if let Some(m) = &it.message
            && m.contains('\0') {
                return Err(tr!("消息里不能有空字符", "The message can't contain NUL characters").into());
            }
        match it.action.as_str() {
            "reword" if it.message.as_deref().is_none_or(|m| m.trim().is_empty()) => return Err(tr!("消息不能是空的", "The message can't be empty").into()),
            "pick" | "reword" | "edit" | "squash" | "fixup" | "drop" => {}
            other => return Err(trf!("未知的动作：{other}", "Unknown action: {other}")),
        }
    }
    let gs = groups(&req.items)?;
    if gs.is_empty() {
        return Err(tr!("至少要保留一个提交（全部删除会让分支回到起点，请用「重置」）", "Keep at least one commit (dropping all of them takes the branch back to its start; use “Reset”)").into());
    }
    for g in &gs {
        if matches!(g.head.action.as_str(), "pick" | "edit") && g.squashed.is_empty() && g.head.message.is_some() {
            return Err(tr!("只有 reword 和有 squash 的提交可以改消息", "Only reword commits and commits with a squash can take a new message").into());
        }
        if let Some(m) = &g.head.message
            && m.trim().is_empty() {
                return Err(tr!("消息不能是空的", "The message can't be empty").into());
            }
        if g.squashed.iter().any(|s| s.message.is_some() && s.action == "fixup") {
            return Err(tr!("fixup 没有自己的消息", "A fixup has no message of its own").into());
        }
    }
    let same = req.items.iter().zip(&p.commits).all(|(i, c)| i.hash == c.hash && i.action == "pick");
    if let Some(o) = req.onto.as_deref() {
        let o = crate::gitbranch::safe_ref(o)?;
        if crate::gitbranch::commit_of(dir, &o).is_none() {
            return Err(trf!("找不到“{o}”：它不是分支、标签或提交", "Couldn't find “{o}”: it's not a branch, tag or commit"));
        }
    } else if same {
        return Err(tr!("没有任何更改：顺序和动作都和现在一样", "Nothing changes: the order and the actions are as they are now").into());
    }
    identity_ok(dir)?;
    Ok(p)
}

// ---------------------------------------------------------------------------------------------
// the todo list
// ---------------------------------------------------------------------------------------------

fn git_dir_of(dir: &str) -> Result<PathBuf, String> {
    let g = read(dir, &["rev-parse", "--absolute-git-dir"])?;
    Ok(PathBuf::from(g.trim()))
}

fn work_dir(dir: &str) -> Result<PathBuf, String> {
    Ok(git_dir_of(dir)?.join("kovra-rebase"))
}

/// Remove the files of a finished rebase (they stay while it waits for 继续, the `exec` lines read them).
pub fn cleanup(dir: &str) {
    if operation_of(dir).is_some() {
        return;
    }
    if let Ok(w) = work_dir(dir) {
        let _ = std::fs::remove_dir_all(w);
    }
}

/// A path as the shell of git understands it, inside single quotes.
fn sh_quote(p: &std::path::Path) -> String {
    let raw = p.to_string_lossy();
    let s = if cfg!(windows) { raw.replace('\\', "/") } else { raw.into_owned() };
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// The todo list for `req` and the message files it needs (written into `work`).
fn write_todo(req: &RebaseRequest, plan: &RebasePlan, work: &std::path::Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(work).map_err(|e| trf!("无法创建变基的临时目录：{e}", "Couldn't create the rebase's temporary folder: {e}"))?;
    let original = |h: &str| plan.commits.iter().find(|c| c.hash == h).map(|c| c.message.clone()).unwrap_or_default();
    let mut todo = String::new();
    let mut n = 0;
    for g in groups(&req.items)? {
        let subject = |h: &str| plan.commits.iter().find(|c| c.hash == h).map(|c| c.subject.replace(['\r', '\n'], " ")).unwrap_or_default();
        let verb = if g.head.action == "edit" { "edit" } else { "pick" };
        let message = group_message(&g, &original);
        // HEAD before the group: when its first commit is skipped, or dropped because the new base has it already, HEAD stays there, and
        // the commit under it must not get the message or the commits of the group
        n += 1;
        let start = sh_quote(&work.join(format!("start-{n}")));
        let hollow = sh_quote(&work.join(format!("hollow-{n}")));
        let moved = format!("test \"$(git rev-parse HEAD)\" != \"$(cat {start})\"");
        let guarded = message.is_some() || !g.squashed.is_empty();
        if guarded {
            todo.push_str(&format!("exec git rev-parse HEAD >{start}\n"));
        }
        todo.push_str(&format!("{verb} {} {}\n", g.head.hash, subject(&g.head.hash)));
        if !g.squashed.is_empty() {
            // (an empty commit in the place of the first one, for the others to be folded into)
            todo.push_str(&format!("exec {moved} || {{ git commit -q --allow-empty --no-verify --cleanup=verbatim -C {} && : >{hollow}; }}\n", g.head.hash));
        }
        for s in &g.squashed {
            todo.push_str(&format!("fixup {} {}\n", s.hash, subject(&s.hash)));
        }
        if !g.squashed.is_empty() {
            // (all of them were skipped: the place stays empty)
            todo.push_str(&format!("exec if test -e {hollow} && git diff --quiet \"$(cat {start})\" HEAD; then git reset -q --soft \"$(cat {start})\"; fi\n"));
        }
        if let Some(m) = message {
            let f = work.join(format!("message-{n}.txt"));
            let mut body = m.trim_end_matches(['\n', '\r']).to_string();
            body.push('\n');
            std::fs::write(&f, body.as_bytes()).map_err(|e| trf!("无法写入新的消息：{e}", "Couldn't write the new message: {e}"))?;
            todo.push_str(&format!("exec if {moved}; then git commit --amend --no-verify --allow-empty --cleanup=verbatim -F {}; fi\n", sh_quote(&f)));
        }
    }
    let f = work.join("todo.txt");
    std::fs::write(&f, todo.as_bytes()).map_err(|e| trf!("无法写入变基列表：{e}", "Couldn't write the rebase list: {e}"))?;
    Ok(f)
}

#[derive(Debug, Clone, Serialize)]
pub struct RebaseOutcome {
    /// `ok`, `conflict` (the rebase is in progress and files are conflicted), `edit` (it waits at an `edit` line, `stop` says where) or
    /// `stopped` (in progress for another reason).
    pub status: String,
    pub stop: Option<gitops::StopInfo>,
    pub files: Vec<String>,
    pub output: String,
    pub stashed: bool,
    /// Applying the autostash again left conflicts in files.
    pub stash_conflict: bool,
    /// The local changes are in the stash list. (While the rebase waits for the user they are not: git holds them and puts them back at
    /// the end, also after an abort.) `stash_sha` names them.
    pub stash_kept: bool,
    pub stash_sha: Option<String>,
    pub branch: Option<String>,
    /// HEAD before and after (the 撤销 goes back to `orig` when HEAD is still `head`).
    pub orig: String,
    pub head: Option<String>,
    pub before: u32,
    pub after: u32,
}

impl From<RebaseOutcome> for IntegrateOutcome {
    fn from(o: RebaseOutcome) -> Self {
        IntegrateOutcome { status: o.status, files: o.files, output: o.output, stashed: o.stashed, stash_conflict: o.stash_conflict, stash_kept: o.stash_kept, stash_sha: o.stash_sha, branch: o.branch, pending_commit: false, message: None }
    }
}

/// Run the interactive rebase. The result of a conflict is an ordinary rebase in progress. A cancelled one is never killed (see
/// `Opts::op`): git runs up to its end or its next stop, and what is still in progress then is aborted.
pub fn rebase(dir: &str, req: &RebaseRequest, op: Option<Arc<Op>>) -> Result<RebaseOutcome, String> {
    let p = check(dir, req)?;
    let lock = gitops::dir_lock(dir);
    let _g = lock.lock().unwrap();
    let work = work_dir(dir)?;
    let _ = std::fs::remove_dir_all(&work);
    let todo = write_todo(req, &p, &work)?;
    let editor = format!("cp {}", sh_quote(&todo));
    let dirty = p.dirty;
    let mut args: Vec<&str> = vec![
        "-c",
        "rebase.autoSquash=false",
        "-c",
        "rebase.updateRefs=false",
        "-c",
        "rebase.missingCommitsCheck=ignore",
        "-c",
        "rebase.instructionFormat=%s",
        "-c",
        "commit.cleanup=verbatim",
        "rebase",
        "-i",
        "--autostash",
        "--empty=drop",
        "--no-autosquash",
    ];
    let onto = match req.onto.as_deref() {
        Some(o) => Some(crate::gitbranch::safe_ref(o)?),
        None => None,
    };
    if let Some(o) = &onto {
        args.push("--onto");
        args.push(o);
    }
    match &p.base {
        Some(b) => args.push(b),
        None => args.push("--root"),
    }
    let cancelled = || op.as_ref().is_some_and(|op| op.is_cancelled());
    if cancelled() {
        cleanup(dir);
        return Err(tr!("已取消变基", "Rebase cancelled").into());
    }
    let o = exec(dir, &args, &Opts { env: vec![("GIT_SEQUENCE_EDITOR".into(), editor)], ..Default::default() })?;
    let text = o.text();
    let in_progress = operation_of(dir).is_some();
    let stash_sha = if in_progress { None } else { crate::gitbranch::autostash_left(dir, None, &text) };
    let stash_kept = stash_sha.is_some();
    let stash_conflict = stash_kept && !crate::gitbranch::unmerged_files(dir).is_empty();
    let stashed = dirty && (text.contains("autostash") || text.contains("Created autostash"));
    let result = |status: &str, files: Vec<String>| RebaseOutcome {
        status: status.into(),
        stop: if status == "edit" { gitops::rebase_stop(dir) } else { None },
        files,
        output: text.clone(),
        stashed,
        stash_conflict,
        stash_kept,
        stash_sha: stash_sha.clone(),
        branch: current_branch(dir),
        orig: p.head.clone(),
        head: head_of(dir),
        before: p.commits.len() as u32,
        after: groups(&req.items).map(|g| g.len() as u32).unwrap_or(0),
    };
    if cancelled() && in_progress {
        let held = crate::gitbranch::autostash_of(dir);
        let a = exec(dir, &["rebase", "--abort"], &Opts::default())?;
        cleanup(dir);
        let kept = !a.ok() || crate::gitbranch::autostash_left(dir, held, &a.text()).is_some();
        return Err(if kept { format!("{}\n{}", tr!("已取消变基", "Rebase cancelled"), a.text()) } else { tr!("已取消变基", "Rebase cancelled").into() });
    }
    if in_progress {
        let files = crate::gitbranch::unmerged_files(dir);
        let status = if !files.is_empty() { "conflict" } else if gitops::rebase_stop(dir).is_some() { "edit" } else { "stopped" };
        return Ok(result(status, files));
    }
    cleanup(dir);
    if !o.ok() {
        return Err(text);
    }
    Ok(result("ok", vec![]))
}

#[cfg(test)]
mod tests;
