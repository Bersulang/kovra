//! One request in, one response out: validation, scope resolution and the methods of `cli/PROTOCOL.md`. Free of sockets
//! so that tests can call [`handle`] directly.

use super::scope::{self, CwdMatch, Kind, Miss, Named};
use super::views::{select_lines, EnvView, LogLineView, ProjectView, ServiceView};
use crate::external::ExternalBlock;
use crate::model::{Project, ServiceStatus};
use crate::process::logbuf::LOG_CAP;
use crate::store::{ProjectList, Store, UnreadableProject};
use crate::supervisor::{Conflict, EnvironmentInfo, EnvironmentsView, ServiceInfo, Supervisor};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::time::Duration;

/// The protocol version this server speaks.
pub const API_VERSION: u64 = 1;

const WAIT_POLL: Duration = Duration::from_millis(250);
/// How long a target may sit `not_started` / `stopped` without a pending start before `wait` gives up on it.
const WAIT_GRACE: Duration = Duration::from_secs(2);
/// Error lines per service in the details of a `crashed` wait.
const CRASH_LINES: usize = 50;
/// How long a crash's last output may still arrive after the status changed (`LATE_OUTPUT` in `svcrun`, with a margin).
const CRASH_SETTLE: Duration = Duration::from_millis(600);

/// What every request is answered with.
pub struct Ctx {
    pub supervisor: Supervisor,
    pub store: Store,
    pub token: String,
    pub app_version: String,
    pub pid: u32,
}

/// A failed request, as the `error` object of the response.
#[derive(Debug, Clone)]
pub struct ApiError {
    pub code: &'static str,
    pub message: String,
    pub details: Option<Value>,
}

impl ApiError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        ApiError { code, message: message.into(), details: None }
    }

    fn with(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new("bad_request", message)
    }

    pub fn to_json(&self) -> Value {
        let mut e = Map::new();
        e.insert("code".into(), json!(self.code));
        e.insert("message".into(), json!(self.message));
        if let Some(d) = &self.details {
            e.insert("details".into(), d.clone());
        }
        json!({ "ok": false, "error": e })
    }
}

fn failed(message: String) -> ApiError {
    ApiError::new("failed", message)
}

/// Equal tokens, in a time that does not depend on where they differ.
pub fn token_eq(given: &str, ours: &str) -> bool {
    let (a, b) = (given.as_bytes(), ours.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Answer one request (the parsed request line).
pub async fn handle(ctx: &Ctx, request: Value) -> Value {
    match dispatch(ctx, request).await {
        Ok(result) => json!({ "ok": true, "result": result }),
        Err(e) => e.to_json(),
    }
}

async fn dispatch(ctx: &Ctx, request: Value) -> Result<Value, ApiError> {
    let Value::Object(req) = request else {
        return Err(ApiError::bad_request(tr!("请求必须是一个 JSON 对象。", "The request must be a JSON object.")));
    };
    let token = req.get("token").and_then(Value::as_str).unwrap_or("");
    if !token_eq(token, &ctx.token) {
        return Err(ApiError::new("unauthorized", tr!("令牌不对或缺失。", "The token is wrong or missing.")));
    }
    if req.get("v").and_then(Value::as_u64) != Some(API_VERSION) {
        return Err(ApiError::bad_request(trf!(
            "不支持这个协议版本，Kovra 只支持版本 {API_VERSION}。",
            "This protocol version is not supported; Kovra supports version {API_VERSION} only."
        )));
    }
    let Some(method) = req.get("method").and_then(Value::as_str) else {
        return Err(ApiError::bad_request(tr!("请求缺少 method。", "The request has no method.")));
    };
    let empty = Map::new();
    let params = match req.get("params") {
        None | Some(Value::Null) => Params(&empty),
        Some(Value::Object(m)) => Params(m),
        Some(_) => return Err(ApiError::bad_request(tr!("params 必须是一个对象。", "params must be an object."))),
    };
    match method {
        "ping" => Ok(ping(ctx)),
        "projects" => projects(ctx).await,
        "status" => status(ctx, &params).await,
        "start" => start(ctx, &params, false).await,
        "restart" => start(ctx, &params, true).await,
        "stop" => stop(ctx, &params).await,
        "wait" => wait(ctx, &params).await,
        "logs" => logs(ctx, &params).await,
        "env" => env(ctx, &params).await,
        other => Err(ApiError::bad_request(trf!("未知的方法“{other}”。", "Unknown method “{other}”."))),
    }
}

// ---------------------------------------------------------------------------------------------
// params
// ---------------------------------------------------------------------------------------------

struct Params<'a>(&'a Map<String, Value>);

impl Params<'_> {
    /// A string param; `null` counts as absent.
    fn str(&self, name: &str) -> Result<Option<&str>, ApiError> {
        match self.0.get(name) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.as_str())),
            Some(_) => Err(ApiError::bad_request(trf!("参数 {name} 必须是字符串。", "The param {name} must be a string."))),
        }
    }

    fn bool(&self, name: &str) -> Result<bool, ApiError> {
        match self.0.get(name) {
            None | Some(Value::Null) => Ok(false),
            Some(Value::Bool(b)) => Ok(*b),
            Some(_) => Err(ApiError::bad_request(trf!("参数 {name} 必须是 true 或 false。", "The param {name} must be true or false."))),
        }
    }

    fn int(&self, name: &str, default: u64, min: u64, max: u64) -> Result<u64, ApiError> {
        let v = match self.0.get(name) {
            None | Some(Value::Null) => return Ok(default),
            Some(v) => v.as_u64(),
        };
        match v {
            Some(n) if (min..=max).contains(&n) => Ok(n),
            _ => Err(ApiError::bad_request(trf!("参数 {name} 必须是 {min} 到 {max} 之间的整数。", "The param {name} must be a whole number from {min} to {max}."))),
        }
    }
}

// ---------------------------------------------------------------------------------------------
// scope
// ---------------------------------------------------------------------------------------------

struct Scope {
    project: ProjectView,
    env: EnvironmentInfo,
}

impl Scope {
    fn head(&self) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("project".into(), json!(self.project));
        m.insert("environment".into(), json!(EnvView::from(&self.env)));
        m
    }

    /// The scope with its services (or only the ones in `keys`), as `status`, `start` and `wait` answer.
    fn with_services(&self, keys: Option<&[String]>) -> Value {
        let mut m = self.head();
        m.insert("services".into(), json!(views_of(&self.env, keys)));
        Value::Object(m)
    }
}

fn views_of(env: &EnvironmentInfo, keys: Option<&[String]>) -> Vec<ServiceView> {
    env.services.iter().filter(|s| keys.is_none_or(|k| k.contains(&s.key))).map(ServiceView::from).collect()
}

fn kind_word(kind: Kind) -> &'static str {
    match kind {
        Kind::Project => tr!("项目", "project"),
        Kind::Environment => tr!("环境", "environment"),
        Kind::Service => tr!("服务", "service"),
    }
}

fn miss(m: Miss) -> ApiError {
    match m {
        Miss::NotFound { kind, name, candidates } => {
            let w = kind_word(kind);
            let message = if name.is_empty() {
                tr!("这个环境没有服务。", "This environment has no services.").to_string()
            } else if candidates.is_empty() {
                trf!("{w}“{name}”不存在。", "There is no {w} “{name}”.")
            } else {
                trf!("{w}“{name}”不存在。可选的有：{}。", "There is no {w} “{name}”. There are: {}.", candidates.join(", "))
            };
            ApiError::new("not_found", message).with(json!({ "kind": kind, "name": name, "candidates": candidates }))
        }
        Miss::Ambiguous { kind, name, candidates } => {
            let w = kind_word(kind);
            let message = if name.is_empty() {
                trf!("这个环境有多个服务，请指定其中一个：{}。", "This environment has several services; name one of them: {}.", candidates.join(", "))
            } else {
                trf!("“{name}”对应多个{w}：{}。", "“{name}” matches more than one {w}: {}.", candidates.join(", "))
            };
            ApiError::new("ambiguous", message).with(json!({ "kind": kind, "name": name, "candidates": candidates }))
        }
    }
}

async fn list_projects(ctx: &Ctx) -> Result<ProjectList, ApiError> {
    let store = ctx.store.clone();
    tokio::task::spawn_blocking(move || store.read_projects())
        .await
        .map_err(|e| ApiError::new("internal", trf!("内部错误：{e}", "Internal error: {e}")))?
        .map_err(failed)
}

/// The projects that can be used, each with its environments. One that cannot be planned joins the unreadable ones: it must not take
/// the others with it.
async fn views(ctx: &Ctx, list: ProjectList) -> (Vec<Project>, Vec<EnvironmentsView>, Vec<UnreadableProject>) {
    let (mut projects, mut out, mut unreadable) = (vec![], vec![], list.unreadable);
    for p in list.projects {
        match ctx.supervisor.get_environments(&p.id).await {
            Ok(v) => {
                projects.push(p);
                out.push(v);
            }
            Err(error) => {
                let path = ctx.store.project_path(&p.id).map(|f| f.to_string_lossy().into_owned()).unwrap_or_default();
                unreadable.push(UnreadableProject { id: p.id, name: p.name, path, error });
            }
        }
    }
    (projects, out, unreadable)
}

fn project_view(p: &Project) -> ProjectView {
    ProjectView { id: p.id.clone(), name: p.name.clone() }
}

fn named_envs(view: &EnvironmentsView, label: impl Fn(&EnvironmentInfo) -> String) -> Vec<Named> {
    view.environments.iter().map(|e| Named { id: e.id.clone(), name: e.name.clone(), label: label(e) }).collect()
}

/// The environment the scope params name (`cli/PROTOCOL.md`, *Scope*).
async fn resolve(ctx: &Ctx, p: &Params<'_>) -> Result<Scope, ApiError> {
    let (project, env, cwd) = (p.str("project")?, p.str("env")?, p.str("cwd")?);
    let list = list_projects(ctx).await?;
    if let Some(q) = project {
        let projects = &list.projects;
        let named: Vec<Named> = projects.iter().map(|p| Named { id: p.id.clone(), name: p.name.clone(), label: p.id.clone() }).collect();
        let i = scope::pick_named(&named, q, Kind::Project).map_err(|m| {
            let bad = list.unreadable.iter().find(|u| u.id.to_lowercase() == q.to_lowercase() || u.name.to_lowercase() == q.to_lowercase());
            match (&m, bad) {
                (Miss::NotFound { .. }, Some(u)) => failed(trf!("项目“{q}”的文件读不出来：{}", "The file of the project “{q}” can't be read: {}", u.error)),
                _ => miss(m),
            }
        })?;
        let pr = &projects[i];
        let view = ctx.supervisor.get_environments(&pr.id).await.map_err(failed)?;
        let i = match env {
            Some(e) => scope::pick_named(&named_envs(&view, |e| e.id.clone()), e, Kind::Environment).map_err(miss)?,
            None => view.environments.iter().position(|e| e.is_main).ok_or_else(|| {
                miss(Miss::NotFound { kind: Kind::Environment, name: crate::envs::MAIN_ENV.into(), candidates: view.environments.iter().map(|e| e.id.clone()).collect() })
            })?,
        };
        let env = view.environments.into_iter().nth(i).ok_or_else(|| ApiError::new("internal", tr!("内部错误：环境下标越界。", "Internal error: environment index out of range.")))?;
        return Ok(Scope { project: project_view(pr), env });
    }
    let (projects, all, unreadable) = views(ctx, list).await;
    let (pi, ei) = if let Some(q) = env {
        // every project's environments, listed as `project/env`
        let mut named = vec![];
        let mut at = vec![];
        for (pi, (pr, view)) in projects.iter().zip(&all).enumerate() {
            for (ei, n) in named_envs(view, |e| format!("{}/{}", pr.id, e.id)).into_iter().enumerate() {
                named.push(n);
                at.push((pi, ei));
            }
        }
        at[scope::pick_named(&named, q, Kind::Environment).map_err(miss)?]
    } else {
        let refs: Vec<&EnvironmentsView> = all.iter().collect();
        let found = match cwd {
            Some(c) => scope::env_by_cwd(&scope::worktrees(&refs), c, cfg!(windows)),
            None => CwdMatch::None,
        };
        match found {
            CwdMatch::One(pi, ei) => (pi, ei),
            CwdMatch::Several(hits) => {
                let candidates: Vec<String> = hits.iter().map(|&(pi, ei)| format!("{}/{}", projects[pi].id, all[pi].environments[ei].id)).collect();
                return Err(miss(Miss::Ambiguous { kind: Kind::Environment, name: cwd.unwrap_or_default().to_string(), candidates }));
            }
            nowhere @ (CwdMatch::None | CwdMatch::Hidden(..)) => {
                let hidden = if let CwdMatch::Hidden(pi, h) = nowhere { Some((&projects[pi], &all[pi].hidden[h])) } else { None };
                let mut message = match cwd {
                    Some(c) if let Some((p, h)) = hidden => trf!(
                        "“{c}”属于项目“{}”里已隐藏的环境“{}”，隐藏的环境不能这样操作。请先在 Kovra 的项目设置里重新显示它，或指定另一个环境。",
                        "“{c}” belongs to the environment “{1}” of the project “{0}”, which is hidden, and a hidden environment can't be used. Show it again in the project settings of Kovra, or name another environment.",
                        p.name, h.name
                    ),
                    Some(c) => trf!(
                        "“{c}”不在任何环境的工作目录里。请在某个环境的目录里运行，或指定项目和环境。",
                        "“{c}” is in no environment's worktree. Run it inside an environment's folder, or name the project and the environment."
                    ),
                    None => tr!("没有指定项目或环境，也没有给出当前目录。", "No project or environment was named, and no current folder was given.").to_string(),
                };
                if !unreadable.is_empty() && hidden.is_none() {
                    let names: Vec<&str> = unreadable.iter().map(|u| u.name.as_str()).collect();
                    message.push_str(&trf!("（这些项目的文件读不出来，没有查找：{}）", " (These projects weren't searched, because their files can't be read: {}.)", names.join(", ")));
                }
                let list: Vec<Value> = projects.iter().map(|p| json!({ "id": p.id, "name": p.name })).collect();
                let hidden = hidden.map(|(p, h)| json!({ "project": p.id, "id": h.id, "name": h.name }));
                return Err(ApiError::new("no_environment", message).with(json!({ "cwd": cwd, "projects": list, "hidden": hidden, "unreadable": unreadable })));
            }
        }
    };
    let pr = project_view(&projects[pi]);
    let env = all.into_iter().nth(pi).and_then(|v| v.environments.into_iter().nth(ei));
    let env = env.ok_or_else(|| ApiError::new("internal", tr!("内部错误：环境下标越界。", "Internal error: environment index out of range.")))?;
    Ok(Scope { project: pr, env })
}

fn pairs(env: &EnvironmentInfo) -> Vec<(String, String)> {
    env.services.iter().map(|s| (s.repo.clone(), s.service.clone())).collect()
}

/// The service the `service` param names, if it is given.
fn named_service<'a>(env: &'a EnvironmentInfo, p: &Params<'_>) -> Result<Option<&'a ServiceInfo>, ApiError> {
    match p.str("service")? {
        None => Ok(None),
        Some(q) => Ok(Some(&env.services[scope::pick_service(&pairs(env), q).map_err(miss)?])),
    }
}

/// The service the `service` param names, or the environment's only one.
fn one_service<'a>(env: &'a EnvironmentInfo, p: &Params<'_>) -> Result<&'a ServiceInfo, ApiError> {
    match named_service(env, p)? {
        Some(s) => Ok(s),
        None => Ok(&env.services[scope::only_service(&pairs(env)).map_err(miss)?]),
    }
}

/// The scope again, with the state as it is now.
async fn refresh(ctx: &Ctx, s: &Scope) -> Result<Scope, ApiError> {
    let view = ctx.supervisor.get_environments(&s.project.id).await.map_err(failed)?;
    let env = view.environments.into_iter().find(|e| e.id == s.env.id).ok_or_else(|| {
        miss(Miss::NotFound { kind: Kind::Environment, name: s.env.id.clone(), candidates: vec![] })
    })?;
    Ok(Scope { project: s.project.clone(), env })
}

// ---------------------------------------------------------------------------------------------
// methods
// ---------------------------------------------------------------------------------------------

fn ping(ctx: &Ctx) -> Value {
    let lang = if crate::i18n::is_en() { "en" } else { "zh" };
    json!({ "api": API_VERSION, "app_version": ctx.app_version, "pid": ctx.pid, "lang": lang })
}

async fn projects(ctx: &Ctx) -> Result<Value, ApiError> {
    let (projects, all, unreadable) = views(ctx, list_projects(ctx).await?).await;
    let list: Vec<Value> = projects
        .iter()
        .zip(&all)
        .map(|(p, v)| {
            let envs: Vec<Value> = v
                .environments
                .iter()
                .map(|e| {
                    let worktrees: Vec<Value> = e
                        .members
                        .iter()
                        .filter_map(|m| m.worktree.as_ref().map(|w| json!({ "repo": m.repo, "path": w, "branch": m.branch })))
                        .collect();
                    json!({ "id": e.id, "name": e.name, "is_main": e.is_main, "status": e.status, "worktrees": worktrees })
                })
                .collect();
            json!({ "id": p.id, "name": p.name, "environments": envs })
        })
        .collect();
    Ok(json!({ "projects": list, "unreadable": unreadable }))
}

async fn status(ctx: &Ctx, p: &Params<'_>) -> Result<Value, ApiError> {
    Ok(resolve(ctx, p).await?.with_services(None))
}

/// A start that was refused, with the facts.
fn blocked(conflicts: &[Conflict], external: &[ExternalBlock]) -> ApiError {
    let mut facts: Vec<String> = conflicts
        .iter()
        .map(|c| trf!("目录 {} 正被环境 {} 使用（{}）", "the folder {} is in use by the environment {} ({})", c.worktree, c.env, c.services.join(", ")))
        .collect();
    facts.extend(external.iter().map(|b| {
        trf!("{} 的端口 {} 被 {}（PID {}）占用", "port {1} of {0} is held by {2} (PID {3})", b.service, b.port, b.process.name, b.process.pid)
    }));
    let message = trf!("没有启动任何服务：{}。", "Nothing was started: {}.", facts.join(if crate::i18n::is_en() { "; " } else { "；" }));
    let ext: Vec<Value> = external.iter().map(|b| json!({ "service": b.service, "port": b.port, "pid": b.process.pid, "name": b.process.name })).collect();
    ApiError::new("blocked", message).with(json!({ "conflicts": conflicts, "external": ext }))
}

/// `start`, and `restart` (`stop` first). Never forces a start and never ends an outside process.
async fn start(ctx: &Ctx, p: &Params<'_>, restart: bool) -> Result<Value, ApiError> {
    let scope = resolve(ctx, p).await?;
    let sup = &ctx.supervisor;
    let target = named_service(&scope.env, p)?.map(|s| s.key.clone());
    match &target {
        Some(key) => {
            let r = if restart { sup.restart(key).await } else { sup.start_service(key).await }.map_err(failed)?;
            if !r.started {
                return Err(blocked(&[], &r.blocked_by_external.into_iter().collect::<Vec<_>>()));
            }
        }
        None => {
            let r = if restart {
                sup.restart_env(&scope.project.id, &scope.env.id, false, None).await
            } else {
                sup.start_env(&scope.project.id, &scope.env.id, false, None).await
            }
            .map_err(failed)?;
            if !r.started {
                return Err(blocked(&r.conflicts, &r.external));
            }
        }
    }
    let now = refresh(ctx, &scope).await?;
    Ok(now.with_services(target.as_ref().map(std::slice::from_ref)))
}

async fn stop(ctx: &Ctx, p: &Params<'_>) -> Result<Value, ApiError> {
    let scope = resolve(ctx, p).await?;
    let target = named_service(&scope.env, p)?.map(|s| s.key.clone());
    match &target {
        Some(key) => ctx.supervisor.stop_service(key).await,
        None => ctx.supervisor.stop_env(&scope.project.id, &scope.env.id).await,
    }
    .map_err(failed)?;
    let now = refresh(ctx, &scope).await?;
    Ok(now.with_services(target.as_ref().map(std::slice::from_ref)))
}

/// The error lines of the current run (the `logs` selection with `errors: true`), at most `limit`.
fn run_errors(sup: &Supervisor, key: &str, limit: usize) -> Vec<LogLineView> {
    select_lines(&sup.get_logs(key, None, LOG_CAP), sup.run_from(key), false, true, limit).lines
}

async fn wait(ctx: &Ctx, p: &Params<'_>) -> Result<Value, ApiError> {
    let timeout = Duration::from_millis(p.int("timeout_ms", 60_000, 1_000, 600_000)?);
    let mut scope = resolve(ctx, p).await?;
    let keys: Vec<String> = match named_service(&scope.env, p)? {
        Some(s) => vec![s.key.clone()],
        None => scope.env.services.iter().map(|s| s.key.clone()).collect(),
    };
    let sup = &ctx.supervisor;
    let deadline = tokio::time::Instant::now() + timeout;
    // since when a target is idle (not started or stopped, and no start pending)
    let mut idle: HashMap<String, tokio::time::Instant> = HashMap::new();
    loop {
        let targets: Vec<&ServiceInfo> = scope.env.services.iter().filter(|s| keys.contains(&s.key)).collect();
        let services = || json!(views_of(&scope.env, Some(&keys)));
        if targets.iter().all(|s| matches!(s.runtime.status, ServiceStatus::Running | ServiceStatus::External)) {
            return Ok(scope.with_services(Some(&keys)));
        }
        let broken: Vec<(String, String)> = targets
            .iter()
            .filter(|s| s.runtime.status == ServiceStatus::Crashed || s.runtime.blocked_by.is_some())
            .map(|s| (s.key.clone(), format!("{}/{}", s.repo, s.service)))
            .collect();
        if !broken.is_empty() {
            // the console draws a command's last lines a moment after the shell reports its end: they are the error
            tokio::time::sleep(CRASH_SETTLE).await;
            let mut errors = Map::new();
            for (key, name) in &broken {
                errors.insert(name.clone(), json!(run_errors(sup, key, CRASH_LINES)));
            }
            let names: Vec<&str> = broken.iter().map(|(_, n)| n.as_str()).collect();
            let message = trf!("{} 崩溃了，或因它等待的服务失败而没能启动。", "{} crashed, or could not start because a service it waits for failed.", names.join(", "));
            let now = refresh(ctx, &scope).await?;
            return Err(ApiError::new("crashed", message).with(json!({ "services": views_of(&now.env, Some(&keys)), "errors": errors })));
        }
        let now = tokio::time::Instant::now();
        for s in &targets {
            if matches!(s.runtime.status, ServiceStatus::NotStarted | ServiceStatus::Stopped) && !sup.start_pending(&s.key) {
                idle.entry(s.key.clone()).or_insert(now);
            } else {
                idle.remove(&s.key);
            }
        }
        let gone: Vec<String> = targets.iter().filter(|s| idle.get(&s.key).is_some_and(|t| now - *t >= WAIT_GRACE)).map(|s| format!("{}/{}", s.repo, s.service)).collect();
        if !gone.is_empty() {
            let message = trf!("{} 没有在运行，也没有正在启动。", "{} is not running and not starting.", gone.join(", "));
            return Err(ApiError::new("not_running", message).with(json!({ "services": services() })));
        }
        if now >= deadline {
            let message = trf!("等待了 {} 毫秒，服务还没有就绪。", "The services were not ready after {} ms.", timeout.as_millis());
            return Err(ApiError::new("timeout", message).with(json!({ "services": services() })));
        }
        tokio::time::sleep(WAIT_POLL.min(deadline - now)).await;
        scope = refresh(ctx, &scope).await?;
    }
}

async fn logs(ctx: &Ctx, p: &Params<'_>) -> Result<Value, ApiError> {
    let lines = p.int("lines", 200, 1, 5_000)? as usize;
    let (errors, all_runs) = (p.bool("errors")?, p.bool("all_runs")?);
    let scope = resolve(ctx, p).await?;
    let svc = one_service(&scope.env, p)?;
    let sup = &ctx.supervisor;
    let sel = select_lines(&sup.get_logs(&svc.key, None, LOG_CAP), sup.run_from(&svc.key), all_runs, errors, lines);
    let log_file = sup.log_file_path(&svc.key).ok().filter(|f| std::path::Path::new(f).is_file());
    let mut m = scope.head();
    m.insert("service".into(), json!(ServiceView::from(svc)));
    m.insert("lines".into(), json!(sel.lines));
    m.insert("error_count".into(), json!(sel.error_count));
    m.insert("truncated".into(), json!(sel.truncated));
    m.insert("log_file".into(), json!(log_file));
    Ok(Value::Object(m))
}

async fn env(ctx: &Ctx, p: &Params<'_>) -> Result<Value, ApiError> {
    let scope = resolve(ctx, p).await?;
    let svc = one_service(&scope.env, p)?;
    let all = ctx.supervisor.get_effective_config(&scope.project.id, &scope.env.id).await.map_err(failed)?;
    let short = format!("{}/{}", svc.repo, svc.service);
    let eff = all
        .into_iter()
        .find(|e| e.key == svc.key)
        .ok_or_else(|| miss(Miss::NotFound { kind: Kind::Service, name: short, candidates: vec![] }))?;
    // what Kovra types into the service's shell: the command the user made the current one, else the assembled one
    // (`ServiceInfo.default_command`, built for the environment that runs the process, as the start does)
    let command = svc.runtime.custom_command.clone().unwrap_or_else(|| svc.default_command.clone());
    let vars: Vec<Value> = eff.env.iter().map(|v| json!({ "name": v.name, "value": v.value, "source": v.source, "from": v.from })).collect();
    let mut m = scope.head();
    m.insert("service".into(), json!(ServiceView::from(svc)));
    m.insert("command".into(), json!(command));
    m.insert("cwd".into(), json!(eff.cwd));
    m.insert("port".into(), json!(eff.port));
    m.insert("url".into(), json!(eff.url));
    m.insert("vars".into(), json!(vars));
    m.insert("links".into(), json!(eff.links));
    Ok(Value::Object(m))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::NullSink;
    use std::sync::Arc;

    fn ctx(home: &std::path::Path) -> Ctx {
        let store = Store::new(home);
        let supervisor = Supervisor::new(store.clone(), Arc::new(NullSink), tokio::runtime::Handle::current());
        Ctx { supervisor, store, token: "ab".repeat(32), app_version: "9.9.9".into(), pid: 42 }
    }

    fn req(method: &str, params: Value) -> Value {
        json!({ "v": 1, "token": "ab".repeat(32), "method": method, "params": params })
    }

    fn code(v: &Value) -> &str {
        v["error"]["code"].as_str().unwrap_or("")
    }

    #[test]
    fn tokens_compare_whole() {
        assert!(token_eq("abc", "abc"));
        assert!(!token_eq("abd", "abc"));
        assert!(!token_eq("ab", "abc"));
        assert!(!token_eq("", "abc"));
    }

    #[tokio::test]
    async fn requests_are_checked_before_anything_runs() {
        let d = tempfile::tempdir().unwrap();
        let c = ctx(d.path());
        let ping = handle(&c, req("ping", Value::Null)).await;
        assert_eq!(ping["ok"], true);
        assert_eq!(ping["result"], json!({ "api": 1, "app_version": "9.9.9", "pid": 42, "lang": "zh" }));
        assert_eq!(code(&handle(&c, json!([1, 2])).await), "bad_request");
        assert_eq!(code(&handle(&c, json!({ "v": 1, "token": "x", "method": "ping" })).await), "unauthorized");
        assert_eq!(code(&handle(&c, json!({ "v": 1, "method": "ping" })).await), "unauthorized");
        let v2 = handle(&c, json!({ "v": 2, "token": "ab".repeat(32), "method": "ping" })).await;
        assert_eq!(code(&v2), "bad_request");
        assert!(v2["error"]["message"].as_str().unwrap().contains('1'), "names the supported version");
        assert_eq!(code(&handle(&c, req("nope", json!({}))).await), "bad_request");
        assert_eq!(code(&handle(&c, json!({ "v": 1, "token": "ab".repeat(32), "method": "ping", "params": 3 })).await), "bad_request");
        assert_eq!(code(&handle(&c, req("status", json!({ "project": 3 }))).await), "bad_request");
        assert_eq!(code(&handle(&c, req("wait", json!({ "timeout_ms": 999 }))).await), "bad_request");
        assert_eq!(code(&handle(&c, req("wait", json!({ "timeout_ms": 600_001 }))).await), "bad_request");
        assert_eq!(code(&handle(&c, req("logs", json!({ "lines": 0 }))).await), "bad_request");
        assert_eq!(code(&handle(&c, req("logs", json!({ "lines": 1.5 }))).await), "bad_request");
        assert_eq!(code(&handle(&c, req("logs", json!({ "errors": "yes" }))).await), "bad_request");
    }

    #[tokio::test]
    async fn without_projects_nothing_resolves() {
        let d = tempfile::tempdir().unwrap();
        let c = ctx(d.path());
        assert_eq!(handle(&c, req("projects", json!({}))).await["result"], json!({ "projects": [], "unreadable": [] }));
        let r = handle(&c, req("status", json!({ "cwd": "C:\\nowhere", "unknown": 1 }))).await;
        assert_eq!(code(&r), "no_environment");
        assert_eq!(r["error"]["details"], json!({ "cwd": "C:\\nowhere", "projects": [], "hidden": null, "unreadable": [] }));
        let r = handle(&c, req("status", json!({}))).await;
        assert_eq!(r["error"]["details"]["cwd"], Value::Null);
        let r = handle(&c, req("status", json!({ "project": "shop" }))).await;
        assert_eq!(code(&r), "not_found");
        assert_eq!(r["error"]["details"], json!({ "kind": "project", "name": "shop", "candidates": [] }));
    }

    #[tokio::test]
    async fn an_unreadable_project_file_does_not_hide_the_others() {
        let d = tempfile::tempdir().unwrap();
        let c = ctx(&d.path().join("home"));
        let repo = d.path().join("shop");
        std::fs::create_dir_all(&repo).unwrap();
        let ok = crate::git::git_command().args(["init", "-q"]).current_dir(&repo).output().is_ok_and(|o| o.status.success());
        assert!(ok);
        let path = std::fs::canonicalize(&repo).unwrap().to_string_lossy().trim_start_matches(r"\\?\").to_string();
        let def = crate::model::ServiceDef::custom("node x.js");
        let repos = vec![crate::model::Repo { name: "shop".into(), path: path.clone(), services: [("s".to_string(), def)].into() }];
        c.store.save_project(Project { id: "shop".into(), name: "Shop".into(), repos, ..Default::default() }).unwrap();
        std::fs::write(d.path().join("home/projects/blog.yaml"), "name: My Blog\nrepos: [\n").unwrap();
        let r = handle(&c, req("projects", json!({}))).await;
        assert_eq!(r["result"]["projects"][0]["id"], "shop");
        let bad = &r["result"]["unreadable"][0];
        assert_eq!((bad["id"].as_str(), bad["name"].as_str()), (Some("blog"), Some("My Blog")));
        assert!(bad["path"].as_str().unwrap().ends_with("blog.yaml") && !bad["error"].as_str().unwrap().is_empty());
        assert_eq!(handle(&c, req("status", json!({ "cwd": path }))).await["ok"], true, "the readable one works");
        let r = handle(&c, req("status", json!({ "project": "my blog" }))).await;
        assert_eq!(code(&r), "failed");
        assert!(r["error"]["message"].as_str().unwrap().contains("blog.yaml"));
        let r = handle(&c, req("status", json!({ "cwd": d.path().to_string_lossy() }))).await;
        assert_eq!(code(&r), "no_environment");
        assert!(r["error"]["message"].as_str().unwrap().contains("My Blog"), "it may be there: {r}");
    }

    #[tokio::test]
    async fn every_scoped_method_refuses_the_folder_of_a_hidden_environment() {
        let d = tempfile::tempdir().unwrap();
        let c = ctx(&d.path().join("home"));
        let root = std::path::PathBuf::from(std::fs::canonicalize(d.path()).unwrap().to_string_lossy().trim_start_matches(r"\\?\"));
        let repo = root.join("shop");
        std::fs::create_dir_all(&repo).unwrap();
        let git = |args: &[&str]| assert!(crate::git::git_command().args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).current_dir(&repo).output().unwrap().status.success(), "{args:?}");
        git(&["init", "-q"]);
        git(&["commit", "-q", "--allow-empty", "-m", "i"]);
        git(&["worktree", "add", "-q", "-b", "old", ".wt/old"]);
        let def = crate::model::ServiceDef::custom("node x.js");
        let repos = vec![crate::model::Repo { name: "shop".into(), path: repo.to_string_lossy().into(), services: [("s".to_string(), def)].into() }];
        c.store.save_project(Project { id: "shop".into(), name: "Shop".into(), repos, ..Default::default() }).unwrap();
        let cwd = repo.join(".wt/old").to_string_lossy().into_owned();
        assert_eq!(handle(&c, req("status", json!({ "cwd": cwd }))).await["result"]["environment"]["id"], "old");
        c.supervisor.hide_env("shop", "old").await.unwrap();
        for m in ["status", "start", "restart", "stop", "wait", "logs", "env"] {
            let r = handle(&c, req(m, json!({ "cwd": cwd }))).await;
            assert_eq!(code(&r), "no_environment", "{m}: {r}");
            assert_eq!(r["error"]["details"]["hidden"], json!({ "project": "shop", "id": "old", "name": "old" }));
            assert!(r["error"]["message"].as_str().unwrap().contains("old"));
        }
        assert_eq!(handle(&c, req("status", json!({ "cwd": repo.to_string_lossy() }))).await["result"]["environment"]["id"], "main");
    }
}
