//! Tests of the stash and conflict commands, on temporary repositories.

use super::*;
use crate::git;
use crate::gitbranch::{self, op_detail};
use crate::gitops::{self, CommitRequest};
use std::path::Path;
use tempfile::TempDir;

fn g(dir: &Path, args: &[&str]) -> bool {
    git::git_command()
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=Tester", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "init.defaultBranch=main"])
        .args(args)
        .env("GIT_EDITOR", ":")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn gs(dir: &Path, args: &[&str]) -> String {
    let o = git::git_command().arg("-C").arg(dir).args(args).output().unwrap();
    String::from_utf8_lossy(&o.stdout).trim().to_string()
}

fn d(dir: &Path) -> String {
    dir.to_string_lossy().into_owned()
}

fn write(dir: &Path, file: &str, text: &str) {
    if let Some(p) = Path::new(file).parent() {
        std::fs::create_dir_all(dir.join(p)).unwrap();
    }
    std::fs::write(dir.join(file), text).unwrap();
}

fn read_file(dir: &Path, file: &str) -> String {
    std::fs::read_to_string(dir.join(file)).unwrap()
}

fn commit(dir: &Path, file: &str, text: &str, msg: &str) -> String {
    write(dir, file, text);
    assert!(g(dir, &["add", "-A"]));
    assert!(g(dir, &["commit", "-q", "-m", msg]));
    gs(dir, &["rev-parse", "HEAD"])
}

fn nine(edits: &[(usize, &str)]) -> String {
    (1..=9).map(|i| format!("{}\n", edits.iter().find(|(n, _)| *n == i).map(|(_, t)| *t).unwrap_or(&format!("l{i}")))).collect()
}

fn repo() -> TempDir {
    let t = tempfile::tempdir().unwrap();
    assert!(g(t.path(), &["init", "-q", "-b", "main"]));
    for (k, v) in [("user.name", "Tester"), ("user.email", "t@example.com"), ("core.autocrlf", "false"), ("commit.gpgsign", "false")] {
        assert!(g(t.path(), &["config", k, v]));
    }
    write(t.path(), "a.txt", &nine(&[]));
    write(t.path(), "b.txt", &nine(&[]));
    write(t.path(), "c.txt", &nine(&[]));
    assert!(g(t.path(), &["add", "-A"]));
    assert!(g(t.path(), &["commit", "-q", "-m", "init"]));
    t
}

/// a.txt modified (unstaged), b.txt modified and staged, u.txt untracked.
fn dirty() -> TempDir {
    let t = repo();
    let p = t.path();
    write(p, "a.txt", &nine(&[(3, "a-three")]));
    write(p, "b.txt", &nine(&[(5, "b-five")]));
    assert!(g(p, &["add", "b.txt"]));
    write(p, "u.txt", "untracked\n");
    t
}

fn plain() -> StashRequest {
    StashRequest { message: None, include_untracked: false, keep_index: false, paths: None }
}

fn msg(m: &str) -> StashRequest {
    StashRequest { message: Some(m.into()), ..plain() }
}

fn status_lines(dir: &Path) -> Vec<String> {
    gs(dir, &["status", "--porcelain"]).lines().map(str::to_string).collect()
}

// ---------------------------------------------------------------------------------------------
// the list
// ---------------------------------------------------------------------------------------------

#[test]
fn subjects_are_split_into_branch_message_and_default() {
    assert_eq!(parse_subject("On main: fix the thing"), (Some("main".into()), "fix the thing".into(), false));
    assert_eq!(parse_subject("WIP on feature/x: 1a2b3c4 subject line"), (Some("feature/x".into()), "subject line".into(), true));
    assert_eq!(parse_subject("On (no branch): detached work"), (None, "detached work".into(), false));
    assert_eq!(parse_subject("restored by store"), (None, "restored by store".into(), false));
    // a message with a colon of its own stays whole
    assert_eq!(parse_subject("On main: a: b"), (Some("main".into()), "a: b".into(), false));
    // a default message whose first word is not a hash
    assert_eq!(parse_subject("WIP on main: abc subject"), (Some("main".into()), "abc subject".into(), true));
}

#[test]
fn the_list_has_branch_message_base_and_the_smart_marker() {
    let t = dirty();
    let p = t.path();
    let dir = d(p);
    assert!(list(&dir).unwrap().is_empty());
    assert_eq!(count(&dir), 0);
    let head = gs(p, &["rev-parse", "HEAD"]);
    assert!(push(&dir, &StashRequest { include_untracked: true, ..msg("first") }).unwrap().created);
    write(p, "a.txt", &nine(&[(2, "again")]));
    assert!(push(&dir, &msg("Kovra 智能签出 main → dev")).unwrap().created);
    write(p, "a.txt", &nine(&[(4, "third")]));
    assert!(push(&dir, &plain()).unwrap().created);
    let l = list(&dir).unwrap();
    assert_eq!(l.len(), 3);
    assert_eq!(count(&dir), 3);
    // newest first
    assert_eq!(l[0].name, "stash@{0}");
    assert!(l[0].wip);
    assert_eq!(l[0].message, "init", "the default message is the subject of the commit it was made on");
    assert_eq!(l[0].branch.as_deref(), Some("main"));
    assert!(l[1].smart);
    assert_eq!(l[1].message, "Kovra 智能签出 main → dev");
    assert_eq!(l[2].message, "first");
    assert!(!l[2].smart);
    assert_eq!(l[2].raw, "On main: first");
    assert!(l[2].untracked_sha.is_some(), "-u makes a third parent");
    assert!(l[1].untracked_sha.is_none());
    assert!(l.iter().all(|e| e.base == head && e.sha.len() == 40 && e.time > 0));
    assert_eq!(gitops::status(&dir, false).unwrap().stash_count, 3);
}

#[test]
fn a_detached_head_has_no_branch() {
    let t = dirty();
    let p = t.path();
    assert!(g(p, &["checkout", "-q", "--detach"]));
    push(&d(p), &msg("away")).unwrap();
    let l = list(&d(p)).unwrap();
    assert_eq!(l[0].branch, None);
    assert_eq!(l[0].message, "away");
}

// ---------------------------------------------------------------------------------------------
// push
// ---------------------------------------------------------------------------------------------

#[test]
fn a_plain_stash_takes_the_tracked_changes_and_leaves_untracked_files() {
    let t = dirty();
    let p = t.path();
    let o = push(&d(p), &msg("plain")).unwrap();
    assert!(o.created && o.sha.is_some());
    assert_eq!(status_lines(p), vec!["?? u.txt"]);
    assert_eq!(read_file(p, "a.txt"), nine(&[]));
    assert_eq!(read_file(p, "b.txt"), nine(&[]));
    assert_eq!(list(&d(p)).unwrap()[0].sha, o.sha.unwrap());
}

#[test]
fn untracked_files_go_along_with_include_untracked() {
    let t = dirty();
    let p = t.path();
    push(&d(p), &StashRequest { include_untracked: true, ..msg("with untracked") }).unwrap();
    assert!(status_lines(p).is_empty());
    assert!(!p.join("u.txt").exists());
    let e = &list(&d(p)).unwrap()[0];
    let f = files(&d(p), &e.sha).unwrap();
    assert!(f.files.iter().any(|x| x.group == "untracked" && x.file.path == "u.txt"));
}

#[test]
fn keep_index_leaves_the_staged_changes_in_place() {
    let t = dirty();
    let p = t.path();
    push(&d(p), &StashRequest { keep_index: true, ..msg("keep") }).unwrap();
    // b.txt stays staged (and in the file), a.txt is back to HEAD
    assert_eq!(read_file(p, "b.txt"), nine(&[(5, "b-five")]));
    assert_eq!(read_file(p, "a.txt"), nine(&[]));
    assert_eq!(gs(p, &["diff", "--cached", "--name-only"]), "b.txt");
    assert_eq!(list(&d(p)).unwrap().len(), 1);
}

#[test]
fn only_the_named_files_are_stashed() {
    let t = dirty();
    let p = t.path();
    let o = push(&d(p), &StashRequest { paths: Some(vec!["a.txt".into()]), ..msg("only a") }).unwrap();
    assert!(o.created);
    assert_eq!(read_file(p, "a.txt"), nine(&[]));
    // b.txt keeps its staged change, u.txt is still there
    assert_eq!(read_file(p, "b.txt"), nine(&[(5, "b-five")]));
    assert_eq!(gs(p, &["diff", "--cached", "--name-only"]), "b.txt");
    assert!(p.join("u.txt").exists());
    let e = &list(&d(p)).unwrap()[0];
    let f = files(&d(p), &e.sha).unwrap();
    let tracked: Vec<_> = f.files.iter().filter(|x| x.group == "tracked").map(|x| x.file.path.as_str()).collect();
    assert_eq!(tracked, vec!["a.txt"], "the staged b.txt is not in the stash");
    assert!(f.files.iter().all(|x| x.group != "index"));
}

#[test]
fn staged_changes_of_other_files_survive_a_path_stash_exactly() {
    let t = dirty();
    let p = t.path();
    // b.txt is staged and then changed again in the file: two different versions
    write(p, "b.txt", &nine(&[(5, "b-five"), (7, "b-more")]));
    // a staged new file and a staged deletion
    write(p, "new.txt", "new\n");
    assert!(g(p, &["add", "new.txt"]));
    assert!(g(p, &["rm", "-q", "c.txt"]));
    let cached = gs(p, &["diff", "--cached"]);
    let staged_blob = gs(p, &["rev-parse", ":b.txt"]);
    push(&d(p), &StashRequest { paths: Some(vec!["a.txt".into()]), ..msg("only a") }).unwrap();
    assert_eq!(gs(p, &["diff", "--cached"]), cached);
    assert_eq!(gs(p, &["rev-parse", ":b.txt"]), staged_blob);
    assert_eq!(read_file(p, "b.txt"), nine(&[(5, "b-five"), (7, "b-more")]));
    assert!(p.join("new.txt").exists());
    assert!(!p.join("c.txt").exists());
    assert_eq!(read_file(p, "a.txt"), nine(&[]));
    // a push that stashes nothing puts everything back too
    let r = push(&d(p), &StashRequest { paths: Some(vec!["nothing-here.txt".into()]), ..plain() });
    assert!(r.is_err() || !r.unwrap().created);
    assert_eq!(gs(p, &["diff", "--cached"]), cached);
}

#[test]
fn paths_with_untracked_files_and_special_characters_are_taken_literally() {
    let t = dirty();
    let p = t.path();
    write(p, "[a].txt", "bracket\n");
    write(p, "dir/new.txt", "new\n");
    let o = push(&d(p), &StashRequest { include_untracked: true, paths: Some(vec!["[a].txt".into(), "dir/new.txt".into()]), ..msg("two untracked") }).unwrap();
    assert!(o.created, "{}", o.output);
    assert!(!p.join("[a].txt").exists());
    assert!(!p.join("dir/new.txt").exists());
    // a.txt (which `[a].txt` would match as a pattern) was not touched
    assert_eq!(read_file(p, "a.txt"), nine(&[(3, "a-three")]));
    assert!(p.join("u.txt").exists());
    // without -u an untracked path alone has nothing to stash
    write(p, "z.txt", "z\n");
    let o = push(&d(p), &StashRequest { paths: Some(vec!["z.txt".into()]), ..plain() });
    assert!(o.is_err() || !o.unwrap().created);
    assert!(p.join("z.txt").exists());
}

#[test]
fn a_rename_and_a_staged_deletion_can_be_picked_for_a_stash() {
    let t = repo();
    let p = t.path();
    let dir = d(p);
    assert!(g(p, &["mv", "a.txt", "moved.txt"]));
    assert!(g(p, &["rm", "-q", "b.txt"]));
    write(p, "c.txt", &nine(&[(1, "c-one")]));
    assert!(g(p, &["add", "c.txt"]));
    // the window may name the new name only
    let o = push(&dir, &StashRequest { paths: Some(vec!["moved.txt".into()]), ..msg("the rename") }).unwrap();
    assert!(o.created, "{}", o.output);
    assert_eq!(status_lines(p), ["M  c.txt", "D  b.txt"].map(String::from).into_iter().rev().collect::<Vec<_>>(), "the old file is back, the rest is as it was");
    assert!(p.join("a.txt").exists() && !p.join("moved.txt").exists());
    let o = push(&dir, &StashRequest { paths: Some(vec!["b.txt".into()]), ..msg("the deletion") }).unwrap();
    assert!(o.created, "{}", o.output);
    assert_eq!(read_file(p, "b.txt"), nine(&[]));
    assert_eq!(status_lines(p), ["M  c.txt"]);
    // both come back
    for e in list(&dir).unwrap() {
        assert_eq!(apply(&dir, &ApplyRequest { sha: e.sha, index: false, pop: true }).unwrap().status, "ok");
    }
    assert!(!p.join("b.txt").exists() && !p.join("a.txt").exists() && read_file(p, "moved.txt") == nine(&[]));
}

#[test]
fn a_stash_that_cannot_clean_up_puts_everything_back() {
    let t = dirty();
    let p = t.path();
    let dir = d(p);
    write(p, "held/x.db", "data\n");
    let before = status_lines(p);
    let held = Held::new(&p.join("held/x.db"));
    let e = push(&dir, &StashRequest { include_untracked: true, ..msg("all") }).unwrap_err();
    std::mem::drop(held);
    assert!(e.contains("放回原样"), "{e}");
    assert_eq!(status_lines(p), before, "staged changes included");
    assert_eq!((read_file(p, "a.txt"), read_file(p, "u.txt"), read_file(p, "held/x.db")), (nine(&[(3, "a-three")]), "untracked\n".into(), "data\n".into()));
    assert_eq!(count(&dir), 0, "no second copy stays behind");
    // a tracked file in use
    assert!(g(p, &["add", "held/x.db"]) && g(p, &["commit", "-q", "-m", "db", "--", "held/x.db"]));
    write(p, "held/x.db", "data 2\n");
    let before = status_lines(p);
    let held = Held::new(&p.join("held/x.db"));
    let e = push(&dir, &StashRequest { include_untracked: true, ..msg("all") }).unwrap_err();
    std::mem::drop(held);
    assert!(e.contains("放回原样"), "{e}");
    assert_eq!(status_lines(p), before);
    assert_eq!((read_file(p, "a.txt"), read_file(p, "held/x.db"), count(&dir)), (nine(&[(3, "a-three")]), "data 2\n".into(), 0));
}

/// Makes `file` impossible to replace or delete while the value lives.
struct Held {
    #[cfg(windows)]
    _file: std::fs::File,
    #[cfg(unix)]
    dir: std::path::PathBuf,
}

impl Held {
    fn new(file: &Path) -> Self {
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            Held { _file: std::fs::OpenOptions::new().read(true).share_mode(3).open(file).unwrap() }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = file.parent().unwrap().to_path_buf();
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
            Held { dir }
        }
    }
}

#[cfg(unix)]
impl Drop for Held {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(0o755));
    }
}

#[test]
fn nothing_to_stash_says_so_and_creates_nothing() {
    let t = repo();
    let o = push(&d(t.path()), &plain()).unwrap();
    assert!(!o.created);
    assert!(o.sha.is_none());
    assert_eq!(count(&d(t.path())), 0);
}

#[test]
fn a_message_is_kept_on_one_line() {
    let t = dirty();
    push(&d(t.path()), &msg("  two\nlines   here \n")).unwrap();
    assert_eq!(list(&d(t.path())).unwrap()[0].message, "two lines here");
}

#[test]
fn push_is_refused_without_commits_with_conflicts_and_with_bad_paths() {
    let empty = tempfile::tempdir().unwrap();
    assert!(g(empty.path(), &["init", "-q", "-b", "main"]));
    assert!(push(&d(empty.path()), &plain()).unwrap_err().contains("还没有提交"));
    let t = dirty();
    let dir = d(t.path());
    for bad in [vec![], vec!["../x".to_string()], vec![".git/config".to_string()]] {
        assert!(push(&dir, &StashRequest { paths: Some(bad), ..plain() }).is_err());
    }
    #[cfg(windows)]
    assert!(push(&dir, &StashRequest { paths: Some(vec!["C:\\x".to_string()]), ..plain() }).is_err());
    assert_eq!(count(&dir), 0);
    let c = conflicted_merge();
    assert!(push(&d(c.path()), &plain()).unwrap_err().contains("冲突"));
}

// ---------------------------------------------------------------------------------------------
// files of a stash
// ---------------------------------------------------------------------------------------------

#[test]
fn the_files_of_a_stash_are_grouped_and_readable_as_diffs() {
    let t = dirty();
    let p = t.path();
    let dir = d(p);
    push(&dir, &StashRequest { include_untracked: true, ..msg("all") }).unwrap();
    let e = list(&dir).unwrap().remove(0);
    let f = files(&dir, &e.sha).unwrap();
    let names = |g: &str| f.files.iter().filter(|x| x.group == g).map(|x| x.file.path.clone()).collect::<Vec<_>>();
    assert_eq!(names("tracked"), vec!["a.txt", "b.txt"]);
    assert_eq!(names("index"), vec!["b.txt"]);
    assert_eq!(names("untracked"), vec!["u.txt"]);
    assert_eq!(f.total, 4);
    assert!(!f.truncated);
    let a = f.files.iter().find(|x| x.group == "tracked" && x.file.path == "a.txt").unwrap();
    assert_eq!((a.file.added, a.file.removed), (Some(1), Some(1)));
    // the read-only diff reads them: tracked against the base, untracked from the third parent
    let dd = gitops::refs_diff(&dir, "a.txt", None, &e.base, Some(&e.sha)).unwrap();
    assert_eq!(dd.new_text, nine(&[(3, "a-three")]));
    assert_eq!(dd.old_text, nine(&[]));
    let ud = gitops::refs_diff(&dir, "u.txt", None, &e.base, e.untracked_sha.as_deref()).unwrap();
    assert!(ud.new_exists && !ud.old_exists);
    assert_eq!(ud.new_text, "untracked\n");
    let id = gitops::refs_diff(&dir, "b.txt", None, &e.base, e.index_sha.as_deref()).unwrap();
    assert_eq!(id.new_text, nine(&[(5, "b-five")]));
}

#[test]
fn a_stash_that_is_gone_or_not_a_stash_is_refused() {
    let t = dirty();
    let dir = d(t.path());
    push(&dir, &plain()).unwrap();
    let head = gs(t.path(), &["rev-parse", "HEAD"]);
    for bad in ["ffffffffffffffffffffffffffffffffffffffff", &head, "xyz", "", "--all"] {
        assert!(files(&dir, bad).is_err(), "{bad}");
        assert!(apply(&dir, &ApplyRequest { sha: bad.into(), index: false, pop: true }).is_err(), "{bad}");
        assert!(drop(&dir, bad).is_err(), "{bad}");
    }
    assert_eq!(count(&dir), 1);
}

// ---------------------------------------------------------------------------------------------
// apply, pop
// ---------------------------------------------------------------------------------------------

#[test]
fn apply_keeps_the_stash_and_pop_removes_it() {
    let t = dirty();
    let p = t.path();
    let dir = d(p);
    push(&dir, &StashRequest { include_untracked: true, ..msg("x") }).unwrap();
    let sha = list(&dir).unwrap()[0].sha.clone();
    let r = apply(&dir, &ApplyRequest { sha: sha.clone(), index: false, pop: false }).unwrap();
    assert_eq!(r.status, "ok");
    assert!(!r.dropped);
    assert_eq!(read_file(p, "a.txt"), nine(&[(3, "a-three")]));
    assert!(p.join("u.txt").exists(), "untracked files come back");
    assert_eq!(count(&dir), 1);
    // put the tree back and pop
    assert!(g(p, &["checkout", "-q", "--", "."]));
    assert!(g(p, &["reset", "-q"]));
    assert!(g(p, &["checkout", "-q", "--", "."]));
    std::fs::remove_file(p.join("u.txt")).unwrap();
    let r = apply(&dir, &ApplyRequest { sha, index: false, pop: true }).unwrap();
    assert_eq!(r.status, "ok", "{}", r.output);
    assert!(r.dropped);
    assert_eq!(count(&dir), 0);
    assert_eq!(read_file(p, "b.txt"), nine(&[(5, "b-five")]));
}

#[test]
fn with_index_the_staged_state_comes_back() {
    let t = dirty();
    let p = t.path();
    let dir = d(p);
    push(&dir, &msg("x")).unwrap();
    let sha = list(&dir).unwrap()[0].sha.clone();
    apply(&dir, &ApplyRequest { sha: sha.clone(), index: false, pop: false }).unwrap();
    assert_eq!(gs(p, &["diff", "--cached", "--name-only"]), "", "without --index nothing is staged");
    assert_eq!(read_file(p, "b.txt"), nine(&[(5, "b-five")]));
    assert!(g(p, &["checkout", "-q", "--", "."]));
    let r = apply(&dir, &ApplyRequest { sha, index: true, pop: true }).unwrap();
    assert_eq!(r.status, "ok", "{}", r.output);
    assert_eq!(gs(p, &["diff", "--cached", "--name-only"]), "b.txt");
    assert_eq!(gs(p, &["diff", "--name-only"]), "a.txt");
    assert_eq!(count(&dir), 0);
}

#[test]
fn pop_is_refused_when_local_changes_are_in_the_way_and_nothing_is_lost() {
    let t = dirty();
    let p = t.path();
    let dir = d(p);
    push(&dir, &msg("x")).unwrap();
    let sha = list(&dir).unwrap()[0].sha.clone();
    write(p, "a.txt", &nine(&[(3, "different")]));
    let r = apply(&dir, &ApplyRequest { sha: sha.clone(), index: false, pop: true }).unwrap();
    assert_eq!(r.status, "refused", "{}", r.output);
    assert!(r.files.iter().any(|f| f == "a.txt"), "{:?}", r.files);
    assert!(!r.dropped);
    assert_eq!(count(&dir), 1, "the stash stays");
    assert_eq!(read_file(p, "a.txt"), nine(&[(3, "different")]), "the local change is untouched");
    // and an unrelated local change does not stand in the way
    write(p, "a.txt", &nine(&[]));
    write(p, "c.txt", &nine(&[(1, "other")]));
    let r = apply(&dir, &ApplyRequest { sha, index: false, pop: true }).unwrap();
    assert_eq!(r.status, "ok", "{}", r.output);
    assert_eq!(read_file(p, "c.txt"), nine(&[(1, "other")]));
}

#[test]
fn an_apply_with_conflicts_keeps_the_stash_and_lists_the_files() {
    let t = repo();
    let p = t.path();
    let dir = d(p);
    write(p, "a.txt", &nine(&[(3, "stashed")]));
    push(&dir, &msg("conflicting")).unwrap();
    commit(p, "a.txt", &nine(&[(3, "committed")]), "other change");
    let sha = list(&dir).unwrap()[0].sha.clone();
    let r = apply(&dir, &ApplyRequest { sha, index: false, pop: true }).unwrap();
    assert_eq!(r.status, "conflict", "{}", r.output);
    assert_eq!(r.files, vec!["a.txt"]);
    assert!(!r.dropped);
    assert_eq!(count(&dir), 1, "git keeps the stash after a conflict");
    assert!(read_file(p, "a.txt").contains("<<<<<<<"));
    assert_eq!(operation_of(&dir), None, "a stash apply is not an operation");
    let c = conflicts(&dir).unwrap();
    assert_eq!(c.files.len(), 1);
    assert_eq!(c.files[0].kind, "both_modified");
    assert!(c.files[0].mergeable);
    // ours is the current file, theirs the stash
    let s = conflict_sides(&dir, "a.txt").unwrap();
    assert_eq!(s.ours.as_deref(), Some(nine(&[(3, "committed")]).as_str()));
    assert_eq!(s.theirs.as_deref(), Some(nine(&[(3, "stashed")]).as_str()));
    let ro = resolve(&dir, &[item("a.txt", "theirs")]).unwrap();
    assert!(ro.remaining.is_empty());
    assert_eq!(read_file(p, "a.txt"), nine(&[(3, "stashed")]));
    assert_eq!(count(&dir), 1, "resolving leaves the stash for the user to drop");
}

// ---------------------------------------------------------------------------------------------
// branch from a stash
// ---------------------------------------------------------------------------------------------

#[test]
fn a_branch_is_made_on_the_base_with_the_stash_applied() {
    let t = dirty();
    let p = t.path();
    let dir = d(p);
    let base = gs(p, &["rev-parse", "HEAD"]);
    push(&dir, &StashRequest { include_untracked: true, ..msg("to a branch") }).unwrap();
    commit(p, "c.txt", &nine(&[(9, "moved on")]), "moved on");
    let sha = list(&dir).unwrap()[0].sha.clone();
    let r = branch(&dir, &StashBranchRequest { sha, name: "from-stash".into() }).unwrap();
    assert_eq!(r.status, "ok", "{}", r.output);
    assert_eq!(gs(p, &["rev-parse", "--abbrev-ref", "HEAD"]), "from-stash");
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), base, "the branch starts where the stash was made");
    assert_eq!(read_file(p, "a.txt"), nine(&[(3, "a-three")]));
    assert!(p.join("u.txt").exists());
    assert_eq!(count(&dir), 0, "the stash is used up");
}

#[test]
fn a_branch_name_must_be_new_and_valid_and_the_stash_must_exist() {
    let t = dirty();
    let dir = d(t.path());
    push(&dir, &msg("x")).unwrap();
    let sha = list(&dir).unwrap()[0].sha.clone();
    for bad in ["main", "", "bad name", "a..b", "-x", "x~1"] {
        assert!(branch(&dir, &StashBranchRequest { sha: sha.clone(), name: bad.into() }).is_err(), "{bad}");
        assert!(check_branch(&dir, &StashBranchRequest { sha: sha.clone(), name: bad.into() }).is_err(), "{bad}");
    }
    assert!(branch(&dir, &StashBranchRequest { sha: "ffffffffffffffffffffffffffffffffffffffff".into(), name: "ok".into() }).is_err());
    assert_eq!(count(&dir), 1);
    assert_eq!(gs(t.path(), &["rev-parse", "--abbrev-ref", "HEAD"]), "main");
}

#[test]
fn local_changes_in_the_way_of_the_checkout_refuse_the_branch() {
    let t = repo();
    let p = t.path();
    let dir = d(p);
    write(p, "b.txt", &nine(&[(2, "stashed")]));
    push(&dir, &msg("x")).unwrap();
    // HEAD moves on in a.txt; then a local edit of a.txt stands in the way of going back to the base
    commit(p, "a.txt", &nine(&[(4, "moved")]), "moved");
    write(p, "a.txt", &nine(&[(4, "moved"), (6, "local")]));
    let sha = list(&dir).unwrap()[0].sha.clone();
    let r = branch(&dir, &StashBranchRequest { sha, name: "nope".into() }).unwrap();
    assert_eq!(r.status, "refused", "{}", r.output);
    assert!(r.files.iter().any(|f| f == "a.txt"), "{:?}", r.files);
    assert_eq!(count(&dir), 1);
    assert_eq!(gs(p, &["rev-parse", "--abbrev-ref", "HEAD"]), "main");
}

// ---------------------------------------------------------------------------------------------
// drop, store, clear
// ---------------------------------------------------------------------------------------------

#[test]
fn a_dropped_stash_comes_back_with_store() {
    let t = dirty();
    let p = t.path();
    let dir = d(p);
    push(&dir, &StashRequest { include_untracked: true, ..msg("precious") }).unwrap();
    let before = list(&dir).unwrap().remove(0);
    let dropped = drop(&dir, &before.sha).unwrap();
    assert_eq!(dropped.sha, before.sha);
    assert_eq!(dropped.raw, "On main: precious");
    assert_eq!(dropped.message, "precious");
    assert_eq!(count(&dir), 0);
    store(&dir, &dropped.sha, &dropped.raw).unwrap();
    let after = list(&dir).unwrap().remove(0);
    assert_eq!(after.sha, before.sha);
    assert_eq!(after.message, "precious");
    assert_eq!(after.branch.as_deref(), Some("main"));
    assert!(after.untracked_sha.is_some());
    // and the stash works as before
    let r = apply(&dir, &ApplyRequest { sha: after.sha, index: false, pop: true }).unwrap();
    assert_eq!(r.status, "ok");
    assert!(p.join("u.txt").exists());
}

#[test]
fn dropping_removes_only_the_chosen_stash_even_when_the_numbers_moved() {
    let t = dirty();
    let p = t.path();
    let dir = d(p);
    push(&dir, &msg("one")).unwrap();
    write(p, "a.txt", &nine(&[(1, "two")]));
    push(&dir, &msg("two")).unwrap();
    let old = list(&dir).unwrap().into_iter().find(|e| e.message == "one").unwrap();
    assert_eq!(old.name, "stash@{1}");
    // a third stash is made while the dialog about "one" was open: its number is now 2
    write(p, "a.txt", &nine(&[(1, "three")]));
    push(&dir, &msg("three")).unwrap();
    drop(&dir, &old.sha).unwrap();
    let left: Vec<String> = list(&dir).unwrap().into_iter().map(|e| e.message).collect();
    assert_eq!(left, vec!["three", "two"]);
    // dropping it twice is refused
    assert!(drop(&dir, &old.sha).is_err());
}

#[test]
fn store_refuses_what_is_not_a_stash() {
    let t = dirty();
    let dir = d(t.path());
    let head = gs(t.path(), &["rev-parse", "HEAD"]);
    assert!(store(&dir, &head, "x").is_err());
    assert!(store(&dir, "nothex", "x").is_err());
    assert!(store(&dir, "ffffffffffffffffffffffffffffffffffffffff", "x").is_err());
    assert_eq!(count(&dir), 0);
}

#[test]
fn clear_drops_everything_and_says_how_many() {
    let t = dirty();
    let p = t.path();
    let dir = d(p);
    assert_eq!(clear(&dir).unwrap(), 0);
    push(&dir, &msg("one")).unwrap();
    write(p, "a.txt", &nine(&[(1, "two")]));
    push(&dir, &msg("two")).unwrap();
    assert_eq!(clear(&dir).unwrap(), 2);
    assert!(list(&dir).unwrap().is_empty());
    assert_eq!(gitops::status(&dir, false).unwrap().stash_count, 0);
}

// ---------------------------------------------------------------------------------------------
// conflicts
// ---------------------------------------------------------------------------------------------

const BIN_A: &[u8] = b"\x00\x01binary-a\x02";
const BIN_B: &[u8] = b"\x00\x01binary-b\x02";

/// main and feature both change a.txt (line 3), add b.txt, and handle c.txt / d.txt as modify vs delete; bin.dat differs. HEAD is main,
/// feature is merged in (the merge stops with conflicts).
fn conflicted_merge() -> TempDir {
    let t = repo();
    let p = t.path();
    write(p, "d.txt", &nine(&[]));
    std::fs::write(p.join("bin.dat"), b"\x00base").unwrap();
    assert!(g(p, &["add", "-A"]));
    assert!(g(p, &["commit", "-q", "-m", "more files"]));
    assert!(g(p, &["switch", "-q", "-c", "feature"]));
    write(p, "a.txt", &nine(&[(3, "feat3"), (8, "feat8")]));
    write(p, "n.txt", "feature b\n");
    assert!(g(p, &["rm", "-q", "c.txt"]));
    write(p, "d.txt", &nine(&[(2, "feat-d")]));
    std::fs::write(p.join("bin.dat"), BIN_B).unwrap();
    assert!(g(p, &["add", "-A"]));
    assert!(g(p, &["commit", "-q", "-m", "feature work"]));
    assert!(g(p, &["switch", "-q", "main"]));
    write(p, "a.txt", &nine(&[(3, "main3")]));
    write(p, "n.txt", "main b\n");
    write(p, "c.txt", &nine(&[(2, "main-c")]));
    assert!(g(p, &["rm", "-q", "d.txt"]));
    std::fs::write(p.join("bin.dat"), BIN_A).unwrap();
    assert!(g(p, &["add", "-A"]));
    assert!(g(p, &["commit", "-q", "-m", "main work"]));
    assert!(!g(p, &["merge", "feature"]), "the merge conflicts");
    t
}

fn kinds(dir: &str) -> Vec<(String, &'static str)> {
    conflicts(dir).unwrap().files.into_iter().map(|f| (f.path, f.kind)).collect()
}

fn item(path: &str, action: &str) -> ResolveItem {
    ResolveItem { path: path.into(), action: action.into(), content: None }
}

#[test]
fn every_kind_of_conflict_is_named() {
    let t = conflicted_merge();
    let dir = d(t.path());
    let k = kinds(&dir);
    assert_eq!(
        k,
        vec![
            ("a.txt".to_string(), "both_modified"),
            ("bin.dat".to_string(), "both_modified"),
            ("c.txt".to_string(), "deleted_by_them"),
            ("d.txt".to_string(), "deleted_by_us"),
            ("n.txt".to_string(), "both_added"),
        ]
    );
    assert_eq!(operation_of(&dir).as_deref(), Some("merge"));
    // added on one side only
    assert_eq!(kind_of([false, true, false]), "added_by_us");
    assert_eq!(kind_of([false, false, true]), "added_by_them");
    assert_eq!(kind_of([true, false, false]), "both_deleted");
}

#[test]
fn the_list_tells_which_files_the_merge_tool_can_open() {
    let t = conflicted_merge();
    let c = conflicts(&d(t.path())).unwrap();
    assert_eq!(c.total, 5);
    assert!(!c.truncated);
    let f = |n: &str| c.files.iter().find(|x| x.path == n).unwrap().clone();
    assert!(f("a.txt").mergeable && f("a.txt").reason.is_none() && !f("a.txt").binary);
    assert!(f("n.txt").mergeable);
    let bin = f("bin.dat");
    assert!(!bin.mergeable && bin.binary && bin.reason.unwrap().contains("二进制"));
    assert!(!f("c.txt").mergeable && f("c.txt").reason.unwrap().contains("对方删除"));
    assert!(!f("d.txt").mergeable && f("d.txt").reason.unwrap().contains("你这一边删除"));
}

#[test]
fn the_three_versions_are_read_from_the_index_stages() {
    let t = conflicted_merge();
    let p = t.path();
    let dir = d(p);
    let s = conflict_sides(&dir, "a.txt").unwrap();
    assert!(s.mergeable);
    assert_eq!(s.kind, "both_modified");
    assert_eq!(s.base.as_deref(), Some(nine(&[]).as_str()));
    assert_eq!(s.ours.as_deref(), Some(nine(&[(3, "main3")]).as_str()));
    assert_eq!(s.theirs.as_deref(), Some(nine(&[(3, "feat3"), (8, "feat8")]).as_str()));
    assert_eq!(s.eol, "lf");
    // add / add has no base
    let b = conflict_sides(&dir, "n.txt").unwrap();
    assert!(b.mergeable);
    assert_eq!((b.base, b.ours.as_deref(), b.theirs.as_deref()), (None, Some("main b\n"), Some("feature b\n")));
    // modify / delete and binary: no texts, a reason
    let dd = conflict_sides(&dir, "d.txt").unwrap();
    assert!(!dd.mergeable && dd.ours.is_none() && dd.theirs.is_none());
    assert_eq!(dd.kind, "deleted_by_us");
    let bin = conflict_sides(&dir, "bin.dat").unwrap();
    assert!(!bin.mergeable && bin.binary && bin.ours.is_none());
    assert_eq!(bin.sizes.iter().flatten().count(), 3);
    // a file that has no conflict, a path outside the worktree
    assert!(conflict_sides(&dir, "nope.txt").is_err());
    assert!(conflict_sides(&dir, "../a.txt").is_err());
}

#[test]
fn crlf_files_are_written_back_in_crlf() {
    let t = repo();
    let p = t.path();
    std::fs::write(p.join("w.txt"), "one\r\ntwo\r\nthree\r\n").unwrap();
    assert!(g(p, &["add", "-A"]));
    assert!(g(p, &["commit", "-q", "-m", "crlf"]));
    assert!(g(p, &["switch", "-q", "-c", "x"]));
    std::fs::write(p.join("w.txt"), "one\r\nTWO-x\r\nthree\r\n").unwrap();
    assert!(g(p, &["commit", "-q", "-am", "x"]));
    assert!(g(p, &["switch", "-q", "main"]));
    std::fs::write(p.join("w.txt"), "one\r\nTWO-m\r\nthree\r\n").unwrap();
    assert!(g(p, &["commit", "-q", "-am", "m"]));
    assert!(!g(p, &["merge", "x"]));
    let s = conflict_sides(&d(p), "w.txt").unwrap();
    assert!(s.mergeable, "{:?}", s.reason);
    assert_eq!(s.eol, "crlf");
    // different line endings on the two sides: only a whole side
    let t2 = repo();
    let q = t2.path();
    write(q, "w.txt", "one\ntwo\n");
    assert!(g(q, &["add", "-A"]));
    assert!(g(q, &["commit", "-q", "-m", "w"]));
    assert!(g(q, &["switch", "-q", "-c", "x"]));
    std::fs::write(q.join("w.txt"), "one\r\nTWO-x\r\n").unwrap();
    assert!(g(q, &["commit", "-q", "-am", "x"]));
    assert!(g(q, &["switch", "-q", "main"]));
    write(q, "w.txt", "one\nTWO-m\n");
    assert!(g(q, &["commit", "-q", "-am", "m"]));
    assert!(!g(q, &["merge", "x"]));
    let s = conflict_sides(&d(q), "w.txt").unwrap();
    assert!(!s.mergeable && s.reason.unwrap().contains("换行符"));
}

#[test]
fn resolving_with_a_side_matches_git_checkout() {
    for side in ["ours", "theirs"] {
        let mine = conflicted_merge();
        let theirs = conflicted_merge();
        let r = resolve(&d(mine.path()), &[item("a.txt", side), item("n.txt", side), item("bin.dat", side)]).unwrap();
        assert_eq!(r.resolved, vec!["a.txt", "n.txt", "bin.dat"]);
        assert_eq!(r.remaining, vec!["c.txt", "d.txt"]);
        for f in ["a.txt", "n.txt", "bin.dat"] {
            assert!(g(theirs.path(), &["checkout", &format!("--{side}"), "--", f]));
            assert!(g(theirs.path(), &["add", "--", f]));
            assert_eq!(std::fs::read(mine.path().join(f)).unwrap(), std::fs::read(theirs.path().join(f)).unwrap(), "{side} {f}");
        }
        assert_eq!(gs(mine.path(), &["ls-files", "-u", "a.txt"]), "", "staged as resolved");
    }
}

#[test]
fn a_side_that_deleted_the_file_deletes_it() {
    let t = conflicted_merge();
    let p = t.path();
    let dir = d(p);
    // c.txt: main (ours) modified it, feature (theirs) deleted it
    resolve(&dir, &[item("c.txt", "theirs")]).unwrap();
    assert!(!p.join("c.txt").exists());
    assert_eq!(gs(p, &["ls-files", "c.txt"]), "");
    // d.txt: main (ours) deleted it, feature (theirs) modified it
    resolve(&dir, &[item("d.txt", "ours")]).unwrap();
    assert!(!p.join("d.txt").exists());
    assert_eq!(gs(p, &["ls-files", "d.txt"]), "");
    assert_eq!(kinds(&dir).len(), 3);
    // and the other way keeps the file
    let t2 = conflicted_merge();
    resolve(&d(t2.path()), &[item("c.txt", "ours"), item("d.txt", "theirs")]).unwrap();
    assert_eq!(read_file(t2.path(), "c.txt"), nine(&[(2, "main-c")]));
    assert_eq!(read_file(t2.path(), "d.txt"), nine(&[(2, "feat-d")]));
}

#[test]
fn resolving_with_content_writes_and_stages_the_text() {
    let t = conflicted_merge();
    let p = t.path();
    let dir = d(p);
    let merged = nine(&[(3, "main3 and feat3"), (8, "feat8")]);
    let r = resolve(&dir, &[ResolveItem { path: "a.txt".into(), action: "content".into(), content: Some(merged.clone()) }]).unwrap();
    assert_eq!(r.resolved, vec!["a.txt"]);
    assert!(!r.remaining.contains(&"a.txt".to_string()));
    assert_eq!(read_file(p, "a.txt"), merged);
    assert_eq!(gs(p, &["show", ":a.txt"]), merged.trim_end());
    assert_eq!(gs(p, &["ls-files", "-u", "a.txt"]), "");
}

#[test]
fn resolve_refuses_bad_requests_before_touching_anything() {
    let t = conflicted_merge();
    let p = t.path();
    let dir = d(p);
    let before = read_file(p, "a.txt");
    assert!(resolve(&dir, &[]).is_err());
    assert!(resolve(&dir, &[item("a.txt", "banana")]).is_err());
    assert!(resolve(&dir, &[item("../a.txt", "ours")]).is_err());
    assert!(resolve(&dir, &[item(".git/config", "ours")]).is_err());
    assert!(resolve(&dir, &[ResolveItem { path: "a.txt".into(), action: "content".into(), content: None }]).is_err());
    // one file of the batch is not in conflict: the others are not touched either
    let e = resolve(&dir, &[item("a.txt", "ours"), item("nope.txt", "ours")]).unwrap_err();
    assert!(e.contains("nope.txt"));
    assert_eq!(read_file(p, "a.txt"), before);
    assert_eq!(kinds(&dir).len(), 5);
}

#[test]
fn a_merge_is_finished_with_a_commit_after_everything_is_resolved() {
    let t = conflicted_merge();
    let p = t.path();
    let dir = d(p);
    // still unresolved: the commit is refused by git
    let req = CommitRequest { message: "Merge feature".into(), amend: false, no_verify: false, push: false, signoff: false, files: vec![] };
    assert!(gitops::commit(&dir, &req, None, None).is_err());
    let all: Vec<ResolveItem> = kinds(&dir).into_iter().map(|(f, k)| item(&f, if k == "deleted_by_us" { "ours" } else { "theirs" })).collect();
    let r = resolve(&dir, &all).unwrap();
    assert!(r.remaining.is_empty());
    let st = gitops::status(&dir, false).unwrap();
    assert_eq!(st.operation.as_deref(), Some("merge"));
    assert!(st.entries.iter().all(|e| e.kind != "conflicted"));
    let detail = st.op_detail.unwrap();
    assert_eq!(detail.target.as_deref(), Some("feature"));
    assert!(detail.message.unwrap().starts_with("Merge branch 'feature'"));
    let out = gitops::commit(&dir, &req, None, None).unwrap();
    assert_eq!(out.status, "ok");
    assert_eq!(gs(p, &["rev-list", "--parents", "-n", "1", "HEAD"]).split_whitespace().count(), 3, "a merge commit has two parents");
    assert_eq!(operation_of(&dir), None);
}

/// feature changes a.txt line 3 and adds f.txt in two commits; main changes the same line.
fn rebase_conflict() -> TempDir {
    let t = repo();
    let p = t.path();
    assert!(g(p, &["switch", "-q", "-c", "feature"]));
    commit(p, "a.txt", &nine(&[(3, "feature-3")]), "feature touches line 3");
    commit(p, "f.txt", "f\n", "feature adds f");
    assert!(g(p, &["switch", "-q", "main"]));
    commit(p, "a.txt", &nine(&[(3, "main-3")]), "main touches line 3");
    assert!(g(p, &["switch", "-q", "feature"]));
    assert!(!g(p, &["rebase", "main"]), "the rebase stops on the conflict");
    t
}

#[test]
fn a_rebase_names_both_sides_and_continues_after_the_resolution() {
    let t = rebase_conflict();
    let p = t.path();
    let dir = d(p);
    assert_eq!(operation_of(&dir).as_deref(), Some("rebase"));
    let det = op_detail(&dir, "rebase").unwrap();
    assert_eq!(det.target.as_deref(), Some("main"), "ours is the branch rebased onto");
    assert_eq!(det.branch.as_deref(), Some("feature"));
    assert_eq!((det.step, det.total), (1, 2));
    assert!(det.applying.unwrap().ends_with("feature touches line 3"));
    // ours = main, theirs = the commit being applied
    let s = conflict_sides(&dir, "a.txt").unwrap();
    assert_eq!(s.ours.as_deref(), Some(nine(&[(3, "main-3")]).as_str()));
    assert_eq!(s.theirs.as_deref(), Some(nine(&[(3, "feature-3")]).as_str()));
    // continuing early reports what is left
    let o = gitbranch::continue_operation(&dir).unwrap();
    assert_eq!(o.status, "unresolved");
    assert_eq!(o.files, vec!["a.txt"]);
    resolve(&dir, &[ResolveItem { path: "a.txt".into(), action: "content".into(), content: Some(nine(&[(3, "both")])) }]).unwrap();
    let o = gitbranch::continue_operation(&dir).unwrap();
    assert_eq!(o.status, "ok", "{}", o.output);
    assert_eq!(operation_of(&dir), None);
    assert_eq!(read_file(p, "a.txt"), nine(&[(3, "both")]));
    assert_eq!(read_file(p, "f.txt"), "f\n");
    assert_eq!(gs(p, &["log", "--format=%s", "-3"]), "feature adds f\nfeature touches line 3\nmain touches line 3");
}

#[test]
fn a_rebase_whose_next_commit_conflicts_again_stops_again() {
    let t = repo();
    let p = t.path();
    assert!(g(p, &["switch", "-q", "-c", "feature"]));
    commit(p, "a.txt", &nine(&[(3, "f3")]), "one");
    commit(p, "a.txt", &nine(&[(3, "f3"), (7, "f7")]), "two");
    assert!(g(p, &["switch", "-q", "main"]));
    commit(p, "a.txt", &nine(&[(3, "m3"), (7, "m7")]), "main");
    assert!(g(p, &["switch", "-q", "feature"]));
    assert!(!g(p, &["rebase", "main"]));
    let dir = d(p);
    resolve(&dir, &[item("a.txt", "ours")]).unwrap();
    let o = gitbranch::continue_operation(&dir).unwrap();
    assert_eq!(o.status, "conflict");
    assert_eq!(o.files, vec!["a.txt"]);
    assert_eq!(op_detail(&dir, "rebase").unwrap().step, 2);
    resolve(&dir, &[item("a.txt", "theirs")]).unwrap();
    assert_eq!(gitbranch::continue_operation(&dir).unwrap().status, "ok");
}

#[test]
fn a_cherry_pick_continues_after_the_resolution() {
    let t = repo();
    let p = t.path();
    assert!(g(p, &["switch", "-q", "-c", "feature"]));
    let pick = commit(p, "a.txt", &nine(&[(3, "picked")]), "to pick");
    assert!(g(p, &["switch", "-q", "main"]));
    commit(p, "a.txt", &nine(&[(3, "mine")]), "main change");
    assert!(!g(p, &["cherry-pick", &pick]));
    let dir = d(p);
    assert_eq!(operation_of(&dir).as_deref(), Some("cherry-pick"));
    let det = op_detail(&dir, "cherry-pick").unwrap();
    assert!(det.applying.unwrap().ends_with("to pick"));
    let s = conflict_sides(&dir, "a.txt").unwrap();
    assert_eq!(s.ours.as_deref(), Some(nine(&[(3, "mine")]).as_str()));
    assert_eq!(s.theirs.as_deref(), Some(nine(&[(3, "picked")]).as_str()));
    assert_eq!(gitbranch::continue_operation(&dir).unwrap().status, "unresolved");
    resolve(&dir, &[item("a.txt", "theirs")]).unwrap();
    let o = gitbranch::continue_operation(&dir).unwrap();
    assert_eq!(o.status, "ok", "{}", o.output);
    assert_eq!(operation_of(&dir), None);
    assert_eq!(gs(p, &["log", "-1", "--format=%s"]), "to pick");
    assert_eq!(read_file(p, "a.txt"), nine(&[(3, "picked")]));
}

#[test]
fn a_revert_continues_after_the_resolution() {
    let t = repo();
    let p = t.path();
    let first = commit(p, "a.txt", &nine(&[(3, "first")]), "first");
    commit(p, "a.txt", &nine(&[(3, "second")]), "second");
    assert!(!g(p, &["revert", "--no-edit", &first]));
    let dir = d(p);
    assert_eq!(operation_of(&dir).as_deref(), Some("revert"));
    assert!(op_detail(&dir, "revert").unwrap().applying.unwrap().ends_with("first"));
    resolve(&dir, &[ResolveItem { path: "a.txt".into(), action: "content".into(), content: Some(nine(&[(3, "reverted by hand")])) }]).unwrap();
    let o = gitbranch::continue_operation(&dir).unwrap();
    assert_eq!(o.status, "ok", "{}", o.output);
    assert_eq!(operation_of(&dir), None);
    assert_eq!(read_file(p, "a.txt"), nine(&[(3, "reverted by hand")]));
}

#[test]
fn the_status_marks_conflicted_files_and_counts_stashes() {
    let t = conflicted_merge();
    let dir = d(t.path());
    let st = gitops::status(&dir, false).unwrap();
    assert_eq!(st.entries.iter().filter(|e| e.kind == "conflicted").count(), 5);
    assert_eq!(st.stash_count, 0);
}

#[test]
fn a_refused_pop_leaves_even_the_untracked_files_where_they_were() {
    let t = dirty();
    let p = t.path();
    let dir = d(p);
    push(&dir, &StashRequest { include_untracked: true, ..msg("with untracked") }).unwrap();
    let sha = list(&dir).unwrap()[0].sha.clone();
    // a local change in a file the stash touches: git itself would restore u.txt first and then refuse
    write(p, "a.txt", &nine(&[(3, "local")]));
    let r = apply(&dir, &ApplyRequest { sha: sha.clone(), index: false, pop: true }).unwrap();
    assert_eq!(r.status, "refused");
    assert_eq!(r.files, vec!["a.txt"]);
    assert!(!p.join("u.txt").exists(), "nothing was restored by the refused pop");
    assert_eq!(count(&dir), 1);
    // an untracked file that is in the place of one the stash brings back
    assert!(g(p, &["checkout", "-q", "--", "a.txt"]));
    write(p, "u.txt", "mine
");
    let r = apply(&dir, &ApplyRequest { sha: sha.clone(), index: true, pop: true }).unwrap();
    assert_eq!((r.status, r.files.as_slice()), ("refused", &["u.txt".to_string()][..]));
    assert_eq!(read_file(p, "u.txt"), "mine
");
    assert_eq!(read_file(p, "a.txt"), nine(&[]), "the tracked changes were not applied either");
    // out of the way: it applies, everything at once
    std::fs::remove_file(p.join("u.txt")).unwrap();
    let r = apply(&dir, &ApplyRequest { sha, index: true, pop: true }).unwrap();
    assert_eq!(r.status, "ok", "{}", r.output);
    assert_eq!(count(&dir), 0);
    assert_eq!(gs(p, &["diff", "--cached", "--name-only"]), "b.txt");
    assert!(p.join("u.txt").exists());
}

#[test]
fn a_file_the_stash_adds_that_exists_already_refuses_the_apply() {
    let t = repo();
    let p = t.path();
    let dir = d(p);
    write(p, "new.txt", "from the stash
");
    assert!(g(p, &["add", "new.txt"]));
    push(&dir, &msg("adds a file")).unwrap();
    write(p, "new.txt", "created again by hand
");
    let sha = list(&dir).unwrap()[0].sha.clone();
    let r = apply(&dir, &ApplyRequest { sha, index: false, pop: false }).unwrap();
    assert_eq!(r.status, "refused");
    assert_eq!(r.files, vec!["new.txt"]);
    assert_eq!(read_file(p, "new.txt"), "created again by hand
");
}
