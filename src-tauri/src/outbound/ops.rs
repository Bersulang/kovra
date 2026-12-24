//! The supervisor's side of the outbound links: one look at the system per tick for all services (the connection table,
//! the listeners, the process table), at the cadence of the external-process scan.

use super::{OutboundLink, PlanFacts};
use crate::envs;
use crate::events::{EnvsChanged, Event};
use crate::hints::{self, HardcodedTarget};
use crate::process::{conns, procs, scan};
use crate::supervisor::{now_ms, plan_sync, Supervisor};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How often the links are looked at while the window is in front, and while it is hidden or minimised (the same as the
/// external-process scan).
const TICK_VISIBLE: Duration = Duration::from_secs(3);
const TICK_HIDDEN: Duration = Duration::from_secs(15);
/// The plans (`git worktree list` per repository) and the config files are read at most this often.
const FACTS_TTL: Duration = Duration::from_secs(15);

/// What the supervisor keeps about the outbound links.
#[derive(Default)]
pub struct Outbound {
    /// The links of every service, by key.
    links: Mutex<HashMap<String, Vec<OutboundLink>>>,
    /// The facts of the projects' plans, by project id.
    plans: Mutex<HashMap<String, (Instant, PlanFacts)>>,
    /// The literal proxy targets of the services' config files, by key.
    hardcoded: Mutex<HashMap<String, (Instant, Vec<HardcodedTarget>)>>,
    /// The port of Kovra's local API (0: none).
    api_port: AtomicU16,
}

/// What one tick did.
#[derive(Debug, Clone, Default)]
pub struct TickReport {
    /// Services that were up.
    pub sources: usize,
    /// Established connections in the table.
    pub conns: usize,
    pub elapsed: Duration,
}

impl Supervisor {
    /// The port of Kovra's own local API: connections to it are not reported.
    pub fn set_api_port(&self, port: u16) {
        self.inner.outbound.api_port.store(port, Ordering::Relaxed);
    }

    /// The links of one service as of the last tick.
    pub fn outbound_of(&self, key: &str) -> Vec<OutboundLink> {
        self.inner.outbound.links.lock().unwrap().get(key).cloned().unwrap_or_default()
    }

    /// The services whose key begins with `prefix` are gone.
    pub(crate) fn outbound_forget(&self, prefix: &str) {
        self.inner.outbound.links.lock().unwrap().retain(|k, _| !k.starts_with(prefix));
        self.inner.outbound.hardcoded.lock().unwrap().retain(|k, _| !k.starts_with(prefix));
    }

    /// The facts of a project's plan, read again at most every [`FACTS_TTL`].
    fn plan_facts(&self, project_id: &str) -> Option<PlanFacts> {
        if let Some((at, f)) = self.inner.outbound.plans.lock().unwrap().get(project_id)
            && at.elapsed() < FACTS_TTL
        {
            return Some(f.clone());
        }
        let facts = {
            let lock = self.inner.plan_lock(project_id);
            let _g = lock.lock().unwrap();
            plan_sync(&self.inner, project_id).ok().map(|(_, _, plan)| PlanFacts::from_plan(project_id, &plan))
        };
        let mut g = self.inner.outbound.plans.lock().unwrap();
        match &facts {
            Some(f) => {
                g.insert(project_id.to_string(), (Instant::now(), f.clone()));
            }
            None => {
                g.remove(project_id);
            }
        }
        facts
    }

    /// The literal proxy targets of a service, read again at most every [`FACTS_TTL`].
    fn hardcoded_of(&self, key: &str, plans: &[PlanFacts]) -> Vec<HardcodedTarget> {
        if let Some((at, t)) = self.inner.outbound.hardcoded.lock().unwrap().get(key)
            && at.elapsed() < FACTS_TTL
        {
            return t.clone();
        }
        let found = plans.iter().find_map(|p| p.dirs.get(key)).map(|(worktree, cwd)| hints::hardcoded_targets(Path::new(worktree), cwd)).unwrap_or_default();
        self.inner.outbound.hardcoded.lock().unwrap().insert(key.to_string(), (Instant::now(), found.clone()));
        found
    }

    /// The process trees of the services that are up: everything below each one's shell now, and what ran below it during
    /// the run and is still the same process (a child whose parent has gone is still part of the service).
    fn service_trees(&self, table: &[procs::ProcInfo]) -> Vec<(String, Vec<u32>)> {
        let alive: HashSet<u32> = table.iter().map(|p| p.pid).collect();
        let mut out = vec![];
        for e in self.all_entries() {
            if !e.status().is_active() {
                continue;
            }
            let shell = e.term_id().and_then(|t| self.inner.terms.info(&t)).and_then(|i| i.pid);
            let mut pids: Vec<u32> = shell.map(|s| procs::descendants(s, table, &procs::start_time)).unwrap_or_default().into_iter().map(|p| p.pid).collect();
            let known = e.sh.lock().unwrap().known.clone();
            for k in known {
                if !pids.contains(&k.pid) && alive.contains(&k.pid) && procs::is_same(&k) {
                    pids.push(k.pid);
                }
            }
            if !pids.is_empty() {
                out.push((e.key.clone(), pids));
            }
        }
        out
    }

    /// One look at the system: the links of every service that is up. Tells the window about the projects whose links
    /// changed (when they were last seen does not count). Blocking.
    pub fn outbound_tick(&self) -> TickReport {
        let started = Instant::now();
        // the process table only while a service is up
        let up = self.all_entries().iter().any(|e| e.status().is_active());
        let table = if up { procs::snapshot() } else { vec![] };
        let trees = self.service_trees(&table);
        let now = now_ms();
        let mut report = TickReport { sources: trees.len(), ..Default::default() };
        let fresh = if trees.is_empty() {
            HashMap::new()
        } else {
            let conns = conns::connections();
            report.conns = conns.len();
            let listeners = scan::listeners();
            let names: HashMap<u32, String> = table.iter().map(|p| (p.pid, p.name.clone())).collect();
            let mut projects: Vec<&str> = trees.iter().filter_map(|(k, _)| envs::parse_key(k).map(|(p, _, _)| p)).collect();
            projects.sort_unstable();
            projects.dedup();
            let plans: Vec<PlanFacts> = projects.iter().filter_map(|p| self.plan_facts(p)).collect();
            let api = self.inner.outbound.api_port.load(Ordering::Relaxed);
            let ignore_ports: Vec<u16> = if api == 0 { vec![] } else { vec![api] };
            let mut fresh = super::observe(&super::Input {
                trees: &trees,
                conns: &conns,
                listeners: &listeners,
                names: &names,
                plans: &plans,
                ignore_ports: &ignore_ports,
                ignore_pids: &[std::process::id()],
                now_ms: now,
            });
            for (key, links) in fresh.iter_mut() {
                let targets = self.hardcoded_of(key, &plans);
                super::attach_hardcoded(links, &targets);
            }
            fresh
        };
        let active: HashSet<&str> = trees.iter().map(|(k, _)| k.as_str()).collect();
        let changed: Vec<String> = {
            let mut g = self.inner.outbound.links.lock().unwrap();
            let next = super::merge(&g, fresh, &active, now);
            let mut projects: Vec<String> = super::changed_keys(&g, &next).into_iter().filter_map(|k| envs::parse_key(k).map(|(p, _, _)| p.to_string())).collect();
            projects.sort_unstable();
            projects.dedup();
            *g = next;
            projects
        };
        for project_id in changed {
            self.inner.sink.emit(Event::EnvsChanged(EnvsChanged { project_id }));
        }
        report.elapsed = started.elapsed();
        report
    }

    /// Look at the links every few seconds (more rarely while `visible` says the window is hidden or minimised), for as long
    /// as Kovra runs.
    pub fn start_outbound_monitor(&self, visible: impl Fn() -> bool + Send + Sync + 'static) {
        let me = self.clone();
        self.inner.handle.spawn(async move {
            loop {
                let m = me.clone();
                let _ = tokio::task::spawn_blocking(move || m.outbound_tick()).await;
                tokio::time::sleep(if visible() { TICK_VISIBLE } else { TICK_HIDDEN }).await;
            }
        });
    }
}
