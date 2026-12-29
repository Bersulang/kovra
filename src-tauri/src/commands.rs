//! Tauri commands and the event sink. Thin wrappers: all logic lives in the core modules.

use crate::branchops::{BranchList, SwitchPreflight, SwitchRequest, SwitchResult};
use crate::detect::{self, RepoFound, RepoInspection};
use crate::envops::{self, NewEnvForm, NewEnvRepo, RepoFiles, ServiceOptions, WorktreeOption};
use crate::envs::EffectiveService;
use crate::events::{Event, EventSink};
use crate::external::ops::TakeOverResult;
use crate::external::{ExternalChoice, ExternalProc, KillItem, PortHolder, StartServiceResult};
use crate::launchers::{self, Ctx, LauncherInfo};
use crate::model::{Project, ProjectSettings, Repo, ServiceDef, Settings};
use crate::process::logbuf::{self, DiskLogContent, DiskLogFile, LogLine};
use crate::supervisor::ServiceTerm;
use crate::store::{ProjectList, Store};
use crate::supervisor::{EnvironmentsView, RunningSummary, StartEnvResult, Supervisor};
use tauri::{AppHandle, Emitter, Manager, State};

pub struct AppState {
    pub store: Store,
    pub supervisor: Supervisor,
    pub terminals: std::sync::Arc<crate::terminals::TerminalManager>,
    pub tasks: std::sync::Arc<crate::tasks::TaskManager>,
}

/// Forwards core events to the webview (`service-status`, `log-batch`, `envs-changed`), and turns a crash
/// that happens while nobody looks at the window into a system notification.
pub struct TauriSink {
    app: AppHandle,
    crashes: crate::notify::CrashTracker,
}

impl TauriSink {
    pub fn new(app: AppHandle) -> Self {
        Self { app, crashes: Default::default() }
    }

    /// Visible, not minimised and focused.
    fn window_in_front(&self) -> bool {
        self.app
            .get_webview_window("main")
            .map(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false) && w.is_focused().unwrap_or(false))
            .unwrap_or(false)
    }

    fn notify_crash(&self, ev: &crate::events::ServiceStatusEvent) {
        let was = self.crashes.update(&ev.key, ev.runtime.status);
        if !crate::notify::should_notify(was, ev.runtime.status, self.window_in_front()) {
            return;
        }
        let Some((project, env, short)) = crate::notify::parse_key(&ev.key) else {
            return;
        };
        let (project, env, short, rt) = (project.to_string(), env.to_string(), short.to_string(), ev.runtime.clone());
        let app = self.app.clone();
        tauri::async_runtime::spawn(async move {
            let name = match app.try_state::<AppState>() {
                Some(state) => match state.supervisor.get_environments(&project).await {
                    Ok(v) => v.environments.iter().find(|e| e.id == env).map(|e| e.name.clone()),
                    Err(_) => None,
                },
                None => None,
            }
            .unwrap_or_else(|| env.clone());
            let (title, body) = crate::notify::crash_text(&short, &name, &rt);
            let id = app.config().identifier.clone();
            let click = app.clone();
            let shown = crate::notify::show(&id, &title, &body, move || {
                crate::commands_ext::show_main_window(&click);
                let _ = click.emit("open-env", crate::notify::OpenEnv { project_id: project.clone(), env_id: env.clone() });
            });
            // (nobody sees stderr of the installed app; the end-to-end test and `tauri dev` do)
            eprintln!("[kovra] crash notification ({}): {title} | {body}", if shown.is_ok() { "shown" } else { "failed" });
        });
    }
}

impl EventSink for TauriSink {
    fn emit(&self, event: Event) {
        if let Event::ServiceStatus(ev) = &event {
            self.notify_crash(ev);
        }
        let _ = self.app.emit(event.name(), event.payload());
    }
}

pub type CmdResult<T> = Result<T, String>;

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> CmdResult<T> + Send + 'static) -> CmdResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))?
}

// ---- projects ----

#[tauri::command]
pub async fn list_projects(state: State<'_, AppState>) -> CmdResult<ProjectList> {
    let store = state.store.clone();
    blocking(move || store.read_projects()).await
}

#[tauri::command]
pub fn get_project(state: State<'_, AppState>, id: String) -> CmdResult<Project> {
    state.store.get_project(&id)
}

/// Save a project assembled in "添加项目" (recognises links, writes the file).
#[tauri::command]
pub async fn create_project(state: State<'_, AppState>, project: Project) -> CmdResult<Project> {
    let store = state.store.clone();
    let saved = blocking(move || envops::create_project(&store, project)).await?;
    state.supervisor.emit_envs_changed(&saved.id);
    Ok(saved)
}

#[tauri::command]
pub fn rename_project(state: State<'_, AppState>, id: String, name: String) -> CmdResult<()> {
    envops::rename_project(&state.store, &id, &name)?;
    state.supervisor.emit_envs_changed(&id);
    Ok(())
}

#[tauri::command]
pub async fn delete_project(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    if !state.supervisor.active_keys(&id).is_empty() {
        return Err(tr!("该项目还有服务在运行，请先停止后再移除", "Services of this project are still running; stop them before removing it").into());
    }
    // the shells of its services and its terminals would keep the folders in use, and a queued start would start something
    state.supervisor.close_project(&id).await?;
    state.store.delete_project(&id)?;
    state.supervisor.emit_envs_changed(&id);
    Ok(())
}

#[tauri::command]
pub fn save_service(state: State<'_, AppState>, project_id: String, repo: String, service: String, def: ServiceDef) -> CmdResult<()> {
    envops::save_service(&state.store, &project_id, &repo, &service, def)?;
    state.supervisor.emit_envs_changed(&project_id);
    Ok(())
}

/// "添加服务 > 添加仓库": append repositories to a project (ports of the other environments are allocated right away).
#[tauri::command]
pub async fn add_repos(state: State<'_, AppState>, project_id: String, repos: Vec<Repo>) -> CmdResult<Project> {
    let store = state.store.clone();
    let id = project_id.clone();
    let saved = blocking(move || envops::add_repos(&store, &id, repos)).await?;
    // the usual planning hands out the ports and remembers them; a failure here shows up when the environments are read
    let _ = state.supervisor.plan(&project_id).await;
    state.supervisor.emit_envs_changed(&project_id);
    Ok(saved)
}

/// "在现有仓库里加一个服务".
#[tauri::command]
pub async fn add_service(state: State<'_, AppState>, project_id: String, repo: String, service: String, def: ServiceDef) -> CmdResult<()> {
    let store = state.store.clone();
    let id = project_id.clone();
    blocking(move || envops::add_service(&store, &id, &repo, &service, def)).await?;
    state.supervisor.emit_envs_changed(&project_id);
    Ok(())
}

/// Take a service out of the project (it is stopped everywhere first); `remove_repo` also drops the repository when it was
/// the last service. Files and worktrees stay.
#[tauri::command]
pub async fn remove_service(state: State<'_, AppState>, project_id: String, repo: String, service: String, remove_repo: bool) -> CmdResult<envops::Removal> {
    // refuse before stopping anything when there is nothing to remove
    let p = state.store.get_project(&project_id)?;
    envops::check_removable(&p, &repo, &service)?;
    state.supervisor.stop_service_everywhere(&project_id, &format!("{repo}/{service}")).await?;
    let store = state.store.clone();
    let id = project_id.clone();
    let out = blocking(move || envops::remove_service(&store, &id, &repo, &service, remove_repo)).await?;
    state.supervisor.emit_envs_changed(&project_id);
    Ok(out)
}

#[tauri::command]
pub fn save_project_settings(state: State<'_, AppState>, project_id: String, settings: ProjectSettings) -> CmdResult<()> {
    envops::save_project_settings(&state.store, &project_id, settings)
}

#[tauri::command]
pub async fn rescan_links(state: State<'_, AppState>, project_id: String) -> CmdResult<usize> {
    let store = state.store.clone();
    let id = project_id.clone();
    let n = blocking(move || envops::rescan_links(&store, &id)).await?;
    state.supervisor.emit_envs_changed(&project_id);
    Ok(n)
}

#[tauri::command]
pub fn service_options(state: State<'_, AppState>, project_id: String, repo: String, service: String) -> CmdResult<ServiceOptions> {
    let p = state.store.get_project(&project_id)?;
    envops::service_options(&p, &repo, &service)
}

// ---- adding a project ----

/// The git repositories at (or just below) a folder the user picked.
#[tauri::command]
pub async fn find_repos(path: String) -> CmdResult<Vec<RepoFound>> {
    blocking(move || detect::find_repos(&path)).await
}

/// The projects on this computer that are not in Kovra yet, the latest first.
#[tauri::command]
pub async fn nearby_projects(state: State<'_, AppState>) -> CmdResult<Vec<crate::nearby::Nearby>> {
    let known: Vec<String> = state.store.list_projects()?.into_iter().flat_map(|p| p.repos).map(|r| r.path).collect();
    blocking(move || Ok(crate::nearby::suggest(&known))).await
}

#[tauri::command]
pub async fn inspect_repo(path: String) -> CmdResult<RepoInspection> {
    blocking(move || detect::inspect_repo(&path)).await
}

/// The start commands the 「在现有仓库里加一个服务」 form offers for a repository of the project.
#[tauri::command]
pub async fn command_choices(state: State<'_, AppState>, project_id: String, repo: String) -> CmdResult<Vec<detect::CommandChoice>> {
    let p = state.store.get_project(&project_id)?;
    let r = p.repos.iter().find(|r| r.name == repo).ok_or_else(|| trf!("仓库 {repo} 不存在", "Repository {repo} does not exist"))?;
    let path = r.path.clone();
    blocking(move || Ok(detect::command_choices(std::path::Path::new(&path), cfg!(windows)))).await
}

/// What can be done once in the repositories of a project (tests, a build, a migration).
#[tauri::command]
pub async fn list_tasks(state: State<'_, AppState>, project_id: String) -> CmdResult<Vec<crate::tasks::TaskDef>> {
    let p = state.store.get_project(&project_id)?;
    blocking(move || Ok(p.repos.iter().flat_map(|r| crate::tasks::list(std::path::Path::new(&r.path), &r.name, cfg!(windows))).collect())).await
}

/// Run one of them in an environment: in its worktree of the repository (the main directory when it has none), with the variables
/// its services of that repository get.
#[tauri::command]
pub async fn run_task(state: State<'_, AppState>, project_id: String, env: String, id: String) -> CmdResult<crate::events::TaskStatus> {
    let view = state.supervisor.get_environments(&project_id).await?;
    let repo = id.split(':').next().unwrap_or_default().to_string();
    let of = |e: &crate::supervisor::EnvironmentInfo| e.members.iter().find(|m| m.repo == repo).and_then(|m| m.worktree.clone()).map(|w| (e.id.clone(), w));
    let asked = view.environments.iter().find(|e| e.id == env).ok_or_else(|| trf!("工作树 {env} 不存在", "Worktree {env} does not exist"))?;
    let (at, dir) = of(asked)
        .or_else(|| view.environments.iter().find(|e| e.is_main).and_then(of))
        .ok_or_else(|| trf!("仓库 {repo} 不存在", "Repository {repo} does not exist"))?;
    let (root, name) = (dir.clone(), repo.clone());
    let def = blocking(move || Ok(crate::tasks::list(std::path::Path::new(&root), &name, cfg!(windows)))).await?;
    let def = def.into_iter().find(|t| t.id == id).ok_or_else(|| trf!("这个目录里没有 {id}", "There is no {id} in this directory"))?;
    let vars = match state.supervisor.get_effective_config(&project_id, &at).await {
        Ok(eff) => eff.iter().find(|s| s.repo == repo).map(crate::terminals::service_env).unwrap_or_default(),
        Err(_) => vec![],
    };
    let req = crate::tasks::TaskRequest { project: project_id, env, def, cwd: dir.into(), vars };
    state.tasks.start(req, tokio::runtime::Handle::current())
}

#[tauri::command]
pub async fn stop_task(state: State<'_, AppState>, key: String) -> CmdResult<()> {
    let tasks = state.tasks.clone();
    blocking(move || {
        tasks.stop(&key);
        Ok(())
    })
    .await
}

/// The last run of everything that ran since Kovra started.
#[tauri::command]
pub fn task_runs(state: State<'_, AppState>) -> Vec<crate::events::TaskStatus> {
    state.tasks.all()
}

#[tauri::command]
pub fn task_logs(state: State<'_, AppState>, key: String) -> Vec<LogLine> {
    state.tasks.logs(&key)
}

/// The whole list of launch presets (for the "启动方式" drop-down).
#[tauri::command]
pub fn list_launchers() -> Vec<LauncherInfo> {
    launchers::list(cfg!(windows))
}

/// The service definition preset `id` produces for the repository at `path`. `cwd` is the service
/// directory relative to the repository root.
#[tauri::command]
pub async fn launcher_service(path: String, id: String, cwd: Option<String>) -> CmdResult<ServiceDef> {
    blocking(move || {
        let root = std::path::PathBuf::from(&path);
        let cwd = cwd.unwrap_or_default();
        let cwd_trimmed = cwd.trim();
        let dir = if cwd_trimmed.is_empty() {
            root.clone()
        } else {
            let rel = std::path::Path::new(cwd_trimmed);
            if !rel.components().all(|c| matches!(c, std::path::Component::Normal(_) | std::path::Component::CurDir)) {
                return Err(trf!("工作目录必须是仓库内的相对路径：{cwd_trimmed}", "The working folder must be a path inside the repository: {cwd_trimmed}"));
            }
            root.join(rel)
        };
        let cx = Ctx::at(&dir, &root, cfg!(windows));
        let mut def = launchers::build(&id, &cx).ok_or_else(|| trf!("未知的启动方式：{id}", "Unknown launcher: {id}"))?;
        def.cmd.clear();
        def.cwd = cwd_trimmed.to_string();
        Ok(def)
    })
    .await
}

// ---- environments ----

#[tauri::command]
pub async fn get_environments(state: State<'_, AppState>, project_id: String) -> CmdResult<EnvironmentsView> {
    state.supervisor.get_environments(&project_id).await
}

#[tauri::command]
pub async fn new_env_form(state: State<'_, AppState>, project_id: String) -> CmdResult<NewEnvForm> {
    state.supervisor.new_env_form(&project_id).await
}

#[tauri::command]
pub async fn create_env(state: State<'_, AppState>, project_id: String, name: String, repos: Vec<NewEnvRepo>) -> CmdResult<envops::CreatedEnv> {
    state.supervisor.create_env(&project_id, &name, repos).await
}

#[tauri::command]
pub async fn rename_env(state: State<'_, AppState>, project_id: String, env: String, name: String) -> CmdResult<()> {
    state.supervisor.rename_env(&project_id, &env, &name).await
}

#[tauri::command]
pub async fn hide_env(state: State<'_, AppState>, project_id: String, env: String) -> CmdResult<()> {
    state.supervisor.hide_env(&project_id, &env).await
}

#[tauri::command]
pub async fn unhide_env(state: State<'_, AppState>, project_id: String, env: String) -> CmdResult<()> {
    state.supervisor.unhide_env(&project_id, &env).await
}

#[tauri::command]
pub async fn delete_env(state: State<'_, AppState>, project_id: String, env: String, remove_worktrees: bool) -> CmdResult<()> {
    state.supervisor.delete_env(&project_id, &env, remove_worktrees).await
}

#[tauri::command]
pub async fn set_member(
    state: State<'_, AppState>,
    project_id: String,
    env: String,
    repo: String,
    worktree: Option<String>,
) -> CmdResult<()> {
    state.supervisor.set_member(&project_id, &env, &repo, worktree).await
}

#[tauri::command]
pub async fn repo_worktrees(state: State<'_, AppState>, project_id: String, repo: String) -> CmdResult<Vec<WorktreeOption>> {
    state.supervisor.repo_worktrees(&project_id, &repo).await
}

// ---- local configuration files ----

/// Files the environment's own worktrees lack compared with the main directories.
#[tauri::command]
pub async fn missing_local_files(state: State<'_, AppState>, project_id: String, env: String) -> CmdResult<Vec<RepoFiles>> {
    state.supervisor.missing_local_files(&project_id, &env).await
}

/// Copy them (never over an existing file); `repo` limits it to one repository.
#[tauri::command]
pub async fn sync_local_files(state: State<'_, AppState>, project_id: String, env: String, repo: Option<String>) -> CmdResult<Vec<RepoFiles>> {
    state.supervisor.sync_local_files(&project_id, &env, repo).await
}

/// The 补齐 dialog: what the main directories have that the environment's worktrees lack.
#[tauri::command]
pub async fn scan_local_files(state: State<'_, AppState>, project_id: String, env: String) -> CmdResult<Vec<envops::RepoCandidates>> {
    state.supervisor.scan_local_files(&project_id, &env).await
}

/// Copy the files ticked there (never over an existing file).
#[tauri::command]
pub async fn copy_chosen_local_files(state: State<'_, AppState>, project_id: String, env: String, picks: Vec<envops::RepoPick>) -> CmdResult<Vec<RepoFiles>> {
    state.supervisor.copy_chosen_local_files(&project_id, &env, picks).await
}

/// "将会复制": what the patterns select in the main directories.
#[tauri::command]
pub async fn preview_local_files(state: State<'_, AppState>, project_id: String, patterns: Vec<String>) -> CmdResult<Vec<RepoFiles>> {
    let p = state.store.get_project(&project_id)?;
    blocking(move || envops::preview_local_files(&p, &patterns)).await
}

// ---- branches ----

#[tauri::command]
pub async fn list_branches(state: State<'_, AppState>, project_id: String, repo: String, worktree: String) -> CmdResult<BranchList> {
    state.supervisor.list_branches(&project_id, &repo, &worktree).await
}

#[tauri::command]
pub async fn switch_preflight(state: State<'_, AppState>, project_id: String, repo: String, worktree: String) -> CmdResult<SwitchPreflight> {
    state.supervisor.switch_preflight(&project_id, &repo, &worktree).await
}

#[tauri::command]
pub async fn switch_branch(
    state: State<'_, AppState>,
    project_id: String,
    repo: String,
    worktree: String,
    request: SwitchRequest,
) -> CmdResult<SwitchResult> {
    state.supervisor.switch_branch(&project_id, &repo, &worktree, request).await
}

// ---- git graph: read-only ----

/// A page of the history of a repository (or one of its worktrees) of the project. `scope`: `all` or `head`.
#[tauri::command]
pub async fn git_log(state: State<'_, AppState>, project_id: String, repo_path: String, scope: String, skip: usize, limit: usize, filter: Option<crate::gitlog::LogFilter>) -> CmdResult<crate::gitlog::GitLogPage> {
    let project = state.store.get_project(&project_id)?;
    blocking(move || {
        let dir = crate::gitlog::authorize(&project, &repo_path)?;
        crate::gitlog::log_filtered(&dir, &scope, skip, limit, &filter.unwrap_or_default())
    })
    .await
}

/// The whole message and the changed files of one commit.
#[tauri::command]
pub async fn git_commit_detail(state: State<'_, AppState>, project_id: String, repo_path: String, hash: String) -> CmdResult<crate::gitlog::GitCommitDetail> {
    let project = state.store.get_project(&project_id)?;
    blocking(move || {
        let dir = crate::gitlog::authorize(&project, &repo_path)?;
        crate::gitlog::commit_detail(&dir, &hash)
    })
    .await
}

// ---- start / stop ----

#[tauri::command]
pub async fn start_env(state: State<'_, AppState>, project_id: String, env: String, force: Option<bool>, external: Option<ExternalChoice>) -> CmdResult<StartEnvResult> {
    state.supervisor.start_env(&project_id, &env, force.unwrap_or(false), external).await
}

#[tauri::command]
pub async fn stop_env(state: State<'_, AppState>, project_id: String, env: String) -> CmdResult<()> {
    state.supervisor.stop_env(&project_id, &env).await
}

#[tauri::command]
pub async fn restart_env(state: State<'_, AppState>, project_id: String, env: String, force: Option<bool>, external: Option<ExternalChoice>) -> CmdResult<StartEnvResult> {
    state.supervisor.restart_env(&project_id, &env, force.unwrap_or(false), external).await
}

#[tauri::command]
pub async fn start_service(state: State<'_, AppState>, key: String) -> CmdResult<StartServiceResult> {
    state.supervisor.start_service(&key).await
}

#[tauri::command]
pub async fn stop_service(state: State<'_, AppState>, key: String) -> CmdResult<()> {
    state.supervisor.stop_service(&key).await
}

#[tauri::command]
pub async fn restart_service(state: State<'_, AppState>, key: String) -> CmdResult<()> {
    state.supervisor.restart_service(&key).await
}

// ---- external processes ----

/// The runs of the services in the last two hours, with what they used (`since`: only what is newer).
#[tauri::command]
pub fn usage_history(state: State<'_, AppState>, since: Option<u64>) -> Vec<crate::history::ServiceHistory> {
    state.supervisor.usage_history(since)
}

/// The processes Kovra did not start that belong to a project, as of the last scan.
#[tauri::command]
pub async fn list_external(state: State<'_, AppState>) -> CmdResult<Vec<ExternalProc>> {
    state.supervisor.list_external().await
}

/// Scan now (the page's "刷新").
#[tauri::command]
pub async fn refresh_external(state: State<'_, AppState>) -> CmdResult<Vec<ExternalProc>> {
    state.supervisor.refresh_external().await
}

/// End a listed process (or the one a port lookup found) and everything below it. Refuses a process that is not the one that was
/// seen (`created_at` is its start time).
#[tauri::command]
pub async fn kill_external(state: State<'_, AppState>, pid: u32, created_at: u64) -> CmdResult<Vec<KillItem>> {
    state.supervisor.kill_external(pid, created_at).await
}

/// End the external process that runs a service, wait for its port, and start the service in its own terminal.
#[tauri::command]
pub async fn take_over(state: State<'_, AppState>, project_id: String, env: String, service: String, pid: u32, created_at: u64) -> CmdResult<TakeOverResult> {
    state.supervisor.take_over(&project_id, &env, &service, pid, created_at).await
}

/// Who listens on a port ("按端口查找"), whether or not it has anything to do with the project.
#[tauri::command]
pub async fn lookup_port(state: State<'_, AppState>, port: u16) -> CmdResult<Option<PortHolder>> {
    state.supervisor.lookup_port(port).await
}

// ---- logs ----

#[tauri::command]
pub fn get_logs(state: State<'_, AppState>, key: String, after_seq: Option<u64>, limit: Option<usize>) -> Vec<LogLine> {
    state.supervisor.get_logs(&key, after_seq, limit.unwrap_or(1000))
}

/// The terminal of a service (its shell is created now when it has none).
#[tauri::command]
pub async fn ensure_service_terminal(state: State<'_, AppState>, key: String, cols: u16, rows: u16) -> CmdResult<ServiceTerm> {
    state.supervisor.ensure_service_terminal(&key, cols, rows).await
}

/// Back to the command Kovra assembles for the service.
#[tauri::command]
pub fn reset_service_command(state: State<'_, AppState>, key: String) {
    state.supervisor.reset_command(&key)
}

/// Make the service's current command its fixed start command (written to the project file).
#[tauri::command]
pub async fn pin_service_command(state: State<'_, AppState>, key: String) -> CmdResult<String> {
    state.supervisor.pin_command(&key).await
}

#[tauri::command]
pub fn clear_logs(state: State<'_, AppState>, key: String) {
    state.supervisor.clear_logs(&key)
}

#[tauri::command]
pub fn log_file_path(state: State<'_, AppState>, key: String) -> CmdResult<String> {
    state.supervisor.log_file_path(&key)
}

#[tauri::command]
pub async fn list_project_log_files(state: State<'_, AppState>, project_id: String) -> CmdResult<Vec<DiskLogFile>> {
    let dir = state.store.project_logs_dir(&project_id);
    tokio::task::spawn_blocking(move || logbuf::list_project_log_files(&dir))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn read_log_file(state: State<'_, AppState>, path: String, tail_lines: Option<usize>) -> CmdResult<DiskLogContent> {
    let root = state.store.logs_dir();
    let tail = tail_lines.unwrap_or(5000);
    tokio::task::spawn_blocking(move || logbuf::read_log_file(&root, std::path::Path::new(&path), tail))
        .await
        .map_err(|e| e.to_string())?
}

// ---- config ----

/// Would this port do for the service? (error: no; warnings: yes, but.)
#[tauri::command]
pub async fn check_service_port(state: State<'_, AppState>, project_id: String, env: String, service: String, port: i64) -> CmdResult<crate::ports::PortCheck> {
    state.supervisor.check_service_port(&project_id, &env, &service, port).await
}

/// Choose the port of `service` (`repo/service`) in `env`; `null` restores the automatic port (the project's default in the main environment).
#[tauri::command]
pub async fn set_service_port(state: State<'_, AppState>, project_id: String, env: String, service: String, port: Option<i64>) -> CmdResult<crate::ports::PortChange> {
    state.supervisor.set_service_port(&project_id, &env, &service, port).await
}

#[tauri::command]
pub async fn get_effective_config(state: State<'_, AppState>, project_id: String, env: String) -> CmdResult<Vec<EffectiveService>> {
    state.supervisor.get_effective_config(&project_id, &env).await
}

// ---- settings ----

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> CmdResult<Settings> {
    state.store.load_settings()
}

/// What was wrong with the settings file, once (the settings that could not be read have their defaults).
#[tauri::command]
pub fn settings_notice(state: State<'_, AppState>) -> Option<String> {
    state.store.take_settings_notice()
}

#[tauri::command]
pub fn save_settings(app: tauri::AppHandle, state: State<'_, AppState>, settings: Settings) -> CmdResult<()> {
    state.store.save_settings(&settings)?;
    // the backend's texts and the tray menu follow at once
    crate::i18n::apply(settings.language);
    crate::refresh_tray_texts(&app);
    Ok(())
}

/// The language of the system (`zh-CN`, `en-US`, …): what 跟随系统 follows, here and in the interface.
#[tauri::command]
pub fn system_language() -> String {
    crate::i18n::system_language()
}

// ---- quit ----

static UNSAVED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The window has work that is not saved (a file being edited, a merge, settings): quitting asks there first.
#[tauri::command]
pub fn set_unsaved(unsaved: bool) {
    UNSAVED.store(unsaved, std::sync::atomic::Ordering::Relaxed);
}

pub fn has_unsaved() -> bool {
    UNSAVED.load(std::sync::atomic::Ordering::Relaxed)
}

#[tauri::command]
pub fn running_summary(state: State<'_, AppState>) -> RunningSummary {
    state.supervisor.running_summary()
}

/// Exit the app. Services never outlive Kovra: `stop_services = true` stops them gracefully
/// first, `false` kills the process trees immediately.
#[tauri::command]
pub async fn quit_app(app: AppHandle, state: State<'_, AppState>, stop_services: bool) -> CmdResult<()> {
    if stop_services {
        let _ = state.supervisor.stop_all().await;
    }
    state.supervisor.kill_all_now();
    app.exit(0);
    Ok(())
}

// ---- user terminals ----

/// The shells this machine has, and the one a new terminal starts by default.
#[derive(serde::Serialize)]
pub struct ShellList {
    pub shells: Vec<crate::shells::Shell>,
    pub default: Option<String>,
    /// the build number of Windows (the terminals of the window need it for ConPTY); absent elsewhere
    pub windows_build: Option<u32>,
}

#[tauri::command]
pub fn list_shells(state: State<'_, AppState>) -> ShellList {
    let shells = crate::shells::detect();
    let chosen = state.store.load_settings().ok().and_then(|s| s.default_shell);
    let default = crate::shells::pick(&shells, chosen.as_deref()).map(|s| s.id.to_string());
    ShellList { shells, default, windows_build: crate::appinfo::windows_build() }
}

/// Open a terminal under a service (`repo/service`): in the directory it runs in, with its final variables.
#[tauri::command]
pub async fn create_terminal(
    state: State<'_, AppState>,
    project_id: String,
    env: String,
    service: String,
    shell: Option<String>,
    cols: u16,
    rows: u16,
) -> CmdResult<crate::terminals::TermInfo> {
    let eff = state.supervisor.get_effective_config(&project_id, &env).await?;
    state.supervisor.refuse_while_deleting(&crate::envs::service_key(&project_id, &env, &service))?;
    let (cwd, vars) = crate::terminals::terminal_context(&eff, &service).ok_or_else(|| trf!("工作树里没有服务 {service}", "No service {service} in the worktree"))?;
    let shells = crate::shells::detect();
    let chosen = shell.or_else(|| state.store.load_settings().ok().and_then(|s| s.default_shell));
    let sh = crate::shells::pick(&shells, chosen.as_deref()).cloned().ok_or(tr!("没有找到可用的 shell", "No usable shell found"))?;
    let launch = crate::shells::launch(&sh, &crate::shells::script_dir());
    let env = vars.into_iter().chain(launch.env).collect();
    let req = crate::terminals::TermRequest { shell: sh, args: Some(launch.args), cwd: std::path::PathBuf::from(cwd), env, cols, rows, observer: None, owner: None, project: Some(project_id) };
    // spawning a ConPTY takes a moment: keep it off the async threads
    let terminals = state.terminals.clone();
    blocking(move || terminals.create(req)).await
}

#[tauri::command]
pub fn write_terminal(state: State<'_, AppState>, id: String, data: String) -> CmdResult<()> {
    state.terminals.write(&id, &data)
}

#[tauri::command]
pub fn resize_terminal(state: State<'_, AppState>, id: String, cols: u16, rows: u16) -> CmdResult<()> {
    state.terminals.resize(&id, cols, rows)
}

#[tauri::command]
pub fn close_terminal(state: State<'_, AppState>, id: String) {
    state.terminals.close(&id)
}

/// What a terminal printed so far and where that ends (the window shows a terminal after its output began).
#[derive(serde::Serialize)]
pub struct TermSnapshot {
    pub data: String,
    pub end: u64,
}

#[tauri::command]
pub fn term_snapshot(state: State<'_, AppState>, id: String) -> CmdResult<TermSnapshot> {
    let (data, end) = state.terminals.snapshot(&id).ok_or(tr!("这个终端已经关闭", "This terminal is closed"))?;
    Ok(TermSnapshot { data, end })
}

#[tauri::command]
pub fn list_terminals(state: State<'_, AppState>) -> Vec<crate::terminals::TermInfo> {
    state.terminals.list()
}

// ---- the Git module ----

/// The directory of a repository (or worktree) of the project, checked.
async fn git_target(state: &State<'_, AppState>, project_id: &str, path: &str) -> CmdResult<String> {
    let project = state.store.get_project(project_id)?;
    let path = path.to_string();
    blocking(move || crate::gitlog::authorize(&project, &path)).await
}

fn git_progress(state: &State<'_, AppState>, op_id: &str) -> std::sync::Arc<dyn Fn(&str) + Send + Sync> {
    let sink = state.supervisor.inner.sink.clone();
    let id = op_id.to_string();
    let last = std::sync::atomic::AtomicU64::new(0);
    std::sync::Arc::new(move |line: &str| {
        let now = crate::gitconsole::now_ms();
        if now.saturating_sub(last.load(std::sync::atomic::Ordering::Relaxed)) < 120 {
            return;
        }
        last.store(now, std::sync::atomic::Ordering::Relaxed);
        sink.emit(Event::GitProgress(crate::events::GitProgress { op_id: id.clone(), line: line.trim().to_string() }));
    })
}

#[tauri::command]
pub async fn git_status(state: State<'_, AppState>, project_id: String, path: String, show_ignored: bool) -> CmdResult<crate::gitops::GitStatus> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitops::status(&dir, show_ignored)).await
}

#[tauri::command]
pub async fn git_file_diff(state: State<'_, AppState>, project_id: String, path: String, file: String, from: Option<String>) -> CmdResult<crate::gitops::FileDiff> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitops::file_diff(&dir, &file, from.as_deref())).await
}

#[tauri::command]
pub async fn git_write_file(state: State<'_, AppState>, project_id: String, path: String, file: String, content: String, base: Option<String>) -> CmdResult<crate::gitops::WriteOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitops::write_file(&dir, &file, &content, base.as_deref())).await
}

/// `repo/service` of the services running in the directory (asked before an operation that changes its files).
#[tauri::command]
pub async fn git_running(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<Vec<String>> {
    let dir = git_target(&state, &project_id, &path).await?;
    state.supervisor.git_running(&project_id, &dir).await
}

#[tauri::command]
pub async fn git_discard(state: State<'_, AppState>, project_id: String, path: String, items: Vec<crate::gitops::ChangeRef>) -> CmdResult<crate::gitflow::DiscardResult> {
    let dir = git_target(&state, &project_id, &path).await?;
    state.supervisor.git_discard(&project_id, &dir, items).await
}

#[tauri::command]
pub async fn git_delete_untracked(state: State<'_, AppState>, project_id: String, path: String, files: Vec<String>) -> CmdResult<usize> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitops::delete_untracked(&dir, &files)).await
}

#[tauri::command]
pub async fn git_ignore(state: State<'_, AppState>, project_id: String, path: String, pattern: String) -> CmdResult<bool> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitops::add_ignore(&dir, &pattern)).await
}

#[tauri::command]
pub async fn git_resolve(state: State<'_, AppState>, project_id: String, path: String, files: Vec<String>) -> CmdResult<()> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitops::mark_resolved(&dir, &files)).await
}

#[tauri::command]
pub async fn git_last_commit(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<Option<crate::gitops::LastCommit>> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitops::last_commit(&dir)).await
}

#[tauri::command]
pub async fn git_commit(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitops::CommitRequest, op_id: String) -> CmdResult<crate::gitops::CommitOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    let progress = git_progress(&state, &op_id);
    let op = crate::gitops::begin_op(&op_id);
    let home = state.store.home().to_path_buf();
    let (d2, msg) = (dir.clone(), request.message.clone());
    let r = blocking(move || crate::gitops::commit(&dir, &request, Some(op), Some(progress))).await;
    crate::gitops::end_op(&op_id);
    if matches!(&r, Ok(o) if o.status == "ok") {
        let _ = blocking(move || crate::gitmsg::remember(&home, &d2, &msg)).await;
    }
    r
}

/// `fetch`, `push` or `update` (a fast-forward pull; the services of the directory restart around it).
#[tauri::command]
pub async fn git_sync(state: State<'_, AppState>, project_id: String, path: String, kind: String, op_id: String) -> CmdResult<crate::gitflow::UpdateResult> {
    let dir = git_target(&state, &project_id, &path).await?;
    let progress = git_progress(&state, &op_id);
    let op = crate::gitops::begin_op(&op_id);
    let r = if kind == "update" {
        state.supervisor.git_update(&project_id, &dir, op.clone(), Some(progress)).await
    } else {
        let k = kind.clone();
        blocking(move || crate::gitops::sync(&dir, &k, Some(op), Some(progress)).map(|sync| crate::gitflow::UpdateResult { sync, restarted: vec![] })).await
    };
    crate::gitops::end_op(&op_id);
    r
}

#[tauri::command]
pub fn git_cancel(op_id: String) -> bool {
    crate::gitops::cancel_op(&op_id)
}

static GIT_WATCHES: std::sync::Mutex<Option<std::collections::HashMap<String, crate::gitops::Watch>>> = std::sync::Mutex::new(None);

/// Tell the window (`git-changed`) when the files of the worktree change, until `git_unwatch`.
#[tauri::command]
pub async fn git_watch(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<()> {
    let dir = git_target(&state, &project_id, &path).await?;
    let sink = state.supervisor.inner.sink.clone();
    let key = crate::paths::norm_path(&path);
    let w = blocking(move || {
        let p = path.clone();
        crate::gitops::watch(&dir, 500, move || sink.emit(Event::GitChanged(crate::events::GitChanged { path: p.clone() })))
    })
    .await?;
    GIT_WATCHES.lock().unwrap().get_or_insert_with(Default::default).insert(key, w);
    Ok(())
}

#[tauri::command]
pub fn git_unwatch(path: String) {
    let key = crate::paths::norm_path(&path);
    if let Some(m) = GIT_WATCHES.lock().unwrap().as_mut() {
        m.remove(&key);
    }
}

#[tauri::command]
pub fn git_console() -> Vec<crate::gitconsole::ConsoleEntry> {
    crate::gitconsole::entries()
}

#[tauri::command]
pub fn git_console_clear() {
    crate::gitconsole::clear();
}

// ---- the Git module: branches, merge / rebase, update, push, compare ----

#[tauri::command]
pub async fn git_branches(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<crate::gitbranch::BranchesInfo> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitbranch::branches(&dir)).await
}

#[tauri::command]
pub async fn git_check_branch_name(state: State<'_, AppState>, project_id: String, path: String, name: String) -> CmdResult<crate::gitbranch::NameCheck> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitbranch::check_name(&dir, &name)).await
}

#[tauri::command]
pub async fn git_resolve_ref(state: State<'_, AppState>, project_id: String, path: String, rev: String) -> CmdResult<crate::gitbranch::RevInfo> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitbranch::resolve_rev(&dir, &rev)).await
}

#[tauri::command]
pub async fn git_checkout(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitbranch::CheckoutRequest) -> CmdResult<crate::gitflow::Flow<crate::gitbranch::CheckoutOutcome>> {
    let dir = git_target(&state, &project_id, &path).await?;
    state.supervisor.git_checkout(&project_id, &dir, request).await
}

#[tauri::command]
pub async fn git_branch_rename(state: State<'_, AppState>, project_id: String, path: String, old: String, new: String) -> CmdResult<bool> {
    let dir = git_target(&state, &project_id, &path).await?;
    let r = state.supervisor.locked(&project_id, move || crate::gitbranch::rename(&dir, &old, &new)).await?;
    state.supervisor.emit_envs_changed(&project_id);
    r
}

#[tauri::command]
pub async fn git_branch_delete(state: State<'_, AppState>, project_id: String, path: String, name: String, force: bool) -> CmdResult<crate::gitbranch::DeleteOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    let r = state.supervisor.locked(&project_id, move || crate::gitbranch::delete_local(&dir, &name, force)).await?;
    state.supervisor.emit_envs_changed(&project_id);
    r
}

#[tauri::command]
pub async fn git_branch_restore(state: State<'_, AppState>, project_id: String, path: String, name: String, sha: String) -> CmdResult<()> {
    let dir = git_target(&state, &project_id, &path).await?;
    let r = state.supervisor.locked(&project_id, move || crate::gitbranch::restore(&dir, &name, &sha)).await?;
    state.supervisor.emit_envs_changed(&project_id);
    r
}

#[tauri::command]
pub async fn git_remote_branch_delete(state: State<'_, AppState>, project_id: String, path: String, remote: String, branch: String, op_id: String) -> CmdResult<crate::gitops::SyncResult> {
    let dir = git_target(&state, &project_id, &path).await?;
    let progress = git_progress(&state, &op_id);
    let op = crate::gitops::begin_op(&op_id);
    let r = blocking(move || crate::gitbranch::delete_remote(&dir, &remote, &branch, Some(op), Some(progress))).await;
    crate::gitops::end_op(&op_id);
    r
}

#[tauri::command]
pub async fn git_update_branch(state: State<'_, AppState>, project_id: String, path: String, name: String, op_id: String) -> CmdResult<crate::gitops::SyncResult> {
    let dir = git_target(&state, &project_id, &path).await?;
    let progress = git_progress(&state, &op_id);
    let op = crate::gitops::begin_op(&op_id);
    let r = blocking(move || crate::gitbranch::update_other_branch(&dir, &name, Some(op), Some(progress))).await;
    crate::gitops::end_op(&op_id);
    r
}

#[tauri::command]
pub async fn git_update_project(state: State<'_, AppState>, project_id: String, path: String, method: String, op_id: String) -> CmdResult<crate::gitflow::Flow<crate::gitbranch::UpdateOutcome>> {
    let dir = git_target(&state, &project_id, &path).await?;
    let progress = git_progress(&state, &op_id);
    let op = crate::gitops::begin_op(&op_id);
    let r = state.supervisor.git_update_project(&project_id, &dir, method, op, Some(progress)).await;
    crate::gitops::end_op(&op_id);
    r
}

#[tauri::command]
pub async fn git_integrate(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitbranch::IntegrateRequest) -> CmdResult<crate::gitflow::Flow<crate::gitbranch::IntegrateOutcome>> {
    let dir = git_target(&state, &project_id, &path).await?;
    state.supervisor.git_integrate(&project_id, &dir, request).await
}

#[tauri::command]
pub async fn git_op_abort(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<crate::gitflow::Flow<crate::gitbranch::AbortOutcome>> {
    let dir = git_target(&state, &project_id, &path).await?;
    state.supervisor.git_abort(&project_id, &dir).await
}

#[tauri::command]
pub async fn git_op_continue(state: State<'_, AppState>, project_id: String, path: String, fold: Option<bool>) -> CmdResult<crate::gitflow::Flow<crate::gitbranch::ContinueOutcome>> {
    let dir = git_target(&state, &project_id, &path).await?;
    state.supervisor.git_continue(&project_id, &dir, fold.unwrap_or(false)).await
}

#[tauri::command]
pub async fn git_push_preview(state: State<'_, AppState>, project_id: String, path: String, branch: Option<String>, remote: Option<String>, target: Option<String>, upto: Option<String>) -> CmdResult<crate::gitbranch::PushPreview> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitbranch::push_preview_upto(&dir, branch.as_deref(), remote.as_deref(), target.as_deref(), upto.as_deref())).await
}

#[tauri::command]
pub async fn git_push(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitbranch::PushRequest, op_id: String) -> CmdResult<crate::gitbranch::PushOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    let progress = git_progress(&state, &op_id);
    let op = crate::gitops::begin_op(&op_id);
    let r = blocking(move || crate::gitbranch::push(&dir, &request, Some(op), Some(progress))).await;
    crate::gitops::end_op(&op_id);
    r
}

#[tauri::command]
pub async fn git_compare(state: State<'_, AppState>, project_id: String, path: String, x: String) -> CmdResult<crate::gitbranch::CompareResult> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitbranch::compare(&dir, &x)).await
}

#[derive(serde::Serialize)]
pub struct WorktreeCompare {
    pub files: Vec<crate::gitlog::GitFile>,
    pub total_files: usize,
    pub truncated: bool,
}

#[tauri::command]
pub async fn git_compare_worktree(state: State<'_, AppState>, project_id: String, path: String, x: String) -> CmdResult<WorktreeCompare> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitbranch::compare_worktree(&dir, &x).map(|(files, total_files, truncated)| WorktreeCompare { files, total_files, truncated })).await
}

/// One file between two revisions (`right` absent: the worktree's file), read only.
#[tauri::command]
pub async fn git_ref_diff(state: State<'_, AppState>, project_id: String, path: String, file: String, from: Option<String>, left: String, right: Option<String>) -> CmdResult<crate::gitops::FileDiff> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitops::refs_diff(&dir, &file, from.as_deref(), &left, right.as_deref())).await
}

// ---- the Git module: what the log's context menu does ----

/// Authors of the history, and "me" (`user.email`), for the author filter.
#[tauri::command]
pub async fn git_log_authors(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<crate::gitlog::AuthorsInfo> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitlog::authors(&dir)).await
}

/// What the context menu may offer for these commits (on the branch, pushed, a merge ...).
#[tauri::command]
pub async fn git_log_facts(state: State<'_, AppState>, project_id: String, path: String, hashes: Vec<String>) -> CmdResult<crate::gitlogops::LogFacts> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitlogops::facts(&dir, &hashes)).await
}

/// Commits only the current branch has (the highlight).
#[tauri::command]
pub async fn git_log_unique(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<Vec<String>> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitlogops::unique_to_head(&dir)).await
}

#[tauri::command]
pub async fn git_pick(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitlogops::PickRequest) -> CmdResult<crate::gitflow::Flow<crate::gitbranch::IntegrateOutcome>> {
    let dir = git_target(&state, &project_id, &path).await?;
    state.supervisor.git_pick(&project_id, &dir, request).await
}

#[tauri::command]
pub async fn git_reset_plan(state: State<'_, AppState>, project_id: String, path: String, target: String) -> CmdResult<crate::gitlogops::ResetPlan> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitlogops::reset_plan(&dir, &target)).await
}

#[tauri::command]
pub async fn git_reset(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitlogops::ResetRequest) -> CmdResult<crate::gitflow::Flow<crate::gitlogops::ResetOutcome>> {
    let dir = git_target(&state, &project_id, &path).await?;
    state.supervisor.git_reset(&project_id, &dir, request).await
}

#[tauri::command]
pub async fn git_undo_commit(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<crate::gitlogops::UndoOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    let r = blocking(move || crate::gitlogops::undo_commit(&dir)).await;
    state.supervisor.emit_envs_changed(&project_id);
    r
}

#[tauri::command]
pub async fn git_reword(state: State<'_, AppState>, project_id: String, path: String, hash: String, message: String) -> CmdResult<crate::gitlogops::RewordOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    let r = blocking(move || crate::gitlogops::reword(&dir, &hash, &message)).await;
    state.supervisor.emit_envs_changed(&project_id);
    r
}

#[tauri::command]
pub async fn git_check_tag_name(state: State<'_, AppState>, project_id: String, path: String, name: String) -> CmdResult<crate::gitlogops::TagCheck> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitlogops::check_tag(&dir, &name)).await
}

#[tauri::command]
pub async fn git_tag_create(state: State<'_, AppState>, project_id: String, path: String, name: String, hash: String, message: Option<String>) -> CmdResult<crate::gitlogops::TagOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitlogops::create_tag(&dir, &name, &hash, message.as_deref())).await
}

/// Files changed between two revisions (`from` absent: the empty tree), for the merged list of a selection.
#[tauri::command]
pub async fn git_rev_files(state: State<'_, AppState>, project_id: String, path: String, from: Option<String>, to: String) -> CmdResult<WorktreeCompare> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitbranch::rev_files(&dir, from.as_deref(), &to).map(|(files, total_files, truncated)| WorktreeCompare { files, total_files, truncated })).await
}

#[tauri::command]
pub async fn git_compare_commits(state: State<'_, AppState>, project_id: String, path: String, a: String, b: String) -> CmdResult<crate::gitbranch::CompareResult> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitbranch::compare_commits(&dir, &a, &b)).await
}

#[tauri::command]
pub async fn git_op_skip(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<crate::gitflow::Flow<crate::gitbranch::ContinueOutcome>> {
    let dir = git_target(&state, &project_id, &path).await?;
    state.supervisor.git_skip(&project_id, &dir).await
}

/// Tracked files of the worktree (completion of the log's path filter).
#[tauri::command]
pub async fn git_tracked_paths(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<Vec<String>> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitlogops::tracked_paths(&dir)).await
}

// ---- the Git module: stashes, conflicts ----

#[tauri::command]
pub async fn git_stash_list(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<Vec<crate::gitstash::StashEntry>> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitstash::list(&dir)).await
}

#[tauri::command]
pub async fn git_stash_files(state: State<'_, AppState>, project_id: String, path: String, sha: String) -> CmdResult<crate::gitstash::StashFiles> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitstash::files(&dir, &sha)).await
}

/// Stash the changes. The files change under the services, like an edit by hand would: nothing is stopped.
#[tauri::command]
pub async fn git_stash_push(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitstash::StashRequest) -> CmdResult<crate::gitstash::StashOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    let r = blocking(move || crate::gitstash::push(&dir, &request)).await;
    state.supervisor.emit_envs_changed(&project_id);
    r
}

#[tauri::command]
pub async fn git_stash_apply(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitstash::ApplyRequest) -> CmdResult<crate::gitstash::ApplyOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    let r = blocking(move || crate::gitstash::apply(&dir, &request)).await;
    state.supervisor.emit_envs_changed(&project_id);
    r
}

/// A new branch from the commit the stash was made on, with the stash applied: it is a checkout, so the services of the directory restart.
#[tauri::command]
pub async fn git_stash_branch(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitstash::StashBranchRequest) -> CmdResult<crate::gitflow::Flow<crate::gitstash::StashBranchOutcome>> {
    let dir = git_target(&state, &project_id, &path).await?;
    state.supervisor.git_stash_branch(&project_id, &dir, request).await
}

#[tauri::command]
pub async fn git_stash_drop(state: State<'_, AppState>, project_id: String, path: String, sha: String) -> CmdResult<crate::gitstash::DropOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitstash::drop(&dir, &sha)).await
}

#[tauri::command]
pub async fn git_stash_store(state: State<'_, AppState>, project_id: String, path: String, sha: String, raw: String) -> CmdResult<()> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitstash::store(&dir, &sha, &raw)).await
}

#[tauri::command]
pub async fn git_stash_clear(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<u32> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitstash::clear(&dir)).await
}

#[tauri::command]
pub async fn git_conflicts(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<crate::gitstash::Conflicts> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitstash::conflicts(&dir)).await
}

#[tauri::command]
pub async fn git_conflict_sides(state: State<'_, AppState>, project_id: String, path: String, file: String) -> CmdResult<crate::gitstash::ConflictSides> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitstash::conflict_sides(&dir, &file)).await
}

#[tauri::command]
pub async fn git_conflict_resolve(state: State<'_, AppState>, project_id: String, path: String, items: Vec<crate::gitstash::ResolveItem>) -> CmdResult<crate::gitstash::ResolveOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    let r = blocking(move || crate::gitstash::resolve(&dir, &items)).await;
    state.supervisor.emit_envs_changed(&project_id);
    r
}

// ---- the Git module: files, rebase, tags, remotes ----

#[tauri::command]
pub async fn git_file_view(state: State<'_, AppState>, project_id: String, path: String, file: String, rev: Option<String>) -> CmdResult<crate::gitfile::FileView> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitfile::file_view(&dir, &file, rev.as_deref())).await
}

/// Who wrote each line (`git blame`); can be cancelled with `git_cancel(op_id)`.
#[tauri::command]
pub async fn git_blame(state: State<'_, AppState>, project_id: String, path: String, file: String, rev: Option<String>, ignore_ws: bool, op_id: String) -> CmdResult<crate::gitfile::Blame> {
    let dir = git_target(&state, &project_id, &path).await?;
    let op = crate::gitops::begin_op(&op_id);
    let r = blocking(move || crate::gitfile::blame(&dir, &file, rev.as_deref(), ignore_ws, Some(op))).await;
    crate::gitops::end_op(&op_id);
    r
}

#[tauri::command]
pub async fn git_file_history(state: State<'_, AppState>, project_id: String, path: String, file: String, skip: usize, limit: usize) -> CmdResult<crate::gitfile::FileHistory> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitfile::file_history(&dir, &file, skip, limit)).await
}

/// Write an old version of a file into the worktree (nothing is staged or committed). The services are not restarted: it is what a
/// user editing the file would do.
#[tauri::command]
pub async fn git_file_restore(state: State<'_, AppState>, project_id: String, path: String, file: String, rev: String, rev_path: String) -> CmdResult<crate::gitfile::RestoreOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitfile::restore_version(&dir, &file, &rev, &rev_path)).await
}

#[tauri::command]
pub async fn git_rebase_plan(state: State<'_, AppState>, project_id: String, path: String, hash: String) -> CmdResult<crate::gitrebase::RebasePlan> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitrebase::plan(&dir, &hash)).await
}

/// The plan of an interactive rebase of `upstream..HEAD` onto `onto` (the rebase dialog with 交互式 ticked).
#[tauri::command]
pub async fn git_rebase_plan_range(state: State<'_, AppState>, project_id: String, path: String, upstream: String, onto: String) -> CmdResult<crate::gitrebase::RebasePlan> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitrebase::plan_range(&dir, &upstream, &onto)).await
}

/// How many commits `a..b` has (the preview of the rebase dialog).
#[tauri::command]
pub async fn git_range_count(state: State<'_, AppState>, project_id: String, path: String, a: String, b: String) -> CmdResult<u32> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitbranch::range_count(&dir, &a, &b)).await
}

#[tauri::command]
pub async fn git_rebase(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitrebase::RebaseRequest, op_id: String) -> CmdResult<crate::gitflow::Flow<crate::gitrebase::RebaseOutcome>> {
    let dir = git_target(&state, &project_id, &path).await?;
    let op = crate::gitops::begin_op(&op_id);
    let r = state.supervisor.git_rebase(&project_id, &dir, request, op).await;
    crate::gitops::end_op(&op_id);
    r
}

#[tauri::command]
pub async fn git_tags(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<Vec<crate::gitremote::TagInfo>> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitremote::tags(&dir)).await
}

#[tauri::command]
pub async fn git_tag_remotes(state: State<'_, AppState>, project_id: String, path: String, name: String, op_id: String) -> CmdResult<Vec<crate::gitremote::TagRemote>> {
    let dir = git_target(&state, &project_id, &path).await?;
    let op = crate::gitops::begin_op(&op_id);
    let r = blocking(move || crate::gitremote::tag_remotes(&dir, &name, Some(op))).await;
    crate::gitops::end_op(&op_id);
    r
}

#[tauri::command]
pub async fn git_tag_delete(state: State<'_, AppState>, project_id: String, path: String, name: String, remotes: Vec<String>, op_id: String) -> CmdResult<crate::gitremote::TagDeleteOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    let progress = git_progress(&state, &op_id);
    let op = crate::gitops::begin_op(&op_id);
    let r = blocking(move || crate::gitremote::delete_tag(&dir, &name, &remotes, Some(op), Some(progress))).await;
    crate::gitops::end_op(&op_id);
    r
}

#[tauri::command]
pub async fn git_tag_restore(state: State<'_, AppState>, project_id: String, path: String, name: String, object: String) -> CmdResult<()> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitremote::restore_tag(&dir, &name, &object)).await
}

#[tauri::command]
pub async fn git_tag_push(state: State<'_, AppState>, project_id: String, path: String, remote: String, name: String, op_id: String) -> CmdResult<crate::gitops::SyncResult> {
    let dir = git_target(&state, &project_id, &path).await?;
    let progress = git_progress(&state, &op_id);
    let op = crate::gitops::begin_op(&op_id);
    let r = blocking(move || crate::gitremote::push_tag(&dir, &remote, &name, Some(op), Some(progress))).await;
    crate::gitops::end_op(&op_id);
    r
}

#[tauri::command]
pub async fn git_remotes(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<Vec<crate::gitremote::RemoteInfo>> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitremote::remotes(&dir)).await
}

/// What is wrong with a name and an address typed for a remote (`ignore`: the remote being renamed).
#[tauri::command]
pub async fn git_remote_check(state: State<'_, AppState>, project_id: String, path: String, name: Option<String>, url: Option<String>, ignore: Option<String>) -> CmdResult<crate::gitremote::RemoteCheck> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || Ok(crate::gitremote::check_remote(&dir, name.as_deref(), url.as_deref(), ignore.as_deref()))).await
}

#[tauri::command]
pub async fn git_remote_add(state: State<'_, AppState>, project_id: String, path: String, name: String, url: String) -> CmdResult<crate::gitremote::RemoteOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitremote::add_remote(&dir, &name, &url)).await
}

#[tauri::command]
pub async fn git_remote_rename(state: State<'_, AppState>, project_id: String, path: String, old: String, new: String) -> CmdResult<crate::gitremote::RemoteOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitremote::rename_remote(&dir, &old, &new)).await
}

#[tauri::command]
pub async fn git_remote_set_url(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitremote::SetUrlRequest) -> CmdResult<crate::gitremote::RemoteOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitremote::set_remote_url(&dir, &request)).await
}

#[tauri::command]
pub async fn git_remote_remove(state: State<'_, AppState>, project_id: String, path: String, name: String) -> CmdResult<crate::gitremote::RemoteOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitremote::remove_remote(&dir, &name)).await
}

// ---- the Git module: shelf, patches, file-level actions, message history ----

#[tauri::command]
pub async fn git_shelf_list(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<Vec<crate::gitshelf::ShelfItem>> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitshelf::list(&dir)).await
}

#[tauri::command]
pub async fn git_shelf_create(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitshelf::ShelfRequest) -> CmdResult<crate::gitshelf::ShelfItem> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitshelf::create(&dir, &request)).await
}

#[tauri::command]
pub async fn git_shelf_diff(state: State<'_, AppState>, project_id: String, path: String, id: String, file: String) -> CmdResult<crate::gitops::FileDiff> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitshelf::diff(&dir, &id, &file)).await
}

#[tauri::command]
pub async fn git_shelf_patch(state: State<'_, AppState>, project_id: String, path: String, id: String) -> CmdResult<String> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitshelf::patch_of(&dir, &id)).await
}

#[tauri::command]
pub async fn git_shelf_restore(state: State<'_, AppState>, project_id: String, path: String, id: String, files: Option<Vec<String>>, keep: bool) -> CmdResult<crate::gitshelf::RestoreOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitshelf::restore(&dir, &id, files, keep)).await
}

#[tauri::command]
pub async fn git_shelf_delete(state: State<'_, AppState>, project_id: String, path: String, id: String) -> CmdResult<()> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitshelf::delete_item(&dir, &id)).await
}

#[tauri::command]
pub async fn git_shelf_undelete(state: State<'_, AppState>, project_id: String, path: String, id: String) -> CmdResult<crate::gitshelf::ShelfItem> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitshelf::undelete(&dir, &id)).await
}

#[tauri::command]
pub async fn git_shelf_rename(state: State<'_, AppState>, project_id: String, path: String, id: String, name: String) -> CmdResult<()> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitshelf::rename(&dir, &id, &name)).await
}

/// A patch of the selected files of the changes list (or blocks of them).
#[tauri::command]
pub async fn git_patch_create(state: State<'_, AppState>, project_id: String, path: String, files: Vec<crate::gitpatch::PatchSel>) -> CmdResult<crate::gitpatch::PatchText> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitpatch::create_patch(&dir, &files)).await
}

/// `format-patch` of commits (oldest first).
#[tauri::command]
pub async fn git_patch_commits(state: State<'_, AppState>, project_id: String, path: String, hashes: Vec<String>) -> CmdResult<Vec<crate::gitpatch::PatchFile>> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitpatch::commit_patches(&dir, &hashes)).await
}

/// Write a patch to a file the user chose in the save dialog.
#[tauri::command]
pub async fn git_save_text(dest: String, text: String) -> CmdResult<()> {
    blocking(move || crate::gitpatch::save_text(&dest, &text)).await
}

/// Read a patch file the user chose in the open dialog.
#[tauri::command]
pub async fn git_read_text(src: String) -> CmdResult<String> {
    blocking(move || crate::gitpatch::read_text(&src)).await
}

#[tauri::command]
pub async fn git_patch_check(state: State<'_, AppState>, project_id: String, path: String, text: String) -> CmdResult<crate::gitpatch::PatchCheck> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitpatch::check_patch(&dir, &text)).await
}

#[tauri::command]
pub async fn git_patch_apply(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitpatch::PatchApplyRequest) -> CmdResult<crate::gitflow::Flow<crate::gitpatch::PatchApplyOutcome>> {
    let dir = git_target(&state, &project_id, &path).await?;
    state.supervisor.git_patch_apply(&project_id, &dir, request).await
}

#[tauri::command]
pub async fn git_apply_changes(state: State<'_, AppState>, project_id: String, path: String, request: crate::gitpatch::ChangesRequest) -> CmdResult<crate::gitpatch::ChangesOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitpatch::apply_changes(&dir, &request)).await
}

#[tauri::command]
pub async fn git_get_versions(state: State<'_, AppState>, project_id: String, path: String, rev: String, files: Vec<crate::gitpatch::VersionFile>) -> CmdResult<crate::gitpatch::VersionsOutcome> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitpatch::get_versions(&dir, &rev, &files)).await
}

#[tauri::command]
pub async fn git_undo_apply(state: State<'_, AppState>, project_id: String, path: String, id: String) -> CmdResult<usize> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitpatch::undo(&dir, &id)).await
}

#[tauri::command]
pub async fn git_message_history(state: State<'_, AppState>, project_id: String, path: String) -> CmdResult<Vec<crate::gitmsg::HistoryEntry>> {
    let dir = git_target(&state, &project_id, &path).await?;
    let home = state.store.home().to_path_buf();
    blocking(move || crate::gitmsg::history(&home, &dir)).await
}

/// The files of `x` against the worktree, limited to some paths (the compare tab of selected files).
#[tauri::command]
pub async fn git_compare_paths(state: State<'_, AppState>, project_id: String, path: String, x: String, paths: Vec<String>) -> CmdResult<WorktreeCompare> {
    let dir = git_target(&state, &project_id, &path).await?;
    blocking(move || crate::gitbranch::compare_worktree_paths(&dir, &x, &paths).map(|(files, total_files, truncated)| WorktreeCompare { files, total_files, truncated })).await
}
