//! Creating and deleting environments with real git, in temporary folders. No service runs here.

use super::*;
use crate::events::NullSink;
use std::sync::Arc;
use std::time::{Duration, Instant};

struct Fx {
    root: PathBuf,
    store: Store,
    sup: Supervisor,
    _tmp: tempfile::TempDir,
}

fn git_in(dir: &Path, args: &[&str]) -> String {
    let own = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always"];
    let out = git::git_command().args(own).args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn pick(repo: &str) -> NewEnvRepo {
    NewEnvRepo { repo: repo.into(), base: None, branch: None, dir: None }
}

impl Fx {
    /// A project `p` with these repositories, each with one commit on `main`.
    fn new(repos: &[&str]) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        // (as git writes it: long names, links resolved)
        let root = PathBuf::from(native_path(&std::fs::canonicalize(tmp.path()).unwrap().to_string_lossy()));
        let store = Store::new(root.join("home"));
        let sup = Supervisor::new(store.clone(), Arc::new(NullSink), tokio::runtime::Handle::current());
        let fx = Fx { root, store, sup, _tmp: tmp };
        for r in repos {
            fx.repo(r);
        }
        fx.save("p", repos);
        fx
    }

    fn repo(&self, name: &str) -> PathBuf {
        let dir = self.root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        git_in(&dir, &["init", "-q", "-b", "main"]);
        git_in(&dir, &["config", "core.autocrlf", "false"]);
        std::fs::write(dir.join("README.md"), name).unwrap();
        git_in(&dir, &["add", "."]);
        git_in(&dir, &["commit", "-q", "-m", "init"]);
        dir
    }

    fn save(&self, id: &str, repos: &[&str]) {
        let def = ServiceDef { port: Some(41000), port_env: Some("PORT".into()), ..ServiceDef::custom("node x.js") };
        let repos = repos.iter().map(|r| Repo { name: r.to_string(), path: self.dir(r).to_string_lossy().into(), services: [("s".to_string(), def.clone())].into() }).collect();
        self.store.save_project(Project { id: id.into(), name: id.into(), repos, ..Default::default() }).unwrap();
    }

    fn dir(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }

    async fn create(&self, name: &str, repos: &[&str]) -> Result<CreatedEnv, String> {
        self.sup.create_env("p", name, repos.iter().map(|r| pick(r)).collect()).await
    }

    async fn view(&self) -> crate::supervisor::EnvironmentsView {
        self.sup.get_environments("p").await.unwrap()
    }

    async fn ids(&self) -> Vec<String> {
        let mut v: Vec<String> = self.view().await.environments.into_iter().filter(|e| !e.is_main).map(|e| e.id).collect();
        v.sort();
        v
    }

    fn worktrees(&self, repo: &str) -> usize {
        git::list_worktrees(&self.dir(repo).to_string_lossy()).unwrap().len()
    }

    fn branches(&self, repo: &str) -> Vec<String> {
        git::local_branches(&self.dir(repo).to_string_lossy()).unwrap()
    }

    fn hook(&self, repo: &str, body: &str) {
        let f = self.dir(repo).join(".git/hooks/post-checkout");
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(&f, format!("#!/bin/sh\n{body}\n")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
}

/// Something that keeps `dir/held/file` from being deleted, for as long as it lives.
struct Held {
    #[cfg(windows)]
    _file: std::fs::File,
    #[cfg(unix)]
    dir: PathBuf,
}

fn hold(dir: &Path) -> Held {
    let sub = dir.join("held");
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // (others may read it, not delete it)
        Held { _file: std::fs::OpenOptions::new().read(true).share_mode(1).open(sub.join("file")).unwrap() }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&sub, std::fs::Permissions::from_mode(0o555)).unwrap();
        Held { dir: sub }
    }
}

#[cfg(unix)]
impl Drop for Held {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(0o755));
    }
}

/// A file `held/file` committed on main, so that every new worktree has it.
fn commit_held(repo: &Path) {
    std::fs::create_dir_all(repo.join("held")).unwrap();
    std::fs::write(repo.join("held/file"), "x").unwrap();
    git_in(repo, &["add", "."]);
    git_in(repo, &["commit", "-q", "-m", "held"]);
}

// ---- names and ids ----

#[tokio::test(flavor = "multi_thread")]
async fn names_that_come_to_the_same_id_are_different_environments() {
    let fx = Fx::new(&["web"]);
    let ids: Vec<String> = [fx.create("登录", &["web"]).await, fx.create("支付", &["web"]).await, fx.create("a.b", &["web"]).await, fx.create("a-b", &["web"]).await].into_iter().map(|r| r.unwrap().id).collect();
    assert_eq!(ids, ["env", "env-2", "a-b", "a-b-2"]);
    fx.sup.rename_env("p", "env-2", "付款").await.unwrap();
    let names: Vec<(String, String)> = fx.view().await.environments.into_iter().filter(|e| !e.is_main).map(|e| (e.id, e.name)).collect();
    assert!(names.contains(&("env".into(), "登录".into())) && names.contains(&("env-2".into(), "付款".into())), "{names:?}");

    let e = fx.create("登录", &["web"]).await.unwrap_err();
    assert!(e.contains("已经有") && !e.contains("隐藏"), "{e}");
    fx.sup.hide_env("p", "env").await.unwrap();
    let e = fx.create("登录", &["web"]).await.unwrap_err();
    assert!(e.contains("已经有") && e.contains("隐藏"), "{e}");
    assert!(fx.create("MAIN", &["web"]).await.is_err(), "the main environment is called that on the command line");
    assert_eq!(fx.worktrees("web"), 5);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_environment_whose_worktree_was_removed_outside_can_be_created_again() {
    let fx = Fx::new(&["web"]);
    let web = fx.dir("web");
    let recreate = |dir: Option<&str>| vec![NewEnvRepo { dir: dir.map(String::from), ..pick("web") }];
    fx.create("login", &["web"]).await.unwrap();
    git_in(&web, &["worktree", "remove", "../web_login"]);
    git_in(&web, &["branch", "-D", "feature/login"]);
    assert_eq!(fx.sup.create_env("p", "login", recreate(None)).await.unwrap().id, "login");
    assert_eq!(fx.ids().await, ["login"]);
    // the folder is only gone from the disk (git still lists it): the new one takes its place
    std::fs::remove_dir_all(fx.dir("web_login")).unwrap();
    assert!(fx.ids().await.is_empty());
    assert_eq!(fx.store.get_project("p").unwrap().envs.len(), 1, "it may come back");
    let other = vec![NewEnvRepo { branch: Some("second".into()), ..pick("web") }];
    fx.sup.create_env("p", "login", other).await.unwrap();
    assert_eq!(fx.ids().await, ["login"]);
    assert_eq!(fx.store.get_project("p").unwrap().envs.len(), 1);
    fx.sup.rename_env("p", "login", "renamed").await.unwrap();
    assert_eq!(fx.view().await.environments[1].name, "renamed");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_with_a_dead_and_a_live_record_of_the_same_id_heals() {
    let fx = Fx::new(&["web"]);
    fx.create("login", &["web"]).await.unwrap();
    // what earlier versions wrote
    fx.store
        .update_project("p", |p| {
            let mut dead = p.envs[0].clone();
            dead.members.insert("web".into(), Some(native_path(&fx.dir("web_gone").to_string_lossy())));
            let double = p.envs[0].clone();
            p.envs.insert(0, dead);
            p.envs.push(double);
            Ok(())
        })
        .unwrap();
    assert_eq!(fx.ids().await, ["login"]);
    assert_eq!(fx.store.get_project("p").unwrap().envs.len(), 1);
    fx.sup.hide_env("p", "login").await.unwrap();
    assert!(fx.ids().await.is_empty(), "hiding works again");
    assert!(fx.dir("web_login").is_dir());
}

// ---- creating ----

#[tokio::test(flavor = "multi_thread")]
async fn a_failing_post_checkout_hook_leaves_the_environment_with_a_warning() {
    let fx = Fx::new(&["web", "api"]);
    std::fs::write(fx.dir("web").join(".git/info/exclude"), ".env\n").unwrap();
    std::fs::write(fx.dir("web").join(".env"), "A=1\n").unwrap();
    fx.hook("web", "echo 'git-lfs was not found' >&2\nexit 2");
    let one = fx.create("one", &["web"]).await.unwrap();
    assert_eq!(one.warnings.len(), 1);
    assert!(one.warnings[0].contains("post-checkout") && one.warnings[0].contains("git-lfs was not found") && one.warnings[0].starts_with("web"), "{:?}", one.warnings);
    assert!(fx.dir("web_one/README.md").is_file() && fx.dir("web_one/.env").is_file(), "complete, local files included");
    let both = fx.create("both", &["web", "api"]).await.unwrap();
    assert_eq!(both.warnings.len(), 1, "only the one whose hook failed");
    assert_eq!(fx.ids().await, ["both", "one"]);
    assert!(fx.dir("api_both").is_dir());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_real_failure_after_a_failing_hook_still_undoes_everything_and_nothing_else() {
    let fx = Fx::new(&["web", "api"]);
    fx.hook("web", "exit 1");
    git_in(&fx.dir("web"), &["branch", "mine"]);
    let bad = NewEnvRepo { base: Some("no-such-branch".into()), ..pick("api") };
    let e = fx.sup.create_env("p", "x", vec![pick("web"), bad]).await.unwrap_err();
    assert!(e.contains("api") && e.contains("已撤销"), "{e}");
    assert!(!fx.dir("web_x").exists() && !fx.dir("api_x").exists());
    assert_eq!((fx.worktrees("web"), fx.worktrees("api")), (1, 1));
    let mut left = fx.branches("web");
    left.sort();
    assert_eq!(left, ["main", "mine"]);
    // a folder and a branch that were there before are refused and stay
    std::fs::create_dir(fx.dir("web_y")).unwrap();
    assert!(fx.create("y", &["web"]).await.is_err());
    assert!(fx.sup.create_env("p", "z", vec![NewEnvRepo { branch: Some("mine".into()), ..pick("web") }]).await.is_err());
    assert!(fx.dir("web_y").is_dir() && fx.branches("web").contains(&"mine".to_string()));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_missing_worktree_of_somebody_else_stays_registered_when_a_creation_is_undone() {
    let fx = Fx::new(&["web", "api"]);
    // (as one on a drive that is not plugged in)
    git_in(&fx.dir("web"), &["worktree", "add", "-q", "-b", "away", "../usb"]);
    std::fs::rename(fx.dir("usb"), fx.dir("unplugged")).unwrap();
    let bad = NewEnvRepo { base: Some("no-such-branch".into()), ..pick("api") };
    fx.sup.create_env("p", "x", vec![pick("web"), bad]).await.unwrap_err();
    std::fs::rename(fx.dir("unplugged"), fx.dir("usb")).unwrap();
    git_in(&fx.dir("usb"), &["status"]);
    assert_eq!(fx.worktrees("web"), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_branch_from_a_remote_base_does_not_track_it() {
    let fx = Fx::new(&["web"]);
    let web = fx.dir("web");
    git_in(&fx.root, &["clone", "-q", "--bare", "web", "origin.git"]);
    git_in(&web, &["remote", "add", "origin", "../origin.git"]);
    git_in(&web, &["push", "-q", "origin", "main:develop"]);
    git_in(&web, &["fetch", "-q", "origin"]);
    fx.sup.create_env("p", "x", vec![NewEnvRepo { base: Some("origin/develop".into()), ..pick("web") }]).await.unwrap();
    let merge = git::git_command().args(["config", "branch.feature/x.merge"]).current_dir(&web).output().unwrap();
    assert!(merge.stdout.is_empty(), "a push would go to the shared branch: {}", String::from_utf8_lossy(&merge.stdout));
}

// ---- while it goes on ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn planning_goes_on_while_an_environment_is_created_and_does_not_show_it_half_made() {
    let fx = Fx::new(&["web", "api"]);
    // a second project with the same repository, and one with another
    fx.repo("other");
    fx.save("same", &["web"]);
    fx.save("q", &["other"]);
    // git is held in the hook until the file is there
    fx.hook("web", "touch ../started\nn=0\nwhile [ ! -f ../go ] && [ $n -lt 900 ]; do n=$((n+1)); sleep 0.1; done");
    let sup = fx.sup.clone();
    let creating = tokio::spawn(async move { sup.create_env("p", "slow", vec![pick("web")]).await });
    let until = Instant::now() + Duration::from_secs(60);
    while !fx.dir("started").exists() {
        assert!(Instant::now() < until, "the hook never ran");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(fx.worktrees("web"), 2, "git lists it already");
    let looks = async {
        for id in ["p", "same", "q"] {
            assert_eq!(fx.sup.get_environments(id).await.unwrap().environments.len(), 1, "{id}");
        }
    };
    tokio::time::timeout(Duration::from_secs(30), looks).await.expect("no project waits for it");
    // another operation on this project waits its turn, one on another project does not
    let sup = fx.sup.clone();
    let second = tokio::spawn(async move { sup.create_env("p", "second", vec![pick("api")]).await });
    tokio::time::timeout(Duration::from_secs(30), fx.sup.create_env("q", "free", vec![pick("other")])).await.expect("does not wait").unwrap();
    assert!(!second.is_finished() && !fx.dir("api_second").exists());

    std::fs::write(fx.dir("go"), "").unwrap();
    assert_eq!(creating.await.unwrap().unwrap().id, "slow");
    second.await.unwrap().unwrap();
    assert_eq!(fx.ids().await, ["second", "slow"]);
    assert!(!fx.store.get_project("p").unwrap().envs.iter().any(|e| e.auto), "never taken for one that was found");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_environment_that_is_being_deleted_is_shown_as_it_was_and_starts_nothing() {
    let fx = Fx::new(&["web"]);
    fx.create("x", &["web"]).await.unwrap();
    let before = serde_json::to_value(fx.view().await).unwrap();
    let wt = git::Worktree { path: native_path(&fx.dir("web_x").to_string_lossy()), head: None, branch: Some("feature/x".into()), bare: false, detached: false, prunable: false };
    let busy = Deleting::new(&fx.sup, ("p".into(), "x".into()), vec![("web".into(), wt.clone())]).unwrap();
    git_in(&fx.dir("web"), &["worktree", "remove", "../web_x"]);
    assert_eq!(serde_json::to_value(fx.view().await).unwrap(), before);
    let e = fx.sup.start_service("p::x::web/s").await.unwrap_err();
    assert!(e.contains("正在删除"), "{e}");
    assert!(fx.sup.ensure_service_terminal("p::x::web/s", 80, 24).await.is_err());
    assert!(Deleting::new(&fx.sup, ("p".into(), "x".into()), vec![("web".into(), wt)]).is_err(), "a git operation in the folder");
    drop(busy);
    assert!(fx.ids().await.is_empty());
}

// ---- ports ----

#[tokio::test(flavor = "multi_thread")]
async fn a_new_environment_gets_no_port_of_another_project() {
    let fx = Fx::new(&["web"]);
    fx.repo("other");
    fx.save("q", &["other"]);
    fx.create("x", &["web"]).await.unwrap();
    fx.sup.create_env("q", "x", vec![pick("other")]).await.unwrap();
    let port = |v: crate::supervisor::EnvironmentsView| v.environments.iter().find(|e| e.id == "x").unwrap().services[0].port.unwrap();
    let (a, b) = (port(fx.view().await), port(fx.sup.get_environments("q").await.unwrap()));
    assert_ne!(a, b);
    // what is given out stays, also when another project has the same
    fx.store
        .update_project("q", |p| {
            p.ports.values_mut().for_each(|m| m.values_mut().for_each(|v| *v = a));
            Ok(())
        })
        .unwrap();
    assert_eq!((port(fx.view().await), port(fx.sup.get_environments("q").await.unwrap())), (a, a));
}

// ---- deleting ----

#[tokio::test(flavor = "multi_thread")]
async fn what_can_be_known_is_checked_before_anything_is_deleted() {
    let fx = Fx::new(&["web", "api"]);
    fx.create("x", &["web", "api"]).await.unwrap();
    git_in(&fx.dir("api"), &["worktree", "lock", "--reason", "on a stick", "../api_x"]);
    std::fs::write(fx.dir("web_x/new.txt"), "x").unwrap();
    git_in(&fx.dir("web"), &["config", "status.showUntrackedFiles", "no"]);
    let e = fx.sup.delete_env("p", "x", true).await.unwrap_err();
    assert!(e.contains("没有删除任何内容") && e.contains("锁定") && e.contains("on a stick") && e.contains("未提交") && e.contains("new.txt"), "both at once: {e}");
    assert!(fx.dir("web_x").is_dir() && fx.dir("api_x").is_dir());
    std::fs::remove_file(fx.dir("web_x/new.txt")).unwrap();
    assert!(fx.sup.delete_env("p", "x", true).await.is_err());
    assert!(fx.dir("web_x").is_dir(), "the lock of the second keeps the first");
    git_in(&fx.dir("api"), &["worktree", "unlock", "../api_x"]);
    fx.sup.delete_env("p", "x", true).await.unwrap();
    assert!(!fx.dir("web_x").exists() && !fx.dir("api_x").exists() && fx.ids().await.is_empty());
    assert!(fx.branches("web").contains(&"feature/x".to_string()));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_clean_worktree_with_submodules_is_deleted_and_one_with_work_in_them_is_not() {
    let fx = Fx::new(&["web"]);
    fx.repo("lib");
    git_in(&fx.dir("web"), &["submodule", "add", "-q", "../lib", "vendor/lib"]);
    git_in(&fx.dir("web"), &["commit", "-q", "-m", "submodule"]);
    fx.create("x", &["web"]).await.unwrap();
    let (wt, sub) = (fx.dir("web_x"), fx.dir("web_x/vendor/lib"));
    git_in(&wt, &["submodule", "update", "-q", "--init"]);
    assert_eq!(git::submodules(&wt).unwrap(), ["vendor/lib"]);

    let refused = async |what: &str| {
        let e = fx.sup.delete_env("p", "x", true).await.unwrap_err();
        assert!(e.contains("vendor/lib") && sub.join("README.md").exists(), "{what}: {e}");
    };
    std::fs::write(sub.join("new.txt"), "x").unwrap();
    git_in(&sub, &["config", "status.showUntrackedFiles", "no"]);
    refused("a new file").await;
    git_in(&sub, &["add", "new.txt"]);
    git_in(&sub, &["stash", "-q"]);
    refused("a stash").await;
    git_in(&sub, &["stash", "pop", "-q"]);
    git_in(&sub, &["commit", "-q", "-m", "work"]);
    git_in(&wt, &["commit", "-q", "-am", "use it"]);
    refused("a commit that is nowhere else").await;
    git_in(&sub, &["push", "-q", "origin", "HEAD:refs/heads/work"]);
    fx.sup.delete_env("p", "x", true).await.unwrap();
    assert!(!wt.exists() && fx.ids().await.is_empty());
    assert_eq!(fx.worktrees("web"), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_in_use_keeps_the_environment_until_the_rest_is_deleted_too() {
    let fx = Fx::new(&["web", "api"]);
    commit_held(&fx.dir("web"));
    fx.create("x", &["web", "api"]).await.unwrap();
    let held = hold(&fx.dir("web_x"));
    let e = fx.sup.delete_env("p", "x", true).await.unwrap_err();
    assert!(e.contains("web：") && e.contains("api：已删除"), "a line for each: {e}");
    assert!(!fx.dir("api_x").exists(), "the other one is deleted all the same");
    let env = fx.view().await.environments.into_iter().find(|e| e.id == "x").expect("still in the list");
    let web = env.members.iter().find(|m| m.repo == "web").unwrap();
    assert!(web.worktree.is_none() && web.leftover.as_deref().is_some_and(|l| l.ends_with("web_x")), "{web:?}");
    assert!(env.services.is_empty());
    assert!(fx.sup.delete_env("p", "x", true).await.is_err(), "still in use");
    drop(held);

    // somebody put a file there meanwhile
    std::fs::write(fx.dir("web_x/notes.txt"), "mine").unwrap();
    let e = fx.sup.delete_env("p", "x", true).await.unwrap_err();
    assert!(e.contains("notes.txt") && fx.dir("web_x/notes.txt").exists(), "{e}");
    std::fs::remove_file(fx.dir("web_x/notes.txt")).unwrap();
    fx.sup.delete_env("p", "x", true).await.unwrap();
    assert!(!fx.dir("web_x").exists() && fx.ids().await.is_empty());
    assert!(fx.store.get_project("p").unwrap().envs.is_empty());
}
