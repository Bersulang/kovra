//! Operations that change what environments exist: create, rename, hide, delete, re-assign a
//! worktree, plus project-level helpers (create from a draft, service
//! options, link rescanning).

use crate::envs::{self, EnvPlan, PortControl, MAIN_ENV};
use crate::git;
use crate::hints;
use crate::launchers::{self, Category, Ctx};
use crate::model::*;
use crate::paths::{dir_key, future_dir_key, native_path, norm_path};
use crate::store::Store;
use crate::supervisor::{plan_sync, Supervisor};
use crate::wtops;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

// ---------------------------------------------------------------------------------------------
// project level
// ---------------------------------------------------------------------------------------------

/// Save a project the user has just put together in "添加项目": presets lose their generated command
/// (it is rebuilt for every worktree), links are recognised, and the file is written.
pub fn create_project(store: &Store, mut draft: Project) -> Result<Project, String> {
    if draft.repos.is_empty() {
        return Err(tr!("请至少添加一个仓库", "Add at least one repository").into());
    }
    draft.id = String::new();
    draft.envs.clear();
    draft.ports.clear();
    draft.user_ports.clear();
    for r in &mut draft.repos {
        for def in r.services.values_mut() {
            if !def.is_custom() {
                def.cmd.clear();
            } else if def.launcher.is_none() {
                def.launcher = Some("custom".into());
            }
        }
    }
    hints::fill_links(&mut draft, cfg!(windows));
    store.save_project(draft)
}

/// Forget the links found earlier and scan again (links added by hand stay).
pub fn rescan_links(store: &Store, project_id: &str) -> Result<usize, String> {
    let mut p = store.get_project(project_id)?;
    for r in &mut p.repos {
        for def in r.services.values_mut() {
            def.links.retain(|l| !l.auto);
        }
    }
    let n = hints::fill_links(&mut p, cfg!(windows));
    store.update_project(project_id, |cur| {
        cur.repos = p.repos.clone();
        Ok(())
    })?;
    Ok(n)
}

/// Is `path` the same git repository as `existing` (the same directory, or one of its worktrees)?
fn same_repository(existing: &str, path: &str) -> bool {
    let existing = dir_key(existing);
    if existing == dir_key(path) {
        return true;
    }
    // a worktree of the repository lists the main directory too
    git::list_worktrees(path).map(|l| l.iter().any(|w| dir_key(&w.path) == existing)).unwrap_or(false)
}

/// Strip what is rebuilt for every worktree (a preset's generated command) and fix the launcher of custom commands.
fn normalise_services(repo: &mut Repo) {
    for def in repo.services.values_mut() {
        if !def.is_custom() {
            def.cmd.clear();
        } else if def.launcher.is_none() {
            def.launcher = Some("custom".into());
        }
    }
}

/// The services of a repository that commits a `.kovra.yaml` come from that file, whatever the project file says:
/// the project file can neither add to them nor take from them.
fn own_file(repo: &Repo) -> Option<PathBuf> {
    let f = Path::new(&repo.path).join(".kovra.yaml");
    f.is_file().then_some(f)
}

/// Can `repo/service` be taken out of the project? Not when the repository describes its services in a `.kovra.yaml`.
pub fn check_removable(project: &Project, repo: &str, service: &str) -> Result<(), String> {
    let r = project.repos.iter().find(|r| r.name == repo).ok_or_else(|| trf!("仓库 {repo} 不存在", "Repository {repo} does not exist"))?;
    if !r.services.contains_key(service) {
        return Err(trf!("服务 {repo}/{service} 不存在", "Service {repo}/{service} does not exist"));
    }
    match own_file(r) {
        Some(f) => Err(trf!("{repo}/{service} 写在仓库自己的 {} 里，项目里去不掉它。要移除它，请编辑那个文件。", "{repo}/{service} is defined in the repository's own {}, so the project can't remove it. Edit that file to remove it.", f.display())),
        None => Ok(()),
    }
}

/// A repository or service name made of letters, digits, `-` and `_` only.
fn plain_name(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// "添加服务 > 添加仓库": append repositories to an existing project. The paths have to exist and may not be in the project
/// yet (the same directory, or another worktree of the same repository), the names may not repeat; links are recognised for
/// the new repositories. Ports of the other environments are handed out by the usual planning (the environments that already exist
/// do not contain the new repositories: they have no worktree of them).
pub fn add_repos(store: &Store, project_id: &str, mut repos: Vec<Repo>) -> Result<Project, String> {
    if repos.is_empty() {
        return Err(tr!("请至少添加一个仓库", "Add at least one repository").into());
    }
    let current = store.get_project(project_id)?;
    for r in repos.iter_mut() {
        r.name = r.name.trim().to_string();
        r.path = r.path.trim().to_string();
        if r.name.is_empty() || r.name.contains(['/', '\\']) || r.name.contains("::") {
            return Err(trf!("仓库名“{}”不合法（不能为空，不能包含 / \\ ::）", "The repository name “{}” is invalid (it can't be empty or contain / \\ ::)", r.name));
        }
        if !dir_exists(&r.path) {
            return Err(trf!("目录不存在：{}", "Folder does not exist: {}", r.path));
        }
        if let Some(o) = current.repos.iter().find(|o| same_repository(&o.path, &r.path)) {
            return Err(trf!("{} 已在项目里（仓库 {}）", "{} is already in the project (repository {})", r.path, o.name));
        }
        if current.repos.iter().any(|o| o.name.eq_ignore_ascii_case(&r.name)) {
            return Err(trf!("项目里已经有名为 {} 的仓库，请换一个名字", "The project already has a repository named {}; pick another name", r.name));
        }
        normalise_services(r);
    }
    // among the new ones
    for (i, a) in repos.iter().enumerate() {
        for b in &repos[i + 1..] {
            if a.name.eq_ignore_ascii_case(&b.name) {
                return Err(trf!("要添加的仓库里有两个叫 {} 的，请换一个名字", "Two of the repositories to add are named {}; rename one", a.name));
            }
            if same_repository(&a.path, &b.path) {
                return Err(trf!("{} 和 {} 是同一个仓库", "{} and {} are the same repository", a.path, b.path));
            }
        }
    }
    store.update_project(project_id, |p| {
        p.repos.extend(repos.clone());
        hints::fill_links_of(p, cfg!(windows), &|r, _| repos.iter().any(|n| n.name == r));
        Ok(p.clone())
    })
}

/// "在现有仓库里加一个服务": a new service in an existing repository (an existing name is an error, never an overwrite).
pub fn add_service(store: &Store, project_id: &str, repo: &str, service: &str, mut def: ServiceDef) -> Result<(), String> {
    if !plain_name(service) {
        return Err(tr!("服务名只能包含字母、数字、- 和 _", "The service name may contain only letters, digits, - and _").into());
    }
    if def.is_custom() {
        if def.cmd.trim().is_empty() {
            return Err(tr!("请填写启动命令", "Enter a start command").into());
        }
        def.cmd = def.cmd.trim().to_string();
        def.launcher = Some("custom".into());
    } else {
        def.cmd.clear();
    }
    if def.port == Some(0) {
        return Err(tr!("端口需要是 1–65535 的整数", "The port must be a whole number from 1 to 65535").into());
    }
    store.update_project(project_id, |p| {
        let r = p.repos.iter_mut().find(|r| r.name == repo).ok_or_else(|| trf!("仓库 {repo} 不存在", "Repository {repo} does not exist"))?;
        if let Some(f) = own_file(r) {
            return Err(trf!("仓库 {repo} 的服务写在它自己的 {} 里，在项目里加的服务不会生效。请把新服务写进那个文件。", "The services of {repo} are defined in its own {}, so a service added in the project has no effect. Add the new service to that file.", f.display()));
        }
        if r.services.keys().any(|k| k.eq_ignore_ascii_case(service)) {
            return Err(trf!("{repo} 里已经有名为 {service} 的服务", "{repo} already has a service named {service}"));
        }
        r.services.insert(service.to_string(), def);
        hints::fill_links_of(p, cfg!(windows), &|r, s| r == repo && s == service);
        Ok(())
    })
}

/// What removing a service did to the project file.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Removal {
    /// The repository went with its last service.
    pub repo_removed: bool,
    /// The repository has no service left (and stays, when `repo_removed` is false).
    pub repo_empty: bool,
}

/// Remove a service from the project (every environment loses it); with `remove_repo` the repository goes too when this
/// was its last service. Nothing on disk is touched. Whatever pointed at the service (connections of other services, waits,
/// remembered ports) is cleaned up, and so are the environments' records of a removed repository.
pub fn remove_service(store: &Store, project_id: &str, repo: &str, service: &str, remove_repo: bool) -> Result<Removal, String> {
    store.update_project(project_id, |p| {
        check_removable(p, repo, service)?;
        let r = p.repos.iter_mut().find(|r| r.name == repo).ok_or_else(|| trf!("仓库 {repo} 不存在", "Repository {repo} does not exist"))?;
        if r.services.shift_remove(service).is_none() {
            return Err(trf!("服务 {repo}/{service} 不存在", "Service {repo}/{service} does not exist"));
        }
        let short = format!("{repo}/{service}");
        let empty = r.services.is_empty();
        let drop_repo = empty && remove_repo;
        if drop_repo {
            p.repos.retain(|r| r.name != repo);
            for e in &mut p.envs {
                e.members.remove(repo);
            }
            p.settings.base_branches.remove(repo);
            if let Some(l) = &mut p.settings.last_repos {
                l.retain(|n| n != repo);
            }
        }
        for r in &mut p.repos {
            for def in r.services.values_mut() {
                def.links.retain(|l| l.service != short);
                def.wait_for.retain(|w| *w != short);
            }
        }
        for m in p.ports.values_mut().chain(p.user_ports.values_mut()) {
            m.remove(&short);
        }
        p.ports.retain(|_, m| !m.is_empty());
        p.user_ports.retain(|_, m| !m.is_empty());
        Ok(Removal { repo_removed: drop_repo, repo_empty: empty })
    })
}

/// Replace one service definition (service settings panel).
pub fn save_service(store: &Store, project_id: &str, repo: &str, service: &str, mut def: ServiceDef) -> Result<(), String> {
    if def.change_port == Some(true) && def.port_env_name().is_none() {
        // fine for presets; for custom commands the program needs to be told how to receive the port
        let known = !def.is_custom() || def.uses_port_template();
        if !known {
            return Err(tr!("要允许 Kovra 换端口，请填写程序读取端口的环境变量名（例如 PORT）", "To let Kovra change the port, enter the environment variable the program reads its port from (e.g. PORT)").into());
        }
    }
    for l in &def.links {
        if l.env.trim().is_empty() || !l.env.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return Err(trf!("环境变量名“{}”不合法（只能包含字母、数字和下划线）", "The variable name “{}” is invalid (letters, digits and underscores only)", l.env));
        }
    }
    if let Some(p) = &def.restart_on_change {
        crate::cfgwatch::check_patterns(p)?;
    }
    if !def.is_custom() {
        def.cmd.clear();
    } else if def.launcher.is_none() {
        def.launcher = Some("custom".into());
    }
    store.update_project(project_id, |p| {
        let r = p.repos.iter_mut().find(|r| r.name == repo).ok_or_else(|| trf!("仓库 {repo} 不存在", "Repository {repo} does not exist"))?;
        if let Some(f) = own_file(r) {
            return Err(trf!("仓库 {repo} 的服务写在它自己的 {} 里，项目里的修改不会生效。请编辑那个文件。", "The services of {repo} are defined in its own {}, so changes in the project have no effect. Edit that file.", f.display()));
        }
        let slot = r.services.get_mut(service).ok_or_else(|| trf!("服务 {repo}/{service} 不存在", "Service {repo}/{service} does not exist"))?;
        *slot = def;
        // connections added in the settings carry no mode: decide it now from the project's own configuration
        // (a list of addresses -> append, anything else -> replace); a mode written in the file stays as it is
        hints::upgrade_links(p);
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Link, LinkMode, Repo};

    fn project_with(dir: &std::path::Path) -> (tempfile::TempDir, Store) {
        let home = tempfile::tempdir().unwrap();
        let store = Store::new(home.path().join("home"));
        let repo = Repo { name: "api".into(), path: dir.to_string_lossy().into(), services: [("s".to_string(), ServiceDef::custom("node x.js"))].into() };
        store.save_project(Project { id: "p".into(), name: "P".into(), repos: vec![repo], ..Default::default() }).unwrap();
        (home, store)
    }

    fn link(env: &str, mode: Option<LinkMode>) -> Link {
        Link { env: env.into(), service: "web/web".into(), host: None, auto: false, mode }
    }

    #[test]
    fn a_connection_saved_without_a_mode_gets_it_from_the_projects_value() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".env"), "ORIGINS=http://localhost:5174,http://127.0.0.1:5174\nBASE=http://127.0.0.1:8000\n").unwrap();
        let (_h, store) = project_with(dir.path());
        let mut def = ServiceDef::custom("node x.js");
        def.links = vec![link("ORIGINS", None), link("BASE", None), link("UNKNOWN", None), link("BASE2", Some(LinkMode::Append))];
        save_service(&store, "p", "api", "s", def).unwrap();
        let modes: Vec<_> = store.get_project("p").unwrap().repos[0].services["s"].links.iter().map(|l| l.mode).collect();
        assert_eq!(modes, [Some(LinkMode::Append), Some(LinkMode::Replace), Some(LinkMode::Replace), Some(LinkMode::Append)]);
    }

    fn repo_at(name: &str, dir: &std::path::Path, services: &[(&str, ServiceDef)]) -> Repo {
        Repo { name: name.into(), path: dir.to_string_lossy().into(), services: services.iter().map(|(k, v)| (k.to_string(), v.clone())).collect() }
    }

    fn git_ok(dir: &std::path::Path, args: &[&str]) -> bool {
        git::git_command().arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).output().map(|o| o.status.success()).unwrap_or(false)
    }

    #[test]
    fn add_repos_appends_and_checks_everything() {
        let dir = tempfile::tempdir().unwrap();
        let (_h, store) = project_with(dir.path());
        let web = tempfile::tempdir().unwrap();
        let admin = tempfile::tempdir().unwrap();
        let added = add_repos(&store, "p", vec![repo_at("web", web.path(), &[("dev", ServiceDef { launcher: Some("vite".into()), cmd: "npm run dev".into(), ..Default::default() })])]).unwrap();
        assert_eq!(added.repos.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(), ["api", "web"]);
        assert!(added.repos[1].services["dev"].cmd.is_empty(), "a preset's generated command is rebuilt for every worktree");
        assert_eq!(store.get_project("p").unwrap().repos.len(), 2, "written to the project file");

        let err = |repos: Vec<Repo>| add_repos(&store, "p", repos).unwrap_err();
        assert!(err(vec![]).contains("至少"));
        assert!(err(vec![repo_at("x", &dir.path().join("nope"), &[])]).contains("目录不存在"));
        assert!(err(vec![repo_at("x", web.path(), &[])]).contains("已在项目里"), "the same path");
        assert!(err(vec![repo_at("x", dir.path(), &[])]).contains("已在项目里"), "the first repository's directory");
        assert!(err(vec![repo_at("WEB", admin.path(), &[])]).contains("已经有名为"), "names are compared without case");
        assert!(err(vec![repo_at("a/b", admin.path(), &[])]).contains("不合法"));
        assert!(err(vec![repo_at("  ", admin.path(), &[])]).contains("不合法"));
        let other = tempfile::tempdir().unwrap();
        assert!(err(vec![repo_at("n", admin.path(), &[]), repo_at("N", other.path(), &[])]).contains("两个叫"));
        assert!(err(vec![repo_at("n", admin.path(), &[]), repo_at("m", admin.path(), &[])]).contains("同一个仓库"));
        assert_eq!(store.get_project("p").unwrap().repos.len(), 2, "a refused call changes nothing");
        assert!(add_repos(&store, "nope", vec![repo_at("n", admin.path(), &[])]).is_err());
    }

    #[test]
    fn add_repos_refuses_another_worktree_of_a_repository_in_the_project() {
        let main = tempfile::tempdir().unwrap();
        if !(git_ok(main.path(), &["init", "-q"]) && git_ok(main.path(), &["commit", "-q", "--allow-empty", "-m", "i"])) {
            return; // no git here
        }
        let parent = tempfile::tempdir().unwrap();
        let wt = parent.path().join("api_x");
        assert!(git_ok(main.path(), &["worktree", "add", "-q", "-b", "x", &wt.to_string_lossy()]));
        let (_h, store) = project_with(main.path());
        let e = add_repos(&store, "p", vec![repo_at("api2", &wt, &[])]).unwrap_err();
        assert!(e.contains("已在项目里") && e.contains("api"), "{e}");
    }

    #[test]
    fn added_repositories_get_ports_from_the_usual_planning() {
        let dir = tempfile::tempdir().unwrap();
        let (_h, store) = project_with(dir.path());
        let web = tempfile::tempdir().unwrap();
        let def = ServiceDef { launcher: Some("custom".into()), cmd: "vite --port {{port}}".into(), port: Some(5173), ..Default::default() };
        let p = add_repos(&store, "p", vec![repo_at("web", web.path(), &[("dev", def)])]).unwrap();
        // an environment that already exists has no worktree of the new repository: it is not in that environment
        let mut p2 = p.clone();
        p2.envs.push(EnvRecord { id: "x".into(), name: Some("x".into()), members: [("api".to_string(), Some("/code/api_x".to_string()))].into(), ..Default::default() });
        let wt = |path: &str, b: &str| crate::git::Worktree { path: path.into(), head: None, branch: Some(b.into()), bare: false, detached: false, prunable: false };
        let map = |extra: Vec<crate::git::Worktree>| {
            let mut m = std::collections::HashMap::new();
            m.insert("api".to_string(), vec![wt(&p.repos[0].path, "main"), wt("/code/api_x", "feature/x")]);
            let mut w = vec![wt(&p.repos[1].path, "main")];
            w.extend(extra);
            m.insert("web".to_string(), w);
            m
        };
        let pl = envs::plan_project(&p2, &map(vec![]), &Default::default(), &|_| true, false).unwrap();
        let x = pl.find_env("x").unwrap();
        assert!(x.find_service("web/dev").is_none(), "not in this environment");
        assert!(x.members.iter().any(|m| m.repo == "web" && m.worktree.is_none()));
        assert_eq!(pl.main().unwrap().find_service("web/dev").unwrap().port, Some(5173), "the main environment keeps the project's port");
        // once the environment has a worktree of the new repository it gets an allocated port, remembered in the project
        p2.envs[0].members.insert("web".into(), Some("/code/web_x".into()));
        let pl = envs::plan_project(&p2, &map(vec![wt("/code/web_x", "feature/x")]), &Default::default(), &|_| true, false).unwrap();
        let svc = pl.find_env("x").unwrap().find_service("web/dev").unwrap();
        assert_eq!(svc.port, Some(5183));
        assert_eq!(pl.ports["/code/web_x"]["web/dev"], 5183);
    }

    #[test]
    fn add_service_adds_new_names_only() {
        let dir = tempfile::tempdir().unwrap();
        let (_h, store) = project_with(dir.path());
        let def = |cmd: &str, port: Option<u16>| ServiceDef { launcher: Some("custom".into()), cmd: cmd.into(), port, ..Default::default() };
        add_service(&store, "p", "api", "worker", def("  node worker.js ", Some(9001))).unwrap();
        let p = store.get_project("p").unwrap();
        assert_eq!(p.repos[0].services.keys().collect::<Vec<_>>(), ["s", "worker"], "appended after the existing ones");
        assert_eq!(p.repos[0].services["worker"].cmd, "node worker.js");
        assert_eq!(p.repos[0].services["worker"].port, Some(9001));
        let e = |name: &str, d: ServiceDef, repo: &str| add_service(&store, "p", repo, name, d).unwrap_err();
        assert!(e("worker", def("x", None), "api").contains("已经有"));
        assert!(e("WORKER", def("x", None), "api").contains("已经有"), "case-insensitive");
        assert!(e("a b", def("x", None), "api").contains("服务名"));
        assert!(e("", def("x", None), "api").contains("服务名"));
        assert!(e("a/b", def("x", None), "api").contains("服务名"));
        assert!(e("ok", def("  ", None), "api").contains("启动命令"));
        assert!(e("ok", def("x", Some(0)), "api").contains("端口"));
        assert!(e("ok", def("x", None), "ghost").contains("不存在"));
        assert_eq!(store.get_project("p").unwrap().repos[0].services.len(), 2);
        // save_service stays strict: an unknown name is an error, not an add
        assert!(save_service(&store, "p", "api", "ghost", def("x", None)).is_err());
    }

    #[test]
    fn a_repository_with_its_own_kovra_yaml_keeps_its_services_to_itself() {
        // the planning reads the services of such a repository from the file only: a service added to the project file would
        // never show up, and one taken out of it would not go away
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".kovra.yaml"), "services:\n  s:\n    cmd: node x.js\n").unwrap();
        let (_h, store) = project_with(dir.path());
        let e = add_service(&store, "p", "api", "worker", ServiceDef::custom("node w.js")).unwrap_err();
        assert!(e.contains(".kovra.yaml") && e.contains("不会生效"), "{e}");
        let e = save_service(&store, "p", "api", "s", ServiceDef::custom("node y.js")).unwrap_err();
        assert!(e.contains(".kovra.yaml") && e.contains("不会生效"), "{e}");
        let e = remove_service(&store, "p", "api", "s", true).unwrap_err();
        assert!(e.contains(".kovra.yaml") && e.contains("去不掉"), "{e}");
        let p = store.get_project("p").unwrap();
        assert_eq!(p.repos[0].services.keys().collect::<Vec<_>>(), ["s"], "nothing changed");
        assert!(check_removable(&p, "api", "s").is_err());
        std::fs::remove_file(dir.path().join(".kovra.yaml")).unwrap();
        assert!(check_removable(&p, "api", "s").is_ok(), "without the file the project file decides");
        assert!(check_removable(&p, "api", "nope").unwrap_err().contains("不存在"));
        // save_service clears generated cmd for non-custom launchers
        save_service(&store, "p", "api", "s", ServiceDef { launcher: Some("vite".into()), cmd: "npm run dev".into(), ..Default::default() }).unwrap();
        assert!(store.get_project("p").unwrap().repos[0].services["s"].cmd.is_empty());
    }

    #[test]
    fn remove_service_cleans_up_after_it() {
        let dir = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let store = Store::new(home.path().join("home"));
        let mut web_def = ServiceDef::custom("node web.js");
        web_def.links = vec![link("API", None)];
        web_def.links[0].service = "api/s".into();
        web_def.wait_for = vec!["api/s".into(), "api/t".into()];
        let mut p = Project {
            id: "p".into(),
            name: "P".into(),
            repos: vec![repo_at("api", dir.path(), &[("s", ServiceDef::custom("a")), ("t", ServiceDef::custom("b"))]), repo_at("web", other.path(), &[("web", web_def)])],
            ..Default::default()
        };
        p.ports.insert("/x/api_a".into(), [("api/s".to_string(), 8090u16), ("api/t".to_string(), 8091)].into());
        p.user_ports.insert("/x/api".into(), [("api/s".to_string(), 8123u16)].into());
        p.envs.push(EnvRecord { id: "a".into(), members: [("api".to_string(), Some("/x/api_a".to_string())), ("web".to_string(), None)].into(), ..Default::default() });
        store.save_project(p).unwrap();

        let r = remove_service(&store, "p", "api", "s", true).unwrap();
        assert_eq!(r, Removal { repo_removed: false, repo_empty: false }, "not the last one: the repository stays whatever was asked");
        let p = store.get_project("p").unwrap();
        assert_eq!(p.repos[0].services.keys().collect::<Vec<_>>(), ["t"]);
        let web = &p.repos[1].services["web"];
        assert!(web.links.is_empty(), "a connection to the removed service goes");
        assert_eq!(web.wait_for, ["api/t"]);
        assert_eq!(p.ports["/x/api_a"].keys().collect::<Vec<_>>(), ["api/t"]);
        assert!(p.user_ports.is_empty());
        assert!(remove_service(&store, "p", "api", "s", false).unwrap_err().contains("不存在"));
        assert!(remove_service(&store, "p", "ghost", "s", false).unwrap_err().contains("不存在"));

        // the last service: the repository stays (empty) unless asked to go
        let r = remove_service(&store, "p", "api", "t", false).unwrap();
        assert_eq!(r, Removal { repo_removed: false, repo_empty: true });
        assert!(store.get_project("p").unwrap().repos[0].services.is_empty());
        add_service(&store, "p", "api", "again", ServiceDef::custom("c")).unwrap();
        let r = remove_service(&store, "p", "api", "again", true).unwrap();
        assert_eq!(r, Removal { repo_removed: true, repo_empty: true });
        let p = store.get_project("p").unwrap();
        assert_eq!(p.repos.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(), ["web"]);
        assert!(!p.envs[0].members.contains_key("api"), "environments forget the removed repository");
        assert!(p.envs[0].members.contains_key("web"));
        assert!(dir.path().is_dir(), "no file is touched");
    }

    #[test]
    fn legacy_port_fields_still_decide_whether_a_service_runs_once() {
        // `change_port: false` (written by hand or by the old toggle) keeps its meaning even when a port variable is set
        let y = "name: P\nrepos:\n  - name: a\n    path: C:/a\n    services:\n      s: { cmd: x, port: 8000, port_env: PORT, change_port: false }\n      t: { cmd: x, port: 8001, port_env: PORT }\n      u: { cmd: x, port: 8002 }\n";
        let p: Project = serde_yaml::from_str(y).unwrap();
        let single = |n: &str| {
            let d = &p.repos[0].services[n];
            envs::single_info(d, &envs::resolve(d, std::path::Path::new("C:/a"), true))
        };
        assert_eq!(single("s"), Some(envs::SingleReason::Setting));
        assert_eq!(single("t"), None, "a port variable is all it takes to run several copies");
        assert_eq!(single("u"), Some(envs::SingleReason::PortFixed), "no variable: one copy");
    }
}

#[cfg(test)]
#[path = "envops_tests.rs"]
mod env_tests;

pub fn save_project_settings(store: &Store, project_id: &str, s: ProjectSettings) -> Result<(), String> {
    for (label, pat) in [(tr!("目录", "folder"), &s.dir_pattern), (tr!("分支", "branch"), &s.branch_pattern)] {
        if !pat.contains("{env}") {
            return Err(trf!("{label}命名规则里需要包含 {{env}}，否则不同环境会重名", "The {label} naming pattern needs {{env}}, or environments would get the same names"));
        }
    }
    wtops::worktree_dir("/x/y", &s.dir_pattern, "repo", "env")?;
    if !git::valid_branch_name(&wtops::render_pattern(&s.branch_pattern, "repo", "env")) {
        return Err(trf!("分支命名规则“{}”生成的不是合法的分支名", "The branch naming pattern “{}” doesn't produce a valid branch name", s.branch_pattern));
    }
    store.update_project(project_id, |p| {
        p.settings = s;
        Ok(())
    })
}

pub fn rename_project(store: &Store, project_id: &str, name: &str) -> Result<(), String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err(tr!("项目名称不能为空", "The project name can't be empty").into());
    }
    store.update_project(project_id, |p| {
        p.name = name;
        Ok(())
    })
}

#[derive(Debug, Clone, Serialize)]
pub struct ServiceOptions {
    /// Scripts of `package.json` (JS projects).
    pub scripts: Vec<String>,
    /// Spring Boot profiles that have their own `application-<profile>` file.
    pub profiles: Vec<String>,
    pub port_control: PortControl,
    /// Whether Kovra may give this service another port (start method and setting taken together).
    pub can_change_port: bool,
    pub default_port: Option<u16>,
    pub category: Option<Category>,
    /// "只能运行一份" and why, for the settings of the service as saved.
    pub single: Option<envs::SingleReason>,
    pub single_basis: Option<String>,
}

pub fn service_options(project: &Project, repo: &str, service: &str) -> Result<ServiceOptions, String> {
    let r = project.repos.iter().find(|r| r.name == repo).ok_or_else(|| trf!("仓库 {repo} 不存在", "Repository {repo} does not exist"))?;
    let services = envs::effective_services(r, &r.path)?;
    let def = services.get(service).ok_or_else(|| trf!("服务 {repo}/{service} 不存在", "Service {repo}/{service} does not exist"))?;
    let root = PathBuf::from(&r.path);
    let dir = if def.cwd.trim().is_empty() { root.clone() } else { root.join(def.cwd.trim()) };
    let cx = Ctx::at(&dir, &root, cfg!(windows));
    let res = envs::resolve(def, &root, cfg!(windows));
    let single = envs::single_info(def, &res);
    let spring = def.launcher.as_deref().is_some_and(|l| l.starts_with("spring-boot"));
    Ok(ServiceOptions {
        scripts: launchers::package_scripts(&cx),
        profiles: if spring { launchers::spring_profiles(&dir) } else { vec![] },
        can_change_port: single.is_none(),
        single,
        single_basis: single.map(|s| envs::single_basis(def, &res, &root, s, cfg!(windows))),
        port_control: res.control,
        default_port: res.default_port,
        category: def.launcher.as_deref().and_then(launchers::find_spec).map(|s| s.category),
    })
}

// ---------------------------------------------------------------------------------------------
// new environment form
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct RepoChoice {
    pub repo: String,
    /// Always `true`: a repository whose services are all "只能运行一份" can still be ticked (to work on its code).
    pub selectable: bool,
    /// "只能运行一份：<basis>" for repos whose services are all single: they can be ticked, but their services do not run in the new environment.
    pub reason: Option<String>,
    pub single: Option<envs::SingleReason>,
    pub basis: Option<String>,
    /// Ticked by default (what was ticked last time).
    pub selected: bool,
    /// Default base branch (remembered).
    pub base: String,
    pub branches: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct NewEnvForm {
    pub repos: Vec<RepoChoice>,
    pub dir_pattern: String,
    pub branch_pattern: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct NewEnvRepo {
    pub repo: String,
    /// Base branch; the repo's main branch when absent.
    #[serde(default)]
    pub base: Option<String>,
    /// Name of the new branch, instead of the project's naming rule.
    #[serde(default)]
    pub branch: Option<String>,
    /// Name of the worktree directory (next to the repository), instead of the project's naming rule.
    #[serde(default)]
    pub dir: Option<String>,
}

/// A new environment, and what the user should know about it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CreatedEnv {
    pub id: String,
    /// One per repository whose worktree is there although something went wrong.
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorktreeOption {
    pub path: String,
    pub branch: Option<String>,
    pub detached: bool,
    pub is_main_dir: bool,
    /// Name of the environment that currently uses it.
    pub used_by: Option<String>,
}

fn find_env<'a>(plan: &'a crate::envs::ProjectPlan, id: &str) -> Result<&'a EnvPlan, String> {
    plan.find_env(id).ok_or_else(|| trf!("环境 {id} 不存在", "Environment {id} does not exist"))
}

/// Make the environment explicit in the project file (so that manual changes stick) and return its index.
fn freeze(project: &mut Project, env: &EnvPlan) -> usize {
    if let Some(i) = project.envs.iter().position(|r| r.id == env.id) {
        return i;
    }
    let members = env.members.iter().map(|m| (m.repo.clone(), m.worktree.clone())).collect();
    project.envs.push(EnvRecord {
        id: env.id.clone(),
        name: Some(env.name.clone()),
        hidden: false,
        auto: env.source == envs::EnvSource::Auto,
        members,
        ..Default::default()
    });
    project.envs.len() - 1
}

/// Is there an environment with this name already, also a hidden one? Names differ in more than their case: they become folders.
fn check_new_name(plan: &envs::ProjectPlan, name: &str) -> Result<(), String> {
    let same = |n: &str| n.to_lowercase() == name.to_lowercase();
    if plan.envs.iter().any(|e| same(&e.name)) {
        return Err(trf!("已经有名为“{name}”的环境", "An environment named “{name}” already exists"));
    }
    if plan.hidden.iter().any(|h| same(&h.name)) {
        return Err(trf!("已经有名为“{name}”的环境，它被隐藏了。可以在项目设置里重新显示它，或者换一个名字。", "An environment named “{name}” already exists, but it is hidden. Show it again in the project settings, or pick another name."));
    }
    if same(MAIN_ENV) {
        return Err(trf!("“{name}”指的是主环境，请换一个名字", "“{name}” means the main environment; pick another name"));
    }
    Ok(())
}

/// Take what a new environment needs from remembered ones that are not in the list (their folders are missing): the name, and the
/// folders its worktrees are in.
fn make_room(p: &mut Project, name: &str, reqs: &[wtops::CreateRequest]) {
    let taken: Vec<(&str, String)> = reqs.iter().map(|r| (r.repo.as_str(), norm_path(&r.dir.to_string_lossy()))).collect();
    p.envs.retain_mut(|e| {
        for (repo, dir) in &taken {
            if let Some(m) = e.members.get_mut(*repo)
                && m.as_deref().map(norm_path).as_ref() == Some(dir)
            {
                *m = None;
            }
        }
        e.name.as_deref().is_none_or(|n| n.to_lowercase() != name.to_lowercase()) && (e.members.values().any(|m| m.is_some()) || !e.leftovers.is_empty())
    });
}

/// Folders of worktrees that are being created, for as long as this lives (see `supervisor::Moving`).
struct Creating<'a> {
    inner: &'a crate::supervisor::Inner,
    keys: Vec<String>,
}

impl<'a> Creating<'a> {
    fn new(inner: &'a crate::supervisor::Inner, keys: Vec<String>) -> Self {
        inner.moving.lock().unwrap().creating.extend(keys.iter().cloned());
        Self { inner, keys }
    }
}

impl Drop for Creating<'_> {
    fn drop(&mut self) {
        let mut m = self.inner.moving.lock().unwrap();
        for k in &self.keys {
            m.creating.remove(k);
        }
    }
}

/// An environment that is being deleted, for as long as this lives: planning shows it as it was, nothing starts in it, and no git
/// operation begins in its folders.
struct Deleting {
    inner: std::sync::Arc<crate::supervisor::Inner>,
    env: (String, String),
    dirs: Vec<String>,
}

impl Deleting {
    fn new(sup: &Supervisor, env: (String, String), worktrees: Vec<(String, git::Worktree)>) -> Result<Self, String> {
        let dirs: Vec<String> = worktrees.iter().map(|(_, w)| norm_path(&w.path)).collect();
        {
            let switching = sup.inner.switching.lock().unwrap();
            let mut busy = sup.inner.git_busy.lock().unwrap();
            if let Some((_, w)) = worktrees.iter().find(|(_, w)| switching.contains(&norm_path(&w.path)) || busy.contains(&norm_path(&w.path))) {
                return Err(trf!("{} 正在进行一项 Git 操作，请等它结束再删除", "A Git operation is running in {}; delete the environment when it is done", w.path));
            }
            busy.extend(dirs.iter().cloned());
        }
        sup.inner.moving.lock().unwrap().deleting.insert(env.clone(), worktrees);
        Ok(Self { inner: sup.inner.clone(), env, dirs })
    }
}

impl Drop for Deleting {
    fn drop(&mut self) {
        self.inner.moving.lock().unwrap().deleting.remove(&self.env);
        let mut busy = self.inner.git_busy.lock().unwrap();
        for d in &self.dirs {
            busy.remove(d);
        }
    }
}

impl Supervisor {
    pub async fn new_env_form(&self, project_id: &str) -> Result<NewEnvForm, String> {
        let me = self.clone();
        let id = project_id.to_string();
        tokio::task::spawn_blocking(move || {
            let (project, _s, plan) = {
                let lock = me.inner.plan_lock(&id);
                let _g = lock.lock().unwrap();
                plan_sync(&me.inner, &id)?
            };
            let main = plan.main().ok_or(tr!("项目没有主环境", "The project has no main environment"))?;
            let mut repos = vec![];
            for r in &project.repos {
                let svcs: Vec<_> = main.services.iter().filter(|s| s.repo == r.name).collect();
                let all_single = !svcs.is_empty() && svcs.iter().all(|s| s.single.is_some());
                let first_single = svcs.iter().find(|s| s.single.is_some());
                let locals = git::local_branches(&r.path).unwrap_or_default();
                let remembered = project.settings.base_branches.get(&r.name).filter(|b| locals.contains(b)).cloned();
                let base = remembered.or_else(|| git::default_branch(&r.path).ok()).unwrap_or_default();
                // the choices of the base drop-down: local branches, then remote ones that have no local branch yet
                // (a base only has to resolve to a commit, so `origin/x` works like `x`)
                let mut branches = locals;
                branches.extend(git::branch_refs(std::path::Path::new(&r.path)).unwrap_or_default().into_iter().filter(|b| b.remote).map(|b| b.name));
                let selected = match &project.settings.last_repos {
                    Some(l) => l.contains(&r.name),
                    None => !all_single,
                };
                repos.push(RepoChoice {
                    repo: r.name.clone(),
                    selectable: true,
                    reason: all_single.then(|| trf!("只能运行一份：{}", "Single instance only: {}", first_single.and_then(|s| s.single_basis.clone()).unwrap_or_default())),
                    single: first_single.filter(|_| all_single).and_then(|s| s.single),
                    basis: first_single.filter(|_| all_single).and_then(|s| s.single_basis.clone()),
                    selected,
                    base,
                    branches,
                });
            }
            Ok(NewEnvForm {
                repos,
                dir_pattern: project.settings.dir_pattern.clone(),
                branch_pattern: project.settings.branch_pattern.clone(),
            })
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))?
    }

    /// Create an environment: a worktree and branch in every ticked repository (`git worktree add -b`),
    /// local configuration files copied, ports allocated by the next planning.
    pub async fn create_env(&self, project_id: &str, name: &str, repos: Vec<NewEnvRepo>) -> Result<CreatedEnv, String> {
        let _op = self.env_op(project_id).lock_owned().await;
        let me = self.clone();
        let id = project_id.to_string();
        let name = name.to_string();
        let created = tokio::task::spawn_blocking(move || me.create_env_sync(&id, &name, &repos)).await.map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))??;
        self.emit_envs_changed(project_id);
        Ok(created)
    }

    fn create_env_sync(&self, id: &str, name: &str, repos: &[NewEnvRepo]) -> Result<CreatedEnv, String> {
        let name = wtops::validate_env_name(name)?;
        if repos.is_empty() {
            return Err(tr!("请至少勾选一个仓库", "Check at least one repository").into());
        }
        let plan_lock = self.inner.plan_lock(id);
        let (project, _s, plan) = {
            let _g = plan_lock.lock().unwrap();
            plan_sync(&self.inner, id)?
        };
        plan.main().ok_or(tr!("项目没有主环境", "The project has no main environment"))?;
        check_new_name(&plan, &name)?;

        // validate everything before touching git
        let mut reqs = vec![];
        for nr in repos {
            let repo = project.repos.iter().find(|r| r.name == nr.repo).ok_or_else(|| trf!("仓库 {} 不存在", "Repository {} does not exist", nr.repo))?;
            let base = match nr.base.as_deref().map(str::trim).filter(|b| !b.is_empty()) {
                Some(b) => b.to_string(),
                None => git::default_branch(&repo.path).map_err(|e| trf!("{}：{e}", "{}: {e}", repo.name))?,
            };
            let given = |v: &Option<String>| v.as_deref().map(str::trim).filter(|x| !x.is_empty()).map(String::from);
            let branch = given(&nr.branch).unwrap_or_else(|| wtops::render_pattern(&project.settings.branch_pattern, &repo.name, &name));
            if !git::valid_branch_name(&branch) {
                return Err(trf!("分支名“{branch}”不合法", "The branch name “{branch}” is invalid"));
            }
            if git::branch_exists(&repo.path, &branch) {
                return Err(trf!("{} 里已经有分支 {branch}，请换一个环境名", "{} already has a branch {branch}; pick another environment name", repo.name));
            }
            let dir = match given(&nr.dir) {
                Some(d) => wtops::worktree_dir(&repo.path, &d, &repo.name, &name).map_err(|_| trf!("目录名“{d}”不合法（只能是仓库旁边的一个文件夹名，不能含 ..）", "The folder name “{d}” is invalid (it must be a single folder next to the repository, without ..)"))?,
                None => wtops::worktree_dir(&repo.path, &project.settings.dir_pattern, &repo.name, &name)?,
            };
            if dir.exists() {
                return Err(trf!("目录 {} 已存在，请换一个环境名", "The folder {} already exists; pick another environment name", dir.display()));
            }
            reqs.push(wtops::CreateRequest { repo: repo.name.clone(), repo_path: repo.path.clone(), base, branch, dir });
        }

        // planning goes on while git works, and does not take the half-finished worktrees for ones that somebody else made
        let hidden = Creating::new(&self.inner, reqs.iter().map(|r| future_dir_key(&r.dir)).collect());
        let created = wtops::create_worktrees(&reqs, &project.settings.copy_files)?;

        let _g = plan_lock.lock().unwrap();
        let res = self.store().update_project(id, |p| {
            make_room(p, &name, &reqs);
            let used = p.envs.iter().map(|e| e.id.clone()).collect();
            let env_id = envs::free_env_id(&name, &used);
            let members = p
                .repos
                .iter()
                .map(|r| (r.name.clone(), created.iter().find(|c| c.repo == r.name).map(|c| native_path(&c.dir.to_string_lossy()))))
                .collect();
            p.envs.push(EnvRecord { id: env_id.clone(), name: Some(name.clone()), members, ..Default::default() });
            p.settings.last_repos = Some(repos.iter().map(|r| r.repo.clone()).collect());
            for r in &reqs {
                p.settings.base_branches.insert(r.repo.clone(), r.base.clone());
            }
            Ok(env_id)
        });
        let env_id = match res {
            Ok(env_id) => env_id,
            Err(e) => {
                // could not record it: do not leave unreferenced worktrees behind
                for r in reqs.iter().rev() {
                    wtops::undo(&r.repo_path, &r.dir, &r.branch);
                }
                return Err(e);
            }
        };
        drop(hidden);
        // an environment that had this id before is no part of the new one
        self.forget(&format!("{id}::{env_id}::"));
        // allocate the ports right away
        plan_sync(&self.inner, id)?;
        Ok(CreatedEnv { id: env_id, warnings: created.into_iter().filter_map(|c| c.warning).collect() })
    }

    pub async fn rename_env(&self, project_id: &str, env: &str, name: &str) -> Result<(), String> {
        let name = name.trim().to_string();
        if name.is_empty() {
            return Err(tr!("环境名不能为空", "The environment name can't be empty").into());
        }
        if name.chars().count() > 60 {
            return Err(tr!("环境名最长 60 个字符", "The environment name can be at most 60 characters").into());
        }
        let _op = self.env_op(project_id).lock_owned().await;
        let me = self.clone();
        let (id, env) = (project_id.to_string(), env.to_string());
        tokio::task::spawn_blocking(move || {
            let lock = me.inner.plan_lock(&id);
            let _g = lock.lock().unwrap();
            let (_p, _s, plan) = plan_sync(&me.inner, &id)?;
            let e = find_env(&plan, &env)?;
            if e.is_main {
                return Err(tr!("主环境不能重命名", "The main environment can't be renamed").to_string());
            }
            me.store().update_project(&id, |p| {
                let i = freeze(p, e);
                p.envs[i].name = Some(name);
                Ok(())
            })
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))??;
        self.emit_envs_changed(project_id);
        Ok(())
    }

    /// Hide an environment (its services are stopped; the worktrees stay).
    pub async fn hide_env(&self, project_id: &str, env: &str) -> Result<(), String> {
        let _op = self.env_op(project_id).lock_owned().await;
        {
            let (_p, _s, plan) = self.plan(project_id).await?;
            if find_env(&plan, env)?.is_main {
                return Err(tr!("主环境不能隐藏", "The main environment can't be hidden").into());
            }
        }
        self.stop_env(project_id, env).await?;
        self.close_env_shells(project_id, env);
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let me = self.clone();
        let (id, env) = (project_id.to_string(), env.to_string());
        tokio::task::spawn_blocking(move || {
            let lock = me.inner.plan_lock(&id);
            let _g = lock.lock().unwrap();
            let (_p, _s, plan) = plan_sync(&me.inner, &id)?;
            let e = find_env(&plan, &env)?;
            me.store().update_project(&id, |p| {
                let i = freeze(p, e);
                p.envs[i].hidden = true;
                Ok(())
            })
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))??;
        self.emit_envs_changed(project_id);
        Ok(())
    }

    pub async fn unhide_env(&self, project_id: &str, env: &str) -> Result<(), String> {
        let _op = self.env_op(project_id).lock_owned().await;
        let (id, env) = (project_id.to_string(), env.to_string());
        let me = self.clone();
        tokio::task::spawn_blocking(move || {
            let lock = me.inner.plan_lock(&id);
            let _g = lock.lock().unwrap();
            me.store().update_project(&id, |p| {
                let r = p.envs.iter_mut().find(|r| r.id == env).ok_or_else(|| trf!("环境 {env} 不存在", "Environment {env} does not exist"))?;
                r.hidden = false;
                Ok(())
            })
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))??;
        self.emit_envs_changed(project_id);
        Ok(())
    }

    /// Worktrees of a repository that an environment can use, with the environment using each.
    pub async fn repo_worktrees(&self, project_id: &str, repo: &str) -> Result<Vec<WorktreeOption>, String> {
        let (project, _s, plan) = self.plan(project_id).await?;
        let r = project.repos.iter().find(|r| r.name == repo).ok_or_else(|| trf!("仓库 {repo} 不存在", "Repository {repo} does not exist"))?;
        let list = git::list_worktrees(&r.path)?;
        let main_norm = norm_path(&r.path);
        Ok(list
            .into_iter()
            .filter(|w| !w.bare && !w.prunable)
            .map(|w| {
                let n = norm_path(&w.path);
                let used_by = plan
                    .envs
                    .iter()
                    .find(|e| e.members.iter().any(|m| m.repo == repo && m.worktree.as_deref().map(norm_path).as_deref() == Some(n.as_str())))
                    .map(|e| e.name.clone());
                WorktreeOption {
                    path: native_path(&w.path),
                    branch: w.branch.clone(),
                    detached: w.detached,
                    is_main_dir: n == main_norm,
                    used_by,
                }
            })
            .collect())
    }

    /// Manual adjustment: give the environment another worktree of `repo`, or (`None`) take the
    /// repository out of the environment. The result is remembered and wins over the automatic rules.
    pub async fn set_member(&self, project_id: &str, env: &str, repo: &str, worktree: Option<String>) -> Result<(), String> {
        let _op = self.env_op(project_id).lock_owned().await;
        let me = self.clone();
        let (id, env, repo) = (project_id.to_string(), env.to_string(), repo.to_string());
        tokio::task::spawn_blocking(move || {
            let lock = me.inner.plan_lock(&id);
            let _g = lock.lock().unwrap();
            let (project, _s, plan) = plan_sync(&me.inner, &id)?;
            let e = find_env(&plan, &env)?;
            if e.is_main {
                return Err(tr!("主环境固定使用各仓库的主目录", "The main environment always uses each repository's main folder").to_string());
            }
            let r = project.repos.iter().find(|r| r.name == repo).ok_or_else(|| trf!("仓库 {repo} 不存在", "Repository {repo} does not exist"))?;
            let target = match worktree.as_deref().map(str::trim).filter(|w| !w.is_empty()) {
                Some(p) => {
                    let n = dir_key(p);
                    let live = git::list_worktrees(&r.path)?;
                    let w = live
                        .iter()
                        .find(|w| !w.bare && !w.prunable && dir_key(&w.path) == n)
                        .ok_or_else(|| trf!("{p} 不是 {repo} 的工作树", "{p} is not a worktree of {repo}"))?;
                    Some(native_path(&w.path))
                }
                None => None,
            };
            me.store().update_project(&id, |p| {
                let i = freeze(p, e);
                if let Some(t) = &target {
                    // a worktree belongs to one environment: take it away from the others
                    let n = norm_path(t);
                    for (j, rec) in p.envs.iter_mut().enumerate() {
                        if j != i
                            && let Some(slot) = rec.members.get_mut(&repo)
                            && slot.as_deref().map(norm_path).as_deref() == Some(n.as_str())
                        {
                            *slot = None;
                        }
                    }
                }
                p.envs[i].members.insert(repo.clone(), target);
                // adjusted by hand: from now on it no longer takes in worktrees that are discovered later
                p.envs[i].auto = false;
                if p.envs[i].members.values().all(|m| m.is_none()) {
                    return Err(tr!("环境至少要有一个自己的工作树。不想要这个环境，请用“删除环境”或“隐藏环境”", "An environment needs at least one worktree of its own. To get rid of it, use “Delete Environment” or “Hide Environment”").to_string());
                }
                Ok(())
            })
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))??;
        self.emit_envs_changed(project_id);
        Ok(())
    }

    /// Delete an environment: stop its services; with `remove_worktrees` also delete its worktrees
    /// (refused when one of them has uncommitted changes or is locked; branches stay), otherwise just hide it.
    /// A worktree that cannot be deleted does not stop the others: the environment stays with what is left, and the error says for
    /// every repository what happened.
    pub async fn delete_env(&self, project_id: &str, env: &str, remove_worktrees: bool) -> Result<(), String> {
        if !remove_worktrees {
            return self.hide_env(project_id, env).await;
        }
        let _op = self.env_op(project_id).lock_owned().await;
        let internal = |e: tokio::task::JoinError| trf!("内部错误：{e}", "Internal error: {e}");
        let (project, _s, plan) = self.plan(project_id).await?;
        let e = find_env(&plan, env)?;
        if e.is_main {
            return Err(tr!("主环境不能删除", "The main environment can't be deleted").into());
        }
        let mut items: Vec<wtops::RemoveItem> = vec![];
        let mut worktrees: Vec<(String, git::Worktree)> = vec![];
        let since = |repo: &str| project.envs.iter().find(|r| r.id == e.id).and_then(|r| r.leftovers.get(repo)).map(|l| l.since_ms);
        for m in &e.members {
            let Some(r) = project.repos.iter().find(|r| r.name == m.repo) else { continue };
            let item = |dir: &str, leftover_since| wtops::RemoveItem { repo: m.repo.clone(), repo_path: r.path.clone(), dir: PathBuf::from(dir), leftover_since };
            match (&m.worktree, &m.leftover) {
                (Some(w), _) if norm_path(w) == norm_path(&r.path) => {} // the main directory is never removed
                (Some(w), _) => {
                    items.push(item(w, None));
                    worktrees.push((m.repo.clone(), git::Worktree { path: w.clone(), head: None, branch: m.branch.clone(), bare: false, detached: m.branch.is_none(), prunable: false }));
                }
                (None, Some(l)) => items.push(item(l, Some(since(&m.repo).unwrap_or(0)))),
                (None, None) => {}
            }
        }
        // check before stopping anything: a refusal must leave the environment as it is
        {
            let items = items.clone();
            tokio::task::spawn_blocking(move || wtops::check_removable(&items)).await.map_err(internal)??;
        }
        let deleting = Deleting::new(self, (project_id.to_string(), e.id.clone()), worktrees)?;
        self.stop_env(project_id, env).await?;
        // a shell keeps its directory in use: the shells of the services and the terminals opened in the worktrees go first
        self.close_env_shells(project_id, env);
        self.close_terminals_in(&items.iter().map(|i| i.dir.clone()).collect::<Vec<_>>());
        // let Windows let go of the directories
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let results = {
            let items = items.clone();
            tokio::task::spawn_blocking(move || wtops::remove_worktrees(&items)).await.map_err(internal)??
        };

        let all_gone = results.iter().all(|r| r.is_ok());
        {
            let me = self.clone();
            let (id, planned) = (project_id.to_string(), e.clone());
            let done: Vec<_> = items.iter().cloned().zip(results.iter().cloned()).collect();
            tokio::task::spawn_blocking(move || {
                let lock = me.inner.plan_lock(&id);
                let _g = lock.lock().unwrap();
                // (from here on planning sees what is really there)
                drop(deleting);
                me.store().update_project(&id, |p| {
                    if all_gone {
                        p.envs.retain(|r| r.id != planned.id);
                        return Ok(());
                    }
                    let i = freeze(p, &planned);
                    for (item, result) in &done {
                        let since = match result {
                            Ok(()) => None,
                            // still a worktree
                            Err(n) if n.leftover_since.is_none() => continue,
                            Err(n) => n.leftover_since,
                        };
                        p.envs[i].members.insert(item.repo.clone(), None);
                        p.envs[i].leftovers.remove(&item.repo);
                        if let Some(since_ms) = since {
                            p.envs[i].leftovers.insert(item.repo.clone(), Leftover { path: item.dir.to_string_lossy().into_owned(), since_ms });
                        }
                    }
                    Ok(())
                })
            })
            .await
            .map_err(internal)??;
        }
        if all_gone {
            self.forget(&format!("{project_id}::{env}::"));
        }
        for (item, _) in items.iter().zip(&results).filter(|(_, r)| r.is_ok() || r.as_ref().is_err_and(|n| n.leftover_since.is_some())) {
            self.forget(&format!("{project_id}::{env}::{}/", item.repo));
        }
        self.emit_envs_changed(project_id);
        if all_gone {
            return Ok(());
        }
        let lines: Vec<String> = items
            .iter()
            .zip(&results)
            .map(|(i, r)| match r {
                Ok(()) => trf!("{}：已删除", "{}: deleted", i.repo),
                Err(n) => trf!("{}：{}", "{}: {}", i.repo, n.why),
            })
            .collect();
        Err(trf!("环境没有删干净，剩下的部分还留在列表里，处理好以后可以再删除一次。\n{}", "The environment isn't fully deleted. What is left stays in the list, so you can delete it again once this is sorted out.\n{}", lines.join("\n")))
    }
}

// ---------------------------------------------------------------------------------------------
// local configuration files
// ---------------------------------------------------------------------------------------------

/// Local files of one repository: the ones a worktree lacks, or the ones that were copied.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RepoFiles {
    pub repo: String,
    /// The worktree (`None` in the settings preview, which looks at main directories).
    pub worktree: Option<String>,
    pub files: Vec<String>,
}

/// The 补齐 dialog's list for one repository of an environment.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RepoCandidates {
    pub repo: String,
    pub worktree: String,
    pub files: Vec<wtops::LocalCandidate>,
}

/// The files the user ticked for one repository.
#[derive(Debug, Clone, Deserialize)]
pub struct RepoPick {
    pub repo: String,
    pub files: Vec<String>,
}

/// "将会复制": for every repository, the files of its main directory that match `patterns`.
pub fn preview_local_files(project: &Project, patterns: &[String]) -> Result<Vec<RepoFiles>, String> {
    let mut out = vec![];
    for r in &project.repos {
        let files = wtops::local_files(Path::new(&r.path), patterns).map_err(|e| trf!("{}：{e}", "{}: {e}", r.name))?;
        out.push(RepoFiles { repo: r.name.clone(), worktree: None, files });
    }
    Ok(out)
}

impl Supervisor {
    /// Per own worktree of the (non-main) environment: the local files its main directory has and it lacks.
    pub async fn missing_local_files(&self, project_id: &str, env: &str) -> Result<Vec<RepoFiles>, String> {
        self.local_files_gap(project_id, env, None, false).await
    }

    /// Copy those files from the main directories (never over an existing file). `repo`: only that one.
    /// Returns what was copied.
    pub async fn sync_local_files(&self, project_id: &str, env: &str, repo: Option<String>) -> Result<Vec<RepoFiles>, String> {
        self.local_files_gap(project_id, env, repo, true).await
    }

    /// The 补齐 dialog: per own worktree, the local files of the main directory it lacks (the copy list's and
    /// anything else that looks like configuration).
    pub async fn scan_local_files(&self, project_id: &str, env: &str) -> Result<Vec<RepoCandidates>, String> {
        let (patterns, pairs) = self.own_worktrees(project_id, env).await?;
        tokio::task::spawn_blocking(move || {
            let mut out = vec![];
            for (repo, main, wt) in pairs {
                let files = wtops::local_candidates(Path::new(&main), Path::new(&wt), &patterns).map_err(|e| trf!("{repo}：{e}", "{repo}: {e}"))?;
                out.push(RepoCandidates { repo, worktree: wt, files });
            }
            Ok(out)
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))?
    }

    /// Copy the files ticked in the 补齐 dialog from the main directories (never over an existing file).
    pub async fn copy_chosen_local_files(&self, project_id: &str, env: &str, picks: Vec<RepoPick>) -> Result<Vec<RepoFiles>, String> {
        let (_patterns, pairs) = self.own_worktrees(project_id, env).await?;
        tokio::task::spawn_blocking(move || {
            let mut out = vec![];
            for p in picks.iter().filter(|p| !p.files.is_empty()) {
                let Some((repo, main, wt)) = pairs.iter().find(|(r, _, _)| *r == p.repo) else {
                    return Err(trf!("{} 不在这个环境里", "{} is not in this environment", p.repo));
                };
                let files = wtops::copy_chosen(Path::new(main), Path::new(wt), &p.files)?;
                if !files.is_empty() {
                    out.push(RepoFiles { repo: repo.clone(), worktree: Some(wt.clone()), files });
                }
            }
            Ok(out)
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))?
    }

    /// The copy list, and (repository, main directory, worktree) for every own worktree of a non-main environment.
    async fn own_worktrees(&self, project_id: &str, env: &str) -> Result<(Vec<String>, Vec<(String, String, String)>), String> {
        let (project, _s, plan) = self.plan(project_id).await?;
        let e = find_env(&plan, env)?;
        let mut pairs = vec![];
        if !e.is_main {
            for m in &e.members {
                let Some(wt) = &m.worktree else { continue };
                let Some(r) = project.repos.iter().find(|r| r.name == m.repo) else { continue };
                if norm_path(wt) == norm_path(&r.path) || !Path::new(wt).is_dir() {
                    continue; // a main directory has nothing to be filled from
                }
                pairs.push((m.repo.clone(), r.path.clone(), wt.clone()));
            }
        }
        Ok((project.settings.copy_files.clone(), pairs))
    }

    async fn local_files_gap(&self, project_id: &str, env: &str, only: Option<String>, copy: bool) -> Result<Vec<RepoFiles>, String> {
        let (patterns, pairs) = self.own_worktrees(project_id, env).await?;
        tokio::task::spawn_blocking(move || {
            let mut out = vec![];
            for (repo, main, wt) in pairs {
                if only.as_deref().is_some_and(|o| o != repo) {
                    continue;
                }
                let files = if copy {
                    wtops::copy_local_files(Path::new(&main), Path::new(&wt), &patterns)?
                } else {
                    wtops::missing_local_files(Path::new(&main), Path::new(&wt), &patterns)?
                };
                if !files.is_empty() {
                    out.push(RepoFiles { repo, worktree: Some(wt), files });
                }
            }
            Ok(out)
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))?
    }
}

/// Is `p` an existing directory? (helper for commands)
pub fn dir_exists(p: &str) -> bool {
    Path::new(p).is_dir()
}
