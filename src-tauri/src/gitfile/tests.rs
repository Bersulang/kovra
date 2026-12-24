//! Tests of the file viewer, blame, file history and getting a version back on temporary repositories.

use super::*;
use crate::git;
use std::path::Path;
use tempfile::TempDir;

fn g(dir: &Path, args: &[&str]) -> bool {
    git::git_command().arg("-C").arg(dir).args(["-c", "commit.gpgsign=false"]).args(args).output().map(|o| o.status.success()).unwrap_or(false)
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

fn commit_as(dir: &Path, file: &str, text: &str, msg: &str, name: &str, date: &str) -> String {
    write(dir, file, text);
    assert!(g(dir, &["add", "-A"]));
    let o = git::git_command()
        .arg("-C")
        .arg(dir)
        .args(["-c", "commit.gpgsign=false", "commit", "-q", "-m", msg])
        .env("GIT_AUTHOR_NAME", name)
        .env("GIT_AUTHOR_EMAIL", format!("{}@example.com", name.to_lowercase()))
        .env("GIT_COMMITTER_NAME", "Tester")
        .env("GIT_COMMITTER_EMAIL", "t@example.com")
        .env("GIT_AUTHOR_DATE", date)
        .env("GIT_COMMITTER_DATE", date)
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    gs(dir, &["rev-parse", "HEAD"])
}

fn repo() -> Option<TempDir> {
    let t = tempfile::tempdir().unwrap();
    if !g(t.path(), &["init", "-q", "-b", "main"]) {
        return None;
    }
    for (k, v) in [("user.name", "Tester"), ("user.email", "t@example.com"), ("core.autocrlf", "false")] {
        assert!(g(t.path(), &["config", k, v]));
    }
    Some(t)
}

// ---------------------------------------------------------------------------------------------
// the viewer
// ---------------------------------------------------------------------------------------------

#[test]
fn the_viewer_reads_the_worktree_and_old_versions() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let h1 = commit_as(p, "a.txt", "one\ntwo\r\n", "first", "Alice", "2024-01-01T10:00:00");
    write(p, "a.txt", "one\nchanged\nthree\n");
    let now = file_view(&dir, "a.txt", None).unwrap();
    assert!(now.exists && !now.binary && !now.too_large);
    assert_eq!((now.text.as_str(), now.lines, now.eol), ("one\nchanged\nthree\n", 3, "lf"));
    let old = file_view(&dir, "a.txt", Some(&h1)).unwrap();
    assert_eq!((old.text.as_str(), old.lines, old.eol), ("one\ntwo\r\n", 2, "mixed"));
    assert_eq!(old.rev.as_deref(), Some(h1.as_str()));
    // missing in the worktree, missing in a revision
    assert!(!file_view(&dir, "nope.txt", None).unwrap().exists);
    assert!(!file_view(&dir, "nope.txt", Some(&h1)).unwrap().exists);
    // no editing out of the worktree, no options as revisions
    assert!(file_view(&dir, "../x", None).is_err());
    assert!(file_view(&dir, ".git/config", None).is_err());
    assert!(file_view(&dir, "a.txt", Some("--output=x")).is_err());
    assert!(file_view(&dir, "a.txt", Some("HEAD:a")).is_err());
}

#[test]
fn the_viewer_refuses_binary_non_utf8_and_large_files() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    std::fs::write(p.join("bin.dat"), [0u8, 1, 2, 3, 0, 255]).unwrap();
    std::fs::write(p.join("latin.txt"), [0x63u8, 0x61, 0x66, 0xe9, 0x0a]).unwrap();
    std::fs::write(p.join("big.txt"), vec![b'x'; (MAX_DIFF_BYTES + 10) as usize]).unwrap();
    assert!(g(p, &["add", "-A"]) && g(p, &["commit", "-q", "-m", "files"]));
    let bin = file_view(&dir, "bin.dat", None).unwrap();
    assert!(bin.binary && bin.text.is_empty());
    let latin = file_view(&dir, "latin.txt", None).unwrap();
    assert!(latin.binary);
    assert_eq!(latin.note.as_deref(), Some("不是 UTF-8 文本"));
    let big = file_view(&dir, "big.txt", None).unwrap();
    assert!(big.too_large && big.text.is_empty());
    assert!(file_view(&dir, "big.txt", Some("HEAD")).unwrap().too_large);
    assert!(file_view(&dir, "bin.dat", Some("HEAD")).unwrap().binary);
    // a folder
    std::fs::create_dir_all(p.join("sub")).unwrap();
    assert!(file_view(&dir, "sub", None).unwrap().note.is_some());
}

// ---------------------------------------------------------------------------------------------
// blame
// ---------------------------------------------------------------------------------------------

#[test]
fn the_porcelain_output_is_parsed_with_repeated_and_new_commits() {
    let a = "a".repeat(40);
    let b = "b".repeat(40);
    let z = "0".repeat(40);
    let out = format!(
        "{a} 1 1 2\nauthor Alice\nauthor-mail <alice@example.com>\nauthor-time 1700000000\nauthor-tz +0800\ncommitter C\nsummary first: 中文 # not a comment\nboundary\nfilename a.txt\n\tone\n{a} 2 2\nfilename a.txt\n\ttwo\r\n{b} 5 3 1\nauthor Bob\nauthor-mail <bob@example.com>\nauthor-time 1700001000\nsummary second\nprevious {a} old name.txt\nfilename a.txt\n\tthree\n{z} 4 4 1\nauthor Not Committed Yet\nauthor-mail <not.committed.yet>\nauthor-time 1700002000\nsummary Version of a.txt from a.txt\nfilename a.txt\n\tfour\n"
    );
    let bl = parse_blame(&out).unwrap();
    assert_eq!(bl.lines, vec![0, 0, 1, 2]);
    assert_eq!(bl.commits.len(), 3);
    assert_eq!((bl.commits[0].author.as_str(), bl.commits[0].email.as_str(), bl.commits[0].time), ("Alice", "alice@example.com", 1700000000));
    assert_eq!(bl.commits[0].summary, "first: 中文 # not a comment");
    assert!(bl.commits[0].boundary && !bl.commits[1].boundary);
    assert_eq!(bl.commits[1].previous.as_deref(), Some(a.as_str()));
    assert_eq!(bl.commits[1].previous_path.as_deref(), Some("old name.txt"));
    assert!(bl.commits[2].uncommitted && !bl.commits[0].uncommitted);
    // lines that skip a number: not what was asked for
    assert!(parse_blame(&format!("{a} 1 2 1\nauthor A\n\tx\n")).is_err());
    assert!(parse_blame("\tstray\n").is_err());
    assert_eq!(parse_blame("").unwrap().lines.len(), 0);
}

#[test]
fn blame_names_the_author_of_each_line_and_marks_uncommitted_ones() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let h1 = commit_as(p, "a.txt", "one\ntwo\nthree\n", "first line set", "Alice", "2024-01-01T10:00:00");
    let h2 = commit_as(p, "a.txt", "one\nTWO\nthree\nfour\n", "second: two → TWO, add four", "Bob", "2024-06-01T10:00:00");
    let b = blame(&dir, "a.txt", None, false, None).unwrap();
    assert!(b.refused.is_none());
    let who: Vec<(&str, &str)> = b.lines.iter().map(|&i| (b.commits[i as usize].hash.as_str(), b.commits[i as usize].author.as_str())).collect();
    assert_eq!(who, vec![(h1.as_str(), "Alice"), (h2.as_str(), "Bob"), (h1.as_str(), "Alice"), (h2.as_str(), "Bob")]);
    let c2 = &b.commits[b.lines[1] as usize];
    assert_eq!((c2.summary.as_str(), c2.email.as_str(), c2.filename.as_str()), ("second: two → TWO, add four", "bob@example.com", "a.txt"));
    assert_eq!(c2.previous.as_deref(), Some(h1.as_str()));
    assert!(b.commits[b.lines[0] as usize].boundary);
    // an edit that is not committed, and an added line
    write(p, "a.txt", "one\nTWO\nlocal edit\nfour\nfive\n");
    let b = blame(&dir, "a.txt", None, false, None).unwrap();
    let flags: Vec<bool> = b.lines.iter().map(|&i| b.commits[i as usize].uncommitted).collect();
    assert_eq!(flags, vec![false, false, true, false, true]);
    // the old version, with the last commit as the end of the history
    let old = blame(&dir, "a.txt", Some(&h1), false, None).unwrap();
    assert_eq!(old.lines.len(), 3);
    assert!(old.commits.iter().all(|c| c.hash == h1));
    // a revision that does not have the file; the file does not exist; not committed yet
    assert!(blame(&dir, "a.txt", Some("HEAD~5"), false, None).is_err());
    assert!(blame(&dir, "zzz.txt", None, false, None).unwrap_err().contains("zzz.txt"));
    write(p, "new.txt", "untracked\n");
    assert!(blame(&dir, "new.txt", None, false, None).unwrap_err().contains("还没有提交"));
    // not outside the worktree, no option for a revision
    assert!(blame(&dir, "../a.txt", None, false, None).is_err());
    assert!(blame(&dir, "a.txt", Some("--contents=x"), false, None).is_err());
}

#[test]
fn blame_follows_a_moved_file_and_reports_the_older_name() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let h1 = commit_as(p, "old name.txt", "alpha\nbeta\ngamma\ndelta\nepsilon\n", "create", "Alice", "2024-01-01T10:00:00");
    assert!(g(p, &["mv", "old name.txt", "new name.txt"]));
    write(p, "new name.txt", "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\n");
    assert!(g(p, &["add", "-A"]));
    let o = git::git_command().arg("-C").arg(p).args(["-c", "commit.gpgsign=false", "commit", "-q", "-m", "move and add"]).env("GIT_AUTHOR_NAME", "Bob").env("GIT_AUTHOR_EMAIL", "bob@example.com").env("GIT_AUTHOR_DATE", "2024-02-01T10:00:00").output().unwrap();
    assert!(o.status.success());
    let h2 = gs(p, &["rev-parse", "HEAD"]);
    let b = blame(&dir, "new name.txt", None, false, None).unwrap();
    assert_eq!(b.lines.len(), 6);
    let first = &b.commits[b.lines[0] as usize];
    assert_eq!(first.hash, h1);
    assert_eq!(first.filename, "old name.txt");
    let last = &b.commits[b.lines[5] as usize];
    assert_eq!(last.hash, h2);
    assert_eq!(last.filename, "new name.txt");
    // annotating the previous revision of the line the move commit added: the file as the commit before knew it
    assert_eq!(last.previous.as_deref(), Some(h1.as_str()));
    assert_eq!(last.previous_path.as_deref(), Some("old name.txt"));
    let prev = blame(&dir, last.previous_path.as_deref().unwrap(), last.previous.as_deref(), false, None).unwrap();
    assert_eq!(prev.lines.len(), 5);
}

#[test]
fn blame_ignores_whitespace_on_request() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let h1 = commit_as(p, "a.txt", "fn main() {\nlet x = 1;\n}\n", "init", "Alice", "2024-01-01T10:00:00");
    let h2 = commit_as(p, "a.txt", "fn main() {\n    let x = 1;\n}\n", "indent", "Bob", "2024-02-01T10:00:00");
    let plain = blame(&dir, "a.txt", None, false, None).unwrap();
    assert_eq!(plain.commits[plain.lines[1] as usize].hash, h2);
    let w = blame(&dir, "a.txt", None, true, None).unwrap();
    assert_eq!(w.commits[w.lines[1] as usize].hash, h1);
}

#[test]
fn blame_refuses_large_binary_and_cancelled_runs() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let many: String = (0..MAX_BLAME_LINES + 1).map(|i| format!("{i}\n")).collect();
    write(p, "many.txt", &many);
    write(p, "big.txt", &"x".repeat(MAX_DIFF_BYTES as usize + 1));
    std::fs::write(p.join("bin.dat"), [0u8, 1, 2]).unwrap();
    write(p, "ok.txt", "x\n");
    assert!(g(p, &["add", "-A"]) && g(p, &["commit", "-q", "-m", "files"]));
    for f in ["many.txt", "big.txt", "bin.dat"] {
        for rev in [None, Some("HEAD")] {
            let b = blame(&dir, f, rev, false, None).unwrap();
            assert!(b.refused.is_some() && b.lines.is_empty(), "{f} {rev:?}");
        }
    }
    assert!(blame(&dir, "many.txt", None, false, None).unwrap().refused.unwrap().contains("20000"));
    // a cancelled operation
    let op = gitops::begin_op("blame-test");
    gitops::cancel_op("blame-test");
    let r = blame(&dir, "ok.txt", None, false, Some(op));
    gitops::end_op("blame-test");
    assert!(r.is_err());
    // an empty file has no lines and nothing to annotate
    write(p, "empty.txt", "");
    assert!(g(p, &["add", "-A"]) && g(p, &["commit", "-q", "-m", "empty"]));
    assert_eq!(blame(&dir, "empty.txt", None, false, None).unwrap().lines.len(), 0);
}

// ---------------------------------------------------------------------------------------------
// history
// ---------------------------------------------------------------------------------------------

#[test]
fn history_follows_renames_and_pages() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let h1 = commit_as(p, "src/a.txt", "alpha\nbeta\ngamma\ndelta\nepsilon\n", "create", "Alice", "2024-01-01T10:00:00");
    commit_as(p, "other.txt", "x\n", "unrelated", "Bob", "2024-01-02T10:00:00");
    let h3 = commit_as(p, "src/a.txt", "alpha\nbeta\nGAMMA\ndelta\nepsilon\n", "edit gamma", "Bob", "2024-01-03T10:00:00");
    std::fs::create_dir_all(p.join("lib")).unwrap();
    assert!(g(p, &["mv", "src/a.txt", "lib/b.txt"]));
    assert!(g(p, &["add", "-A"]));
    assert!(g(p, &["commit", "-q", "-m", "move 中文"]));
    let h4 = gs(p, &["rev-parse", "HEAD"]);
    let h5 = commit_as(p, "lib/b.txt", "alpha\nbeta\nGAMMA\ndelta\nepsilon\nmore\n", "append", "Alice", "2024-03-01T10:00:00");
    let h = file_history(&dir, "lib/b.txt", 0, 50).unwrap();
    assert!(!h.has_more && !h.dirty && h.exists);
    let got: Vec<(&str, &str, &str, Option<&str>)> = h.entries.iter().map(|e| (e.hash.as_str(), e.status.as_str(), e.path.as_str(), e.old_path.as_deref())).collect();
    assert_eq!(got, vec![(h5.as_str(), "M", "lib/b.txt", None), (h4.as_str(), "R", "lib/b.txt", Some("src/a.txt")), (h3.as_str(), "M", "src/a.txt", None), (h1.as_str(), "A", "src/a.txt", None)]);
    assert_eq!(h.entries[1].similarity, Some(100));
    assert_eq!(h.entries[1].subject, "move 中文");
    assert_eq!((h.entries[0].author.as_str(), h.entries[0].email.as_str()), ("Alice", "alice@example.com"));
    assert_eq!(h.entries[3].parents.len(), 0);
    assert_eq!(h.entries[0].parents, vec![h4.clone()]);
    // paging: the second page starts where the first one ended
    let p1 = file_history(&dir, "lib/b.txt", 0, 2).unwrap();
    assert!(p1.has_more);
    assert_eq!(p1.entries.len(), 2);
    let p2 = file_history(&dir, "lib/b.txt", 2, 2).unwrap();
    assert!(!p2.has_more);
    assert_eq!(p2.entries.iter().map(|e| e.hash.clone()).collect::<Vec<_>>(), vec![h3.clone(), h1.clone()]);
    // dirty file
    write(p, "lib/b.txt", "local\n");
    assert!(file_history(&dir, "lib/b.txt", 0, 5).unwrap().dirty);
    // a file that never existed: an empty history; not out of the worktree
    assert!(file_history(&dir, "zzz.txt", 0, 5).unwrap().entries.is_empty());
    assert!(file_history(&dir, "../x", 0, 5).is_err());
    // a deleted file still has its history
    assert!(g(p, &["rm", "-q", "-f", "other.txt"]) && g(p, &["commit", "-q", "-m", "rm other"]));
    let del = file_history(&dir, "other.txt", 0, 5).unwrap();
    assert_eq!(del.entries.iter().map(|e| e.status.as_str()).collect::<Vec<_>>(), vec!["D", "A"]);
    assert!(!del.exists);
}

#[test]
fn history_parses_copies_odd_names_and_merges_without_status() {
    let us = '\u{1f}';
    let out = format!("\u{1}h1{us}p1 p2{us}A{us}a@x{us}10{us}merge\n\u{1}h2{us}p3{us}B{us}b@x{us}9{us}copy\nC75\tfrom.txt\tto.txt\n\u{1}h3{us}{us}C{us}c@x{us}8{us}root\nA\tto.txt\n");
    let v = parse_history(&out, "to.txt");
    assert_eq!(v.len(), 3);
    assert_eq!((v[0].status.as_str(), v[0].path.as_str(), v[0].parents.len()), ("M", "to.txt", 2));
    assert_eq!((v[1].status.as_str(), v[1].old_path.as_deref(), v[1].similarity), ("C", Some("from.txt"), Some(75)));
    assert_eq!(v[2].parents.len(), 0);
    assert!(parse_history("", "x").is_empty());
}

// ---------------------------------------------------------------------------------------------
// getting a version back
// ---------------------------------------------------------------------------------------------

#[test]
fn getting_a_version_writes_the_worktree_and_leaves_the_index_and_head() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let h1 = commit_as(p, "a.txt", "v1\n", "v1", "Alice", "2024-01-01T10:00:00");
    let h2 = commit_as(p, "a.txt", "v2\n", "v2", "Alice", "2024-01-02T10:00:00");
    let head = gs(p, &["rev-parse", "HEAD"]);
    let o = restore_version(&dir, "a.txt", &h1, "a.txt").unwrap();
    assert!(!o.was_dirty && !o.created);
    assert_eq!(std::fs::read_to_string(p.join("a.txt")).unwrap(), "v1\n");
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), head);
    assert_eq!(gs(p, &["status", "--porcelain"]), "M a.txt", "an unstaged change, nothing committed or staged");
    // with local edits: they are reported (and gone)
    write(p, "a.txt", "mine\n");
    let o = restore_version(&dir, "a.txt", &h2, "a.txt").unwrap();
    assert!(o.was_dirty);
    assert_eq!(std::fs::read_to_string(p.join("a.txt")).unwrap(), "v2\n");
    assert_eq!(gs(p, &["status", "--porcelain"]), "");
    // a deleted file comes back
    std::fs::remove_file(p.join("a.txt")).unwrap();
    let o = restore_version(&dir, "a.txt", &h1, "a.txt").unwrap();
    assert!(o.created);
    assert!(p.join("a.txt").is_file());
}

#[test]
fn getting_a_version_across_a_rename_and_with_line_endings() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let h1 = commit_as(p, "src/old.txt", "alpha\nbeta\ngamma\ndelta\n", "create", "Alice", "2024-01-01T10:00:00");
    assert!(g(p, &["mv", "src/old.txt", "src/new.txt"]) && g(p, &["commit", "-q", "-m", "move"]));
    // the old content, the old name, the current file
    restore_version(&dir, "src/new.txt", &h1, "src/old.txt").unwrap();
    assert_eq!(std::fs::read_to_string(p.join("src/new.txt")).unwrap(), "alpha\nbeta\ngamma\ndelta\n");
    assert!(!p.join("src/old.txt").exists());
    // the file does not exist under that name in that commit
    let e = restore_version(&dir, "src/new.txt", &h1, "src/new.txt").unwrap_err();
    assert!(e.contains("没有文件"), "{e}");
    // autocrlf: the content is converted the way a checkout would
    assert!(g(p, &["config", "core.autocrlf", "true"]));
    restore_version(&dir, "src/new.txt", &h1, "src/old.txt").unwrap();
    assert_eq!(std::fs::read(p.join("src/new.txt")).unwrap(), b"alpha\r\nbeta\r\ngamma\r\ndelta\r\n");
}

#[test]
fn a_version_is_found_by_the_name_of_a_branch_a_remote_branch_or_a_tag_too() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let h1 = commit_as(p, "a.txt", "v1\n", "v1", "Alice", "2024-01-01T10:00:00");
    assert!(g(p, &["checkout", "-q", "-b", "feature/x"]));
    commit_as(p, "a.txt", "v2\n", "v2", "Alice", "2024-01-02T10:00:00");
    assert!(g(p, &["update-ref", "refs/remotes/origin/topic", "HEAD"]));
    assert!(g(p, &["tag", "-a", "v1.0", "-m", "one", &h1]));
    // a branch that is called like a hash is the branch
    assert!(g(p, &["branch", "abcdef1", "HEAD"]));
    assert!(g(p, &["checkout", "-q", "main"]));
    for (rev, want) in [("feature/x", "v2\n"), ("v1.0", "v1\n"), ("origin/topic", "v2\n"), (h1.as_str(), "v1\n"), ("abcdef1", "v2\n"), ("main", "v1\n")] {
        restore_version(&dir, "a.txt", rev, "a.txt").unwrap();
        assert_eq!(std::fs::read_to_string(p.join("a.txt")).unwrap(), want, "{rev}");
    }
}

#[test]
fn getting_a_version_refuses_what_it_cannot_do() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let h1 = commit_as(p, "a.txt", "v1\n", "v1", "Alice", "2024-01-01T10:00:00");
    for bad in ["--help", "zz", "", "a b", "main:a.txt", "HEAD~9"] {
        assert!(restore_version(&dir, "a.txt", bad, "a.txt").is_err(), "{bad}");
    }
    assert!(restore_version(&dir, "../a.txt", &h1, "a.txt").is_err());
    assert!(restore_version(&dir, "a.txt", &h1, "../a.txt").is_err());
    assert!(restore_version(&dir, ".git/config", &h1, "a.txt").is_err());
    std::fs::create_dir_all(p.join("dirx")).unwrap();
    // a merge in progress: no
    commit_as(p, "b.txt", "b\n", "b", "Alice", "2024-01-02T10:00:00");
    assert!(g(p, &["checkout", "-q", "-b", "side", &h1]));
    commit_as(p, "b.txt", "side\n", "side b", "Alice", "2024-01-03T10:00:00");
    assert!(g(p, &["checkout", "-q", "main"]));
    assert!(!g(p, &["merge", "side"]));
    let e = restore_version(&dir, "a.txt", &h1, "a.txt").unwrap_err();
    assert!(e.contains("合并"), "{e}");
}
