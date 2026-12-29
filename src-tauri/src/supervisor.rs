//! Service orchestration: dependency order, directory-conflict detection, and starting / stopping the services,
//! each of which is a terminal (`svcrun`).
//!
//! One tokio task ("job") owns the beginning of a started service: it waits for the services it was told to wait for, checks
//! the directory and the port, makes sure the service has its shell and types the start command into it. From there the
//! terminal's monitor (`svcrun`) tells whether it started, runs, was stopped or crashed.

use crate::envs::{
    self, build_effective, short_of, topo_order, EffectiveService, EnvPlan, EnvSource, PlannedService,
    ProjectPlan, SingleReason,
};
use crate::events::{EnvsChanged, Event, SharedSink};
use crate::external::detect::ProjectCtx;
use crate::external::monitor::Externals;
use crate::external::{ExtRef, ExternalBlock, ExternalChoice, ExternalProc, StartServiceResult};
use crate::git;
use crate::model::*;
use crate::paths::norm_path;
use crate::prepare::{self, Installs, PrepareStep};
use crate::process::logbuf::LogLine;
use crate::process::ready;
use crate::shells;
use crate::store::Store;
use crate::svcrun::{Entry, Install, Outcome, Start, Usage};
use crate::terminals::TerminalManager;
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::runtime::Handle;
use tokio::sync::watch;

pub const READY_TIMEOUT: Duration = Duration::from_secs(60);
const STOP_WAIT: Duration = Duration::from_secs(20);

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

// ---------------------------------------------------------------------------------------------
// public view types
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvStatus {
    Stopped,
    Partial,
    Running,
    Crashed,
}

#[derive(Debug, Clone, Serialize)]
pub struct ServiceInfo {
    /// Key of the process behind the row.
    pub key: String,
    pub repo: String,
    pub service: String,
    /// "只能运行一份" (and why).
    pub single: Option<SingleReason>,
    /// What that verdict rests on (file and port, or the setting).
    pub single_basis: Option<String>,
    /// The launch preset's category (`frontend` / `backend`); `null` for a hand-written command.
    pub category: Option<crate::launchers::Category>,
    pub branch: Option<String>,
    pub worktree: String,
    pub port: Option<u16>,
    /// Where the port comes from: `user`, `default` (main environment) or `auto`.
    pub port_source: PortSource,
    pub url: Option<String>,
    pub wait_for: Vec<String>,
    /// Set when the service's repository is unusable (service cannot start).
    pub error: Option<String>,
    /// The command Kovra assembles for the service (the current one is `runtime.custom_command` when that is set).
    pub default_command: String,
    /// `default_command` as the UI shows it: without the arguments that pass the port.
    pub shown_command: String,
    /// The shell of the service was started with other variables than the service would get now ("环境变量已变更").
    pub env_stale: bool,
    /// The external process that runs the service while its status is `external`.
    pub external: Option<ExtRef>,
    /// "配置文件变动时自动重启" (`None`: off).
    pub auto_restart: Option<crate::cfgwatch::AutoRestartInfo>,
    /// Where the service's requests actually go (`outbound`): the loopback ports its processes are connected to.
    pub outbound: Vec<crate::outbound::OutboundLink>,
    #[serde(flatten)]
    pub runtime: ServiceRuntime,
}

#[derive(Debug, Clone, Serialize)]
pub struct MemberInfo {
    pub repo: String,
    /// Worktree assigned to the environment; `null`: the repository is not in this environment.
    pub worktree: Option<String>,
    pub branch: Option<String>,
    /// The worktree was deleted, but files in its folder (this one) could not be removed: deleting the environment again tries once more.
    pub leftover: Option<String>,
    /// Kovra is switching the branch of this directory right now.
    pub switching: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct EnvironmentInfo {
    pub id: String,
    pub name: String,
    pub is_main: bool,
    pub source: EnvSource,
    pub status: EnvStatus,
    pub members: Vec<MemberInfo>,
    pub services: Vec<ServiceInfo>,
    pub last_active_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct EnvironmentsView {
    pub environments: Vec<EnvironmentInfo>,
    pub hidden: Vec<envs::HiddenEnv>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Conflict {
    /// Worktree directory both environments want to use.
    pub worktree: String,
    /// The other environment that is currently running services there.
    pub env: String,
    /// `repo/service` names running in that directory.
    pub services: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StartEnvResult {
    /// `false` when nothing was started because of conflicts (retry with `force`).
    pub started: bool,
    pub conflicts: Vec<Conflict>,
    /// Services whose ports external processes hold (nothing is started until the window says what to do about them).
    pub external: Vec<ExternalBlock>,
}

/// The terminal of a service, as the window needs it.
#[derive(Debug, Clone, Serialize)]
pub struct ServiceTerm {
    pub id: String,
    pub shell: String,
    pub shell_name: String,
    pub cols: u16,
    pub rows: u16,
    /// The shell was started by this call (it has just printed its first prompt).
    pub created: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct RunningService {
    pub key: String,
    pub status: ServiceStatus,
}

#[derive(Debug, Clone, Serialize)]
pub struct RunningSummary {
    pub count: usize,
    pub services: Vec<RunningService>,
}

/// A service that an external process runs counts as running.
pub fn aggregate_status(own: &[ServiceRuntime]) -> EnvStatus {
    if own.iter().any(|r| r.status == ServiceStatus::Crashed || r.blocked_by.is_some()) {
        return EnvStatus::Crashed;
    }
    if own.iter().all(|r| matches!(r.status, ServiceStatus::NotStarted | ServiceStatus::Stopped)) {
        return EnvStatus::Stopped;
    }
    if own.iter().all(|r| matches!(r.status, ServiceStatus::Running | ServiceStatus::External)) {
        return EnvStatus::Running;
    }
    EnvStatus::Partial
}

// ---------------------------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------------------------

/// The stops that were asked for, by the user or the command line. A start or a restart takes its number when it begins
/// ([`Supervisor::ticket`]) and does not start what was stopped since: it may have been working towards the start for a while
/// (planning, looking at the ports, stopping the old run first), and the stop came last.
#[derive(Default)]
pub(crate) struct Stops {
    count: u64,
    /// What was stopped (a service key, or a prefix that ends in `::`; empty: everything) and the number of the last stop.
    last: HashMap<String, u64>,
}

impl Stops {
    fn covers(scope: &str, key: &str) -> bool {
        scope.is_empty() || scope == key || (scope.ends_with("::") && key.starts_with(scope))
    }

    fn since(&self, key: &str, ticket: u64) -> bool {
        self.last.iter().any(|(scope, n)| *n > ticket && Self::covers(scope, key))
    }
}

/// A directory that dependencies are installed into: one install at a time.
#[derive(Default)]
struct InstallTurn {
    lock: Arc<tokio::sync::Mutex<()>>,
    /// `repo/service` whose start has the turn.
    by: Mutex<String>,
}

struct Job {
    entry: Arc<Entry>,
    svc: PlannedService,
    eff: EffectiveService,
    deps: Vec<Arc<Entry>>,
    outcome_tx: watch::Sender<Outcome>,
    epoch: u64,
    log_path: std::path::PathBuf,
    auto_prepare: bool,
}

pub(crate) struct Inner {
    store: Store,
    pub(crate) sink: SharedSink,
    pub(crate) handle: Handle,
    ready_timeout: Duration,
    pub(crate) terms: Arc<TerminalManager>,
    entries: Mutex<HashMap<String, Arc<Entry>>>,
    /// Where the numbering of the log lines goes on for keys that were forgotten.
    log_seq: Mutex<HashMap<String, u64>>,
    /// Serialises batch construction so concurrent starts never double-start a service, and orders stops and starts.
    start_lock: Mutex<Stops>,
    /// Who installs dependencies where, by normalised directory.
    installing: Mutex<HashMap<String, Arc<InstallTurn>>>,
    /// See [`Inner::plan_lock`].
    plan_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Ports are handed out by one planning at a time, whatever the project.
    port_lock: Mutex<()>,
    /// See [`Supervisor::env_op`].
    env_ops: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// The worktrees that an environment operation is working on right now.
    pub(crate) moving: Mutex<Moving>,
    /// Normalised directories whose branch Kovra is switching at the moment.
    pub(crate) switching: Mutex<std::collections::HashSet<String>>,
    /// Normalised directories a git operation of the Git page (rollback, update) is working in at the moment (services stopped around it).
    pub(crate) git_busy: Mutex<std::collections::HashSet<String>>,
    /// Services that were stopped for a rebase that waits for the user (`edit` / `break`) and start again when it ends: by normalised
    /// directory, `(key, repo/service)`.
    pub(crate) git_hold: Mutex<std::collections::HashMap<String, Vec<(String, String)>>>,
    /// What is known about the processes Kovra did not start.
    pub(crate) ext: Externals,
    /// Directories and service ports of the projects as the scanner last read them, and when.
    pub(crate) ext_contexts: Mutex<Option<(std::time::Instant, Vec<ProjectCtx>)>>,
    /// Wakes the scan loop (a process was ended, the page asked for a refresh).
    pub(crate) ext_wake: tokio::sync::Notify,
    /// The list the window was last told (`None` before the first scan).
    pub(crate) ext_published: Mutex<Option<Vec<ExternalProc>>>,
    /// The configuration file watchers of the services ("配置文件变动时自动重启").
    pub(crate) cfg: crate::cfgwatch::CfgWatches,
    /// What the services did in the last two hours.
    pub(crate) history: Arc<crate::history::History>,
    /// Where the services' requests go (`outbound::ops`).
    pub(crate) outbound: crate::outbound::ops::Outbound,
}

/// The worktrees that are being created or deleted. Planning goes on meanwhile, and shows neither half.
#[derive(Default)]
pub(crate) struct Moving {
    /// Keys (`paths::dir_key`) of the folders that are being created: git lists such a worktree long before it is finished.
    pub creating: std::collections::HashSet<String>,
    /// Environments that are being deleted, by project and environment id: their worktrees as they were, with the repository of each.
    pub deleting: HashMap<(String, String), Vec<(String, git::Worktree)>>,
}

impl Moving {
    /// What planning takes for the worktrees of `repo`: without the ones that are being created, and with all of an environment that is
    /// being deleted until that is over.
    fn settle(&self, project_id: &str, repo: &str, list: &mut Vec<git::Worktree>) {
        if !self.creating.is_empty() {
            list.retain(|w| !self.creating.contains(&crate::paths::dir_key(&w.path)));
        }
        for (_, wts) in self.deleting.iter().filter(|((p, _), _)| p == project_id) {
            for (_, w) in wts.iter().filter(|(r, _)| r == repo) {
                let n = norm_path(&w.path);
                match list.iter_mut().find(|l| norm_path(&l.path) == n) {
                    Some(l) => *l = w.clone(),
                    None => list.push(w.clone()),
                }
            }
        }
    }
}

impl Inner {
    /// Planning reads the project's file and worktrees and writes down what it decides: one at a time per project. It is held for
    /// moments only: what takes long (creating and deleting worktrees) happens under [`Supervisor::env_op`].
    pub(crate) fn plan_lock(&self, project_id: &str) -> Arc<Mutex<()>> {
        self.plan_locks.lock().unwrap().entry(project_id.to_string()).or_default().clone()
    }
}

#[derive(Clone)]
pub struct Supervisor {
    pub(crate) inner: Arc<Inner>,
}

/// Wait until `dep` is usable. `Err` carries the root-cause `repo/service`.
async fn await_dep(dep: &Arc<Entry>) -> Result<(), String> {
    if dep.status() == ServiceStatus::Running {
        return Ok(());
    }
    let rx = dep.outcome.lock().unwrap().clone();
    if let Some(mut rx) = rx {
        loop {
            {
                let o = rx.borrow();
                match &*o {
                    Outcome::Ready => return Ok(()),
                    Outcome::Failed(root) => return Err(root.clone()),
                    Outcome::Pending => {}
                }
            }
            if rx.changed().await.is_err() {
                break;
            }
        }
    }
    if dep.status() == ServiceStatus::Running {
        Ok(())
    } else {
        Err(short_of(&dep.key))
    }
}

fn crash_early(entry: &Entry, outcome_tx: &watch::Sender<Outcome>, short: &str, reason: String) {
    entry.update(|r| {
        r.status = ServiceStatus::Crashed;
        r.reason = Some(reason);
        r.exited_at_ms = Some(now_ms());
        r.pid = None;
        r.started_at_ms = None;
        r.exit_code = None;
    });
    outcome_tx.send_replace(Outcome::Failed(short.to_string()));
}

/// The shell a new service terminal starts: the one chosen in the settings when it is there, else the first found
/// (PowerShell). `None`: this machine has no shell.
fn pick_shell(store: &Store) -> Option<shells::Shell> {
    let all = shells::detect();
    let chosen = store.load_settings().ok().and_then(|s| s.default_shell);
    shells::pick(&all, chosen.as_deref()).cloned()
}

/// The start was stopped before its command ran.
fn stopped_early(entry: &Entry, outcome_tx: &watch::Sender<Outcome>, short: String) {
    entry.update(|r| {
        r.status = ServiceStatus::Stopped;
        r.reason = None;
        r.pid = None;
        r.started_at_ms = None;
        r.exited_at_ms = Some(now_ms());
    });
    outcome_tx.send_replace(Outcome::Failed(short));
}

/// Resolves when the start with this epoch was stopped.
async fn until_stopped(entry: &Entry, epoch: u64) {
    let mut rx = entry.epoch_tx.subscribe();
    let _ = rx.wait_for(|e| *e != epoch).await;
}

/// What has to be installed before the service starts, with the turn of every directory it is installed into: services (also of
/// other environments) that share a directory install into it one after the other. Whoever had to wait looks again, and
/// usually there is nothing left to do. The turns are held by the returned value, so they are free again however the start
/// or the run ends. `None`: stopped while waiting.
async fn take_install_turn(inner: &Arc<Inner>, entry: &Arc<Entry>, eff: &EffectiveService, short: &str, epoch: u64) -> Option<Option<Install>> {
    let memory = Installs::at(inner.store.home().join("installs"));
    let (cwd, worktree) = (std::path::PathBuf::from(&eff.cwd), std::path::PathBuf::from(&eff.worktree));
    let mut held: Vec<(String, tokio::sync::OwnedMutexGuard<()>)> = vec![];
    loop {
        let (c, w, m) = (cwd.clone(), worktree.clone(), memory.clone());
        let steps: Vec<PrepareStep> = tokio::task::spawn_blocking(move || prepare::prepare_steps(&c, &w, &m)).await.unwrap_or_default();
        if steps.is_empty() {
            return Some(None);
        }
        let mut dirs: Vec<(String, String)> = steps.iter().map(|s| (norm_path(&s.dir.to_string_lossy()), s.dir.display().to_string())).collect();
        dirs.sort();
        dirs.dedup_by(|a, b| a.0 == b.0);
        if dirs.iter().all(|(d, _)| held.iter().any(|(h, _)| h == d)) {
            return Some(Some(Install { steps, cwd, worktree, memory, _turns: held.into_iter().map(|(_, g)| g).collect() }));
        }
        // all of them anew and in the same order as everybody else: two starts never wait for each other
        held.clear();
        for (d, shown) in dirs {
            let turn = inner.installing.lock().unwrap().entry(d.clone()).or_default().clone();
            let guard = match turn.lock.clone().try_lock_owned() {
                Ok(g) => g,
                Err(_) => {
                    let by = turn.by.lock().unwrap().clone();
                    let msg = trf!("{by} 正在 {shown} 里安装依赖，等它装完再启动", "{by} is installing dependencies in {shown}; this service starts when that is done");
                    entry.logs.push(format!("[Kovra] {msg}"));
                    entry.update(|r| r.reason = Some(msg));
                    let got = tokio::select! {
                        g = turn.lock.clone().lock_owned() => Some(g),
                        _ = until_stopped(entry, epoch) => None,
                    };
                    entry.update(|r| r.reason = None);
                    got?
                }
            };
            *turn.by.lock().unwrap() = short.to_string();
            held.push((d, guard));
        }
    }
}

async fn run_job(inner: Arc<Inner>, job: Job) {
    let Job { entry, svc, eff, deps, outcome_tx, epoch, log_path, auto_prepare } = job;
    let short = svc.short();

    // ---- 1. wait for the services this one was told to wait for (cancellable by stop) ----
    {
        let cancelled = until_stopped(&entry, epoch);
        let wait_deps = async {
            for d in &deps {
                await_dep(d).await?;
            }
            Ok::<(), String>(())
        };
        tokio::pin!(cancelled, wait_deps);
        let waited = tokio::select! {
            r = &mut wait_deps => Some(r),
            _ = &mut cancelled => None,
        };
        match waited {
            None => {
                outcome_tx.send_replace(Outcome::Failed(short));
                return;
            }
            Some(Err(root)) => {
                entry.update(|r| r.blocked_by = Some(root.clone()));
                outcome_tx.send_replace(Outcome::Failed(root));
                return;
            }
            Some(Ok(())) => {}
        }
    }
    if *entry.epoch_tx.borrow() != epoch {
        outcome_tx.send_replace(Outcome::Failed(short));
        return;
    }

    // ---- 2. checks ----
    if let Some(err) = svc.error.clone() {
        crash_early(&entry, &outcome_tx, &short, trf!("仓库不可用：{err}", "Repository unavailable: {err}"));
        return;
    }
    if let Some(Err(e)) = eff.ready_log.as_deref().map(regex::Regex::new) {
        crash_early(&entry, &outcome_tx, &short, trf!("ready_log 正则无效：{e}", "Invalid ready_log pattern: {e}"));
        return;
    }
    if !Path::new(&eff.cwd).is_dir() {
        let msg = trf!("工作目录不存在：{}", "The working folder does not exist: {}", eff.cwd);
        entry.logs.push(msg.clone());
        entry.logs.flush();
        crash_early(&entry, &outcome_tx, &short, msg);
        return;
    }
    // what the last run left running (it would hold the port)
    entry.clear_the_way().await;
    // the port must really be free right now (a stop that has just finished may need a moment);
    // skipped when Kovra does not manage the port (`change_port == Some(false)`).
    if let Some(p) = eff.port
        && svc.def.change_port != Some(false)
    {
        let mut busy = true;
        for _ in 0..8 {
            if !tokio::task::spawn_blocking(move || ready::port_in_use(p)).await.unwrap_or(false) {
                busy = false;
                break;
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(250)) => {}
                _ = until_stopped(&entry, epoch) => return stopped_early(&entry, &outcome_tx, short),
            }
        }
        if *entry.epoch_tx.borrow() != epoch {
            return stopped_early(&entry, &outcome_tx, short);
        }
        if busy {
            let msg = trf!("端口 {p} 已被其它程序占用，无法启动。请关掉占用它的程序，或在服务设置里改默认端口。", "Port {p} is used by another program, so the service can't start. Close that program, or change the default port in the service settings.");
            entry.logs.push(msg.clone());
            entry.logs.flush();
            crash_early(&entry, &outcome_tx, &short, trf!("端口 {p} 已被占用", "Port {p} is in use"));
            return;
        }
    }
    entry.update(|r| {
        let (term, custom) = (r.term.take(), r.custom_command.take());
        *r = ServiceRuntime { status: ServiceStatus::Starting, started_at_ms: Some(now_ms()), term, custom_command: custom, ..Default::default() };
    });

    // ---- 3. the shell ----
    let Some(shell) = pick_shell(&inner.store) else {
        crash_early(&entry, &outcome_tx, &short, tr!("没有找到可用的 shell", "No usable shell found").into());
        return;
    };
    if let Err(e) = entry.ensure_shell(&inner.terms, &eff, &shell, log_path, true, inner.ready_timeout).await {
        if *entry.epoch_tx.borrow() != epoch {
            return stopped_early(&entry, &outcome_tx, short);
        }
        entry.logs.push(e.clone());
        entry.logs.flush();
        crash_early(&entry, &outcome_tx, &short, e);
        return;
    }
    if *entry.epoch_tx.borrow() != epoch {
        return stopped_early(&entry, &outcome_tx, short);
    }

    // ---- 4. dependencies that are missing are installed first (in the same line), then the command is typed ----
    let install = if auto_prepare {
        match take_install_turn(&inner, &entry, &eff, &short, epoch).await {
            Some(i) => i,
            None => return stopped_early(&entry, &outcome_tx, short),
        }
    } else {
        None
    };
    let usage = Usage { env: svc.env.clone(), worktree: norm_path(&svc.worktree), short: short.clone() };
    let cancelled = || *entry.epoch_tx.borrow() != epoch;
    let start = Start { cmd: &eff.cmd, cwd: &eff.cwd, install, outcome_tx: outcome_tx.clone(), usage, port_unchecked: svc.def.change_port == Some(false), cancelled: &cancelled };
    match entry.launch(&inner.terms, start).await {
        Ok(true) => {}
        Ok(false) => return stopped_early(&entry, &outcome_tx, short),
        Err(_) if cancelled() => return stopped_early(&entry, &outcome_tx, short),
        Err(e) => {
            entry.logs.push(e.clone());
            entry.logs.flush();
            crash_early(&entry, &outcome_tx, &short, e);
            return;
        }
    }
    // a stop that raced with the typing
    if *entry.epoch_tx.borrow() != epoch {
        let _ = entry.stop_run(&inner.terms).await;
    }
}

async fn wait_inactive(entry: &Arc<Entry>, limit: Duration) -> Result<(), String> {
    let deadline = tokio::time::Instant::now() + limit;
    while entry.is_active() {
        if tokio::time::Instant::now() >= deadline {
            return Err(trf!("停止 {} 超时", "Stopping {} timed out", short_of(&entry.key)));
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    Ok(())
}

/// Planning, synchronous (`git worktree list` per repository, ports persisted). Callers hold the project's
/// [`Inner::plan_lock`].
pub(crate) fn plan_sync(inner: &Inner, project_id: &str) -> Result<(Project, Settings, ProjectPlan), String> {
    let mut project = inner.store.get_project(project_id)?;
    let settings = inner.store.load_settings().unwrap_or_default();
    let mut wts = HashMap::new();
    let mut broken = HashMap::new();
    for r in &project.repos {
        match git::list_worktrees(&r.path) {
            Ok(mut l) => {
                inner.moving.lock().unwrap().settle(project_id, &r.name, &mut l);
                wts.insert(r.name.clone(), l);
            }
            Err(e) => {
                broken.insert(r.name.clone(), e);
            }
        }
    }
    // ports are only looked at when one is needed: then no other planning hands out any, and those of the other projects count as used
    let wanted = std::cell::Cell::new(false);
    let mut plan = envs::plan_project(&project, &wts, &broken, &|_| { wanted.set(true); true }, cfg!(windows))?;
    let mut _ports = None;
    if wanted.get() {
        _ports = Some(inner.port_lock.lock().unwrap());
        let others = inner.store.ports_of_others(project_id);
        plan = envs::plan_project(&project, &wts, &broken, &|p| !others.contains(&p) && !ready::port_in_use(p), cfg!(windows))?;
    }
    if plan.ports != project.ports || plan.user_ports != project.user_ports || !plan.records.is_empty() {
        // ports and the grouping of newly found worktrees are remembered
        let ports = plan.ports.clone();
        let user_ports = plan.user_ports.clone();
        let updates = plan.records.clone();
        project = inner.store.update_project(project_id, |p| {
            p.ports = ports;
            p.user_ports = user_ports;
            for u in &updates {
                u.apply(&mut p.envs);
            }
            Ok(p.clone())
        })?;
    }
    Ok((project, settings, plan))
}

// ---------------------------------------------------------------------------------------------
// Supervisor
// ---------------------------------------------------------------------------------------------

impl Supervisor {
    pub fn new(store: Store, sink: SharedSink, handle: Handle) -> Self {
        Self::with_ready_timeout(store, sink, handle, READY_TIMEOUT)
    }

    pub fn with_ready_timeout(store: Store, sink: SharedSink, handle: Handle, ready_timeout: Duration) -> Self {
        let history = Arc::new(crate::history::History::default());
        let sink: SharedSink = Arc::new(crate::history::Recording::new(sink, history.clone()));
        let terms = Arc::new(TerminalManager::new(sink.clone()));
        Self {
            inner: Arc::new(Inner {
                store,
                sink,
                handle,
                ready_timeout,
                terms,
                entries: Mutex::new(HashMap::new()),
                log_seq: Mutex::new(HashMap::new()),
                start_lock: Mutex::new(Stops::default()),
                installing: Mutex::new(HashMap::new()),
                plan_locks: Mutex::new(HashMap::new()),
                port_lock: Mutex::new(()),
                env_ops: Mutex::new(HashMap::new()),
                moving: Mutex::new(Moving::default()),
                switching: Mutex::new(Default::default()),
                git_busy: Mutex::new(Default::default()),
                git_hold: Mutex::new(Default::default()),
                ext: Externals::default(),
                ext_contexts: Mutex::new(None),
                ext_wake: tokio::sync::Notify::new(),
                ext_published: Mutex::new(None),
                cfg: Default::default(),
                history,
                outbound: Default::default(),
            }),
        }
    }

    pub fn store(&self) -> &Store {
        &self.inner.store
    }

    /// The terminals: the shells of the services, and the ones the user opened.
    pub fn terminals(&self) -> &Arc<TerminalManager> {
        &self.inner.terms
    }

    fn entry(&self, key: &str) -> Arc<Entry> {
        let mut g = self.inner.entries.lock().unwrap();
        g.entry(key.to_string())
            .or_insert_with(|| {
                let e = Entry::new(key, self.inner.sink.clone(), self.inner.handle.clone());
                if let Some(seq) = self.inner.log_seq.lock().unwrap().remove(key) {
                    e.logs.number_from(seq);
                }
                e
            })
            .clone()
    }

    /// Running, starting, or queued (waiting for what it waits for).
    pub(crate) fn key_is_active(&self, key: &str) -> bool {
        self.get_entry(key).is_some_and(|e| e.is_active())
    }

    fn get_entry(&self, key: &str) -> Option<Arc<Entry>> {
        self.inner.entries.lock().unwrap().get(key).cloned()
    }

    fn entries_with_prefix(&self, prefix: &str) -> Vec<Arc<Entry>> {
        self.inner
            .entries
            .lock()
            .unwrap()
            .iter()
            .filter(|(k, _)| k.starts_with(prefix))
            .map(|(_, v)| v.clone())
            .collect()
    }

    pub(crate) fn all_entries(&self) -> Vec<Arc<Entry>> {
        self.inner.entries.lock().unwrap().values().cloned().collect()
    }

    pub fn emit_envs_changed(&self, project_id: &str) {
        // (projects, worktrees or ports changed: the scanner looks at them again)
        *self.inner.ext_contexts.lock().unwrap() = None;
        // (the settings of a running service may have changed: its configuration file watcher follows)
        self.cfg_project_changed(project_id);
        self.inner.sink.emit(Event::EnvsChanged(EnvsChanged { project_id: project_id.to_string() }));
    }

    /// Runtime snapshot of a service (default `not_started` when never started).
    pub fn runtime_of(&self, key: &str) -> ServiceRuntime {
        self.get_entry(key).map(|e| e.snapshot()).unwrap_or_default()
    }

    // ---- planning ----

    /// Operations that change which worktrees and branches a project has exclude each other, for as long as they take. Always taken
    /// before the project's [`Inner::plan_lock`].
    pub(crate) fn env_op(&self, project_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.inner.env_ops.lock().unwrap().entry(project_id.to_string()).or_default().clone()
    }

    /// An error while the environment of the service `key` is being deleted: nothing starts in its folders then.
    pub(crate) fn refuse_while_deleting(&self, key: &str) -> Result<(), String> {
        let Some((p, env, _)) = envs::parse_key(key) else { return Ok(()) };
        if self.inner.moving.lock().unwrap().deleting.contains_key(&(p.to_string(), env.to_string())) {
            return Err(trf!("工作树 {env} 正在删除", "The worktree {env} is being deleted"));
        }
        Ok(())
    }

    /// Load the project, run `git worktree list` for each repo, allocate ports and build the plan.
    pub async fn plan(&self, project_id: &str) -> Result<(Project, Settings, ProjectPlan), String> {
        let me = self.clone();
        let id = project_id.to_string();
        tokio::task::spawn_blocking(move || {
            let lock = me.inner.plan_lock(&id);
            let _g = lock.lock().unwrap();
            plan_sync(&me.inner, &id)
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))?
    }

    fn info(&self, s: &PlannedService, owner: &EnvPlan, ext: &HashMap<String, ExtRef>) -> ServiceInfo {
        let entry = self.get_entry(&s.key);
        // the effective variables are only worked out for a service that has a shell (to see whether it is out of date)
        let env_stale = entry.as_ref().and_then(|e| e.shell_signature().map(|sig| (sig, e.sh.lock().unwrap().shell_id.clone()))).is_some_and(|(sig, shell)| {
            let eff = build_effective(owner, s);
            sig != crate::svcrun::env_signature(&eff, &shell)
        });
        let mut runtime = self.runtime_of(&s.key);
        // not run by Kovra, and held by an external process: "外部运行中"
        let external = ext.get(&s.key).filter(|_| !self.key_is_active(&s.key)).cloned();
        if external.is_some() {
            runtime.status = ServiceStatus::External;
        }
        ServiceInfo {
            key: s.key.clone(),
            repo: s.repo.clone(),
            service: s.service.clone(),
            single: s.single,
            single_basis: s.single_basis.clone(),
            category: s.category,
            branch: s.branch.clone(),
            worktree: s.worktree.clone(),
            port: s.port,
            port_source: s.port_source,
            url: s.url.clone(),
            wait_for: s.def.wait_for.clone(),
            error: s.error.clone(),
            default_command: envs::default_command(owner, s),
            shown_command: envs::shown_command(owner, s),
            env_stale,
            external,
            auto_restart: self.auto_restart_info(&s.key, &s.def),
            outbound: self.outbound_of(&s.key),
            runtime,
        }
    }

    pub(crate) fn env_info(&self, e: &EnvPlan, plan: &ProjectPlan) -> EnvironmentInfo {
        let switching = self.inner.switching.lock().unwrap().clone();
        let ext = self.external_refs();
        let services: Vec<ServiceInfo> = e.services.iter().map(|s| self.info(s, plan.find_env(&s.env).unwrap_or(e), &ext)).collect();
        let own: Vec<ServiceRuntime> = services.iter().map(|s| s.runtime.clone()).collect();
        let last_active_ms = services
            .iter()
            .flat_map(|s| [s.runtime.started_at_ms, s.runtime.exited_at_ms])
            .flatten()
            .max()
            .unwrap_or(0);
        EnvironmentInfo {
            id: e.id.clone(),
            name: e.name.clone(),
            is_main: e.is_main,
            source: e.source,
            status: aggregate_status(&own),
            members: e
                .members
                .iter()
                .map(|m| MemberInfo {
                    repo: m.repo.clone(),
                    worktree: m.worktree.clone(),
                    branch: m.branch.clone(),
                    leftover: m.leftover.clone(),
                    switching: m.worktree.as_deref().is_some_and(|w| switching.contains(&norm_path(w))),
                })
                .collect(),
            services,
            last_active_ms,
        }
    }

    pub async fn get_environments(&self, project_id: &str) -> Result<EnvironmentsView, String> {
        let (_p, _s, plan) = self.plan(project_id).await?;
        let mut environments: Vec<EnvironmentInfo> = plan.envs.iter().map(|e| self.env_info(e, &plan)).collect();
        // main first, the rest by most recent activity (then by name)
        environments.sort_by(|a, b| {
            b.is_main
                .cmp(&a.is_main)
                .then(b.last_active_ms.cmp(&a.last_active_ms))
                .then(a.name.cmp(&b.name))
        });
        Ok(EnvironmentsView { environments, hidden: plan.hidden })
    }

    pub async fn get_effective_config(&self, project_id: &str, env: &str) -> Result<Vec<EffectiveService>, String> {
        let (_p, _s, plan) = self.plan(project_id).await?;
        let e = plan.find_env(env).ok_or_else(|| trf!("工作树 {env} 不存在", "Worktree {env} does not exist"))?;
        let ext = self.external_refs();
        let main = plan.main();
        let label_of = |short: &str| -> String {
            let Some((repo, _)) = short.split_once('/') else { return short.to_string() };
            let several = main.is_some_and(|m| m.services.iter().filter(|s| s.repo == repo).count() > 1);
            if several { short.replacen('/', " · ", 1) } else { repo.to_string() }
        };
        let mut out = vec![];
        for s in &e.services {
            let mut eff = build_effective(e, s);
            // a connection whose target is not in this environment: say where the project's own value points
            for l in eff.links.iter_mut().filter(|l| l.state == envs::LinkState::NotInEnv && l.mode == LinkMode::Replace) {
                let target = main.and_then(|m| m.find_service(&l.service)).map(|t| {
                    let up = self.runtime_of(&t.key).status.is_active() || ext.contains_key(&t.key);
                    (t, up)
                });
                l.hint = Some(envs::link_hint(&label_of(&l.service), l.project_value.as_deref(), target));
            }
            out.push(eff);
        }
        Ok(out)
    }

    // ---- conflicts ----

    pub(crate) fn find_conflicts(&self, project_id: &str, env: &EnvPlan) -> Vec<Conflict> {
        let mut wanted: HashMap<String, String> = HashMap::new();
        for s in &env.services {
            wanted.entry(norm_path(&s.worktree)).or_insert_with(|| s.worktree.clone());
        }
        let prefix = format!("{project_id}::");
        let mut groups: Vec<Conflict> = Vec::new();
        for e in self.entries_with_prefix(&prefix) {
            if !e.status().is_active() {
                continue;
            }
            let usage = e.usage.lock().unwrap();
            let Some(u) = usage.as_ref() else { continue };
            if u.env == env.id {
                continue;
            }
            let Some(native) = wanted.get(&u.worktree) else { continue };
            match groups.iter_mut().find(|g| g.env == u.env && norm_path(&g.worktree) == u.worktree) {
                Some(g) => g.services.push(u.short.clone()),
                None => groups.push(Conflict { worktree: native.clone(), env: u.env.clone(), services: vec![u.short.clone()] }),
            }
        }
        groups.sort_by(|a, b| (&a.env, &a.worktree).cmp(&(&b.env, &b.worktree)));
        groups
    }

    // ---- start ----

    /// Where a start (or restart) begins: what is stopped after this moment is not started by it.
    pub(crate) fn ticket(&self) -> u64 {
        self.inner.start_lock.lock().unwrap().count
    }

    /// Was the service stopped (by itself, with its environment, project, or everything) since that ticket?
    pub(crate) fn stopped_since(&self, key: &str, ticket: u64) -> bool {
        self.inner.start_lock.lock().unwrap().since(key, ticket)
    }

    /// Queue `roots` plus everything they wait for that is not already up, except what was stopped since `ticket`.
    /// Returns immediately; progress is reported through status events.
    pub(crate) fn start_keys(&self, project: &Project, plan: &ProjectPlan, roots: Vec<String>, ticket: u64) -> Result<(), String> {
        roots.iter().try_for_each(|k| self.refuse_while_deleting(k))?;
        let deps_of = |k: &str| -> Result<Vec<String>, String> {
            let (env, s) = plan.owner_of(k).ok_or_else(|| trf!("服务 {} 不存在", "Service {} does not exist", short_of(k)))?;
            let mut deps = Vec::new();
            for d in &s.def.wait_for {
                if let Some(p) = env.find_service(d) {
                    deps.push(p.key.clone());
                } else if !env.is_main && plan.main().and_then(|m| m.find_service(d)).is_some() {
                    // Single-instance (or main-only) dependency omitted from a non-main env: skip gracefully.
                    continue;
                } else {
                    return Err(trf!("服务 {} 等待的 {} 不存在", "{1}, which service {0} waits for, does not exist", s.short(), d));
                }
            }
            Ok(deps)
        };
        let order = topo_order(&roots, &deps_of)?;
        let mut deps_map: HashMap<String, Vec<String>> = HashMap::new();
        for k in &order {
            deps_map.insert(k.clone(), deps_of(k)?);
        }

        let jobs: Vec<Job> = {
            let stops = self.inner.start_lock.lock().unwrap();
            let mut senders: HashMap<String, watch::Sender<Outcome>> = HashMap::new();
            let mut batch: Vec<&String> = Vec::new();
            for key in &order {
                let e = self.entry(key);
                if e.is_active() || stops.since(key, ticket) {
                    continue;
                }
                e.reset_status();
                let (tx, rx) = watch::channel(Outcome::Pending);
                *e.outcome.lock().unwrap() = Some(rx);
                senders.insert(key.clone(), tx);
                batch.push(key);
            }
            batch
                .into_iter()
                .map(|key| {
                    let (env, svc) = plan.owner_of(key).expect("checked above");
                    let entry = self.entry(key);
                    let epoch = *entry.epoch_tx.borrow();
                    let eff = build_effective(env, svc);
                    self.cfg_arm(key, crate::cfgwatch::Spec { cwd: eff.cwd.clone(), worktree: svc.worktree.clone(), patterns: svc.def.restart_on_change.clone() }, &entry);
                    Job {
                        eff,
                        deps: deps_map[key].iter().map(|d| self.entry(d)).collect(),
                        outcome_tx: senders.remove(key).expect("sender exists for batch member"),
                        epoch,
                        log_path: self.inner.store.log_path(&project.id, &svc.env, &svc.repo, &svc.service),
                        auto_prepare: project.settings.auto_prepare,
                        svc: svc.clone(),
                        entry,
                    }
                })
                .collect()
        };
        for job in jobs {
            self.inner.handle.spawn(run_job(self.inner.clone(), job));
        }
        Ok(())
    }

    // ---- stop ----

    /// Somebody asked for a stop of `scope` (a key, a prefix that ends in `::`, or everything): every start of it that is on its way
    /// ends, also one that has not got as far as queueing anything.
    fn note_stop(&self, scope: &str) {
        {
            // (under the lock: a start is either queued already and cancelled here, or finds this stop)
            let mut g = self.inner.start_lock.lock().unwrap();
            g.count += 1;
            let n = g.count;
            g.last.insert(scope.to_string(), n);
            for e in self.all_entries().iter().filter(|e| Stops::covers(scope, &e.key)) {
                e.cancel_pending();
            }
        }
        // and nothing brings it back when a rebase that waits for the user ends
        self.inner.git_hold.lock().unwrap().retain(|_, held| {
            held.retain(|(k, _)| !Stops::covers(scope, k));
            !held.is_empty()
        });
    }

    pub async fn stop_service(&self, key: &str) -> Result<(), String> {
        self.note_stop(key);
        self.bring_down(key).await
    }

    /// Stop a service as a part of something that starts it again (a restart, a Git operation): not a stop that was asked for.
    pub(crate) async fn halt(&self, key: &str) -> Result<(), String> {
        if let Some(entry) = self.get_entry(key) {
            let _g = self.inner.start_lock.lock().unwrap();
            entry.cancel_pending();
        }
        self.bring_down(key).await
    }

    /// End what runs, after its start was cancelled.
    async fn bring_down(&self, key: &str) -> Result<(), String> {
        let Some(entry) = self.get_entry(key) else {
            return Ok(());
        };
        // a service that is up (or on its way) gets Ctrl+C in its terminal; the shell stays. What an ended run left running goes too
        if entry.status().is_active() && entry.has_run() {
            entry.stop_run(&self.inner.terms).await?;
        } else if !entry.is_active() {
            entry.clear_the_way().await;
        }
        wait_inactive(&entry, STOP_WAIT).await
    }

    fn keys_with_prefix(&self, prefix: &str) -> Vec<String> {
        self.entries_with_prefix(prefix).into_iter().map(|e| e.key.clone()).collect()
    }

    /// A stop of everything whose key begins with `prefix` (`p::env::`, `p::`, or empty).
    async fn stop_prefix(&self, prefix: &str) -> Result<(), String> {
        self.note_stop(prefix);
        let keys = self.keys_with_prefix(prefix);
        let results = futures::future::join_all(keys.iter().map(|k| self.bring_down(k))).await;
        results.into_iter().collect::<Result<Vec<_>, _>>().map(|_| ())
    }

    /// Forget what is known about the services whose key begins with `prefix` (an environment or a project that was deleted): a
    /// new one may get the same id, and must not come with the old status, logs, command, restarts and shell.
    pub(crate) fn forget(&self, prefix: &str) {
        self.note_stop(prefix);
        let gone: Vec<Arc<Entry>> = {
            let mut g = self.inner.entries.lock().unwrap();
            let keys: Vec<String> = g.keys().filter(|k| k.starts_with(prefix)).cloned().collect();
            keys.iter().filter_map(|k| g.remove(k)).collect()
        };
        for e in gone {
            e.retire(&self.inner.terms);
            self.inner.log_seq.lock().unwrap().insert(e.key.clone(), e.logs.next_seq());
        }
        self.cfg_forget(prefix);
        self.outbound_forget(prefix);
    }

    /// The project is being removed: its queued starts, its services' shells and the terminals that were opened in it end.
    pub async fn close_project(&self, project_id: &str) -> Result<(), String> {
        let prefix = format!("{project_id}::");
        self.stop_prefix(&prefix).await?;
        self.forget(&prefix);
        for t in self.inner.terms.list() {
            if t.project.as_deref() == Some(project_id) {
                self.inner.terms.close(&t.id);
            }
        }
        Ok(())
    }

    /// Close the shells of the environment's own services (after they were stopped).
    pub(crate) fn close_env_shells(&self, project_id: &str, env: &str) {
        for e in self.entries_with_prefix(&format!("{project_id}::{env}::")) {
            e.close_shell(&self.inner.terms);
        }
    }

    /// Stop one service (`repo/service`) in every environment of the project and close its shells (it is about to leave the project).
    pub(crate) async fn stop_service_everywhere(&self, project_id: &str, short: &str) -> Result<(), String> {
        let entries: Vec<_> = self.entries_with_prefix(&format!("{project_id}::")).into_iter().filter(|e| short_of(&e.key) == short).collect();
        let results = futures::future::join_all(entries.iter().map(|e| self.stop_service(&e.key))).await;
        results.into_iter().collect::<Result<Vec<_>, _>>()?;
        for e in &entries {
            e.close_shell(&self.inner.terms);
        }
        Ok(())
    }

    /// Close the terminals that are open in (or below) one of the directories: a terminal keeps its directory in use.
    pub(crate) fn close_terminals_in(&self, dirs: &[std::path::PathBuf]) {
        let dirs: Vec<String> = dirs.iter().map(|d| format!("{}/", norm_path(&d.to_string_lossy()).trim_end_matches('/'))).collect();
        for t in self.inner.terms.list() {
            let cwd = format!("{}/", norm_path(&t.cwd).trim_end_matches('/'));
            if dirs.iter().any(|d| cwd.starts_with(d)) {
                self.inner.terms.close(&t.id);
            }
        }
    }

    /// Stop the environment's services.
    pub async fn stop_env(&self, project_id: &str, env: &str) -> Result<(), String> {
        self.stop_prefix(&format!("{project_id}::{env}::")).await
    }

    pub async fn restart_env(&self, project_id: &str, env: &str, force: bool, choice: Option<ExternalChoice>) -> Result<StartEnvResult, String> {
        let ticket = self.ticket();
        let keys = self.keys_with_prefix(&format!("{project_id}::{env}::"));
        let results = futures::future::join_all(keys.iter().map(|k| self.halt(k))).await;
        results.into_iter().collect::<Result<Vec<_>, _>>()?;
        self.start_env_since(project_id, env, force, choice, ticket).await
    }

    /// Stop, then start again, unless the service is stopped in the meantime.
    pub async fn restart(&self, key: &str) -> Result<StartServiceResult, String> {
        let ticket = self.ticket();
        self.halt(key).await?;
        self.start_service_since(key, ticket).await
    }

    /// [`Self::restart`] where a start that an external process blocks is an error (the port was Kovra's a moment ago).
    pub async fn restart_service(&self, key: &str) -> Result<(), String> {
        match self.restart(key).await? {
            r if r.started => Ok(()),
            r => Err(r.blocked_by_external.map(|b| trf!("端口 {} 被 {}（PID {}）占用，没有启动", "Port {} is held by {} (PID {}); not started", b.port, b.process.name, b.process.pid)).unwrap_or_default()),
        }
    }

    /// Gracefully stop everything.
    pub async fn stop_all(&self) -> Result<(), String> {
        self.stop_prefix("").await
    }

    /// Kill every process tree immediately without waiting (exit paths, test cleanup).
    pub fn kill_all_now(&self) {
        self.note_stop("");
        // every shell and what runs below it (the job object of Kovra would do it as well)
        self.inner.terms.kill_all();
    }

    pub fn running_summary(&self) -> RunningSummary {
        let mut services: Vec<RunningService> = self
            .all_entries()
            .into_iter()
            .filter(|e| e.status().is_active())
            .map(|e| RunningService { key: e.key.clone(), status: e.status() })
            .collect();
        services.sort_by(|a, b| a.key.cmp(&b.key));
        RunningSummary { count: services.len(), services }
    }

    /// Keys of active services in one project (used to refuse removing a busy project).
    pub fn active_keys(&self, project_id: &str) -> Vec<String> {
        self.entries_with_prefix(&format!("{project_id}::"))
            .into_iter()
            .filter(|e| e.status().is_active())
            .map(|e| e.key.clone())
            .collect()
    }

    // ---- logs ----

    pub fn get_logs(&self, key: &str, after_seq: Option<u64>, limit: usize) -> Vec<LogLine> {
        self.get_entry(key).map(|e| e.logs.get(after_seq, limit)).unwrap_or_default()
    }

    /// `seq` of the first log line of the service's current run (`None`: it has not run in this session).
    pub fn run_from(&self, key: &str) -> Option<u64> {
        self.get_entry(key).and_then(|e| e.logs.run_from())
    }

    /// A start of the service is queued or under way and has not reached an outcome yet (it waits for the services it
    /// waits for, or its job has not taken it).
    pub fn start_pending(&self, key: &str) -> bool {
        self.get_entry(key).is_some_and(|e| e.pending())
    }

    /// The terminal of a service for the window: the shell of the service (created now when it has none), so that what is
    /// selected is a prompt. The size is where the shell starts; the window fits it to its area afterwards.
    pub async fn ensure_service_terminal(&self, key: &str, cols: u16, rows: u16) -> Result<ServiceTerm, String> {
        let (project_id, _env, short) = envs::parse_key(key).ok_or_else(|| trf!("无效的服务键：{key}", "Invalid service key: {key}"))?;
        let (project, _s, plan) = self.plan(project_id).await?;
        self.refuse_while_deleting(key)?;
        let (env, svc) = plan.owner_of(key).ok_or_else(|| trf!("服务 {short} 不存在", "Service {short} does not exist"))?;
        let entry = self.entry(key);
        let had = entry.term_id().is_some_and(|t| self.inner.terms.info(&t).is_some_and(|i| !i.exited));
        let eff = build_effective(env, svc);
        let shell = pick_shell(&self.inner.store).ok_or(tr!("没有找到可用的 shell", "No usable shell found"))?;
        if !had {
            self.inner.terms.set_default_size(cols, rows);
        }
        let log = self.inner.store.log_path(&project.id, &svc.env, &svc.repo, &svc.service);
        let id = entry.ensure_shell(&self.inner.terms, &eff, &shell, log, false, self.inner.ready_timeout).await?;
        let info = self.inner.terms.info(&id).ok_or(tr!("终端不存在", "The terminal does not exist"))?;
        Ok(ServiceTerm { id, shell: info.shell, shell_name: info.shell_name, cols: info.cols, rows: info.rows, created: !had })
    }

    /// Back to the command Kovra assembles ("恢复默认命令").
    pub fn reset_command(&self, key: &str) {
        if let Some(e) = self.get_entry(key) {
            e.set_custom(None);
        }
    }

    /// Make the current command the service's fixed start command: it is written to the project file (`command`).
    pub async fn pin_command(&self, key: &str) -> Result<String, String> {
        let (project_id, _env, short) = envs::parse_key(key).ok_or_else(|| trf!("无效的服务键：{key}", "Invalid service key: {key}"))?;
        let cmd = self.get_entry(key).and_then(|e| e.custom()).ok_or(tr!("当前用的就是默认命令", "This is already the default command"))?;
        let (repo, service) = short.split_once('/').ok_or_else(|| trf!("无效的服务键：{key}", "Invalid service key: {key}"))?;
        let project = self.inner.store.get_project(project_id)?;
        let mut def = project
            .repos
            .iter()
            .find(|r| r.name == repo)
            .and_then(|r| r.services.get(service))
            .cloned()
            .ok_or_else(|| trf!("服务 {short} 不存在", "Service {short} does not exist"))?;
        def.launcher = Some("custom".into());
        def.cmd = cmd.clone();
        let store = self.inner.store.clone();
        let (p, r, sv) = (project_id.to_string(), repo.to_string(), service.to_string());
        tokio::task::spawn_blocking(move || crate::envops::save_service(&store, &p, &r, &sv, def)).await.map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))??;
        // the pinned command is the default now
        if let Some(e) = self.get_entry(key) {
            e.set_custom(None);
        }
        self.emit_envs_changed(project_id);
        Ok(cmd)
    }

    pub fn clear_logs(&self, key: &str) {
        if let Some(e) = self.get_entry(key) {
            e.logs.clear();
        }
    }

    pub fn log_file_path(&self, key: &str) -> Result<String, String> {
        let (p, env, short) = envs::parse_key(key).ok_or_else(|| trf!("无效的服务键：{key}", "Invalid service key: {key}"))?;
        let (repo, service) = short.split_once('/').ok_or_else(|| trf!("无效的服务键：{key}", "Invalid service key: {key}"))?;
        Ok(self.inner.store.log_path(p, env, repo, service).to_string_lossy().into_owned())
    }

}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_covers_its_own_scope_and_only_starts_that_began_before_it() {
        let mut s = Stops { count: 1, last: HashMap::new() };
        s.last.insert("p::main::web/api".into(), 1);
        assert!(s.since("p::main::web/api", 0));
        assert!(!s.since("p::main::web/api", 1), "a start after the stop");
        assert!(!s.since("p::main::web/api2", 0) && !s.since("p::x::web/api", 0), "another service");
        s.last.insert("p::x::".into(), 2);
        assert!(s.since("p::x::web/api", 1) && !s.since("p::xy::web/api", 1) && !s.since("p::main::web/api", 1));
        s.last.insert("p::".into(), 3);
        assert!(s.since("p::xy::web/api", 2) && !s.since("p2::main::web/api", 2));
        s.last.insert(String::new(), 4);
        assert!(s.since("p2::main::web/api", 3) && !s.since("p2::main::web/api", 4));
    }

    fn rt(s: ServiceStatus, blocked: Option<&str>) -> ServiceRuntime {
        ServiceRuntime { status: s, blocked_by: blocked.map(String::from), ..Default::default() }
    }

    #[test]
    fn env_status_aggregation() {
        use ServiceStatus::*;
        assert_eq!(aggregate_status(&[]), EnvStatus::Stopped);
        assert_eq!(aggregate_status(&[rt(NotStarted, None), rt(Stopped, None)]), EnvStatus::Stopped);
        assert_eq!(aggregate_status(&[rt(Running, None), rt(Running, None)]), EnvStatus::Running);
        assert_eq!(aggregate_status(&[rt(Running, None), rt(Starting, None)]), EnvStatus::Partial);
        assert_eq!(aggregate_status(&[rt(Running, None), rt(NotStarted, None)]), EnvStatus::Partial);
        assert_eq!(aggregate_status(&[rt(Running, None), rt(Crashed, None)]), EnvStatus::Crashed);
        assert_eq!(aggregate_status(&[rt(NotStarted, Some("a/b"))]), EnvStatus::Crashed);
        // a service that an external process runs counts as running
        assert_eq!(aggregate_status(&[rt(External, None), rt(Running, None)]), EnvStatus::Running);
        assert_eq!(aggregate_status(&[rt(External, None), rt(NotStarted, None)]), EnvStatus::Partial);
        assert_eq!(aggregate_status(&[rt(External, None)]), EnvStatus::Running);
    }
}
