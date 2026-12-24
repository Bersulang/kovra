//! Tests of the log operations: filters, facts, cherry-pick, revert, reset, undo commit, reword, tags and pushing up to a commit,
//! on temporary repositories; remotes are local bare repositories.

use super::*;
use crate::git;
use crate::gitbranch::{self, PushRequest};
use crate::gitlog::{self, LogFilter};
use std::path::Path;
use tempfile::TempDir;

fn g(dir: &Path, args: &[&str]) -> bool {
    git::git_command()
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=Tester", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "init.defaultBranch=main"])
        .args(args)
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

fn identity(dir: &Path) {
    for (k, v) in [("user.name", "Tester"), ("user.email", "t@example.com"), ("core.autocrlf", "false"), ("commit.gpgsign", "false")] {
        assert!(g(dir, &["config", k, v]));
    }
}

fn nine(edits: &[(usize, &str)]) -> String {
    (1..=9).map(|i| format!("{}\n", edits.iter().find(|(n, _)| *n == i).map(|(_, t)| *t).unwrap_or(&format!("l{i}")))).collect()
}

fn repo() -> Option<TempDir> {
    let t = tempfile::tempdir().unwrap();
    if !g(t.path(), &["init", "-q", "-b", "main"]) {
        return None;
    }
    identity(t.path());
    commit(t.path(), "a.txt", &nine(&[]), "init");
    Some(t)
}

fn with_remote() -> Option<(TempDir, TempDir)> {
    let bare = tempfile::tempdir().unwrap();
    if !g(bare.path(), &["init", "-q", "--bare", "-b", "main"]) {
        return None;
    }
    let w = repo()?;
    assert!(g(w.path(), &["remote", "add", "origin", &d(bare.path())]));
    assert!(g(w.path(), &["push", "-q", "-u", "origin", "main"]));
    Some((bare, w))
}

fn subjects(dir: &Path, range: &str) -> Vec<String> {
    gs(dir, &["log", "--format=%s", range]).lines().map(str::to_string).collect()
}

fn status_of(dir: &Path) -> String {
    let o = git::git_command().arg("-C").arg(dir).args(["status", "--porcelain"]).output().unwrap();
    String::from_utf8_lossy(&o.stdout).trim_end().to_string()
}

fn ids(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

fn pick_req(kind: &str, hashes: &[&str]) -> PickRequest {
    PickRequest { kind: kind.into(), hashes: ids(hashes), mainline: None, smart: false }
}

fn filter() -> LogFilter {
    LogFilter::default()
}

// ---------------------------------------------------------------------------------------------
// filters of the log
// ---------------------------------------------------------------------------------------------

fn author_commit(dir: &Path, file: &str, name: &str, email: &str, date: &str, msg: &str) -> String {
    write(dir, file, msg);
    assert!(g(dir, &["add", "-A"]));
    let o = git::git_command()
        .arg("-C")
        .arg(dir)
        .args(["-c", "commit.gpgsign=false", "commit", "-q", "-m", msg])
        .env("GIT_AUTHOR_NAME", name)
        .env("GIT_AUTHOR_EMAIL", email)
        .env("GIT_COMMITTER_NAME", "Tester")
        .env("GIT_COMMITTER_EMAIL", "t@example.com")
        .env("GIT_AUTHOR_DATE", date)
        .env("GIT_COMMITTER_DATE", date)
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    gs(dir, &["rev-parse", "HEAD"])
}

fn subj(p: &gitlog::GitLogPage) -> Vec<String> {
    p.commits.iter().map(|c| c.subject.clone()).collect()
}

#[test]
fn filters_narrow_the_log_by_author_date_path_and_refs() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    author_commit(p, "src/x.txt", "Alice", "alice@example.com", "2024-03-01T10:00:00", "alice: x");
    author_commit(p, "docs/y.md", "Bob", "bob@example.com", "2024-06-01T10:00:00", "bob: y");
    author_commit(p, "src/z.txt", "Alice", "alice@example.com", "2024-09-01T10:00:00", "alice: z");
    assert!(g(p, &["branch", "side", "HEAD~2"]));
    assert!(g(p, &["checkout", "-q", "side"]));
    author_commit(p, "side.txt", "Bob", "bob@example.com", "2024-10-01T10:00:00", "bob: side");
    assert!(g(p, &["checkout", "-q", "main"]));
    assert!(g(p, &["tag", "v1", "HEAD~1"]));

    let all = gitlog::log_filtered(&dir, "all", 0, 50, &filter()).unwrap();
    assert_eq!(all.commits.len(), 5);

    // author: by address, case does not matter, several are alternatives
    let f = LogFilter { authors: ids(&["alice@example.com"]), ..filter() };
    assert_eq!(subj(&gitlog::log_filtered(&dir, "all", 0, 50, &f).unwrap()), ["alice: z", "alice: x"]);
    let f = LogFilter { authors: ids(&["ALICE@example.com", "bob@example.com"]), ..filter() };
    assert_eq!(gitlog::log_filtered(&dir, "all", 0, 50, &f).unwrap().commits.len(), 4);
    let f = LogFilter { authors: ids(&["alice@example"]), ..filter() };
    assert!(gitlog::log_filtered(&dir, "all", 0, 50, &f).unwrap().commits.is_empty(), "an address is matched whole, not as a part");
    let f = LogFilter { authors: ids(&["Bob"]), ..filter() };
    assert_eq!(gitlog::log_filtered(&dir, "all", 0, 50, &f).unwrap().commits.len(), 2, "a name without @ matches the name");

    // dates
    let f = LogFilter { since: Some("2024-05-01".into()), until: Some("2024-07-01".into()), ..filter() };
    assert_eq!(subj(&gitlog::log_filtered(&dir, "all", 0, 50, &f).unwrap()), ["bob: y"]);
    let f = LogFilter { since: Some("2024-09-15".into()), ..filter() };
    assert_eq!(subj(&gitlog::log_filtered(&dir, "all", 0, 50, &f).unwrap()), ["bob: side"]);
    let f = LogFilter { since: Some("1 day ago".into()), ..filter() };
    assert!(gitlog::log_filtered(&dir, "all", 0, 50, &f).unwrap().commits.is_empty());

    // paths: only the commits that touch them, with parents that are still in the list
    let f = LogFilter { paths: ids(&["src"]), ..filter() };
    let page = gitlog::log_filtered(&dir, "all", 0, 50, &f).unwrap();
    assert_eq!(subj(&page), ["alice: z", "alice: x"]);
    let listed: Vec<&str> = page.commits.iter().map(|c| c.hash.as_str()).collect();
    assert!(page.commits[0].parents.iter().all(|p| listed.contains(&p.as_str())), "the parent of the first is the second (rewritten, not the hidden commit between)");
    assert_eq!(page.commits[1].parents.len(), 0, "the oldest that stays has no parent in the list: the init commit does not touch src");
    let f = LogFilter { paths: ids(&["docs/y.md", "side.txt"]), ..filter() };
    assert_eq!(gitlog::log_filtered(&dir, "all", 0, 50, &f).unwrap().commits.len(), 2);

    // refs: only what they reach
    let f = LogFilter { branches: ids(&["side"]), ..filter() };
    assert_eq!(subj(&gitlog::log_filtered(&dir, "all", 0, 50, &f).unwrap()), ["bob: side", "alice: x", "init"]);
    let f = LogFilter { branches: ids(&["v1"]), ..filter() };
    assert_eq!(gitlog::log_filtered(&dir, "all", 0, 50, &f).unwrap().commits.len(), 3, "a tag works as a ref");
    let f = LogFilter { branches: ids(&["HEAD"]), ..filter() };
    assert_eq!(gitlog::log_filtered(&dir, "all", 0, 50, &f).unwrap().commits.len(), 4, "HEAD = the current branch only");
    // everything together, and paging keeps working with filters
    let f = LogFilter { branches: ids(&["main", "side"]), authors: ids(&["bob@example.com"]), paths: ids(&["docs"]), ..filter() };
    assert_eq!(subj(&gitlog::log_filtered(&dir, "all", 0, 50, &f).unwrap()), ["bob: y"]);
    let f = LogFilter { authors: ids(&["alice@example.com", "bob@example.com"]), ..filter() };
    let p1 = gitlog::log_filtered(&dir, "all", 0, 2, &f).unwrap();
    let p2 = gitlog::log_filtered(&dir, "all", 2, 2, &f).unwrap();
    assert!(p1.more && !p2.more && p1.commits.len() == 2 && p2.commits.len() == 2);
    let mut seen: Vec<String> = p1.commits.iter().chain(&p2.commits).map(|c| c.hash.clone()).collect();
    seen.dedup();
    assert_eq!(seen.len(), 4);

    // anything that looks like an option, an unknown ref or a path outside the worktree is refused
    for bad in [LogFilter { branches: ids(&["--all"]), ..filter() }, LogFilter { branches: ids(&["nope"]), ..filter() }, LogFilter { authors: ids(&["--output=x"]), ..filter() }, LogFilter { since: Some("--output=x".into()), ..filter() }, LogFilter { until: Some("a; rm".into()), ..filter() }, LogFilter { paths: ids(&["../x"]), ..filter() }, LogFilter { paths: ids(&[":(top)x"]), ..filter() }, LogFilter { paths: ids(&[".git/config"]), ..filter() }] {
        assert!(gitlog::log_filtered(&dir, "all", 0, 10, &bad).is_err(), "{bad:?}");
    }
}

#[test]
fn authors_come_with_counts_and_me() {
    let Some(r) = repo() else { return };
    let p = r.path();
    author_commit(p, "1", "Alice", "alice@example.com", "2024-03-01T10:00:00", "1");
    author_commit(p, "2", "Alice B.", "alice@example.com", "2024-03-02T10:00:00", "2");
    author_commit(p, "3", "Bob", "bob@example.com", "2024-03-03T10:00:00", "3");
    let a = gitlog::authors(&d(p)).unwrap();
    assert_eq!(a.me.as_deref(), Some("t@example.com"));
    assert_eq!(a.authors[0].email, "alice@example.com");
    assert_eq!(a.authors[0].count, 2, "two spellings of the name, one address");
    assert!(a.authors.iter().any(|x| x.email == "bob@example.com" && x.count == 1) && a.authors.iter().any(|x| x.email == "t@example.com" && x.count == 1));
    let e = tempfile::tempdir().unwrap();
    assert!(g(e.path(), &["init", "-q"]));
    assert!(gitlog::authors(&d(e.path())).unwrap().authors.is_empty());
}

// ---------------------------------------------------------------------------------------------
// facts
// ---------------------------------------------------------------------------------------------

#[test]
fn facts_tell_pushed_merge_applied_and_what_lies_above() {
    let Some((_bare, w)) = with_remote() else { return };
    let p = w.path();
    let dir = d(p);
    let root = gs(p, &["rev-parse", "HEAD"]);
    let c1 = commit(p, "f1.txt", "1", "c1");
    assert!(g(p, &["push", "-q"]));
    // a side branch with a commit, merged into main; one more local commit
    assert!(g(p, &["checkout", "-q", "-b", "feat"]));
    let s1 = commit(p, "s.txt", "s", "side");
    assert!(g(p, &["checkout", "-q", "main"]));
    let c2 = commit(p, "f2.txt", "2", "c2");
    assert!(g(p, &["merge", "-q", "--no-ff", "feat", "-m", "merge feat"]));
    let m = gs(p, &["rev-parse", "HEAD"]);
    let c3 = commit(p, "f3.txt", "3", "c3");
    // another branch with the same change as c3 (cherry-picked there) and one that is different
    assert!(g(p, &["checkout", "-q", "-b", "other", &root]));
    assert!(g(p, &["cherry-pick", &c3]));
    let o_same = gs(p, &["rev-parse", "HEAD"]);
    let o_diff = commit(p, "o.txt", "o", "other only");
    assert!(g(p, &["checkout", "-q", "main"]));

    let f = facts(&dir, &[root.clone(), c1.clone(), c2.clone(), m.clone(), c3.clone(), o_same.clone(), o_diff.clone(), s1.clone()]).unwrap();
    let by = |h: &str| f.items.iter().find(|i| i.hash == h).unwrap();
    assert_eq!(f.branch.as_deref(), Some("main"));
    assert_eq!(f.head.as_deref(), Some(c3.as_str()));
    assert_eq!(f.upstream.as_deref(), Some("origin/main"));
    assert!(!f.detached && f.operation.is_none() && !f.dirty);
    assert!(by(&root).root && by(&root).pushed && by(&root).on_head);
    assert!(by(&c1).pushed && by(&c1).on_head && !by(&c1).merge);
    assert!(!by(&c2).pushed && by(&c2).on_head && by(&c2).merge_above, "c2 has the merge above it");
    assert!(by(&m).merge && by(&m).on_head && !by(&m).merge_above, "the merge itself has nothing above it but c3");
    assert!(!by(&c3).pushed && !by(&c3).merge_above && by(&c3).applied);
    assert!(by(&c2).merge_above && !by(&c3).merge_above);
    assert!(!by(&o_same).on_head && by(&o_same).applied, "same patch as c3: already applied by git cherry");
    assert!(!by(&o_diff).on_head && !by(&o_diff).applied);
    assert!(by(&s1).on_head, "a commit that came in with the merge is on the branch");
    f.items.iter().for_each(|i| assert_eq!(i.hash.len(), 40));
    assert_eq!((by(&c3).above, by(&m).above, by(&c2).above, by(&o_diff).above), (0, 1, 3, 0), "commits between the commit and HEAD");
    let paths = tracked_paths(&dir).unwrap();
    assert!(paths.contains(&"a.txt".to_string()) && paths.contains(&"f3.txt".to_string()));
    // dirty tree and no upstream
    write(p, "a.txt", "changed\n");
    assert!(facts(&dir, std::slice::from_ref(&c3)).unwrap().dirty);
    assert!(facts(&dir, &["zzzzzzz".into()]).is_err());
    assert!(facts(&dir, &["--output=x".into()]).is_err());
    let many: Vec<String> = (0..201).map(|_| c3.clone()).collect();
    assert!(facts(&dir, &many).is_err());
    // without an upstream a commit is pushed when some remote branch has it
    assert!(g(p, &["checkout", "-q", "--", "a.txt"]));
    assert!(g(p, &["checkout", "-q", "other"]));
    let fo = facts(&dir, &[o_diff.clone(), root.clone()]).unwrap();
    assert!(fo.upstream.is_none());
    assert!(!fo.items[0].pushed && fo.items[1].pushed, "root is on origin/main, the commit of `other` is nowhere");
}

#[test]
fn unique_commits_are_the_ones_no_other_branch_has() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    assert!(g(p, &["branch", "old"]));
    let a = commit(p, "x", "x", "only here 1");
    let b = commit(p, "y", "y", "only here 2");
    let mut u = unique_to_head(&dir).unwrap();
    u.sort();
    let mut want = vec![a, b];
    want.sort();
    assert_eq!(u, want, "main is ahead of `old`: its two commits are its own");
    assert!(g(p, &["checkout", "-q", "-b", "feat"]));
    let c = commit(p, "z", "z", "feat only");
    assert_eq!(unique_to_head(&dir).unwrap(), vec![c.clone()], "feat branched from main: main's commits are shared now");
    assert!(g(p, &["checkout", "-q", "main"]));
    assert!(unique_to_head(&dir).unwrap().is_empty(), "everything on main is on feat too");
    assert!(g(p, &["checkout", "-q", "--detach", "feat"]));
    assert!(unique_to_head(&dir).unwrap().is_empty(), "detached on the tip of feat: feat has it");
    assert!(g(p, &["checkout", "-q", "--detach", "main"]));
    assert!(g(p, &["commit", "-q", "--allow-empty", "-m", "detached work"]));
    assert_eq!(unique_to_head(&dir).unwrap().len(), 1, "a commit made while detached belongs to no branch");
    let e = tempfile::tempdir().unwrap();
    assert!(g(e.path(), &["init", "-q"]));
    assert!(unique_to_head(&d(e.path())).unwrap().is_empty());
}

// ---------------------------------------------------------------------------------------------
// cherry-pick
// ---------------------------------------------------------------------------------------------

fn two_branches() -> Option<(TempDir, Vec<String>)> {
    let r = repo()?;
    let p = r.path();
    assert!(g(p, &["checkout", "-q", "-b", "feat"]));
    let c1 = commit(p, "f1.txt", "one\n", "feat 1");
    let c2 = commit(p, "f2.txt", "two\n", "feat 2");
    let c3 = commit(p, "f3.txt", "three\n", "feat 3");
    assert!(g(p, &["checkout", "-q", "main"]));
    Some((r, vec![c1, c2, c3]))
}

#[test]
fn cherry_pick_several_commits_in_order() {
    let Some((r, c)) = two_branches() else { return };
    let p = r.path();
    let dir = d(p);
    let o = pick(&dir, &pick_req("cherry-pick", &[&c[0], &c[2]])).unwrap();
    assert_eq!(o.status, "ok", "{}", o.output);
    assert_eq!(subjects(p, "-3"), ["feat 3", "feat 1", "init"], "oldest first: the later one ends up on top");
    assert!(read_file(p, "f1.txt").contains("one") && read_file(p, "f3.txt").contains("three") && !p.join("f2.txt").exists());
    assert!(status_of(p).is_empty());
    // already applied: refused up front, nothing changes
    let before = gs(p, &["rev-parse", "HEAD"]);
    let e = pick(&dir, &pick_req("cherry-pick", &[&c[0]])).unwrap_err();
    assert!(e.contains("已经在当前分支上"), "{e}");
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), before);
    // a commit of the branch itself, a duplicate, a bad hash, an option
    assert!(pick(&dir, &pick_req("cherry-pick", &[&before])).is_err());
    assert!(pick(&dir, &pick_req("cherry-pick", &[&c[1], &c[1]])).is_err());
    assert!(pick(&dir, &pick_req("cherry-pick", &["zzzzzzz"])).is_err());
    assert!(pick(&dir, &pick_req("cherry-pick", &["--abort"])).is_err());
    assert!(pick(&dir, &pick_req("cherry-pick", &[])).is_err());
    assert!(pick(&dir, &pick_req("rebase", &[&c[1]])).is_err());
}

#[test]
fn cherry_pick_refuses_merge_commits() {
    let Some(r) = repo() else { return };
    let p = r.path();
    assert!(g(p, &["checkout", "-q", "-b", "feat"]));
    commit(p, "f.txt", "f", "feat");
    assert!(g(p, &["checkout", "-q", "main"]));
    commit(p, "m.txt", "m", "main");
    assert!(g(p, &["merge", "-q", "--no-ff", "feat", "-m", "merge"]));
    let merge = gs(p, &["rev-parse", "HEAD"]);
    assert!(g(p, &["checkout", "-q", "-b", "elsewhere", "HEAD~2"]));
    let e = pick(&d(p), &pick_req("cherry-pick", &[&merge])).unwrap_err();
    assert!(e.contains("合并提交"), "{e}");
}

#[test]
fn cherry_pick_conflict_stops_and_can_be_skipped_continued_or_aborted() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    assert!(g(p, &["checkout", "-q", "-b", "feat"]));
    let f1 = commit(p, "a.txt", &nine(&[(2, "FEAT")]), "feat: line 2");
    let f2 = commit(p, "b.txt", "b\n", "feat: b");
    assert!(g(p, &["checkout", "-q", "main"]));
    commit(p, "a.txt", &nine(&[(2, "MAIN")]), "main: line 2");
    let base = gs(p, &["rev-parse", "HEAD"]);

    // the first one conflicts: the operation waits
    let o = pick(&dir, &pick_req("cherry-pick", &[&f1, &f2])).unwrap();
    assert_eq!(o.status, "conflict");
    assert_eq!(o.files, vec!["a.txt".to_string()]);
    assert_eq!(operation_of(&dir).as_deref(), Some("cherry-pick"));
    let st = gitops::status(&dir, false).unwrap();
    assert_eq!(st.operation.as_deref(), Some("cherry-pick"));
    assert_eq!(st.op_detail.as_ref().unwrap().kind, "cherry-pick");
    // a second operation while one is going is refused
    assert!(pick(&dir, &pick_req("cherry-pick", &[&f2])).unwrap_err().contains("优选"));
    assert!(gitbranch::check_skip(&dir).is_ok());
    // skip: the conflicting commit is dropped, the next one is picked
    let s = gitbranch::skip_operation(&dir).unwrap();
    assert_eq!(s.status, "ok", "{}", s.output);
    assert!(operation_of(&dir).is_none());
    assert_eq!(subjects(p, "-2"), ["feat: b", "main: line 2"]);
    assert!(read_file(p, "a.txt").contains("MAIN") && p.join("b.txt").exists());
    assert!(gitbranch::skip_operation(&dir).is_err(), "nothing to skip");

    // abort puts everything back
    assert!(g(p, &["reset", "-q", "--hard", &base]));
    let o = pick(&dir, &pick_req("cherry-pick", &[&f1])).unwrap();
    assert_eq!(o.status, "conflict");
    gitbranch::abort_operation(&dir).unwrap();
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), base);
    assert!(status_of(p).is_empty() && operation_of(&dir).is_none());

    // resolve by hand, then continue
    let o = pick(&dir, &pick_req("cherry-pick", &[&f1, &f2])).unwrap();
    assert_eq!(o.status, "conflict");
    write(p, "a.txt", &nine(&[(2, "BOTH")]));
    assert!(g(p, &["add", "a.txt"]));
    let c = gitbranch::continue_operation(&dir).unwrap();
    assert_eq!(c.status, "ok", "{}", c.output);
    assert_eq!(subjects(p, "-3"), ["feat: b", "feat: line 2", "main: line 2"]);
    assert!(read_file(p, "a.txt").contains("BOTH"));
}

#[test]
fn cherry_pick_with_local_changes_in_the_way_offers_a_smart_run() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    assert!(g(p, &["checkout", "-q", "-b", "feat"]));
    let f = commit(p, "a.txt", &nine(&[(5, "FEAT")]), "feat: line 5");
    assert!(g(p, &["checkout", "-q", "main"]));
    write(p, "a.txt", &nine(&[(5, "LOCAL")]));
    let o = pick(&dir, &pick_req("cherry-pick", &[&f])).unwrap();
    assert_eq!(o.status, "would_overwrite", "{}", o.output);
    assert!(o.files.iter().any(|x| x == "a.txt"));
    assert_eq!(gs(p, &["log", "-1", "--format=%s"]), "init", "nothing happened");
    assert!(read_file(p, "a.txt").contains("LOCAL"));
    // smart: stash, pick, pop: the pop conflicts with the pick (same line): the stash stays
    let o = pick(&dir, &PickRequest { smart: true, ..pick_req("cherry-pick", &[&f]) }).unwrap();
    assert_eq!(o.status, "ok");
    assert!(o.stash_conflict, "the local edit and the pick touch the same line");
    assert!(!gs(p, &["stash", "list"]).is_empty(), "the stash is kept");
    // an edit elsewhere in the file is restored cleanly
    assert!(g(p, &["reset", "-q", "--hard", "HEAD~1"]));
    assert!(g(p, &["stash", "drop", "-q"]));
    write(p, "a.txt", &nine(&[(1, "TOP")]));
    let o = pick(&dir, &PickRequest { smart: true, ..pick_req("cherry-pick", &[&f]) }).unwrap();
    assert_eq!((o.status.as_str(), o.stashed, o.stash_conflict), ("ok", true, false), "{}", o.output);
    let text = read_file(p, "a.txt");
    assert!(text.contains("TOP") && text.contains("FEAT"));
    assert!(gs(p, &["stash", "list"]).is_empty());
}

#[test]
fn commits_refused_in_the_middle_are_as_if_nothing_had_happened() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    commit(p, "c.txt", "c\n", "c");
    assert!(g(p, &["checkout", "-q", "-b", "feat"]));
    let one = commit(p, "f1.txt", "one\n", "feat 1");
    let two = commit(p, "c.txt", "c2\n", "feat 2");
    assert!(g(p, &["checkout", "-q", "main"]));
    // only the second commit touches the file with local changes
    write(p, "c.txt", "c\nlocal\n");
    let before = gs(p, &["rev-parse", "HEAD"]);
    let o = pick(&dir, &pick_req("cherry-pick", &[&one, &two])).unwrap();
    assert_eq!((o.status.as_str(), o.files.clone()), ("would_overwrite", vec!["c.txt".to_string()]), "{}", o.output);
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), before);
    assert!(operation_of(&dir).is_none());
    assert_eq!(read_file(p, "c.txt"), "c\nlocal\n");
    // the smart run that is offered then applies both (here the local change conflicts with the second)
    let o = pick(&dir, &PickRequest { smart: true, ..pick_req("cherry-pick", &[&one, &two]) }).unwrap();
    assert_eq!((o.status.as_str(), o.stashed, o.stash_conflict, o.stash_kept), ("ok", true, true, true), "{}", o.output);
    assert_eq!(o.stash_sha, Some(gs(p, &["rev-parse", "stash@{0}"])));
    assert_eq!(subjects(p, "-2"), ["feat 2", "feat 1"]);
    // the same for a revert
    assert!(g(p, &["reset", "-q", "--hard"]));
    let head = gs(p, &["rev-parse", "HEAD"]);
    write(p, "f1.txt", "local\n");
    let two = gs(p, &["rev-parse", "HEAD"]);
    let one = gs(p, &["rev-parse", "HEAD~1"]);
    let o = pick(&dir, &pick_req("revert", &[&two, &one])).unwrap();
    assert_eq!(o.status, "would_overwrite", "{}", o.output);
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), head);
    assert_eq!(read_file(p, "f1.txt"), "local\n");
    // a sequence that somebody else left between two commits is seen, and can be ended
    assert!(!g(p, &["revert", "--no-edit", &two, &one]));
    assert_eq!(operation_of(&dir).as_deref(), Some("revert"));
    gitbranch::abort_operation(&dir).unwrap();
    assert!(operation_of(&dir).is_none());
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), head);
}

// ---------------------------------------------------------------------------------------------
// revert
// ---------------------------------------------------------------------------------------------

#[test]
fn revert_one_and_several_commits() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let c1 = commit(p, "one.txt", "1\n", "add one");
    let c2 = commit(p, "two.txt", "2\n", "add two");
    let c3 = commit(p, "three.txt", "3\n", "add three");
    let o = pick(&dir, &pick_req("revert", &[&c3, &c1])).unwrap();
    assert_eq!(o.status, "ok", "{}", o.output);
    assert_eq!(subjects(p, "-3"), ["Revert \"add one\"", "Revert \"add three\"", "add three"], "newest first, git's own messages");
    assert!(!p.join("one.txt").exists() && !p.join("three.txt").exists() && p.join("two.txt").exists());
    assert!(status_of(p).is_empty());
    let _ = c2;
    assert!(pick(&dir, &pick_req("revert", &["zzzzzzz"])).is_err());
}

#[test]
fn revert_of_a_merge_needs_its_mainline() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    assert!(g(p, &["checkout", "-q", "-b", "feat"]));
    commit(p, "feature.txt", "f\n", "feature work");
    assert!(g(p, &["checkout", "-q", "main"]));
    commit(p, "main.txt", "m\n", "main work");
    assert!(g(p, &["merge", "-q", "--no-ff", "feat", "-m", "merge feat"]));
    let merge = gs(p, &["rev-parse", "HEAD"]);
    let e = pick(&dir, &pick_req("revert", &[&merge])).unwrap_err();
    assert!(e.contains("主线父提交"), "{e}");
    let bad = PickRequest { mainline: Some(3), ..pick_req("revert", &[&merge]) };
    assert!(pick(&dir, &bad).is_err());
    let other = commit(p, "x.txt", "x", "x");
    let two = PickRequest { mainline: Some(1), ..pick_req("revert", &[&merge, &other]) };
    assert!(pick(&dir, &two).unwrap_err().contains("单独还原"));
    // mainline 1: the main line is kept, what the branch brought in goes away
    let ok = PickRequest { mainline: Some(1), ..pick_req("revert", &[&merge]) };
    let o = pick(&dir, &ok).unwrap();
    assert_eq!(o.status, "ok", "{}", o.output);
    assert!(!p.join("feature.txt").exists() && p.join("main.txt").exists());
    assert!(gs(p, &["log", "-1", "--format=%s"]).starts_with("Revert \"merge feat\""));
    // mainline 2 on a fresh merge keeps the branch's side instead
    assert!(g(p, &["reset", "-q", "--hard", &merge]));
    let ok2 = PickRequest { mainline: Some(2), ..pick_req("revert", &[&merge]) };
    assert_eq!(pick(&dir, &ok2).unwrap().status, "ok");
    assert!(p.join("feature.txt").exists() && !p.join("main.txt").exists(), "with the branch as the mainline, the main line's work is what is undone");
}

#[test]
fn revert_conflict_is_an_operation_that_can_be_skipped_or_aborted() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let c1 = commit(p, "a.txt", &nine(&[(3, "FIRST")]), "line 3 first");
    commit(p, "a.txt", &nine(&[(3, "SECOND")]), "line 3 second");
    let head = gs(p, &["rev-parse", "HEAD"]);
    let o = pick(&dir, &pick_req("revert", &[&c1])).unwrap();
    assert_eq!(o.status, "conflict");
    assert_eq!(operation_of(&dir).as_deref(), Some("revert"));
    let st = gitops::status(&dir, false).unwrap();
    assert_eq!(st.operation.as_deref(), Some("revert"));
    assert_eq!(st.op_detail.as_ref().unwrap().kind, "revert");
    assert!(st.op_detail.as_ref().unwrap().target.is_some());
    assert!(gitbranch::check_skip(&dir).is_ok());
    let c = gitbranch::skip_operation(&dir).unwrap();
    assert_eq!(c.status, "ok");
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), head);
    assert!(operation_of(&dir).is_none());
    let o = pick(&dir, &pick_req("revert", &[&c1])).unwrap();
    assert_eq!(o.status, "conflict");
    gitbranch::abort_operation(&dir).unwrap();
    assert!(status_of(p).is_empty() && gs(p, &["rev-parse", "HEAD"]) == head);
    // the commit panel refuses while a revert is going
    let o = pick(&dir, &pick_req("revert", &[&c1])).unwrap();
    assert_eq!(o.status, "conflict");
    let e = gitops::commit(&dir, &gitops::CommitRequest { message: "x".into(), amend: false, no_verify: false, push: false, signoff: false, files: vec![] }, None, None).unwrap_err();
    assert!(e.contains("还原"), "{e}");
}

// ---------------------------------------------------------------------------------------------
// reset
// ---------------------------------------------------------------------------------------------

fn reset_req(target: &str, mode: &str) -> ResetRequest {
    ResetRequest { target: target.into(), mode: mode.into(), expect_head: None }
}

/// init, then c1 (x.txt), c2 (y.txt); a staged change, an unstaged change and an untracked file on top.
fn three() -> Option<(TempDir, [String; 3])> {
    let r = repo()?;
    let p = r.path();
    let c0 = gs(p, &["rev-parse", "HEAD"]);
    let c1 = commit(p, "x.txt", "x1\n", "c1");
    let c2 = commit(p, "y.txt", "y1\n", "c2");
    Some((r, [c0, c1, c2]))
}

#[test]
fn reset_plan_counts_what_leaves_the_branch() {
    let Some((_bare, w)) = with_remote() else { return };
    let p = w.path();
    let dir = d(p);
    let base = gs(p, &["rev-parse", "HEAD"]);
    commit(p, "p1.txt", "1", "pushed 1");
    assert!(g(p, &["push", "-q"]));
    commit(p, "l1.txt", "1", "local 1");
    commit(p, "l2.txt", "2", "local 2");
    write(p, "a.txt", "dirty\n");
    write(p, "new.txt", "u\n");
    let plan = reset_plan(&dir, &base).unwrap();
    assert_eq!((plan.cur.as_str(), plan.detached, plan.dropped, plan.dropped_pushed, plan.changed, plan.untracked, plan.same), ("main", false, 3, true, 1, 1, false));
    assert_eq!(plan.to, base[..7]);
    assert_eq!(plan.subject, "init");
    let pushed = gs(p, &["rev-parse", "HEAD~2"]);
    let plan = reset_plan(&dir, &pushed).unwrap();
    assert_eq!((plan.dropped, plan.dropped_pushed), (2, false), "only local commits leave: nothing pushed is dropped");
    let head = gs(p, &["rev-parse", "HEAD"]);
    let plan = reset_plan(&dir, &head).unwrap();
    assert!(plan.same && plan.dropped == 0 && !plan.dropped_pushed);
    assert!(g(p, &["checkout", "-q", "--detach", "HEAD"]));
    let plan = reset_plan(&dir, &base).unwrap();
    assert!(plan.detached && plan.cur == head[..7], "detached: the short hash stands for the branch");
    assert!(reset_plan(&dir, "zzzzzzz").is_err() && reset_plan(&dir, "--hard").is_err());
}

#[test]
fn reset_soft_keeps_changes_staged() {
    let Some((r, c)) = three() else { return };
    let p = r.path();
    let o = reset(&d(p), &reset_req(&c[1], "soft")).unwrap();
    assert_eq!((o.from.as_str(), o.to.as_str(), o.dropped, o.dirty_before), (c[2].as_str(), c[1].as_str(), 1, false));
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), c[1]);
    assert_eq!(status_of(p), "A  y.txt", "the change of c2 is staged");
    assert!(p.join("y.txt").exists());
}

#[test]
fn reset_mixed_keeps_changes_unstaged() {
    let Some((r, c)) = three() else { return };
    let p = r.path();
    reset(&d(p), &reset_req(&c[1], "mixed")).unwrap();
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), c[1]);
    assert_eq!(status_of(p), "?? y.txt", "unstaged: y.txt is a new file again");
    assert!(p.join("y.txt").exists());
}

#[test]
fn reset_hard_discards_changes_and_says_whether_there_were_any() {
    let Some((r, c)) = three() else { return };
    let p = r.path();
    write(p, "x.txt", "edited\n");
    write(p, "untracked.txt", "u");
    let o = reset(&d(p), &reset_req(&c[0], "hard")).unwrap();
    assert!(o.dirty_before, "the edit of x.txt is gone: no undo for it");
    assert_eq!(o.dropped, 2);
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), c[0]);
    assert!(!p.join("x.txt").exists() && !p.join("y.txt").exists());
    assert!(p.join("untracked.txt").exists(), "untracked files are left alone");
}

#[test]
fn reset_keep_keeps_local_changes_and_refuses_when_they_clash() {
    let Some((r, c)) = three() else { return };
    let p = r.path();
    let dir = d(p);
    // an edit of a file the reset does not touch survives
    write(p, "a.txt", &nine(&[(1, "mine")]));
    reset(&dir, &reset_req(&c[1], "keep")).unwrap();
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), c[1]);
    assert!(read_file(p, "a.txt").contains("mine") && !p.join("y.txt").exists());
    assert!(g(p, &["checkout", "-q", "--", "a.txt"]));
    assert!(g(p, &["reset", "-q", "--hard", &c[2]]));
    // an edit of a file the reset would change: refused, nothing moves
    write(p, "y.txt", "mine\n");
    let e = reset(&dir, &reset_req(&c[1], "keep")).unwrap_err();
    assert!(e.contains("「保留」模式拒绝重置"), "{e}");
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), c[2]);
    assert_eq!(read_file(p, "y.txt"), "mine\n");
}

#[test]
fn reset_refuses_bad_requests_and_a_moved_branch_for_the_undo() {
    let Some((r, c)) = three() else { return };
    let p = r.path();
    let dir = d(p);
    assert!(reset(&dir, &reset_req(&c[1], "banana")).is_err());
    assert!(reset(&dir, &reset_req("zzzzzzz", "soft")).is_err());
    assert!(reset(&dir, &reset_req("--hard", "soft")).is_err());
    // the undo of a reset: HEAD must still be where the reset left it
    reset(&dir, &reset_req(&c[1], "mixed")).unwrap();
    let late = commit(p, "late.txt", "l", "later work");
    let undo = ResetRequest { expect_head: Some(c[1].clone()), ..reset_req(&c[2], "mixed") };
    assert!(reset(&dir, &undo).unwrap_err().contains("又移动过"));
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), late);
    // ... and does work when it is
    assert!(g(p, &["reset", "-q", "--hard", &c[1]]));
    let undo = ResetRequest { expect_head: Some(c[1].clone()), ..reset_req(&c[2], "mixed") };
    reset(&dir, &undo).unwrap();
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), c[2]);
    // a merge in the way
    assert!(g(p, &["checkout", "-q", "-b", "feat", &c[0]]));
    commit(p, "a.txt", &nine(&[(2, "FEAT")]), "feat");
    assert!(g(p, &["checkout", "-q", "main"]));
    commit(p, "a.txt", &nine(&[(2, "MAIN")]), "main");
    assert!(!g(p, &["merge", "-q", "feat"]));
    assert!(reset(&dir, &reset_req(&c[1], "hard")).unwrap_err().contains("合并"));
}

#[test]
fn reset_of_a_detached_head_moves_head() {
    let Some((r, c)) = three() else { return };
    let p = r.path();
    assert!(g(p, &["checkout", "-q", "--detach", &c[2]]));
    reset(&d(p), &reset_req(&c[1], "hard")).unwrap();
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), c[1]);
    assert_eq!(gs(p, &["rev-parse", "main"]), c[2], "the branch stays where it was");
}

// ---------------------------------------------------------------------------------------------
// undo commit
// ---------------------------------------------------------------------------------------------

#[test]
fn undo_commit_stages_the_changes_and_returns_the_message() {
    let Some((_bare, w)) = with_remote() else { return };
    let p = w.path();
    let dir = d(p);
    write(p, "n.txt", "n\n");
    assert!(g(p, &["add", "n.txt"]));
    assert!(g(p, &["commit", "-q", "-m", "add n\n\nthe long explanation"]));
    let h = gs(p, &["rev-parse", "HEAD"]);
    let o = undo_commit(&dir).unwrap();
    assert_eq!((o.hash.as_str(), o.subject.as_str(), o.message.as_str()), (h.as_str(), "add n", "add n\n\nthe long explanation"));
    assert_eq!(status_of(p), "A  n.txt");
    assert_eq!(gs(p, &["log", "-1", "--format=%s"]), "init");
}

#[test]
fn undo_commit_is_refused_for_pushed_merge_root_and_operations() {
    let Some((_bare, w)) = with_remote() else { return };
    let p = w.path();
    let dir = d(p);
    // the latest commit is pushed
    let e = undo_commit(&dir).unwrap_err();
    assert!(e.contains("已经推送") || e.contains("第一个提交"), "{e}");
    commit(p, "a1.txt", "1", "local one");
    assert!(g(p, &["push", "-q"]));
    assert!(undo_commit(&dir).unwrap_err().contains("已经推送"));
    // a merge
    assert!(g(p, &["checkout", "-q", "-b", "feat"]));
    commit(p, "f.txt", "f", "feat");
    assert!(g(p, &["checkout", "-q", "main"]));
    commit(p, "m.txt", "m", "main");
    assert!(g(p, &["merge", "-q", "--no-ff", "feat", "-m", "merge"]));
    assert!(undo_commit(&dir).unwrap_err().contains("合并提交"));
    assert!(g(p, &["reset", "-q", "--hard", "HEAD~1"]));
    // an operation in progress
    assert!(g(p, &["checkout", "-q", "-b", "c1"]));
    let f = commit(p, "a.txt", &nine(&[(2, "A")]), "conflicting a");
    assert!(g(p, &["checkout", "-q", "main"]));
    commit(p, "a.txt", &nine(&[(2, "B")]), "conflicting b");
    assert!(!g(p, &["cherry-pick", &f]));
    assert!(undo_commit(&dir).unwrap_err().contains("优选"));
    assert!(g(p, &["cherry-pick", "--abort"]));
    // the only commit of a repository
    let r = tempfile::tempdir().unwrap();
    assert!(g(r.path(), &["init", "-q", "-b", "main"]));
    identity(r.path());
    commit(r.path(), "a", "a", "first");
    assert!(undo_commit(&d(r.path())).unwrap_err().contains("第一个提交"));
    let empty = tempfile::tempdir().unwrap();
    assert!(g(empty.path(), &["init", "-q"]));
    assert!(undo_commit(&d(empty.path())).is_err());
}

// ---------------------------------------------------------------------------------------------
// reword
// ---------------------------------------------------------------------------------------------

#[test]
fn reword_the_latest_commit_keeps_the_index_and_the_files() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    commit(p, "b.txt", "b\n", "typo in mesage");
    let tree = gs(p, &["rev-parse", "HEAD^{tree}"]);
    // a staged change and an unstaged change must stay exactly as they are
    write(p, "staged.txt", "s\n");
    assert!(g(p, &["add", "staged.txt"]));
    write(p, "a.txt", "edited\n");
    let h = gs(p, &["rev-parse", "HEAD"]);
    let o = reword(&dir, &h, "fix typo in message\n\nand a body\n").unwrap();
    assert_eq!(o.rewritten, 1);
    assert_eq!(gs(p, &["log", "-1", "--format=%B"]).trim_end(), "fix typo in message\n\nand a body");
    assert_eq!(gs(p, &["rev-parse", "HEAD^{tree}"]), tree, "only the message changed");
    assert_eq!(status_of(p), "M a.txt\nA  staged.txt".replace("M a.txt", " M a.txt"), "the staged and the unstaged change are as before");
    assert_ne!(gs(p, &["rev-parse", "HEAD"]), h);
    assert_eq!(o.head, gs(p, &["rev-parse", "HEAD"]));
}

#[test]
fn reword_an_older_commit_rewrites_the_ones_above_and_changes_nothing_else() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let root = gs(p, &["rev-parse", "HEAD"]);
    let c1 = author_commit(p, "one.txt", "Alice", "alice@example.com", "2024-03-01T10:00:00", "one with a tpyo");
    author_commit(p, "two.txt", "Bob", "bob@example.com", "2024-03-02T10:00:00", "two\n\nbody of two\n#hash line");
    author_commit(p, "three.txt", "Carol", "carol@example.com", "2024-03-03T10:00:00", "three");
    let before: Vec<String> = gs(p, &["log", "--format=%T %an %ae %ad %B", "--date=raw", "-3", "--reverse"]).lines().map(str::to_string).collect();
    let tip_tree = gs(p, &["rev-parse", "HEAD^{tree}"]);
    // dirty tree: untouched
    write(p, "a.txt", "dirty edit\n");
    write(p, "untracked.txt", "u");
    let o = reword(&dir, &c1, "one without the typo\n\n# not a comment, a heading\nsecond line").unwrap();
    assert_eq!(o.rewritten, 3);
    assert_eq!(subjects(p, "-4"), ["three", "two", "one without the typo", "init"]);
    assert_eq!(gs(p, &["rev-parse", "HEAD^{tree}"]), tip_tree);
    assert_eq!(gs(p, &["log", "-1", "--format=%B", &o.hash]).trim_end(), "one without the typo\n\n# not a comment, a heading\nsecond line", "a # line is kept (no comment stripping)");
    assert_eq!(gs(p, &["rev-parse", &format!("{}^", o.hash)]), root, "the parent of the reworded commit is the same");
    let after: Vec<String> = gs(p, &["log", "--format=%T %an %ae %ad %B", "--date=raw", "-3", "--reverse"]).lines().map(str::to_string).collect();
    // trees, authors and dates are the same; only the first message differs
    let head_of_line = |l: &str| l.split(' ').take(4).collect::<Vec<_>>().join(" ");
    assert_eq!(head_of_line(&before[0]), head_of_line(&after[0]));
    assert_eq!(&before[before.len() - 1], &after[after.len() - 1], "the last commit is the same apart from its hash");
    assert_eq!(gs(p, &["log", "-1", "--format=%B", "HEAD~1"]).trim_end(), "two\n\nbody of two\n#hash line", "messages above are kept as they were");
    assert_eq!(gs(p, &["log", "-1", "--format=%an <%ae>", "HEAD~1"]), "Bob <bob@example.com>");
    assert_eq!(gs(p, &["log", "-1", "--format=%an", "HEAD"]), "Carol");
    assert_eq!(read_file(p, "a.txt"), "dirty edit\n", "the working tree was never touched");
    assert!(p.join("untracked.txt").exists());
    assert_eq!(status_of(p), " M a.txt\n?? untracked.txt");
    assert_eq!(gs(p, &["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert!(gs(p, &["reflog", "-1", "--format=%gs"]).contains("reword"), "the reflog says what happened");
    assert!(operation_of(&dir).is_none());
}

#[test]
fn reword_the_root_commit_and_a_detached_head() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let root = gs(p, &["rev-parse", "HEAD"]);
    commit(p, "b.txt", "b", "second");
    let o = reword(&dir, &root, "initial commit").unwrap();
    assert_eq!(subjects(p, "-2"), ["second", "initial commit"]);
    assert_eq!(gs(p, &["rev-list", "--max-parents=0", "HEAD"]), o.hash);
    // detached HEAD: HEAD moves, the branch does not
    let main_before = gs(p, &["rev-parse", "main"]);
    assert!(g(p, &["checkout", "-q", "--detach", "HEAD"]));
    let head = gs(p, &["rev-parse", "HEAD"]);
    reword(&dir, &head, "second (detached)").unwrap();
    assert_eq!(gs(p, &["log", "-1", "--format=%s"]), "second (detached)");
    assert_eq!(gs(p, &["rev-parse", "main"]), main_before);
    assert_eq!(gs(p, &["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD");
}

#[test]
fn reword_is_refused_across_merges_for_pushed_commits_and_empty_messages() {
    let Some((_bare, w)) = with_remote() else { return };
    let p = w.path();
    let dir = d(p);
    let pushed = gs(p, &["rev-parse", "HEAD"]);
    let before = || gs(p, &["rev-parse", "HEAD"]);
    assert!(reword(&dir, &pushed, "new").unwrap_err().contains("已经推送"), "the latest commit is pushed");
    assert_eq!(before(), pushed);
    let below = commit(p, "below.txt", "b", "below the merge");
    assert!(g(p, &["checkout", "-q", "-b", "feat"]));
    let on_side = commit(p, "f.txt", "f", "side");
    assert!(g(p, &["checkout", "-q", "main"]));
    let main1 = commit(p, "m.txt", "m", "main work");
    assert!(g(p, &["merge", "-q", "--no-ff", "feat", "-m", "merge feat"]));
    let merge = gs(p, &["rev-parse", "HEAD"]);
    let above = commit(p, "above.txt", "a", "above the merge");
    let h = before();
    // below the merge, and a commit that came in through the merge
    assert!(reword(&dir, &below, "x").unwrap_err().contains("合并"));
    assert!(reword(&dir, &main1, "x").unwrap_err().contains("合并"));
    assert!(reword(&dir, &on_side, "x").unwrap_err().contains("合并"));
    assert!(reword(&dir, &merge, "x").unwrap_err().contains("合并"), "a merge commit that is not the latest");
    assert_eq!(before(), h, "nothing changed");
    // the commit above the merge is fine; empty message, bad hash, other branch
    assert!(reword(&dir, &above, "  \n ").unwrap_err().contains("不能为空"));
    assert!(reword(&dir, "zzzzzzz", "x").is_err());
    assert!(reword(&dir, "--amend", "x").is_err());
    reword(&dir, &above, "above the merge (reworded)").unwrap();
    assert_eq!(gs(p, &["log", "-1", "--format=%s"]), "above the merge (reworded)");
    // the latest commit may be the merge itself
    assert!(g(p, &["reset", "-q", "--hard", &merge]));
    let o = reword(&dir, &merge, "merge feat (reworded)").unwrap();
    assert_eq!(gs(p, &["log", "-1", "--format=%s"]), "merge feat (reworded)");
    assert_eq!(gs(p, &["rev-list", "--parents", "-n", "1", "HEAD"]).split_whitespace().count(), 3, "still a merge: two parents");
    assert_eq!(o.rewritten, 1);
    // not on the current branch
    assert!(g(p, &["checkout", "-q", "-b", "elsewhere", &pushed]));
    assert!(reword(&dir, &merge, "x").unwrap_err().contains("不在当前分支"));
    // an operation in progress
    assert!(g(p, &["checkout", "-q", "main"]));
    assert!(g(p, &["reset", "-q", "--hard", &below]));
    let conflicting = {
        assert!(g(p, &["checkout", "-q", "-b", "c1", &pushed]));
        commit(p, "a.txt", &nine(&[(2, "A")]), "conflicting a")
    };
    assert!(g(p, &["checkout", "-q", "main"]));
    commit(p, "a.txt", &nine(&[(2, "B")]), "conflicting b");
    let head = before();
    assert!(!g(p, &["cherry-pick", &conflicting]));
    assert!(reword(&dir, &head, "x").unwrap_err().contains("优选"));
}

#[test]
fn reword_without_a_remote_branch_counts_commits_as_not_pushed() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let c1 = commit(p, "x", "x", "one");
    commit(p, "y", "y", "two");
    reword(&dir, &c1, "one!").unwrap();
    assert_eq!(subjects(p, "-3"), ["two", "one!", "init"]);
}

// ---------------------------------------------------------------------------------------------
// tags
// ---------------------------------------------------------------------------------------------

#[test]
fn tags_lightweight_annotated_invalid_and_taken() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let c1 = commit(p, "x", "x", "one");
    let c2 = commit(p, "y", "y", "two");
    let t = create_tag(&dir, "v1.0", &c1, None).unwrap();
    assert!(!t.annotated);
    assert_eq!(gs(p, &["rev-parse", "v1.0^{commit}"]), c1);
    assert_eq!(gs(p, &["cat-file", "-t", "v1.0"]), "commit", "a lightweight tag points at the commit itself");
    let t = create_tag(&dir, "v2.0", &c2[..10], Some("Release 2\n\nwith notes")).unwrap();
    assert!(t.annotated);
    assert_eq!(gs(p, &["cat-file", "-t", "v2.0"]), "tag");
    assert_eq!(gs(p, &["rev-parse", "v2.0^{commit}"]), c2);
    assert_eq!(gs(p, &["tag", "-n9", "-l", "v2.0"]).replace("    ", " ").split_whitespace().collect::<Vec<_>>().join(" "), "v2.0 Release 2 with notes");
    assert!(create_tag(&dir, "v3", &c2, Some("   ")).is_ok_and(|t| !t.annotated), "a blank message is a lightweight tag");
    // taken / invalid
    assert!(check_tag(&dir, "v1.0").unwrap().exists);
    assert!(create_tag(&dir, "v1.0", &c2, None).unwrap_err().contains("已经有"));
    assert_eq!(gs(p, &["rev-parse", "v1.0^{commit}"]), c1, "an existing tag is never moved");
    for bad in ["", "a b", "bad..name", "-x", "x~1", "a:b", "x.lock", "HEAD", "@", "/x", "x/"] {
        let c = check_tag(&dir, bad).unwrap();
        assert!(!c.valid && c.error.is_some(), "{bad:?} should be invalid");
        assert!(create_tag(&dir, bad, &c1, None).is_err());
    }
    let ok = check_tag(&dir, "release/2024-11").unwrap();
    assert!(ok.valid && !ok.exists);
    assert!(create_tag(&dir, "v9", "zzzzzzz", None).is_err());
    assert!(create_tag(&dir, "v9", "--force", None).is_err());
    // the identity is needed for an annotated tag
    let e = tempfile::tempdir().unwrap();
    assert!(g(e.path(), &["init", "-q", "-b", "main"]));
    let h = commit(e.path(), "a", "a", "first");
    // (a global identity of the machine may exist: only a refusal is asserted when there is none)
    if identity_ok(&d(e.path())).is_err() {
        assert!(create_tag(&d(e.path()), "v1", &h, Some("m")).unwrap_err().contains("user.name"));
    }
}

// ---------------------------------------------------------------------------------------------
// push up to a commit, compare two commits, files between revisions
// ---------------------------------------------------------------------------------------------

#[test]
fn push_up_to_a_commit_pushes_only_that_far() {
    let Some((bare, w)) = with_remote() else { return };
    let p = w.path();
    let dir = d(p);
    let c1 = commit(p, "1", "1", "one");
    let c2 = commit(p, "2", "2", "two");
    let c3 = commit(p, "3", "3", "three");
    let pv = gitbranch::push_preview_upto(&dir, None, None, None, Some(&c2)).unwrap();
    assert_eq!(pv.total, 2);
    assert_eq!(pv.commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), ["two", "one"]);
    let full = gitbranch::push_preview_upto(&dir, None, None, None, None).unwrap();
    assert_eq!(full.total, 3);
    let req = PushRequest { branch: None, remote: "origin".into(), target: "main".into(), set_upstream: true, tags: false, force_lease: false, commit: Some(c2.clone()) };
    let o = gitbranch::push(&dir, &req, None, None).unwrap();
    assert!(o.sync.ok, "{}", o.sync.output);
    assert!(o.sync.command.contains(&c2[..7]) && !o.sync.command.contains("-u"), "{}", o.sync.command);
    assert_eq!(gs(bare.path(), &["rev-parse", "main"]), c2, "the remote has c2, not c3");
    assert_eq!(gs(p, &["rev-parse", "main"]), c3, "the local branch is where it was");
    assert_eq!(gitbranch::push_preview_upto(&dir, None, None, None, None).unwrap().total, 1, "one commit is left to push");
    // a commit that is not on the branch, and one that does not exist
    assert!(g(p, &["checkout", "-q", "-b", "other", &c1]));
    let off = commit(p, "o", "o", "off branch");
    assert!(g(p, &["checkout", "-q", "main"]));
    assert!(gitbranch::push_preview_upto(&dir, None, None, None, Some(&off)).unwrap_err().contains("不在分支"));
    let bad = PushRequest { commit: Some(off), ..req.clone() };
    assert!(gitbranch::push(&dir, &bad, None, None).is_err());
    assert!(gitbranch::push_preview_upto(&dir, None, None, None, Some("zzzzzzz")).is_err());
    // to a new remote branch
    let nb = PushRequest { target: "release".into(), commit: Some(c1.clone()), ..req };
    let o = gitbranch::push(&dir, &nb, None, None).unwrap();
    assert!(o.sync.ok, "{}", o.sync.output);
    assert_eq!(gs(bare.path(), &["rev-parse", "release"]), c1);
}

#[test]
fn compare_two_commits_and_list_files_between_revisions() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let root = gs(p, &["rev-parse", "HEAD"]);
    let c1 = commit(p, "one.txt", "1\n", "one");
    let c2 = commit(p, "two.txt", "2\n", "two");
    assert!(g(p, &["checkout", "-q", "-b", "side", &c1]));
    let s1 = commit(p, "side.txt", "s\n", "side");
    let cmp = gitbranch::compare_commits(&dir, &c1, &c2).unwrap();
    assert_eq!((cmp.cur.as_str(), cmp.x.as_str()), (&c1[..7], &c2[..7]));
    assert_eq!((cmp.count_x, cmp.count_cur), (1, 0));
    assert_eq!(cmp.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["two.txt"]);
    let cmp = gitbranch::compare_commits(&dir, &s1, &c2).unwrap();
    assert_eq!((cmp.count_x, cmp.count_cur), (1, 1));
    let mut names: Vec<_> = cmp.files.iter().map(|f| (f.status.as_str(), f.path.as_str())).collect();
    names.sort();
    assert_eq!(names, [("A", "two.txt"), ("D", "side.txt")], "the files between the two commits themselves");
    assert!(gitbranch::compare_commits(&dir, "zzzzzzz", &c2).is_err() && gitbranch::compare_commits(&dir, "--x", &c2).is_err());
    // files between revisions, and the whole root commit against the empty tree
    let (files, total, trunc) = gitbranch::rev_files(&dir, Some(&root), &c2).unwrap();
    assert_eq!((total, trunc), (2, false));
    assert_eq!(files.len(), 2);
    let (files, ..) = gitbranch::rev_files(&dir, None, &root).unwrap();
    assert_eq!(files.iter().map(|f| (f.status.as_str(), f.path.as_str())).collect::<Vec<_>>(), [("A", "a.txt")]);
    assert!(gitbranch::rev_files(&dir, Some("nope"), &c2).is_err() && gitbranch::rev_files(&dir, None, "--x").is_err());
}

#[test]
fn skipping_needs_an_operation_that_can_be_skipped() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    assert!(gitbranch::check_skip(&dir).unwrap_err().contains("没有正在进行"));
    assert!(g(p, &["checkout", "-q", "-b", "feat"]));
    commit(p, "a.txt", &nine(&[(2, "FEAT")]), "feat");
    assert!(g(p, &["checkout", "-q", "main"]));
    commit(p, "a.txt", &nine(&[(2, "MAIN")]), "main");
    assert!(!g(p, &["merge", "-q", "feat"]));
    assert!(gitbranch::check_skip(&dir).unwrap_err().contains("合并不能跳过"));
}
