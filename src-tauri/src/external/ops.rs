//! The supervisor's side of external processes: the scan loop, the `external` state of a service, a start that an external
//! process blocks, ending processes and taking a service over.

use super::detect::{DirCtx, ProjectCtx, SvcCtx};
use super::{ExtRef, ExternalBlock, ExternalChoice, ExternalProc, KillItem, PortHolder, StartServiceResult};
use crate::envs::{self, ProjectPlan};
use crate::events::{EnvsChanged, Event};
use crate::model::Project;
use crate::paths::norm_path;
use crate::process::ready;
use crate::supervisor::{plan_sync, StartEnvResult, Supervisor};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

/// How often the scan runs while the window is in front, and while it is hidden or minimised.
const SCAN_VISIBLE: Duration = Duration::from_secs(3);
const SCAN_HIDDEN: Duration = Duration::from_secs(15);
/// The directories and ports of the projects are looked up (`git worktree list` per repository) at most this often.
const CONTEXT_TTL: Duration = Duration::from_secs(15);
/// How long a port may take to come free after its process was ended.
const PORT_FREE_WAIT: Duration = Duration::from_secs(5);

/// What the rules need to know about a project, from its plan: the repositories' main directories and the environments'
/// worktrees, and the port of every service of every environment.
pub fn ctx_from_plan(project: &Project, plan: &ProjectPlan) -> ProjectCtx {
    let mut dirs: Vec<DirCtx> = project.repos.iter().map(|r| DirCtx { repo: r.name.clone(), path: r.path.clone(), worktree: None }).collect();
    let mut seen: HashSet<String> = dirs.iter().map(|d| norm_path(&d.path)).collect();
    let mut services = vec![];
    for e in &plan.envs {
        for m in &e.members {
            if let Some(w) = &m.worktree
                && seen.insert(norm_path(w))
            {
                dirs.push(DirCtx { repo: m.repo.clone(), path: w.clone(), worktree: Some(e.name.clone()) });
            }
        }
        for s in &e.services {
            if let Some(port) = s.port {
                services.push(SvcCtx { key: s.key.clone(), env: e.id.clone(), env_name: e.name.clone(), repo: s.repo.clone(), service: s.short(), port });
            }
        }
    }
    ProjectCtx { id: project.id.clone(), dirs, services }
}

/// The parts of a listed process that a change of the list is judged by: what its memory does all the time does not count.
type Shape<'a> = (u32, u64, &'a [u16], bool, Vec<&'a str>, Vec<u32>, &'a str);

fn shape(p: &ExternalProc) -> Shape<'_> {
    (p.pid, p.created_at, &p.ports, p.ghost, p.services.iter().map(|s| s.key.as_str()).collect(), p.tree.iter().map(|t| t.pid).collect(), &p.source)
}

fn same_list(a: &[ExternalProc], b: &[ExternalProc]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| shape(x) == shape(y) && x.cmdline == y.cmdline && x.appeared == y.appeared)
}

/// Keys of the services that a list holds, with the process that holds each.
fn held(items: &[ExternalProc]) -> HashMap<&str, u32> {
    items.iter().flat_map(|p| p.services.iter().map(move |s| (s.key.as_str(), p.pid))).collect()
}

/// What `take_over` did.
#[derive(Debug, Clone, Serialize)]
pub struct TakeOverResult {
    /// The processes that were ended.
    pub ended: Vec<KillItem>,
}

/// Does this process stand in the way of `short` on `port`? Also when it is another copy of the service (one with a port of its own cannot be).
fn holds(p: &ExternalProc, short: &str, port: Option<u16>) -> bool {
    p.services.iter().any(|s| s.service == short && Some(s.port) == port)
}

impl Supervisor {
    /// The processes that are Kovra's own: it, the shells of its terminals (everything below them is theirs), and whatever is in
    /// a terminal's job although the process tree has lost it (Git Bash: a script runs in a new process whose parent has ended).
    fn own_roots(&self) -> Vec<u32> {
        std::iter::once(std::process::id())
            .chain(self.inner.terms.list().into_iter().filter_map(|t| t.pid))
            .chain(self.inner.terms.job_pids())
            .collect()
    }

    /// Directories and service ports of every project, looked up at most every [`CONTEXT_TTL`].
    fn contexts(&self) -> Vec<ProjectCtx> {
        {
            let g = self.inner.ext_contexts.lock().unwrap();
            if let Some((at, ctx)) = g.as_ref()
                && at.elapsed() < CONTEXT_TTL
            {
                return ctx.clone();
            }
        }
        let projects = self.store().list_projects().unwrap_or_default();
        let ctx: Vec<ProjectCtx> = projects
            .iter()
            .map(|p| {
                let lock = self.inner.plan_lock(&p.id);
                let _g = lock.lock().unwrap();
                match plan_sync(&self.inner, &p.id) {
                    Ok((project, _, plan)) => ctx_from_plan(&project, &plan),
                    // a project whose repositories cannot be read still has its directories
                    Err(_) => ProjectCtx { id: p.id.clone(), dirs: p.repos.iter().map(|r| DirCtx { repo: r.name.clone(), path: r.path.clone(), worktree: None }).collect(), services: vec![] },
                }
            })
            .collect();
        *self.inner.ext_contexts.lock().unwrap() = Some((Instant::now(), ctx.clone()));
        ctx
    }

    /// The projects' contexts with one of them replaced by a fresher one.
    fn contexts_with(&self, fresh: ProjectCtx) -> Vec<ProjectCtx> {
        let mut all = self.contexts();
        match all.iter_mut().find(|c| c.id == fresh.id) {
            Some(c) => *c = fresh,
            None => all.push(fresh),
        }
        all
    }

    /// A scan now, in the order the loop would do it. Updates what `kill` accepts.
    async fn scan_with(&self, fresh: Option<ProjectCtx>) -> Result<Vec<ExternalProc>, String> {
        let me = self.clone();
        tokio::task::spawn_blocking(move || {
            let ctx = match fresh {
                Some(f) => me.contexts_with(f),
                None => me.contexts(),
            };
            me.inner.ext.scan(&ctx, &me.own_roots())
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))
    }

    /// Tell the window what changed since the last time (`force`: in any case), and which projects' services are now (or were)
    /// held by an external process, so that their rows are read again.
    fn publish_external(&self, items: Vec<ExternalProc>, force: bool) {
        let mut prev_opt = self.inner.ext_published.lock().unwrap();
        let prev = prev_opt.as_deref().unwrap_or(&[]);
        if !force && prev_opt.is_some() && same_list(prev, &items) {
            return;
        }
        let (was, now) = (held(prev), held(&items));
        if was != now {
            let mut projects: Vec<&str> = prev.iter().chain(items.iter()).filter(|p| !p.services.is_empty()).map(|p| p.project_id.as_str()).collect();
            projects.sort_unstable();
            projects.dedup();
            for id in projects {
                self.inner.sink.emit(Event::EnvsChanged(EnvsChanged { project_id: id.to_string() }));
            }
        }
        self.inner.sink.emit(Event::ExternalChanged(super::ExternalList { items: items.clone() }));
        *prev_opt = Some(items);
    }

    /// Scan every few seconds (more rarely while `visible` says the window is hidden or minimised), for as long as Kovra runs.
    pub fn start_external_monitor(&self, visible: impl Fn() -> bool + Send + Sync + 'static) {
        let me = self.clone();
        self.inner.handle.spawn(async move {
            loop {
                if let Ok(items) = me.scan_with(None).await {
                    me.publish_external(items, false);
                }
                let wait = if visible() { SCAN_VISIBLE } else { SCAN_HIDDEN };
                tokio::select! {
                    _ = tokio::time::sleep(wait) => {}
                    _ = me.inner.ext_wake.notified() => {}
                }
            }
        });
    }

    /// The list as of the last scan (a scan first when there was none).
    pub async fn list_external(&self) -> Result<Vec<ExternalProc>, String> {
        if let Some(last) = self.inner.ext_published.lock().unwrap().clone() {
            return Ok(last);
        }
        let items = self.scan_with(None).await?;
        self.publish_external(items.clone(), false);
        Ok(items)
    }

    /// Scan now and send the result to the window ("刷新").
    pub async fn refresh_external(&self) -> Result<Vec<ExternalProc>, String> {
        let items = self.scan_with(None).await?;
        self.publish_external(items.clone(), true);
        Ok(items)
    }

    /// The external process of every service that one holds, for the rows of the environments.
    pub(crate) fn external_refs(&self) -> HashMap<String, ExtRef> {
        self.inner.ext.last().iter().flat_map(|p| p.services.iter().map(move |s| (s.key.clone(), ExtRef::from(p)))).collect()
    }

    /// Who listens on `port` (for "按端口查找").
    pub async fn lookup_port(&self, port: u16) -> Result<Option<PortHolder>, String> {
        let me = self.clone();
        tokio::task::spawn_blocking(move || me.inner.ext.lookup_port(port, &me.own_roots())).await.map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))
    }

    /// End a listed process and everything below it. One item per process, the failures with their reason.
    pub async fn kill_external(&self, pid: u32, created_at: u64) -> Result<Vec<KillItem>, String> {
        let me = self.clone();
        let done = tokio::task::spawn_blocking(move || me.inner.ext.kill(pid, created_at)).await.map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))??;
        self.inner.ext_wake.notify_one();
        Ok(done)
    }

    /// The services among `keys` whose port a listed external process holds right now (a fresh look, not the last scan).
    pub(crate) async fn external_blocks(&self, project: &Project, plan: &ProjectPlan, keys: &[String]) -> Result<Vec<ExternalBlock>, String> {
        let wanted: Vec<(String, String, u16)> = keys
            .iter()
            .filter(|k| !self.key_is_active(k))
            .filter_map(|k| plan.owner_of(k).and_then(|(_, s)| s.port.map(|p| (k.clone(), s.short(), p))))
            .collect();
        if wanted.is_empty() {
            return Ok(vec![]);
        }
        let items = self.scan_with(Some(ctx_from_plan(project, plan))).await?;
        let mut out = vec![];
        for (key, short, port) in wanted {
            if let Some(p) = items.iter().find(|p| p.project_id == project.id && holds(p, &short, Some(port))) {
                out.push(ExternalBlock { key, service: short, port, process: p.clone() });
            }
        }
        Ok(out)
    }

    /// Does Kovra run the same service from another directory, on the port that both have?
    fn other_copy_runs(&self, plan: &ProjectPlan, key: &str) -> bool {
        let Some((_, s)) = plan.owner_of(key) else { return false };
        s.single.is_some() && plan.envs.iter().flat_map(|e| &e.services).any(|o| o.key != s.key && o.short() == s.short() && o.port == s.port && self.key_is_active(&o.key))
    }

    /// Wait for the ports to come free after their processes were ended. `Err` names who still holds one.
    async fn wait_ports_free(&self, ports: &[u16]) -> Result<(), String> {
        let deadline = Instant::now() + PORT_FREE_WAIT;
        loop {
            let ports = ports.to_vec();
            let busy = tokio::task::spawn_blocking(move || ports.into_iter().find(|&p| ready::port_in_use(p))).await.map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))?;
            let Some(p) = busy else { return Ok(()) };
            if Instant::now() >= deadline {
                let who = tokio::task::spawn_blocking(move || ready::listener_of(p)).await.ok().flatten();
                return Err(match who {
                    Some((pid, name)) => trf!("端口 {p} 在 5 秒内没有释放：{name}（PID {pid}）还在监听。它可能是系统服务或另一个程序重新启动的。", "Port {p} wasn't released within 5 seconds: {name} (PID {pid}) is still listening. It may be a system service, or another program restarted it."),
                    None => trf!("端口 {p} 在 5 秒内没有释放：已经没有程序在监听，但系统还没有放出这个端口。稍等一会儿再启动。", "Port {p} wasn't released within 5 seconds: nothing listens anymore, but the system hasn't freed it yet. Wait a moment, then start."),
                });
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// End listed processes (several services may share one) and wait for their ports. `Err`: why not, in words.
    async fn end_blockers(&self, blocks: &[ExternalBlock]) -> Result<Vec<KillItem>, String> {
        let mut seen = HashSet::new();
        let mut ended = vec![];
        for b in blocks.iter().filter(|b| seen.insert(b.process.key())) {
            let items = self.kill_external(b.process.pid, b.process.created_at).await?;
            if let Some(bad) = items.iter().find(|i| !i.is_ok()) {
                return Err(trf!("没能结束 {}（PID {}）：{}", "Couldn't kill {} (PID {}): {}", bad.name, bad.pid, bad.message.clone().unwrap_or_default()));
            }
            ended.extend(items);
        }
        let ports: Vec<u16> = blocks.iter().map(|b| b.port).collect();
        self.wait_ports_free(&ports).await?;
        Ok(ended)
    }

    /// Start one service. When a listed external process holds its port nothing is started: `blocked_by_external` says who.
    pub async fn start_service(&self, key: &str) -> Result<StartServiceResult, String> {
        self.start_service_since(key, self.ticket()).await
    }

    /// `ticket`: when what asked for the start began. A service that was stopped since stays stopped (the result is that of a start
    /// that was stopped a moment later).
    pub(crate) async fn start_service_since(&self, key: &str, ticket: u64) -> Result<StartServiceResult, String> {
        let (project_id, _env, short) = envs::parse_key(key).ok_or_else(|| trf!("无效的服务键：{key}", "Invalid service key: {key}"))?;
        let (project, _s, plan) = self.plan(project_id).await?;
        if plan.owner_of(key).is_none() {
            return Err(trf!("服务 {short} 不存在", "Service {short} does not exist"));
        }
        if let Some(b) = self.external_blocks(&project, &plan, &[key.to_string()]).await?.into_iter().next() {
            return Ok(StartServiceResult { started: false, blocked_by_external: Some(b) });
        }
        self.start_keys(&project, &plan, vec![key.to_string()], ticket)?;
        Ok(StartServiceResult { started: true, blocked_by_external: None })
    }

    /// Start an environment: its own services only. Everything starts in parallel. Not started at all (`started: false`) when directories are shared with a running
    /// environment (`force` starts anyway) or when external processes hold ports: `choice` says what to do with those.
    pub async fn start_env(&self, project_id: &str, env: &str, force: bool, choice: Option<ExternalChoice>) -> Result<StartEnvResult, String> {
        self.start_env_since(project_id, env, force, choice, self.ticket()).await
    }

    /// `ticket`: see [`Self::start_service_since`].
    pub(crate) async fn start_env_since(&self, project_id: &str, env: &str, force: bool, choice: Option<ExternalChoice>, ticket: u64) -> Result<StartEnvResult, String> {
        let (project, _s, plan) = self.plan(project_id).await?;
        let e = plan.find_env(env).ok_or_else(|| trf!("工作树 {env} 不存在", "Worktree {env} does not exist"))?;
        let conflicts = self.find_conflicts(project_id, e);
        let mut roots: Vec<String> = vec![];
        for s in &e.services {
            if !roots.contains(&s.key) {
                roots.push(s.key.clone());
            }
        }
        // (of a service whose port cannot be changed one copy runs: another one that does is left alone, and is used from here too)
        roots.retain(|k| !self.other_copy_runs(&plan, k));
        let mut blocks = self.external_blocks(&project, &plan, &roots).await?;
        let theirs: Vec<String> = blocks.iter().filter(|b| !b.process.services.iter().any(|s| s.key == b.key)).map(|b| b.key.clone()).collect();
        roots.retain(|k| !theirs.contains(k));
        blocks.retain(|b| !theirs.contains(&b.key));
        if (!conflicts.is_empty() && !force) || (!blocks.is_empty() && choice.is_none()) {
            return Ok(StartEnvResult { started: false, conflicts, external: blocks });
        }
        match choice {
            Some(ExternalChoice::Kill) => {
                self.end_blockers(&blocks).await?;
            }
            Some(ExternalChoice::Skip) => {
                // what waits for a service that is left alone is left alone too
                let mut left: HashSet<String> = blocks.iter().map(|b| b.key.clone()).collect();
                loop {
                    let more: Vec<String> = e
                        .services
                        .iter()
                        .filter(|s| !left.contains(&s.key) && s.def.wait_for.iter().any(|w| e.find_service(w).is_some_and(|d| left.contains(&d.key))))
                        .map(|s| s.key.clone())
                        .collect();
                    if more.is_empty() {
                        break;
                    }
                    left.extend(more);
                }
                roots.retain(|k| !left.contains(k));
            }
            None => {}
        }
        self.start_keys(&project, &plan, roots, ticket)?;
        Ok(StartEnvResult { started: true, conflicts, external: vec![] })
    }

    /// Take a service over: end the external process, wait up to 5 s for the port, and start
    /// the service with its current command in its own terminal.
    pub async fn take_over(&self, project_id: &str, env: &str, service: &str, pid: u32, created_at: u64) -> Result<TakeOverResult, String> {
        let ticket = self.ticket();
        let (project, _s, plan) = self.plan(project_id).await?;
        let (key, port) = {
            let e = plan.find_env(env).ok_or_else(|| trf!("工作树 {env} 不存在", "Worktree {env} does not exist"))?;
            let s = e.find_service(service).ok_or_else(|| trf!("服务 {service} 不存在", "Service {service} does not exist"))?;
            (s.key.clone(), s.port)
        };
        if self.key_is_active(&key) {
            return Err(trf!("{service} 已经在 Kovra 里运行了", "{service} is already running in Kovra"));
        }
        let items = self.scan_with(Some(ctx_from_plan(&project, &plan))).await?;
        let listed = items.into_iter().find(|p| p.pid == pid && p.created_at == created_at && holds(p, service, port));
        let Some(process) = listed else {
            return Err(trf!("这个进程已经不占用 {service} 的端口了，请刷新后再试", "This process no longer holds the port of {service}; refresh and try again"));
        };
        let port = port.ok_or_else(|| trf!("{service} 没有端口，不能接管", "{service} has no port, so it can't be taken over"))?;
        let ended = self.end_blockers(&[ExternalBlock { key: key.clone(), service: service.to_string(), port, process }]).await?;
        self.start_keys(&project, &plan, vec![key], ticket)?;
        Ok(TakeOverResult { ended })
    }
}
