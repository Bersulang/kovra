//! Thin wrappers over the `git` CLI: worktree listing and repo discovery.

use serde::Serialize;
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Worktree {
    pub path: String,
    pub head: Option<String>,
    /// Short branch name (`refs/heads/` stripped); `None` for detached / bare.
    pub branch: Option<String>,
    pub bare: bool,
    pub detached: bool,
    pub prunable: bool,
}

/// Parse `git worktree list --porcelain` output.
pub fn parse_porcelain(out: &str) -> Vec<Worktree> {
    let mut list: Vec<Worktree> = Vec::new();
    let mut cur: Option<Worktree> = None;
    for raw in out.lines() {
        let line = raw.trim_end_matches('\r');
        if let Some(p) = line.strip_prefix("worktree ") {
            if let Some(w) = cur.take() {
                list.push(w);
            }
            cur = Some(Worktree {
                path: p.to_string(),
                head: None,
                branch: None,
                bare: false,
                detached: false,
                prunable: false,
            });
        } else if let Some(w) = cur.as_mut() {
            if let Some(h) = line.strip_prefix("HEAD ") {
                w.head = Some(h.to_string());
            } else if let Some(b) = line.strip_prefix("branch ") {
                w.branch = Some(b.strip_prefix("refs/heads/").unwrap_or(b).to_string());
            } else if line == "bare" {
                w.bare = true;
            } else if line == "detached" {
                w.detached = true;
            } else if line == "prunable" || line.starts_with("prunable ") {
                w.prunable = true;
            }
        }
    }
    if let Some(w) = cur.take() {
        list.push(w);
    }
    list
}

pub fn git_command() -> Command {
    let mut c = Command::new("git");
    c.env("GIT_TERMINAL_PROMPT", "0");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c
}

fn run_git(dir: &Path, args: &[&str]) -> Result<String, String> {
    // (every call is written to the Git console)
    let read = matches!(args.first().copied(), Some("status" | "rev-parse" | "for-each-ref" | "ls-files" | "show-ref" | "remote" | "symbolic-ref" | "log" | "show" | "config"))
        || args.starts_with(&["worktree", "list"]);
    let out = crate::gitops::exec(&dir.to_string_lossy(), args, &crate::gitops::Opts { read, ..Default::default() })?;
    if out.ok() {
        Ok(out.out())
    } else {
        let e = out.stderr.trim().to_string();
        Err(if e.is_empty() { out.out().trim().to_string() } else { e })
    }
}

/// All worktrees of the repository containing `repo_path` (first entry is the main worktree).
pub fn list_worktrees(repo_path: &str) -> Result<Vec<Worktree>, String> {
    let dir = Path::new(repo_path);
    if !dir.is_dir() {
        return Err(trf!("目录不存在：{repo_path}", "Folder does not exist: {repo_path}"));
    }
    let out = run_git(dir, &["worktree", "list", "--porcelain"])
        .map_err(|e| trf!("读取 {repo_path} 的 worktree 列表失败：{e}", "Couldn't read the worktrees of {repo_path}: {e}"))?;
    let mut list = parse_porcelain(&out);
    // git writes every path in its resolved form (Windows 8.3 short names spelled out, macOS /var as /private/var, links
    // followed). The entry that is `repo_path` itself keeps the caller's spelling, so that it matches the path Kovra stores
    // for the repository wherever paths are compared as text.
    let me = crate::paths::dir_key(repo_path);
    if let Some(w) = list.iter_mut().find(|w| crate::paths::norm_path(&w.path) != crate::paths::norm_path(repo_path) && crate::paths::dir_key(&w.path) == me) {
        w.path = repo_path.trim_end_matches(['/', '\\']).to_string();
    }
    Ok(list)
}

/// The worktrees of the repository that are locked (`git worktree lock`), with the reason that was given ("" when there is none).
pub fn locked_worktrees(repo_path: &str) -> Result<Vec<(String, String)>, String> {
    Ok(parse_locked(&run_git(Path::new(repo_path), &["worktree", "list", "--porcelain"])?))
}

fn parse_locked(out: &str) -> Vec<(String, String)> {
    let (mut list, mut path) = (vec![], "");
    for line in out.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            path = p;
        } else if let Some(why) = line.strip_prefix("locked").filter(|r| r.is_empty() || r.starts_with(' ')) {
            list.push((path.to_string(), why.trim().to_string()));
        }
    }
    list
}

/// Top level directory of the repository containing `dir`, if any.
pub fn toplevel(dir: &Path) -> Option<String> {
    if !dir.is_dir() {
        return None;
    }
    run_git(dir, &["rev-parse", "--show-toplevel"])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

// ---------------------------------------------------------------------------------------------
// worktree operations
// ---------------------------------------------------------------------------------------------

/// Local branch names, most recently committed first.
pub fn local_branches(repo: &str) -> Result<Vec<String>, String> {
    let out = run_git(
        Path::new(repo),
        &["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"],
    )?;
    Ok(out.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
}

/// The branch a new environment is based on by default: `origin/HEAD`'s target, else `main` /
/// `master` when they exist, else the branch checked out in the main directory.
pub fn default_branch(repo: &str) -> Result<String, String> {
    let dir = Path::new(repo);
    let branches = local_branches(repo)?;
    if let Ok(s) = run_git(dir, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]) {
        let name = s.trim().strip_prefix("origin/").unwrap_or(s.trim()).to_string();
        if branches.contains(&name) {
            return Ok(name);
        }
    }
    for cand in ["main", "master"] {
        if branches.iter().any(|b| b == cand) {
            return Ok(cand.to_string());
        }
    }
    run_git(dir, &["symbolic-ref", "--short", "HEAD"])
        .map(|s| s.trim().to_string())
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| branches.into_iter().next())
        .ok_or_else(|| tr!("仓库里还没有任何分支", "The repository has no branches yet").to_string())
}

pub fn branch_exists(repo: &str, name: &str) -> bool {
    run_git(Path::new(repo), &["show-ref", "--verify", "--quiet", &format!("refs/heads/{name}")]).is_ok()
}

fn check_ref_arg(s: &str) -> Result<(), String> {
    if s.is_empty() || s.starts_with('-') || s.contains(['\0', '\n', '\r']) {
        return Err(trf!("无效的分支或引用名：{s}", "Invalid branch or reference name: {s}"));
    }
    Ok(())
}

/// Is `name` usable as a branch name?
pub fn valid_branch_name(name: &str) -> bool {
    if name.is_empty() || name.starts_with('-') || name == "HEAD" || name.chars().any(|c| c.is_control()) {
        return false;
    }
    git_command()
        .args(["check-ref-format", "--branch", name])
        .output()
        .map(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).trim() == name)
        .unwrap_or(false)
}

/// Would git make `base` the upstream of the new branch `branch` although it is another branch (`origin/main` for `feature`)? A push
/// would then be offered to that one. A remote branch of the same name is the right upstream.
pub fn tracks_other_branch(repo: &str, branch: &str, base: &str) -> bool {
    let dir = Path::new(repo);
    let full = run_git(dir, &["rev-parse", "--symbolic-full-name", "--verify", "--quiet", base]).unwrap_or_default();
    let Some(name) = full.trim().strip_prefix("refs/remotes/") else { return false };
    !run_git(dir, &["remote"]).unwrap_or_default().lines().any(|r| name == format!("{}/{branch}", r.trim()))
}

/// `git worktree add -b <branch> -- <dir> <base>`
pub fn add_worktree(repo: &str, dir: &Path, branch: &str, base: &str) -> Result<(), String> {
    check_ref_arg(branch)?;
    check_ref_arg(base)?;
    let d = dir.to_string_lossy().into_owned();
    let mut args = vec!["worktree", "add"];
    if tracks_other_branch(repo, branch, base) {
        args.push("--no-track");
    }
    args.extend(["-b", branch, "--", &d, base]);
    run_git(Path::new(repo), &args).map(|_| ())
}

/// `git worktree remove -- <dir>` (refuses when there are uncommitted changes), optionally forced.
pub fn remove_worktree(repo: &str, dir: &Path, force: bool) -> Result<(), String> {
    let d = dir.to_string_lossy().into_owned();
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push("--");
    args.push(&d);
    run_git(Path::new(repo), &args).map(|_| ())
}

/// `git branch -D` (only used to undo a branch Kovra has just created).
pub fn delete_branch(repo: &str, name: &str) -> Result<(), String> {
    check_ref_arg(name)?;
    run_git(Path::new(repo), &["branch", "-D", "--", name]).map(|_| ())
}

/// Uncommitted changes in a worktree (`git status --porcelain` lines; untracked files count, also when `status.showUntrackedFiles` is
/// off, ignored ones do not).
pub fn dirty_files(dir: &Path) -> Result<Vec<String>, String> {
    let out = run_git(dir, &["status", "--porcelain", "--untracked-files=normal"])?;
    Ok(out.lines().map(|l| l.to_string()).filter(|l| !l.trim().is_empty()).collect())
}

/// The submodules that are checked out in `dir`, relative to it (not the ones inside them).
pub fn submodules(dir: &Path) -> Result<Vec<String>, String> {
    let out = run_git(dir, &["ls-files", "--stage", "-z"])?;
    Ok(out
        .split('\0')
        .filter(|e| e.starts_with("160000 "))
        .filter_map(|e| e.split_once('\t').map(|(_, p)| p.to_string()))
        .filter(|p| dir.join(p).join(".git").exists())
        .collect())
}

/// Everything in a worktree that would be lost with its folder, one line each: uncommitted changes (as [`dirty_files`]), and what its
/// submodules hold: their own changes, stashes and the commits that were made there and are on no remote (the data of a submodule
/// belongs to the worktree and goes with it).
pub fn unsaved(dir: &Path) -> Result<Vec<String>, String> {
    let changes = |d: &Path| -> Result<Vec<String>, String> {
        let out = run_git(d, &["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"])?;
        Ok(out.lines().map(str::to_string).filter(|l| !l.trim().is_empty()).collect())
    };
    let mut out = changes(dir)?;
    let mut todo: Vec<String> = submodules(dir)?;
    while let Some(sub) = todo.pop() {
        let d = dir.join(&sub);
        out.extend(changes(&d)?.into_iter().map(|l| format!("{sub}: {l}")));
        if run_git(&d, &["stash", "list"]).is_ok_and(|l| !l.trim().is_empty()) {
            out.push(trf!("{sub}：有储藏的改动", "{sub}: has stashed changes"));
        }
        let n = commits_only_here(&d)?;
        if n > 0 {
            out.push(trf!("{sub}：有 {n} 个没有推送的提交", "{sub}: has {n} unpushed commits"));
        }
        todo.extend(submodules(&d)?.into_iter().map(|s| format!("{sub}/{s}")));
    }
    Ok(out)
}

/// How many commits were made in this repository (the log of HEAD says so) and are on no remote branch. A commit that was fetched by
/// its hash alone, as a shallow submodule does, was not made here.
fn commits_only_here(dir: &Path) -> Result<usize, String> {
    if run_git(dir, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_err() {
        return Ok(0);
    }
    let out = run_git(dir, &["log", "--format=%H", "HEAD", "--branches", "--not", "--remotes"])?;
    let only: Vec<&str> = out.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if only.is_empty() {
        return Ok(0);
    }
    let log = run_git(dir, &["log", "-g", "--format=%H %gs", "HEAD"]).unwrap_or_default();
    if log.trim().is_empty() {
        return Ok(only.len());
    }
    let moved = ["checkout:", "clone:", "reset:", "fetch"];
    Ok(log
        .lines()
        .filter_map(|l| l.split_once(' '))
        .filter(|(_, what)| !moved.iter().any(|m| what.starts_with(m)))
        .map(|(h, _)| h)
        .collect::<std::collections::HashSet<_>>()
        .into_iter()
        .filter(|h| only.contains(h))
        .count())
}

// ---------------------------------------------------------------------------------------------
// switching branches
// ---------------------------------------------------------------------------------------------

/// A branch that can be switched to.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BranchRef {
    /// `feature/x` for a local branch, `origin/feature/x` for a remote one.
    pub name: String,
    pub remote: bool,
    /// The local branch name `git switch` ends up on (the same as `name` for local branches).
    pub local_name: String,
}

/// Local branches (most recently committed first), then the remote branches that have no local
/// branch of the same name yet (switching to one creates a tracking branch).
pub fn branch_refs(dir: &Path) -> Result<Vec<BranchRef>, String> {
    let locals = local_branches(&dir.to_string_lossy())?;
    let remotes: Vec<String> = run_git(dir, &["remote"])?.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect();
    let mut out: Vec<BranchRef> =
        locals.iter().map(|b| BranchRef { name: b.clone(), remote: false, local_name: b.clone() }).collect();
    let refs = run_git(dir, &["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/remotes"])?;
    for line in refs.lines() {
        let Some(name) = line.trim().strip_prefix("refs/remotes/") else { continue };
        if name.ends_with("/HEAD") {
            continue;
        }
        let Some(remote) = remotes.iter().filter(|r| name.starts_with(&format!("{r}/"))).max_by_key(|r| r.len()) else {
            continue;
        };
        let local = &name[remote.len() + 1..];
        if local.is_empty() || locals.iter().any(|l| l == local) {
            continue;
        }
        out.push(BranchRef { name: name.to_string(), remote: true, local_name: local.to_string() });
    }
    Ok(out)
}

/// `git switch <branch>`. No stash, no `--force`, no `--discard-changes`: git refuses when changes
/// would be overwritten, and its message is returned as it is.
pub fn switch_branch(dir: &Path, branch: &str) -> Result<(), String> {
    check_ref_arg(branch)?;
    run_git(dir, &["switch", branch]).map(|_| ())
}

/// `git switch --track <remote/branch>`: creates the local tracking branch and switches to it.
pub fn switch_tracking(dir: &Path, remote_branch: &str) -> Result<(), String> {
    check_ref_arg(remote_branch)?;
    run_git(dir, &["switch", "--track", remote_branch]).map(|_| ())
}

/// `git switch -c <new> <base>`
pub fn switch_create(dir: &Path, new: &str, base: &str) -> Result<(), String> {
    check_ref_arg(new)?;
    check_ref_arg(base)?;
    let mut args = vec!["switch"];
    if tracks_other_branch(&dir.to_string_lossy(), new, base) {
        args.push("--no-track");
    }
    args.extend(["-c", new, base]);
    run_git(dir, &args).map(|_| ())
}

/// Does `name` resolve to a commit (local or remote branch)?
pub fn ref_exists(dir: &Path, name: &str) -> bool {
    if check_ref_arg(name).is_err() {
        return false;
    }
    run_git(dir, &["rev-parse", "--verify", "--quiet", "--end-of-options", &format!("{name}^{{commit}}")]).is_ok()
}

/// Ignored files and the ignored directories git reports whole (`--directory`, without the slash).
pub fn ignored_entries(dir: &Path) -> Result<(Vec<String>, Vec<String>), String> {
    let out = run_git(dir, &["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"])?;
    let (mut files, mut dirs) = (vec![], vec![]);
    for l in out.lines().map(str::trim).filter(|l| !l.is_empty()) {
        match l.strip_suffix('/') {
            Some(d) => dirs.push(d.to_string()),
            None => files.push(l.to_string()),
        }
    }
    Ok((files, dirs))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "worktree C:/code/backend\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/main\n\nworktree C:/code/backend-login\nHEAD 2222222222222222222222222222222222222222\nbranch refs/heads/feat/login\n\nworktree C:/code/backend-detached\nHEAD 3333333333333333333333333333333333333333\ndetached\n\nworktree C:/code/gone\nHEAD 4444444444444444444444444444444444444444\nbranch refs/heads/old\nprunable gitdir file points to non-existent location\n";

    #[test]
    fn parses_porcelain() {
        let l = parse_porcelain(SAMPLE);
        assert_eq!(l.len(), 4);
        assert_eq!(l[0].path, "C:/code/backend");
        assert_eq!(l[0].branch.as_deref(), Some("main"));
        assert_eq!(l[1].branch.as_deref(), Some("feat/login"));
        assert!(l[2].detached);
        assert_eq!(l[2].branch, None);
        assert!(l[3].prunable);
    }

    #[test]
    fn parses_bare_crlf_and_spaces() {
        let s = "worktree C:/my code/bare.git\r\nbare\r\n\r\nworktree C:/my code/wt\r\nHEAD abc\r\nbranch refs/heads/main\r\n";
        let l = parse_porcelain(s);
        assert_eq!(l.len(), 2);
        assert!(l[0].bare);
        assert_eq!(l[0].path, "C:/my code/bare.git");
        assert_eq!(l[1].branch.as_deref(), Some("main"));
    }

    #[test]
    fn new_files_count_as_changes_whatever_the_configuration_shows() {
        let t = tempfile::tempdir().unwrap();
        let g = |args: &[&str]| git_command().arg("-C").arg(t.path()).args(args).output().is_ok_and(|o| o.status.success());
        assert!(g(&["init", "-q"]) && g(&["config", "status.showUntrackedFiles", "no"]));
        assert!(dirty_files(t.path()).unwrap().is_empty());
        std::fs::write(t.path().join("new.txt"), "x").unwrap();
        assert_eq!(dirty_files(t.path()).unwrap(), ["?? new.txt"]);
        assert_eq!(crate::gitbranch::dirty_lines(&t.path().to_string_lossy()), ["?? new.txt"]);
    }

    #[test]
    fn locked_worktrees_are_listed_with_their_reason() {
        let out = "worktree C:/a\nHEAD 1\nbranch refs/heads/main\n\nworktree C:/b\nHEAD 2\ndetached\nlocked\n\nworktree C:/c d\nHEAD 3\nbranch refs/heads/locked\nlocked on a USB drive\n";
        assert_eq!(parse_locked(out), [("C:/b".to_string(), String::new()), ("C:/c d".to_string(), "on a USB drive".to_string())]);
    }

    #[test]
    fn empty_output() {
        assert!(parse_porcelain("").is_empty());
    }
}
