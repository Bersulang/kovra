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

// ---------------------------------------------------------------------------------------------
// nothing gets lost
// ---------------------------------------------------------------------------------------------

/// Makes `file` impossible to replace or delete while the value lives.
struct InUse {
    #[cfg(windows)]
    _file: std::fs::File,
    #[cfg(unix)]
    dir: PathBuf,
}

impl InUse {
    fn new(file: &Path) -> Self {
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // (read and write are shared, deleting is not)
            InUse { _file: std::fs::OpenOptions::new().read(true).share_mode(3).open(file).unwrap() }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = file.parent().unwrap().to_path_buf();
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
            InUse { dir }
        }
    }
}

#[cfg(unix)]
impl Drop for InUse {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(0o755));
    }
}

#[test]
fn a_file_in_use_stays_and_everything_is_in_a_listed_item() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "a.txt", "a\n", "base");
    commit(p, "held/tracked.db", "t\n", "db");
    write(p, "a.txt", "my work\n");
    write(p, "held/tracked.db", "t2\n");
    write(p, "held/dev.db", "data\n");
    write(p, "new.txt", "new\n");
    let req = ShelfRequest { name: "work".into(), files: vec![sel("a.txt", "modified"), sel("held/tracked.db", "modified"), sel("held/dev.db", "untracked"), sel("new.txt", "untracked")] };
    let e = {
        let _t = InUse::new(&p.join("held/tracked.db"));
        #[cfg(windows)]
        let _u = InUse::new(&p.join("held/dev.db"));
        create(&d(p), &req).unwrap_err()
    };
    assert!(e.contains("「work」") && e.contains("held/tracked.db") && e.contains("held/dev.db"), "{e}");
    assert!(!e.contains("a.txt") && !e.contains("new.txt"), "only what is still there: {e}");
    let items = list(&d(p)).unwrap();
    assert_eq!(items[0].files.len(), 4, "the item has all of them");
    // the others left the worktree, the ones in use kept their content
    assert_eq!(bytes(p, "a.txt"), b"a\n");
    assert!(!p.join("new.txt").exists());
    assert_eq!((bytes(p, "held/tracked.db"), bytes(p, "held/dev.db")), (b"t2\n".to_vec(), b"data\n".to_vec()));
    // and come back
    let o = restore(&d(p), &items[0].id, Some(vec!["a.txt".into(), "new.txt".into()]), false).unwrap();
    assert_eq!(o.status, "ok");
    assert_eq!((bytes(p, "a.txt"), bytes(p, "new.txt")), (b"my work\n".to_vec(), b"new\n".to_vec()));
}

#[test]
fn an_item_that_cannot_be_saved_leaves_the_worktree_alone() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "a.txt", "a\n", "base");
    write(p, "a.txt", "my work\n");
    std::fs::write(shelf_dir(&d(p)).unwrap(), "in the way").unwrap();
    assert!(create(&d(p), &ShelfRequest { name: "n".into(), files: vec![sel("a.txt", "modified")] }).is_err());
    assert_eq!(bytes(p, "a.txt"), b"my work\n");
}

#[test]
fn an_item_that_never_got_its_name_is_listed_again() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, "a.txt", "a\n", "base");
    write(p, "a.txt", "my work\n");
    let item = create(&d(p), &ShelfRequest { name: "n".into(), files: vec![sel("a.txt", "modified")] }).unwrap();
    let root = shelf_dir(&d(p)).unwrap();
    let hidden = root.join(format!(".{}.tmp", item.id));
    std::fs::rename(root.join(&item.id), &hidden).unwrap();
    // one that is being written right now is left alone
    assert!(list(&d(p)).unwrap().is_empty() && hidden.exists());
    let mut meta = load_meta(&hidden).unwrap();
    meta.time -= LEFTOVER_MS + 1000;
    save_meta(&hidden, &meta).unwrap();
    // without a patch there is nothing to list
    std::fs::rename(hidden.join("patch.diff"), root.join("aside")).unwrap();
    assert!(list(&d(p)).unwrap().is_empty() && hidden.exists());
    std::fs::rename(root.join("aside"), hidden.join("patch.diff")).unwrap();
    assert_eq!(list(&d(p)).unwrap()[0].id, item.id);
    assert_eq!(restore(&d(p), &item.id, None, false).unwrap().status, "ok");
    assert_eq!(bytes(p, "a.txt"), b"my work\n");
}

/// Lines in GBK, `edit` changed.
fn gbk(n: usize, edit: Option<usize>) -> Vec<u8> {
    (1..=n).flat_map(|i| [&[0xd6, 0xd0, 0xce, 0xc4][..], format!(" {i}").as_bytes(), if edit == Some(i) { &[0xb8, 0xc4][..] } else { &[] }, b"\n"].concat()).collect()
}

#[test]
fn files_in_other_encodings_come_back_byte_for_byte_and_only_as_a_whole() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let utf16 = |t: &str| -> Vec<u8> { [0xff, 0xfe].into_iter().chain(t.encode_utf16().flat_map(u16::to_le_bytes)).collect() };
    // GBK in the lines around the change and in the changed one, GBK in the changed line only, Latin-1, UTF-16
    let files: Vec<(&str, Vec<u8>, Vec<u8>)> = vec![
        ("gbk.txt", gbk(12, None), gbk(12, Some(6))),
        ("mixed.txt", lines(12, "l").into_bytes(), [lines(12, "l").into_bytes(), vec![0xd6, 0xd0, b'\r', b'\n']].concat()),
        ("latin.txt", vec![b'a', 0xe9, b'\n', b'b', b'\n'], vec![b'a', 0xe9, b'\n', 0xfc, b'\n']),
        ("wide.txt", utf16("一\r\n二\r\n"), utf16("一\r\n二二\r\n")),
    ];
    for (f, old, _) in &files {
        std::fs::write(p.join(f), old).unwrap();
    }
    assert!(g(p, &["add", "-A"]) && g(p, &["commit", "-q", "-m", "base"]));
    for (f, _, new) in &files {
        std::fs::write(p.join(f), new).unwrap();
    }
    std::fs::write(p.join("fresh.txt"), gbk(3, None)).unwrap();
    let mut sels: Vec<ShelfSel> = files.iter().map(|(f, _, _)| sel(f, "modified")).collect();
    sels.push(sel("fresh.txt", "untracked"));
    let item = create(&dir, &ShelfRequest { name: "n".into(), files: sels }).unwrap();
    for (f, old, _) in &files {
        assert_eq!(&bytes(p, f), old, "{f}");
    }
    assert!(diff(&dir, &item.id, "gbk.txt").unwrap().binary);
    let o = restore(&dir, &item.id, None, false).unwrap();
    assert_eq!((o.status.as_str(), o.method.as_str()), ("ok", "exact"));
    for (f, _, new) in &files {
        assert_eq!(&bytes(p, f), new, "{f}");
    }
    assert_eq!(bytes(p, "fresh.txt"), gbk(3, None));
    // some blocks of such a file: refused before anything is touched
    let (a, b) = split_hunks(p, "gbk.txt", &[0]);
    let e = create(&dir, &ShelfRequest { name: "n".into(), files: vec![ShelfSel { patch: Some(a), keep: Some(b), ..sel("gbk.txt", "modified") }] }).unwrap_err();
    assert!(e.contains("gbk.txt") && e.contains("UTF-8"), "{e}");
    assert_eq!(bytes(p, "gbk.txt"), gbk(12, Some(6)));
    assert!(list(&dir).unwrap().is_empty());
}

#[test]
fn the_undo_of_a_restore_brings_the_item_back_too() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    commit(p, "a.txt", "a\n", "base");
    commit(p, "b.txt", "b\n", "b");
    write(p, "a.txt", "a2\n");
    write(p, "b.txt", "b2\n");
    write(p, "n.txt", "n\n");
    let names = |i: &ShelfItem| {
        let mut v: Vec<String> = i.files.iter().map(|f| f.path.clone()).collect();
        v.sort();
        v
    };
    let id = create(&dir, &ShelfRequest { name: "work".into(), files: vec![sel("a.txt", "modified"), sel("b.txt", "modified"), sel("n.txt", "untracked")] }).unwrap().id;
    // all of it
    let o = restore(&dir, &id, None, false).unwrap();
    assert!(o.deleted && list(&dir).unwrap().is_empty());
    gitpatch::undo(&dir, &o.undo_id.unwrap()).unwrap();
    assert!(clean(p));
    assert_eq!(names(&list(&dir).unwrap()[0]), ["a.txt", "b.txt", "n.txt"]);
    // a part, and then another part: undone in the same order, so the item is not what each of them left
    let one = restore(&dir, &id, Some(vec!["b.txt".into()]), false).unwrap();
    let two = restore(&dir, &id, Some(vec!["n.txt".into()]), false).unwrap();
    assert_eq!(names(&list(&dir).unwrap()[0]), ["a.txt"]);
    gitpatch::undo(&dir, &one.undo_id.unwrap()).unwrap();
    assert_eq!(names(&list(&dir).unwrap()[0]), ["a.txt", "b.txt"]);
    gitpatch::undo(&dir, &two.undo_id.unwrap()).unwrap();
    assert!(clean(p));
    let l = list(&dir).unwrap();
    assert_eq!((l.len(), names(&l[0]), l[0].name.as_str()), (1, vec!["a.txt".to_string(), "b.txt".into(), "n.txt".into()], "work"));
    // a part, while the rest is deleted from the shelf: it comes back as an item of its own
    let o = restore(&dir, &id, Some(vec!["n.txt".into()]), false).unwrap();
    delete_item(&dir, &id).unwrap();
    gitpatch::undo(&dir, &o.undo_id.unwrap()).unwrap();
    assert_eq!(names(&list(&dir).unwrap()[0]), ["n.txt"]);
    assert_eq!(restore(&dir, &id, None, false).unwrap().status, "ok");
    assert_eq!(bytes(p, "n.txt"), b"n\n");
    // one that was kept is not doubled by the undo
    std::fs::remove_file(p.join("n.txt")).unwrap();
    write(p, "a.txt", "a3\n");
    let id = create(&dir, &ShelfRequest { name: "kept".into(), files: vec![sel("a.txt", "modified")] }).unwrap().id;
    let o = restore(&dir, &id, None, true).unwrap();
    gitpatch::undo(&dir, &o.undo_id.unwrap()).unwrap();
    assert_eq!(list(&dir).unwrap().len(), 1);
    assert!(clean(p));
}

#[test]
fn the_look_of_diffs_in_the_configuration_does_not_reach_the_patch() {
    for conf in [&[("diff.mnemonicPrefix", "true")][..], &[("diff.noprefix", "true")], &[("color.ui", "always"), ("diff.context", "0")]] {
        let Some(r) = repo() else { return };
        let p = r.path();
        commit(p, "dir/a b.txt", &lines(9, "l"), "base");
        for (k, v) in conf {
            assert!(g(p, &["config", k, v]));
        }
        write(p, "dir/a b.txt", &lines(9, "l").replace("l5\n", "five\n"));
        write(p, "n.txt", "n\n");
        let item = create(&d(p), &ShelfRequest { name: "n".into(), files: vec![sel("dir/a b.txt", "modified"), sel("n.txt", "untracked")] }).unwrap();
        assert!(diff(&d(p), &item.id, "dir/a b.txt").unwrap().new_text.contains("five"), "{conf:?}");
        let o = restore(&d(p), &item.id, None, false).unwrap();
        assert_eq!((o.status.as_str(), o.method.as_str()), ("ok", "exact"), "{conf:?}");
        assert!(bytes(p, "dir/a b.txt") == lines(9, "l").replace("l5\n", "five\n").into_bytes() && p.join("n.txt").exists());
    }
}

#[test]
fn an_item_made_with_other_prefixes_can_still_be_restored() {
    for args in [["-c", "diff.mnemonicPrefix=true"], ["-c", "diff.noprefix=true"]] {
        let Some(r) = repo() else { return };
        let p = r.path();
        // (`a/` is a folder here, not the prefix)
        commit(p, "a/x y.txt", "x\n", "base");
        write(p, "a/x y.txt", "x2\n");
        write(p, "n.txt", "--- n\n");
        let item = create(&d(p), &ShelfRequest { name: "n".into(), files: vec![sel("a/x y.txt", "modified"), sel("n.txt", "untracked")] }).unwrap();
        // the patch as it was written before the prefixes were fixed
        write(p, "a/x y.txt", "x2\n");
        write(p, "n.txt", "--- n\n");
        let old = |rest: &[&str]| gs(p, &[&args[..], &["diff", "--binary", "--full-index", "--no-renames"], rest].concat()) + "\n";
        let patch = old(&["HEAD", "--", "a/x y.txt"]) + &old(&["--no-index", "--", "/dev/null", "n.txt"]);
        assert!(!patch.contains("b/a/x"), "{patch}");
        std::fs::write(shelf_dir(&d(p)).unwrap().join(&item.id).join("patch.diff"), patch).unwrap();
        assert!(g(p, &["checkout", "--", "."]));
        std::fs::remove_file(p.join("n.txt")).unwrap();
        let o = restore(&d(p), &item.id, None, false).unwrap();
        assert_eq!(o.status, "ok", "{args:?}");
        assert_eq!((bytes(p, "a/x y.txt"), bytes(p, "n.txt")), (b"x2\n".to_vec(), b"--- n\n".to_vec()));
    }
}

#[test]
fn a_restore_that_fails_beside_other_conflicts_keeps_the_item() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    commit(p, "a.txt", "one\ntwo\nthree\n", "base");
    commit(p, "c.txt", "c\n", "c");
    write(p, "a.txt", "one\nMINE\nthree\n");
    let item = create(&dir, &ShelfRequest { name: "n".into(), files: vec![sel("a.txt", "modified")] }).unwrap();
    // c.txt is in conflict (a stash that did not apply cleanly: no operation is in progress)
    write(p, "c.txt", "stashed\n");
    assert!(g(p, &["stash", "push", "-q"]));
    commit(p, "c.txt", "committed\n", "c again");
    assert!(!g(p, &["stash", "apply", "-q"]));
    assert_eq!(crate::gitbranch::unmerged_files(&dir), ["c.txt"]);
    // and a.txt has local changes that the patch does not fit
    write(p, "a.txt", "x\ny\nz\n");
    assert!(restore(&dir, &item.id, None, false).is_err());
    assert_eq!(bytes(p, "a.txt"), b"x\ny\nz\n");
    assert_eq!(list(&dir).unwrap().len(), 1, "nothing came back, so the item stays");
}

#[test]
fn a_file_that_git_no_longer_tracks_is_not_overwritten_by_shelving_its_deletion() {
    let Some(r) = repo() else { return };
    let p = r.path();
    commit(p, ".env", "KEY=\n", "base");
    write(p, ".env", "KEY=local\n");
    assert!(g(p, &["rm", "-q", "--cached", ".env"]));
    let e = create(&d(p), &ShelfRequest { name: "n".into(), files: vec![sel(".env", "deleted")] }).unwrap_err();
    assert!(e.contains(".env"), "{e}");
    assert_eq!(bytes(p, ".env"), b"KEY=local\n");
}
