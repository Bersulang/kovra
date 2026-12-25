//! Which project, environment and service a request means: pure functions over what the store and the supervisor list,
//! so that every rule of the contract (`cli/PROTOCOL.md`, *Scope*) is tested without a running app.

use crate::paths::{dir_key, norm_path_with};
use crate::supervisor::EnvironmentsView;
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Project,
    Environment,
    Service,
}

/// Why a name selects nothing, or more than one thing. `candidates` are what the caller can pass instead.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Miss {
    NotFound { kind: Kind, name: String, candidates: Vec<String> },
    Ambiguous { kind: Kind, name: String, candidates: Vec<String> },
}

/// Something that can be named: by its id or its display name. `label` is how it is listed among the candidates.
#[derive(Debug, Clone)]
pub struct Named {
    pub id: String,
    pub name: String,
    pub label: String,
}

fn lower(s: &str) -> String {
    s.to_lowercase()
}

/// Pick by an id or a name: an exact id, then an exact name, then either case-insensitively. Several hits in the first
/// step that has any are ambiguous; the later steps are not tried then.
pub fn pick_named(items: &[Named], query: &str, kind: Kind) -> Result<usize, Miss> {
    let q = lower(query);
    let steps: [&dyn Fn(&Named) -> bool; 3] = [&|n| n.id == query, &|n| n.name == query, &|n| lower(&n.id) == q || lower(&n.name) == q];
    for step in steps {
        let hits: Vec<usize> = items.iter().enumerate().filter(|(_, n)| step(n)).map(|(i, _)| i).collect();
        match hits.as_slice() {
            [] => continue,
            [one] => return Ok(*one),
            many => return Err(Miss::Ambiguous { kind, name: query.to_string(), candidates: many.iter().map(|&i| items[i].label.clone()).collect() }),
        }
    }
    Err(Miss::NotFound { kind, name: query.to_string(), candidates: items.iter().map(|n| n.label.clone()).collect() })
}

/// Does this (repo, service) match?
type Step<'a> = dyn Fn(&str, &str) -> bool + 'a;

/// The service `query` names among `(repo, service)` pairs: `repo/service`, the service name if only one service has it,
/// the repo name if that repo has only one service; the same three again case-insensitively. A step that hits several
/// moves on to the next one; when no step hits exactly one, the first step with several gives `ambiguous`.
pub fn pick_service(services: &[(String, String)], query: &str) -> Result<usize, Miss> {
    let all = || services.iter().map(|(r, s)| format!("{r}/{s}")).collect::<Vec<_>>();
    let mut several: Option<Vec<usize>> = None;
    for ci in [false, true] {
        let eq = |a: &str, b: &str| if ci { lower(a) == lower(b) } else { a == b };
        let steps: [&Step; 3] = [&|r, s| eq(&format!("{r}/{s}"), query), &|_, s| eq(s, query), &|r, _| eq(r, query)];
        for step in steps {
            let hits: Vec<usize> = services.iter().enumerate().filter(|(_, (r, s))| step(r, s)).map(|(i, _)| i).collect();
            match hits.len() {
                0 => {}
                1 => return Ok(hits[0]),
                _ => {
                    several.get_or_insert(hits);
                }
            }
        }
    }
    let names = all();
    match several {
        Some(hits) => Err(Miss::Ambiguous { kind: Kind::Service, name: query.to_string(), candidates: hits.into_iter().map(|i| names[i].clone()).collect() }),
        None => Err(Miss::NotFound { kind: Kind::Service, name: query.to_string(), candidates: names }),
    }
}

/// The one service of an environment, for the methods that need one when `service` is omitted.
pub fn only_service(services: &[(String, String)]) -> Result<usize, Miss> {
    let names: Vec<String> = services.iter().map(|(r, s)| format!("{r}/{s}")).collect();
    match names.len() {
        1 => Ok(0),
        0 => Err(Miss::NotFound { kind: Kind::Service, name: String::new(), candidates: names }),
        _ => Err(Miss::Ambiguous { kind: Kind::Service, name: String::new(), candidates: names }),
    }
}

/// How deep `root` is when it contains `cwd` (equal or below it): the length of its normalised form. `C:/w/shop` does not
/// contain `C:/w/shop2`.
pub fn containment(root: &str, cwd: &str, case_insensitive: bool) -> Option<usize> {
    let r = norm_path_with(root, case_insensitive);
    let c = norm_path_with(cwd, case_insensitive);
    let base = r.trim_end_matches('/');
    (c == r || c.starts_with(&format!("{base}/"))).then_some(base.len())
}

/// An environment of the views: `project` is the index of its view.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvRef {
    /// Index into the view's `environments`.
    Shown { project: usize, env: usize },
    /// Index into the view's `hidden`.
    Hidden { project: usize, env: usize },
}

/// A member worktree of an environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Worktree {
    pub env: EnvRef,
    pub path: String,
}

/// Every member worktree of the listed environments, one view per project, hidden ones included: a folder inside a hidden environment
/// must not be taken for part of the environment around it.
pub fn worktrees(views: &[&EnvironmentsView]) -> Vec<Worktree> {
    let mut out = vec![];
    for (project, v) in views.iter().enumerate() {
        for (env, e) in v.environments.iter().enumerate() {
            out.extend(e.members.iter().filter_map(|m| m.worktree.clone()).map(|path| Worktree { env: EnvRef::Shown { project, env }, path }));
        }
        for (env, h) in v.hidden.iter().enumerate() {
            out.extend(h.worktrees.iter().cloned().map(|path| Worktree { env: EnvRef::Hidden { project, env }, path }));
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CwdMatch {
    None,
    /// `(project, env)`
    One(usize, usize),
    /// Several environments have the deepest worktree that contains `cwd` (a directory assigned to two of them).
    Several(Vec<(usize, usize)>),
    /// The deepest worktree belongs to a hidden environment: `(project, index into its view's hidden)`.
    Hidden(usize, usize),
}

/// The environment whose member worktree contains `cwd`; with nested worktrees the deepest one. A path can be written in more than
/// one way (a junction, a symbolic link). The text comes first; where the folders really are counts when the text says nothing, and for
/// a worktree nested in the one that the text names: git lists it by its real path, which the text cannot match below a link.
pub fn env_by_cwd(worktrees: &[Worktree], cwd: &str, case_insensitive: bool) -> CwdMatch {
    let written = |root: &str| containment(root, cwd, case_insensitive);
    let real = dir_key(cwd);
    let place = |root: &str| containment(&dir_key(root), &real, case_insensitive);
    let found = deepest(worktrees, &written);
    if found == CwdMatch::None {
        return deepest(worktrees, &place);
    }
    // (a folder that is reached through a link inside the worktree stays with the worktree: it lies nowhere below it)
    let outer = worktrees.iter().filter(|w| written(&w.path).is_some()).max_by_key(|w| written(&w.path)).map(|w| dir_key(&w.path)).unwrap_or_default();
    let nested = deepest(worktrees, &|root| {
        let key = dir_key(root);
        place(root).filter(|_| key != outer && containment(&outer, &key, case_insensitive).is_some())
    });
    if nested == CwdMatch::None { found } else { nested }
}

fn deepest(worktrees: &[Worktree], depth_of: &dyn Fn(&str) -> Option<usize>) -> CwdMatch {
    let mut best: Option<usize> = None;
    let mut hits: Vec<EnvRef> = vec![];
    for w in worktrees {
        let Some(depth) = depth_of(&w.path) else { continue };
        match best {
            Some(b) if depth < b => continue,
            Some(b) if depth == b => {}
            _ => {
                best = Some(depth);
                hits.clear();
            }
        }
        if !hits.contains(&w.env) {
            hits.push(w.env);
        }
    }
    let shown: Vec<(usize, usize)> = hits.iter().filter_map(|h| if let EnvRef::Shown { project, env } = h { Some((*project, *env)) } else { None }).collect();
    match (shown.as_slice(), hits.first()) {
        ([(p, e)], _) => CwdMatch::One(*p, *e),
        ([], Some(EnvRef::Hidden { project, env })) => CwdMatch::Hidden(*project, *env),
        ([], _) => CwdMatch::None,
        _ => CwdMatch::Several(shown),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::envs::{EnvSource, HiddenEnv};
    use crate::supervisor::{EnvStatus, EnvironmentInfo, MemberInfo};

    fn named(items: &[(&str, &str)]) -> Vec<Named> {
        items.iter().map(|(id, name)| Named { id: id.to_string(), name: name.to_string(), label: id.to_string() }).collect()
    }

    fn svcs(items: &[&str]) -> Vec<(String, String)> {
        items.iter().map(|s| s.split_once('/').map(|(r, s)| (r.to_string(), s.to_string())).unwrap()).collect()
    }

    #[test]
    fn names_match_the_id_first_then_the_name_then_either_case_insensitively() {
        let items = named(&[("shop", "Shop"), ("blog", "shop"), ("crm", "CRM 系统")]);
        assert_eq!(pick_named(&items, "shop", Kind::Project), Ok(0), "the id wins over another's name");
        assert_eq!(pick_named(&items, "Shop", Kind::Project), Ok(0));
        assert_eq!(pick_named(&items, "crm 系统", Kind::Project), Ok(2));
        assert_eq!(pick_named(&items, "BLOG", Kind::Project), Ok(1));
        assert_eq!(
            pick_named(&items, "SHOP", Kind::Project),
            Err(Miss::Ambiguous { kind: Kind::Project, name: "SHOP".into(), candidates: vec!["shop".into(), "blog".into()] })
        );
        assert_eq!(
            pick_named(&items, "nope", Kind::Environment),
            Err(Miss::NotFound { kind: Kind::Environment, name: "nope".into(), candidates: vec!["shop".into(), "blog".into(), "crm".into()] })
        );
        let twins = named(&[("a", "Same"), ("b", "Same")]);
        assert!(matches!(pick_named(&twins, "Same", Kind::Environment), Err(Miss::Ambiguous { candidates, .. }) if candidates == ["a", "b"]));
    }

    #[test]
    fn a_service_is_found_by_its_full_name_its_service_name_or_its_repo() {
        let s = svcs(&["web/dev", "api/dev", "api/worker", "auth/server"]);
        assert_eq!(pick_service(&s, "api/dev"), Ok(1));
        assert_eq!(pick_service(&s, "worker"), Ok(2), "the only service with that name");
        assert_eq!(pick_service(&s, "web"), Ok(0), "a repo with one service");
        assert_eq!(pick_service(&s, "auth"), Ok(3));
        assert_eq!(pick_service(&s, "server"), Ok(3));
        // two services share the name, and the repo has two services
        assert_eq!(
            pick_service(&s, "dev"),
            Err(Miss::Ambiguous { kind: Kind::Service, name: "dev".into(), candidates: vec!["web/dev".into(), "api/dev".into()] })
        );
        assert_eq!(
            pick_service(&s, "api"),
            Err(Miss::Ambiguous { kind: Kind::Service, name: "api".into(), candidates: vec!["api/dev".into(), "api/worker".into()] })
        );
        assert_eq!(
            pick_service(&s, "nope"),
            Err(Miss::NotFound { kind: Kind::Service, name: "nope".into(), candidates: vec!["web/dev".into(), "api/dev".into(), "api/worker".into(), "auth/server".into()] })
        );
    }

    #[test]
    fn the_case_insensitive_pass_comes_after_all_exact_steps() {
        let s = svcs(&["Web/Dev", "web/build", "api/web"]);
        // exact: the service name `web` (api/web) before the repo `web` case-insensitively (Web/Dev, web/build)
        assert_eq!(pick_service(&s, "web"), Ok(2));
        assert_eq!(pick_service(&s, "web/dev"), Ok(0), "case-insensitive full name");
        assert_eq!(pick_service(&s, "DEV"), Ok(0));
        assert_eq!(pick_service(&s, "API"), Ok(2));
        // an exact step that hits several does not stop a later one that hits exactly one
        let t = svcs(&["a/x", "b/x", "x/main"]);
        assert_eq!(pick_service(&t, "x"), Ok(2));
        let u = svcs(&["a/x", "b/x"]);
        assert!(matches!(pick_service(&u, "X"), Err(Miss::Ambiguous { candidates, .. }) if candidates == ["a/x", "b/x"]));
    }

    #[test]
    fn an_omitted_service_is_the_only_one() {
        assert_eq!(only_service(&svcs(&["web/dev"])), Ok(0));
        assert!(matches!(only_service(&svcs(&["web/dev", "api/dev"])), Err(Miss::Ambiguous { candidates, .. }) if candidates == ["web/dev", "api/dev"]));
        assert!(matches!(only_service(&[]), Err(Miss::NotFound { .. })));
    }

    #[test]
    fn containment_compares_whole_components() {
        assert_eq!(containment("C:/w/shop", "C:/w/shop", false), Some(9));
        assert!(containment("C:/w/shop", "C:/w/shop/src/app", false).is_some());
        assert_eq!(containment("C:/w/shop", "C:/w/shop2", false), None, "a prefix of the name is not a parent");
        assert_eq!(containment("C:/w/shop", "C:/w/shop2/src", false), None);
        assert_eq!(containment("C:/w/shop/", "C:/w/shop", false), Some(9));
        // a Windows cwd: backslashes, another case, a trailing separator
        assert!(containment("C:/w/shop", "c:\\W\\Shop\\src\\", true).is_some());
        assert!(containment("C:\\w\\shop", "C:/w/shop/src", true).is_some());
        assert_eq!(containment("C:/w/shop", "c:\\w\\shop", false), None, "case counts where the file system has it");
        assert!(containment("/home/a/shop", "/home/a/shop/x", false).is_some());
        assert!(containment("C:/", "C:/anything", true).is_some());
    }

    fn env(id: &str, worktrees: &[&str]) -> EnvironmentInfo {
        EnvironmentInfo {
            id: id.into(),
            name: id.into(),
            is_main: id == "main",
            source: EnvSource::Auto,
            status: EnvStatus::Stopped,
            members: worktrees
                .iter()
                .enumerate()
                .map(|(i, w)| MemberInfo { repo: format!("r{i}"), worktree: (!w.is_empty()).then(|| w.to_string()), branch: None, leftover: None, single_omitted: vec![], switching: false })
                .collect(),
            services: vec![],
            last_active_ms: 0,
        }
    }

    fn view(envs: Vec<EnvironmentInfo>, hidden: &[(&str, &str)]) -> EnvironmentsView {
        EnvironmentsView { environments: envs, hidden: hidden.iter().map(|(h, w)| HiddenEnv { id: h.to_string(), name: h.to_string(), worktrees: vec![w.to_string()] }).collect() }
    }

    #[test]
    fn the_cwd_selects_the_environment_of_the_deepest_worktree() {
        let shop = view(vec![env("main", &["C:/w/shop", "C:/w/shop-api"]), env("feat", &["C:/w/shop2", ""]), env("nested", &["C:/w/shop/.wt/n"])], &[]);
        let blog = view(vec![env("main", &["D:\\blog"])], &[]);
        let wts = worktrees(&[&shop, &blog]);
        assert_eq!(env_by_cwd(&wts, "C:/w/shop", true), CwdMatch::One(0, 0));
        assert_eq!(env_by_cwd(&wts, "C:\\w\\shop\\src", true), CwdMatch::One(0, 0));
        assert_eq!(env_by_cwd(&wts, "C:\\W\\SHOP2\\src", true), CwdMatch::One(0, 1), "shop2 is not inside shop");
        assert_eq!(env_by_cwd(&wts, "C:/w/shop-api/x", true), CwdMatch::One(0, 0));
        assert_eq!(env_by_cwd(&wts, "C:/w/shop/.wt/n/src", true), CwdMatch::One(0, 2), "the nested worktree is deeper");
        assert_eq!(env_by_cwd(&wts, "d:/blog/posts", true), CwdMatch::One(1, 0));
        assert_eq!(env_by_cwd(&wts, "C:/w", true), CwdMatch::None, "a parent of the worktrees is in none of them");
        assert_eq!(env_by_cwd(&wts, "E:/elsewhere", true), CwdMatch::None);
    }

    #[test]
    fn a_folder_of_a_hidden_environment_is_not_the_one_around_it() {
        let v = view(vec![env("main", &["C:/w/shop"]), env("twin", &["C:/w/shop"]), env("inner", &["C:/w/shop/.wt/old/deep"])], &[("old", "C:/w/shop/.wt/old"), ("side", "C:/w/shop_old"), ("same", "C:/w/shop")]);
        let wts = worktrees(&[&v]);
        assert_eq!(env_by_cwd(&wts, "C:/w/shop/.wt/old/src", true), CwdMatch::Hidden(0, 0), "nested in the main folder");
        assert_eq!(env_by_cwd(&wts, "C:/w/shop_old/src", true), CwdMatch::Hidden(0, 1));
        assert_eq!(env_by_cwd(&wts, "C:/w/shop/.wt/old/deep", true), CwdMatch::One(0, 2), "one that is shown, inside the hidden one");
        assert_eq!(env_by_cwd(&wts, "C:/w/shop/src", true), CwdMatch::Several(vec![(0, 0), (0, 1)]), "a directory shared by two environments");
    }

    #[test]
    fn another_spelling_of_a_folder_is_found_by_where_it_really_is() {
        let d = tempfile::tempdir().unwrap();
        let (real, link) = (d.path().join("real"), d.path().join("link"));
        std::fs::create_dir_all(real.join("src")).unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&link).arg(&real).output().unwrap().status.success());
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        for (added, cwd) in [(&real, &link), (&link, &real)] {
            let v = view(vec![env("main", &[&s(added)])], &[]);
            assert_eq!(env_by_cwd(&worktrees(&[&v]), &s(&cwd.join("src")), cfg!(windows)), CwdMatch::One(0, 0));
        }
        // the text decides when it says something
        let v = view(vec![env("a", &[&s(&link)]), env("b", &[&s(&real)])], &[]);
        assert_eq!(env_by_cwd(&worktrees(&[&v]), &s(&link), cfg!(windows)), CwdMatch::One(0, 0));
        assert_eq!(env_by_cwd(&worktrees(&[&v]), &s(&d.path().join("elsewhere")), cfg!(windows)), CwdMatch::None);
        // the project was added through the link; git names the worktree inside it by its real path
        let nested = real.join(".wt").join("login");
        std::fs::create_dir_all(nested.join("src")).unwrap();
        let v = view(vec![env("main", &[&s(&link)]), env("login", &[&s(&nested)])], &[]);
        for cwd in [link.join(".wt").join("login").join("src"), nested.clone()] {
            assert_eq!(env_by_cwd(&worktrees(&[&v]), &s(&cwd), cfg!(windows)), CwdMatch::One(0, 1), "{}", cwd.display());
        }
        assert_eq!(env_by_cwd(&worktrees(&[&v]), &s(&link.join("src")), cfg!(windows)), CwdMatch::One(0, 0));
        let v = view(vec![env("main", &[&s(&link)])], &[("old", &s(&nested))]);
        assert_eq!(env_by_cwd(&worktrees(&[&v]), &s(&link.join(".wt").join("login")), cfg!(windows)), CwdMatch::Hidden(0, 0));
        // a link inside a worktree to a folder that is a worktree of its own: the caller is in the one that has the link
        let other = d.path().join("other");
        std::fs::create_dir_all(&other).unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(real.join("shared")).arg(&other).output().unwrap().status.success());
        #[cfg(unix)]
        std::os::unix::fs::symlink(&other, real.join("shared")).unwrap();
        let v = view(vec![env("main", &[&s(&real)]), env("other", &[&s(&other)])], &[]);
        assert_eq!(env_by_cwd(&worktrees(&[&v]), &s(&real.join("shared")), cfg!(windows)), CwdMatch::One(0, 0));
    }
}
