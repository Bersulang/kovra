//! Where each service's requests actually go: the established loopback connections of a service's processes, matched with
//! the listeners on the other end. A connection that reaches another environment's instance of a service that the source
//! environment runs itself is marked (`wrong_env`): a dev-server proxy written as a literal points at the wrong backend.
//!
//! Pure: what the system shows is read by the supervisor (`ops`) and handed in.

pub mod ops;

use crate::envs::{self, ProjectPlan};
use crate::hints::HardcodedTarget;
use crate::process::conns::Conn;
use crate::process::scan::Listen;
use serde::Serialize;
use std::collections::{HashMap, HashSet};

/// A link is kept this long after it was last seen (keep-alive connections come and go).
pub const KEEP_MS: u64 = 60_000;

/// A process that is not a Kovra service.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExtTarget {
    pub pid: u32,
    pub name: String,
}

/// A port on this machine that a service sends requests to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OutboundLink {
    pub port: u16,
    /// Key of the Kovra service listening there; `None` for an external process.
    pub target_key: Option<String>,
    /// `repo/service` of that service.
    pub target: Option<String>,
    /// Environment id of that service.
    pub target_env: Option<String>,
    pub target_env_name: Option<String>,
    /// The external process listening there, when it is not a Kovra service.
    pub external: Option<ExtTarget>,
    pub last_seen_ms: u64,
    /// The source's environment runs its own instance of `target`, and this goes to another environment's instance.
    pub wrong_env: bool,
    /// The source's environment does not have `target`, so it uses the main environment's (Kovra's "borrowed" case): normal.
    pub borrowed: bool,
    /// A literal proxy target in the source's config files that points at this port (`hints::hardcoded_targets`).
    pub hardcoded: Option<HardcodedTarget>,
}

/// What the rules need from one environment of a plan.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EnvFacts {
    pub id: String,
    pub name: String,
    pub is_main: bool,
    /// `repo/service` of the environment's own services.
    pub services: Vec<String>,
}

/// What the rules need from a project's plan.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PlanFacts {
    pub project_id: String,
    pub envs: Vec<EnvFacts>,
    /// Worktree and working directory of every service, by key (where its config files are).
    pub dirs: HashMap<String, (String, String)>,
}

impl PlanFacts {
    pub fn from_plan(project_id: &str, plan: &ProjectPlan) -> Self {
        PlanFacts {
            project_id: project_id.to_string(),
            envs: plan
                .envs
                .iter()
                .map(|e| EnvFacts { id: e.id.clone(), name: e.name.clone(), is_main: e.is_main, services: e.services.iter().map(|s| s.short()).collect() })
                .collect(),
            dirs: plan.envs.iter().flat_map(|e| e.services.iter().map(|s| (s.key.clone(), (s.worktree.clone(), s.def.cwd.clone())))).collect(),
        }
    }

    fn env(&self, id: &str) -> Option<&EnvFacts> {
        self.envs.iter().find(|e| e.id == id)
    }
}

/// One look at the system.
pub struct Input<'a> {
    /// The Kovra-run services that are up: key, and the pids of their process tree.
    pub trees: &'a [(String, Vec<u32>)],
    pub conns: &'a [Conn],
    pub listeners: &'a [Listen],
    /// Names of the processes, for the external targets.
    pub names: &'a HashMap<u32, String>,
    pub plans: &'a [PlanFacts],
    /// Ports that are never reported (Kovra's own local API).
    pub ignore_ports: &'a [u16],
    /// Processes that are never reported as targets (Kovra itself).
    pub ignore_pids: &'a [u32],
    pub now_ms: u64,
}

/// The links of every source service as seen now (sources without any are left out), each sorted by port.
pub fn observe(input: &Input) -> HashMap<String, Vec<OutboundLink>> {
    let owner: HashMap<u32, &str> = input.trees.iter().flat_map(|(k, pids)| pids.iter().map(move |p| (*p, k.as_str()))).collect();
    let mut by_port: HashMap<u16, Vec<u32>> = HashMap::new();
    for l in input.listeners {
        by_port.entry(l.port).or_default().push(l.pid);
    }
    let mut out: HashMap<String, Vec<OutboundLink>> = HashMap::new();
    for (key, pids) in input.trees {
        let tree: HashSet<u32> = pids.iter().copied().collect();
        let own_ports: HashSet<u16> = input.listeners.iter().filter(|l| tree.contains(&l.pid)).map(|l| l.port).collect();
        let mut links: Vec<OutboundLink> = vec![];
        for c in input.conns.iter().filter(|c| tree.contains(&c.pid) && c.remote_loopback) {
            // inbound (a browser, the HMR socket): the connection's own end is one of the service's listening ports
            if own_ports.contains(&c.local_port) || input.ignore_ports.contains(&c.remote_port) || links.iter().any(|l| l.port == c.remote_port) {
                continue;
            }
            let holders: Vec<u32> = by_port.get(&c.remote_port).map(|v| v.iter().copied().filter(|p| !tree.contains(p)).collect()).unwrap_or_default();
            // a Kovra service before any other process that listens on the same port
            let Some(holder) = holders.iter().copied().find(|p| owner.contains_key(p)).or_else(|| holders.first().copied()) else { continue };
            if input.ignore_pids.contains(&holder) {
                continue;
            }
            links.push(link_to(key, c.remote_port, holder, &owner, input));
        }
        if !links.is_empty() {
            links.sort_by_key(|l| l.port);
            out.insert(key.clone(), links);
        }
    }
    out
}

fn link_to(source: &str, port: u16, holder: u32, owner: &HashMap<u32, &str>, input: &Input) -> OutboundLink {
    let mut link = OutboundLink {
        port,
        target_key: None,
        target: None,
        target_env: None,
        target_env_name: None,
        external: None,
        last_seen_ms: input.now_ms,
        wrong_env: false,
        borrowed: false,
        hardcoded: None,
    };
    let Some(tkey) = owner.get(&holder) else {
        link.external = Some(ExtTarget { pid: holder, name: input.names.get(&holder).cloned().unwrap_or_default() });
        return link;
    };
    link.target_key = Some(tkey.to_string());
    let Some((tproject, tenv, tshort)) = envs::parse_key(tkey) else { return link };
    link.target = Some(tshort.to_string());
    link.target_env = Some(tenv.to_string());
    let tplan = input.plans.iter().find(|p| p.project_id == tproject);
    let tfacts = tplan.and_then(|p| p.env(tenv));
    link.target_env_name = Some(tfacts.map(|e| e.name.clone()).unwrap_or_else(|| tenv.to_string()));
    // the rules compare environments of one project
    if let Some((sproject, senv, _)) = envs::parse_key(source)
        && sproject == tproject
        && senv != tenv
        && let Some(sfacts) = tplan.and_then(|p| p.env(senv))
    {
        let has_own = sfacts.services.iter().any(|s| s == tshort);
        link.wrong_env = has_own;
        link.borrowed = !has_own && tfacts.is_some_and(|e| e.is_main);
    }
    link
}

/// The links after this look: what was seen now, plus what was seen during the last [`KEEP_MS`] and not now. Services
/// that are no longer up (`active`) lose theirs.
pub fn merge(prev: &HashMap<String, Vec<OutboundLink>>, fresh: HashMap<String, Vec<OutboundLink>>, active: &HashSet<&str>, now_ms: u64) -> HashMap<String, Vec<OutboundLink>> {
    let mut out = fresh;
    for (key, old) in prev.iter().filter(|(k, _)| active.contains(k.as_str())) {
        let cur = out.entry(key.clone()).or_default();
        for l in old {
            if now_ms.saturating_sub(l.last_seen_ms) < KEEP_MS && !cur.iter().any(|c| c.port == l.port) {
                cur.push(l.clone());
            }
        }
        cur.sort_by_key(|l| l.port);
    }
    out.retain(|_, v| !v.is_empty());
    out
}

/// Attach the literal proxy target that points at each link's port.
pub fn attach_hardcoded(links: &mut [OutboundLink], targets: &[HardcodedTarget]) {
    for l in links {
        l.hardcoded = targets.iter().find(|t| t.port == l.port).cloned();
    }
}

/// Whether two sets of links differ in anything but when they were last seen.
pub fn same_links(a: &[OutboundLink], b: &[OutboundLink]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| OutboundLink { last_seen_ms: 0, ..x.clone() } == OutboundLink { last_seen_ms: 0, ..y.clone() })
}

/// The keys whose links changed between two states (ignoring `last_seen_ms`).
pub fn changed_keys<'a>(prev: &'a HashMap<String, Vec<OutboundLink>>, next: &'a HashMap<String, Vec<OutboundLink>>) -> Vec<&'a str> {
    let mut keys: Vec<&str> = prev.keys().chain(next.keys()).map(String::as_str).collect();
    keys.sort_unstable();
    keys.dedup();
    keys.retain(|k| !same_links(prev.get(*k).map(Vec::as_slice).unwrap_or(&[]), next.get(*k).map(Vec::as_slice).unwrap_or(&[])));
    keys
}

#[cfg(test)]
mod tests {
    use super::*;

    const FE_DEV: &str = "p::dev::frontend/web";
    const BE_DEV: &str = "p::dev::backend/api";
    const FE_TEST: &str = "p::test::frontend/web";
    const BE_TEST: &str = "p::test::backend/api";
    const BE_MAIN: &str = "p::main::backend/api";
    const FE_A: &str = "p::a::frontend/web";
    const FE_B: &str = "p::b::frontend/web";

    fn env(id: &str, name: &str, main: bool, services: &[&str]) -> EnvFacts {
        EnvFacts { id: id.into(), name: name.into(), is_main: main, services: services.iter().map(|s| s.to_string()).collect() }
    }

    /// main (backend + frontend), dev and test (each with its own backend and frontend), a and b (a frontend only).
    fn plans() -> Vec<PlanFacts> {
        let both = ["frontend/web", "backend/api"];
        vec![PlanFacts {
            project_id: "p".into(),
            envs: vec![
                env("main", "主环境", true, &both),
                env("dev", "dev", false, &both),
                env("test", "test", false, &both),
                env("a", "a", false, &["frontend/web"]),
                env("b", "b", false, &["frontend/web"]),
            ],
            dirs: HashMap::new(),
        }]
    }

    fn conn(pid: u32, local: u16, remote: u16) -> Conn {
        Conn { pid, local_port: local, remote_port: remote, remote_loopback: true }
    }

    fn listen(pid: u32, port: u16) -> Listen {
        Listen { pid, port }
    }

    struct Case {
        trees: Vec<(String, Vec<u32>)>,
        conns: Vec<Conn>,
        listeners: Vec<Listen>,
        names: HashMap<u32, String>,
        ignore_ports: Vec<u16>,
    }

    impl Case {
        fn new(trees: &[(&str, &[u32])]) -> Self {
            Case {
                trees: trees.iter().map(|(k, p)| (k.to_string(), p.to_vec())).collect(),
                conns: vec![],
                listeners: vec![],
                names: HashMap::new(),
                ignore_ports: vec![],
            }
        }
        fn run(&self, now: u64) -> HashMap<String, Vec<OutboundLink>> {
            let plans = plans();
            observe(&Input {
                trees: &self.trees,
                conns: &self.conns,
                listeners: &self.listeners,
                names: &self.names,
                plans: &plans,
                ignore_ports: &self.ignore_ports,
                ignore_pids: &[1],
                now_ms: now,
            })
        }
    }

    /// dev: backend 10 (:8101), frontend 20 (:5173). test: backend 30 (:8111), frontend 40 + its child 41 (:5183).
    fn two_envs() -> Case {
        let mut c = Case::new(&[(BE_DEV, &[10]), (FE_DEV, &[20]), (BE_TEST, &[30]), (FE_TEST, &[40, 41])]);
        c.listeners = vec![listen(10, 8101), listen(20, 5173), listen(30, 8111), listen(41, 5183)];
        c
    }

    #[test]
    fn a_request_to_the_own_environments_backend_is_normal() {
        let mut c = two_envs();
        c.conns = vec![conn(20, 50001, 8101), conn(10, 8101, 50001)];
        let got = c.run(1000);
        let l = &got[FE_DEV];
        assert_eq!(l.len(), 1);
        assert_eq!(l[0].port, 8101);
        assert_eq!(l[0].target_key.as_deref(), Some(BE_DEV));
        assert_eq!(l[0].target.as_deref(), Some("backend/api"));
        assert_eq!((l[0].target_env.as_deref(), l[0].target_env_name.as_deref()), (Some("dev"), Some("dev")));
        assert_eq!((l[0].wrong_env, l[0].borrowed, l[0].last_seen_ms), (false, false, 1000));
        assert!(l[0].external.is_none());
        // the backend's end of the same connection is inbound
        assert!(!got.contains_key(BE_DEV));
    }

    #[test]
    fn a_request_to_another_environments_backend_is_wrong_when_the_environment_has_its_own() {
        let mut c = two_envs();
        // test's frontend (its child process) talks to dev's backend
        c.conns = vec![conn(41, 50002, 8101), conn(10, 8101, 50002)];
        let l = &c.run(1000)[FE_TEST];
        assert_eq!(l[0].target_key.as_deref(), Some(BE_DEV));
        assert_eq!(l[0].target_env.as_deref(), Some("dev"));
        assert!(l[0].wrong_env);
        assert!(!l[0].borrowed);
    }

    #[test]
    fn a_request_to_the_main_backend_from_an_environment_without_one_is_borrowed() {
        let mut c = Case::new(&[(BE_MAIN, &[10]), (FE_A, &[20])]);
        c.listeners = vec![listen(10, 8001), listen(20, 5200)];
        c.conns = vec![conn(20, 50003, 8001)];
        let l = &c.run(5)[FE_A];
        assert_eq!(l[0].target_env_name.as_deref(), Some("主环境"));
        assert!(l[0].borrowed);
        assert!(!l[0].wrong_env);
    }

    #[test]
    fn two_environments_share_one_main_backend() {
        let mut c = Case::new(&[(BE_MAIN, &[10]), (FE_A, &[20]), (FE_B, &[30])]);
        c.listeners = vec![listen(10, 8001), listen(20, 5200), listen(30, 5210)];
        c.conns = vec![conn(20, 50003, 8001), conn(30, 50004, 8001), conn(10, 8001, 50003), conn(10, 8001, 50004)];
        let got = c.run(5);
        for k in [FE_A, FE_B] {
            assert_eq!(got[k].len(), 1, "{k}");
            assert_eq!(got[k][0].target_key.as_deref(), Some(BE_MAIN));
            assert!(got[k][0].borrowed && !got[k][0].wrong_env, "{k}");
        }
        assert!(!got.contains_key(BE_MAIN));
    }

    #[test]
    fn a_process_that_is_no_kovra_service_is_an_external_target() {
        let mut c = two_envs();
        c.listeners.push(listen(88, 5432));
        c.names.insert(88, "postgres.exe".into());
        c.conns = vec![conn(10, 50010, 5432), conn(88, 5432, 50010)];
        let l = &c.run(1)[BE_DEV];
        assert_eq!(l[0].port, 5432);
        assert_eq!(l[0].external, Some(ExtTarget { pid: 88, name: "postgres.exe".into() }));
        assert!(l[0].target_key.is_none() && l[0].target.is_none() && l[0].target_env.is_none());
        assert!(!l[0].wrong_env && !l[0].borrowed);
    }

    #[test]
    fn inbound_connections_and_ports_nobody_listens_on_are_not_outbound() {
        let mut c = two_envs();
        // the browser (pid 99) on dev's frontend: the frontend's end has its own port as local port
        c.listeners.push(listen(99, 9222));
        c.conns = vec![conn(20, 5173, 9222), conn(99, 9222, 5173), conn(20, 50020, 443)];
        // a non-loopback connection is never outbound here
        c.conns.push(Conn { pid: 20, local_port: 50021, remote_port: 8111, remote_loopback: false });
        assert!(c.run(1).is_empty(), "{:?}", c.run(1));
    }

    #[test]
    fn connections_to_the_own_tree_are_not_outbound() {
        let mut c = two_envs();
        // test's frontend: the parent (40) talks to its own child's port (41 listens on 5183)
        c.conns = vec![conn(40, 50030, 5183), conn(41, 5183, 50030)];
        assert!(c.run(1).is_empty());
    }

    #[test]
    fn the_local_api_and_kovra_itself_are_ignored() {
        let mut c = two_envs();
        c.listeners.extend([listen(1, 47000), listen(1, 47001)]);
        c.ignore_ports = vec![47000];
        c.conns = vec![conn(20, 50040, 47000), conn(20, 50041, 47001)];
        assert!(c.run(1).is_empty());
    }

    #[test]
    fn a_kovra_service_wins_over_another_listener_on_the_same_port() {
        let mut c = two_envs();
        c.listeners.insert(0, listen(77, 8101));
        c.conns = vec![conn(20, 50050, 8101)];
        assert_eq!(c.run(1)[FE_DEV][0].target_key.as_deref(), Some(BE_DEV));
    }

    #[test]
    fn links_expire_60_seconds_after_they_were_last_seen_and_repeats_merge() {
        let mut c = two_envs();
        c.conns = vec![conn(20, 50001, 8101), conn(20, 50002, 8101)];
        let first = c.run(1_000);
        assert_eq!(first[FE_DEV].len(), 1, "two connections to one port are one link");
        let active: HashSet<&str> = [FE_DEV, BE_DEV].into_iter().collect();
        let s1 = merge(&HashMap::new(), first, &active, 1_000);
        // not seen for a while: kept
        let s2 = merge(&s1, HashMap::new(), &active, 60_999);
        assert_eq!(s2[FE_DEV][0].last_seen_ms, 1_000);
        assert!(changed_keys(&s1, &s2).is_empty());
        // seen again: the time moves, nothing else changes
        let s3 = merge(&s2, c.run(30_000), &active, 30_000);
        assert_eq!(s3[FE_DEV][0].last_seen_ms, 30_000);
        assert!(changed_keys(&s2, &s3).is_empty(), "last_seen_ms alone is no change");
        // 60 s after the last sighting: gone
        let s4 = merge(&s3, HashMap::new(), &active, 90_000);
        assert!(s4.is_empty());
        assert_eq!(changed_keys(&s3, &s4), vec![FE_DEV]);
        // a service that stopped loses its links at once
        let s5 = merge(&s3, HashMap::new(), &HashSet::new(), 30_001);
        assert!(s5.is_empty());
        // a new link next to a kept one: both, by port
        let mut c2 = two_envs();
        c2.listeners.push(listen(88, 5432));
        c2.conns = vec![conn(20, 50060, 5432)];
        let s6 = merge(&s3, c2.run(40_000), &active, 40_000);
        assert_eq!(s6[FE_DEV].iter().map(|l| l.port).collect::<Vec<_>>(), vec![5432, 8101]);
        assert_eq!(changed_keys(&s3, &s6), vec![FE_DEV]);
    }

    #[test]
    fn a_literal_proxy_target_is_attached_to_the_link_on_its_port() {
        let mut c = two_envs();
        c.conns = vec![conn(41, 50002, 8101)];
        let mut got = c.run(1);
        let t = HardcodedTarget { file: "vite.config.ts".into(), line: 12, url: "http://localhost:8101".into(), port: 8101 };
        let links = got.get_mut(FE_TEST).unwrap();
        attach_hardcoded(links, &[HardcodedTarget { port: 9999, ..t.clone() }, t.clone()]);
        assert_eq!(links[0].hardcoded, Some(t));
    }
}
