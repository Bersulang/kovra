//! Which project, environment and service a request means: pure functions over what the store and the supervisor list,
//! so that every rule of the contract (`cli/PROTOCOL.md`, *Scope*) is tested without a running app.

use crate::paths::norm_path_with;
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

/// The service `query` names among `(repo, service)` pairs: `repo/service`, the service name if only one service has it,
/// the repo name if that repo has only one service; the same three again case-insensitively. A step that hits several
/// moves on to the next one; when no step hits exactly one, the first step with several gives `ambiguous`.
pub fn pick_service(services: &[(String, String)], query: &str) -> Result<usize, Miss> {
    let all = || services.iter().map(|(r, s)| format!("{r}/{s}")).collect::<Vec<_>>();
    let mut several: Option<Vec<usize>> = None;
    for ci in [false, true] {
        let eq = |a: &str, b: &str| if ci { lower(a) == lower(b) } else { a == b };
        let steps: [Box<dyn Fn(&(String, String)) -> bool>; 3] = [
            Box::new(|(r, s)| eq(&format!("{r}/{s}"), query)),
            Box::new(|(_, s)| eq(s, query)),
            Box::new(|(r, _)| eq(r, query)),
        ];
        for step in &steps {
            let hits: Vec<usize> = services.iter().enumerate().filter(|(_, p)| step(p)).map(|(i, _)| i).collect();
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

/// A member worktree of an environment: `project` and `env` index the views it was taken from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Worktree {
    pub project: usize,
    pub env: usize,
    pub path: String,
}

/// Every member worktree of the listed environments, one view per project. Hidden environments are left out.
pub fn worktrees(views: &[&EnvironmentsView]) -> Vec<Worktree> {
    let mut out = vec![];
    for (p, v) in views.iter().enumerate() {
        for (e, env) in v.environments.iter().enumerate() {
            if v.hidden.iter().any(|h| h.id == env.id) {
                continue;
            }
            for path in env.members.iter().filter_map(|m| m.worktree.clone()) {
                out.push(Worktree { project: p, env: e, path });
            }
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
}

/// The environment whose member worktree contains `cwd`; with nested worktrees the deepest one.
pub fn env_by_cwd(worktrees: &[Worktree], cwd: &str, case_insensitive: bool) -> CwdMatch {
    let mut best: Option<usize> = None;
    let mut hits: Vec<(usize, usize)> = vec![];
    for w in worktrees {
        let Some(depth) = containment(&w.path, cwd, case_insensitive) else { continue };
        match best {
            Some(b) if depth < b => continue,
            Some(b) if depth == b => {}
            _ => {
                best = Some(depth);
                hits.clear();
            }
        }
        if !hits.contains(&(w.project, w.env)) {
            hits.push((w.project, w.env));
        }
    }
    match hits.as_slice() {
        [] => CwdMatch::None,
        [(p, e)] => CwdMatch::One(*p, *e),
        _ => CwdMatch::Several(hits),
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
                .map(|(i, w)| MemberInfo { repo: format!("r{i}"), worktree: (!w.is_empty()).then(|| w.to_string()), branch: None, single_omitted: vec![], switching: false })
                .collect(),
            services: vec![],
            last_active_ms: 0,
        }
    }

    fn view(envs: Vec<EnvironmentInfo>, hidden: &[&str]) -> EnvironmentsView {
        EnvironmentsView { environments: envs, hidden: hidden.iter().map(|h| HiddenEnv { id: h.to_string(), name: h.to_string() }).collect() }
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
    fn hidden_environments_never_match_and_a_shared_directory_is_ambiguous() {
        let v = view(vec![env("main", &["C:/w/shop"]), env("old", &["C:/w/shop_old"]), env("twin", &["C:/w/shop"])], &["old"]);
        let wts = worktrees(&[&v]);
        assert_eq!(env_by_cwd(&wts, "C:/w/shop_old/src", true), CwdMatch::None);
        assert_eq!(env_by_cwd(&wts, "C:/w/shop/src", true), CwdMatch::Several(vec![(0, 0), (0, 2)]));
    }
}
