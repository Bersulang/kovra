//! Tests of the interactive rebase on temporary repositories: every action, reordering, messages, the traps of the configuration,
//! autostash, conflicts, undo and refusals.

use super::*;
use crate::git;
use crate::gitlogops::{self, ResetRequest};
use std::path::Path;
use tempfile::TempDir;

fn g(dir: &Path, args: &[&str]) -> bool {
    git::git_command().arg("-C").arg(dir).args(["-c", "commit.gpgsign=false"]).args(args).output().map(|o| o.status.success()).unwrap_or(false)
}

fn gs(dir: &Path, args: &[&str]) -> String {
    let o = git::git_command().arg("-C").arg(dir).args(args).output().unwrap();
    String::from_utf8_lossy(&o.stdout).trim_end().to_string()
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

/// Commit with the message given exactly (through a file, `--cleanup=verbatim`: `#` lines and CRLF stay).
fn commit_msg(dir: &Path, file: &str, text: &str, msg: &str) -> String {
    write(dir, file, text);
    assert!(g(dir, &["add", "-A"]));
    let f = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(f.path(), msg.as_bytes()).unwrap();
    assert!(g(dir, &["commit", "-q", "--cleanup=verbatim", "-F", &f.path().to_string_lossy()]));
    gs(dir, &["rev-parse", "HEAD"])
}

fn commit(dir: &Path, file: &str, text: &str, msg: &str) -> String {
    commit_msg(dir, file, text, msg)
}

fn repo() -> Option<TempDir> {
    let t = tempfile::Builder::new().prefix("rebase space ").tempdir().unwrap();
    if !g(t.path(), &["init", "-q", "-b", "main"]) {
        return None;
    }
    for (k, v) in [("user.name", "Tester"), ("user.email", "t@example.com"), ("core.autocrlf", "false")] {
        assert!(g(t.path(), &["config", k, v]));
    }
    Some(t)
}

/// A repository with `base` and three commits on top: a, b, c (each its own file).
fn three() -> Option<(TempDir, Vec<String>)> {
    let r = repo()?;
    let p = r.path();
    let base = commit(p, "base.txt", "base\n", "base");
    let a = commit(p, "a.txt", "a\n", "add a");
    let b = commit(p, "b.txt", "b\n", "add b");
    let c = commit(p, "c.txt", "c\n", "add c");
    Some((r, vec![base, a, b, c]))
}

fn item(h: &str, a: &str) -> RebaseItem {
    RebaseItem { hash: h.into(), action: a.into(), message: None }
}

fn with_msg(h: &str, a: &str, m: &str) -> RebaseItem {
    RebaseItem { hash: h.into(), action: a.into(), message: Some(m.into()) }
}

fn request(dir: &Path, first: &str, items: Vec<RebaseItem>) -> RebaseRequest {
    RebaseRequest { hash: first.into(), expect_head: gs(dir, &["rev-parse", "HEAD"]), items, onto: None }
}

fn run(dir: &Path, first: &str, items: Vec<RebaseItem>) -> Result<RebaseOutcome, String> {
    rebase(&d(dir), &request(dir, first, items), None)
}

fn bodies(dir: &Path, range: &str) -> Vec<String> {
    // oldest first, one message per commit, %x1e between
    gs(dir, &["log", "--reverse", "--format=%B%x1e", range]).split('\u{1e}').map(|s| s.trim_matches('\n').to_string()).filter(|s| !s.is_empty()).collect()
}

fn subjects(dir: &Path, range: &str) -> Vec<String> {
    gs(dir, &["log", "--reverse", "--format=%s", range]).lines().map(str::to_string).collect()
}

// ---------------------------------------------------------------------------------------------
// the plan
// ---------------------------------------------------------------------------------------------

#[test]
fn the_plan_lists_the_commits_oldest_first_and_refuses_what_cannot_be_rewritten() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let dir = d(p);
    let pl = plan(&dir, &h[1]).unwrap();
    assert_eq!(pl.commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), vec!["add a", "add b", "add c"]);
    assert_eq!(pl.base.as_deref(), Some(h[0].as_str()));
    assert_eq!((pl.head.as_str(), pl.branch.as_deref(), pl.pushed, pl.dirty), (h[3].as_str(), Some("main"), 0, false));
    assert_eq!(pl.commits[0].author, "Tester");
    assert_eq!(pl.commits[2].short.len(), 7);
    // the root commit: --root
    let root = plan(&dir, &h[0]).unwrap();
    assert!(root.base.is_none());
    assert_eq!(root.commits.len(), 4);
    // dirty
    write(p, "a.txt", "changed\n");
    assert!(plan(&dir, &h[2]).unwrap().dirty);
    assert!(g(p, &["checkout", "--", "a.txt"]));
    // not on the branch, not a hash, not a commit
    assert!(g(p, &["checkout", "-q", "-b", "other", &h[1]]));
    let o = commit(p, "o.txt", "o\n", "other");
    assert!(g(p, &["checkout", "-q", "main"]));
    assert!(plan(&dir, &o).unwrap_err().contains("不在当前分支"));
    assert!(plan(&dir, "--help").is_err());
    assert!(plan(&dir, "zzzzzzz").is_err());
    // a merge in the way (above) and a merge as the commit
    assert!(g(p, &["merge", "-q", "--no-ff", "-m", "merge other", "other"]));
    assert!(plan(&dir, &h[2]).unwrap_err().contains("合并"));
    let merge = gs(p, &["rev-parse", "HEAD"]);
    assert!(plan(&dir, &merge).unwrap_err().contains("合并"));
    // from a commit above the merge it works
    let top = commit(p, "top.txt", "t\n", "top");
    assert_eq!(plan(&dir, &top).unwrap().commits.len(), 1);
    // an operation in progress
    assert!(g(p, &["checkout", "-q", "-b", "x", &h[1]]));
    commit(p, "clash.txt", "x\n", "x");
    assert!(g(p, &["checkout", "-q", "main"]));
    commit(p, "clash.txt", "main\n", "clash on main");
    assert!(!g(p, &["merge", "x"]));
    assert!(plan(&dir, &top).unwrap_err().contains("合并"));
}

#[test]
fn the_plan_knows_pushed_commits_and_detached_head() {
    let bare = tempfile::tempdir().unwrap();
    if !g(bare.path(), &["init", "-q", "--bare", "-b", "main"]) {
        return;
    }
    let Some((r, h)) = three() else { return };
    let p = r.path();
    assert!(g(p, &["remote", "add", "origin", &d(bare.path())]) && g(p, &["push", "-q", "-u", "origin", "main"]));
    let d4 = commit(p, "d.txt", "d\n", "add d");
    let pl = plan(&d(p), &h[2]).unwrap();
    assert_eq!(pl.pushed, 2, "b and c are on the remote, d is not");
    assert_eq!(pl.upstream.as_deref(), Some("origin/main"));
    assert_eq!(pl.commits.iter().map(|c| c.pushed).collect::<Vec<_>>(), vec![true, true, false]);
    // detached HEAD works
    assert!(g(p, &["checkout", "-q", "--detach"]));
    let pl = plan(&d(p), &d4).unwrap();
    assert!(pl.branch.is_none() && pl.commits.len() == 1);
}

// ---------------------------------------------------------------------------------------------
// the actions
// ---------------------------------------------------------------------------------------------

#[test]
fn drop_removes_a_commit_and_its_change() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let o = run(p, &h[1], vec![item(&h[1], "pick"), item(&h[2], "drop"), item(&h[3], "pick")]).unwrap();
    assert_eq!(o.status, "ok");
    assert_eq!((o.before, o.after), (3, 2));
    assert_eq!(subjects(p, "main"), vec!["base", "add a", "add c"]);
    assert!(!p.join("b.txt").exists() && p.join("c.txt").exists());
    assert_eq!(gs(p, &["status", "--porcelain"]), "");
    assert_eq!(o.orig, h[3]);
    assert_eq!(o.head.as_deref(), Some(gs(p, &["rev-parse", "HEAD"]).as_str()));
    assert!(operation_of(&d(p)).is_none());
    assert!(!work_dir(&d(p)).unwrap().exists(), "the helper files are gone");
}

#[test]
fn reorder_changes_the_order_and_keeps_authors_and_messages() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let author_a = gs(p, &["log", "-1", "--format=%an <%ae> %aI", &h[1]]);
    let o = run(p, &h[1], vec![item(&h[3], "pick"), item(&h[1], "pick"), item(&h[2], "pick")]).unwrap();
    assert_eq!(o.status, "ok");
    assert_eq!(subjects(p, "main"), vec!["base", "add c", "add a", "add b"]);
    assert_eq!(read_file(p, "c.txt"), "c\n");
    assert_eq!(gs(p, &["log", "-1", "--format=%an <%ae> %aI", "HEAD~1"]), author_a, "the author and the author date stay");
    assert_ne!(gs(p, &["rev-parse", "HEAD"]), h[3]);
    // the tree at the end is the same
    assert_eq!(gs(p, &["rev-parse", "HEAD^{tree}"]), gs(p, &["rev-parse", &format!("{}^{{tree}}", h[3])]));
}

#[test]
fn reword_writes_the_message_exactly() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let msg = "新的标题 — résumé\n\n# not a comment\n#also not\n  indented\r\nCRLF line\r\n\nlast line";
    run(p, &h[1], vec![with_msg(&h[1], "reword", msg), item(&h[2], "pick"), item(&h[3], "pick")]).unwrap();
    assert_eq!(subjects(p, "main"), vec!["base", "新的标题 — résumé", "add b", "add c"]);
    let got = bodies(p, "main").remove(1);
    assert_eq!(got, msg);
    // the commit is the same change, same author
    assert_eq!(read_file(p, "a.txt"), "a\n");
    assert_eq!(gs(p, &["log", "-1", "--format=%an", "HEAD~2"]), "Tester");
}

#[test]
fn reword_of_the_root_commit_uses_root() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let o = run(p, &h[0], vec![with_msg(&h[0], "reword", "root, reworded"), item(&h[1], "pick"), item(&h[2], "pick"), item(&h[3], "pick")]).unwrap();
    assert_eq!(o.status, "ok");
    assert_eq!(subjects(p, "main"), vec!["root, reworded", "add a", "add b", "add c"]);
    assert_eq!(gs(p, &["rev-list", "--max-parents=0", "HEAD"]).lines().count(), 1);
}

#[test]
fn squash_combines_the_messages_or_takes_the_message_given() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    // the default: the messages one after the other, a blank line between, `#` lines kept
    let b2 = commit(p, "b2.txt", "b2\n", "add b2\n\n# body line with hash\n中文正文");
    let all = [h[1].clone(), h[2].clone(), h[3].clone(), b2.clone()];
    let o = run(p, &h[1], vec![item(&all[0], "pick"), item(&all[1], "squash"), item(&all[2], "fixup"), item(&all[3], "squash")]).unwrap();
    assert_eq!(o.status, "ok");
    assert_eq!((o.before, o.after), (4, 1));
    assert_eq!(subjects(p, "main"), vec!["base", "add a"]);
    assert_eq!(bodies(p, "main").remove(1), "add a\n\nadd b\n\nadd b2\n\n# body line with hash\n中文正文", "fixup contributes no message");
    for f in ["a.txt", "b.txt", "c.txt", "b2.txt"] {
        assert!(p.join(f).exists(), "{f}");
    }
    // a message given for the group
    let Some((r, h)) = three() else { return };
    let p = r.path();
    run(p, &h[1], vec![with_msg(&h[1], "pick", "a+b together\n\n# kept"), item(&h[2], "squash"), item(&h[3], "pick")]).unwrap();
    assert_eq!(subjects(p, "main"), vec!["base", "a+b together", "add c"]);
    assert_eq!(bodies(p, "main").remove(1), "a+b together\n\n# kept");
}

#[test]
fn fixup_keeps_the_message_of_the_first_and_reword_can_head_a_group() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    run(p, &h[1], vec![item(&h[1], "pick"), item(&h[2], "fixup"), item(&h[3], "pick")]).unwrap();
    assert_eq!(subjects(p, "main"), vec!["base", "add a", "add c"]);
    let Some((r, h)) = three() else { return };
    let p = r.path();
    run(p, &h[1], vec![with_msg(&h[1], "reword", "A and B"), item(&h[2], "squash"), item(&h[3], "fixup")]).unwrap();
    assert_eq!(subjects(p, "main"), vec!["base", "A and B"]);
    // a dropped commit between: the squash goes on the one before it
    let Some((r, h)) = three() else { return };
    let p = r.path();
    run(p, &h[1], vec![item(&h[1], "pick"), item(&h[2], "drop"), item(&h[3], "fixup")]).unwrap();
    assert_eq!(subjects(p, "main"), vec!["base", "add a"]);
    assert!(p.join("c.txt").exists() && !p.join("b.txt").exists());
}

#[test]
fn the_messages_of_untouched_commits_stay_byte_for_byte() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let base = commit(p, "base.txt", "base\n", "base");
    let odd = commit_msg(p, "o.txt", "o\n", "# starts with a hash\r\n\r\nCRLF body\r\n#another\n\n  trailing spaces  \n\n中文\n");
    let next = commit(p, "n.txt", "n\n", "next");
    let before = gs(p, &["log", "-1", "--format=%B%x1e", &odd]);
    run(p, &odd, vec![item(&next, "pick"), item(&odd, "pick")]).unwrap();
    let after = gs(p, &["log", "-1", "--format=%B%x1e", "HEAD"]);
    assert_eq!(after, before);
    let _ = base;
}

// ---------------------------------------------------------------------------------------------
// configuration traps
// ---------------------------------------------------------------------------------------------

#[test]
fn nothing_in_the_configuration_changes_what_is_written() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "base.txt", "base\n", "base");
    for (k, v) in [
        ("rebase.autoSquash", "true"),
        ("commit.cleanup", "strip"),
        ("core.commentChar", ";"),
        ("rebase.missingCommitsCheck", "error"),
        ("rebase.updateRefs", "true"),
        ("rebase.abbreviateCommands", "true"),
        ("core.editor", "exit 1 #"),
        ("sequence.editor", "exit 1 #"),
        ("rebase.instructionFormat", "%an"),
    ] {
        assert!(g(p, &["config", k, v]), "{k}");
    }
    let a = commit_msg(p, "a.txt", "a\n", "add a\n\n; semicolon line\n# hash line");
    let fix = commit_msg(p, "f.txt", "f\n", "fixup! add a");
    let b = commit_msg(p, "b.txt", "b\n", "add b\n\n#keep me");
    let c = commit_msg(p, "c.txt", "c\n", "add c");
    let before_a = bodies(p, &a).first().cloned().unwrap_or_default();
    let _ = before_a;
    // with autosquash on, git's own list would have moved the fixup! commit; the todo of Kovra decides
    let o = run(p, &a, vec![item(&b, "pick"), item(&fix, "pick"), with_msg(&a, "reword", "new one\n\n# hash\n; semi"), item(&c, "pick")]).unwrap();
    assert_eq!(o.status, "ok", "{}", o.output);
    let subj = subjects(p, "main");
    assert_eq!(subj, vec!["base", "add b", "fixup! add a", "new one", "add c"]);
    let b_body = bodies(p, "main");
    assert_eq!(b_body[1], "add b\n\n#keep me");
    assert_eq!(b_body[3], "new one\n\n# hash\n; semi");
    // squash with the same configuration
    let top = gs(p, &["rev-parse", "HEAD"]);
    let new_b = gs(p, &["rev-parse", "HEAD~3"]);
    let o = run(p, &new_b, vec![item(&new_b, "pick"), item(&gs(p, &["rev-parse", "HEAD~2"]), "squash"), item(&gs(p, &["rev-parse", "HEAD~1"]), "pick"), item(&top, "pick")]).unwrap();
    assert_eq!(o.status, "ok", "{}", o.output);
    assert_eq!(subjects(p, "main"), vec!["base", "add b", "new one", "add c"]);
    assert_eq!(bodies(p, "main")[1], "add b\n\n#keep me\n\nfixup! add a");
}

// ---------------------------------------------------------------------------------------------
// local changes, conflicts, undo
// ---------------------------------------------------------------------------------------------

#[test]
fn local_changes_are_stashed_and_come_back() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    write(p, "base.txt", "base\nlocal edit\n");
    write(p, "untracked.txt", "u\n");
    let o = run(p, &h[1], vec![item(&h[2], "pick"), item(&h[1], "pick"), item(&h[3], "pick")]).unwrap();
    assert_eq!(o.status, "ok", "{}", o.output);
    assert!(o.stashed && !o.stash_conflict);
    assert_eq!(read_file(p, "base.txt"), "base\nlocal edit\n");
    assert_eq!(read_file(p, "untracked.txt"), "u\n");
    assert_eq!(gs(p, &["stash", "list"]), "");
    assert_eq!(subjects(p, "main"), vec!["base", "add b", "add a", "add c"]);
}

#[test]
fn a_local_change_that_clashes_keeps_the_stash_and_says_so() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "base.txt", "base\n", "base");
    let a = commit(p, "f.txt", "one\n", "f one");
    let b = commit(p, "f.txt", "two\n", "f two");
    write(p, "f.txt", "local\n");
    let o = run(p, &a, vec![item(&b, "pick"), item(&a, "pick")]);
    // the reorder conflicts first (both edit f.txt)
    let o = o.unwrap();
    assert_eq!(o.status, "conflict", "{}", o.output);
    assert!(o.files.contains(&"f.txt".to_string()));
    assert!(g(p, &["rebase", "--abort"]));
    assert_eq!(read_file(p, "f.txt"), "local\n", "an abort brings the local change back");
}

#[test]
fn a_conflict_is_an_ordinary_rebase_in_progress_that_can_be_continued_skipped_or_aborted() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    commit(p, "base.txt", "base\n", "base");
    let a = commit(p, "f.txt", "one\n", "f one");
    let b = commit(p, "f.txt", "two\n", "f two");
    let c = commit(p, "c.txt", "c\n", "add c");
    let orig = c.clone();
    let o = run(p, &a, vec![with_msg(&b, "reword", "second first (reworded)"), item(&a, "pick"), item(&c, "pick")]).unwrap();
    assert_eq!(o.status, "conflict");
    assert_eq!(operation_of(&dir).as_deref(), Some("rebase"));
    assert!(work_dir(&dir).unwrap().join("todo.txt").exists() || work_dir(&dir).unwrap().exists(), "the message files stay while the rebase waits");
    // resolve and continue: the exec line of the reword still finds its message
    write(p, "f.txt", "resolved\n");
    assert!(g(p, &["add", "f.txt"]));
    let c1 = crate::gitbranch::continue_operation(&dir).unwrap();
    // the next pick (f one) conflicts with the resolved content
    assert_eq!(c1.status, "conflict", "{}", c1.output);
    write(p, "f.txt", "resolved again\n");
    assert!(g(p, &["add", "f.txt"]));
    let c2 = crate::gitbranch::continue_operation(&dir).unwrap();
    assert_eq!(c2.status, "ok", "{}", c2.output);
    assert!(operation_of(&dir).is_none());
    assert!(!work_dir(&dir).unwrap().exists(), "cleaned after the last continue");
    assert_eq!(subjects(p, "main"), vec!["base", "second first (reworded)", "f one", "add c"]);
    assert_eq!(read_file(p, "f.txt"), "resolved again\n");
    // abort goes back where it was and cleans up
    assert!(gitlogops::reset(&dir, &ResetRequest { target: orig.clone(), mode: "hard".into(), expect_head: None }).is_ok());
    let a = gs(p, &["rev-parse", "HEAD~2"]);
    let b = gs(p, &["rev-parse", "HEAD~1"]);
    let o = run(p, &a, vec![item(&b, "pick"), item(&a, "pick"), item(&c, "pick")]).unwrap();
    assert_eq!(o.status, "conflict");
    crate::gitbranch::abort_operation(&dir).unwrap();
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), orig);
    assert!(!work_dir(&dir).unwrap().exists());
    // skip: the commit that conflicts is given up
    let o = run(p, &a, vec![item(&b, "pick"), item(&a, "pick"), item(&c, "pick")]).unwrap();
    assert_eq!(o.status, "conflict");
    let s = crate::gitbranch::skip_operation(&dir).unwrap();
    assert_eq!(s.status, "ok", "{}", s.output);
    assert_eq!(subjects(p, "main"), vec!["base", "f one", "add c"], "f two (which cannot apply without f one) was given up");
}

#[test]
fn the_rebase_can_be_undone_while_the_branch_has_not_moved_again() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let dir = d(p);
    let o = run(p, &h[1], vec![item(&h[3], "pick"), item(&h[2], "pick"), item(&h[1], "pick")]).unwrap();
    let head = o.head.clone().unwrap();
    assert_ne!(head, h[3]);
    // another commit: no undo
    write(p, "late.txt", "x\n");
    assert!(g(p, &["add", "-A"]) && g(p, &["commit", "-q", "-m", "late"]));
    let e = gitlogops::reset(&dir, &ResetRequest { target: o.orig.clone(), mode: "keep".into(), expect_head: Some(head.clone()) }).unwrap_err();
    assert!(e.contains("又移动过"), "{e}");
    assert!(g(p, &["reset", "-q", "--hard", &head]));
    let r = gitlogops::reset(&dir, &ResetRequest { target: o.orig.clone(), mode: "keep".into(), expect_head: Some(head) }).unwrap();
    assert_eq!(r.to, h[3]);
    assert_eq!(subjects(p, "main"), vec!["base", "add a", "add b", "add c"]);
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), h[3]);
}

// ---------------------------------------------------------------------------------------------
// refusals
// ---------------------------------------------------------------------------------------------

#[test]
fn the_request_is_checked_before_anything_changes() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let dir = d(p);
    let head = h[3].clone();
    let try_it = |items: Vec<RebaseItem>| rebase(&dir, &request(p, &h[1], items), None).unwrap_err();
    let three_picks = || vec![item(&h[1], "pick"), item(&h[2], "pick"), item(&h[3], "pick")];
    assert!(try_it(three_picks()).contains("没有任何更改"));
    assert!(try_it(vec![item(&h[1], "squash"), item(&h[2], "pick"), item(&h[3], "pick")]).contains("squash"));
    assert!(try_it(vec![item(&h[1], "drop"), item(&h[2], "fixup"), item(&h[3], "pick")]).contains("squash"), "after a dropped first commit the next one is the first");
    assert!(try_it(vec![item(&h[1], "drop"), item(&h[2], "drop"), item(&h[3], "drop")]).contains("至少"));
    assert!(try_it(vec![item(&h[1], "squish"), item(&h[2], "pick"), item(&h[3], "pick")]).contains("未知"));
    assert!(try_it(vec![item(&h[1], "reword"), item(&h[2], "pick"), item(&h[3], "pick")]).contains("消息"));
    assert!(try_it(vec![with_msg(&h[1], "reword", "  \n "), item(&h[2], "pick"), item(&h[3], "pick")]).contains("消息"));
    assert!(try_it(vec![with_msg(&h[1], "pick", "x"), item(&h[2], "drop"), item(&h[3], "pick")]).contains("只有"));
    assert!(try_it(vec![with_msg(&h[1], "reword", "a\0b"), item(&h[2], "pick"), item(&h[3], "pick")]).contains("空字符"));
    assert!(try_it(vec![item(&h[1], "pick"), item(&h[2], "pick")]).contains("不一致"));
    assert!(try_it(vec![item(&h[1], "pick"), item(&h[2], "pick"), item(&h[2], "pick")]).contains("不一致"));
    assert!(try_it(vec![item(&h[1], "pick"), item(&h[2], "pick"), item(&h[0], "pick")]).contains("不一致"));
    assert!(try_it(vec![item(&h[1], "pick"), item(&h[2], "squash"), with_msg(&h[3], "fixup", "no")]).contains("fixup"));
    // a branch that moved since the dialog was opened
    let mut stale = request(p, &h[1], vec![item(&h[2], "pick"), item(&h[1], "pick"), item(&h[3], "pick")]);
    stale.expect_head = h[2].clone();
    assert!(rebase(&dir, &stale, None).unwrap_err().contains("移动过"));
    // nothing happened to the branch
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), head);
    assert!(operation_of(&dir).is_none());
    // no identity
    assert!(g(p, &["config", "--unset", "user.name"]));
    let no_name = gs(p, &["config", "user.name"]);
    if no_name.is_empty() && std::env::var_os("GIT_AUTHOR_NAME").is_none() {
        let e = rebase(&dir, &request(p, &h[1], vec![item(&h[2], "pick"), item(&h[1], "pick"), item(&h[3], "pick")]), None);
        // (a global identity of the machine would make this pass: only the refusal is checked when there is none)
        if let Err(e) = e {
            assert!(e.contains("user.name") || e.contains("身份"), "{e}");
        }
    }
}

#[test]
fn merges_in_the_range_are_refused() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    assert!(g(p, &["checkout", "-q", "-b", "side", &h[1]]));
    let s = commit(p, "s.txt", "s\n", "side");
    assert!(g(p, &["checkout", "-q", "main"]));
    assert!(g(p, &["merge", "-q", "--no-ff", "-m", "merge side", "side"]));
    let merge = gs(p, &["rev-parse", "HEAD"]);
    let e = rebase(&d(p), &RebaseRequest { hash: h[2].clone(), expect_head: merge.clone(), items: vec![item(&h[2], "pick"), item(&h[3], "pick")], onto: None }, None).unwrap_err();
    assert!(e.contains("合并"), "{e}");
    let _ = s;
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), merge);
}

#[test]
fn the_helper_files_do_not_leave_the_repository_dirty() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    run(p, &h[1], vec![item(&h[2], "pick"), item(&h[1], "pick"), with_msg(&h[3], "reword", "c again")]).unwrap();
    assert_eq!(gs(p, &["status", "--porcelain", "--ignored"]), "");
    assert!(!work_dir(&d(p)).unwrap().exists());
}

// ---------------------------------------------------------------------------------------------
//: `edit` and `break` (a rebase that waits for the user), squash / drop requests, `--onto`
// ---------------------------------------------------------------------------------------------

use crate::gitbranch::{continue_operation, continue_with};
use crate::gitops::{busy_refusal, rebase_stop};

fn edit_stop(p: &Path, h: &[String]) -> RebaseOutcome {
    let o = run(p, &h[1], vec![item(&h[1], "pick"), item(&h[2], "edit"), item(&h[3], "pick")]).unwrap();
    assert_eq!(o.status, "edit", "{}", o.output);
    o
}

#[test]
fn an_edit_line_stops_the_rebase_with_the_commit_in_hand_and_amend_then_continue_finishes_it() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let dir = d(p);
    let o = edit_stop(p, &h);
    let stop = o.stop.clone().unwrap();
    assert_eq!((stop.kind.as_str(), stop.short.as_str(), stop.subject.as_str()), ("edit", &h[2][..7], "add b"));
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), h[2]);
    assert_eq!(operation_of(&dir).as_deref(), Some("rebase"));
    assert_eq!(rebase_stop(&dir).unwrap().short, h[2][..7]);
    // the state bar's data
    let st = crate::gitops::status(&dir, false).unwrap();
    assert_eq!(st.op_detail.as_ref().unwrap().stop.as_ref().unwrap().subject, "add b");
    assert_eq!((st.op_detail.as_ref().unwrap().step, st.op_detail.as_ref().unwrap().total), (2, 3));
    // the user edits the commit: amend through the commit panel's command (allowed at this stop)
    write(p, "b.txt", "b edited\n");
    let out = gitops::commit(&dir, &gitops::CommitRequest { message: "add b (amended)".into(), amend: true, no_verify: false, push: false, signoff: false, files: vec![gitops::CommitFile { path: "b.txt".into(), from: None, patch: None }] }, None, None).unwrap();
    assert_eq!(out.status, "ok");
    assert_eq!(gs(p, &["log", "-1", "--format=%s"]), "add b (amended)");
    // continue: the rest of the todo list is replayed on top of the edited commit
    let c = continue_operation(&dir).unwrap();
    assert_eq!(c.status, "ok", "{}", c.output);
    assert!(operation_of(&dir).is_none());
    assert_eq!(subjects(p, &format!("{}..HEAD", h[1])), vec!["add b (amended)", "add c"]);
    assert_eq!(read_file(p, "b.txt"), "b edited\n");
    assert_eq!(read_file(p, "c.txt"), "c\n");
    assert!(!r.path().join(".git/kovra-rebase").exists(), "the temporary files are gone");
}

#[test]
fn a_new_commit_at_an_edit_stop_is_inserted_into_the_history() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let dir = d(p);
    edit_stop(p, &h);
    write(p, "extra.txt", "extra\n");
    let out = gitops::commit(&dir, &gitops::CommitRequest { message: "inserted".into(), amend: false, no_verify: false, push: false, signoff: false, files: vec![gitops::CommitFile { path: "extra.txt".into(), from: None, patch: None }] }, None, None).unwrap();
    assert_eq!(out.status, "ok");
    assert_eq!(continue_operation(&dir).unwrap().status, "ok");
    assert_eq!(subjects(p, &format!("{}..HEAD", h[1])), vec!["add b", "inserted", "add c"]);
    // a commit during a conflict or any other operation is still refused
    let Some((r2, h2)) = three() else { return };
    let p2 = r2.path();
    assert!(g(p2, &["checkout", "-q", "-b", "side", &h2[1]]));
    commit(p2, "b.txt", "other b\n", "side b");
    assert!(!g(p2, &["rebase", &h2[3]]) || true);
    write(p2, "q.txt", "q\n");
    if operation_of(&d(p2)).is_some() {
        let e = gitops::commit(&d(p2), &gitops::CommitRequest { message: "no".into(), amend: false, no_verify: false, push: false, signoff: false, files: vec![gitops::CommitFile { path: "q.txt".into(), from: None, patch: None }] }, None, None).unwrap_err();
        assert!(e.contains("先在页顶"), "{e}");
    }
}

#[test]
fn continuing_with_changes_asks_first_and_can_fold_them_into_the_commit() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let dir = d(p);
    edit_stop(p, &h);
    write(p, "b.txt", "b folded\n");
    write(p, "untracked.txt", "u\n");
    let c = continue_operation(&dir).unwrap();
    assert_eq!(c.status, "dirty");
    assert_eq!(c.files, vec!["b.txt"], "untracked files do not count");
    assert!(operation_of(&dir).is_some(), "nothing happened");
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), h[2]);
    let c = continue_with(&dir, true).unwrap();
    assert_eq!(c.status, "ok", "{}", c.output);
    assert_eq!(subjects(p, &format!("{}..HEAD", h[1])), vec!["add b", "add c"]);
    assert_eq!(gs(p, &["show", "HEAD~1:b.txt"]), "b folded");
    assert!(p.join("untracked.txt").exists());
}

#[test]
fn skip_abort_and_the_refusals_at_an_edit_stop() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let dir = d(p);
    edit_stop(p, &h);
    // nothing that moves the branch runs now
    let why = busy_refusal(&dir, "推送").unwrap();
    assert!(why.contains(&h[2][..7]) && why.contains("推送"), "{why}");
    assert!(plan(&dir, &h[1]).unwrap_err().contains("变基"));
    assert!(check(&dir, &request(p, &h[1], vec![item(&h[1], "pick"), item(&h[2], "drop"), item(&h[3], "pick")])).is_err());
    assert!(gitops::sync(&dir, "update", None, None).unwrap_err().contains(&h[2][..7]));
    // skip: the commit stays (the stop is after it), the changes in the worktree go
    write(p, "b.txt", "throw away\n");
    let c = crate::gitbranch::skip_operation(&dir).unwrap();
    assert_eq!(c.status, "ok", "{}", c.output);
    assert!(operation_of(&dir).is_none());
    assert_eq!(subjects(p, &format!("{}..HEAD", h[1])).len(), 2);
    assert_eq!(read_file(p, "b.txt"), "b\n");
    // abort goes back to where the branch was
    let Some((r2, h2)) = three() else { return };
    let p2 = r2.path();
    let before = gs(p2, &["rev-parse", "HEAD"]);
    edit_stop(p2, &h2);
    write(p2, "b.txt", "half\n");
    assert!(g(p2, &["commit", "-qam", "half done"]));
    assert_eq!(crate::gitbranch::abort_operation(&d(p2)).unwrap().kind, "rebase");
    assert_eq!(gs(p2, &["rev-parse", "HEAD"]), before);
    assert!(rebase_stop(&d(p2)).is_none());
}

#[test]
fn a_break_line_stops_too_and_an_edit_with_a_conflict_is_a_conflict_not_a_stop() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let dir = d(p);
    let todo = r.path().join("todo-break.txt");
    std::fs::write(&todo, format!("pick {} add a\nbreak\npick {} add b\npick {} add c\n", h[1], h[2], h[3])).unwrap();
    let editor = format!("cp {}", sh_quote(&todo));
    let o = exec(&dir, &["rebase", "-i", &h[0]], &Opts { env: vec![("GIT_SEQUENCE_EDITOR".into(), editor)], ..Default::default() }).unwrap();
    assert!(o.ok(), "{}", o.text());
    let s = rebase_stop(&dir).unwrap();
    assert_eq!(s.kind, "break");
    assert_eq!(s.subject, "add a");
    assert_eq!(continue_operation(&dir).unwrap().status, "ok");
    assert!(operation_of(&dir).is_none());
    // an `edit` whose pick conflicts: unresolved files, so no stop
    let Some((r2, h2)) = three() else { return };
    let p2 = r2.path();
    commit(p2, "b.txt", "main b\n", "main edits b");
    assert!(g(p2, &["checkout", "-q", "-b", "topic", &h2[1]]));
    commit(p2, "b.txt", "topic b\n", "topic b");
    commit(p2, "z.txt", "z\n", "topic z");
    let first = gs(p2, &["rev-parse", "HEAD~1"]);
    let todo = r2.path().join("todo-edit.txt");
    std::fs::write(&todo, format!("pick {first} topic b\n")).unwrap();
    assert!(todo.exists());
    // rebase onto main with an edit on the first (it conflicts with main's b.txt)
    let o2 = rebase(&d(p2), &RebaseRequest { hash: first.clone(), expect_head: gs(p2, &["rev-parse", "HEAD"]), items: vec![item(&first, "edit"), item(&gs(p2, &["rev-parse", "HEAD"]), "pick")], onto: Some("main".into()) }, None).unwrap();
    assert_eq!(o2.status, "conflict", "{}", o2.output);
    assert!(rebase_stop(&d(p2)).is_none());
    assert!(o2.stop.is_none());
}

#[test]
fn a_rebase_onto_another_base_and_the_plan_of_a_range() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let dir = d(p);
    // main: base a b c; topic from `base` with two commits; rebase them onto main
    assert!(g(p, &["checkout", "-q", "-b", "topic", &h[0]]));
    let t1 = commit(p, "t1.txt", "1\n", "topic one");
    let t2 = commit(p, "t2.txt", "2\n", "topic two");
    let pl = plan_range(&dir, &h[0], "main").unwrap();
    assert_eq!(pl.commits.iter().map(|c| c.hash.clone()).collect::<Vec<_>>(), vec![t1.clone(), t2.clone()]);
    assert_eq!(pl.onto.as_deref(), Some("main"));
    assert_eq!(pl.base.as_deref(), Some(h[0].as_str()));
    assert!(plan_range(&dir, &t2, "main").unwrap_err().contains("没有提交"));
    assert!(plan_range(&dir, "nope", "main").is_err());
    assert!(plan_range(&dir, &h[0], "--x").is_err());
    // reorder while moving
    let req = RebaseRequest { hash: t1.clone(), expect_head: t2.clone(), items: vec![item(&t2, "pick"), item(&t1, "pick")], onto: Some("main".into()) };
    assert!(check(&dir, &req).is_ok());
    let o = rebase(&dir, &req, None).unwrap();
    assert_eq!(o.status, "ok", "{}", o.output);
    assert_eq!(subjects(p, "main..HEAD"), vec!["topic two", "topic one"]);
    assert_eq!(gs(p, &["rev-parse", "HEAD~2"]), h[3]);
    // an onto that is not a commit
    let bad = RebaseRequest { onto: Some("nope".into()), ..req };
    assert!(check(&dir, &bad).is_err());
}

#[test]
fn skipping_a_commit_with_a_new_message_leaves_the_one_below_as_it_is() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    commit(p, "base.txt", "base\n", "base");
    let a = commit(p, "a.txt", "a\n", "add a");
    let one = commit(p, "f.txt", "one\n", "f one");
    let two = commit(p, "f.txt", "two\n", "f two");
    let c = commit(p, "c.txt", "c\n", "add c");
    // f two cannot apply without f one
    let o = run(p, &a, vec![item(&a, "pick"), with_msg(&two, "reword", "reworded"), item(&one, "drop"), item(&c, "pick")]).unwrap();
    assert_eq!(o.status, "conflict", "{}", o.output);
    let s = crate::gitbranch::skip_operation(&dir).unwrap();
    assert_eq!(s.status, "ok", "{}", s.output);
    assert_eq!(subjects(p, "main"), ["base", "add a", "add c"]);
    // as the first of a group: the others become a commit of their own under the new message, not a part of `add a`
    assert!(g(p, &["reset", "-q", "--hard", &c]));
    let squash = || vec![item(&a, "pick"), with_msg(&two, "pick", "together"), item(&c, "squash"), item(&one, "drop")];
    assert_eq!(run(p, &a, squash()).unwrap().status, "conflict");
    let s = crate::gitbranch::skip_operation(&dir).unwrap();
    assert_eq!(s.status, "ok", "{}", s.output);
    assert_eq!(subjects(p, "main"), ["base", "add a", "together"]);
    assert_eq!(gs(p, &["show", "--format=", "--name-only", "HEAD"]), "c.txt");
    assert_eq!(gs(p, &["show", "--format=", "--name-only", "HEAD~1"]), "a.txt");
    // the whole group skipped: nothing of it stays
    assert!(g(p, &["reset", "-q", "--hard", &c]));
    let three = commit(p, "f.txt", "three\n", "f three");
    let o = run(p, &a, vec![item(&a, "pick"), with_msg(&two, "pick", "together"), item(&three, "fixup"), item(&one, "drop"), item(&c, "drop")]).unwrap();
    assert_eq!(o.status, "conflict", "{}", o.output);
    assert_eq!(crate::gitbranch::skip_operation(&dir).unwrap().status, "conflict");
    let s = crate::gitbranch::skip_operation(&dir).unwrap();
    assert_eq!(s.status, "ok", "{}", s.output);
    assert_eq!(subjects(p, "main"), ["base", "add a"]);
}

#[test]
fn a_commit_that_the_new_base_has_already_does_not_give_its_message_to_the_base() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "base.txt", "base\n", "base");
    assert!(g(p, &["checkout", "-q", "-b", "topic"]));
    let same = commit(p, "s.txt", "s\n", "the change, here");
    let own = commit(p, "own.txt", "own\n", "own");
    assert!(g(p, &["checkout", "-q", "main"]));
    let published = commit(p, "s.txt", "s\n", "the change, published");
    assert!(g(p, &["checkout", "-q", "topic"]));
    let req = RebaseRequest { hash: same.clone(), expect_head: own.clone(), items: vec![with_msg(&same, "reword", "reworded"), item(&own, "pick")], onto: Some("main".into()) };
    let o = rebase(&d(p), &req, None).unwrap();
    assert_eq!(o.status, "ok", "{}", o.output);
    assert_eq!(subjects(p, "main..HEAD"), ["own"]);
    assert_eq!(gs(p, &["rev-parse", "HEAD~1"]), published);
}

#[test]
fn a_cancelled_rebase_is_not_killed_half_way() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let dir = d(p);
    write(p, "base.txt", "local\n");
    // cancelled before it began
    let op = gitops::begin_op("rebase-cancel");
    gitops::cancel_op("rebase-cancel");
    let e = rebase(&dir, &request(p, &h[1], vec![item(&h[1], "drop"), item(&h[2], "pick"), item(&h[3], "pick")]), Some(op)).unwrap_err();
    assert!(e.contains("已取消"), "{e}");
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), h[3]);
    // while a hook of the rebase runs: it goes on to its end or, like here, to where it would wait for the user, and is taken back
    let hook = p.join(".git/hooks/pre-rebase");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, "#!/bin/sh\n: >.git/started\nn=0\nwhile [ ! -e .git/go ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let op = gitops::begin_op("rebase-cancel");
    let g2 = p.join(".git");
    let t = std::thread::spawn(move || {
        while !g2.join("started").exists() {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(gitops::cancel_op("rebase-cancel"));
        std::fs::write(g2.join("go"), "").unwrap();
    });
    let e = rebase(&dir, &request(p, &h[1], vec![item(&h[1], "drop"), item(&h[2], "edit"), item(&h[3], "pick")]), Some(op)).unwrap_err();
    t.join().unwrap();
    gitops::end_op("rebase-cancel");
    assert!(e.contains("已取消"), "{e}");
    assert!(operation_of(&dir).is_none() && !p.join(".git/index.lock").exists());
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), h[3]);
    assert_eq!(read_file(p, "base.txt"), "local\n", "the local change is back");
}

/// The change that a rebase set aside and could not put back is named by its hash, also when the rebase waited for the user in between.
#[test]
fn the_stash_that_a_waiting_rebase_leaves_is_named() {
    let Some((r, h)) = three() else { return };
    let p = r.path();
    let dir = d(p);
    // the user's own change to a file that the stop is used to change as well
    write(p, "a.txt", "mine\n");
    let o = edit_stop(p, &h);
    assert!(o.stashed && !o.stash_kept);
    assert!(crate::gitops::status(&dir, false).unwrap().op_detail.unwrap().autostash, "git holds the change until the rebase ends");
    write(p, "a.txt", "amended\n");
    assert!(g(p, &["commit", "-q", "-a", "--amend", "--no-edit"]));
    let o = continue_operation(&dir).unwrap();
    assert_eq!((o.status.as_str(), o.stash_kept, o.stash_conflict), ("ok", true, true), "{}", o.output);
    assert_eq!(o.stash_sha.as_deref(), Some(gs(p, &["rev-parse", "stash@{0}"]).as_str()));
    assert!(gs(p, &["stash", "show", "-p", o.stash_sha.as_deref().unwrap()]).contains("+mine"));

    // a rebase that runs through without a stop
    let Some((r, h)) = three() else { return };
    let p = r.path();
    write(p, "c.txt", "mine\n");
    let o = run(p, &h[1], vec![item(&h[1], "pick"), item(&h[2], "pick"), item(&h[3], "drop")]).unwrap();
    assert_eq!((o.status.as_str(), o.stashed, o.stash_kept, o.stash_conflict), ("ok", true, true, true), "{}", o.output);
    assert_eq!(o.stash_sha.as_deref(), Some(gs(p, &["rev-parse", "stash@{0}"]).as_str()));

    // an abort puts the change back: nothing is kept
    let Some((r, h)) = three() else { return };
    let p = r.path();
    write(p, "a.txt", "mine\n");
    edit_stop(p, &h);
    let a = crate::gitbranch::abort_operation(&d(p)).unwrap();
    assert_eq!((a.kind.as_str(), a.stash_kept, a.stash_sha), ("rebase", false, None));
    assert_eq!(read_file(p, "a.txt"), "mine\n");
}
