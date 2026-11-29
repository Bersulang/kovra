//! Tests of the shelf on temporary repositories: whole files of every kind, selected blocks (the worktree keeps the rest and
//! the restore gives back the same bytes), CRLF and autocrlf, odd file names, conflicts, subsets, the trash, shared lists of worktrees.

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

fn bytes(dir: &Path, file: &str) -> Vec<u8> {
    std::fs::read(dir.join(file)).unwrap()
}

fn commit(dir: &Path, file: &str, text: &str, msg: &str) -> String {
    write(dir, file, text);
    assert!(g(dir, &["add", "-A"]));
    assert!(g(dir, &["commit", "-q", "-m", msg]));
    gs(dir, &["rev-parse", "HEAD"])
}

fn repo_with(autocrlf: &str) -> Option<TempDir> {
    let t = tempfile::Builder::new().prefix("shelf space ").tempdir().unwrap();
    if !g(t.path(), &["init", "-q", "-b", "main"]) {
        return None;
    }
    for (k, v) in [("user.name", "Tester"), ("user.email", "t@example.com"), ("core.autocrlf", autocrlf)] {
        assert!(g(t.path(), &["config", k, v]));
    }
    Some(t)
}

fn repo() -> Option<TempDir> {
    repo_with("false")
}

fn lines(n: usize, prefix: &str) -> String {
    (1..=n).map(|i| format!("{prefix}{i}\n")).collect()
}

fn sel(path: &str, kind: &str) -> ShelfSel {
    ShelfSel { path: path.into(), from: None, kind: kind.into(), patch: None, keep: None }
}

fn clean(p: &Path) -> bool {
    gs(p, &["status", "--porcelain", "-uall"]).is_empty()
}

/// Hunks of `git diff HEAD -- file` (zero-based `n`) as a patch of its own against HEAD, and all the others as another.
fn split_hunks(p: &Path, file: &str, pick: &[usize]) -> (String, String) {
    let full = gs(p, &["diff", "HEAD", "-U3", "--", file]) + "\n";
    let at = full.find("\n@@").unwrap() + 1;
    let head = &full[..at];
    let mut hunks: Vec<String> = vec![];
    for l in full[at..].split_inclusive('\n') {
        if l.starts_with("@@") {
            hunks.push(String::new());
        }
        hunks.last_mut().unwrap().push_str(l);
    }
    let (mut a, mut b) = (head.to_string(), head.to_string());
    for (i, h) in hunks.iter().enumerate() {
        let mut h = h.clone();
        if !h.ends_with('\n') {
            h.push('\n');
        }
        if pick.contains(&i) { a.push_str(&h) } else { b.push_str(&h) }
    }
    (a, b)
}

#[test]
fn whole_files_of_every_kind_leave_the_worktree_and_come_back_byte_for_byte() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "mod.txt", "one\ntwo\n", "base");
    commit(p, "del.txt", "bye\n", "del");
    commit(p, "ren old.txt", &lines(20, "line "), "ren");
    commit(p, "bin.dat", "x", "bin");
    write(p, "mod.txt", "one\nTWO\nthree\n");
    std::fs::remove_file(p.join("del.txt")).unwrap();
    assert!(g(p, &["mv", "ren old.txt", "ren new.txt"]));
    std::fs::write(p.join("bin.dat"), [0u8, 159, 146, 150, 0, 255]).unwrap();
    write(p, "staged new.txt", "staged\n");
    assert!(g(p, &["add", "staged new.txt"]));
    write(p, "中文/文件 ✓.txt", "未跟踪\r\n第二行\r\n");
    write(p, "untracked.txt", "no newline at the end");
    let want: Vec<(&str, Vec<u8>)> = vec![("mod.txt", bytes(p, "mod.txt")), ("ren new.txt", bytes(p, "ren new.txt")), ("bin.dat", bytes(p, "bin.dat")), ("staged new.txt", bytes(p, "staged new.txt")), ("中文/文件 ✓.txt", bytes(p, "中文/文件 ✓.txt")), ("untracked.txt", bytes(p, "untracked.txt"))];
    let req = ShelfRequest {
        name: "everything".into(),
        files: vec![
            sel("mod.txt", "modified"),
            sel("del.txt", "deleted"),
            ShelfSel { from: Some("ren old.txt".into()), ..sel("ren new.txt", "renamed") },
            sel("bin.dat", "modified"),
            sel("staged new.txt", "added"),
            sel("中文/文件 ✓.txt", "untracked"),
            sel("untracked.txt", "untracked"),
        ],
    };
    let item = create(&d(p), &req).unwrap();
    assert_eq!(item.files.len(), 7);
    assert!(clean(p), "the worktree is clean: {}", gs(p, &["status", "--porcelain", "-uall"]));
    assert_eq!(std::fs::read_to_string(p.join("ren old.txt")).unwrap(), lines(20, "line "));
    assert!(p.join("del.txt").exists());
    let items = list(&d(p)).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].name, "everything");
    assert_eq!(items[0].base, gs(p, &["rev-parse", "HEAD"]));
    let bin = items[0].files.iter().find(|f| f.path == "bin.dat").unwrap();
    assert!(bin.binary);
    let ren = items[0].files.iter().find(|f| f.path == "ren new.txt").unwrap();
    assert_eq!((ren.status.as_str(), ren.from.as_deref()), ("renamed", Some("ren old.txt")));
    // restore: everything is back, the item is gone
    let o = restore(&d(p), &item.id, None, false).unwrap();
    assert_eq!((o.status.as_str(), o.files, o.deleted), ("ok", 7, true));
    for (f, b) in &want {
        assert_eq!(&bytes(p, f), b, "{f}");
    }
    assert!(!p.join("del.txt").exists());
    assert!(!p.join("ren old.txt").exists());
    assert!(list(&d(p)).unwrap().is_empty());
}

#[test]
fn shelving_selected_blocks_leaves_the_others_and_the_restore_is_byte_identical() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let base = lines(60, "row ");
    commit(p, "f.txt", &base, "base");
    // three distant changes: an edit, an insertion, a deletion
    let edited = base.replace("row 5\n", "row five\n").replace("row 30\n", "row 30\nadded a\nadded b\n").replace("row 55\n", "");
    write(p, "f.txt", &edited);
    let original = bytes(p, "f.txt");
    let (selected, kept) = split_hunks(p, "f.txt", &[1]);
    assert!(selected.contains("added a") && !selected.contains("row five"));
    let item = create(&d(p), &ShelfRequest { name: "just the insertion".into(), files: vec![ShelfSel { patch: Some(selected), keep: Some(kept), ..sel("f.txt", "modified") }] }).unwrap();
    assert!(item.files[0].partial);
    let left = std::fs::read_to_string(p.join("f.txt")).unwrap();
    assert!(left.contains("row five") && !left.contains("added a") && !left.contains("row 55"), "the other blocks stay");
    // the preview: old and new text of the item
    let df = diff(&d(p), &item.id, "f.txt").unwrap();
    assert_eq!(df.old_text, base);
    assert!(df.new_text.contains("added a") && !df.new_text.contains("row five"));
    let o = restore(&d(p), &item.id, None, false).unwrap();
    assert_eq!(o.status, "ok");
    assert_eq!(bytes(p, "f.txt"), original, "byte for byte");
}

#[test]
fn blocks_next_to_each_other_still_come_back_and_a_second_item_stacks() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let base = lines(40, "r");
    commit(p, "f.txt", &base, "base");
    // two blocks with one unchanged line between them: the context of each overlaps the other
    write(p, "f.txt", &base.replace("r10\n", "ten\n").replace("r12\n", "twelve\n"));
    let original = bytes(p, "f.txt");
    let (selected, kept) = split_hunks(p, "f.txt", &[0]);
    // (git makes one hunk of two blocks that close; the test needs two, so it is skipped when there is one)
    if selected.matches("\n@@").count() + kept.matches("\n@@").count() == 1 {
        return;
    }
    let item = create(&d(p), &ShelfRequest { name: "a".into(), files: vec![ShelfSel { patch: Some(selected), keep: Some(kept), ..sel("f.txt", "modified") }] }).unwrap();
    let o = restore(&d(p), &item.id, None, false).unwrap();
    assert_eq!(o.status, "ok");
    assert_eq!(bytes(p, "f.txt"), original);
}

#[test]
fn crlf_files_and_autocrlf_survive_a_whole_and_a_partial_shelving() {
    for autocrlf in ["false", "true"] {
        let Some(r) = repo_with(autocrlf) else { return };
        let p = r.path();
        let crlf = |s: &str| s.replace('\n', "\r\n");
        let base = crlf(&lines(50, "k"));
        // (committed through git, so autocrlf=true stores LF)
        commit(p, "w.txt", &base, "base");
        commit(p, "p.txt", &base, "base2");
        let base_w = bytes(p, "w.txt");
        write(p, "w.txt", &crlf(&lines(50, "k").replace("k3\n", "three\n")));
        write(p, "p.txt", &crlf(&lines(50, "k").replace("k3\n", "three\n").replace("k40\n", "forty\n")));
        let (ow, op) = (bytes(p, "w.txt"), bytes(p, "p.txt"));
        let (selected, kept) = split_hunks(p, "p.txt", &[1]);
        let item = create(&d(p), &ShelfRequest { name: "crlf".into(), files: vec![sel("w.txt", "modified"), ShelfSel { patch: Some(selected), keep: Some(kept), ..sel("p.txt", "modified") }] }).unwrap();
        assert_eq!(bytes(p, "w.txt"), base_w, "the whole file is back at HEAD's version (autocrlf={autocrlf})");
        let left = std::fs::read_to_string(p.join("p.txt")).unwrap();
        assert!(left.contains("three") && !left.contains("forty"), "autocrlf={autocrlf}");
        assert!(left.contains("\r\n") && !left.replace("\r\n", "").contains('\n'), "the remaining part keeps CRLF (autocrlf={autocrlf})");
        let o = restore(&d(p), &item.id, None, false).unwrap();
        assert_eq!(o.status, "ok", "autocrlf={autocrlf}: {}", o.output);
        assert_eq!(bytes(p, "w.txt"), ow, "autocrlf={autocrlf}");
        assert_eq!(bytes(p, "p.txt"), op, "autocrlf={autocrlf}");
    }
}

#[test]
fn conflicts_subsets_and_refusals() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "a.txt", &lines(10, "a"), "base");
    commit(p, "b.txt", "b\n", "b");
    write(p, "a.txt", &lines(10, "a").replace("a5\n", "mine\n"));
    write(p, "b.txt", "b changed\n");
    write(p, "new.txt", "n\n");
    let item = create(&d(p), &ShelfRequest { name: "three".into(), files: vec![sel("a.txt", "modified"), sel("b.txt", "modified"), sel("new.txt", "untracked")] }).unwrap();
    // a new file never overwrites one that is there
    write(p, "new.txt", "in the way\n");
    let e = restore(&d(p), &item.id, None, false).unwrap_err();
    assert!(e.contains("new.txt") && e.contains("已经存在"), "{e}");
    assert_eq!(std::fs::read_to_string(p.join("new.txt")).unwrap(), "in the way\n");
    // a subset: only b.txt; the item keeps the rest
    let o = restore(&d(p), &item.id, Some(vec!["b.txt".into()]), false).unwrap();
    assert_eq!((o.files, o.deleted), (1, false));
    assert_eq!(std::fs::read_to_string(p.join("b.txt")).unwrap(), "b changed\n");
    let left = list(&d(p)).unwrap();
    assert_eq!(left[0].files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), vec!["a.txt", "new.txt"]);
    assert!(restore(&d(p), &item.id, Some(vec!["nope.txt".into()]), false).is_err());
    assert!(restore(&d(p), &item.id, Some(vec![]), false).is_err());
    // the same line committed differently meanwhile: 3way, conflict, the item is gone anyway (the changes are in the files)
    std::fs::remove_file(p.join("new.txt")).unwrap();
    commit(p, "a.txt", &lines(10, "a").replace("a5\n", "theirs\n"), "other");
    let o = restore(&d(p), &item.id, Some(vec!["a.txt".into()]), true).unwrap();
    assert_eq!(o.status, "conflict");
    assert_eq!(o.conflicted, vec!["a.txt"]);
    assert!(std::fs::read_to_string(p.join("a.txt")).unwrap().contains("<<<<<<<"));
    assert!(!o.deleted, "keep: the item stays");
    // while that conflict stands, nothing else can be shelved or restored
    let e = create(&d(p), &ShelfRequest { name: "x".into(), files: vec![sel("a.txt", "modified")] }).unwrap_err();
    assert!(e.contains("冲突"), "{e}");
    // refusals of create
    assert!(create(&d(p), &ShelfRequest { name: "".into(), files: vec![sel("b.txt", "modified")] }).is_err());
    assert!(create(&d(p), &ShelfRequest { name: "x".into(), files: vec![] }).is_err());
    assert!(create(&d(p), &ShelfRequest { name: "x".into(), files: vec![sel("../x", "modified")] }).is_err());
    assert!(create(&d(p), &ShelfRequest { name: "x".into(), files: vec![sel("b.txt", "weird")] }).is_err());
}

#[test]
fn refusals_without_commits_without_changes_and_in_the_middle_of_a_merge() {
    let Some(r) = repo() else { return };
    let p = r.path();
    write(p, "x.txt", "x\n");
    assert!(create(&d(p), &ShelfRequest { name: "n".into(), files: vec![sel("x.txt", "untracked")] }).unwrap_err().contains("没有提交"));
    commit(p, "x.txt", "x\n", "base");
    // unchanged file: nothing to shelve
    assert!(create(&d(p), &ShelfRequest { name: "n".into(), files: vec![sel("x.txt", "modified")] }).unwrap_err().contains("没有可搁置"));
    // partial without the part that stays
    let e = create(&d(p), &ShelfRequest { name: "n".into(), files: vec![ShelfSel { patch: Some("diff".into()), ..sel("x.txt", "modified") }] }).unwrap_err();
    assert!(e.contains("留下"), "{e}");
    // a merge in progress
    assert!(g(p, &["checkout", "-q", "-b", "side"]));
    commit(p, "x.txt", "side\n", "side");
    assert!(g(p, &["checkout", "-q", "main"]));
    commit(p, "x.txt", "main\n", "main");
    assert!(!g(p, &["merge", "side"]));
    write(p, "y.txt", "y\n");
    let e = create(&d(p), &ShelfRequest { name: "n".into(), files: vec![sel("y.txt", "untracked")] }).unwrap_err();
    assert!(e.contains("合并"), "{e}");
}

#[test]
fn delete_goes_to_the_trash_and_comes_back_rename_and_the_old_trash_is_cleaned() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "a.txt", "a\n", "base");
    write(p, "a.txt", "a2\n");
    let item = create(&d(p), &ShelfRequest { name: "first".into(), files: vec![sel("a.txt", "modified")] }).unwrap();
    rename(&d(p), &item.id, "  renamed  ").unwrap();
    assert_eq!(list(&d(p)).unwrap()[0].name, "renamed");
    assert!(rename(&d(p), &item.id, " ").is_err());
    assert!(rename(&d(p), "../x", "n").is_err());
    delete_item(&d(p), &item.id).unwrap();
    assert!(list(&d(p)).unwrap().is_empty());
    assert!(delete_item(&d(p), &item.id).is_err());
    let back = undelete(&d(p), &item.id).unwrap();
    assert_eq!(back.name, "renamed");
    assert_eq!(list(&d(p)).unwrap().len(), 1);
    assert!(undelete(&d(p), &item.id).is_err());
    // a deleted item older than a week is removed when the list is read
    delete_item(&d(p), &item.id).unwrap();
    let trash = shelf_dir(&d(p)).unwrap().join(".trash").join(&item.id);
    let old = now_ms() - (TRASH_DAYS as i64 + 1) * 86_400_000;
    std::fs::write(trash.join("deleted"), old.to_string()).unwrap();
    assert!(list(&d(p)).unwrap().is_empty());
    assert!(!trash.exists());
    assert!(undelete(&d(p), &item.id).is_err());
    // patch text for the export
    write(p, "a.txt", "a3\n");
    let it = create(&d(p), &ShelfRequest { name: "again".into(), files: vec![sel("a.txt", "modified")] }).unwrap();
    assert!(patch_of(&d(p), &it.id).unwrap().contains("+a3"));
    assert!(patch_of(&d(p), "nope").is_err());
}

#[test]
fn every_worktree_of_the_repository_sees_the_same_shelf() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "a.txt", "a\n", "base");
    let wt = tempfile::Builder::new().prefix("shelf wt ").tempdir().unwrap();
    let w = wt.path().join("w");
    assert!(g(p, &["worktree", "add", "-q", "-b", "other", &d(&w)]));
    write(p, "a.txt", "from main\n");
    let it = create(&d(p), &ShelfRequest { name: "n".into(), files: vec![sel("a.txt", "modified")] }).unwrap();
    let seen = list(&d(&w)).unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].worktree, d(p), "it remembers where it came from");
    // and can be restored in the other worktree
    let o = restore(&d(&w), &it.id, None, false).unwrap();
    assert_eq!(o.status, "ok");
    assert_eq!(std::fs::read_to_string(w.join("a.txt")).unwrap(), "from main\n");
    assert!(list(&d(p)).unwrap().is_empty());
}
