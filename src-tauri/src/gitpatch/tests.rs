//! Tests of patches and the file-level actions on temporary repositories: reading, applying (exact, fuzz, 3way, conflicts),
//! the changes of a commit (pick / revert, root commit, binary), the undo, creating patches, checking and applying them (also as commits).

use super::*;
use crate::git;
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

fn commit(dir: &Path, file: &str, text: &str, msg: &str) -> String {
    write(dir, file, text);
    assert!(g(dir, &["add", "-A"]));
    assert!(g(dir, &["commit", "-q", "-m", msg]));
    gs(dir, &["rev-parse", "HEAD"])
}

fn repo() -> Option<TempDir> {
    let t = tempfile::Builder::new().prefix("patch space ").tempdir().unwrap();
    if !g(t.path(), &["init", "-q", "-b", "main"]) {
        return None;
    }
    for (k, v) in [("user.name", "Tester"), ("user.email", "t@example.com"), ("core.autocrlf", "false")] {
        assert!(g(t.path(), &[ "config", k, v]));
    }
    Some(t)
}

fn lines(n: usize, prefix: &str) -> String {
    (1..=n).map(|i| format!("{prefix}{i}\n")).collect()
}

// ---------------------------------------------------------------------------------------------
// reading
// ---------------------------------------------------------------------------------------------

#[test]
fn a_quoted_path_is_read_back() {
    assert_eq!(unquote_c("\"a/\\303\\244\\\"x\\\".txt\""), "a/ä\"x\".txt");
    assert_eq!(unquote_c("plain/path.txt"), "plain/path.txt");
    assert_eq!(unquote_c("\"tab\\there\""), "tab\there");
}

#[test]
fn sections_are_split_per_file_with_renames_binaries_and_odd_names() {
    let text = "diff --git a/x.txt b/x.txt\nindex 1..2 100644\n--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-a\n+b\n\
diff --git a/old name.txt b/new name.txt\nsimilarity index 90%\nrename from old name.txt\nrename to new name.txt\n\
diff --git a/img.png b/img.png\nindex 1..2 100644\nGIT binary patch\nliteral 0\nHcmV?d00001\n\n\
diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\nindex 1..0\n--- a/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n\
diff --git \"a/\\344\\270\\255.txt\" \"b/\\344\\270\\255.txt\"\nnew file mode 100644\n--- /dev/null\n+++ \"b/\\344\\270\\255.txt\"\n@@ -0,0 +1 @@\n+z\n";
    let s = split_patch(text.as_bytes());
    let names: Vec<(&str, Option<&str>)> = s.iter().map(|x| (x.path.as_str(), x.from.as_deref())).collect();
    assert_eq!(names, vec![("x.txt", None), ("new name.txt", Some("old name.txt")), ("img.png", None), ("gone.txt", None), ("中.txt", None)]);
    assert!(s[0].text.starts_with(b"diff --git a/x.txt") && s[0].text.ends_with(b"+b\n"));
    assert_eq!(s.iter().map(|x| x.text.len()).sum::<usize>(), text.len());
    assert!(split_patch(b"no diff here\n").is_empty());
}

// ---------------------------------------------------------------------------------------------
// applying
// ---------------------------------------------------------------------------------------------

fn diff_of(dir: &Path, args: &[&str]) -> String {
    let mut a = vec!["diff", "--binary", "--full-index"];
    a.extend_from_slice(args);
    let o = git::git_command().arg("-C").arg(dir).args(a).output().unwrap();
    String::from_utf8_lossy(&o.stdout).into_owned()
}

#[test]
fn apply_goes_exact_then_fuzzy_then_three_way_and_says_why_it_fails() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let base = lines(30, "l");
    commit(p, "f.txt", &base, "base");
    // the change the patch makes: line 10
    let changed = base.replace("l10\n", "ten\n");
    write(p, "f.txt", &changed);
    let patch = diff_of(p, &["HEAD"]);
    assert!(g(p, &["checkout", "--", "f.txt"]));
    // exact
    let o = apply(&d(p), patch.as_bytes(), &ApplyOpts::default()).unwrap();
    assert_eq!((o.status.as_str(), o.method.as_str()), ("ok", "exact"));
    assert_eq!(read_file(p, "f.txt"), changed);
    // already applied: fails and says so
    let e = apply(&d(p), patch.as_bytes(), &ApplyOpts::default()).unwrap_err();
    assert!(e.contains("f.txt"), "{e}");
    // reverse
    let o = apply(&d(p), patch.as_bytes(), &ApplyOpts { reverse: true, ..Default::default() }).unwrap();
    assert_eq!(o.method, "exact");
    assert_eq!(read_file(p, "f.txt"), base);
    // a line two below changed (inside the 3 lines of context): exact fails, the fuzz copes
    write(p, "f.txt", &base.replace("l12\n", "twelve\n"));
    let o = apply(&d(p), patch.as_bytes(), &ApplyOpts::default()).unwrap();
    assert_eq!(o.method, "fuzz");
    assert_eq!(read_file(p, "f.txt"), base.replace("l12\n", "twelve\n").replace("l10\n", "ten\n"));
    // the same line changed differently: no clean way; without 3way the error names the file
    write(p, "f.txt", &base.replace("l10\n", "other\n"));
    assert!(apply(&d(p), patch.as_bytes(), &ApplyOpts::default()).is_err());
    assert_eq!(read_file(p, "f.txt"), base.replace("l10\n", "other\n"), "a refused patch leaves the file alone");
    // empty
    assert!(apply(&d(p), b"  \n", &ApplyOpts::default()).unwrap_err().contains("空"));
}

#[test]
fn a_three_way_apply_leaves_conflicts_for_the_conflict_list() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let base = lines(10, "l");
    commit(p, "f.txt", &base, "base");
    write(p, "f.txt", &base.replace("l5\n", "mine\n"));
    let patch = diff_of(p, &["HEAD"]);
    assert!(g(p, &["checkout", "--", "f.txt"]));
    // the file in the worktree was committed differently since: the patch (made against `base`) conflicts in the same line
    commit(p, "f.txt", &base.replace("l5\n", "theirs\n"), "other");
    let o = apply(&d(p), patch.as_bytes(), &ApplyOpts { three_way: true, ..Default::default() }).unwrap();
    assert_eq!((o.status.as_str(), o.method.as_str()), ("conflict", "3way"));
    assert_eq!(o.conflicted, vec!["f.txt"]);
    let t = read_file(p, "f.txt");
    assert!(t.contains("<<<<<<<") && t.contains("mine") && t.contains("theirs"));
    assert_eq!(crate::gitbranch::unmerged_files(&d(p)), vec!["f.txt"]);
}

// ---------------------------------------------------------------------------------------------
// the changes of a commit, and the undo
// ---------------------------------------------------------------------------------------------

#[test]
fn pick_and_revert_apply_the_changes_of_a_commit_to_the_selected_files_only() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let root = commit(p, "a.txt", "a1\n", "root");
    write(p, "b.txt", "b1\n");
    let c1 = commit(p, "a.txt", "a2\n", "change a, add b");
    let dir = d(p);
    // revert a.txt of c1 in the worktree: the commit is not touched, b.txt stays
    let o = apply_changes(&dir, &ChangesRequest { from: None, rev: c1.clone(), files: vec!["a.txt".into()], mode: "revert".into() }).unwrap();
    assert_eq!(o.status, "ok");
    assert_eq!(read_file(p, "a.txt"), "a1\n");
    assert_eq!(read_file(p, "b.txt"), "b1\n");
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), c1, "nothing is committed");
    // and pick it back
    let o = apply_changes(&dir, &ChangesRequest { from: None, rev: c1.clone(), files: vec!["a.txt".into()], mode: "pick".into() }).unwrap();
    assert_eq!(o.status, "ok");
    assert_eq!(read_file(p, "a.txt"), "a2
");
    write(p, "z.txt", "zz
");
    assert!(g(p, &["add", "z.txt"]));
    assert!(g(p, &["commit", "-q", "-m", "z"]));
    let _ = root;
    // a file the commit did not touch, an unknown commit, an unsafe path
    let e = apply_changes(&dir, &ChangesRequest { from: None, rev: c1.clone(), files: vec!["z.txt".into()], mode: "pick".into() }).unwrap_err();
    assert!(e.contains("没有更改"), "{e}");
    assert!(apply_changes(&dir, &ChangesRequest { from: None, rev: "nope".into(), files: vec!["a.txt".into()], mode: "pick".into() }).is_err());
    assert!(apply_changes(&dir, &ChangesRequest { from: None, rev: c1.clone(), files: vec!["../x".into()], mode: "pick".into() }).is_err());
    assert!(apply_changes(&dir, &ChangesRequest { from: None, rev: c1, files: vec![], mode: "pick".into() }).is_err());
}

#[test]
fn reverting_the_addition_of_a_file_in_the_root_commit_deletes_it_and_undo_brings_it_back() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let root = commit(p, "a.txt", "a1\n", "root");
    commit(p, "b.txt", "b\n", "b");
    let dir = d(p);
    let o = apply_changes(&dir, &ChangesRequest { from: None, rev: root.clone(), files: vec!["a.txt".into()], mode: "revert".into() }).unwrap();
    assert_eq!(o.status, "ok");
    assert!(!p.join("a.txt").exists());
    let id = o.undo_id.clone().expect("undo");
    // a file that changed after the action is not overwritten by the undo
    write(p, "a.txt", "mine\n");
    assert!(undo(&dir, &id).unwrap_err().contains("又改过"));
    std::fs::remove_file(p.join("a.txt")).unwrap();
    assert_eq!(undo(&dir, &id).unwrap(), 1);
    assert_eq!(read_file(p, "a.txt"), "a1\n");
    assert!(undo(&dir, &id).is_err(), "an undo is used once");
    // picking the file into a worktree that has it already: nothing changes
    let o = apply_changes(&dir, &ChangesRequest { from: None, rev: root, files: vec!["a.txt".into()], mode: "pick".into() }).unwrap();
    assert!(o.status == "ok" && o.undo_id.is_none());
    assert_eq!(read_file(p, "a.txt"), "a1\n");
}

#[test]
fn a_pick_over_local_changes_conflicts_and_undo_puts_file_and_index_back() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let base = lines(8, "l");
    commit(p, "f.txt", &base, "base");
    let c = commit(p, "f.txt", &base.replace("l4\n", "from-commit\n"), "c");
    assert!(g(p, &["reset", "-q", "--hard", "HEAD~1"]));
    write(p, "f.txt", &base.replace("l4\n", "local\n"));
    assert!(g(p, &["add", "f.txt"]));
    write(p, "f.txt", &base.replace("l4\n", "local\n").replace("l8\n", "local8\n"));
    let before = read_file(p, "f.txt");
    let dir = d(p);
    // the file differs from the index: plain apply fails (same line), 3way refuses a file that does not match the index
    let r1 = apply_changes(&dir, &ChangesRequest { from: None, rev: c.clone(), files: vec!["f.txt".into()], mode: "pick".into() });
    match r1 {
        Ok(o) => {
            assert_eq!(o.status, "conflict");
            let id = o.undo_id.unwrap();
            undo(&dir, &id).unwrap();
            assert_eq!(read_file(p, "f.txt"), before);
            assert!(crate::gitbranch::unmerged_files(&dir).is_empty());
            assert_eq!(gs(p, &["diff", "--cached", "--name-only"]), "f.txt", "the staged version is back");
        }
        Err(e) => assert!(e.contains("f.txt") || e.contains("index"), "{e}"),
    }
    assert!(read_file(p, "f.txt").contains("local8"));
}

#[test]
fn get_versions_writes_old_contents_and_can_be_undone() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let c1 = commit(p, "a.txt", "one\n", "1");
    commit(p, "a.txt", "two\n", "2");
    write(p, "a.txt", "dirty\n");
    let dir = d(p);
    let o = get_versions(&dir, &c1, &[VersionFile { file: "a.txt".into(), rev_path: "a.txt".into() }]).unwrap();
    assert_eq!(o.restored, 1);
    assert_eq!(o.were_dirty, vec!["a.txt"]);
    assert_eq!(read_file(p, "a.txt"), "one\n");
    assert_eq!(undo(&dir, &o.undo_id.unwrap()).unwrap(), 1);
    assert_eq!(read_file(p, "a.txt"), "dirty\n");
    assert!(get_versions(&dir, &c1, &[VersionFile { file: "a.txt".into(), rev_path: "missing.txt".into() }]).is_err());
    assert!(get_versions(&dir, "zzzz", &[VersionFile { file: "a.txt".into(), rev_path: "a.txt".into() }]).is_err());
}

// ---------------------------------------------------------------------------------------------
// creating patches
// ---------------------------------------------------------------------------------------------

#[test]
fn a_patch_of_selected_files_covers_tracked_staged_untracked_and_binary_and_applies_elsewhere() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "t.txt", "t1\n", "base");
    commit(p, "bin.dat", "x", "bin");
    write(p, "t.txt", "t2\n");
    write(p, "new file.txt", "fresh\nline\n");
    write(p, "中文 ✓.txt", "unicode\n");
    std::fs::write(p.join("bin.dat"), [0u8, 1, 2, 255, 0, 7]).unwrap();
    assert!(g(p, &["add", "t.txt"]));
    write(p, "t.txt", "t3\n");
    let sels = vec![
        PatchSel { path: "t.txt".into(), from: None, patch: None, untracked: false },
        PatchSel { path: "bin.dat".into(), from: None, patch: None, untracked: false },
        PatchSel { path: "new file.txt".into(), from: None, patch: None, untracked: true },
        PatchSel { path: "中文 ✓.txt".into(), from: None, patch: None, untracked: true },
    ];
    let t = create_patch(&d(p), &sels).unwrap();
    assert_eq!((t.files, t.binary), (4, 1));
    // another clone of the base: the patch applies and gives the same files byte for byte
    let o = tempfile::Builder::new().prefix("other ").tempdir().unwrap();
    let q = o.path().join("c");
    assert!(g(o.path(), &["clone", "-q", "-c", "core.autocrlf=false", &d(p), &d(&q)]));
    assert!(g(&q, &["config", "user.name", "T"]) && g(&q, &["config", "user.email", "t@e.c"]));
    let c = check_patch(&d(&q), &t.text).unwrap();
    assert!(c.clean, "{}", c.problem);
    let kinds: Vec<(&str, &str, bool)> = c.files.iter().map(|f| (f.path.as_str(), f.kind.as_str(), f.binary)).collect();
    assert!(kinds.contains(&("t.txt", "modified", false)) && kinds.contains(&("bin.dat", "modified", true)));
    assert!(kinds.contains(&("new file.txt", "added", false)) && kinds.contains(&("中文 ✓.txt", "added", false)), "{kinds:?}");
    let out = apply_patch(&d(&q), &PatchApplyRequest { text: t.text.clone(), three_way: true, index: false, as_commits: false }).unwrap();
    assert_eq!(out.status, "ok");
    assert_eq!(read_file(&q, "t.txt"), "t3\n");
    assert_eq!(read_file(&q, "new file.txt"), "fresh\nline\n");
    assert_eq!(read_file(&q, "中文 ✓.txt"), "unicode\n");
    assert_eq!(std::fs::read(q.join("bin.dat")).unwrap(), vec![0u8, 1, 2, 255, 0, 7]);
    assert!(out.undo_id.is_some());
    // undo removes the new files again
    undo(&d(&q), &out.undo_id.unwrap()).unwrap();
    assert!(!q.join("new file.txt").exists() && !q.join("中文 ✓.txt").exists());
    assert_eq!(read_file(&q, "t.txt"), "t1\n");
    // nothing selected / nothing to say
    assert!(create_patch(&d(p), &[]).is_err());
    assert!(create_patch(&d(p), &[PatchSel { path: "nope.txt".into(), from: None, patch: None, untracked: false }]).is_err());
}

#[test]
fn a_patch_with_only_some_blocks_is_used_as_given() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "f.txt", &lines(5, "l"), "base");
    let text = "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@\n-l1\n+one\n l2\n l3\n";
    let t = create_patch(&d(p), &[PatchSel { path: "f.txt".into(), from: None, patch: Some(text.into()), untracked: false }]).unwrap();
    assert_eq!(t.text, text);
}

#[test]
fn check_patch_describes_files_and_reports_what_does_not_apply() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "old.txt", &lines(20, "line "), "base");
    commit(p, "gone.txt", "bye\n", "gone");
    assert!(g(p, &["mv", "old.txt", "new.txt"]));
    assert!(g(p, &["rm", "-q", "gone.txt"]));
    write(p, "added.txt", "a\n");
    assert!(g(p, &["add", "-A"]));
    let patch = gs(p, &["diff", "--cached", "-M", "--binary"]) + "\n";
    assert!(g(p, &["reset", "-q", "--hard"]));
    let c = check_patch(&d(p), &patch).unwrap();
    let k: Vec<(&str, &str)> = c.files.iter().map(|f| (f.path.as_str(), f.kind.as_str())).collect();
    assert!(k.contains(&("new.txt", "renamed")) && k.contains(&("gone.txt", "deleted")) && k.contains(&("added.txt", "added")), "{k:?}");
    assert_eq!(c.files.iter().find(|f| f.path == "new.txt").unwrap().from.as_deref(), Some("old.txt"));
    assert!(c.clean);
    // applied once, it no longer applies: not clean, and the problem says which file
    let o = apply_patch(&d(p), &PatchApplyRequest { text: patch.clone(), three_way: false, index: true, as_commits: false }).unwrap();
    assert_eq!(o.status, "ok");
    assert_eq!(gs(p, &["diff", "--cached", "--name-only", "--no-renames"]).lines().count(), 4, "--index stages the result");
    let c = check_patch(&d(p), &patch).unwrap();
    assert!(!c.clean && !c.problem.is_empty());
    let e = apply_patch(&d(p), &PatchApplyRequest { text: patch, three_way: false, index: false, as_commits: false }).unwrap_err();
    assert!(e.contains("不能干净地应用"), "{e}");
    assert!(check_patch(&d(p), "hello, not a patch").unwrap_err().contains("不是一个补丁"));
    assert!(check_patch(&d(p), "").is_err());
}

#[test]
fn commits_become_format_patch_files_that_apply_as_commits_and_stop_on_conflicts() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "f.txt", &lines(6, "l"), "base");
    let c1 = commit(p, "f.txt", &lines(6, "l").replace("l2\n", "two\n"), "Change line two: with colon");
    let c2 = commit(p, "g.txt", "g\n", "Add g");
    let files = commit_patches(&d(p), &[c1.clone(), c2.clone()]).unwrap();
    assert_eq!(files.len(), 2);
    assert!(files[0].name.starts_with("0001-Change-line-two") && files[0].name.ends_with(".patch"), "{}", files[0].name);
    assert!(files[0].text.starts_with("From "));
    let joined: String = files.iter().map(|f| f.text.clone()).collect();
    // a clone at the base applies both as commits
    let o = tempfile::Builder::new().prefix("am ").tempdir().unwrap();
    let q = o.path().join("c");
    assert!(g(o.path(), &["clone", "-q", "-c", "core.autocrlf=false", &d(p), &d(&q)]));
    assert!(g(&q, &["reset", "-q", "--hard", "HEAD~2"]));
    for (k, v) in [("user.name", "Applier"), ("user.email", "a@e.c")] {
        assert!(g(&q, &["config", k, v]));
    }
    let c = check_patch(&d(&q), &joined).unwrap();
    assert!(c.mbox);
    assert_eq!(c.subjects, vec!["Change line two: with colon", "Add g"]);
    // as commits needs a clean worktree
    write(&q, "dirt.txt", "x");
    assert!(g(&q, &["add", "dirt.txt"]));
    let e = apply_patch(&d(&q), &PatchApplyRequest { text: joined.clone(), three_way: true, index: false, as_commits: true }).unwrap_err();
    assert!(e.contains("干净"), "{e}");
    assert!(g(&q, &["reset", "-q", "--hard"]));
    let out = apply_patch(&d(&q), &PatchApplyRequest { text: joined.clone(), three_way: true, index: false, as_commits: true }).unwrap();
    assert_eq!((out.status.as_str(), out.commits), ("ok", 2));
    assert_eq!(gs(&q, &["log", "--format=%s", "-2"]), "Add g\nChange line two: with colon");
    assert_eq!(gs(&q, &["log", "-1", "--format=%an"]), "Tester", "the author of the patch stays");
    // a plain patch is not a mail
    let plain = gs(p, &["diff", "HEAD~1", "HEAD", "--binary"]) + "\n";
    let e = apply_patch(&d(&q), &PatchApplyRequest { text: plain, three_way: true, index: false, as_commits: true }).unwrap_err();
    assert!(e.contains("format-patch"), "{e}");
    // a conflict: `am` stops, the state is `am`, abort restores
    let r2 = tempfile::Builder::new().prefix("amc ").tempdir().unwrap();
    let w = r2.path().join("c");
    assert!(g(r2.path(), &["clone", "-q", "-c", "core.autocrlf=false", &d(p), &d(&w)]));
    assert!(g(&w, &["reset", "-q", "--hard", "HEAD~2"]));
    for (k, v) in [("user.name", "Applier"), ("user.email", "a@e.c")] {
        assert!(g(&w, &["config", k, v]));
    }
    commit(&w, "f.txt", &lines(6, "l").replace("l2\n", "different\n"), "diverged");
    let before = gs(&w, &["rev-parse", "HEAD"]);
    let out = apply_patch(&d(&w), &PatchApplyRequest { text: files[0].text.clone(), three_way: true, index: false, as_commits: true }).unwrap();
    assert_eq!(out.status, "conflict");
    assert_eq!(out.conflicted, vec!["f.txt"]);
    assert_eq!(crate::gitops::operation_of(&d(&w)).as_deref(), Some("am"));
    let detail = crate::gitbranch::op_detail(&d(&w), "am").unwrap();
    assert_eq!(detail.kind, "am");
    assert_eq!(detail.applying.as_deref(), Some("Change line two: with colon"));
    // nothing else can run meanwhile
    assert!(crate::gitops::busy_refusal(&d(&w), "推送").unwrap().contains("应用补丁"));
    assert!(check_apply(&d(&w), &PatchApplyRequest { text: files[1].text.clone(), three_way: true, index: false, as_commits: false }).unwrap_err().contains("应用补丁"));
    crate::gitbranch::abort_operation(&d(&w)).unwrap();
    assert_eq!(gs(&w, &["rev-parse", "HEAD"]), before);
    assert!(crate::gitops::operation_of(&d(&w)).is_none());
}

#[test]
fn read_text_reads_a_patch_file_and_refuses_what_is_not_one() {
    let t = tempfile::tempdir().unwrap();
    let f = t.path().join("a.patch");
    std::fs::write(&f, "diff --git a/x b/x
").unwrap();
    assert_eq!(read_text(&f.to_string_lossy()).unwrap(), "diff --git a/x b/x
");
    assert!(read_text("relative.patch").is_err());
    assert!(read_text(&t.path().to_string_lossy()).unwrap_err().contains("不是一个文件"));
    assert!(read_text(&t.path().join("nope").to_string_lossy()).is_err());
    let big = t.path().join("big.patch");
    std::fs::write(&big, vec![b'x'; 8 * 1024 * 1024 + 1]).unwrap();
    assert!(read_text(&big.to_string_lossy()).unwrap_err().contains("8 MB"));
}

#[test]
fn save_text_refuses_what_is_not_a_plain_target() {
    let t = tempfile::tempdir().unwrap();
    let f = t.path().join("a.patch");
    save_text(&f.to_string_lossy(), "x\n").unwrap();
    assert_eq!(std::fs::read_to_string(&f).unwrap(), "x\n");
    assert!(save_text("relative.patch", "x").is_err());
    assert!(save_text(&t.path().to_string_lossy(), "x").unwrap_err().contains("文件夹"));
    assert!(save_text(&t.path().join("nope").join("a.patch").to_string_lossy(), "x").unwrap_err().contains("不存在"));
    assert!(save_text(&t.path().join(".git").join("a.patch").to_string_lossy(), "x").is_err());
}

// ---------------------------------------------------------------------------------------------
// several commits as one
// ---------------------------------------------------------------------------------------------

fn changes(from: &str, rev: &str, files: &[&str], mode: &str) -> ChangesRequest {
    ChangesRequest { rev: rev.into(), from: Some(from.into()), files: files.iter().map(|f| f.to_string()).collect(), mode: mode.into() }
}

#[test]
fn the_changes_of_several_commits_are_reverted_and_picked_together() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let base = lines(20, "l");
    commit(p, "f.txt", &base, "base");
    commit(p, "old.txt", &lines(20, "r"), "another file");
    let one = commit(p, "f.txt", &base.replace("l3\n", "three\n"), "one");
    // two: a rename with an edit; the list of the selection shows it as one file
    assert!(g(p, &["mv", "old.txt", "new.txt"]));
    commit(p, "new.txt", &lines(20, "r").replace("r9\n", "nine\n"), "two");
    let three = commit(p, "f.txt", &base.replace("l3\n", "three\n").replace("l15\n", "fifteen\n"), "three");
    let after = read_file(p, "f.txt");
    // the newest commit alone knows one of the two edits
    let o = apply_changes(&dir, &changes(&one, &three, &["f.txt", "new.txt"], "revert")).unwrap();
    assert_eq!((o.status.as_str(), o.applied), ("ok", 2));
    assert_eq!(read_file(p, "f.txt"), base);
    assert_eq!(read_file(p, "old.txt"), lines(20, "r"), "the old name is back");
    assert!(!p.join("new.txt").exists());
    // the undo covers both names of the rename
    undo(&dir, &o.undo_id.unwrap()).unwrap();
    assert_eq!(read_file(p, "f.txt"), after);
    assert!(p.join("new.txt").exists() && !p.join("old.txt").exists());
    // and picked onto a branch without them
    assert!(g(p, &["checkout", "-q", "-b", "other", "HEAD~3"]));
    apply_changes(&dir, &changes(&one, &three, &["f.txt", "new.txt"], "pick")).unwrap();
    assert_eq!(read_file(p, "f.txt"), after);
    assert!(read_file(p, "new.txt").contains("nine") && !p.join("old.txt").exists());
    let e = apply_changes(&dir, &changes(&one, &three, &["nope.txt"], "pick")).unwrap_err();
    assert!(e.contains("nope.txt"), "{e}");
}

#[test]
fn a_range_follows_the_first_parents_and_two_lines_of_history_are_refused() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let root = commit(p, "f.txt", "1\n", "root");
    assert!(g(p, &["checkout", "-q", "-b", "side"]));
    let side = commit(p, "s.txt", "side\n", "side");
    assert!(g(p, &["checkout", "-q", "main"]));
    let one = commit(p, "f.txt", "2\n", "one");
    assert!(g(p, &["merge", "-q", "--no-edit", "side"]));
    let merge = gs(p, &["rev-parse", "HEAD"]);
    // what the merge brought in is a change of the merge
    apply_changes(&dir, &changes(&one, &merge, &["f.txt", "s.txt"], "revert")).unwrap();
    assert!(!p.join("s.txt").exists());
    assert_eq!(read_file(p, "f.txt"), "1\n");
    assert!(g(p, &["reset", "-q", "--hard"]));
    // a commit of the other line, and the two ends the wrong way round
    for (a, b) in [(&side, &merge), (&merge, &one)] {
        let e = apply_changes(&dir, &changes(a, b, &["f.txt"], "revert")).unwrap_err();
        assert!(e.contains("一条线"), "{e}");
    }
    assert_eq!(read_file(p, "f.txt"), "2\n", "nothing was touched");
    // from the root commit on: everything
    apply_changes(&dir, &changes(&root, &merge, &["f.txt"], "revert")).unwrap();
    assert!(!p.join("f.txt").exists());
}

// ---------------------------------------------------------------------------------------------
// files that are not UTF-8
// ---------------------------------------------------------------------------------------------

/// Text in GBK: `中文` + `n`.
fn gbk(n: usize, edit: Option<usize>) -> Vec<u8> {
    let mut v = vec![];
    for i in 1..=n {
        v.extend_from_slice(&[0xd6, 0xd0, 0xce, 0xc4]);
        v.extend_from_slice(format!(" {i}{}\n", if edit == Some(i) { " \u{fffd}" } else { "" }).as_bytes());
    }
    v
}

#[test]
fn a_patch_survives_the_way_to_the_window_and_back() {
    let all: Vec<u8> = (0..=255u8).chain([0xd6, 0xd0, b'\n']).chain("中文 ✓ \u{fffd}".bytes()).chain("\u{10fe00}\u{10fe7f}".bytes()).collect();
    let text = to_text(&all);
    assert_eq!(to_bytes(&text), all);
    assert!(text.contains("中文 ✓ \u{fffd}"));
    assert_eq!(to_text(b"plain"), "plain");
}

#[test]
fn a_file_that_is_not_utf_8_is_exported_picked_and_reverted_byte_for_byte() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    std::fs::write(p.join("g.txt"), gbk(12, None)).unwrap();
    assert!(g(p, &["add", "-A"]) && g(p, &["commit", "-q", "-m", "base"]));
    std::fs::write(p.join("g.txt"), gbk(12, Some(6))).unwrap();
    // to a file and back in, as the dialogs do it
    let t = create_patch(&dir, &[PatchSel { path: "g.txt".into(), from: None, patch: None, untracked: false }]).unwrap();
    let out = p.join("..").join(format!("{}.patch", p.file_name().unwrap().to_string_lossy()));
    save_text(&out.to_string_lossy(), &t.text).unwrap();
    let written = std::fs::read(&out).unwrap();
    let text = read_text(&out.to_string_lossy()).unwrap();
    std::fs::remove_file(&out).unwrap();
    assert!(contains(&written, &gbk(12, Some(6))[..4]), "the file has the bytes of the source");
    assert!(g(p, &["commit", "-qam", "edit"]));
    let edit = gs(p, &["rev-parse", "HEAD"]);
    assert!(g(p, &["reset", "-q", "--hard", "HEAD~1"]));
    assert!(check_patch(&dir, &text).unwrap().clean);
    apply_patch(&dir, &PatchApplyRequest { text, three_way: true, index: false, as_commits: false }).unwrap();
    assert_eq!(std::fs::read(p.join("g.txt")).unwrap(), gbk(12, Some(6)));
    assert!(g(p, &["reset", "-q", "--hard"]));
    // pick and revert
    let q = |mode: &str| apply_changes(&dir, &ChangesRequest { from: None, rev: edit.clone(), files: vec!["g.txt".into()], mode: mode.into() }).unwrap();
    q("pick");
    assert_eq!(std::fs::read(p.join("g.txt")).unwrap(), gbk(12, Some(6)));
    q("revert");
    assert_eq!(std::fs::read(p.join("g.txt")).unwrap(), gbk(12, None));
    // as a commit
    let mail = commit_patches(&dir, &[edit]).unwrap().remove(0).text;
    assert!(g(p, &["reset", "-q", "--hard"]));
    apply_patch(&dir, &PatchApplyRequest { text: mail, three_way: true, index: false, as_commits: true }).unwrap();
    assert_eq!(std::fs::read(p.join("g.txt")).unwrap(), gbk(12, Some(6)));
}
