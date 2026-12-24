//! Switching the branch of a directory: list the branches that can be switched to,
//! check what a switch would disturb, and switch (stopping and restarting the services that run in
//! the directory).
//!
//! Kovra never stashes, never discards changes and never passes `--force` / `--discard-changes`;
//! whatever git says when it refuses is returned unchanged.

use crate::envs::ProjectPlan;
use crate::git;
use crate::model::Project;
use crate::paths::{native_path, norm_path};
use crate::supervisor::Supervisor;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Where a branch is checked out.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UsedIn {
    pub path: String,
    /// `主目录` or the name of the worktree directory.
    pub label: String,
    pub is_main_dir: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BranchItem {
    /// `feature/x`, or `origin/feature/x` for a remote branch.
    pub name: String,
    pub remote: bool,
    /// Name of the local branch the switch ends up on.
    pub local_name: String,
    /// The branch this directory is on now.
    pub current: bool,
    /// Checked out in another directory: cannot be switched to here.
    pub used_in: Option<UsedIn>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BranchList {
    pub worktree: String,
    /// `None` when detached.
    pub current: Option<String>,
    pub detached: bool,
    pub branches: Vec<BranchItem>,
}

/// What a switch would disturb (shown before switching).
#[derive(Debug, Clone, Serialize)]
pub struct SwitchPreflight {
    /// `git status --porcelain` lines (untracked files included, ignored ones not).
    pub dirty: Vec<String>,
    /// `repo/service` running in this directory: they are stopped and started again.
    pub running: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SwitchRequest {
    /// Local branch, remote branch (`origin/x`) or, with `create`, the name of the new branch.
    pub branch: String,
    #[serde(default)]
    pub remote: bool,
    /// `git switch -c <branch> <base>`
    #[serde(default)]
    pub create: bool,
    #[serde(default)]
    pub base: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SwitchResult {
    /// The branch the directory is on afterwards.
    pub branch: String,
    /// `false` when it was on that branch already.
    pub changed: bool,
    /// `repo/service` that were stopped for the switch and started again.
    pub restarted: Vec<String>,
}

fn dir_label(path: &str, repo_path: &str) -> String {
    if norm_path(path) == norm_path(repo_path) {
        tr!("主目录", "main folder").into()
    } else {
        native_path(path).rsplit(['\\', '/']).next().unwrap_or(path).to_string()
    }
}

/// A directory of a repository of the project, checked against `git worktree list`.
struct Target {
    repo_path: String,
    dir: PathBuf,
    worktrees: Vec<git::Worktree>,
}

fn locate(project: &Project, repo: &str, worktree: &str) -> Result<Target, String> {
    let r = project.repos.iter().find(|r| r.name == repo).ok_or_else(|| trf!("仓库 {repo} 不存在", "Repository {repo} does not exist"))?.clone();
    let list = git::list_worktrees(&r.path)?;
    let n = crate::paths::dir_key(worktree);
    let w = list
        .iter()
        .find(|w| !w.bare && !w.prunable && crate::paths::dir_key(&w.path) == n)
        .ok_or_else(|| trf!("{worktree} 不是 {repo} 的工作树", "{worktree} is not a worktree of {repo}"))?;
    let dir = PathBuf::from(native_path(&w.path));
    Ok(Target { repo_path: r.path, dir, worktrees: list })
}

impl Target {
    fn current(&self) -> Option<&git::Worktree> {
        let n = norm_path(&self.dir.to_string_lossy());
        self.worktrees.iter().find(|w| norm_path(&w.path) == n)
    }

    /// Where else is `branch` checked out?
    fn used_elsewhere(&self, branch: &str) -> Option<UsedIn> {
        let me = norm_path(&self.dir.to_string_lossy());
        self.worktrees.iter().filter(|w| !w.bare && !w.prunable).find(|w| w.branch.as_deref() == Some(branch) && norm_path(&w.path) != me).map(
            |w| UsedIn {
                path: native_path(&w.path),
                label: dir_label(&w.path, &self.repo_path),
                is_main_dir: norm_path(&w.path) == norm_path(&self.repo_path),
            },
        )
    }
}

/// Keys of the processes that run in `dir` (services of any environment).
pub(crate) fn keys_in_dir(plan: &ProjectPlan, dir: &str) -> Vec<(String, String)> {
    let n = norm_path(dir);
    let mut out: Vec<(String, String)> = vec![];
    for e in &plan.envs {
        for s in e.services.iter().filter(|s| norm_path(&s.worktree) == n) {
            if !out.iter().any(|(k, _)| *k == s.key) {
                out.push((s.key.clone(), s.short()));
            }
        }
    }
    out
}

impl Supervisor {
    /// The branches `worktree` of `repo` can be switched to: local ones, then remote ones without a
    /// local counterpart; each says where it is checked out already.
    pub async fn list_branches(&self, project_id: &str, repo: &str, worktree: &str) -> Result<BranchList, String> {
        let project = self.store().get_project(project_id)?;
        let (repo, worktree) = (repo.to_string(), worktree.to_string());
        tokio::task::spawn_blocking(move || {
            let t = locate(&project, &repo, &worktree)?;
            let cur = t.current().cloned();
            let current = cur.as_ref().and_then(|w| w.branch.clone());
            let branches = git::branch_refs(&t.dir)?
                .into_iter()
                .map(|b| BranchItem {
                    current: !b.remote && current.as_deref() == Some(b.name.as_str()),
                    used_in: if b.remote { None } else { t.used_elsewhere(&b.name) },
                    name: b.name,
                    remote: b.remote,
                    local_name: b.local_name,
                })
                .collect();
            Ok(BranchList {
                worktree: t.dir.to_string_lossy().into_owned(),
                detached: cur.as_ref().is_some_and(|w| w.detached),
                current,
                branches,
            })
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))?
    }

    /// Uncommitted changes and the services that would be restarted.
    pub async fn switch_preflight(&self, project_id: &str, repo: &str, worktree: &str) -> Result<SwitchPreflight, String> {
        let (project, _s, plan) = self.plan(project_id).await?;
        let (repo, worktree) = (repo.to_string(), worktree.to_string());
        let (dirty, dir) = tokio::task::spawn_blocking(move || -> Result<(Vec<String>, String), String> {
            let t = locate(&project, &repo, &worktree)?;
            let dirty = git::dirty_files(&t.dir)?;
            Ok((dirty, t.dir.to_string_lossy().into_owned()))
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))??;
        let keys = keys_in_dir(&plan, &dir);
        let active: Vec<&(String, String)> = keys.iter().filter(|(k, _)| self.key_is_active(k)).collect();
        Ok(SwitchPreflight { dirty, running: active.iter().map(|(_, s)| s.clone()).collect() })
    }

    /// Switch the directory to another branch. The services that run in it are stopped first and,
    /// whatever the outcome, started again afterwards (the ones that were running). Errors are git's.
    pub async fn switch_branch(&self, project_id: &str, repo: &str, worktree: &str, req: SwitchRequest) -> Result<SwitchResult, String> {
        let (project, _s, plan) = self.plan(project_id).await?;
        let (repo_name, wt_arg) = (repo.to_string(), worktree.to_string());
        // everything that can be refused is refused before anything is stopped
        let (dir, change) = {
            let t = tokio::task::spawn_blocking(move || locate(&project, &repo_name, &wt_arg))
                .await
                .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))??;
            let branch = req.branch.trim().to_string();
            if branch.is_empty() {
                return Err(tr!("请选择或填写分支名", "Choose or enter a branch name").into());
            }
            let cur = t.current().and_then(|w| w.branch.clone());
            let dir = t.dir.clone();
            let change = if req.create {
                let base = req.base.as_deref().map(str::trim).filter(|b| !b.is_empty()).ok_or(tr!("请选择新分支的基准", "Choose what the new branch starts from"))?.to_string();
                if !git::valid_branch_name(&branch) {
                    return Err(trf!("“{branch}”不是合法的分支名", "“{branch}” isn't a valid branch name"));
                }
                let (d, b2, br2, rp) = (dir.clone(), base.clone(), branch.clone(), t.repo_path.clone());
                let (exists, base_ok) = tokio::task::spawn_blocking(move || (git::branch_exists(&rp, &br2), git::ref_exists(&d, &b2)))
                    .await
                    .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))?;
                if exists {
                    return Err(trf!("已经有名为 {branch} 的分支，请换一个名字，或直接切换到它", "A branch named {branch} already exists; pick another name, or switch to it"));
                }
                if !base_ok {
                    return Err(trf!("基准分支 {base} 不存在", "The base branch {base} does not exist"));
                }
                Change::Create { name: branch, base }
            } else if req.remote {
                let local = {
                    let list = {
                        let d = dir.clone();
                        tokio::task::spawn_blocking(move || git::branch_refs(&d)).await.map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))??
                    };
                    list.into_iter()
                        .find(|b| b.remote && b.name == branch)
                        .map(|b| b.local_name)
                        .ok_or_else(|| trf!("远程分支 {branch} 不存在，或本地已经有同名分支（请直接切换到本地分支）", "The remote branch {branch} does not exist, or a local branch has the same name (switch to the local branch instead)"))?
                };
                Change::Track { remote: branch, local }
            } else {
                if cur.as_deref() == Some(branch.as_str()) {
                    return Ok(SwitchResult { branch, changed: false, restarted: vec![] });
                }
                if let Some(u) = t.used_elsewhere(&branch) {
                    return Err(trf!(
                        "分支 {branch} 已在 {} 中使用（{}），同一个分支不能同时在两个目录签出。", "Branch {branch} is in use in {} ({}); a branch can't be checked out in two folders at once.",
                        u.label, u.path
                    ));
                }
                if !git::branch_exists(&t.repo_path, &branch) {
                    return Err(trf!("分支 {branch} 不存在", "Branch {branch} does not exist"));
                }
                Change::Local(branch)
            };
            (dir, change)
        };
        let dir_str = dir.to_string_lossy().into_owned();
        let dir_norm = norm_path(&dir_str);
        {
            if self.inner.git_busy.lock().unwrap().contains(&dir_norm) {
                return Err(tr!("这个目录正在进行另一项 Git 操作，请稍候", "Another Git operation is running in this folder; wait a moment").into());
            }
            let mut s = self.inner.switching.lock().unwrap();
            if !s.insert(dir_norm.clone()) {
                return Err(tr!("这个目录正在切换分支，请稍候", "This folder is switching branches; wait a moment").into());
            }
        }
        self.emit_envs_changed(project_id);
        let result = self.switch_inner(project_id, &plan, &dir, change).await;
        self.inner.switching.lock().unwrap().remove(&dir_norm);
        self.emit_envs_changed(project_id);
        result
    }

    async fn switch_inner(&self, project_id: &str, plan: &ProjectPlan, dir: &Path, change: Change) -> Result<SwitchResult, String> {
        let dir_str = dir.to_string_lossy().into_owned();
        // the services of this directory that are up (or on their way) are restarted afterwards
        let ticket = self.ticket();
        let mut running: Vec<(String, String)> = keys_in_dir(plan, &dir_str).into_iter().filter(|(k, _)| self.key_is_active(k)).collect();
        let mut stop_err = None;
        for (k, _) in &running {
            if let Err(e) = self.halt(k).await {
                stop_err = Some(e);
                break;
            }
        }
        let switched = match stop_err {
            Some(e) => Err(e),
            None => {
                let me = self.clone();
                let (d, id) = (dir.to_path_buf(), project_id.to_string());
                tokio::task::spawn_blocking(move || {
                    let (op, plan) = (me.env_op(&id), me.inner.plan_lock(&id));
                    let (_op, _g) = (op.blocking_lock(), plan.lock().unwrap());
                    match change {
                        Change::Local(b) => git::switch_branch(&d, &b).map(|_| b),
                        Change::Track { remote, local } => git::switch_tracking(&d, &remote).map(|_| local),
                        Change::Create { name, base } => git::switch_create(&d, &name, &base).map(|_| name),
                    }
                })
                .await
                .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))?
            }
        };
        // back to the state before the switch, also when git refused
        let mut restarted = vec![];
        // (stopped by the user in the meantime: that stands)
        running.retain(|(k, _)| !self.stopped_since(k, ticket));
        if !running.is_empty() {
            let (project, _s, plan) = self.plan(project_id).await?;
            let roots: Vec<String> = running.iter().map(|(k, _)| k.clone()).filter(|k| plan.owner_of(k).is_some()).collect();
            self.start_keys(&project, &plan, roots.clone(), ticket)?;
            restarted = running.iter().filter(|(k, _)| roots.contains(k)).map(|(_, s)| s.clone()).collect();
        }
        let branch = switched?;
        Ok(SwitchResult { branch, changed: true, restarted })
    }
}

enum Change {
    Local(String),
    Track { remote: String, local: String },
    Create { name: String, base: String },
}
