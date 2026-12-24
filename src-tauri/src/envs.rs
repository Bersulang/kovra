//! Environment generation, ports and launch configuration (variables, links).
//!
//! Everything in here is static planning: it never looks at running processes.

use crate::git::Worktree;
use crate::hints;
use crate::launchers::{self, Category, Ctx};
use crate::model::*;
use crate::paths::{native_path, norm_path};
use crate::process;
use indexmap::IndexMap;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

/// Id of the main environment (the one made of every repository's main directory).
pub const MAIN_ENV: &str = "main";

/// Lower-case, every char outside `[a-z0-9]` becomes `-`, trim `-` at both ends.
pub fn slugify(s: &str) -> String {
    let mapped: String = s
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() { c } else { '-' })
        .collect();
    mapped.trim_matches('-').to_string()
}

/// An id for an environment called `name` that is not among `used`: its slug (`env` when nothing is left of the name, as for a
/// Chinese one), with `-2`, `-3` … when another environment has that.
pub fn free_env_id(name: &str, used: &HashSet<String>) -> String {
    let base = Some(slugify(name)).filter(|s| !s.is_empty()).unwrap_or_else(|| "env".into());
    let mut id = base.clone();
    let mut k = 2;
    while id == MAIN_ENV || used.contains(&id) {
        id = format!("{base}-{k}");
        k += 1;
    }
    id
}

/// `<project-id>::<env id>::<repo>/<service>`
pub fn service_key(project_id: &str, env: &str, short: &str) -> String {
    format!("{project_id}::{env}::{short}")
}

/// Split a service key into `(project id, env id, repo/service)`.
pub fn parse_key(key: &str) -> Option<(&str, &str, &str)> {
    let mut it = key.splitn(3, "::");
    let p = it.next()?;
    let env = it.next()?;
    let short = it.next()?;
    if p.is_empty() || env.is_empty() || !short.contains('/') {
        return None;
    }
    Some((p, env, short))
}

/// `repo/service` part of a key (or the input itself when it is not a key).
pub fn short_of(key: &str) -> String {
    parse_key(key).map(|(_, _, s)| s.to_string()).unwrap_or_else(|| key.to_string())
}

// ---------------------------------------------------------------------------------------------
// grouping (3.3)
// ---------------------------------------------------------------------------------------------

const BRANCH_PREFIXES: &[&str] = &[
    "feature", "feat", "fix", "bugfix", "hotfix", "chore", "release", "refactor", "task", "dev",
];

/// Branch name without the `feature/`, `fix/` ... prefix.
pub fn strip_branch_prefix(branch: &str) -> String {
    if let Some((first, rest)) = branch.split_once('/')
        && !rest.is_empty()
        && BRANCH_PREFIXES.contains(&first.to_lowercase().as_str())
    {
        return rest.to_string();
    }
    branch.to_string()
}

/// Ticket-like numbers in a branch name: digit runs of two or more digits that do not touch a
/// letter (`feature/682-login` -> `682`; `v2`, `abc123` -> nothing).
pub fn number_tokens(s: &str) -> Vec<String> {
    let chars: Vec<char> = s.chars().collect();
    let mut out = vec![];
    let mut i = 0;
    while i < chars.len() {
        if chars[i].is_ascii_digit() {
            let start = i;
            while i < chars.len() && chars[i].is_ascii_digit() {
                i += 1;
            }
            let before_ok = start == 0 || !chars[start - 1].is_alphabetic();
            let after_ok = i >= chars.len() || !chars[i].is_alphabetic();
            if i - start >= 2 && before_ok && after_ok {
                out.push(chars[start..i].iter().collect());
            }
        } else {
            i += 1;
        }
    }
    out
}

fn dir_name(path: &str) -> String {
    let n = norm_path_keep_case(path);
    n.rsplit('/').next().unwrap_or("").to_string()
}

fn norm_path_keep_case(p: &str) -> String {
    crate::paths::norm_path_with(p, false)
}

/// Suffix of a worktree directory name: `web_682` of repo `web` -> `682`; without the repo-name
/// prefix: whatever follows the last `_`, `-` or `.`.
pub fn dir_suffix(repo: &str, dir: &str) -> Option<String> {
    let d = dir.to_lowercase();
    let r = repo.to_lowercase();
    if d == r {
        return None;
    }
    for sep in ['_', '-', '.'] {
        let pre = format!("{r}{sep}");
        if d.starts_with(&pre) && d.len() > pre.len() {
            return Some(d[pre.len()..].to_string());
        }
    }
    d.rsplit_once(['_', '-', '.']).map(|(_, s)| s.to_string()).filter(|s| !s.is_empty())
}

#[derive(Debug, Clone)]
pub struct GroupMember {
    /// Index into the project's repo list.
    pub repo: usize,
    pub wt: Worktree,
}

/// Where newly discovered worktrees go: into an existing environment or into a new group.
#[derive(Debug, Clone, PartialEq)]
pub struct Assignment {
    /// Index into the `existing` groups handed to [`assign_worktrees`]; `None`: a new environment.
    pub existing: Option<usize>,
    /// Indexes into the new items.
    pub items: Vec<usize>,
}

/// Decide for every new worktree (`items`) which environment it joins:
/// the first of the existing environments (`existing`, each with the current state of its members)
/// or of the groups formed so far that matches by the rules and has no worktree of that repository
/// yet; otherwise a group of its own. Existing environments come first, so they win ties.
pub fn assign_worktrees(repo_names: &[String], existing: &[Vec<GroupMember>], items: &[GroupMember]) -> Vec<Assignment> {
    struct G {
        existing: Option<usize>,
        members: Vec<GroupMember>,
        items: Vec<usize>,
    }
    let mut groups: Vec<G> = existing
        .iter()
        .enumerate()
        .map(|(i, m)| G { existing: Some(i), members: m.clone(), items: vec![] })
        .collect();
    for (i, it) in items.iter().enumerate() {
        if repo_names.len() > 1 {
            let free = |g: &G| !g.members.iter().any(|m| m.repo == it.repo);
            let same = |level: u8, other: &GroupMember| match level {
                1 => it.wt.branch.is_some() && it.wt.branch == other.wt.branch,
                2 => match (&it.wt.branch, &other.wt.branch) {
                    (Some(a), Some(b)) => {
                        let ta = number_tokens(a);
                        number_tokens(b).iter().any(|t| ta.contains(t))
                    }
                    _ => false,
                },
                _ => {
                    let a = dir_suffix(&repo_names[it.repo], &dir_name(&it.wt.path));
                    let b = dir_suffix(&repo_names[other.repo], &dir_name(&other.wt.path));
                    a.is_some() && a == b
                }
            };
            let found = (1..=3u8)
                .find_map(|level| groups.iter().position(|g| free(g) && g.members.iter().any(|m| same(level, m))));
            if let Some(g) = found {
                groups[g].members.push(it.clone());
                groups[g].items.push(i);
                continue;
            }
        }
        groups.push(G { existing: None, members: vec![it.clone()], items: vec![i] });
    }
    groups
        .into_iter()
        .filter(|g| g.existing.is_none() || !g.items.is_empty())
        .map(|g| Assignment { existing: g.existing, items: g.items })
        .collect()
}

/// Default display name of a group: the branch (without prefix) of its first member, or the
/// directory name when that worktree is detached.
pub fn group_name(members: &[&GroupMember]) -> String {
    let first = members[0];
    match &first.wt.branch {
        Some(b) => strip_branch_prefix(b),
        None => dir_name(&first.wt.path),
    }
}

// ---------------------------------------------------------------------------------------------
// resolving a service definition in a worktree
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind", content = "name")]
pub enum PortControl {
    /// The program reads its port from this variable.
    Env(String),
    /// The command carries `{{port}}`.
    Arg,
    /// The port cannot be given from outside.
    None,
}

#[derive(Debug, Clone)]
pub struct Resolved {
    /// Command template (still holding `{{port}}`).
    pub cmd: String,
    pub default_port: Option<u16>,
    pub control: PortControl,
}

/// Command, default port and port control of `def` when run in `worktree`.
pub fn resolve(def: &ServiceDef, worktree: &Path, windows: bool) -> Resolved {
    let dir = if def.cwd.trim().is_empty() || def.cwd.trim() == "." {
        worktree.to_path_buf()
    } else {
        worktree.join(def.cwd.trim().replace('\\', "/"))
    };
    let cx = Ctx::at(&dir, worktree, windows);
    let mut cmd = def.cmd.clone();
    let mut port = def.port;
    let mut port_env = def.port_env_name().map(String::from);
    if let Some(id) = def.launcher.as_deref().filter(|l| *l != "custom")
        && let Some(b) = launchers::build_with(id, &cx, def.script.as_deref())
    {
        cmd = b.cmd;
        port = port.or(b.port);
        port_env = port_env.or(b.port_env);
    }
    let control = if let Some(e) = port_env {
        PortControl::Env(e)
    } else if has_port_template(&cmd) || def.env.values().any(|v| has_port_template(v)) {
        PortControl::Arg
    } else {
        PortControl::None
    };
    Resolved { cmd, default_port: port, control }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SingleReason {
    /// The port is written into the program; it cannot be given from outside.
    PortFixed,
    /// The user turned port changes off.
    Setting,
}

/// "只能运行一份"? A service without any port is never restricted.
pub fn single_info(def: &ServiceDef, r: &Resolved) -> Option<SingleReason> {
    let has_port = r.default_port.is_some() || r.control != PortControl::None;
    if !has_port {
        return None;
    }
    if def.change_port == Some(false) {
        return Some(SingleReason::Setting);
    }
    if r.control == PortControl::None {
        return Some(SingleReason::PortFixed);
    }
    None
}

/// What the "只能运行一份" verdict rests on, in words: only what the service's settings say (no guess about the program's
/// code, which Kovra does not know for any project but the ones it was tried on).
pub fn single_basis(_def: &ServiceDef, r: &Resolved, _worktree: &Path, reason: SingleReason, _windows: bool) -> String {
    if reason == SingleReason::Setting {
        return tr!("服务设置里选了「程序自己决定」端口", "The service settings let the program decide its port").into();
    }
    match r.default_port {
        Some(p) => trf!("服务设置里没有端口环境变量，启动命令里也没有 {{{{port}}}}，端口 {p} 无法为其它环境更换", "The service has no port variable and its start command has no {{{{port}}}}, so port {p} can't change for other environments"),
        None => tr!("服务设置里没有端口环境变量，启动命令里也没有 {{port}}", "The service has no port variable and its start command has no {{port}}").into(),
    }
}

/// [`single_info`] together with its [`single_basis`].
fn single_with_basis(def: &ServiceDef, r: &Resolved, worktree: &Path, windows: bool) -> (Option<SingleReason>, Option<String>) {
    match single_info(def, r) {
        Some(reason) => (Some(reason), Some(single_basis(def, r, worktree, reason, windows))),
        None => (None, None),
    }
}

/// Service definitions for a repo at a given worktree:
/// `<worktree>/.kovra.yaml` first, otherwise the project file.
pub fn effective_services(repo: &Repo, worktree: &str) -> Result<IndexMap<String, ServiceDef>, String> {
    let f = Path::new(worktree).join(".kovra.yaml");
    if f.is_file() {
        let text = std::fs::read_to_string(&f).map_err(|e| trf!("读取 {} 失败：{e}", "Couldn't read {}: {e}", f.display()))?;
        let parsed: KovraFile =
            serde_yaml::from_str(&text).map_err(|e| trf!("解析 {} 失败：{e}", "Couldn't parse {}: {e}", f.display()))?;
        return Ok(parsed.services);
    }
    Ok(repo.services.clone())
}

// ---------------------------------------------------------------------------------------------
// the plan
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct PlannedService {
    /// Key of the process that serves it.
    pub key: String,
    pub repo: String,
    pub service: String,
    /// Id of the environment that runs the process.
    pub env: String,
    pub single: Option<SingleReason>,
    /// Why it is "只能运行一份" (see [`single_basis`]).
    pub single_basis: Option<String>,
    pub branch: Option<String>,
    /// Native-separator worktree root the process runs in.
    pub worktree: String,
    pub port: Option<u16>,
    /// Where `port` comes from (the user, the project default, or Kovra's allocation).
    pub port_source: PortSource,
    pub url: Option<String>,
    pub def: ServiceDef,
    pub resolved: Resolved,
    pub category: Option<Category>,
    /// Set when the repo cannot be used (missing path, unreadable `.kovra.yaml` ...).
    pub error: Option<String>,
}

impl PlannedService {
    /// `repo/service`
    pub fn short(&self) -> String {
        format!("{}/{}", self.repo, self.service)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvSource {
    Main,
    /// Derived from the worktree list.
    Auto,
    /// Created in Kovra or adjusted by hand.
    Record,
}

#[derive(Debug, Clone)]
pub struct MemberPlan {
    pub repo: String,
    /// Worktree assigned to the environment (`None`: the repository is not in this environment).
    pub worktree: Option<String>,
    pub branch: Option<String>,
    /// The folder of its deleted worktree, when files in it could not be removed.
    pub leftover: Option<String>,
    /// Services of the repo that are "只能运行一份": they only exist in the main environment, so they are not listed here.
    pub single_omitted: Vec<SingleOmitted>,
}

/// A "只能运行一份" service of a worktree that is not listed in a non-main environment.
#[derive(Debug, Clone, Serialize)]
pub struct SingleOmitted {
    /// `repo/service`
    pub service: String,
    pub single: SingleReason,
    pub single_basis: Option<String>,
}

#[derive(Debug, Clone)]
pub struct EnvPlan {
    pub id: String,
    pub name: String,
    pub is_main: bool,
    pub source: EnvSource,
    pub members: Vec<MemberPlan>,
    /// The environment's own services, in repo order.
    pub services: Vec<PlannedService>,
}

impl EnvPlan {
    pub fn find_service(&self, short: &str) -> Option<&PlannedService> {
        self.services.iter().find(|s| s.short() == short)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct HiddenEnv {
    pub id: String,
    pub name: String,
    pub worktrees: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ProjectPlan {
    /// Main first, hidden environments left out.
    pub envs: Vec<EnvPlan>,
    pub hidden: Vec<HiddenEnv>,
    /// The port map after this planning round (stale worktrees dropped, new allocations added).
    pub ports: PortMap,
    /// The ports the user chose, for worktrees that still exist.
    pub user_ports: PortMap,
    /// What planning decided that has to be remembered (worktrees are grouped the first
    /// time they are seen, and never again).
    pub records: Vec<RecordUpdate>,
}

/// A change to the remembered environments that follows from planning.
#[derive(Debug, Clone, PartialEq)]
pub enum RecordUpdate {
    /// A group of newly discovered worktrees became an environment.
    Add(EnvRecord),
    /// A newly discovered worktree joined an environment that was grouped automatically earlier.
    Attach { id: String, repo: String, path: String },
    /// The worktrees of this environment are gone for good, or a record before it has them all.
    Drop(EnvRecord),
    /// Another environment has the id of this one.
    NewId { of: EnvRecord, id: String },
}

impl RecordUpdate {
    /// Apply to the project's records (idempotent; used on the freshly read project file).
    pub fn apply(&self, envs: &mut Vec<EnvRecord>) {
        match self {
            RecordUpdate::Add(r) => {
                if !envs.iter().any(|e| e.id == r.id) {
                    envs.push(r.clone());
                }
            }
            RecordUpdate::Attach { id, repo, path } => {
                let n = norm_path(path);
                let taken = envs
                    .iter()
                    .any(|e| e.members.get(repo).and_then(|m| m.as_deref()).is_some_and(|p| norm_path(p) == n));
                if !taken
                    && let Some(rec) = envs.iter_mut().find(|e| &e.id == id)
                    && rec.members.get(repo).is_none_or(|m| m.is_none())
                {
                    rec.members.insert(repo.clone(), Some(path.clone()));
                }
            }
            // (of two that are the same in everything the later one goes)
            RecordUpdate::Drop(r) => {
                if let Some(i) = envs.iter().rposition(|e| e == r) {
                    envs.remove(i);
                }
            }
            RecordUpdate::NewId { of, id } => {
                if let Some(e) = envs.iter_mut().rfind(|e| *e == of) {
                    e.id = id.clone();
                }
            }
        }
    }
}

impl ProjectPlan {
    pub fn find_env(&self, id: &str) -> Option<&EnvPlan> {
        self.envs.iter().find(|e| e.id == id)
    }

    pub fn main(&self) -> Option<&EnvPlan> {
        self.envs.iter().find(|e| e.is_main)
    }

    /// The environment and service that run the process behind `key`.
    pub fn owner_of(&self, key: &str) -> Option<(&EnvPlan, &PlannedService)> {
        for e in &self.envs {
            if let Some(s) = e.services.iter().find(|s| s.key == key) {
                return Some((e, s));
            }
        }
        None
    }
}

fn url_of(port: Option<u16>) -> Option<String> {
    port.map(|p| format!("http://localhost:{p}"))
}

fn category_of(def: &ServiceDef) -> Option<Category> {
    def.launcher.as_deref().and_then(launchers::find_spec).map(|s| s.category)
}

struct EnvDraft {
    id: String,
    name: String,
    source: EnvSource,
    /// Per repo (project order): the worktree, if the environment has its own.
    wts: Vec<Option<Worktree>>,
    /// Per repo name: what is left of a deleted worktree.
    leftovers: BTreeMap<String, String>,
}

/// What is known about the worktrees of a remembered environment.
#[derive(PartialEq)]
enum RecordState {
    /// At least one is there, or something is left of one.
    Here,
    /// None is there, but they may come back: git still lists one (its folder is missing), the repository cannot be read, or the
    /// drive is not plugged in.
    Away,
    /// Git no longer knows any of them, and their folders are gone.
    Gone,
}

/// Port to start from when a service has no default port but accepts one.
const FALLBACK_BASE: u16 = 8000;

fn alloc_port(base: u16, used: &mut HashSet<u16>, is_free: &dyn Fn(u16) -> bool) -> Result<u16, String> {
    let mut p = base as u32 + 10;
    while p <= 65535 {
        let c = p as u16;
        if !used.contains(&c) && is_free(c) {
            used.insert(c);
            return Ok(c);
        }
        p += 10;
    }
    // Fallback when +10 stride hits the top of the port range (e.g. base >= 65526):
    // scan with stride +1 across 1024..=65535.
    let start = (base as u32 + 1).clamp(1024, 65535) as u16;
    for c in (start..=65535).chain(1024..start) {
        if !used.contains(&c) && is_free(c) {
            used.insert(c);
            return Ok(c);
        }
    }
    Err(trf!("没有可用端口（已从 {base} 起查找并回退扫描 1024–65535）", "No free port (searched from {base}, then 1024–65535)"))
}

/// Build the static plan for a project.
///
/// `worktrees` is keyed by repo name; `broken` lists repos whose directory cannot be read.
/// `is_free` tells whether a port can be handed out right now.
pub fn plan_project(
    project: &Project,
    worktrees: &HashMap<String, Vec<Worktree>>,
    broken: &HashMap<String, String>,
    is_free: &dyn Fn(u16) -> bool,
    windows: bool,
) -> Result<ProjectPlan, String> {
    let pid = project.id.as_str();
    let repo_names: Vec<String> = project.repos.iter().map(|r| r.name.clone()).collect();

    // ---- worktrees of every repo ----
    let mut all: HashMap<(usize, String), Worktree> = HashMap::new();
    let mut main_wt: Vec<Option<Worktree>> = vec![];
    for (ri, repo) in project.repos.iter().enumerate() {
        let list = worktrees.get(&repo.name).cloned().unwrap_or_default();
        let live: Vec<&Worktree> = list.iter().filter(|w| !w.bare && !w.prunable).collect();
        let main_norm = norm_path(&repo.path);
        let main = live
            .iter()
            .find(|w| norm_path(&w.path) == main_norm)
            .or(live.first())
            .map(|w| (*w).clone());
        main_wt.push(main);
        for w in live {
            all.insert((ri, norm_path(&w.path)), w.clone());
        }
    }

    // ---- main environment ----
    let mut main_services: IndexMap<String, PlannedService> = IndexMap::new();
    let mut main_members: Vec<MemberPlan> = vec![];
    for (ri, repo) in project.repos.iter().enumerate() {
        let path = native_path(&repo.path);
        let branch = main_wt[ri].as_ref().and_then(|w| w.branch.clone());
        main_members.push(MemberPlan { repo: repo.name.clone(), worktree: Some(path.clone()), branch: branch.clone(), leftover: None, single_omitted: vec![] });
        let (defs, error) = defs_or_error(repo, &path, broken.get(&repo.name));
        for (sname, def) in defs {
            let resolved = resolve(&def, Path::new(&path), windows);
            let short = format!("{}/{}", repo.name, sname);
            let (single, single_basis) = single_with_basis(&def, &resolved, Path::new(&path), windows);
            let chosen = user_port(project, &norm_path(&path), &short).filter(|_| single.is_none() && resolved.control != PortControl::None);
            let port = chosen.or(resolved.default_port);
            main_services.insert(
                short.clone(),
                PlannedService {
                    key: service_key(pid, MAIN_ENV, &short),
                    repo: repo.name.clone(),
                    service: sname,
                    env: MAIN_ENV.into(),
                    single,
                    single_basis,
                    branch: branch.clone(),
                    worktree: path.clone(),
                    port,
                    port_source: if chosen.is_some() { PortSource::User } else { PortSource::Default },
                    url: url_of(port),
                    category: category_of(&def),
                    def,
                    resolved,
                    error: error.clone(),
                },
            );
        }
    }
    let mut used: HashSet<u16> = main_services.values().filter_map(|s| s.port).collect();

    // ---- other environments: records first, then the automatic groups ----
    let mut drafts: Vec<EnvDraft> = vec![];
    let mut hidden: Vec<HiddenEnv> = vec![];
    let mut updates: Vec<RecordUpdate> = vec![];
    // automatically grouped environments that may take in worktrees discovered later: (draft index, members now)
    let mut seeds: Vec<(usize, Vec<GroupMember>)> = vec![];
    let mut claimed: HashSet<(usize, String)> = HashSet::new();
    let mut used_ids: HashSet<String> = HashSet::from([MAIN_ENV.to_string()]);
    for rec in &project.envs {
        used_ids.insert(rec.id.clone());
    }
    // (also the ones whose folder is missing right now)
    let listed: HashSet<(usize, String)> =
        project.repos.iter().enumerate().flat_map(|(ri, r)| worktrees.get(&r.name).into_iter().flatten().map(move |w| (ri, norm_path(&w.path)))).collect();
    let state_of = |rec: &EnvRecord, wts: &[Option<Worktree>], leftovers: &BTreeMap<String, String>| {
        if !leftovers.is_empty() || wts.iter().any(|w| w.is_some()) {
            return RecordState::Here;
        }
        let away = rec.members.iter().any(|(repo, p)| {
            let Some(p) = p else { return false };
            let Some(ri) = repo_names.iter().position(|n| n == repo) else { return !rec.auto };
            broken.contains_key(repo) || (listed.contains(&(ri, norm_path(p))) && !all.contains_key(&(ri, norm_path(p)))) || !crate::paths::volume_present(p)
        });
        if away { RecordState::Away } else { RecordState::Gone }
    };
    struct Known<'a> {
        rec: &'a EnvRecord,
        wts: Vec<Option<Worktree>>,
        leftovers: BTreeMap<String, String>,
        here: bool,
    }
    let mut known: Vec<Known> = vec![];
    for rec in &project.envs {
        let leftovers: BTreeMap<String, String> = rec
            .leftovers
            .iter()
            .filter(|(repo, l)| {
                let ri = repo_names.iter().position(|n| n == *repo);
                ri.is_some_and(|ri| !listed.contains(&(ri, norm_path(&l.path)))) && Path::new(&l.path).exists()
            })
            .map(|(repo, l)| (repo.clone(), native_path(&l.path)))
            .collect();
        // a worktree belongs to the first environment that names it (a main directory can be in several)
        let wts: Vec<Option<Worktree>> = project
            .repos
            .iter()
            .enumerate()
            .map(|(ri, repo)| {
                let k = (ri, norm_path(rec.members.get(&repo.name)?.as_deref()?));
                let w = all.get(&k).cloned()?;
                let main = k.1 == norm_path(&repo.path);
                (claimed.insert(k) || main).then_some(w)
            })
            .collect();
        match state_of(rec, &wts, &leftovers) {
            RecordState::Gone => updates.push(RecordUpdate::Drop(rec.clone())),
            state => known.push(Known { rec, wts, leftovers, here: state == RecordState::Here }),
        }
    }
    // an id belongs to one environment: to one that is there before one that is away, then to the first
    let mut ids: Vec<String> = vec![String::new(); known.len()];
    let mut has_id: HashSet<&str> = HashSet::from([MAIN_ENV]);
    for here in [true, false] {
        for (i, k) in known.iter().enumerate().filter(|(_, k)| k.here == here) {
            ids[i] = if has_id.insert(&k.rec.id) {
                k.rec.id.clone()
            } else {
                let id = free_env_id(&k.rec.id, &used_ids);
                used_ids.insert(id.clone());
                updates.push(RecordUpdate::NewId { of: k.rec.clone(), id: id.clone() });
                id
            };
        }
    }
    for (Known { rec, wts, leftovers, here }, id) in known.into_iter().zip(ids) {
        if !here {
            continue;
        }
        let name = rec.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| {
            let first = wts.iter().enumerate().find_map(|(i, w)| w.clone().map(|w| GroupMember { repo: i, wt: w }));
            first.map(|m| group_name(&[&m])).unwrap_or_else(|| id.clone())
        });
        if rec.hidden {
            let worktrees = wts.iter().flatten().map(|w| native_path(&w.path)).collect();
            hidden.push(HiddenEnv { id, name, worktrees });
        } else {
            if rec.auto {
                let members = wts
                    .iter()
                    .enumerate()
                    .filter_map(|(i, w)| w.clone().map(|wt| GroupMember { repo: i, wt }))
                    .collect();
                seeds.push((drafts.len(), members));
            }
            let source = if rec.auto { EnvSource::Auto } else { EnvSource::Record };
            drafts.push(EnvDraft { id, name, source, wts, leftovers });
        }
    }
    // pool: worktrees that are neither a main directory nor claimed by a record
    let mut items: Vec<GroupMember> = vec![];
    let mut keys: Vec<(usize, String)> = all.keys().cloned().collect();
    keys.sort();
    for k in keys {
        let (ri, n) = &k;
        if *n == norm_path(&project.repos[*ri].path) || claimed.contains(&k) {
            continue;
        }
        items.push(GroupMember { repo: *ri, wt: all[&k].clone() });
    }
    // keep git's own order inside a repo (main first, then creation order)
    items.sort_by_key(|it| {
        let pos = worktrees
            .get(&repo_names[it.repo])
            .and_then(|l| l.iter().position(|w| norm_path(&w.path) == norm_path(&it.wt.path)))
            .unwrap_or(usize::MAX);
        (it.repo, pos)
    });
    let seed_groups: Vec<Vec<GroupMember>> = seeds.iter().map(|(_, m)| m.clone()).collect();
    for a in assign_worktrees(&repo_names, &seed_groups, &items) {
        let members: Vec<&GroupMember> = a.items.iter().map(|&i| &items[i]).collect();
        if let Some(k) = a.existing {
            // joins an environment that was grouped earlier: remembered from now on
            let di = seeds[k].0;
            for m in members {
                drafts[di].wts[m.repo] = Some(m.wt.clone());
                updates.push(RecordUpdate::Attach {
                    id: drafts[di].id.clone(),
                    repo: repo_names[m.repo].clone(),
                    path: native_path(&m.wt.path),
                });
            }
            continue;
        }
        let name = group_name(&members);
        let id = free_env_id(&name, &used_ids);
        used_ids.insert(id.clone());
        let mut wts: Vec<Option<Worktree>> = vec![None; project.repos.len()];
        for m in members {
            wts[m.repo] = Some(m.wt.clone());
        }
        updates.push(RecordUpdate::Add(EnvRecord {
            id: id.clone(),
            name: Some(name.clone()),
            hidden: false,
            auto: true,
            members: project
                .repos
                .iter()
                .enumerate()
                .map(|(i, r)| (r.name.clone(), wts[i].as_ref().map(|w| native_path(&w.path))))
                .collect(),
            leftovers: BTreeMap::new(),
        }));
        drafts.push(EnvDraft { id, name, source: EnvSource::Auto, wts, leftovers: BTreeMap::new() });
    }

    // ---- ports: keep what is remembered for worktrees that still exist (and repos currently broken) ----
    // The user's own choices come first so nothing else is handed out on them.
    let mut user_ports: PortMap = BTreeMap::new();
    for (wt, m) in &project.user_ports {
        let kept: BTreeMap<String, u16> = if all.keys().any(|(_, n)| n == wt) {
            m.clone()
        } else {
            m.iter()
                .filter(|(short, _)| short.split_once('/').is_some_and(|(r, _)| broken.contains_key(r)))
                .map(|(k, &v)| (k.clone(), v))
                .collect()
        };
        if !kept.is_empty() {
            used.extend(kept.values().copied());
            user_ports.insert(wt.clone(), kept);
        }
    }
    // Remembered auto ports: keep broken-repo entries as-is, and keep live entries only if they
    // do not collide with main ports, user_ports, or another remembered auto port.
    let mut ports: PortMap = BTreeMap::new();
    for (wt, m) in &project.ports {
        let is_live = all.keys().any(|(_, n)| n == wt);
        let mut kept: BTreeMap<String, u16> = BTreeMap::new();
        for (short, &p) in m {
            let is_broken = short.split_once('/').is_some_and(|(r, _)| broken.contains_key(r));
            if is_broken {
                kept.insert(short.clone(), p);
                used.insert(p);
            } else if is_live {
                let has_user = user_ports.get(wt).is_some_and(|um| um.contains_key(short));
                if !has_user && !used.contains(&p) {
                    kept.insert(short.clone(), p);
                    used.insert(p);
                }
            }
        }
        if !kept.is_empty() {
            ports.insert(wt.clone(), kept);
        }
    }

    // ---- services of the other environments ----
    let mut envs: Vec<EnvPlan> = vec![];
    envs.push(EnvPlan {
        id: MAIN_ENV.into(),
        name: tr!("主环境", "Main").into(),
        is_main: true,
        source: EnvSource::Main,
        members: main_members,
        services: main_services.values().cloned().collect(),
    });
    for d in drafts {
        let mut members = vec![];
        let mut services: Vec<PlannedService> = vec![];
        for (ri, repo) in project.repos.iter().enumerate() {
            let Some(w) = &d.wts[ri] else {
                members.push(MemberPlan { repo: repo.name.clone(), worktree: None, branch: None, leftover: d.leftovers.get(&repo.name).cloned(), single_omitted: vec![] });
                continue;
            };
            let path = native_path(&w.path);
            let wt_norm = norm_path(&w.path);
            let (defs, error) = defs_or_error(repo, &path, None);
            let mut single_omitted = vec![];
            for (sname, def) in defs {
                let short = format!("{}/{}", repo.name, sname);
                let resolved = resolve(&def, Path::new(&path), windows);
                let (single, single_basis) = single_with_basis(&def, &resolved, Path::new(&path), windows);
                // a "只能运行一份" service only exists in the main environment
                if let Some(reason) = single {
                    single_omitted.push(SingleOmitted { service: short, single: reason, single_basis });
                    continue;
                }
                let has_port = resolved.default_port.is_some() || resolved.control != PortControl::None;
                let chosen = user_port(project, &wt_norm, &short).filter(|_| resolved.control != PortControl::None);
                let (port, port_source) = if let Some(p) = chosen {
                    (Some(p), PortSource::User)
                } else if has_port && !(wt_norm == norm_path(&repo.path)) {
                    let known = ports.get(&wt_norm).and_then(|m| m.get(&short)).copied();
                    match known {
                        Some(p) => (Some(p), PortSource::Auto),
                        None => {
                            let base = resolved.default_port.unwrap_or(FALLBACK_BASE);
                            let p = alloc_port(base, &mut used, is_free)?;
                            ports.entry(wt_norm.clone()).or_default().insert(short.clone(), p);
                            (Some(p), PortSource::Auto)
                        }
                    }
                } else {
                    (resolved.default_port, PortSource::Default)
                };
                services.push(PlannedService {
                    key: service_key(pid, &d.id, &short),
                    repo: repo.name.clone(),
                    service: sname,
                    env: d.id.clone(),
                    single,
                    single_basis,
                    branch: w.branch.clone(),
                    worktree: path.clone(),
                    port,
                    port_source,
                    url: url_of(port),
                    category: category_of(&def),
                    def,
                    resolved,
                    error: error.clone(),
                });
            }
            members.push(MemberPlan {
                repo: repo.name.clone(),
                worktree: Some(path),
                branch: w.branch.clone(),
                leftover: None,
                single_omitted,
            });
        }
        envs.push(EnvPlan { id: d.id, name: d.name, is_main: false, source: d.source, members, services });
    }
    Ok(ProjectPlan { envs, hidden, ports, user_ports, records: updates })
}

/// The port the user chose for `short` in the worktree `wt_norm`.
fn user_port(project: &Project, wt_norm: &str, short: &str) -> Option<u16> {
    project.user_ports.get(wt_norm).and_then(|m| m.get(short)).copied()
}

fn defs_or_error(repo: &Repo, path: &str, broken: Option<&String>) -> (IndexMap<String, ServiceDef>, Option<String>) {
    if let Some(e) = broken {
        return (repo.services.clone(), Some(e.clone()));
    }
    match effective_services(repo, path) {
        Ok(d) => (d, None),
        Err(e) => (repo.services.clone(), Some(e)),
    }
}

// ---------------------------------------------------------------------------------------------
// launch configuration
// ---------------------------------------------------------------------------------------------

/// Replace `{{port}}`, `{{env}}`, `{{url}}` (whitespace inside braces allowed).
/// Unknown variables are left untouched.
pub fn render_template(s: &str, vars: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find("{{") {
        out.push_str(&rest[..i]);
        let after = &rest[i + 2..];
        match after.find("}}") {
            Some(j) => {
                let name = after[..j].trim();
                match vars.iter().find(|(k, _)| *k == name) {
                    Some((_, v)) => out.push_str(v),
                    None => {
                        out.push_str("{{");
                        out.push_str(&after[..j]);
                        out.push_str("}}");
                    }
                }
                rest = &after[j + 2..];
            }
            None => {
                out.push_str(&rest[i..]);
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VarSource {
    /// The "额外的环境变量" of the service settings.
    Service,
    /// Address of another service.
    Link,
    Kovra,
    /// `KOVRA_ENV` / `KOVRA_PORT` (a generic interface for programs Kovra does not recognise) and the
    /// UTF-8 / colour variables (process/encoding.rs). Always set, but the variables page keeps them folded away.
    Generic,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EffectiveVar {
    pub name: String,
    pub value: String,
    pub source: VarSource,
    /// For `link`: the `repo/service` whose address was written.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// For `link`: replace or append.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<LinkMode>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkState {
    /// The variable is set to `value`.
    Set,
    /// The value would equal the project's own configuration: not set, the program reads its file.
    Same,
    /// Append mode, but the project's value could not be read: not set.
    NoValue,
    /// The service it points at has no port: not set.
    NoPort,
    /// The service it points at is not in this environment: Kovra sets nothing (see [`LinkHint`]).
    NotInEnv,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HintKind {
    /// The main environment's service runs on the port the configuration points at.
    Running,
    /// The main environment's service uses that port but is not running.
    Stopped,
    /// The main environment's service uses another port.
    OtherPort,
    /// The configured value could not be read (or has no port), or the main environment has no such service.
    Unknown,
}

/// Where a connection whose target is not in the environment ends up.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LinkHint {
    pub kind: HintKind,
    /// Worth a warning mark on the overview row.
    pub warn: bool,
    /// Ready-made sentence.
    pub message: String,
    /// Port in the project's configured value.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_port: Option<u16>,
    /// Port of the main environment's service.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub main_port: Option<u16>,
}

/// Port of an address such as `http://127.0.0.1:8000/api` (default ports of http / https when absent).
pub fn url_port(v: &str) -> Option<u16> {
    let v = v.trim();
    let (scheme, rest) = match v.split_once("://") {
        Some((s, r)) => (Some(s.to_ascii_lowercase()), r),
        None => (None, v),
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = host.rsplit('@').next().unwrap_or(host);
    let explicit = if host.starts_with('[') {
        host.rsplit_once("]:").map(|(_, p)| p)
    } else {
        host.rsplit_once(':').map(|(_, p)| p)
    };
    match explicit {
        Some(p) => p.parse().ok(),
        None => match scheme.as_deref() {
            Some("http") | Some("ws") => Some(80),
            Some("https") | Some("wss") => Some(443),
            _ => None,
        },
    }
}

/// The hint for a connection (replace mode) whose target is not in the environment; `label` is the target's name in the lists.
/// `main` is the main environment's service with that name and whether it is up (or held by an external process).
pub fn link_hint(label: &str, project_value: Option<&str>, main: Option<(&PlannedService, bool)>) -> LinkHint {
    let unknown = LinkHint { kind: HintKind::Unknown, warn: false, message: tr!("按项目配置，Kovra 不设置", "As the project configures it; Kovra doesn't set it").into(), config_port: None, main_port: None };
    let Some(cfg) = project_value.and_then(url_port) else { return unknown };
    let Some((svc, up)) = main else { return LinkHint { config_port: Some(cfg), ..unknown } };
    let Some(mp) = svc.port else { return LinkHint { config_port: Some(cfg), ..unknown } };
    let (kind, warn, message) = if mp != cfg {
        (HintKind::OtherPort, true, trf!("配置指向端口 {cfg}，但主环境的 {label} 现在在端口 {mp}", "The configuration points to port {cfg}, but {label} in the main environment is on port {mp} now"))
    } else if up {
        (HintKind::Running, false, trf!("请求会发到主环境的 {label}（端口 {cfg}，运行中）", "Requests go to {label} in the main environment (port {cfg}, running)"))
    } else {
        (HintKind::Stopped, true, trf!("主环境的 {label} 没在运行（配置指向端口 {cfg}）", "{label} in the main environment isn't running (the configuration points to port {cfg})"))
    };
    LinkHint { kind, warn, message, config_port: Some(cfg), main_port: Some(mp) }
}

/// What one connection does in one environment (shown on the variables page and in the service settings).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EffectiveLink {
    pub env: String,
    /// `repo/service` the address comes from.
    pub service: String,
    pub mode: LinkMode,
    pub state: LinkState,
    /// What the variable is set to (`state == set`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// The value in the project's own configuration files.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_value: Option<String>,
    /// File (name only) that value is read from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_file: Option<String>,
    /// `state == not_in_env`, replace mode: where the project's value sends the requests (filled in by the supervisor,
    /// which knows what runs).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<LinkHint>,
}

fn norm_url(u: &str) -> &str {
    u.trim().trim_end_matches('/')
}

/// Rewrite only the port of a URL (`http://`, `https://`, `ws://`, `wss://`), preserving its
/// scheme, loopback host (falling back to `fallback_host` for non-loopback hosts), userinfo,
/// and path/query/fragment.
fn rewrite_url_port(cur: &str, fallback_host: &str, port: u16) -> Option<String> {
    let trimmed = cur.trim();
    if trimmed.contains(',') || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let (scheme, rest) = trimmed.split_once("://")?;
    if !matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https" | "ws" | "wss") {
        return None;
    }
    let suffix_idx = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..suffix_idx];
    let suffix = &rest[suffix_idx..];
    if authority.is_empty() {
        return None;
    }
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((u, hp)) => (Some(u), hp),
        None => (None, authority),
    };
    let cur_host = if let Some(bracket_end) = hostport.find(']') {
        if !hostport.starts_with('[') {
            return None;
        }
        let after = &hostport[bracket_end + 1..];
        if !after.is_empty() {
            let p = after.strip_prefix(':')?;
            if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
        }
        &hostport[..=bracket_end]
    } else {
        if hostport.contains('[') {
            return None;
        }
        match hostport.rsplit_once(':') {
            Some((h, p)) => {
                if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) || h.contains(':') {
                    return None;
                }
                h
            }
            None => hostport,
        }
    };
    if cur_host.is_empty() {
        return None;
    }
    let target_host = if matches!(cur_host.to_ascii_lowercase().as_str(), "localhost" | "127.0.0.1" | "[::1]") {
        cur_host
    } else {
        fallback_host
    };
    let mut out = String::with_capacity(trimmed.len() + 8);
    out.push_str(scheme);
    out.push_str("://");
    if let Some(u) = userinfo {
        out.push_str(u);
        out.push('@');
    }
    out.push_str(target_host);
    out.push(':');
    out.push_str(&port.to_string());
    out.push_str(suffix);
    Some(out)
}

/// What a connection writes into its variable, given the value the
/// project's own configuration gives it (`current`, `None` when it cannot be read).
///
/// - replace: when `current` is a URL (`http(s)://`, `ws(s)://`), preserves its scheme, loopback
///   host, and path/query/fragment while rewriting only the port; otherwise `http://<host>:<port>`.
///   Not set when the resulting URL equals the project's value.
/// - append: the project's list plus `http://localhost:<port>` and `http://127.0.0.1:<port>`,
///   duplicates removed, original order kept; not set when both are in the list already, or when
///   the list cannot be read.
pub fn link_value(mode: LinkMode, host: &str, port: u16, current: Option<&str>) -> (LinkState, Option<String>) {
    match mode {
        LinkMode::Replace => {
            let v = current
                .and_then(|c| rewrite_url_port(c, host, port))
                .unwrap_or_else(|| format!("http://{host}:{port}"));
            if current.is_some_and(|c| norm_url(c) == norm_url(&v)) {
                (LinkState::Same, None)
            } else {
                (LinkState::Set, Some(v))
            }
        }
        LinkMode::Append => {
            let Some(cur) = current else { return (LinkState::NoValue, None) };
            let mut items: Vec<String> = vec![];
            for it in cur.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                if !items.iter().any(|x| norm_url(x) == norm_url(it)) {
                    items.push(it.to_string());
                }
            }
            let mut added = false;
            for h in ["localhost", "127.0.0.1"] {
                let a = format!("http://{h}:{port}");
                if !items.iter().any(|x| norm_url(x) == a) {
                    items.push(a);
                    added = true;
                }
            }
            if added {
                (LinkState::Set, Some(items.join(",")))
            } else {
                (LinkState::Same, None)
            }
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct EffectiveService {
    pub key: String,
    pub repo: String,
    pub service: String,
    /// Command after template substitution (shown only for custom commands).
    pub cmd: String,
    pub custom: bool,
    /// Absolute (native) working directory.
    pub cwd: String,
    pub worktree: String,
    pub port: Option<u16>,
    pub url: Option<String>,
    pub wait_for: Vec<String>,
    pub ready_log: Option<String>,
    /// Non-system variables only, with origin.
    pub env: Vec<EffectiveVar>,
    /// Every connection of the service and what it does here (including those that set nothing).
    pub links: Vec<EffectiveLink>,
}

fn join_cwd(worktree: &str, cwd: &str) -> String {
    let c = cwd.trim();
    if c.is_empty() || c == "." {
        return worktree.to_string();
    }
    native_path(&Path::new(worktree).join(c.replace('\\', "/")).to_string_lossy())
}

/// Resolve command, working directory and variables for one service. `env` is the environment
/// that runs the process (`svc.env`); links are resolved inside it.
/// The command Kovra assembles for a service (what `build_effective` puts in `cmd`), without the rest of the work.
pub fn default_command(env: &EnvPlan, svc: &PlannedService) -> String {
    let port_s = svc.port.map(|p| p.to_string()).unwrap_or_default();
    let url_s = svc.url.clone().unwrap_or_default();
    let tmpl = if svc.def.change_port == Some(false) || svc.port.is_none() {
        without_port_args(&svc.resolved.cmd)
    } else {
        svc.resolved.cmd.clone()
    };
    render_template(&tmpl, &[("port", port_s.as_str()), ("env", env.id.as_str()), ("url", url_s.as_str())])
}

/// The command as the UI shows it: `default_command` without the arguments that pass the port (`-- --port {{port}}`,
/// `-p {{port}}`, `--server.port={{port}}`), which Kovra fills in itself. The port is shown in its own column.
pub fn shown_command(env: &EnvPlan, svc: &PlannedService) -> String {
    let url_s = svc.url.clone().unwrap_or_default();
    render_template(&without_port_args(&svc.resolved.cmd), &[("env", env.id.as_str()), ("url", url_s.as_str())])
}

/// `cmd` without its `{{port}}` arguments: a token holding `{{port}}` goes, with the port flag before it
/// (`--port`, `-p`, `--server.port`), and a `--` left at the end.
pub fn without_port_args(cmd: &str) -> String {
    // `{{ port }}` is the same placeholder (render_template trims the name): mark it with a character no command has
    const MARK: char = '\u{1}';
    let cmd = render_template(cmd, &[("port", "\u{1}")]);
    let port_flag = |t: &str| t.starts_with('-') && !t.contains('=') && t != "--" && (t.eq_ignore_ascii_case("-p") || t.eq_ignore_ascii_case("--urls") || t.to_ascii_lowercase().contains("port"));
    let mut out: Vec<&str> = vec![];
    for t in cmd.split_whitespace() {
        if t.contains(MARK) {
            if !t.starts_with('-') && out.last().is_some_and(|p| port_flag(p)) {
                out.pop();
            }
            continue;
        }
        out.push(t);
    }
    while out.last() == Some(&"--") {
        out.pop();
    }
    out.join(" ")
}

pub fn build_effective(env: &EnvPlan, svc: &PlannedService) -> EffectiveService {
    let port_s = svc.port.map(|p| p.to_string()).unwrap_or_default();
    let url_s = svc.url.clone().unwrap_or_default();
    let vars = [("port", port_s.as_str()), ("env", env.id.as_str()), ("url", url_s.as_str())];

    let mut map: IndexMap<String, EffectiveVar> = IndexMap::new();
    let mut put = |name: &str, value: String, source: VarSource, from: Option<String>, mode: Option<LinkMode>| {
        map.insert(name.to_string(), EffectiveVar { name: name.to_string(), value, source, from, mode });
    };
    if let Some(p) = svc.def.profile.as_deref().filter(|p| !p.trim().is_empty()) {
        put("SPRING_PROFILES_ACTIVE", p.to_string(), VarSource::Service, None, None);
    }
    let mut links: Vec<EffectiveLink> = vec![];
    for l in &svc.def.links {
        if l.env.trim().is_empty() {
            continue;
        }
        let current = hints::read_config_value(Path::new(&svc.worktree), &svc.def.cwd, &l.env, svc.def.launcher.as_deref());
        let (state, value) = match env.find_service(&l.service) {
            Some(t) => match t.port {
                Some(_) if env.is_main && t.port_source == PortSource::Default => (LinkState::Same, None),
                Some(port) => link_value(l.mode(), l.host_or_default(), port, current.as_ref().map(|c| c.value.as_str())),
                None => (LinkState::NoPort, None),
            },
            // the target is not in this environment: nothing is set, the service connects as its project says
            None => (LinkState::NotInEnv, None),
        };
        if let Some(v) = &value {
            put(&l.env, v.clone(), VarSource::Link, Some(l.service.clone()), Some(l.mode()));
        }
        links.push(EffectiveLink {
            env: l.env.clone(),
            service: l.service.clone(),
            mode: l.mode(),
            state,
            value,
            project_value: current.as_ref().map(|c| c.value.clone()),
            project_file: current.map(|c| c.file),
            hint: None,
        });
    }
    if svc.def.change_port != Some(false)
        && let (PortControl::Env(name), Some(p)) = (&svc.resolved.control, svc.port)
    {
        put(name, p.to_string(), VarSource::Kovra, None, None);
    }
    // User's explicit service env vars win over auto-links and PortControl::Env.
    for (k, v) in &svc.def.env {
        put(k, render_template(v, &vars), VarSource::Service, None, None);
    }
    put("KOVRA_ENV", env.id.clone(), VarSource::Generic, None, None);
    if let Some(p) = svc.port {
        put("KOVRA_PORT", p.to_string(), VarSource::Generic, None, None);
    }
    // encoding / colour variables (process/encoding.rs): never override explicit or system values.
    let explicit: Vec<(String, String)> = map.values().map(|v| (v.name.clone(), v.value.clone())).collect();
    for (name, value) in process::encoding::injections(&explicit, &process::encoding::system_env) {
        map.insert(name.clone(), EffectiveVar { name, value, source: VarSource::Generic, from: None, mode: None });
    }

    EffectiveService {
        key: svc.key.clone(),
        repo: svc.repo.clone(),
        service: svc.service.clone(),
        cmd: default_command(env, svc),
        custom: svc.def.is_custom(),
        cwd: join_cwd(&svc.worktree, &svc.def.cwd),
        worktree: svc.worktree.clone(),
        port: svc.port,
        url: svc.url.clone(),
        wait_for: svc.def.wait_for.clone(),
        ready_log: svc.def.ready_log_pattern().map(|s| s.to_string()),
        env: map.into_values().collect(),
        links,
    }
}

/// Dependency-first ordering of everything reachable from `roots` (for "wait for another service").
/// `deps_of` returns the direct dependency keys of a node. Cycles are an error.
pub fn topo_order(
    roots: &[String],
    deps_of: &dyn Fn(&str) -> Result<Vec<String>, String>,
) -> Result<Vec<String>, String> {
    fn visit(
        node: &str,
        deps_of: &dyn Fn(&str) -> Result<Vec<String>, String>,
        state: &mut HashMap<String, bool>, // false = in progress, true = done
        path: &mut Vec<String>,
        out: &mut Vec<String>,
    ) -> Result<(), String> {
        match state.get(node) {
            Some(true) => return Ok(()),
            Some(false) => {
                let start = path.iter().position(|p| p == node).unwrap_or(0);
                let mut cyc: Vec<String> = path[start..].iter().map(|k| short_of(k)).collect();
                cyc.push(short_of(node));
                return Err(trf!("“等待另一个服务”的设置形成了环：{}", "The “wait for another service” settings form a loop: {}", cyc.join(" → ")));
            }
            None => {}
        }
        state.insert(node.to_string(), false);
        path.push(node.to_string());
        for d in deps_of(node)? {
            visit(&d, deps_of, state, path, out)?;
        }
        path.pop();
        state.insert(node.to_string(), true);
        out.push(node.to_string());
        Ok(())
    }
    let mut state = HashMap::new();
    let mut out = Vec::new();
    for r in roots {
        visit(r, deps_of, &mut state, &mut Vec::new(), &mut out)?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    #[test]
    fn shown_commands_leave_the_port_arguments_out() {
        for (cmd, shown) in [
            ("npm run dev -- --port {{port}}", "npm run dev"),
            ("npm run dev -- -p {{port}} --host", "npm run dev -- --host"),
            ("pnpm next dev -p {{port}}", "pnpm next dev"),
            (r".venv\Scripts\python.exe -m uvicorn app:app --reload --port {{port}}", r".venv\Scripts\python.exe -m uvicorn app:app --reload"),
            ("python manage.py runserver {{port}}", "python manage.py runserver"),
            ("mvnw spring-boot:run -Dspring-boot.run.arguments=--server.port={{port}}", "mvnw spring-boot:run"),
            ("python -m streamlit run app.py --server.port {{ port }}", "python -m streamlit run app.py"),
            ("node worker.js", "node worker.js"),
            ("node api.js --verbose 8080", "node api.js --verbose 8080"),
        ] {
            assert_eq!(without_port_args(cmd), shown, "{cmd}");
        }
    }

    use super::*;

    fn wt(path: &str, branch: Option<&str>) -> Worktree {
        Worktree {
            path: path.into(),
            head: None,
            branch: branch.map(|s| s.to_string()),
            bare: false,
            detached: branch.is_none(),
            prunable: false,
        }
    }

    fn vite() -> ServiceDef {
        ServiceDef { launcher: Some("vite".into()), port: Some(5173), ..Default::default() }
    }

    fn spring() -> ServiceDef {
        ServiceDef { launcher: Some("spring-boot-maven".into()), port: Some(8080), ..Default::default() }
    }

    /// `run.py` style: port hard-coded, cannot be given from outside.
    fn fixed(port: u16) -> ServiceDef {
        ServiceDef { launcher: Some("custom".into()), cmd: "python run.py".into(), port: Some(port), ..Default::default() }
    }

    fn repo(name: &str, services: &[(&str, ServiceDef)]) -> Repo {
        Repo {
            name: name.into(),
            path: format!("/code/{name}"),
            services: services.iter().map(|(n, d)| (n.to_string(), d.clone())).collect(),
        }
    }

    fn project(repos: Vec<Repo>) -> Project {
        Project { id: "p".into(), name: "P".into(), repos, ..Default::default() }
    }

    fn plan(p: &Project, wts: &[(&str, Vec<Worktree>)]) -> ProjectPlan {
        let map: HashMap<String, Vec<Worktree>> = wts.iter().map(|(n, l)| (n.to_string(), l.clone())).collect();
        plan_project(p, &map, &HashMap::new(), &|_| true, false).unwrap()
    }

    fn names(pl: &ProjectPlan) -> Vec<String> {
        pl.envs.iter().map(|e| e.name.clone()).collect()
    }

    // ---- small helpers ----

    #[test]
    fn slug_rules() {
        assert_eq!(slugify("feat/Login_V2"), "feat-login-v2");
        assert_eq!(slugify("--Hello World--"), "hello-world");
        assert_eq!(slugify("///"), "");
    }

    #[test]
    fn keys_roundtrip() {
        let k = service_key("demo", "login", "backend/api");
        assert_eq!(parse_key(&k), Some(("demo", "login", "backend/api")));
        assert_eq!(parse_key("nope"), None);
        assert_eq!(short_of(&k), "backend/api");
    }

    #[test]
    fn branch_helpers() {
        assert_eq!(strip_branch_prefix("feature/682-login"), "682-login");
        assert_eq!(strip_branch_prefix("fix/a/b"), "a/b");
        assert_eq!(strip_branch_prefix("main"), "main");
        assert_eq!(strip_branch_prefix("users/bob"), "users/bob");
        assert_eq!(number_tokens("feature/682-xxx"), vec!["682"]);
        assert_eq!(number_tokens("fix/1-a_20-b"), vec!["20"]);
        assert!(number_tokens("v2-release").is_empty());
        assert!(number_tokens("abc123").is_empty());
        assert_eq!(dir_suffix("web", "web_682").as_deref(), Some("682"));
        assert_eq!(dir_suffix("web", "Web-682-x").as_deref(), Some("682-x"));
        assert_eq!(dir_suffix("web", "other_682").as_deref(), Some("682"));
        assert_eq!(dir_suffix("my-web", "my-web"), None);
        assert_eq!(dir_suffix("web", "plain"), None);
    }

    // ---- 3.3 grouping ----

    #[test]
    fn grouping_level_1_same_branch() {
        let p = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        let pl = plan(
            &p,
            &[
                ("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/login"))]),
                ("api", vec![wt("/code/api", Some("main")), wt("/code/api-x", Some("feature/login"))]),
            ],
        );
        assert_eq!(names(&pl), vec!["主环境", "login"]);
        let e = &pl.envs[1];
        assert!(e.members.iter().all(|m| m.worktree.is_some()), "both repos have their own worktree");
        assert_eq!(e.services.len(), 2);
    }

    #[test]
    fn grouping_level_2_same_number() {
        let p = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        let pl = plan(
            &p,
            &[
                ("web", vec![wt("/code/web", Some("fix/683-x")), wt("/code/web_682", Some("feature/682-login"))]),
                ("api", vec![wt("/code/api", Some("main")), wt("/code/api_t", Some("bugfix/682-backend"))]),
            ],
        );
        assert_eq!(names(&pl), vec!["主环境", "682-login"], "grouped by the number 682");
        assert_eq!(pl.envs[1].id, "682-login");
        assert!(pl.envs[1].members.iter().all(|m| m.worktree.is_some()));
    }

    #[test]
    fn grouping_level_3_same_dir_suffix() {
        let p = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        let pl = plan(
            &p,
            &[
                ("web", vec![wt("/code/web", Some("main")), wt("/code/web_682", Some("alpha"))]),
                ("api", vec![wt("/code/api", Some("main")), wt("/code/api_682", Some("beta"))]),
            ],
        );
        assert_eq!(pl.envs.len(), 2);
        assert!(pl.envs[1].members.iter().all(|m| m.worktree.is_some()));
        assert_eq!(pl.envs[1].name, "alpha");
    }

    #[test]
    fn grouping_level_4_own_environment() {
        let p = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        let pl = plan(
            &p,
            &[
                ("web", vec![wt("/code/web", Some("main")), wt("/code/web_one", Some("alpha"))]),
                ("api", vec![wt("/code/api", Some("main")), wt("/code/api_two", Some("beta"))]),
            ],
        );
        assert_eq!(names(&pl), vec!["主环境", "alpha", "beta"]);
        // alpha only has the frontend: the backend is not in the environment at all
        let a = &pl.envs[1];
        assert!(a.members[0].worktree.is_some() && a.members[1].worktree.is_none());
        assert!(a.services.iter().all(|s| s.repo == "web"), "only its own services");
        assert!(a.find_service("api/api").is_none());
        assert!(a.services.iter().all(|s| s.key.starts_with("p::alpha::")), "no process of the main environment");
    }

    #[test]
    fn branch_beats_number_beats_suffix_and_one_worktree_per_repo() {
        let p = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        let pl = plan(
            &p,
            &[
                (
                    "web",
                    vec![
                        wt("/code/web", Some("main")),
                        wt("/code/web_a", Some("feature/682-a")),
                        wt("/code/web_b", Some("feature/682-b")),
                    ],
                ),
                ("api", vec![wt("/code/api", Some("main")), wt("/code/api_c", Some("feature/682-b"))]),
            ],
        );
        // api's 682-b has the identical branch of web_b (level 1) although web_a shares the number
        assert_eq!(pl.envs.len(), 3);
        let b = pl.envs.iter().find(|e| e.name == "682-b").unwrap();
        assert!(b.members.iter().all(|m| m.worktree.is_some()));
        let a = pl.envs.iter().find(|e| e.name == "682-a").unwrap();
        assert!(a.members[1].worktree.is_none());
    }

    #[test]
    fn detached_worktree_uses_directory_name() {
        let p = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        let pl = plan(
            &p,
            &[
                ("web", vec![wt("/code/web", Some("main")), wt("/code/web_hotfix", None)]),
                ("api", vec![wt("/code/api", Some("main"))]),
            ],
        );
        assert_eq!(names(&pl), vec!["主环境", "web_hotfix"]);
        assert_eq!(pl.envs[1].id, "web-hotfix");
        // a detached worktree can still join through its directory suffix
        let pl = plan(
            &p,
            &[
                ("web", vec![wt("/code/web", Some("main")), wt("/code/web_682", None)]),
                ("api", vec![wt("/code/api", Some("main")), wt("/code/api_682", None)]),
            ],
        );
        assert_eq!(pl.envs.len(), 2);
        assert!(pl.envs[1].members.iter().all(|m| m.worktree.is_some()));
    }

    #[test]
    fn single_repo_every_worktree_is_an_environment() {
        let p = project(vec![repo("web", &[("dev", vite())])]);
        let pl = plan(
            &p,
            &[(
                "web",
                vec![
                    wt("/code/web", Some("main")),
                    wt("/code/web_a", Some("feature/682-a")),
                    wt("/code/web_b", Some("fix/682-b")),
                ],
            )],
        );
        assert_eq!(names(&pl), vec!["主环境", "682-a", "682-b"], "no number based grouping with one repository");
        assert!(pl.envs[1].services.iter().all(|s| s.repo == "web"));
    }

    #[test]
    fn bare_and_prunable_worktrees_are_ignored() {
        let p = project(vec![repo("web", &[("dev", vite())])]);
        let mut gone = wt("/code/gone", Some("old"));
        gone.prunable = true;
        let mut bare = wt("/code/bare", None);
        bare.bare = true;
        let pl = plan(&p, &[("web", vec![wt("/code/web", Some("main")), gone, bare])]);
        assert_eq!(pl.envs.len(), 1);
    }

    // ---- manual adjustments ----

    /// Apply what planning wants remembered, as the supervisor does.
    fn remember(p: &mut Project, pl: &ProjectPlan) {
        for u in &pl.records {
            u.apply(&mut p.envs);
        }
    }

    #[test]
    fn first_discovery_is_remembered_and_a_branch_switch_changes_nothing() {
        let mut p = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        let before = [
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_682", Some("feature/682-login"))]),
            ("api", vec![wt("/code/api", Some("main")), wt("/code/api_682", Some("feature/682-login"))]),
        ];
        let pl = plan(&p, &before);
        assert_eq!(pl.records.len(), 1, "one new group is remembered");
        remember(&mut p, &pl);
        assert!(p.envs[0].auto);
        assert_eq!(p.envs[0].id, "682-login");
        let first: Vec<(String, String, Vec<Option<String>>)> = pl
            .envs
            .iter()
            .map(|e| (e.id.clone(), e.name.clone(), e.members.iter().map(|m| m.worktree.clone()).collect()))
            .collect();

        // the user switches both worktrees to unrelated branches: same environment, same name and id
        let after = [
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_682", Some("hotfix/other"))]),
            ("api", vec![wt("/code/api", Some("develop")), wt("/code/api_682", Some("release/2"))]),
        ];
        let pl2 = plan(&p, &after);
        assert!(pl2.records.is_empty(), "nothing new to remember: {:?}", pl2.records);
        let second: Vec<(String, String, Vec<Option<String>>)> = pl2
            .envs
            .iter()
            .map(|e| (e.id.clone(), e.name.clone(), e.members.iter().map(|m| m.worktree.clone()).collect()))
            .collect();
        assert_eq!(first, second);
        let env = &pl2.envs[1];
        assert_eq!(env.source, EnvSource::Auto);
        assert_eq!(env.members[0].branch.as_deref(), Some("hotfix/other"), "the branch shown is the current one");
        assert_eq!(env.services[0].key, "p::682-login::web/dev", "the service key does not move");
        assert_eq!(pl2.envs[0].members[1].branch.as_deref(), Some("develop"));
    }

    #[test]
    fn without_remembering_a_switch_would_regroup_which_is_why_it_is_remembered() {
        // the old behaviour, for contrast: nothing stored, the name follows the branch
        let p = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        let a = plan(&p, &[("web", vec![wt("/code/web", Some("main")), wt("/code/web_x", Some("feature/aaa"))]), ("api", vec![wt("/code/api", Some("main"))])]);
        let b = plan(&p, &[("web", vec![wt("/code/web", Some("main")), wt("/code/web_x", Some("feature/bbb"))]), ("api", vec![wt("/code/api", Some("main"))])]);
        assert_ne!(a.envs[1].id, b.envs[1].id);
        assert_eq!(a.records.len(), 1, "so the first plan asks to remember the group");
    }

    #[test]
    fn a_worktree_found_later_joins_an_environment_grouped_earlier() {
        let mut p = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        let l1 = [
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/682-a"))]),
            ("api", vec![wt("/code/api", Some("main"))]),
        ];
        let pl = plan(&p, &l1);
        remember(&mut p, &pl);
        assert_eq!(p.envs.len(), 1);
        // api_a appears with the same branch: it joins the environment the web worktree is in
        let l2 = [
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/682-a"))]),
            ("api", vec![wt("/code/api", Some("main")), wt("/code/api_a", Some("feature/682-a"))]),
        ];
        let pl = plan(&p, &l2);
        assert_eq!(pl.envs.len(), 2);
        assert!(pl.envs[1].members.iter().all(|m| m.worktree.is_some()));
        assert!(matches!(pl.records.as_slice(), [RecordUpdate::Attach { repo, .. }] if repo == "api"));
        remember(&mut p, &pl);
        assert_eq!(p.envs[0].members["api"].as_deref().map(norm_path).as_deref(), Some("/code/api_a"));
        // and once remembered it stays, whatever branch it is on later
        let l3 = [
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("x"))]),
            ("api", vec![wt("/code/api", Some("main")), wt("/code/api_a", Some("y"))]),
        ];
        let pl = plan(&p, &l3);
        assert!(pl.records.is_empty());
        assert_eq!(pl.envs.len(), 2);
        // a worktree that does not match anything stands alone and does not disturb the others
        let l4 = [
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("x")), wt("/code/web_z", Some("zzz"))]),
            ("api", vec![wt("/code/api", Some("main")), wt("/code/api_a", Some("y"))]),
        ];
        let pl = plan(&p, &l4);
        assert_eq!(pl.envs.len(), 3);
        assert!(matches!(pl.records.as_slice(), [RecordUpdate::Add(r)] if r.name.as_deref() == Some("zzz")));
    }

    #[test]
    fn remembered_automatic_environments_are_dropped_when_their_worktrees_are_gone() {
        let mut p = project(vec![repo("web", &[("dev", vite())])]);
        let l = [("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/a"))])];
        let pl = plan(&p, &l);
        remember(&mut p, &pl);
        assert_eq!(p.envs.len(), 1);
        let gone = [("web", vec![wt("/code/web", Some("main"))])];
        let pl = plan(&p, &gone);
        assert_eq!(pl.envs.len(), 1);
        assert_eq!(pl.records, vec![RecordUpdate::Drop(p.envs[0].clone())]);
        // a repository that could not be read says nothing about its worktrees
        let map: HashMap<String, Vec<Worktree>> = HashMap::new();
        let broken: HashMap<String, String> = [("web".to_string(), "boom".to_string())].into();
        let pl = plan_project(&p, &map, &broken, &|_| true, false).unwrap();
        assert!(pl.records.is_empty());
        // one that was created in Kovra goes the same way
        let mut p2 = p.clone();
        p2.envs[0].auto = false;
        let pl = plan(&p2, &gone);
        assert_eq!(pl.records, vec![RecordUpdate::Drop(p2.envs[0].clone())]);
        remember(&mut p2, &pl);
        assert!(p2.envs.is_empty());
        // a folder that is only missing (git still lists the worktree) or whose drive is not there may come back
        let mut missing = wt("/code/web_a", Some("feature/a"));
        missing.prunable = true;
        for auto in [true, false] {
            p.envs[0].auto = auto;
            let pl = plan(&p, &[("web", vec![wt("/code/web", Some("main")), missing.clone()])]);
            assert!(pl.records.is_empty() && pl.envs.len() == 1, "remembered, not shown");
        }
        let away = if cfg!(windows) { (b'D'..=b'Z').rev().map(|c| format!("{}:\\", c as char)).find(|r| !Path::new(r).exists()) } else { Some("/Volumes/not-plugged-in/".into()) };
        if let Some(root) = away {
            p.envs[0].members.insert("web".into(), Some(format!("{root}web_a")));
            assert!(plan(&p, &gone).records.is_empty());
        }
    }

    fn rec(id: &str, name: &str, web: &str) -> EnvRecord {
        EnvRecord { id: id.into(), name: Some(name.into()), members: [("web".to_string(), Some(web.to_string()))].into(), ..Default::default() }
    }

    #[test]
    fn leftover_and_doubled_records_heal() {
        let base = project(vec![repo("web", &[("dev", vite())])]);
        let live = [("web", vec![wt("/code/web", Some("main")), wt("/code/web_b", Some("feature/b")), wt("/code/web_c", Some("feature/c"))])];
        let healed = |envs: Vec<EnvRecord>| {
            let mut p = Project { envs, ..base.clone() };
            let pl = plan(&p, &live);
            remember(&mut p, &pl);
            let again = plan(&p, &live);
            assert!(again.records.is_empty(), "healed once: {:?}", again.records);
            assert_eq!(names(&pl), names(&again));
            let ids: Vec<&String> = pl.envs.iter().map(|e| &e.id).collect();
            assert_eq!(ids.iter().collect::<HashSet<_>>().len(), ids.len(), "{ids:?}");
            p.envs
        };
        let c = || rec("c", "c", "/code/web_c");
        // the worktree was removed outside, then the environment was created again: in another folder, or in the same one
        assert_eq!(healed(vec![rec("login", "login", "/code/web_a"), rec("login", "login", "/code/web_b"), c()]), [rec("login", "login", "/code/web_b"), c()]);
        let first = EnvRecord { hidden: true, ..rec("login", "Renamed", "/code/web_b") };
        assert_eq!(healed(vec![first.clone(), rec("login", "login", "/code/web_b"), c()]), [first, c()], "the one that took the renaming and hiding stays");
        assert_eq!(healed(vec![rec("login", "login", "/code/web_b"), rec("login", "login", "/code/web_b"), c()]).len(), 2);
        // two that are both there keep their worktrees, the second one gets an id of its own
        assert_eq!(healed(vec![rec("x", "x", "/code/web_b"), rec("x", "y", "/code/web_c")]), [rec("x", "x", "/code/web_b"), rec("x-2", "y", "/code/web_c")]);
    }

    #[test]
    fn a_record_that_is_away_gives_its_id_to_the_one_that_is_there() {
        let mut p = project(vec![repo("web", &[("dev", vite())])]);
        p.envs = vec![rec("x", "x", "/code/web_a"), rec("x", "x", "/code/web_b")];
        let mut missing = wt("/code/web_a", Some("feature/a"));
        missing.prunable = true;
        let pl = plan(&p, &[("web", vec![wt("/code/web", Some("main")), missing, wt("/code/web_b", Some("feature/b"))])]);
        assert_eq!(pl.find_env("x").unwrap().members[0].worktree.clone(), Some(native_path("/code/web_b")));
        remember(&mut p, &pl);
        assert_eq!(p.envs, [rec("x-2", "x", "/code/web_a"), rec("x", "x", "/code/web_b")], "nothing is forgotten");
    }

    #[test]
    fn what_is_left_of_a_deleted_worktree_keeps_its_environment_in_the_list() {
        let d = tempfile::tempdir().unwrap();
        let left = d.path().join("web_a");
        std::fs::create_dir(&left).unwrap();
        let mut p = project(vec![repo("web", &[("dev", vite())])]);
        p.envs = vec![EnvRecord {
            id: "a".into(),
            name: Some("a".into()),
            members: [("web".to_string(), None)].into(),
            leftovers: [("web".to_string(), Leftover { path: left.to_string_lossy().into(), since_ms: 1 })].into(),
            ..Default::default()
        }];
        let main = [("web", vec![wt("/code/web", Some("main"))])];
        let pl = plan(&p, &main);
        let e = pl.find_env("a").unwrap();
        assert!(e.services.is_empty() && e.members[0].worktree.is_none() && e.members[0].leftover.is_some());
        std::fs::remove_dir(&left).unwrap();
        assert_eq!(plan(&p, &main).records, [RecordUpdate::Drop(p.envs[0].clone())], "removed by hand: nothing to keep it for");
    }

    #[test]
    fn ids_of_new_environments_are_free() {
        let used: HashSet<String> = ["env", "a-b"].map(String::from).into();
        assert_eq!(free_env_id("登录", &used), "env-2");
        assert_eq!(free_env_id("a.b", &used), "a-b-2");
        assert_eq!(free_env_id("Main", &used), "main-2");
        assert_eq!(free_env_id("682-login", &used), "682-login");
    }

    #[test]
    fn assign_prefers_existing_environments_and_respects_one_worktree_per_repo() {
        let names: Vec<String> = vec!["web".into(), "api".into()];
        let gm = |repo: usize, path: &str, b: &str| GroupMember { repo, wt: wt(path, Some(b)) };
        let existing = vec![vec![gm(0, "/code/web_a", "feature/682-a")]];
        let items = vec![gm(1, "/code/api_a", "feature/682-a"), gm(1, "/code/api_b", "feature/682-b"), gm(0, "/code/web_c", "feature/682-c")];
        let a = assign_worktrees(&names, &existing, &items);
        assert_eq!(a[0], Assignment { existing: Some(0), items: vec![0] });
        // api_b: the existing environment already has an api; web_c: web is taken in it too
        assert!(a.iter().skip(1).all(|x| x.existing.is_none()));
        assert_eq!(a.iter().map(|x| x.items.len()).sum::<usize>(), 3);
    }

    #[test]
    fn manual_record_beats_automatic_rules() {
        let mut p = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        let list = [
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/login"))]),
            ("api", vec![wt("/code/api", Some("main")), wt("/code/api_a", Some("feature/login"))]),
        ];
        assert_eq!(plan(&p, &list).envs.len(), 2, "automatic: one environment");
        // the user splits it: web_a becomes its own environment, api stays out of it
        p.envs.push(EnvRecord {
            id: "login".into(),
            name: Some("登录".into()),
            hidden: false,
            auto: false,
            members: BTreeMap::from([("web".into(), Some("/code/web_a".into())), ("api".into(), None)]),
            ..Default::default()
        });
        let pl = plan(&p, &list);
        assert_eq!(names(&pl), vec!["主环境", "登录", "login"], "api_a leaves the group and stands alone");
        assert_eq!(pl.envs[2].id, "login-2", "the id cannot clash with the record's");
        let rec = &pl.envs[1];
        assert_eq!(rec.source, EnvSource::Record);
        assert!(rec.members[1].worktree.is_none());
        assert_eq!(pl.envs[2].members[0].worktree, None);
        // a record whose worktrees vanished disappears
        let pl = plan(&p, &[("web", vec![wt("/code/web", Some("main"))]), ("api", vec![wt("/code/api", Some("main"))])]);
        assert_eq!(pl.envs.len(), 1);
    }

    #[test]
    fn hidden_records_are_listed_but_not_planned() {
        let mut p = project(vec![repo("web", &[("dev", vite())])]);
        p.envs.push(EnvRecord {
            id: "a".into(),
            name: None,
            hidden: true,
            auto: false,
            members: BTreeMap::from([("web".into(), Some("/code/web_a".into()))]),
            ..Default::default()
        });
        let pl = plan(&p, &[("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/a"))])]);
        assert_eq!(pl.envs.len(), 1);
        assert_eq!(pl.hidden.len(), 1);
        assert_eq!(pl.hidden[0].name, "a");
    }

    #[test]
    fn manual_member_can_point_at_the_main_directory() {
        let mut p = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        p.envs.push(EnvRecord {
            id: "x".into(),
            name: None,
            hidden: false,
            auto: false,
            members: BTreeMap::from([("web".into(), Some("/code/web_a".into())), ("api".into(), Some("/code/api".into()))]),
            ..Default::default()
        });
        let pl = plan(
            &p,
            &[
                ("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/a"))]),
                ("api", vec![wt("/code/api", Some("main"))]),
            ],
        );
        let x = pl.find_env("x").unwrap();
        assert!(x.members[1].worktree.is_some());
        let api = x.services.iter().find(|s| s.repo == "api").unwrap();
        assert!(api.key.starts_with("p::x::"), "an explicit worktree means an own service");
        assert_eq!(api.port, Some(8080), "the main directory keeps the default port");
    }

    // ---- 4 ports ----

    #[test]
    fn ports_default_for_main_allocated_for_others_and_remembered() {
        let p = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        let list = [
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/aa")), wt("/code/web_b", Some("feature/bb"))]),
            ("api", vec![wt("/code/api", Some("main")), wt("/code/api_a", Some("feature/aa"))]),
        ];
        let pl = plan(&p, &list);
        let main = pl.main().unwrap();
        assert_eq!(main.find_service("web/dev").unwrap().port, Some(5173));
        assert_eq!(main.find_service("api/api").unwrap().port, Some(8080));
        let a = pl.find_env("aa").unwrap();
        assert_eq!(a.find_service("web/dev").unwrap().port, Some(5183), "default + step 10");
        assert_eq!(a.find_service("api/api").unwrap().port, Some(8090));
        let b = pl.find_env("bb").unwrap();
        assert_eq!(b.find_service("web/dev").unwrap().port, Some(5193), "5183 is taken by another environment");
        assert!(b.find_service("api/api").is_none(), "no worktree of api: not in the environment");
        assert_eq!(pl.ports["/code/web_a"]["web/dev"], 5183);
        assert_eq!(pl.ports.len(), 3);

        // remembered: feed the map back in, drop the first environment, nothing moves
        let mut p2 = p.clone();
        p2.ports = pl.ports.clone();
        let list2 = [
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_b", Some("feature/bb"))]),
            ("api", vec![wt("/code/api", Some("main"))]),
        ];
        let pl2 = plan(&p2, &list2);
        assert_eq!(pl2.find_env("bb").unwrap().find_service("web/dev").unwrap().port, Some(5193));
        assert!(!pl2.ports.contains_key("/code/web_a"), "ports of vanished worktrees are dropped");
        // and the freed 5183 is handed to the next new worktree
        let mut list3 = list2.to_vec();
        list3[0].1.push(wt("/code/web_c", Some("feature/cc")));
        let pl3 = plan(&p2, &list3);
        assert_eq!(pl3.find_env("cc").unwrap().find_service("web/dev").unwrap().port, Some(5183));
    }

    #[test]
    fn allocation_skips_ports_that_are_busy() {
        let p = project(vec![repo("web", &[("dev", vite())])]);
        let map = HashMap::from([("web".to_string(), vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/aa"))])]);
        let pl = plan_project(&p, &map, &HashMap::new(), &|port| port != 5183 && port != 5193, false).unwrap();
        assert_eq!(pl.find_env("aa").unwrap().find_service("web/dev").unwrap().port, Some(5203));
    }

    #[test]
    fn fixed_port_services_only_exist_in_the_main_environment() {
        let p = project(vec![
            repo("web", &[("dev", vite())]),
            repo("auth", &[("api", fixed(8000))]),
            repo("api", &[("api", spring()), ("worker", ServiceDef::custom("python w.py"))]),
        ]);
        let list = [
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/aa"))]),
            ("auth", vec![wt("/code/auth", Some("main")), wt("/code/auth_a", Some("feature/aa"))]),
            ("api", vec![wt("/code/api", Some("main"))]),
        ];
        let pl = plan(&p, &list);
        let main = pl.main().unwrap();
        let auth = main.find_service("auth/api").unwrap();
        assert_eq!(auth.single, Some(SingleReason::PortFixed));
        assert_eq!(auth.port, Some(8000));
        let a = pl.find_env("aa").unwrap();
        assert!(a.find_service("auth/api").is_none(), "even with a worktree of its own, a single instance service only exists in main");
        let m = a.members.iter().find(|m| m.repo == "auth").unwrap();
        assert!(m.worktree.is_some(), "the worktree is a member (for editing code)");
        assert_eq!(m.single_omitted.len(), 1);
        assert_eq!(m.single_omitted[0].service, "auth/api");
        assert_eq!(m.single_omitted[0].single, SingleReason::PortFixed);
        // a service without any port is not restricted
        let worker = main.find_service("api/worker").unwrap();
        assert_eq!(worker.single, None);
        assert_eq!(worker.port, None);
        // web is its own
        assert!(a.find_service("web/dev").is_some());
        assert!(a.find_service("api/worker").is_none(), "api has no worktree in aa");
    }

    #[test]
    fn single_instance_rules() {
        let d = |def: ServiceDef| {
            let r = resolve(&def, Path::new("/nonexistent"), false);
            single_info(&def, &r)
        };
        assert_eq!(d(fixed(8000)), Some(SingleReason::PortFixed));
        // env variable given: movable
        let mut def = fixed(8001);
        def.port_env = Some("IMAGE_API_PORT".into());
        assert_eq!(d(def.clone()), None);
        // the user forbids it
        def.change_port = Some(false);
        assert_eq!(d(def), Some(SingleReason::Setting));
        // {{port}} in the command
        let mut def = ServiceDef::custom("node s.js --port {{port}}");
        def.port = Some(3000);
        assert_eq!(d(def), None);
        // launchers know how to pass a port
        assert_eq!(d(vite()), None);
        assert_eq!(d(spring()), None);
        // no port at all
        assert_eq!(d(ServiceDef::custom("node w.js")), None);
    }

    // ---- 4 ports chosen by the user ----

    fn with_user_port(mut p: Project, wt: &str, svc: &str, port: u16) -> Project {
        p.user_ports.entry(wt.into()).or_default().insert(svc.into(), port);
        p
    }

    #[test]
    fn a_port_chosen_for_the_main_environment_replaces_the_project_default() {
        let mut api = spring();
        api.port_env = Some("SERVER_PORT".into());
        let mut web = vite();
        web.links = vec![Link { env: "VITE_API_PROXY_TARGET".into(), service: "api/api".into(), host: None, auto: false, mode: None }];
        let p = project(vec![repo("web", &[("dev", web)]), repo("api", &[("api", api)])]);
        let p = with_user_port(p, "/code/api", "api/api", 9100);
        let list = [("web", vec![wt("/code/web", Some("main"))]), ("api", vec![wt("/code/api", Some("main"))])];
        let pl = plan(&p, &list);
        let main = pl.main().unwrap();
        let svc = main.find_service("api/api").unwrap();
        assert_eq!((svc.port, svc.port_source), (Some(9100), PortSource::User));
        assert_eq!(main.find_service("web/dev").unwrap().port_source, PortSource::Default);
        // the program is told through its port variable, and the service that connects to it follows
        let get = |eff: &EffectiveService, n: &str| eff.env.iter().find(|v| v.name == n).map(|v| v.value.clone());
        let eff = build_effective(main, svc);
        assert_eq!(get(&eff, "SERVER_PORT").as_deref(), Some("9100"));
        assert_eq!(get(&eff, "KOVRA_PORT").as_deref(), Some("9100"));
        let eff = build_effective(main, main.find_service("web/dev").unwrap());
        assert_eq!(get(&eff, "VITE_API_PROXY_TARGET").as_deref(), Some("http://127.0.0.1:9100"));
        // and a command that carries {{port}} gets it too
        let p = with_user_port(project(vec![repo("web", &[("dev", vite())])]), "/code/web", "web/dev", 5999);
        let pl = plan(&p, &[("web", vec![wt("/code/web", Some("main"))])]);
        let main = pl.main().unwrap();
        assert!(build_effective(main, main.find_service("web/dev").unwrap()).cmd.contains("--port 5999"));
    }

    #[test]
    fn allocation_never_touches_a_chosen_port_and_hands_out_nothing_that_is_chosen() {
        let p = project(vec![repo("web", &[("dev", vite())])]);
        // bb chose the port that the automatic allocation would give aa; cc chose one outside the pattern
        let p = with_user_port(p, "/code/web_b", "web/dev", 5183);
        let p = with_user_port(p, "/code/web_c", "web/dev", 6000);
        let list = [(
            "web",
            vec![
                wt("/code/web", Some("main")),
                wt("/code/web_a", Some("feature/aa")),
                wt("/code/web_b", Some("feature/bb")),
                wt("/code/web_c", Some("feature/cc")),
            ],
        )];
        let pl = plan(&p, &list);
        let port = |id: &str| {
            let s = pl.find_env(id).unwrap().find_service("web/dev").unwrap().clone();
            (s.port, s.port_source)
        };
        assert_eq!(port("aa"), (Some(5193), PortSource::Auto), "5183 is chosen by another environment");
        assert_eq!(port("bb"), (Some(5183), PortSource::User));
        assert_eq!(port("cc"), (Some(6000), PortSource::User));
        assert_eq!(pl.user_ports["/code/web_b"]["web/dev"], 5183);
        assert!(!pl.ports.contains_key("/code/web_b"), "a chosen port is not an allocation");
        // chosen ports of worktrees that are gone are dropped
        let pl = plan(&p, &[("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/aa"))])]);
        assert!(pl.user_ports.is_empty());
        // the main environment's choice is kept out of the way as well
        let p = with_user_port(project(vec![repo("web", &[("dev", vite())])]), "/code/web", "web/dev", 5183);
        let pl = plan(&p, &[("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/aa"))])]);
        assert_eq!(pl.find_env("aa").unwrap().find_service("web/dev").unwrap().port, Some(5193), "main chose 5183");
    }

    #[test]
    fn a_chosen_port_is_ignored_for_services_that_cannot_take_one() {
        let p = project(vec![repo("auth", &[("api", fixed(8000))])]);
        let p = with_user_port(p, "/code/auth", "auth/api", 9000);
        let pl = plan(&p, &[("auth", vec![wt("/code/auth", Some("main"))])]);
        let s = pl.main().unwrap().find_service("auth/api").unwrap();
        assert_eq!((s.port, s.port_source), (Some(8000), PortSource::Default));
    }

    #[test]
    fn a_frontend_follows_the_chosen_port_of_its_own_backend_only() {
        let mut web = vite();
        web.links = vec![Link { env: "VITE_API_PROXY_TARGET".into(), service: "api/api".into(), host: None, auto: false, mode: None }];
        let mut api = spring();
        api.port_env = Some("SERVER_PORT".into());
        let p = project(vec![repo("web", &[("dev", web)]), repo("api", &[("api", api)])]);
        let list = [
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/aa"))]),
            ("api", vec![wt("/code/api", Some("main")), wt("/code/api_a", Some("feature/aa"))]),
        ];
        let target = |p: &Project| {
            let pl = plan(p, &list);
            let a = pl.find_env("aa").unwrap();
            let eff = build_effective(a, a.find_service("web/dev").unwrap());
            eff.env.iter().find(|v| v.name == "VITE_API_PROXY_TARGET").map(|v| v.value.clone())
        };
        assert_eq!(target(&p).as_deref(), Some("http://127.0.0.1:8090"));
        let own = with_user_port(p.clone(), "/code/api_a", "api/api", 9090);
        assert_eq!(target(&own).as_deref(), Some("http://127.0.0.1:9090"), "its own backend");
        // restoring: nothing is chosen any more, the automatic port is handed out again
        assert_eq!(target(&p).as_deref(), Some("http://127.0.0.1:8090"));
        // an environment that only has its own frontend sets nothing: the backend is not in it
        let list2 = [
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/aa"))]),
            ("api", vec![wt("/code/api", Some("main"))]),
        ];
        let p3 = with_user_port(p.clone(), "/code/api", "api/api", 9100);
        let pl = plan(&p3, &list2);
        let a = pl.find_env("aa").unwrap();
        let eff = build_effective(a, a.find_service("web/dev").unwrap());
        assert!(eff.env.iter().all(|v| v.name != "VITE_API_PROXY_TARGET"), "link not set when the target is not in the environment");
        assert_eq!(eff.links[0].state, LinkState::NotInEnv);
        assert!(eff.links[0].value.is_none());
    }

    // ---- launch configuration / links ----

    #[test]
    fn effective_variables_ports_and_links() {
        let mut web = vite();
        web.links = vec![
            Link { env: "VITE_API_PROXY_TARGET".into(), service: "api/api".into(), host: Some("127.0.0.1".into()), auto: true, mode: None },
            Link { env: "VITE_AUTH_SERVICE_PROXY_TARGET".into(), service: "auth/api".into(), host: None, auto: true, mode: None },
        ];
        web.env.insert("MODE".into(), "{{env}}-{{port}}".into());
        let mut api = spring();
        api.port_env = Some("SERVER_PORT".into());
        api.profile = Some("dev".into());
        let p = project(vec![repo("web", &[("dev", web)]), repo("api", &[("api", api)]), repo("auth", &[("api", fixed(8000))])]);
        let list = [
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/aa"))]),
            ("api", vec![wt("/code/api", Some("main")), wt("/code/api_a", Some("feature/aa"))]),
            ("auth", vec![wt("/code/auth", Some("main"))]),
        ];
        let pl = plan(&p, &list);
        let a = pl.find_env("aa").unwrap();
        let get = |eff: &EffectiveService, n: &str| eff.env.iter().find(|v| v.name == n).map(|v| v.value.clone());

        let web_a = a.find_service("web/dev").unwrap();
        let eff = build_effective(a, web_a);
        assert_eq!(get(&eff, "VITE_API_PROXY_TARGET").as_deref(), Some("http://127.0.0.1:8090"), "own backend");
        assert_eq!(get(&eff, "VITE_AUTH_SERVICE_PROXY_TARGET"), None, "auth is not in this environment: nothing is set");
        assert_eq!(eff.links.iter().find(|l| l.service == "auth/api").unwrap().state, LinkState::NotInEnv);
        assert_eq!(get(&eff, "MODE").as_deref(), Some("aa-5183"));
        assert_eq!(get(&eff, "KOVRA_PORT").as_deref(), Some("5183"));
        assert!(eff.cmd.contains("--port 5183"), "{}", eff.cmd);
        assert!(!eff.cmd.contains("{{"));

        let api_a = a.find_service("api/api").unwrap();
        let eff = build_effective(a, api_a);
        assert_eq!(get(&eff, "SERVER_PORT").as_deref(), Some("8090"));
        assert_eq!(get(&eff, "SPRING_PROFILES_ACTIVE").as_deref(), Some("dev"));

        // the main environment does not override links whose targets are on their default ports
        let main = pl.main().unwrap();
        let eff = build_effective(main, main.find_service("web/dev").unwrap());
        assert_eq!(get(&eff, "VITE_API_PROXY_TARGET"), None);
        assert_eq!(eff.links.iter().find(|l| l.service == "api/api").unwrap().state, LinkState::Same);
        assert!(eff.cmd.contains("--port 5173"));

        // auth is also on its default port in main: not overridden either
        assert_eq!(get(&eff, "VITE_AUTH_SERVICE_PROXY_TARGET"), None);
        assert_eq!(eff.links.iter().find(|l| l.service == "auth/api").unwrap().state, LinkState::Same);
        assert!(a.find_service("auth/api").is_none());
        let auth = main.find_service("auth/api").unwrap();
        let eff = build_effective(main, auth);
        assert_eq!(eff.key, "p::main::auth/api");
        assert_eq!(eff.port, Some(8000));
    }

    #[test]
    fn url_ports() {
        assert_eq!(url_port("http://127.0.0.1:8000"), Some(8000));
        assert_eq!(url_port("http://localhost:8000/api/"), Some(8000));
        assert_eq!(url_port("http://user@host:81?x=1"), Some(81));
        assert_eq!(url_port("http://[::1]:9000"), Some(9000));
        assert_eq!(url_port("https://example.com/x"), Some(443));
        assert_eq!(url_port("localhost:7000"), Some(7000));
        assert_eq!(url_port("just-a-name"), None);
    }

    #[test]
    fn the_hint_says_where_the_project_value_sends_requests() {
        let p = project(vec![repo("auth", &[("api", fixed(8000))])]);
        let pl = plan(&p, &[("auth", vec![wt("/code/auth", Some("main"))])]);
        let auth = pl.main().unwrap().find_service("auth/api").unwrap();
        let cfg = Some("http://127.0.0.1:8000");
        let up = link_hint("auth", cfg, Some((auth, true)));
        assert_eq!((up.kind, up.warn), (HintKind::Running, false));
        assert_eq!(up.message, "请求会发到主环境的 auth（端口 8000，运行中）");
        let down = link_hint("auth", cfg, Some((auth, false)));
        assert_eq!((down.kind, down.warn), (HintKind::Stopped, true));
        assert_eq!(down.message, "主环境的 auth 没在运行（配置指向端口 8000）");
        let other = link_hint("auth", Some("http://127.0.0.1:8010"), Some((auth, true)));
        assert_eq!((other.kind, other.warn), (HintKind::OtherPort, true));
        assert_eq!(other.message, "配置指向端口 8010，但主环境的 auth 现在在端口 8000");
        for unreadable in [link_hint("auth", None, Some((auth, true))), link_hint("auth", Some("nonsense"), Some((auth, true))), link_hint("auth", cfg, None)] {
            assert_eq!((unreadable.kind, unreadable.warn), (HintKind::Unknown, false));
            assert_eq!(unreadable.message, "按项目配置，Kovra 不设置");
        }
    }

    #[test]
    fn broken_repo_is_marked_not_fatal() {
        let p = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        let map = HashMap::from([("web".to_string(), vec![wt("/code/web", Some("main"))])]);
        let broken = HashMap::from([("api".to_string(), "目录不存在".to_string())]);
        let pl = plan_project(&p, &map, &broken, &|_| true, false).unwrap();
        let api = pl.main().unwrap().find_service("api/api").unwrap();
        assert_eq!(api.error.as_deref(), Some("目录不存在"));
        assert!(pl.main().unwrap().find_service("web/dev").unwrap().error.is_none());
    }

    #[test]
    fn template_rendering() {
        let v = [("port", "8080"), ("env", "feat-x"), ("url", "http://u")];
        assert_eq!(render_template("a {{port}} {{ env }} {{url}}", &v), "a 8080 feat-x http://u");
        assert_eq!(render_template("{{nope}} x", &v), "{{nope}} x");
        assert_eq!(render_template("open {{port", &v), "open {{port");
    }

    #[test]
    fn cwd_is_joined_to_worktree() {
        assert_eq!(join_cwd("/a/b", ""), "/a/b");
        assert!(norm_path(&join_cwd("/a/b", "sub/dir")).ends_with("/a/b/sub/dir"));
    }

    #[test]
    fn topo_sorts_and_detects_cycles() {
        let graph: HashMap<&str, Vec<&str>> =
            HashMap::from([("web", vec!["api"]), ("api", vec!["auth", "db"]), ("auth", vec![]), ("db", vec![])]);
        let deps = |k: &str| -> Result<Vec<String>, String> { Ok(graph[k].iter().map(|s| s.to_string()).collect()) };
        let order = topo_order(&["web".to_string()], &deps).unwrap();
        let pos = |n: &str| order.iter().position(|x| x == n).unwrap();
        assert!(pos("auth") < pos("api") && pos("db") < pos("api") && pos("api") < pos("web"));
        assert_eq!(order.len(), 4);
        let cyc: HashMap<&str, Vec<&str>> = HashMap::from([("a", vec!["b"]), ("b", vec!["c"]), ("c", vec!["a"])]);
        let deps = |k: &str| -> Result<Vec<String>, String> { Ok(cyc[k].iter().map(|s| s.to_string()).collect()) };
        assert!(topo_order(&["a".to_string()], &deps).unwrap_err().contains("环"));
        let deps = |_: &str| -> Result<Vec<String>, String> { Ok(vec!["x".to_string()]) };
        assert!(topo_order(&["x".to_string()], &deps).is_err());
    }

    // ---- append mode / unchanged values ----

    #[test]
    fn link_values_for_the_origins_list() {
        let list = "http://127.0.0.1:5174,http://localhost:5174,http://192.0.2.10:5174";
        // main environment: the frontend is on 5174 already, nothing to add
        assert_eq!(link_value(LinkMode::Append, "127.0.0.1", 5174, Some(list)), (LinkState::Same, None));
        // another environment: original order, then both spellings of the new origin
        let (st, v) = link_value(LinkMode::Append, "127.0.0.1", 5184, Some(list));
        assert_eq!(st, LinkState::Set);
        assert_eq!(v.unwrap(), format!("{list},http://localhost:5184,http://127.0.0.1:5184"));
        // one spelling present: only the other is added; duplicates in the list collapse
        let (_, v) = link_value(LinkMode::Append, "127.0.0.1", 5184, Some("http://a:1, http://localhost:5184/ ,http://a:1"));
        assert_eq!(v.unwrap(), "http://a:1,http://localhost:5184/,http://127.0.0.1:5184");
        // nothing readable: not set
        assert_eq!(link_value(LinkMode::Append, "127.0.0.1", 5184, None), (LinkState::NoValue, None));
        // an empty value just gets the new origin
        assert_eq!(link_value(LinkMode::Append, "127.0.0.1", 5184, Some("")).1.unwrap(), "http://localhost:5184,http://127.0.0.1:5184");
    }

    #[test]
    fn link_values_in_replace_mode() {
        assert_eq!(link_value(LinkMode::Replace, "127.0.0.1", 8000, Some("http://127.0.0.1:8000")), (LinkState::Same, None));
        assert_eq!(link_value(LinkMode::Replace, "127.0.0.1", 8000, Some("http://127.0.0.1:8000/")).0, LinkState::Same);
        assert_eq!(link_value(LinkMode::Replace, "127.0.0.1", 8010, Some("http://127.0.0.1:8000")), (LinkState::Set, Some("http://127.0.0.1:8010".into())));
        // nothing readable: the address is set, as before append mode existed
        assert_eq!(link_value(LinkMode::Replace, "localhost", 8000, None), (LinkState::Set, Some("http://localhost:8000".into())));
        // preserves scheme, loopback host, and path/query/fragment while rewriting only the port
        assert_eq!(link_value(LinkMode::Replace, "127.0.0.1", 8000, Some("http://localhost:8000")), (LinkState::Same, None));
        assert_eq!(
            link_value(LinkMode::Replace, "127.0.0.1", 8010, Some("https://localhost:8000/api/v1?x=1#h")),
            (LinkState::Set, Some("https://localhost:8010/api/v1?x=1#h".into()))
        );
        assert_eq!(
            link_value(LinkMode::Replace, "127.0.0.1", 8090, Some("ws://127.0.0.1:8080/ws")),
            (LinkState::Set, Some("ws://127.0.0.1:8090/ws".into()))
        );
        assert_eq!(
            link_value(LinkMode::Replace, "127.0.0.1", 8453, Some("wss://localhost:8443/socket")),
            (LinkState::Set, Some("wss://localhost:8453/socket".into()))
        );
        assert_eq!(
            link_value(LinkMode::Replace, "127.0.0.1", 8000, Some("http://localhost:8000/api")),
            (LinkState::Same, None)
        );
    }

    #[test]
    fn change_port_false_omits_port_env_and_port_args_and_explicit_env_wins() {
        let mut api = spring();
        api.port_env = Some("SERVER_PORT".into());
        api.change_port = Some(false);
        let mut web = vite();
        web.change_port = Some(false);
        let mut web2 = vite();
        web2.links = vec![Link { env: "API_URL".into(), service: "api/api".into(), host: None, auto: true, mode: Some(LinkMode::Replace) }];
        web2.env.insert("API_URL".into(), "http://custom.local:9999".into());
        let p = project(vec![repo("api", &[("api", api)]), repo("web", &[("dev", web), ("dev2", web2)])]);
        let list = [
            ("api", vec![wt("/code/api", Some("main"))]),
            ("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/aa"))]),
        ];
        let pl = plan(&p, &list);
        let main = pl.main().unwrap();
        let api_eff = build_effective(main, main.find_service("api/api").unwrap());
        assert!(api_eff.env.iter().all(|v| v.name != "SERVER_PORT"), "change_port=false must not inject PortControl::Env");
        let web_eff = build_effective(main, main.find_service("web/dev").unwrap());
        assert!(!web_eff.cmd.contains("--port"), "change_port=false must strip port args: {}", web_eff.cmd);
        assert_eq!(default_command(main, main.find_service("web/dev").unwrap()), web_eff.cmd);
        // explicit svc.def.env wins over auto-links even when target has a user port
        let p_user = with_user_port(p, "/code/api", "api/api", 9100);
        let pl2 = plan(&p_user, &list);
        let main2 = pl2.main().unwrap();
        let web2_eff = build_effective(main2, main2.find_service("web/dev2").unwrap());
        let api_url = web2_eff.env.iter().find(|v| v.name == "API_URL").unwrap();
        assert_eq!(api_url.value, "http://custom.local:9999");
        assert_eq!(api_url.source, VarSource::Service);
    }

    #[test]
    fn broken_ports_collisions_and_high_port_alloc() {
        // 2. broken repo preserves ports and user_ports
        let mut p2 = project(vec![repo("web", &[("dev", vite())]), repo("api", &[("api", spring())])]);
        p2.ports.entry("/code/api_a".into()).or_default().insert("api/api".into(), 8090);
        p2.user_ports.entry("/code/api".into()).or_default().insert("api/api".into(), 9100);
        let map = HashMap::from([("web".to_string(), vec![wt("/code/web", Some("main"))])]);
        let broken = HashMap::from([("api".to_string(), "git error".to_string())]);
        let pl2 = plan_project(&p2, &map, &broken, &|_| true, false).unwrap();
        assert_eq!(pl2.ports["/code/api_a"]["api/api"], 8090);
        assert_eq!(pl2.user_ports["/code/api"]["api/api"], 9100);

        // 3. remembered auto port colliding with user_port allocates a fresh port
        let mut p3 = project(vec![repo("web", &[("dev", vite())])]);
        p3.ports.entry("/code/web_a".into()).or_default().insert("web/dev".into(), 5183);
        p3.user_ports.entry("/code/web".into()).or_default().insert("web/dev".into(), 5183);
        let pl3 = plan(&p3, &[("web", vec![wt("/code/web", Some("main")), wt("/code/web_a", Some("feature/aa"))])]);
        let p_a = pl3.find_env("aa").unwrap().find_service("web/dev").unwrap().port.unwrap();
        assert_ne!(p_a, 5183, "colliding remembered auto port must be reallocated");
        assert_eq!(pl3.ports["/code/web_a"]["web/dev"], p_a);

        // 4. alloc_port handles base >= 65526 via stride +1 fallback in 1024..=65535
        let mut used = HashSet::from([65530u16, 65535u16]);
        let p_high = alloc_port(65530, &mut used, &|_| true).unwrap();
        assert_eq!(p_high, 65531);
        let p_wrap = alloc_port(65535, &mut used, &|_| true).unwrap();
        assert_eq!(p_wrap, 1024);
    }

    #[test]
    fn effective_links_read_the_worktree_configuration() {
        let dir = tempfile::tempdir().unwrap();
        let backend = dir.path().join("backend");
        std::fs::create_dir_all(&backend).unwrap();
        std::fs::write(
            backend.join(".env"),
            "AUTH_ALLOWED_ORIGINS=http://127.0.0.1:5174,http://localhost:5174,http://192.0.2.10:5174\nAUTH_SERVICE_BASE_URL=http://127.0.0.1:8000\n",
        )
        .unwrap();
        let bp = backend.to_string_lossy().into_owned();
        let mut api = ServiceDef { launcher: Some("custom".into()), cmd: "x".into(), port: Some(8001), port_env: Some("PORT".into()), ..Default::default() };
        api.links = vec![
            Link { env: "AUTH_ALLOWED_ORIGINS".into(), service: "web/dev".into(), host: None, auto: true, mode: Some(LinkMode::Append) },
            Link { env: "AUTH_SERVICE_BASE_URL".into(), service: "auth/api".into(), host: None, auto: true, mode: Some(LinkMode::Replace) },
        ];
        let mut web = vite();
        web.port = Some(5174);
        let mut p = project(vec![
            Repo { name: "api".into(), path: bp.clone(), services: [("api".to_string(), api)].into() },
            repo("web", &[("dev", web)]),
            repo("auth", &[("api", fixed(8000))]),
        ]);
        p.repos[0].path = bp;
        let pl = plan(&p, &[("api", vec![wt(&p.repos[0].path, Some("main"))]), ("web", vec![wt("/code/web", Some("main"))]), ("auth", vec![wt("/code/auth", Some("main"))])]);
        let main = pl.main().unwrap();
        let eff = build_effective(main, main.find_service("api/api").unwrap());
        assert!(eff.env.iter().all(|v| v.name != "AUTH_ALLOWED_ORIGINS" && v.name != "AUTH_SERVICE_BASE_URL"), "main environment sets neither: {:?}", eff.env);
        assert_eq!(eff.links.len(), 2);
        assert!(eff.links.iter().all(|l| l.state == LinkState::Same && l.value.is_none()));
        assert_eq!(eff.links[0].mode, LinkMode::Append);
        assert_eq!(eff.links[0].project_file.as_deref(), Some(".env"));
        assert!(eff.links[0].project_value.as_deref().unwrap().contains("192.0.2.10"));
    }

    #[test]
    fn generic_variables_are_marked() {
        let p = project(vec![repo("web", &[("dev", vite())])]);
        let pl = plan(&p, &[("web", vec![wt("/code/web", Some("main"))])]);
        let main = pl.main().unwrap();
        let eff = build_effective(main, main.find_service("web/dev").unwrap());
        for n in ["KOVRA_ENV", "KOVRA_PORT"] {
            assert_eq!(eff.env.iter().find(|v| v.name == n).unwrap().source, VarSource::Generic, "{n}");
        }
    }

    #[test]
    fn encoding_variables_are_generic_and_never_override_the_service_settings() {
        let mut web = vite();
        web.env.insert("FORCE_COLOR".into(), "0".into());
        web.env.insert("JAVA_TOOL_OPTIONS".into(), "-Xmx256m".into());
        let p = project(vec![repo("web", &[("dev", web)])]);
        let pl = plan(&p, &[("web", vec![wt("/code/web", Some("main"))])]);
        let main = pl.main().unwrap();
        let eff = build_effective(main, main.find_service("web/dev").unwrap());
        let var = |n: &str| eff.env.iter().find(|v| v.name == n);
        // explicit values stay what the user wrote, with their own source
        assert_eq!(var("FORCE_COLOR").unwrap().value, "0");
        assert_eq!(var("FORCE_COLOR").unwrap().source, VarSource::Service);
        assert_eq!(var("JAVA_TOOL_OPTIONS").unwrap().value, "-Xmx256m");
        assert_eq!(var("JAVA_TOOL_OPTIONS").unwrap().source, VarSource::Service);
        // the others are Generic (unless the machine running the test already defines them)
        for n in ["PYTHONUTF8", "PYTHONIOENCODING", "CLICOLOR_FORCE", "PY_COLORS", "SPRING_OUTPUT_ANSI_ENABLED", "UVICORN_USE_COLORS"] {
            if std::env::var_os(n).is_none() {
                assert_eq!(var(n).unwrap_or_else(|| panic!("{n} missing")).source, VarSource::Generic, "{n}");
            }
        }
    }

    #[test]
    fn the_single_instance_basis_states_the_settings_not_the_code() {
        let dir = tempfile::tempdir().unwrap();
        // a script with the port written into it: the basis does not read it, it says what the settings lack
        std::fs::write(dir.path().join("run.py"), "import uvicorn\nuvicorn.run(app, host='0.0.0.0', port=8000)\n").unwrap();
        let basis = |def: &ServiceDef, reason| single_basis(def, &resolve(def, dir.path(), false), dir.path(), reason, false);
        let mut custom = ServiceDef::custom("python run.py");
        custom.port = Some(8000);
        let t = basis(&custom, SingleReason::PortFixed);
        assert_eq!(t, "服务设置里没有端口环境变量，启动命令里也没有 {{port}}，端口 8000 无法为其它环境更换");
        assert!(!t.contains("run.py") && !t.contains("写死"), "{t}");
        let other = ServiceDef { cmd: "node server.js".into(), port: Some(9000), launcher: Some("custom".into()), ..Default::default() };
        assert!(basis(&other, SingleReason::PortFixed).contains("9000"));
        assert!(basis(&other, SingleReason::Setting).contains("程序自己决定"));
    }
}
