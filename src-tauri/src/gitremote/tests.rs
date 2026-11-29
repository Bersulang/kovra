//! Tests of tags and remotes on temporary repositories; remotes are local bare repositories.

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

fn commit(dir: &Path, file: &str, msg: &str) -> String {
    std::fs::write(dir.join(file), msg).unwrap();
    assert!(g(dir, &["add", "-A"]) && g(dir, &["commit", "-q", "-m", msg]));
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
    commit(t.path(), "a.txt", "one");
    Some(t)
}

fn bare() -> TempDir {
    let b = tempfile::tempdir().unwrap();
    assert!(g(b.path(), &["init", "-q", "--bare", "-b", "main"]));
    b
}

#[test]
fn tags_lists_lightweight_and_annotated_ones_with_the_commit_they_point_to() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let c1 = gs(p, &["rev-parse", "HEAD"]);
    assert!(g(p, &["tag", "v1.0.0"]));
    let c2 = commit(p, "b.txt", "two");
    assert!(g(p, &["tag", "-a", "v1.1.0", "-m", "Release 1.1\n\nbody", "HEAD"]));
    assert!(g(p, &["tag", "v10.0.0", &c1]));
    // a tag of a tree is not a commit tag
    let tree = gs(p, &["rev-parse", "HEAD^{tree}"]);
    assert!(g(p, &["tag", "tree-tag", &tree]));
    let v = tags(&d(p)).unwrap();
    let names: Vec<&str> = v.iter().map(|t| t.name.as_str()).collect();
    assert!(!names.contains(&"tree-tag"));
    assert_eq!(v.len(), 3);
    let t = |n: &str| v.iter().find(|t| t.name == n).unwrap();
    assert_eq!((t("v1.0.0").sha.as_str(), t("v1.0.0").annotated, t("v1.0.0").subject.as_str()), (c1.as_str(), false, "one"));
    assert_eq!((t("v1.1.0").sha.as_str(), t("v1.1.0").annotated, t("v1.1.0").subject.as_str()), (c2.as_str(), true, "Release 1.1"));
    assert_ne!(t("v1.1.0").object, t("v1.1.0").sha, "an annotated tag has its own object");
    assert_eq!(t("v1.0.0").object, c1);
    assert!(t("v1.1.0").time > 0);
}

#[test]
fn deleting_a_tag_locally_and_on_remotes_and_bringing_it_back() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let (b1, b2) = (bare(), bare());
    assert!(g(p, &["remote", "add", "origin", &d(b1.path())]) && g(p, &["remote", "add", "backup", &d(b2.path())]));
    assert!(g(p, &["tag", "-a", "v1", "-m", "one"]) && g(p, &["tag", "light"]));
    assert!(g(p, &["push", "-q", "origin", "v1", "light"]));
    // which remotes have it
    let rs = tag_remotes(&dir, "v1", None).unwrap();
    assert_eq!(rs.iter().map(|x| (x.remote.as_str(), x.has)).collect::<Vec<_>>(), vec![("backup", Some(false)), ("origin", Some(true))]);
    assert!(!rs[1].differs && rs[1].sha.is_some());
    // local only
    let before = tags(&dir).unwrap().into_iter().find(|t| t.name == "light").unwrap();
    let o = delete_tag(&dir, "light", &[], None, None).unwrap();
    assert_eq!(o.object, before.object);
    assert!(o.deleted_remote.is_empty() && o.failed_remote.is_empty());
    assert_eq!(gs(p, &["tag", "-l", "light"]), "");
    assert_eq!(gs(b1.path(), &["tag", "-l", "light"]), "light", "the remote still has it");
    // bring it back
    restore_tag(&dir, "light", &o.object).unwrap();
    assert_eq!(gs(p, &["rev-parse", "light"]), before.sha);
    assert!(restore_tag(&dir, "light", &o.object).unwrap_err().contains("已经有"));
    // with the remote: the annotated tag comes back as an annotated tag
    assert!(g(p, &["remote", "add", "gone", &d(&p.join("does-not-exist"))]));
    let o = delete_tag(&dir, "v1", &["origin".to_string(), "gone".to_string()], None, None).unwrap();
    assert_eq!(o.deleted_remote, vec!["origin"]);
    assert_eq!(o.failed_remote.len(), 1, "gone cannot be reached");
    assert_eq!(o.failed_remote[0].0, "gone");
    assert!(!o.failed_remote[0].1.is_empty());
    assert_eq!(gs(b1.path(), &["tag", "-l", "v1"]), "");
    restore_tag(&dir, "v1", &o.object).unwrap();
    assert_eq!(gs(p, &["cat-file", "-t", "refs/tags/v1"]), "tag");
    // refusals
    assert!(delete_tag(&dir, "nope", &[], None, None).unwrap_err().contains("没有名为"));
    assert!(delete_tag(&dir, "--all", &[], None, None).is_err());
    assert!(delete_tag(&dir, "v1", &["nowhere".to_string()], None, None).is_err());
    assert_eq!(gs(p, &["tag", "-l", "v1"]), "v1", "a refused request deletes nothing");
    assert!(restore_tag(&dir, "x y", &o.object).is_err());
    assert!(restore_tag(&dir, "ghost", "0123456789abcdef0123456789abcdef01234567").is_err());
    assert!(restore_tag(&dir, "ghost", "--bad").is_err());
}

#[test]
fn pushing_a_tag_is_never_forced() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let b = bare();
    assert!(g(p, &["remote", "add", "origin", &d(b.path())]));
    assert!(g(p, &["tag", "v1"]));
    let o = push_tag(&dir, "origin", "v1", None, None).unwrap();
    assert!(o.ok, "{}", o.output);
    assert_eq!(gs(b.path(), &["tag", "-l"]), "v1");
    // the same tag again: nothing to do, still fine
    assert!(push_tag(&dir, "origin", "v1", None, None).unwrap().ok);
    // the tag moved locally: the remote refuses and keeps its own
    let remote_sha = gs(b.path(), &["rev-parse", "v1"]);
    commit(p, "b.txt", "two");
    assert!(g(p, &["tag", "-f", "v1"]));
    let o = push_tag(&dir, "origin", "v1", None, None).unwrap();
    assert!(!o.ok);
    assert_eq!(gs(b.path(), &["rev-parse", "v1"]), remote_sha);
    let rs = tag_remotes(&dir, "v1", None).unwrap();
    assert!(rs[0].differs, "the remote has another tag of this name");
    // refusals
    assert!(push_tag(&dir, "nowhere", "v1", None, None).is_err());
    assert!(push_tag(&dir, "origin", "nope", None, None).is_err());
    assert!(push_tag(&dir, "origin", "--mirror", None, None).is_err());
    assert!(push_tag(&dir, "--mirror", "v1", None, None).is_err());
}

#[test]
fn a_remote_that_cannot_be_asked_says_why() {
    let Some(r) = repo() else { return };
    let p = r.path();
    assert!(g(p, &["tag", "v1"]));
    assert!(g(p, &["remote", "add", "gone", &d(&p.join("does-not-exist"))]));
    let rs = tag_remotes(&d(p), "v1", None).unwrap();
    assert_eq!(rs.len(), 1);
    assert_eq!(rs[0].has, None);
    assert!(rs[0].error.as_deref().is_some_and(|e| !e.is_empty()));
}

#[test]
fn credentials_in_an_address_are_recognised() {
    for (u, want) in [
        ("https://user:secret@example.com/x.git", true),
        ("https://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/x/y.git", true),
        ("https://user@example.com/x.git", false),
        ("git@github.com:x/y.git", false),
        ("ssh://git@example.com/x.git", false),
        ("https://example.com/a@b/x.git", false),
        ("C:\\repos\\x.git", false),
        ("https://user:@example.com/x", true),
    ] {
        assert_eq!(url_has_credentials(u), want, "{u}");
    }
}

#[test]
fn adding_renaming_changing_and_removing_a_remote() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let b = bare();
    let url = d(b.path());
    assert!(remotes(&dir).unwrap().is_empty());
    let o = add_remote(&dir, "origin", &url).unwrap();
    assert!(!o.credentials);
    assert!(g(p, &["push", "-q", "-u", "origin", "main"]));
    let v = remotes(&dir).unwrap();
    assert_eq!(v.len(), 1);
    assert_eq!((v[0].name.as_str(), v[0].url.as_str(), v[0].branches, v[0].push_url.clone()), ("origin", url.as_str(), 1, None));
    assert_eq!(v[0].tracking, vec!["main"]);
    // a second one, with a credential in it (the window warns; nothing is stored differently)
    let o = add_remote(&dir, "mirror", "https://user:secret@example.com/x.git").unwrap();
    assert!(o.credentials);
    assert!(remotes(&dir).unwrap().iter().find(|r| r.name == "mirror").unwrap().credentials);
    // rename: tracking branches and the upstream of main follow
    let o = rename_remote(&dir, "origin", "upstream").unwrap();
    assert_eq!((o.name.as_str(), o.branches), ("upstream", 1));
    assert_eq!(gs(p, &["rev-parse", "--abbrev-ref", "main@{u}"]), "upstream/main");
    assert!(remotes(&dir).unwrap().iter().any(|r| r.name == "upstream" && r.branches == 1));
    // change the address, and the one for pushes
    let b2 = bare();
    let o = set_remote_url(&dir, &SetUrlRequest { name: "upstream".into(), url: d(b2.path()), push_url: Some(url.clone()) }).unwrap();
    assert!(!o.credentials);
    let v = remotes(&dir).unwrap();
    let up = v.iter().find(|r| r.name == "upstream").unwrap();
    assert_eq!((up.url.as_str(), up.push_url.as_deref()), (d(b2.path()).as_str(), Some(url.as_str())));
    set_remote_url(&dir, &SetUrlRequest { name: "upstream".into(), url: d(b2.path()), push_url: Some(String::new()) }).unwrap();
    assert!(remotes(&dir).unwrap().iter().find(|r| r.name == "upstream").unwrap().push_url.is_none());
    // push_url None leaves it alone
    set_remote_url(&dir, &SetUrlRequest { name: "upstream".into(), url: d(b2.path()), push_url: Some(url.clone()) }).unwrap();
    set_remote_url(&dir, &SetUrlRequest { name: "upstream".into(), url: d(b2.path()), push_url: None }).unwrap();
    assert!(remotes(&dir).unwrap().iter().find(|r| r.name == "upstream").unwrap().push_url.is_some());
    // remove: the remote branches go, main loses its upstream
    let o = remove_remote(&dir, "upstream").unwrap();
    assert_eq!(o.branches, 1);
    assert_eq!(remotes(&dir).unwrap().len(), 1);
    assert_eq!(gs(p, &["for-each-ref", "refs/remotes/upstream"]), "");
    assert_eq!(gs(p, &["config", "--get", "branch.main.remote"]), "");
}

#[test]
fn remote_names_and_addresses_are_validated() {
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let b = bare();
    add_remote(&dir, "origin", &d(b.path())).unwrap();
    for bad in ["", " ", "a b", "-x", ".x", "x.", "a..b", "a/b", "a:b", "a~b", "a^b", "a?b", "a*b", "a[b", "a\\b", "a@{b", "x\n"] {
        assert!(check_remote_name(&dir, bad, None).is_some(), "{bad:?}");
        assert!(add_remote(&dir, bad, &d(b.path())).is_err(), "{bad:?}");
    }
    assert!(check_remote_name(&dir, "origin", None).unwrap().contains("已经有"));
    assert!(check_remote_name(&dir, "origin", Some("origin")).is_none());
    assert!(check_remote_name(&dir, "my-remote_2.x", None).is_none());
    assert!(check_remote_name(&dir, "远程", None).is_none());
    for bad in ["", "  ", " x", "x ", "-oops", "--upload-pack=calc", "ext::sh -c calc", "fd::17", "x\ny", "x\u{0}y"] {
        assert!(check_remote_url(bad).is_some(), "{bad:?}");
        assert!(add_remote(&dir, "ok", bad).is_err(), "{bad:?}");
    }
    for good in ["https://example.com/x.git", "git@github.com:x/y.git", "C:\\my repos\\x.git", "/srv/git/x.git", "../x", "file:///x"] {
        assert!(check_remote_url(good).is_none(), "{good}");
    }
    // nothing was created by the refused ones
    assert_eq!(remotes(&dir).unwrap().len(), 1);
    // rename / set-url / remove of a remote that is not there; rename onto an existing one
    assert!(rename_remote(&dir, "nope", "x").is_err());
    assert!(rename_remote(&dir, "origin", "origin").is_err());
    add_remote(&dir, "second", &d(b.path())).unwrap();
    assert!(rename_remote(&dir, "second", "origin").unwrap_err().contains("已经有"));
    assert!(rename_remote(&dir, "second", "bad name").is_err());
    assert!(set_remote_url(&dir, &SetUrlRequest { name: "nope".into(), url: "x".into(), push_url: None }).is_err());
    assert!(set_remote_url(&dir, &SetUrlRequest { name: "second".into(), url: "-x".into(), push_url: None }).is_err());
    assert!(set_remote_url(&dir, &SetUrlRequest { name: "second".into(), url: "ok".into(), push_url: Some("-x".into()) }).is_err());
    assert!(remove_remote(&dir, "nope").is_err());
    assert!(remove_remote(&dir, "--all").is_err());
    assert_eq!(remotes(&dir).unwrap().len(), 2);
}

#[test]
fn comparing_two_refs_takes_branches_tags_and_hashes_and_refuses_the_rest() {
    use crate::gitbranch::{compare_commits, resolve_rev};
    let Some(r) = repo() else { return };
    let p = r.path();
    let dir = d(p);
    let c1 = gs(p, &["rev-parse", "HEAD"]);
    assert!(g(p, &["tag", "v1"]));
    assert!(g(p, &["checkout", "-q", "-b", "feature"]));
    let c2 = commit(p, "f.txt", "feature");
    assert!(g(p, &["checkout", "-q", "main"]));
    let c3 = commit(p, "m.txt", "main");
    // every kind of ref, in both orders
    for (a, b) in [("main", "feature"), ("v1", "feature"), (&c1[..8], &c2[..8]), ("feature", "HEAD"), ("HEAD~1", "feature^")] {
        let ab = compare_commits(&dir, a, b).unwrap();
        let ba = compare_commits(&dir, b, a).unwrap();
        assert_eq!((ab.count_x, ab.count_cur), (ba.count_cur, ba.count_x), "{a} {b}: swapping swaps the sides");
    }
    let r = compare_commits(&dir, "main", "feature").unwrap();
    assert_eq!((r.count_x, r.count_cur), (1, 1));
    assert_eq!(r.only_x[0].hash, c2);
    assert_eq!(r.only_cur[0].hash, c3);
    assert_eq!(r.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), vec!["f.txt", "m.txt"]);
    // the same ref on both sides: nothing differs
    let same = compare_commits(&dir, "v1", "v1").unwrap();
    assert_eq!((same.count_x, same.count_cur, same.files.len()), (0, 0, 0));
    // validation: unknown, empty, option-like, with spaces
    for bad in ["", "  ", "nope", "--stat", "-p", "a b", "feature;rm", "v1:x"] {
        assert!(compare_commits(&dir, bad, "main").is_err(), "{bad:?}");
        assert!(compare_commits(&dir, "main", bad).is_err(), "{bad:?}");
        let info = resolve_rev(&dir, bad).unwrap();
        assert!(!info.ok && info.error.is_some(), "{bad:?}");
    }
    let t = resolve_rev(&dir, "v1").unwrap();
    assert_eq!((t.ok, t.kind), (true, Some("tag")));
    assert_eq!(resolve_rev(&dir, "feature").unwrap().kind, Some("branch"));
    assert_eq!(resolve_rev(&dir, &c1[..10]).unwrap().kind, Some("commit"));
}
