//! Tests of the branch module: every command on temporary repositories, the remotes are local bare repositories.

use super::*;
use crate::gitops::{self, status};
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

fn commit(dir: &Path, file: &str, text: &str, msg: &str) {
    write(dir, file, text);
    assert!(g(dir, &["add", "-A"]));
    assert!(g(dir, &["commit", "-q", "-m", msg]));
}

fn identity(dir: &Path) {
    for (k, v) in [("user.name", "Tester"), ("user.email", "t@example.com"), ("core.autocrlf", "false"), ("commit.gpgsign", "false")] {
        assert!(g(dir, &["config", k, v]));
    }
}

/// Nine numbered lines: edits far apart do not conflict, edits of the same line do.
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

/// A clone with a bare repository as `origin`, `main` pushed.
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

fn clone_of(bare: &Path) -> TempDir {
    let t = tempfile::tempdir().unwrap();
    assert!(g(t.path(), &["clone", "-q", &d(bare), &d(t.path())]));
    identity(t.path());
    t
}

fn local<'a>(i: &'a BranchesInfo, n: &str) -> &'a LocalBranch {
    i.local.iter().find(|b| b.name == n).unwrap_or_else(|| panic!("no branch {n}"))
}

fn req(kind: &str, target: &str) -> CheckoutRequest {
    CheckoutRequest { target: target.into(), kind: kind.into(), base: None, overwrite: false, checkout: true, strategy: "normal".into() }
}

fn with(mut r: CheckoutRequest, strategy: &str) -> CheckoutRequest {
    r.strategy = strategy.into();
    r
}

// ---------------------------------------------------------------------------------------------
// helpers that need no repository
// ---------------------------------------------------------------------------------------------

#[test]
fn small_parsers() {
    assert_eq!(parse_track("[ahead 2, behind 1]"), (2, 1, false));
    assert_eq!(parse_track("[behind 3]"), (0, 3, false));
    assert_eq!(parse_track("[gone]"), (0, 0, true));
    assert_eq!(parse_track(""), (0, 0, false));
    assert_eq!(merged_name("Merge branch 'feature/x' into main").as_deref(), Some("feature/x"));
    assert_eq!(merged_name("Merge remote-tracking branch 'origin/dev'").as_deref(), Some("origin/dev"));
    assert_eq!(merged_name("Merge commit abc"), None);
    let log = "checkout: moving from main to feature/a\ncommit: x\ncheckout: moving from feature/a to main\ncheckout: moving from main to feature/b\ncheckout: moving from feature/b to 1234abc";
    assert_eq!(recent_from_reflog(log), vec!["feature/a".to_string(), "main".into(), "feature/b".into(), "1234abc".into()]);
    let text = "error: Your local changes to the following files would be overwritten by checkout:\n\tsrc/a.txt\n\tb c.txt\nPlease commit your changes or stash them before you switch branches.\nAborting";
    assert_eq!(overwritten_files(text), vec!["src/a.txt".to_string(), "b c.txt".into()]);
    assert!(is_overwrite_error(text));
    assert!(is_overwrite_error("error: The following untracked working tree files would be overwritten by checkout:\n\tn.txt"));
    assert!(is_overwrite_error("error: cannot rebase: You have unstaged changes."));
    assert!(!is_overwrite_error("fatal: invalid reference: x"));
    assert!(is_protected("main") && is_protected("master") && is_protected("develop") && !is_protected("feature"));
    assert!(safe_ref("feature/x").is_ok() && safe_ref("HEAD~2").is_ok() && safe_ref("v1.0^{}").is_ok());
    assert!(safe_ref("-x").is_err() && safe_ref("a b").is_err() && safe_ref("").is_err() && safe_ref("a\nb").is_err());
}

#[test]
fn fetch_stats_count_new_moved_and_removed_branches() {
    use std::collections::HashMap;
    let m = |l: &[(&str, &str)]| l.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect::<HashMap<_, _>>();
    let s = gitops::fetch_stats(&m(&[("a", "1"), ("b", "2"), ("c", "3")]), &m(&[("a", "1"), ("b", "9"), ("d", "4")]));
    assert_eq!((s.new, s.updated, s.deleted), (1, 1, 1));
}

#[test]
fn dependency_files_and_the_services_they_concern() {
    use crate::gitflow::{dep_hints_for, is_dep_file};
    for f in ["package.json", "web/package-lock.json", "pnpm-lock.yaml", "yarn.lock", "a/b/requirements.txt", "requirements-dev.txt", "pyproject.toml", "poetry.lock", "uv.lock", "svc/pom.xml"] {
        assert!(is_dep_file(f), "{f}");
    }
    for f in ["src/main.ts", "README.md", "my-requirements.txt", "package.json.bak", "docs/pom.xml.md"] {
        assert!(!is_dep_file(f), "{f}");
    }
    let t = tempfile::tempdir().unwrap();
    write(t.path(), "pnpm-lock.yaml", "");
    write(t.path(), "apps/web/package.json", "{}");
    let services = vec![("web/ui".to_string(), "apps/web".to_string()), ("web/admin".to_string(), "apps/admin".to_string()), ("api/svc".to_string(), "services/api".to_string())];
    let files: Vec<String> = ["apps/web/package.json", "pnpm-lock.yaml", "services/api/requirements.txt", "docs/a.md"].iter().map(|s| s.to_string()).collect();
    let h = dep_hints_for(&services, &files, t.path());
    let by = |s: &str| h.iter().find(|x| x.service == s);
    // the manifest of the sub project and the lock file of the workspace root
    assert_eq!(by("web/ui").unwrap().files, vec!["apps/web/package.json".to_string(), "pnpm-lock.yaml".into()]);
    assert_eq!(by("web/ui").unwrap().install.as_deref(), Some("pnpm install"));
    // only the root lock file concerns the other project
    assert_eq!(by("web/admin").unwrap().files, vec!["pnpm-lock.yaml".to_string()]);
    // pip has no command Kovra can derive: only the file name
    assert_eq!(by("api/svc").unwrap().files, vec!["pnpm-lock.yaml".to_string(), "services/api/requirements.txt".into()]);
    let only_req = dep_hints_for(&services[2..], &["services/api/requirements.txt".to_string()], t.path());
    assert_eq!(only_req[0].install, None);
    assert!(dep_hints_for(&services, &["docs/a.md".to_string()], t.path()).is_empty());
    // the other package managers
    let p = tempfile::tempdir().unwrap();
    assert_eq!(crate::prepare::install_hint(p.path(), p.path(), &["package.json".to_string()]).as_deref(), Some("npm install"));
    write(p.path(), "yarn.lock", "");
    assert_eq!(crate::prepare::install_hint(p.path(), p.path(), &["package.json".to_string()]).as_deref(), Some("yarn install"));
    write(p.path(), "poetry.lock", "");
    assert_eq!(crate::prepare::install_hint(p.path(), p.path(), &["poetry.lock".to_string()]).as_deref(), Some("poetry install"));
}

// ---------------------------------------------------------------------------------------------
// the list, names and revisions
// ---------------------------------------------------------------------------------------------

#[test]
fn the_list_has_current_ahead_behind_recent_other_worktrees_and_remote_branches() {
    let Some((bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["branch", "feature/x"]));
    assert!(g(w.path(), &["switch", "-q", "feature/x"]));
    assert!(g(w.path(), &["switch", "-q", "main"]));
    // a branch checked out in another worktree
    let wt = tempfile::tempdir().unwrap();
    let wt_dir = wt.path().join("other_wt");
    assert!(g(w.path(), &["worktree", "add", "-q", "-b", "other", &d(&wt_dir)]));
    // ahead 1 (local commit), behind 1 (somebody pushed)
    commit(w.path(), "local.txt", "x", "local");
    let b = clone_of(bare.path());
    commit(b.path(), "b.txt", "b", "remote one");
    assert!(g(b.path(), &["push", "-q"]));
    assert!(g(w.path(), &["fetch", "-q"]));
    let i = branches(&dir).unwrap();
    assert_eq!(i.current.as_deref(), Some("main"));
    assert!(!i.detached);
    let m = local(&i, "main");
    assert!(m.current && m.used_in.is_none());
    assert_eq!((m.upstream.as_deref(), m.ahead, m.behind), (Some("origin/main"), 1, 1));
    assert_eq!(m.subject, "local");
    assert!(m.author == "Tester" && m.time > 0 && m.sha.len() == 40);
    let o = local(&i, "other");
    assert_eq!(o.used_in.as_ref().unwrap().label, "other_wt");
    assert!(local(&i, "feature/x").upstream.is_none() && local(&i, "feature/x").used_in.is_none());
    assert_eq!(i.recent, vec!["feature/x".to_string()], "the branch we came from, not the current one");
    assert_eq!(i.remotes, vec!["origin".to_string()]);
    let r = i.remote.iter().find(|r| r.name == "origin/main").unwrap();
    assert_eq!((r.remote.as_str(), r.short.as_str(), r.local.as_deref()), ("origin", "main", Some("main")));
    assert!(i.remote.iter().all(|r| !r.name.ends_with("HEAD")));
    // from the other worktree, `main` is the one used elsewhere
    let j = branches(&d(&wt_dir)).unwrap();
    assert_eq!(j.current.as_deref(), Some("other"));
    assert_eq!(local(&j, "main").used_in.as_ref().unwrap().label, "主目录");
    // detached
    assert!(g(w.path(), &["switch", "-q", "--detach", "HEAD~1"]));
    let k = branches(&dir).unwrap();
    assert!(k.detached && k.current.is_none() && k.head.is_some() && k.head_subject.as_deref() == Some("init"));
    assert!(k.local.iter().all(|b| !b.current));
}

#[test]
fn branch_names_are_checked_live() {
    let Some(w) = repo() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["branch", "taken"]));
    let ok = check_name(&dir, "feature/new-1").unwrap();
    assert!(ok.valid && !ok.exists && ok.error.is_none());
    let t = check_name(&dir, "taken").unwrap();
    assert!(t.valid && t.exists);
    for bad in ["", "a b", "x..y", "-x", "a~1", "x.lock", "/x", "x/", "@{-1}", "@", "a:b", "a\\b"] {
        let c = check_name(&dir, bad).unwrap();
        assert!(!c.valid && c.error.is_some(), "{bad:?} must be refused");
    }
    let wt = tempfile::tempdir().unwrap();
    assert!(g(w.path(), &["worktree", "add", "-q", "-b", "elsewhere", &d(&wt.path().join("w2"))]));
    let e = check_name(&dir, "elsewhere").unwrap();
    assert!(e.exists && e.used_in.is_some());
}

#[test]
fn a_revision_is_resolved_with_its_kind() {
    let Some((_bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["tag", "v1"]));
    assert!(g(w.path(), &["branch", "side"]));
    let sha = gs(w.path(), &["rev-parse", "HEAD"]);
    let kind = |r: &str| resolve_rev(&dir, r).unwrap().kind;
    assert_eq!(kind("main"), Some("branch"));
    assert_eq!(kind("origin/main"), Some("remote"));
    assert_eq!(kind("v1"), Some("tag"));
    assert_eq!(kind(&sha[..10]), Some("commit"));
    assert_eq!(kind("HEAD"), Some("commit"));
    let r = resolve_rev(&dir, "v1").unwrap();
    assert!(r.ok && r.hash.as_deref() == Some(&sha[..7]) && r.subject.as_deref() == Some("init"));
    for bad in ["nope", "--help", "a b", ""] {
        let r = resolve_rev(&dir, bad).unwrap();
        assert!(!r.ok && r.error.is_some(), "{bad:?}");
    }
}

// ---------------------------------------------------------------------------------------------
// checkout
// ---------------------------------------------------------------------------------------------

#[test]
fn checkout_local_remote_and_revision() {
    let Some((bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    let b = clone_of(bare.path());
    assert!(g(b.path(), &["switch", "-q", "-c", "topic"]));
    commit(b.path(), "t.txt", "t", "topic commit");
    assert!(g(b.path(), &["push", "-q", "-u", "origin", "topic"]));
    assert!(g(w.path(), &["fetch", "-q"]));
    assert!(g(w.path(), &["branch", "side"]));
    // local
    let o = checkout(&dir, &req("local", "side")).unwrap();
    assert_eq!((o.status.as_str(), o.branch.as_deref(), o.unchanged), ("ok", Some("side"), false));
    // the branch we are on: nothing to do
    assert!(checkout(&dir, &req("local", "side")).unwrap().unchanged);
    assert!(checkout(&dir, &req("local", "missing")).unwrap_err().contains("不存在"));
    // a remote branch without a local one: a tracking branch of the same name
    let o = checkout(&dir, &req("remote", "origin/topic")).unwrap();
    assert_eq!(o.branch.as_deref(), Some("topic"));
    assert_eq!(gs(w.path(), &["rev-parse", "--abbrev-ref", "topic@{u}"]), "origin/topic");
    assert!(checkout(&dir, &req("remote", "origin/missing")).is_err());
    // a revision: detached
    assert!(g(w.path(), &["tag", "v1", "main"]));
    let o = checkout(&dir, &req("ref", "v1")).unwrap();
    assert!(o.detached && o.branch.is_none());
    assert!(checkout(&dir, &req("ref", "no-such-thing")).unwrap_err().contains("找不到"));
    assert!(checkout(&dir, &req("ref", "--orphan")).is_err(), "an option is not a revision");
    assert!(checkout(&dir, &req("what", "x")).is_err());
    assert!(checkout(&dir, &with(req("local", "main"), "weird")).is_err());
}

#[test]
fn a_branch_in_another_worktree_cannot_be_checked_out() {
    let Some(w) = repo() else { return };
    let dir = d(w.path());
    let wt = tempfile::tempdir().unwrap();
    assert!(g(w.path(), &["worktree", "add", "-q", "-b", "elsewhere", &d(&wt.path().join("w2"))]));
    let e = checkout(&dir, &req("local", "elsewhere")).unwrap_err();
    assert!(e.contains("w2") && e.contains("不能同时在两个目录签出"), "{e}");
    assert_eq!(current_branch(&dir).as_deref(), Some("main"));
}

#[test]
fn a_remote_branch_with_a_local_one_checks_out_the_local_and_offers_the_fast_forward() {
    let Some((bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["switch", "-q", "-c", "side"]));
    assert!(g(w.path(), &["push", "-q", "-u", "origin", "side"]));
    assert!(g(w.path(), &["switch", "-q", "main"]));
    let b = clone_of(bare.path());
    assert!(g(b.path(), &["switch", "-q", "side"]));
    commit(b.path(), "s.txt", "s", "one");
    commit(b.path(), "s2.txt", "s", "two");
    assert!(g(b.path(), &["push", "-q"]));
    assert!(g(w.path(), &["fetch", "-q"]));
    let o = checkout(&dir, &req("remote", "origin/side")).unwrap();
    assert_eq!(o.branch.as_deref(), Some("side"));
    let ff = o.ff.expect("the local branch is two commits behind");
    assert_eq!((ff.remote_ref.as_str(), ff.behind), ("origin/side", 2));
    // not offered when the local branch has commits of its own
    assert!(g(w.path(), &["switch", "-q", "main"]));
    assert!(g(w.path(), &["switch", "-q", "side"]));
    commit(w.path(), "own.txt", "o", "own");
    assert!(g(w.path(), &["switch", "-q", "main"]));
    assert!(checkout(&dir, &req("remote", "origin/side")).unwrap().ff.is_none());
    // the fast-forward itself
    assert!(g(w.path(), &["switch", "-q", "main"]));
    let o = integrate(&dir, &IntegrateRequest::simple("ff", "origin/main")).unwrap();
    assert_eq!(o.status, "ok");
}

#[test]
fn local_changes_that_git_refuses_to_overwrite_can_be_stashed_or_discarded() {
    let Some(w) = repo() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["switch", "-q", "-c", "other"]));
    commit(w.path(), "a.txt", &nine(&[(2, "O")]), "other changes line 2");
    commit(w.path(), "n.txt", "from other\n", "other adds n.txt");
    assert!(g(w.path(), &["switch", "-q", "main"]));
    // 1. git refuses: the answer names the file, nothing changed
    write(w.path(), "a.txt", &nine(&[(2, "W")]));
    let o = checkout(&dir, &req("local", "other")).unwrap();
    assert_eq!(o.status, "would_overwrite");
    assert_eq!(o.files, vec!["a.txt".to_string()]);
    assert_eq!(current_branch(&dir).as_deref(), Some("main"));
    assert_eq!(read_file(w.path(), "a.txt"), nine(&[(2, "W")]));
    // 2. smart, and the stash cannot be applied: the stash stays, the conflict is in the files, we are on the branch
    let o = checkout(&dir, &with(req("local", "other"), "smart")).unwrap();
    assert_eq!((o.status.as_str(), o.branch.as_deref(), o.stashed, o.stash_conflict), ("ok", Some("other"), true, true));
    assert_eq!(gs(w.path(), &["stash", "list"]).lines().count(), 1);
    assert!(gs(w.path(), &["stash", "list"]).contains("Kovra 智能签出 main → other"));
    let st = status(&dir, false).unwrap();
    assert!(st.entries.iter().any(|e| e.path == "a.txt" && e.kind == "conflicted"), "the conflicting file shows in the list");
    assert!(g(w.path(), &["reset", "-q", "--hard"]));
    assert!(g(w.path(), &["stash", "drop", "-q"]));
    // 3. smart without a conflict: the changes come along, the stash is gone
    assert!(g(w.path(), &["switch", "-q", "main"]));
    write(w.path(), "a.txt", &nine(&[(8, "W8")]));
    write(w.path(), "untracked.txt", "u\n");
    let o = checkout(&dir, &with(req("local", "other"), "smart")).unwrap();
    assert_eq!((o.status.as_str(), o.stashed, o.stash_conflict), ("ok", true, false));
    assert_eq!(read_file(w.path(), "a.txt"), nine(&[(2, "O"), (8, "W8")]));
    assert_eq!(read_file(w.path(), "untracked.txt"), "u\n");
    assert!(gs(w.path(), &["stash", "list"]).is_empty());
    // smart on a clean tree stashes nothing
    assert!(g(w.path(), &["checkout", "-q", "--", "."]));
    std::fs::remove_file(w.path().join("untracked.txt")).unwrap();
    let o = checkout(&dir, &with(req("local", "main"), "smart")).unwrap();
    assert!(o.status == "ok" && !o.stashed);
    // 4. an untracked file in the way
    write(w.path(), "n.txt", "mine\n");
    let o = checkout(&dir, &req("local", "other")).unwrap();
    assert_eq!((o.status.as_str(), o.files.clone()), ("would_overwrite", vec!["n.txt".to_string()]));
    // 5. force: the changes are gone, git's own tree wins
    write(w.path(), "a.txt", &nine(&[(2, "W")]));
    let o = checkout(&dir, &req("local", "other")).unwrap();
    assert_eq!(o.status, "would_overwrite");
    let o = checkout(&dir, &with(req("local", "other"), "force")).unwrap();
    assert_eq!((o.status.as_str(), o.branch.as_deref()), ("ok", Some("other")));
    assert_eq!(read_file(w.path(), "a.txt"), nine(&[(2, "O")]));
    assert_eq!(read_file(w.path(), "n.txt"), "from other\n");
}

#[test]
fn a_failing_smart_checkout_gives_the_changes_back() {
    let Some(w) = repo() else { return };
    let dir = d(w.path());
    write(w.path(), "a.txt", &nine(&[(5, "dirty")]));
    // no such branch: refused before the stash
    assert!(checkout(&dir, &with(req("local", "ghost"), "smart")).is_err());
    assert!(gs(w.path(), &["stash", "list"]).is_empty());
    assert_eq!(read_file(w.path(), "a.txt"), nine(&[(5, "dirty")]));
}

#[test]
fn creating_a_branch_with_or_without_checkout_and_overwriting() {
    let Some(w) = repo() else { return };
    let dir = d(w.path());
    let mut r = req("create", "feature/new");
    r.base = Some("main".into());
    let o = checkout(&dir, &r).unwrap();
    assert_eq!(o.branch.as_deref(), Some("feature/new"));
    commit(w.path(), "f.txt", "f", "on feature");
    // without checkout: only the branch, from any base
    assert!(g(w.path(), &["switch", "-q", "main"]));
    let mut r = req("create", "side");
    r.base = Some("feature/new".into());
    r.checkout = false;
    let o = checkout(&dir, &r).unwrap();
    assert_eq!(o.branch.as_deref(), Some("main"));
    assert_eq!(gs(w.path(), &["rev-parse", "side"]), gs(w.path(), &["rev-parse", "feature/new"]));
    // taken: refused, unless it is to be overwritten
    let mut r = req("create", "side");
    r.base = Some("main".into());
    assert!(checkout(&dir, &r).unwrap_err().contains("覆盖已有分支"));
    r.overwrite = true;
    r.checkout = false;
    checkout(&dir, &r).unwrap();
    assert_eq!(gs(w.path(), &["rev-parse", "side"]), gs(w.path(), &["rev-parse", "main"]));
    r.checkout = true;
    let o = checkout(&dir, &r).unwrap();
    assert_eq!(o.branch.as_deref(), Some("side"));
    // bad names and bases
    let mut r = req("create", "bad name");
    r.base = Some("main".into());
    assert!(checkout(&dir, &r).unwrap_err().contains("不是合法的分支名"));
    let mut r = req("create", "ok-name");
    r.base = Some("no-such-base".into());
    assert!(checkout(&dir, &r).unwrap_err().contains("不存在"));
    // a branch of another worktree is never overwritten
    let wt = tempfile::tempdir().unwrap();
    assert!(g(w.path(), &["worktree", "add", "-q", "-b", "elsewhere", &d(&wt.path().join("w2"))]));
    let mut r = req("create", "elsewhere");
    r.base = Some("main".into());
    r.overwrite = true;
    assert!(checkout(&dir, &r).unwrap_err().contains("已在"));
    // based on a remote branch
    let Some((_b, w2)) = with_remote() else { return };
    let mut r = req("create", "from-remote");
    r.base = Some("origin/main".into());
    assert_eq!(checkout(&d(w2.path()), &r).unwrap().branch.as_deref(), Some("from-remote"));
}

// ---------------------------------------------------------------------------------------------
// rename, delete, restore
// ---------------------------------------------------------------------------------------------

#[test]
fn rename_checks_the_name_and_reports_an_upstream() {
    let Some((_bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["branch", "plain"]));
    assert!(g(w.path(), &["branch", "taken"]));
    assert!(!rename(&dir, "plain", "renamed").unwrap(), "no upstream");
    assert!(local_exists(&dir, "renamed") && !local_exists(&dir, "plain"));
    assert!(rename(&dir, "main", "trunk").unwrap(), "main tracks origin/main, which keeps its name");
    assert_eq!(current_branch(&dir).as_deref(), Some("trunk"));
    assert!(rename(&dir, "renamed", "taken").unwrap_err().contains("已经有"));
    assert!(rename(&dir, "renamed", "no good").unwrap_err().contains("不是合法"));
    assert!(rename(&dir, "ghost", "x").unwrap_err().contains("不存在"));
}

#[test]
fn deleting_an_unmerged_branch_asks_and_the_deletion_can_be_undone() {
    let Some((_bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    // merged: plain delete, with the remote branch it tracked
    assert!(g(w.path(), &["switch", "-q", "-c", "merged"]));
    assert!(g(w.path(), &["push", "-q", "-u", "origin", "merged"]));
    assert!(g(w.path(), &["switch", "-q", "main"]));
    let o = delete_local(&dir, "merged", false).unwrap();
    assert_eq!((o.status.as_str(), o.remote.as_deref()), ("ok", Some("origin/merged")));
    assert!(!local_exists(&dir, "merged"));
    // unmerged: nothing deleted, the count and what it was compared with
    assert!(g(w.path(), &["switch", "-q", "-c", "wip"]));
    commit(w.path(), "w1.txt", "1", "wip one");
    commit(w.path(), "w2.txt", "2", "wip two");
    let tip = gs(w.path(), &["rev-parse", "wip"]);
    assert!(g(w.path(), &["switch", "-q", "main"]));
    let o = delete_local(&dir, "wip", false).unwrap();
    assert_eq!((o.status.as_str(), o.unmerged, o.base.as_str()), ("unmerged", 2, "main"));
    assert!(local_exists(&dir, "wip"), "nothing was deleted");
    // forced
    let o = delete_local(&dir, "wip", true).unwrap();
    assert_eq!((o.status.as_str(), o.sha.as_str()), ("ok", tip.as_str()));
    assert!(!local_exists(&dir, "wip"));
    // restored from the hash the deletion reported
    restore(&dir, "wip", &o.sha).unwrap();
    assert_eq!(gs(w.path(), &["rev-parse", "wip"]), tip);
    assert!(restore(&dir, "wip", &o.sha).unwrap_err().contains("已经存在"));
    assert!(restore(&dir, "other", "zz").is_err() && restore(&dir, "bad name", &tip).is_err());
    // never the current branch, never one that is checked out elsewhere
    assert!(delete_local(&dir, "main", true).unwrap_err().contains("当前所在的分支"));
    let wt = tempfile::tempdir().unwrap();
    assert!(g(w.path(), &["worktree", "add", "-q", "-b", "elsewhere", &d(&wt.path().join("w2"))]));
    assert!(delete_local(&dir, "elsewhere", true).unwrap_err().contains("正在"));
    assert!(delete_local(&dir, "ghost", false).unwrap_err().contains("不存在"));
}

#[test]
fn a_remote_branch_is_deleted_with_push_delete() {
    let Some((bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["push", "-q", "origin", "main:refs/heads/topic"]));
    assert!(gs(bare.path(), &["branch", "--list", "topic"]).contains("topic"));
    let r = delete_remote(&dir, "origin", "topic", None, None).unwrap();
    assert!(r.ok, "{}", r.output);
    assert!(gs(bare.path(), &["branch", "--list", "topic"]).is_empty());
    assert!(delete_remote(&dir, "nowhere", "topic", None, None).unwrap_err().contains("没有名为"));
    let r = delete_remote(&dir, "origin", "topic", None, None).unwrap();
    assert!(!r.ok, "deleting what is gone fails and says so");
    assert!(delete_remote(&dir, "origin", "--all", None, None).is_err());
}

#[test]
fn another_branch_is_fast_forwarded_with_fetch() {
    let Some((bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["switch", "-q", "-c", "side"]));
    assert!(g(w.path(), &["push", "-q", "-u", "origin", "side"]));
    assert!(g(w.path(), &["switch", "-q", "main"]));
    let b = clone_of(bare.path());
    assert!(g(b.path(), &["switch", "-q", "side"]));
    commit(b.path(), "s.txt", "s", "side moved");
    assert!(g(b.path(), &["push", "-q"]));
    let r = update_other_branch(&dir, "side", None, None).unwrap();
    assert!(r.ok, "{}", r.output);
    assert_eq!(gs(w.path(), &["rev-parse", "side"]), gs(b.path(), &["rev-parse", "HEAD"]));
    // diverged: refused by git, the branch stays
    assert!(g(w.path(), &["switch", "-q", "side"]));
    commit(w.path(), "own.txt", "o", "own");
    assert!(g(w.path(), &["switch", "-q", "main"]));
    commit(b.path(), "s3.txt", "s", "side moved again");
    assert!(g(b.path(), &["push", "-q"]));
    let own = gs(w.path(), &["rev-parse", "side"]);
    let r = update_other_branch(&dir, "side", None, None).unwrap();
    assert!(!r.ok);
    assert_eq!(gs(w.path(), &["rev-parse", "side"]), own);
    assert!(update_other_branch(&dir, "main", None, None).unwrap_err().contains("更新项目"));
    assert!(g(w.path(), &["branch", "loose"]));
    assert!(update_other_branch(&dir, "loose", None, None).unwrap_err().contains("没有上游"));
}

// ---------------------------------------------------------------------------------------------
// fetch, update project
// ---------------------------------------------------------------------------------------------

#[test]
fn fetch_prune_reports_new_moved_and_removed_remote_branches() {
    let Some((bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    let b = clone_of(bare.path());
    assert!(g(b.path(), &["push", "-q", "origin", "main:refs/heads/topic"]));
    let r = gitops::sync(&dir, "fetch", None, None).unwrap();
    let s = r.fetched.unwrap();
    assert!(r.ok && (s.new, s.updated, s.deleted) == (1, 0, 0), "{}", r.output);
    commit(b.path(), "b.txt", "b", "main moves");
    assert!(g(b.path(), &["push", "-q"]));
    let s = gitops::sync(&dir, "fetch", None, None).unwrap().fetched.unwrap();
    assert_eq!((s.new, s.updated, s.deleted), (0, 1, 0));
    assert!(g(b.path(), &["push", "-q", "origin", "--delete", "topic"]));
    let s = gitops::sync(&dir, "fetch", None, None).unwrap().fetched.unwrap();
    assert_eq!((s.new, s.updated, s.deleted), (0, 0, 1), "--prune removed origin/topic");
    assert!(gs(w.path(), &["branch", "-r"]).lines().all(|l| !l.contains("topic")));
    // nothing changed
    let s = gitops::sync(&dir, "fetch", None, None).unwrap().fetched.unwrap();
    assert_eq!((s.new, s.updated, s.deleted), (0, 0, 0));
    // a failing fetch has no counts
    assert!(g(w.path(), &["remote", "set-url", "origin", &d(&bare.path().join("missing.git"))]));
    let r = gitops::sync(&dir, "fetch", None, None).unwrap();
    assert!(!r.ok && r.fetched.is_none());
}

#[test]
fn update_merges_or_rebases_around_local_changes() {
    let Some((bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    let b = clone_of(bare.path());
    commit(b.path(), "b1.txt", "1", "remote one");
    assert!(g(b.path(), &["push", "-q"]));
    // local changes, tracked and untracked, that do not touch the incoming files
    write(w.path(), "a.txt", &nine(&[(4, "mine")]));
    write(w.path(), "u.txt", "untracked\n");
    let o = update_project(&dir, "merge", None, None).unwrap();
    assert!(o.sync.ok, "{}", o.sync.output);
    assert!(o.stashed && !o.stash_conflict && !o.conflicts && !o.up_to_date);
    assert_eq!((o.commits, o.files), (1, 1));
    assert_eq!(read_file(w.path(), "a.txt"), nine(&[(4, "mine")]));
    assert_eq!(read_file(w.path(), "u.txt"), "untracked\n");
    assert_eq!(read_file(w.path(), "b1.txt"), "1");
    assert!(gs(w.path(), &["stash", "list"]).is_empty(), "the stash was restored");
    // up to date
    let o = update_project(&dir, "merge", None, None).unwrap();
    assert!(o.sync.ok && o.up_to_date && o.commits == 0);
    // diverged: a merge makes a merge commit, a rebase keeps the history linear
    assert!(g(w.path(), &["checkout", "-q", "--", "a.txt"]));
    std::fs::remove_file(w.path().join("u.txt")).unwrap();
    commit(w.path(), "mine1.txt", "m", "local commit");
    commit(b.path(), "b2.txt", "2", "remote two");
    assert!(g(b.path(), &["push", "-q"]));
    // a fast-forward only update refuses, and changes nothing
    let head = gs(w.path(), &["rev-parse", "HEAD"]);
    let o = update_project(&dir, "ff", None, None).unwrap();
    assert!(!o.sync.ok && !o.conflicts && !o.stashed, "{}", o.sync.output);
    assert_eq!(gs(w.path(), &["rev-parse", "HEAD"]), head);
    let o = update_project(&dir, "rebase", None, None).unwrap();
    assert!(o.sync.ok, "{}", o.sync.output);
    assert_eq!(gs(w.path(), &["rev-list", "--merges", "--count", "HEAD"]), "0");
    assert_eq!(gs(w.path(), &["log", "-1", "--format=%s"]), "local commit");
    commit(w.path(), "mine2.txt", "m", "second local commit");
    commit(b.path(), "b3.txt", "3", "remote three");
    assert!(g(b.path(), &["push", "-q"]));
    let o = update_project(&dir, "merge", None, None).unwrap();
    assert!(o.sync.ok && o.commits == 1, "{}", o.sync.output);
    assert_eq!(gs(w.path(), &["rev-list", "--merges", "--count", "HEAD"]), "1");
    // the fast-forward that works
    commit(b.path(), "b4.txt", "4", "remote four");
    assert!(g(b.path(), &["push", "-q"]));
    assert!(g(w.path(), &["fetch", "-q"]));
    assert!(g(w.path(), &["reset", "-q", "--hard", "origin/main~1"]));
    let o = update_project(&dir, "ff", None, None).unwrap();
    assert!(o.sync.ok, "{}", o.sync.output);
}

#[test]
fn an_update_that_conflicts_keeps_the_stash_and_the_state_is_visible_and_abortable() {
    let Some((bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    let b = clone_of(bare.path());
    commit(b.path(), "a.txt", &nine(&[(2, "THEIRS")]), "remote edits line 2");
    assert!(g(b.path(), &["push", "-q"]));
    commit(w.path(), "a.txt", &nine(&[(2, "MINE")]), "local edits line 2");
    write(w.path(), "other.txt", "x\n");
    assert!(g(w.path(), &["add", "other.txt"]));
    let o = update_project(&dir, "merge", None, None).unwrap();
    assert!(o.conflicts && !o.sync.ok && o.stashed && o.stash_kept, "{}", o.sync.output);
    assert_eq!(gs(w.path(), &["stash", "list"]).lines().count(), 1);
    let st = status(&dir, false).unwrap();
    assert_eq!(st.operation.as_deref(), Some("merge"));
    assert!(st.entries.iter().any(|e| e.path == "a.txt" && e.kind == "conflicted"));
    let det = st.op_detail.unwrap();
    assert_eq!((det.kind.as_str(), det.target.as_deref(), det.branch.as_deref()), ("merge", Some("origin/main"), Some("main")));
    assert!(det.message.unwrap().starts_with("Merge branch 'main' of"));
    // abort: the tree is as before the merge, the stash is still waiting
    assert_eq!(abort_operation(&dir).unwrap().kind, "merge");
    assert!(operation_of(&dir).is_none());
    assert_eq!(read_file(w.path(), "a.txt"), nine(&[(2, "MINE")]));
    assert_eq!(gs(w.path(), &["stash", "list"]).lines().count(), 1);
    assert!(abort_operation(&dir).unwrap_err().contains("没有正在进行"));
    // other states are refused
    assert!(update_project(&dir, "weird", None, None).is_err());
    assert!(g(w.path(), &["switch", "-q", "--detach", "HEAD"]));
    assert!(update_project(&dir, "merge", None, None).unwrap_err().contains("detached"));
    assert!(g(w.path(), &["switch", "-q", "-c", "loose"]));
    assert!(update_project(&dir, "merge", None, None).unwrap_err().contains("没有上游"));
}

// ---------------------------------------------------------------------------------------------
// merge, rebase, state
// ---------------------------------------------------------------------------------------------

fn conflicting() -> Option<TempDir> {
    let w = repo()?;
    assert!(g(w.path(), &["switch", "-q", "-c", "feature"]));
    commit(w.path(), "a.txt", &nine(&[(2, "F2")]), "feature edits line 2");
    commit(w.path(), "a.txt", &nine(&[(2, "F2"), (8, "F8")]), "feature edits line 8");
    assert!(g(w.path(), &["switch", "-q", "main"]));
    commit(w.path(), "a.txt", &nine(&[(2, "M2"), (8, "M8")]), "main edits both lines");
    Some(w)
}

fn m(kind: &str, target: &str, smart: bool) -> IntegrateRequest {
    IntegrateRequest { smart, ..IntegrateRequest::simple(kind, target) }
}

#[test]
fn a_merge_with_conflicts_is_reported_with_its_state_and_can_be_aborted() {
    let Some(w) = conflicting() else { return };
    let dir = d(w.path());
    let o = integrate(&dir, &m("merge", "feature", false)).unwrap();
    assert_eq!(o.status, "conflict");
    let st = status(&dir, false).unwrap();
    assert_eq!(st.operation.as_deref(), Some("merge"));
    assert_eq!(st.entries.iter().filter(|e| e.kind == "conflicted").count(), 1);
    let det = st.op_detail.unwrap();
    assert_eq!((det.kind.as_str(), det.target.as_deref(), det.branch.as_deref()), ("merge", Some("feature"), Some("main")));
    assert_eq!(det.message.unwrap().lines().next().unwrap(), "Merge branch 'feature'");
    // nothing else may start while it is going on
    assert!(integrate(&dir, &m("rebase", "feature", false)).unwrap_err().contains("正在进行"));
    // continuing a merge is a commit, not a command
    assert!(continue_operation(&dir).unwrap_err().contains("提交"));
    assert_eq!(abort_operation(&dir).unwrap().kind, "merge");
    assert!(status(&dir, false).unwrap().op_detail.is_none());
    assert_eq!(read_file(w.path(), "a.txt"), nine(&[(2, "M2"), (8, "M8")]));
    // settled by hand it can be committed (the merge message is ready)
    assert_eq!(integrate(&dir, &m("merge", "feature", false)).unwrap().status, "conflict");
    write(w.path(), "a.txt", &nine(&[(2, "R2"), (8, "R8")]));
    assert!(gitops::mark_resolved(&dir, &["a.txt".to_string()]).is_ok());
    assert!(unmerged_files(&dir).is_empty());
    assert!(g(w.path(), &["commit", "-q", "--no-edit"]));
    assert!(operation_of(&dir).is_none());
    assert_eq!(gs(w.path(), &["rev-list", "--merges", "--count", "HEAD"]), "1");
}

#[test]
fn a_rebase_stops_commit_by_commit_and_continues() {
    let Some(w) = conflicting() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["switch", "-q", "feature"]));
    let o = integrate(&dir, &m("rebase", "main", false)).unwrap();
    assert_eq!(o.status, "conflict");
    let det = status(&dir, false).unwrap().op_detail.unwrap();
    assert_eq!((det.kind.as_str(), det.target.as_deref(), det.branch.as_deref(), det.step, det.total), ("rebase", Some("main"), Some("feature"), 1, 2));
    // conflicts left: no continuing
    let c = continue_operation(&dir).unwrap();
    assert_eq!((c.status.as_str(), c.files.clone()), ("unresolved", vec!["a.txt".to_string()]));
    // settle the first commit: the second stops too
    write(w.path(), "a.txt", &nine(&[(2, "R2"), (8, "M8")]));
    assert!(g(w.path(), &["add", "a.txt"]));
    let c = continue_operation(&dir).unwrap();
    assert_eq!(c.status, "conflict", "{}", c.output);
    let det = status(&dir, false).unwrap().op_detail.unwrap();
    assert_eq!((det.step, det.total), (2, 2));
    write(w.path(), "a.txt", &nine(&[(2, "R2"), (8, "R8")]));
    assert!(g(w.path(), &["add", "a.txt"]));
    let c = continue_operation(&dir).unwrap();
    assert_eq!(c.status, "ok", "{}", c.output);
    assert!(operation_of(&dir).is_none());
    assert_eq!(current_branch(&dir).as_deref(), Some("feature"));
    assert_eq!(gs(w.path(), &["rev-list", "--count", "main..feature"]), "2");
    // aborting a rebase brings the branch back
    assert!(g(w.path(), &["reset", "-q", "--hard", "main~1"]));
    commit(w.path(), "a.txt", &nine(&[(2, "X2")]), "again");
    let before = gs(w.path(), &["rev-parse", "HEAD"]);
    assert_eq!(integrate(&dir, &m("rebase", "main", false)).unwrap().status, "conflict");
    assert_eq!(abort_operation(&dir).unwrap().kind, "rebase");
    assert_eq!(gs(w.path(), &["rev-parse", "HEAD"]), before);
    assert_eq!(current_branch(&dir).as_deref(), Some("feature"));
}

#[test]
fn rebase_and_merge_with_local_changes_ask_for_a_smart_run() {
    let Some(w) = repo() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["switch", "-q", "-c", "feature"]));
    commit(w.path(), "f.txt", "f\n", "feature");
    assert!(g(w.path(), &["switch", "-q", "main"]));
    commit(w.path(), "m.txt", "m\n", "main moves");
    assert!(g(w.path(), &["switch", "-q", "feature"]));
    write(w.path(), "a.txt", &nine(&[(5, "dirty")]));
    // git refuses to rebase with local changes: nothing happened, the answer says why
    let o = integrate(&dir, &m("rebase", "main", false)).unwrap();
    assert_eq!(o.status, "would_overwrite");
    assert!(o.files.contains(&"a.txt".to_string()), "{:?}", o.files);
    assert_eq!(read_file(w.path(), "a.txt"), nine(&[(5, "dirty")]));
    // smart: stash, rebase, restore
    let o = integrate(&dir, &m("rebase", "main", true)).unwrap();
    assert_eq!((o.status.as_str(), o.stashed, o.stash_conflict), ("ok", true, false), "{}", o.output);
    assert_eq!(read_file(w.path(), "a.txt"), nine(&[(5, "dirty")]));
    assert!(gs(w.path(), &["stash", "list"]).is_empty());
    assert_eq!(gs(w.path(), &["rev-list", "--count", "main..feature"]), "1");
    // a merge whose files overlap the local changes
    assert!(g(w.path(), &["checkout", "-q", "--", "."]));
    assert!(g(w.path(), &["switch", "-q", "main"]));
    assert!(g(w.path(), &["switch", "-q", "-c", "edits"]));
    commit(w.path(), "a.txt", &nine(&[(3, "E3")]), "edits line 3");
    assert!(g(w.path(), &["switch", "-q", "main"]));
    write(w.path(), "a.txt", &nine(&[(3, "W3")]));
    let o = integrate(&dir, &m("merge", "edits", false)).unwrap();
    assert_eq!((o.status.as_str(), o.files.clone()), ("would_overwrite", vec!["a.txt".to_string()]), "{}", o.output);
    // smart: the stash applied after the merge conflicts with it; the stash stays
    let o = integrate(&dir, &m("merge", "edits", true)).unwrap();
    assert_eq!((o.status.as_str(), o.stashed, o.stash_conflict), ("ok", true, true));
    assert_eq!(gs(w.path(), &["stash", "list"]).lines().count(), 1);
}

#[test]
fn checkout_and_rebase_puts_the_other_branch_on_top_of_the_current_one() {
    let Some(w) = repo() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["switch", "-q", "-c", "feature"]));
    commit(w.path(), "f.txt", "f\n", "feature");
    assert!(g(w.path(), &["switch", "-q", "main"]));
    commit(w.path(), "m.txt", "m\n", "main moves");
    let mut r = m("checkout_rebase", "feature", false);
    r.base = Some("main".into());
    let o = integrate(&dir, &r).unwrap();
    assert_eq!((o.status.as_str(), o.branch.as_deref()), ("ok", Some("feature")), "{}", o.output);
    assert_eq!(gs(w.path(), &["rev-list", "--count", "main..feature"]), "1");
    assert_eq!(gs(w.path(), &["rev-list", "--count", "feature..main"]), "0");
    assert!(integrate(&dir, &m("checkout_rebase", "feature", false)).unwrap_err().contains("缺少"));
    assert!(integrate(&dir, &m("merge", "no-such", false)).unwrap_err().contains("找不到"));
    assert!(integrate(&dir, &m("dance", "main", false)).is_err());
    assert!(g(w.path(), &["switch", "-q", "--detach", "HEAD"]));
    assert!(integrate(&dir, &m("merge", "main", false)).unwrap_err().contains("detached"));
}

// ---------------------------------------------------------------------------------------------
// push
// ---------------------------------------------------------------------------------------------

fn pr(remote: &str, target: &str) -> PushRequest {
    PushRequest { branch: None, remote: remote.into(), target: target.into(), set_upstream: false, tags: false, force_lease: false, commit: None }
}

#[test]
fn the_push_preview_lists_what_would_go_out() {
    let Some((_bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    // up to date
    let p = push_preview(&dir, None, None, None).unwrap();
    assert_eq!((p.branch.as_str(), p.remote.as_str(), p.target.as_str()), ("main", "origin", "main"));
    assert!(p.commits.is_empty() && p.total == 0 && !p.new_branch && p.protected && p.upstream.as_deref() == Some("origin/main"));
    commit(w.path(), "c1.txt", "1", "first");
    commit(w.path(), "c2.txt", "2", "second");
    let p = push_preview(&dir, None, None, None).unwrap();
    assert_eq!(p.total, 2);
    assert_eq!(p.commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), vec!["second", "first"]);
    // a new branch: everything the remote does not have
    assert!(g(w.path(), &["switch", "-q", "-c", "feature/x"]));
    commit(w.path(), "x.txt", "x", "on x");
    let p = push_preview(&dir, None, None, None).unwrap();
    assert!(p.new_branch && p.upstream.is_none() && !p.protected);
    assert_eq!((p.remote.as_str(), p.target.as_str(), p.total), ("origin", "feature/x", 3));
    // another target name
    let p = push_preview(&dir, None, Some("origin"), Some("other-name")).unwrap();
    assert_eq!(p.target, "other-name");
    // protected by the name of the target, too
    assert!(push_preview(&dir, None, Some("origin"), Some("master")).unwrap().protected);
    assert!(push_preview(&dir, None, Some("nowhere"), None).unwrap_err().contains("没有名为"));
    // another branch than the current one: its own commits, and it can be pushed from here
    assert!(g(w.path(), &["switch", "-q", "main"]));
    let p = push_preview(&dir, Some("feature/x"), None, None).unwrap();
    assert_eq!((p.branch.as_str(), p.target.as_str(), p.new_branch, p.total), ("feature/x", "feature/x", true, 3));
    assert!(push_preview(&dir, Some("ghost"), None, None).unwrap_err().contains("不存在"));
    let o = push(&dir, &PushRequest { branch: Some("feature/x".into()), ..pr("origin", "feature/x") }, None, None).unwrap();
    assert!(o.sync.ok, "{}", o.sync.output);
    assert_eq!(current_branch(&dir).as_deref(), Some("main"));
    assert!(g(w.path(), &["switch", "-q", "feature/x"]));
    assert!(g(w.path(), &["switch", "-q", "--detach", "HEAD"]));
    assert!(push_preview(&dir, None, None, None).unwrap_err().contains("detached"));
}

#[test]
fn a_preview_without_a_remote_is_an_error() {
    let Some(w) = repo() else { return };
    assert!(push_preview(&d(w.path()), None, None, None).unwrap_err().contains("没有配置远程仓库"));
}

#[test]
fn pushing_a_new_branch_with_upstream_tags_and_another_target_name() {
    let Some((bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["switch", "-q", "-c", "feature/x"]));
    commit(w.path(), "x.txt", "x", "on x");
    assert!(g(w.path(), &["tag", "-a", "v1", "-m", "release"]));
    assert!(g(w.path(), &["tag", "light"]));
    let mut r = pr("origin", "feature/x");
    r.set_upstream = true;
    r.tags = true;
    let o = push(&dir, &r, None, None).unwrap();
    assert!(o.sync.ok && o.sync.set_upstream && o.rejected.is_none(), "{}", o.sync.output);
    assert_eq!(o.sync.command, "git push -u --follow-tags origin feature/x:feature/x");
    assert_eq!(gs(w.path(), &["rev-parse", "--abbrev-ref", "feature/x@{u}"]), "origin/feature/x");
    assert_eq!(gs(bare.path(), &["rev-parse", "refs/heads/feature/x"]), gs(w.path(), &["rev-parse", "HEAD"]));
    let tags = gs(bare.path(), &["tag", "--list"]);
    assert!(tags.contains("v1") && !tags.contains("light"), "--follow-tags sends annotated tags only: {tags}");
    // another name on the remote
    commit(w.path(), "y.txt", "y", "more");
    let o = push(&dir, &pr("origin", "renamed-there"), None, None).unwrap();
    assert!(o.sync.ok && !o.sync.set_upstream);
    assert_eq!(gs(bare.path(), &["rev-parse", "refs/heads/renamed-there"]), gs(w.path(), &["rev-parse", "HEAD"]));
    // nothing to push is not an error
    let o = push(&dir, &pr("origin", "renamed-there"), None, None).unwrap();
    assert!(o.sync.ok);
    // wrong remote, wrong name, no branch
    assert!(push(&dir, &pr("nowhere", "x"), None, None).is_err());
    assert!(push(&dir, &pr("origin", "bad name"), None, None).is_err());
    assert!(g(w.path(), &["switch", "-q", "--detach", "HEAD"]));
    assert!(push(&dir, &pr("origin", "x"), None, None).unwrap_err().contains("detached"));
}

#[test]
fn a_rejected_push_says_how_many_commits_the_remote_has() {
    let Some((bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    let b = clone_of(bare.path());
    commit(b.path(), "b1.txt", "1", "remote one");
    commit(b.path(), "b2.txt", "2", "remote two");
    assert!(g(b.path(), &["push", "-q"]));
    commit(w.path(), "mine.txt", "m", "mine");
    let o = push(&dir, &pr("origin", "main"), None, None).unwrap();
    assert!(!o.sync.ok && !o.sync.auth);
    let rej = o.rejected.expect("rejected");
    assert_eq!((rej.kind.as_str(), rej.behind), ("behind", Some(2)));
    // the remote is untouched
    assert_eq!(gs(bare.path(), &["rev-parse", "main"]), gs(b.path(), &["rev-parse", "HEAD"]));
    // "merge, then push" works
    let m = integrate(&dir, &m("merge", "origin/main", false)).unwrap();
    assert_eq!(m.status, "ok", "{}", m.output);
    let o = push(&dir, &pr("origin", "main"), None, None).unwrap();
    assert!(o.sync.ok && o.rejected.is_none(), "{}", o.sync.output);
    // an unreachable remote is not a rejection
    assert!(g(w.path(), &["remote", "set-url", "origin", &d(&bare.path().join("gone.git"))]));
    commit(w.path(), "more.txt", "m", "more");
    let o = push(&dir, &pr("origin", "main"), None, None).unwrap();
    assert!(!o.sync.ok && o.rejected.is_none());
}

#[test]
fn force_with_lease_overwrites_only_what_we_know_and_never_a_protected_branch() {
    let Some((bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    // protected: refused before git is asked, by the local and by the target name
    assert!(push(&dir, &PushRequest { force_lease: true, ..pr("origin", "main") }, None, None).unwrap_err().contains("受保护"));
    assert!(g(w.path(), &["switch", "-q", "-c", "feature"]));
    commit(w.path(), "f.txt", "f", "feature");
    assert!(push(&dir, &PushRequest { force_lease: true, ..pr("origin", "develop") }, None, None).unwrap_err().contains("受保护"));
    assert!(push(&dir, &PushRequest { force_lease: true, set_upstream: true, ..pr("origin", "feature") }, None, None).unwrap().sync.ok);
    // amend: a plain push is rejected, the forced one works
    assert!(g(w.path(), &["commit", "-q", "--amend", "-m", "feature, amended"]));
    let o = push(&dir, &pr("origin", "feature"), None, None).unwrap();
    assert!(!o.sync.ok && o.rejected.is_some());
    let o = push(&dir, &PushRequest { force_lease: true, ..pr("origin", "feature") }, None, None).unwrap();
    assert!(o.sync.ok, "{}", o.sync.output);
    assert_eq!(o.sync.command, "git push --force-with-lease origin feature:feature");
    assert_eq!(gs(bare.path(), &["log", "-1", "--format=%s", "feature"]), "feature, amended");
    // somebody pushed meanwhile and we have not fetched: the lease refuses
    let b = clone_of(bare.path());
    assert!(g(b.path(), &["switch", "-q", "feature"]));
    commit(b.path(), "theirs.txt", "t", "their commit");
    assert!(g(b.path(), &["push", "-q"]));
    assert!(g(w.path(), &["commit", "-q", "--amend", "-m", "amended again"]));
    let o = push(&dir, &PushRequest { force_lease: true, ..pr("origin", "feature") }, None, None).unwrap();
    assert!(!o.sync.ok);
    let rej = o.rejected.expect("stale");
    assert_eq!(rej.kind, "stale");
    assert_eq!(rej.behind, Some(2), "the amended commit they had and their own");
    assert_eq!(gs(bare.path(), &["log", "-1", "--format=%s", "feature"]), "their commit", "their commit is still there");
    // fetching the commit (the push did, so does every 获取) does not make it ours to throw away
    let o = push(&dir, &PushRequest { force_lease: true, ..pr("origin", "feature") }, None, None).unwrap();
    assert_eq!((o.sync.ok, o.rejected.map(|r| r.kind)), (false, Some("stale".to_string())), "{}", o.sync.output);
    assert_eq!(gs(bare.path(), &["log", "-1", "--format=%s", "feature"]), "their commit");
    // once it is part of the branch, the branch can be rewritten and forced again
    assert!(g(w.path(), &["rebase", "-q", "origin/feature"]));
    commit(w.path(), "more.txt", "m", "more");
    assert!(push(&dir, &pr("origin", "feature"), None, None).unwrap().sync.ok);
    assert!(g(w.path(), &["commit", "-q", "--amend", "-m", "with theirs"]));
    let o = push(&dir, &PushRequest { force_lease: true, ..pr("origin", "feature") }, None, None).unwrap();
    assert!(o.sync.ok, "{}", o.sync.output);
    assert_eq!(gs(bare.path(), &["log", "--format=%s", "-2", "feature"]), "with theirs\ntheir commit");
}

#[test]
fn a_cancelled_push_is_not_a_rejection() {
    let Some((_bare, w)) = with_remote() else { return };
    let dir = d(w.path());
    commit(w.path(), "c.txt", "c", "c");
    let op = gitops::begin_op("gb-cancel");
    gitops::cancel_op("gb-cancel");
    let o = push(&dir, &pr("origin", "main"), Some(op), None).unwrap();
    gitops::end_op("gb-cancel");
    assert!(o.sync.cancelled && !o.sync.ok && o.rejected.is_none());
}

// ---------------------------------------------------------------------------------------------
// compare
// ---------------------------------------------------------------------------------------------

#[test]
fn compare_lists_the_commits_each_side_has_alone_and_the_files() {
    let Some(w) = repo() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["switch", "-q", "-c", "feature"]));
    commit(w.path(), "x.txt", "x\n", "feature one");
    commit(w.path(), "a.txt", &nine(&[(5, "F5")]), "feature two");
    assert!(g(w.path(), &["switch", "-q", "main"]));
    commit(w.path(), "m.txt", "m\n", "main only");
    let c = compare(&dir, "feature").unwrap();
    assert_eq!((c.cur.as_str(), c.x.as_str(), c.count_x, c.count_cur), ("main", "feature", 2, 1));
    assert_eq!(c.only_x.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), vec!["feature two", "feature one"]);
    assert_eq!(c.only_cur[0].subject, "main only");
    // `main...feature`: what feature changed since they parted, not what main did
    let mut names: Vec<(&str, &str)> = c.files.iter().map(|f| (f.status.as_str(), f.path.as_str())).collect();
    names.sort();
    assert_eq!(names, vec![("A", "x.txt"), ("M", "a.txt")]);
    // a file both sides changed: its diff starts from where they parted, like the list
    commit(w.path(), "a.txt", &nine(&[(1, "M1")]), "main changes the same file");
    let c = compare(&dir, "feature").unwrap();
    let f = gitops::refs_diff(&dir, "a.txt", None, c.base.as_deref().unwrap(), Some("feature")).unwrap();
    assert_eq!((f.old_text, f.new_text), (nine(&[]), nine(&[(5, "F5")])));
    assert!(c.files.iter().find(|f| f.path == "x.txt").unwrap().added == Some(1));
    assert!(!c.truncated && c.total_files == 2);
    // detached: the current side is the hash
    assert!(g(w.path(), &["switch", "-q", "--detach", "HEAD"]));
    assert_eq!(compare(&dir, "feature").unwrap().cur.len(), 7);
    assert!(compare(&dir, "ghost").is_err() && compare(&dir, "--all").is_err());
    // against the worktree
    assert!(g(w.path(), &["switch", "-q", "main"]));
    write(w.path(), "a.txt", &nine(&[(5, "W5")]));
    let (files, total, truncated) = compare_worktree(&dir, "feature").unwrap();
    assert!(!truncated && total == files.len());
    let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
    assert!(paths.contains(&"a.txt") && paths.contains(&"x.txt") && paths.contains(&"m.txt"), "{paths:?}");
    assert!(compare_worktree(&dir, "ghost").is_err());
}

#[test]
fn a_file_between_two_revisions_or_a_revision_and_the_worktree() {
    let Some(w) = repo() else { return };
    let dir = d(w.path());
    commit(w.path(), "a.txt", &nine(&[(1, "changed")]), "second");
    let c2 = gs(w.path(), &["rev-parse", "HEAD"]);
    let c1 = gs(w.path(), &["rev-parse", "HEAD~1"]);
    let df = gitops::refs_diff(&dir, "a.txt", None, "HEAD~1", Some("HEAD")).unwrap();
    assert_eq!((df.old_text.as_str(), df.new_text.as_str()), (nine(&[]).as_str(), nine(&[(1, "changed")]).as_str()));
    assert!(df.old_exists && df.new_exists && !df.binary);
    // a root commit has no parent: the old side does not exist
    let root = gitops::refs_diff(&dir, "a.txt", None, &format!("{c1}^"), Some(&c1)).unwrap();
    assert!(!root.old_exists && root.new_exists && root.old_text.is_empty());
    // a file that the commit removed
    commit(w.path(), "gone.txt", "g", "adds gone");
    assert!(g(w.path(), &["rm", "-q", "gone.txt"]));
    assert!(g(w.path(), &["commit", "-q", "-m", "removes gone"]));
    let rm = gitops::refs_diff(&dir, "gone.txt", None, "HEAD~1", Some("HEAD")).unwrap();
    assert!(rm.old_exists && !rm.new_exists && rm.old_text == "g");
    // the worktree as the right side
    write(w.path(), "a.txt", "worktree\n");
    let wt = gitops::refs_diff(&dir, "a.txt", None, &c2, None).unwrap();
    assert_eq!((wt.old_text.as_str(), wt.new_text.as_str()), (nine(&[(1, "changed")]).as_str(), "worktree\n"));
    // a rename reads the old path on the left
    assert!(g(w.path(), &["checkout", "-q", "--", "a.txt"]));
    assert!(g(w.path(), &["mv", "a.txt", "b.txt"]));
    assert!(g(w.path(), &["commit", "-q", "-m", "rename"]));
    let rn = gitops::refs_diff(&dir, "b.txt", Some("a.txt"), "HEAD~1", Some("HEAD")).unwrap();
    assert!(rn.old_exists && rn.new_exists && rn.old_text == rn.new_text);
    // binary
    std::fs::write(w.path().join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
    assert!(g(w.path(), &["add", "bin.dat"]));
    assert!(g(w.path(), &["commit", "-q", "-m", "binary"]));
    assert!(gitops::refs_diff(&dir, "bin.dat", None, "HEAD~1", Some("HEAD")).unwrap().binary);
    // nothing unsafe gets through
    assert!(gitops::refs_diff(&dir, "../x", None, "HEAD", None).is_err());
    assert!(gitops::refs_diff(&dir, ".git/config", None, "HEAD", None).is_err());
    assert!(gitops::refs_diff(&dir, "a.txt", None, "--output=x", None).is_err());
    assert!(gitops::refs_diff(&dir, "a.txt", None, "HEAD:a.txt", None).is_err());
    assert!(gitops::refs_diff(&dir, "a.txt", None, "HEAD", Some("-x")).is_err());
}

// ---------------------------------------------------------------------------------------------
//: the options of the merge and rebase dialogs
// ---------------------------------------------------------------------------------------------

fn opts(f: impl FnOnce(&mut IntegrateRequest)) -> IntegrateRequest {
    let mut r = IntegrateRequest::simple("merge", "feature");
    f(&mut r);
    r
}

#[test]
fn merge_options_exclude_each_other_and_make_the_command() {
    assert_eq!(merge_options_problem(&opts(|_| {})), None);
    assert!(merge_options_problem(&opts(|r| {
        r.ff_only = true;
        r.no_ff = true
    }))
    .unwrap()
    .contains("--ff-only"));
    assert!(merge_options_problem(&opts(|r| {
        r.ff_only = true;
        r.squash = true
    }))
    .is_some());
    assert!(merge_options_problem(&opts(|r| {
        r.squash = true;
        r.no_ff = true
    }))
    .unwrap()
    .contains("--squash"));
    assert!(merge_options_problem(&opts(|r| {
        r.squash = true;
        r.message = Some("m".into())
    }))
    .is_some());
    assert!(merge_options_problem(&opts(|r| {
        r.ff_only = true;
        r.message = Some("m".into())
    }))
    .is_some());
    assert_eq!(
        merge_options_problem(&opts(|r| {
            r.no_ff = true;
            r.no_commit = true;
            r.message = Some("m".into())
        })),
        None
    );
    assert_eq!(merge_args(&opts(|_| {}), "feature"), ["merge", "--no-edit", "feature"]);
    assert_eq!(
        merge_args(
            &opts(|r| {
                r.no_ff = true;
                r.message = Some("  hello  ".into())
            }),
            "feature"
        ),
        ["merge", "--no-ff", "-m", "hello", "feature"]
    );
    assert_eq!(merge_args(&opts(|r| r.squash = true), "feature"), ["merge", "--squash", "feature"]);
    assert_eq!(
        merge_args(
            &opts(|r| {
                r.ff_only = true;
                r.no_commit = true
            }),
            "x"
        ),
        ["merge", "--ff-only", "--no-commit", "--no-edit", "x"]
    );
    let mut r = IntegrateRequest::simple("rebase", "main");
    assert_eq!(rebase_args(&r, "main"), ["rebase", "main"]);
    r.upstream = Some("base".into());
    r.rebase_merges = true;
    r.keep_empty = true;
    assert_eq!(rebase_args(&r, "main"), ["rebase", "--rebase-merges", "--keep-empty", "--onto", "main", "base"]);
}

/// `main` and `feature` each with one commit on top of init.
fn diverged() -> Option<TempDir> {
    let w = repo()?;
    assert!(g(w.path(), &["switch", "-q", "-c", "feature"]));
    commit(w.path(), "f.txt", "feature\n", "feature adds f");
    assert!(g(w.path(), &["switch", "-q", "main"]));
    commit(w.path(), "m.txt", "main\n", "main adds m");
    Some(w)
}

#[test]
fn the_merge_dialog_options_do_what_they_say() {
    let Some(w) = diverged() else { return };
    let dir = d(w.path());
    // --ff-only refuses a diverged branch and changes nothing
    let e = integrate(&dir, &opts(|r| r.ff_only = true)).unwrap_err();
    assert!(e.to_lowercase().contains("fast-forward") || e.contains("ff"), "{e}");
    assert!(operation_of(&dir).is_none());
    // contradicting options are refused before git runs
    assert!(
        check_integrate(
            &dir,
            &opts(|r| {
                r.squash = true;
                r.no_ff = true
            })
        )
        .is_err()
    );
    // --no-ff with a message: a merge commit with that message, even where a fast-forward was possible
    assert!(g(w.path(), &["switch", "-q", "-c", "ahead", "main"]));
    commit(w.path(), "x.txt", "x\n", "ahead adds x");
    assert!(g(w.path(), &["switch", "-q", "main"]));
    let o = integrate(&dir, &IntegrateRequest { no_ff: true, message: Some("Merge ahead (custom)".into()), ..IntegrateRequest::simple("merge", "ahead") }).unwrap();
    assert_eq!(o.status, "ok");
    assert!(!o.pending_commit);
    assert_eq!(gs(w.path(), &["log", "-1", "--format=%s"]), "Merge ahead (custom)");
    assert_eq!(gs(w.path(), &["rev-list", "--merges", "--count", "HEAD"]), "1");
    // --squash: the changes wait in the worktree, nothing is committed, the message git prepared comes back
    let before = gs(w.path(), &["rev-parse", "HEAD"]);
    let o = integrate(&dir, &opts(|r| r.squash = true)).unwrap();
    assert_eq!(o.status, "ok");
    assert!(o.pending_commit);
    assert!(o.message.as_deref().unwrap_or("").contains("Squashed commit"), "{:?}", o.message);
    assert_eq!(gs(w.path(), &["rev-parse", "HEAD"]), before);
    assert_eq!(read_file(w.path(), "f.txt"), "feature\n");
    assert!(operation_of(&dir).is_none(), "a squash leaves no merge in progress");
    assert!(g(w.path(), &["reset", "-q", "--hard"]));
    // --no-commit: a merge in progress without conflicts (the state bar offers the commit)
    let o = integrate(
        &dir,
        &opts(|r| {
            r.no_commit = true;
            r.no_ff = true
        }),
    )
    .unwrap();
    assert!(o.pending_commit);
    assert_eq!(operation_of(&dir).as_deref(), Some("merge"));
    assert!(unmerged_files(&dir).is_empty());
    assert!(o.message.as_deref().unwrap_or("").starts_with("Merge branch 'feature'"));
    assert!(abort_operation(&dir).is_ok());
    // up to date: nothing pending
    assert!(g(w.path(), &["merge", "-q", "--no-edit", "feature"]));
    let o = integrate(&dir, &opts(|r| r.squash = true)).unwrap();
    assert!(!o.pending_commit);
}

#[test]
fn the_rebase_dialog_options_onto_keep_empty_and_merges() {
    let Some(w) = diverged() else { return };
    let dir = d(w.path());
    // feature (one commit on init) rebased --onto main from init: the same as a plain rebase
    let init = gs(w.path(), &["rev-parse", "main~1"]);
    assert!(g(w.path(), &["switch", "-q", "feature"]));
    let mut r = IntegrateRequest::simple("rebase", "main");
    r.upstream = Some(init.clone());
    assert_eq!(range_count(&dir, &init, "HEAD").unwrap(), 1);
    assert_eq!(range_count(&dir, "main", "HEAD").unwrap(), 1);
    assert!(range_count(&dir, "nope", "HEAD").is_err());
    assert!(range_count(&dir, "--x", "HEAD").is_err());
    let o = integrate(&dir, &r).unwrap();
    assert_eq!(o.status, "ok");
    assert_eq!(gs(w.path(), &["log", "--format=%s", "-3"]), "feature adds f\nmain adds m\ninit");
    // an upstream that is not a commit, and one for a merge
    let mut bad = IntegrateRequest::simple("rebase", "main");
    bad.upstream = Some("nope".into());
    assert!(check_integrate(&dir, &bad).unwrap_err().contains("找不到"));
    let mut bad = IntegrateRequest::simple("merge", "main");
    bad.upstream = Some(init);
    assert!(check_integrate(&dir, &bad).unwrap_err().contains("变基"));
    // --keep-empty keeps a commit with no changes
    assert!(g(w.path(), &["switch", "-q", "-c", "empties", "main"]));
    assert!(g(w.path(), &["commit", "-q", "--allow-empty", "-m", "empty one"]));
    assert!(g(w.path(), &["switch", "-q", "main"]));
    commit(w.path(), "n.txt", "n\n", "main moves on");
    assert!(g(w.path(), &["switch", "-q", "empties"]));
    let base = gs(w.path(), &["rev-parse", "empties~1"]);
    let mut r = IntegrateRequest::simple("rebase", "main");
    r.upstream = Some(base);
    r.keep_empty = true;
    assert_eq!(integrate(&dir, &r).unwrap().status, "ok");
    assert_eq!(gs(w.path(), &["log", "-1", "--format=%s"]), "empty one");
}

#[test]
fn nothing_that_moves_the_branch_runs_while_something_is_in_progress() {
    let Some(w) = conflicting() else { return };
    let dir = d(w.path());
    assert_eq!(integrate(&dir, &m("merge", "feature", false)).unwrap().status, "conflict");
    assert!(gitops::busy_refusal(&dir, "推送").unwrap().contains("合并"));
    let e = prepare_checkout(&dir, &CheckoutRequest { kind: "local".into(), target: "feature".into(), base: None, overwrite: false, checkout: true, strategy: "normal".into() }).err().unwrap();
    assert!(e.contains("切换") && e.contains("合并"), "{e}");
    assert!(gitops::sync(&dir, "push", None, None).unwrap_err().contains("推送"));
    assert!(gitops::sync(&dir, "update", None, None).unwrap_err().contains("更新"));
}

// ---------------------------------------------------------------------------------------------
// the stash of an operation
// ---------------------------------------------------------------------------------------------

/// A hook of the repository (a shell script).
fn hook(dir: &Path, name: &str, script: &str) {
    let f = dir.join(".git/hooks").join(name);
    std::fs::create_dir_all(f.parent().unwrap()).unwrap();
    std::fs::write(&f, format!("#!/bin/sh\n{script}\n")).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

#[test]
fn every_operation_gets_its_own_stash_back_whatever_happens_to_the_list() {
    let Some(w) = repo() else { return };
    let (p, dir) = (w.path(), d(w.path()));
    let t = tempfile::tempdir().unwrap();
    let other = t.path().join("other");
    assert!(g(p, &["worktree", "add", "-q", "-b", "other", &d(&other)]));
    write(p, "a.txt", &nine(&[(1, "main's work")]));
    write(p, "m.txt", "main's file\n");
    write(&other, "a.txt", &nine(&[(1, "other's work")]));
    let a = stash_push(&dir, "same message").unwrap().unwrap();
    let b = stash_push(&d(&other), "same message").unwrap().unwrap();
    // somebody stashes in a terminal, and drops one that is in between
    write(&other, "a.txt", &nine(&[(9, "by hand")]));
    assert!(g(&other, &["stash", "push", "-q", "-m", "by hand"]));
    write(p, "x.txt", "x");
    assert!(g(p, &["stash", "push", "-q", "-u", "-m", "x"]));
    assert!(g(p, &["stash", "drop", "-q", "stash@{1}"]));
    stash_pop(&dir, &a).unwrap();
    stash_pop(&d(&other), &b).unwrap();
    assert_eq!((read_file(p, "a.txt"), read_file(p, "m.txt")), (nine(&[(1, "main's work")]), "main's file\n".to_string()));
    assert_eq!(read_file(&other, "a.txt"), nine(&[(1, "other's work")]));
    assert_eq!(gs(p, &["stash", "list", "--format=%gs"]), "On main: x", "only the ones that came back are gone");
    // a stash that was dropped meanwhile still comes back
    let a = stash_push(&dir, "m").unwrap().unwrap();
    assert!(g(p, &["stash", "clear"]));
    stash_pop(&dir, &a).unwrap();
    assert_eq!(read_file(p, "m.txt"), "main's file\n");
    // nothing to stash
    assert!(g(p, &["reset", "-q", "--hard"]) && g(p, &["clean", "-fdq"]));
    assert!(stash_push(&dir, "m").unwrap().is_none());
}

#[test]
fn two_worktrees_switch_at_once_and_keep_their_changes() {
    let Some(w) = repo() else { return };
    let p = w.path();
    let t = tempfile::tempdir().unwrap();
    let mut dirs = vec![d(p)];
    for n in ["one", "two"] {
        let f = t.path().join(n);
        assert!(g(p, &["worktree", "add", "-q", "-b", n, &d(&f)]));
        dirs.push(d(&f));
    }
    for (i, dir) in dirs.iter().enumerate() {
        assert!(g(p, &["branch", &format!("target-{i}")]));
        write(Path::new(dir), "a.txt", &nine(&[(2, &format!("work {i}"))]));
    }
    std::thread::scope(|s| {
        for (i, dir) in dirs.iter().enumerate() {
            s.spawn(move || {
                let o = checkout(dir, &with(req("local", &format!("target-{i}")), "smart")).unwrap();
                assert!(o.stashed && !o.stash_kept, "{}", o.output);
            });
        }
    });
    for (i, dir) in dirs.iter().enumerate() {
        assert_eq!(read_file(Path::new(dir), "a.txt"), nine(&[(2, &format!("work {i}"))]));
    }
    assert!(gs(p, &["stash", "list"]).is_empty());
}

#[test]
fn a_file_that_is_no_longer_tracked_stays_so_through_a_smart_checkout() {
    let Some(w) = repo() else { return };
    let (p, dir) = (w.path(), d(w.path()));
    commit(p, ".env", "KEY=\n", "env");
    assert!(g(p, &["branch", "side"]));
    write(p, ".env", "KEY=local\n");
    write(p, ".git/info/exclude", ".env\n");
    assert!(g(p, &["rm", "-q", "--cached", ".env"]));
    let o = checkout(&dir, &with(req("local", "side"), "smart")).unwrap();
    assert!(o.stashed && !o.stash_kept, "{}", o.output);
    assert_eq!(read_file(p, ".env"), "KEY=local\n");
    assert_eq!(gs(p, &["status", "--porcelain"]), "D  .env");
}

#[test]
fn changes_that_cannot_be_put_back_are_always_reported() {
    let Some((bare, w)) = with_remote() else { return };
    let (p, dir) = (w.path(), d(w.path()));
    let b = clone_of(bare.path());
    commit(b.path(), "b1.txt", "1", "remote one");
    assert!(g(b.path(), &["push", "-q"]));
    assert!(g(p, &["branch", "side"]));
    let sha = |o: &Option<String>| assert_eq!(*o, Some(gs(p, &["rev-parse", "stash@{0}"])));
    let again = || {
        let _ = std::fs::remove_file(p.join(".git/index.lock"));
        assert!(g(p, &["reset", "-q", "--hard"]) && g(p, &["stash", "pop", "-q"]));
    };
    // something holds the index when the changes should come back
    write(p, "a.txt", &nine(&[(4, "mine")]));
    hook(p, "post-merge", ": >.git/index.lock");
    hook(p, "post-checkout", ": >.git/index.lock");
    let o = update_project(&dir, "merge", None, None).unwrap();
    assert!(o.sync.ok && o.stashed && o.stash_kept && !o.stash_conflict && !o.conflicts, "{}", o.sync.output);
    sha(&o.stash_sha);
    assert!(o.sync.output.contains("储藏"), "{}", o.sync.output);
    again();
    assert_eq!(read_file(p, "a.txt"), nine(&[(4, "mine")]));
    let o = checkout(&dir, &with(req("local", "side"), "smart")).unwrap();
    assert!(o.stashed && o.stash_kept && !o.stash_conflict, "{}", o.output);
    sha(&o.stash_sha);
    again();
    let _ = std::fs::remove_file(p.join(".git/index.lock"));
    let o = integrate(&dir, &m("merge", "main", true)).unwrap();
    assert!(o.status == "ok" && o.stashed && o.stash_kept && !o.stash_conflict, "{}", o.output);
    sha(&o.stash_sha);
    again();
    // the operation itself fails, and so does putting the changes back: the error says where they are
    let _ = std::fs::remove_file(p.join(".git/index.lock"));
    std::fs::remove_file(p.join(".git/hooks/post-merge")).unwrap();
    hook(p, "pre-rebase", ": >.git/index.lock; exit 1");
    let far = gs(p, &["commit-tree", "-p", "main~1", "-m", "far", "main~1^{tree}"]);
    assert!(g(p, &["branch", "far", &far]));
    let e = integrate(&dir, &m("rebase", "far", true)).unwrap_err();
    assert!(e.contains(&short(&gs(p, &["rev-parse", "stash@{0}"]))), "{e}");
}

// ---------------------------------------------------------------------------------------------
// the two halves of an update
// ---------------------------------------------------------------------------------------------

#[test]
fn an_update_can_be_cancelled_while_it_fetches_and_then_nothing_has_changed() {
    let Some((bare, w)) = with_remote() else { return };
    let (p, dir) = (w.path(), d(w.path()));
    let b = clone_of(bare.path());
    commit(b.path(), "b1.txt", "1", "remote one");
    assert!(g(b.path(), &["push", "-q"]));
    write(p, "a.txt", &nine(&[(4, "mine")]));
    let head = gs(p, &["rev-parse", "HEAD"]);
    // the fetch hangs in the program that talks to the remote
    assert!(g(p, &["config", "remote.origin.uploadpack", "sleep 30; git-upload-pack"]));
    let op = gitops::begin_op("update-cancel");
    let t = std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_millis(700));
        gitops::cancel_op("update-cancel")
    });
    let o = update_project(&dir, "merge", Some(op), None).unwrap();
    assert!(t.join().unwrap());
    gitops::end_op("update-cancel");
    assert!(o.sync.cancelled && !o.sync.ok && !o.stashed && !o.stash_kept && !o.conflicts);
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), head);
    assert_eq!(read_file(p, "a.txt"), nine(&[(4, "mine")]));
    assert!(gs(p, &["stash", "list"]).is_empty() && !p.join(".git/index.lock").exists());
}

#[test]
fn cancelling_does_not_kill_git_while_it_writes_the_files() {
    let Some((bare, w)) = with_remote() else { return };
    let (p, dir) = (w.path(), d(w.path()));
    let b = clone_of(bare.path());
    commit(b.path(), "b1.txt", "1", "remote one");
    assert!(g(b.path(), &["push", "-q"]));
    write(p, "a.txt", &nine(&[(4, "mine")]));
    hook(p, "post-merge", ": >.git/started; n=0; while [ ! -e .git/go ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done");
    let op = gitops::begin_op("update-late");
    let git = p.join(".git");
    let t = std::thread::spawn(move || {
        while !git.join("started").exists() {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(gitops::cancel_op("update-late"));
        std::fs::write(git.join("go"), "").unwrap();
    });
    let o = update_project(&dir, "merge", Some(op), None).unwrap();
    t.join().unwrap();
    gitops::end_op("update-late");
    assert!(o.sync.ok && !o.sync.cancelled && o.stashed && !o.stash_kept, "{}", o.sync.output);
    assert_eq!((read_file(p, "a.txt"), read_file(p, "b1.txt")), (nine(&[(4, "mine")]), "1".to_string()));
}

#[test]
fn an_update_does_what_git_pull_does_with_the_same_settings() {
    let Some((bare, w)) = with_remote() else { return };
    let (p, dir) = (w.path(), d(w.path()));
    let b = clone_of(bare.path());
    // the message of the merge commit names the branch and the remote
    commit(b.path(), "b1.txt", "1", "remote one");
    assert!(g(b.path(), &["push", "-q"]));
    commit(p, "m1.txt", "1", "local one");
    assert!(g(p, &["config", "pull.ff", "only"]));
    assert!(update_project(&dir, "merge", None, None).unwrap().sync.ok);
    assert_eq!(gs(p, &["log", "-1", "--format=%s"]), format!("Merge branch 'main' of {}", d(bare.path())));
    assert!(gs(p, &["reflog", "-1", "--format=%gs"]).starts_with("pull: "));
    // `pull.ff=false`: a merge commit also where a fast-forward would do
    assert!(g(p, &["push", "-q"]) && g(b.path(), &["pull", "-q"]));
    commit(b.path(), "b2.txt", "2", "remote two");
    assert!(g(b.path(), &["push", "-q"]));
    assert!(g(p, &["config", "pull.ff", "false"]));
    assert!(update_project(&dir, "merge", None, None).unwrap().sync.ok);
    assert_eq!(gs(p, &["log", "-1", "--format=%P"]).split(' ').count(), 2);
    assert!(g(p, &["config", "--unset", "pull.ff"]));
    // a rebase leaves out what the upstream has thrown away since
    assert!(g(p, &["reset", "-q", "--hard", "origin/main"]));
    commit(p, "m2.txt", "2", "local two");
    assert!(g(b.path(), &["reset", "-q", "--hard", "HEAD~1"]));
    commit(b.path(), "b3.txt", "3", "remote three");
    assert!(g(b.path(), &["push", "-q", "-f"]));
    let o = update_project(&dir, "rebase", None, None).unwrap();
    assert!(o.sync.ok, "{}", o.sync.output);
    assert_eq!(gs(p, &["log", "-2", "--format=%s"]), "local two\nremote three");
    assert!(!p.join("b2.txt").exists());
    // the simple update of the toolbar
    commit(b.path(), "b4.txt", "4", "remote four");
    assert!(g(b.path(), &["push", "-q"]));
    let r = gitops::sync(&dir, "update", None, None).unwrap();
    assert!(!r.ok && r.output.to_lowercase().contains("fast-forward"), "{}", r.output);
    assert!(g(p, &["reset", "-q", "--hard", "HEAD~1"]));
    assert!(gitops::sync(&dir, "update", None, None).unwrap().ok);
    assert!(p.join("b4.txt").exists());
    // the upstream branch is gone on the remote
    assert!(g(p, &["switch", "-q", "-c", "topic"]) && g(p, &["push", "-q", "-u", "origin", "topic"]));
    assert!(g(b.path(), &["push", "-q", "origin", "--delete", "topic"]));
    let o = update_project(&dir, "merge", None, None).unwrap();
    assert!(!o.sync.ok && !o.conflicts, "{}", o.sync.output);
}

#[test]
fn submodules_follow_an_update_when_the_configuration_asks_for_it() {
    let Some((bare, w)) = with_remote() else { return };
    let (p, dir) = (w.path(), d(w.path()));
    let Some(lib) = repo() else { return };
    let allow = ["-c", "protocol.file.allow=always"];
    let b = clone_of(bare.path());
    assert!(g(b.path(), &[&allow[..], &["submodule", "add", "-q", &d(lib.path()), "lib"]].concat()));
    commit(b.path(), "x.txt", "x", "with a submodule");
    assert!(g(b.path(), &["push", "-q"]));
    assert!(g(p, &["pull", "-q"]) && g(p, &[&allow[..], &["submodule", "update", "-q", "--init"]].concat()));
    commit(lib.path(), "new.txt", "new", "lib moves");
    assert!(g(&b.path().join("lib"), &["pull", "-q", "origin", "main"]));
    commit(b.path(), "x.txt", "x2", "the submodule moves");
    assert!(g(b.path(), &["push", "-q"]));
    // (git refuses local paths for submodules unless it is told otherwise; the commit is there already)
    assert!(g(&p.join("lib"), &["fetch", "-q", "origin"]));
    assert!(g(p, &["config", "submodule.recurse", "true"]));
    let o = update_project(&dir, "merge", None, None).unwrap();
    assert!(o.sync.ok, "{}", o.sync.output);
    assert!(p.join("lib/new.txt").exists());
}

// ---------------------------------------------------------------------------------------------
// what an operation says afterwards is what happened
// ---------------------------------------------------------------------------------------------

#[test]
fn check_out_and_rebase_stays_where_it_was_when_the_rebase_cannot_run() {
    let Some(w) = diverged() else { return };
    let (p, dir) = (w.path(), d(w.path()));
    let mut r = m("checkout_rebase", "feature", false);
    r.base = Some("main".into());
    // a local change that the switch alone would have taken along
    write(p, "a.txt", &nine(&[(5, "local")]));
    let o = integrate(&dir, &r).unwrap();
    assert_eq!((o.status.as_str(), o.files.clone()), ("would_overwrite", vec!["a.txt".to_string()]), "{}", o.output);
    assert_eq!(current_branch(&dir).as_deref(), Some("main"));
    // untracked files are in nobody's way
    assert!(g(p, &["checkout", "-q", "--", "a.txt"]));
    write(p, "u.txt", "u\n");
    // refused after the switch: back on the branch, with the changes
    hook(p, "pre-rebase", "exit 1");
    write(p, "a.txt", &nine(&[(5, "local")]));
    assert!(integrate(&dir, &IntegrateRequest { smart: true, ..r.clone() }).is_err());
    assert_eq!(current_branch(&dir).as_deref(), Some("main"));
    assert_eq!((read_file(p, "a.txt"), read_file(p, "u.txt")), (nine(&[(5, "local")]), "u\n".to_string()));
    std::fs::remove_file(p.join(".git/hooks/pre-rebase")).unwrap();
    let o = integrate(&dir, &IntegrateRequest { smart: true, ..r }).unwrap();
    assert_eq!((o.status.as_str(), o.branch.as_deref(), o.stash_kept), ("ok", Some("feature"), false), "{}", o.output);
    assert_eq!(read_file(p, "a.txt"), nine(&[(5, "local")]));
}

#[test]
fn a_merge_without_a_commit_that_only_moves_the_branch_leaves_nothing_to_commit() {
    let Some(w) = repo() else { return };
    let dir = d(w.path());
    assert!(g(w.path(), &["switch", "-q", "-c", "feature"]));
    commit(w.path(), "f.txt", "f\n", "feature");
    assert!(g(w.path(), &["switch", "-q", "main"]));
    let o = integrate(&dir, &IntegrateRequest { no_commit: true, ..m("merge", "feature", false) }).unwrap();
    assert_eq!((o.status.as_str(), o.pending_commit, o.message), ("ok", false, None));
    assert_eq!(gs(w.path(), &["log", "-1", "--format=%s"]), "feature");
}

#[test]
fn aborting_inside_a_merge_that_a_rebase_makes_again_aborts_the_rebase() {
    let Some(w) = repo() else { return };
    let (p, dir) = (w.path(), d(w.path()));
    assert!(g(p, &["switch", "-q", "-c", "feature"]));
    commit(p, "f.txt", "one\n", "f1");
    assert!(g(p, &["switch", "-q", "-c", "side"]));
    commit(p, "f.txt", "side\n", "side");
    assert!(g(p, &["switch", "-q", "feature"]));
    commit(p, "f.txt", "two\n", "f2");
    assert!(!g(p, &["merge", "side"]));
    commit(p, "f.txt", "both\n", "merged");
    let tip = gs(p, &["rev-parse", "HEAD"]);
    assert!(g(p, &["switch", "-q", "main"]));
    commit(p, "m.txt", "m\n", "main moves");
    assert!(g(p, &["switch", "-q", "feature"]));
    let r = IntegrateRequest { rebase_merges: true, ..m("rebase", "main", false) };
    assert_eq!(integrate(&dir, &r).unwrap().status, "conflict");
    assert!(p.join(".git/MERGE_HEAD").exists());
    assert_eq!(operation_of(&dir).as_deref(), Some("rebase"));
    assert_eq!(op_detail(&dir, "rebase").unwrap().branch.as_deref(), Some("feature"));
    assert_eq!(abort_operation(&dir).unwrap().kind, "rebase");
    assert_eq!(gs(p, &["rev-parse", "HEAD"]), tip);
    // going on makes the merge commit
    assert_eq!(integrate(&dir, &r).unwrap().status, "conflict");
    write(p, "f.txt", "both\n");
    assert!(g(p, &["add", "f.txt"]));
    let o = continue_operation(&dir).unwrap();
    assert_eq!(o.status, "ok", "{}", o.output);
    assert_eq!(gs(p, &["log", "-1", "--format=%s %P"]).split(' ').count(), 3);
    assert_eq!(gs(p, &["rev-list", "--count", "main..HEAD"]), "4");
}

#[test]
fn a_branch_that_starts_from_another_remote_branch_is_pushed_under_its_own_name() {
    let Some((_bare, w)) = with_remote() else { return };
    let (p, dir) = (w.path(), d(w.path()));
    let create = |name: &str, base: &str, checkout: bool| CheckoutRequest { base: Some(base.into()), checkout, ..req("create", name) };
    checkout(&dir, &create("feature", "origin/main", true)).unwrap();
    checkout(&dir, &create("only/made", "origin/main", false)).unwrap();
    let t = tempfile::tempdir().unwrap();
    git::add_worktree(&dir, &t.path().join("env"), "env/x", "origin/main").unwrap();
    git::switch_create(&t.path().join("env"), "env/y", "origin/main").unwrap();
    for b in ["feature", "only/made", "env/x", "env/y"] {
        let v = push_preview(&dir, Some(b), None, None).unwrap();
        assert_eq!((v.upstream, v.target.as_str(), v.new_branch), (None, b, true));
    }
    // the remote branch of the same name is the upstream, as before
    assert!(g(p, &["push", "-q", "origin", "feature:topic/a"]));
    checkout(&dir, &create("topic/a", "origin/topic/a", true)).unwrap();
    assert_eq!(push_preview(&dir, None, None, None).unwrap().upstream.as_deref(), Some("origin/topic/a"));
}
