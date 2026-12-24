//! Ports the user chooses: validation, saving, and what a change does to the services that
//! are connected to the one whose port changed.

use crate::envs::{build_effective, EnvPlan, PlannedService, PortControl, ProjectPlan};
use crate::model::*;
use crate::paths::norm_path;
use crate::process::ready;
use crate::supervisor::{plan_sync, Supervisor};
use serde::Serialize;
use std::collections::BTreeMap;

/// What the port popover shows under the input: an error (cannot be saved) and warnings (can).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct PortCheck {
    pub error: Option<String>,
    pub warnings: Vec<String>,
}

impl PortCheck {
    fn err(msg: impl Into<String>) -> Self {
        PortCheck { error: Some(msg.into()), warnings: vec![] }
    }
}

/// A program that listens on a port: `(process id, image name)`, when the system says.
pub type Listener = Option<(u32, String)>;

/// What the port of `service` in `env` may become. `in_use` tells whether something listens on a port right now and what it is
/// (`None`: free); `self_up` is whether this service itself is up (then its own port is not "occupied by someone else").
pub fn check_port(plan: &ProjectPlan, env: &str, service: &str, port: i64, in_use: &dyn Fn(u16) -> Option<Listener>, self_up: bool) -> PortCheck {
    let Some(e) = plan.find_env(env) else { return PortCheck::err(trf!("环境 {env} 不存在", "Environment {env} does not exist")) };
    let Some(s) = e.find_service(service) else { return PortCheck::err(trf!("服务 {service} 不存在", "Service {service} does not exist")) };
    if let Some(msg) = unsettable(s) {
        return PortCheck::err(msg);
    }
    if !(1..=65535).contains(&port) {
        return PortCheck::err(tr!("端口必须是 1–65535 的整数", "The port must be a whole number from 1 to 65535"));
    }
    let port = port as u16;
    for other in &plan.envs {
        if let Some(t) = other.services.iter().find(|t| t.key != s.key && t.port == Some(port)) {
            return PortCheck::err(trf!("已被 {} / {} 使用", "Already used by {} / {}", other.name, t.service));
        }
    }
    let mut warnings = vec![];
    if port < 1024 {
        warnings.push(tr!("系统端口可能需要管理员权限", "System ports may need administrator rights").to_string());
    }
    if !(self_up && s.port == Some(port))
        && let Some(who) = in_use(port)
    {
        warnings.push(match who {
            Some((pid, name)) if !name.is_empty() => trf!("正被 {name}（PID {pid}）占用，启动时会失败", "Held by {name} (PID {pid}); starting will fail"),
            Some((pid, _)) => trf!("正被进程 {pid} 占用，启动时会失败", "Held by process {pid}; starting will fail"),
            None => tr!("正被其它程序占用，启动时会失败", "Held by another program; starting will fail").to_string(),
        });
    }
    PortCheck { error: None, warnings }
}

/// Why the port of this service cannot be set, if it cannot.
fn unsettable(s: &PlannedService) -> Option<String> {
    if s.single.is_some() {
        return Some(tr!("这个服务没有设置端口变量，Kovra 无法更改它的端口", "This service has no port variable, so Kovra can't change its port").into());
    }
    if s.resolved.control == PortControl::None {
        return Some(tr!("这个服务没有可以指定的端口", "This service has no port to set").into());
    }
    None
}

/// A service that is connected to the one whose port changed, and whose variables change with it.
#[derive(Debug, Clone, Serialize)]
pub struct AffectedService {
    pub key: String,
    pub env: String,
    pub env_name: String,
    /// `repo/service`
    pub service: String,
    /// Its terminal is up: it keeps the old port until it is restarted.
    pub running: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PortChange {
    /// The service's port now.
    pub port: Option<u16>,
    pub source: PortSource,
    pub warnings: Vec<String>,
    pub affected: Vec<AffectedService>,
}

/// A service that connects to another one: environment id, `repo/service`, and the variables it gets.
type Linked = (String, String, Vec<(String, String)>);

/// The variables every service that connects to `target` would get, keyed by service key.
fn linked_vars(plan: &ProjectPlan, target: &PlannedService) -> BTreeMap<String, Linked> {
    let mut out = BTreeMap::new();
    for e in &plan.envs {
        for s in e.services.iter().filter(|s| s.def.links.iter().any(|l| e.find_service(&l.service).is_some_and(|t| t.key == target.key))) {
            let vars = build_effective(e, s).env.into_iter().map(|v| (v.name, v.value)).collect();
            out.insert(s.key.clone(), (e.id.clone(), s.short(), vars));
        }
    }
    out
}

fn plan_service<'a>(plan: &'a ProjectPlan, env: &str, service: &str) -> Result<(&'a EnvPlan, &'a PlannedService), String> {
    let e = plan.find_env(env).ok_or_else(|| trf!("环境 {env} 不存在", "Environment {env} does not exist"))?;
    let s = e.find_service(service).ok_or_else(|| trf!("服务 {service} 不存在", "Service {service} does not exist"))?;
    Ok((e, s))
}

/// Remember (or forget) the port in the project's maps. `wt` is the normalised worktree of the service.
pub fn store_port(p: &mut Project, wt: &str, service: &str, port: Option<u16>) {
    // whatever Kovra handed out before is dropped: restoring the allocation hands out a fresh port
    if let Some(m) = p.ports.get_mut(wt) {
        m.remove(service);
        if m.is_empty() {
            p.ports.remove(wt);
        }
    }
    match port {
        Some(port) => {
            p.user_ports.entry(wt.to_string()).or_default().insert(service.to_string(), port);
        }
        None => {
            if let Some(m) = p.user_ports.get_mut(wt) {
                m.remove(service);
                if m.is_empty() {
                    p.user_ports.remove(wt);
                }
            }
        }
    }
}

impl Supervisor {
    /// Validate a port without saving it (the popover asks while the user types).
    pub async fn check_service_port(&self, project_id: &str, env: &str, service: &str, port: i64) -> Result<PortCheck, String> {
        let (_p, _s, plan) = self.plan(project_id).await?;
        let self_up = plan_service(&plan, env, service).map(|(_, s)| self.key_is_active(&s.key)).unwrap_or(false);
        let (env, service) = (env.to_string(), service.to_string());
        tokio::task::spawn_blocking(move || {
            check_port(&plan, &env, &service, port, &|p| ready::port_in_use(p).then(|| ready::listener_of(p)), self_up)
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))
    }

    /// Choose the port of a service in an environment; `None` goes back to what Kovra decides (the project's default for
    /// the main environment, an allocated port otherwise).
    pub async fn set_service_port(&self, project_id: &str, env: &str, service: &str, port: Option<i64>) -> Result<PortChange, String> {
        let me = self.clone();
        let (id, env, service) = (project_id.to_string(), env.to_string(), service.to_string());
        let change = tokio::task::spawn_blocking(move || -> Result<PortChange, String> {
            let lock = me.inner.plan_lock(&id);
            let _g = lock.lock().unwrap();
            let (_p, _s, before) = plan_sync(&me.inner, &id)?;
            let (_, s) = plan_service(&before, &env, &service)?;
            let mut warnings = vec![];
            match port {
                Some(p) => {
                    let up = me.key_is_active(&s.key);
                    let c = check_port(&before, &env, &service, p, &|q| ready::port_in_use(q).then(|| ready::listener_of(q)), up);
                    if let Some(e) = c.error {
                        return Err(e);
                    }
                    warnings = c.warnings;
                }
                None => {
                    if let Some(msg) = unsettable(s) {
                        return Err(msg);
                    }
                }
            }
            let vars_before = linked_vars(&before, s);
            let wt = norm_path(&s.worktree);
            me.store().update_project(&id, |p| {
                store_port(p, &wt, &s.short(), port.map(|p| p as u16));
                Ok(())
            })?;
            let (_p, _s, after) = plan_sync(&me.inner, &id)?;
            let (_, t) = plan_service(&after, &env, &service)?;
            let mut affected = vec![];
            for (key, (e_id, short, vars)) in linked_vars(&after, t) {
                if vars_before.get(&key).is_some_and(|(_, _, v)| *v == vars) {
                    continue;
                }
                let env_name = after.find_env(&e_id).map(|e| e.name.clone()).unwrap_or_else(|| e_id.clone());
                affected.push(AffectedService { running: me.key_is_active(&key), key, env: e_id, env_name, service: short });
            }
            Ok(PortChange { port: t.port, source: t.port_source, warnings, affected })
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))??;
        self.emit_envs_changed(project_id);
        Ok(change)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::envs::plan_project;
    use crate::git::Worktree;
    use std::collections::HashMap;

    fn wt(path: &str, branch: &str) -> Worktree {
        Worktree { path: path.into(), head: None, branch: Some(branch.into()), bare: false, detached: false, prunable: false }
    }

    fn plan() -> (Project, ProjectPlan) {
        let svc = |port| ServiceDef { launcher: Some("custom".into()), cmd: "x".into(), port: Some(port), port_env: Some("PORT".into()), ..Default::default() };
        let repo = Repo { name: "web".into(), path: "/code/web".into(), services: [("dev".to_string(), svc(5173))].into() };
        let p = Project { id: "p".into(), name: "P".into(), repos: vec![repo], ..Default::default() };
        let map = HashMap::from([("web".to_string(), vec![wt("/code/web", "main"), wt("/code/web_a", "feature/aa")])]);
        let pl = plan_project(&p, &map, &HashMap::new(), &|_| true, false).unwrap();
        (p, pl)
    }

    #[test]
    fn warnings_name_the_program_that_holds_the_port_unless_it_is_the_service_itself() {
        let (_p, pl) = plan();
        let busy = |p: u16| (p == 5000).then(|| Some((1234, "node.exe".to_string())));
        let c = check_port(&pl, "aa", "web/dev", 5000, &busy, false);
        assert_eq!(c, PortCheck { error: None, warnings: vec!["正被 node.exe（PID 1234）占用，启动时会失败".into()] });
        // unknown program
        let c = check_port(&pl, "aa", "web/dev", 5000, &|_| Some(None), false);
        assert_eq!(c.warnings, vec!["正被其它程序占用，启动时会失败"]);
        // its own port while it is up: nothing to say
        let own = pl.find_env("aa").unwrap().find_service("web/dev").unwrap().port.unwrap();
        assert!(check_port(&pl, "aa", "web/dev", own as i64, &|_| Some(None), true).warnings.is_empty());
        assert_eq!(check_port(&pl, "aa", "web/dev", own as i64, &|_| Some(None), false).warnings.len(), 1);
        // below 1024: a warning, no error
        let c = check_port(&pl, "aa", "web/dev", 80, &|_| None, false);
        assert_eq!(c, PortCheck { error: None, warnings: vec!["系统端口可能需要管理员权限".into()] });
    }

    #[test]
    fn conflicts_name_the_environment_and_the_service() {
        let (_p, pl) = plan();
        let c = check_port(&pl, "aa", "web/dev", 5173, &|_| None, false);
        assert_eq!(c.error.as_deref(), Some("已被 主环境 / dev 使用"));
        let c = check_port(&pl, "main", "web/dev", 5183, &|_| None, false);
        assert_eq!(c.error.as_deref(), Some("已被 aa / dev 使用"));
        assert!(check_port(&pl, "main", "web/dev", 5173, &|_| None, false).error.is_none(), "itself");
    }

    #[test]
    fn storing_and_forgetting_a_port() {
        let (mut p, _) = plan();
        p.ports.entry("/code/web_a".into()).or_default().insert("web/dev".into(), 5183);
        store_port(&mut p, "/code/web_a", "web/dev", Some(7000));
        assert_eq!(p.user_ports["/code/web_a"]["web/dev"], 7000);
        assert!(p.ports.is_empty(), "the allocation is dropped");
        store_port(&mut p, "/code/web_a", "web/dev", None);
        assert!(p.user_ports.is_empty() && p.ports.is_empty());
    }
}
