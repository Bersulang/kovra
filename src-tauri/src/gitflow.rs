//! Git operations that change the files of a directory, with the services that run there: the services of the directory are stopped, the operation runs, and the services that were running are started again,
//! whatever the outcome. Same flow as switching a branch (`branchops`).

use crate::branchops::keys_in_dir;
use crate::gitbranch::{self, CheckoutOutcome, CheckoutRequest, IntegrateOutcome, IntegrateRequest, UpdateOutcome};
use crate::gitops::{self, ChangeRef, Op, SyncResult};
use crate::paths::norm_path;
use crate::supervisor::Supervisor;
use serde::Serialize;
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize)]
pub struct DiscardResult {
    pub count: usize,
    /// `repo/service` that were stopped for it and started again.
    pub restarted: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateResult {
    pub sync: SyncResult,
    pub restarted: Vec<String>,
}

impl Supervisor {
    /// `repo/service` of the services that run in `dir` now.
    pub async fn git_running(&self, project_id: &str, dir: &str) -> Result<Vec<String>, String> {
        let (_p, _s, plan) = self.plan(project_id).await?;
        Ok(keys_in_dir(&plan, dir).into_iter().filter(|(k, _)| self.key_is_active(k)).map(|(_, s)| s).collect())
    }

    /// Stop the services of `dir`, run `f`, start them again. Returns what `f` returned and the services restarted.
    pub async fn with_dir_stopped<T: Send + 'static>(&self, project_id: &str, dir: &str, f: impl FnOnce() -> T + Send + 'static) -> Result<(T, Vec<String>), String> {
        let (v, restarted, _held) = self.with_dir_stopped_hold(project_id, dir, move || (f(), false)).await?;
        Ok((v, restarted))
    }

    /// Like `with_dir_stopped`, but `f` says whether the directory is half way through something (a rebase waiting at an `edit`): the
    /// services then stay stopped (their files are in between) and are started by the next call for this directory that does not hold
    /// them again. Returns the services that were restarted and the ones that are held.
    pub async fn with_dir_stopped_hold<T: Send + 'static>(&self, project_id: &str, dir: &str, f: impl FnOnce() -> (T, bool) + Send + 'static) -> Result<(T, Vec<String>, Vec<String>), String> {
        let ticket = self.ticket();
        let (project, _s, plan) = self.plan(project_id).await?;
        let dir_norm = norm_path(dir);
        if self.inner.switching.lock().unwrap().contains(&dir_norm) || !self.inner.git_busy.lock().unwrap().insert(dir_norm.clone()) {
            return Err(tr!("这个目录正在进行另一项操作，请稍候", "Another operation is running in this folder; wait a moment").into());
        }
        let mut running: Vec<(String, String)> = keys_in_dir(&plan, dir).into_iter().filter(|(k, _)| self.key_is_active(k)).collect();
        // services an earlier step left stopped come back with this one
        let held_before = self.inner.git_hold.lock().unwrap().remove(&dir_norm).unwrap_or_default();
        for h in held_before {
            if !running.iter().any(|(k, _)| *k == h.0) {
                running.push(h);
            }
        }
        let mut stop_err = None;
        for (k, _) in &running {
            if self.key_is_active(k)
                && let Err(e) = self.halt(k).await
            {
                stop_err = Some(e);
                break;
            }
        }
        let (out, hold) = match stop_err {
            Some(e) => (Err(e), false),
            // (no `plan_lock`: the worktrees and branches stay as they are, and a pull can take a while)
            None => match tokio::task::spawn_blocking(f).await.map_err(|e| trf!("内部错误：{e}", "Internal error: {e}")) {
                Ok((v, hold)) => (Ok(v), hold),
                Err(e) => (Err(e), false),
            },
        };
        let mut restarted = vec![];
        let mut held = vec![];
        let mut start_err = None;
        // stopped by the user in the meantime: that stands
        running.retain(|(k, _)| !self.stopped_since(k, ticket));
        if hold && !running.is_empty() {
            held = running.iter().map(|(_, s)| s.clone()).collect();
            self.inner.git_hold.lock().unwrap().insert(dir_norm.clone(), running.clone());
        } else if !running.is_empty() {
            // back to the state before, also when git refused
            match self.plan(project_id).await {
                Ok((_p, _s, plan)) => {
                    let roots: Vec<String> = running.iter().map(|(k, _)| k.clone()).filter(|k| plan.owner_of(k).is_some()).collect();
                    match self.start_keys(&project, &plan, roots.clone(), ticket) {
                        Ok(()) => restarted = running.iter().filter(|(k, _)| roots.contains(k)).map(|(_, s)| s.clone()).collect(),
                        Err(e) => start_err = Some(e),
                    }
                }
                Err(e) => start_err = Some(e),
            }
        }
        self.inner.git_busy.lock().unwrap().remove(&dir_norm);
        let value = out?;
        if let Some(e) = start_err {
            return Err(trf!("操作已完成，但服务没能重新启动：{e}", "Done, but the services couldn't be started again: {e}"));
        }
        Ok((value, restarted, held))
    }

    pub async fn git_discard(&self, project_id: &str, dir: &str, items: Vec<ChangeRef>) -> Result<DiscardResult, String> {
        // what git or the checks would refuse is refused before anything is stopped
        gitops::check_discard(dir, &items)?;
        let d = dir.to_string();
        let (r, restarted) = self.with_dir_stopped(project_id, dir, move || gitops::discard(&d, &items)).await?;
        Ok(DiscardResult { count: r?, restarted })
    }

    pub async fn git_update(&self, project_id: &str, dir: &str, op: Arc<Op>, progress: Option<gitops::Progress>) -> Result<UpdateResult, String> {
        let d = dir.to_string();
        let (r, restarted) = self.with_dir_stopped(project_id, dir, move || gitops::sync(&d, "update", Some(op), progress)).await?;
        Ok(UpdateResult { sync: r?, restarted })
    }

    /// Run `f` (after the services of `dir` stopped), then start them again, with what the move of HEAD asks of the dependencies.
    /// `lock_plan`: the operation can change a branch name, which the plan reads.
    pub async fn flow<T: Send + 'static>(&self, project_id: &str, dir: &str, lock_plan: bool, f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<Flow<T>, String> {
        let d = dir.to_string();
        let (op, plan) = (self.env_op(project_id), self.inner.plan_lock(project_id));
        let ((r, before, after, busy), restarted, held) = self
            .with_dir_stopped_hold(project_id, dir, move || {
                let _g = lock_plan.then(|| (op.blocking_lock(), plan.lock().unwrap()));
                let before = gitbranch::head_of(&d);
                let r = f();
                let after = gitbranch::head_of(&d);
                let busy = gitops::operation_of(&d).is_some();
                // a rebase that waits at an `edit` / `break`: the files are half way, the services wait
                let hold = gitops::rebase_stop(&d).is_some();
                ((r, before, after, busy), hold)
            })
            .await?;
        self.emit_envs_changed(project_id);
        let outcome = r?;
        // (in the middle of a merge or rebase HEAD is half way: nothing to say yet)
        let deps = if busy { vec![] } else { self.dep_hints(project_id, dir, before, after).await };
        Ok(Flow { outcome, restarted, held, deps })
    }

    /// Services of `dir` whose dependency files differ between `before` and `after`.
    async fn dep_hints(&self, project_id: &str, dir: &str, before: Option<String>, after: Option<String>) -> Vec<DepHint> {
        let (Some(b), Some(a)) = (before, after) else { return vec![] };
        if a == b {
            return vec![];
        }
        let d = dir.to_string();
        let files: Vec<String> = tokio::task::spawn_blocking(move || gitops::read(&d, &["diff", "--name-only", &b, &a]).unwrap_or_default().lines().map(str::to_string).collect())
            .await
            .unwrap_or_default();
        if !files.iter().any(|f| is_dep_file(f)) {
            return vec![];
        }
        let Ok((_p, _s, plan)) = self.plan(project_id).await else { return vec![] };
        let n = norm_path(dir);
        let mut services: Vec<(String, String)> = vec![];
        for e in &plan.envs {
            for s in e.services.iter().filter(|s| norm_path(&s.worktree) == n) {
                if !services.iter().any(|(k, _)| *k == s.short()) {
                    services.push((s.short(), s.def.cwd.clone()));
                }
            }
        }
        dep_hints_for(&services, &files, Path::new(dir))
    }

    /// Run `f` under the project's locks (a branch is created, renamed or deleted: the plan reads the branch names).
    pub async fn locked<T: Send + 'static>(&self, project_id: &str, f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
        let (op, plan) = (self.env_op(project_id), self.inner.plan_lock(project_id));
        tokio::task::spawn_blocking(move || {
            let (_op, _g) = (op.blocking_lock(), plan.lock().unwrap());
            f()
        })
        .await
        .map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))
    }

    /// Run a check that needs no change (before anything is stopped), off the async threads.
    async fn checked<T: Send + 'static>(&self, f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
        tokio::task::spawn_blocking(f).await.map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))?
    }

    pub async fn git_checkout(&self, project_id: &str, dir: &str, req: CheckoutRequest) -> Result<Flow<CheckoutOutcome>, String> {
        let d = dir.to_string();
        // everything git or the checks would refuse is refused before anything is stopped
        let prepared = self.locked(project_id, move || gitbranch::prepare_checkout(&d, &req)).await??;
        match prepared {
            gitbranch::Prepared::Done(outcome) => {
                self.emit_envs_changed(project_id);
                Ok(Flow { outcome, restarted: vec![], held: vec![], deps: vec![] })
            }
            gitbranch::Prepared::Run(plan) => {
                let d = dir.to_string();
                self.flow(project_id, dir, true, move || gitbranch::run_checkout(&d, *plan)).await
            }
        }
    }

    pub async fn git_update_project(&self, project_id: &str, dir: &str, method: String, op: Arc<Op>, progress: Option<gitops::Progress>) -> Result<Flow<UpdateOutcome>, String> {
        let d = dir.to_string();
        let (d1, m1) = (d.clone(), method.clone());
        self.checked(move || gitbranch::check_update(&d1, &m1).map(|_| ())).await?;
        self.flow(project_id, dir, false, move || gitbranch::update_project(&d, &method, Some(op), progress)).await
    }

    pub async fn git_integrate(&self, project_id: &str, dir: &str, req: IntegrateRequest) -> Result<Flow<IntegrateOutcome>, String> {
        let d = dir.to_string();
        let (d1, r1) = (d.clone(), req.clone());
        self.checked(move || gitbranch::check_integrate(&d1, &r1).map(|_| ())).await?;
        let plan = req.kind == "checkout_rebase";
        self.flow(project_id, dir, plan, move || gitbranch::integrate(&d, &req)).await
    }

    pub async fn git_abort(&self, project_id: &str, dir: &str) -> Result<Flow<gitbranch::AbortOutcome>, String> {
        let d = dir.to_string();
        let d1 = d.clone();
        self.checked(move || gitops::operation_of(&d1).map(|_| ()).ok_or_else(|| tr!("没有正在进行的合并 / 变基 / 优选", "No merge / rebase / cherry-pick in progress").to_string())).await?;
        self.flow(project_id, dir, false, move || gitbranch::abort_operation(&d)).await
    }

    /// Cherry-pick or revert; refused before anything is stopped when the commits do not allow it.
    pub async fn git_pick(&self, project_id: &str, dir: &str, req: crate::gitlogops::PickRequest) -> Result<Flow<IntegrateOutcome>, String> {
        let d = dir.to_string();
        let (d1, r1) = (d.clone(), req.clone());
        self.checked(move || crate::gitlogops::check_pick(&d1, &r1).map(|_| ())).await?;
        self.flow(project_id, dir, false, move || crate::gitlogops::pick(&d, &req)).await
    }

    /// Reset the current branch. Soft and mixed leave the files alone: nothing stops, nothing restarts.
    pub async fn git_reset(&self, project_id: &str, dir: &str, req: crate::gitlogops::ResetRequest) -> Result<Flow<crate::gitlogops::ResetOutcome>, String> {
        let d = dir.to_string();
        let (d1, r1) = (d.clone(), req.clone());
        self.checked(move || crate::gitlogops::check_reset(&d1, &r1).map(|_| ())).await?;
        if matches!(req.mode.as_str(), "soft" | "mixed") {
            let outcome = self.checked(move || crate::gitlogops::reset(&d, &req)).await?;
            self.emit_envs_changed(project_id);
            return Ok(Flow { outcome, restarted: vec![], held: vec![], deps: vec![] });
        }
        self.flow(project_id, dir, false, move || crate::gitlogops::reset(&d, &req)).await
    }

    /// `git stash branch`: a checkout of the commit the stash was made on, so the services of the directory restart around it.
    pub async fn git_stash_branch(&self, project_id: &str, dir: &str, req: crate::gitstash::StashBranchRequest) -> Result<Flow<crate::gitstash::StashBranchOutcome>, String> {
        let d = dir.to_string();
        let (d1, r1) = (d.clone(), req.clone());
        self.checked(move || crate::gitstash::check_branch(&d1, &r1).map(|_| ())).await?;
        self.flow(project_id, dir, true, move || crate::gitstash::branch(&d, &req)).await
    }

    /// Interactive rebase: refused before anything is stopped when the list does not fit the branch; then the services of the directory
    /// stop, git rebases (`autostash`), the services start again.
    pub async fn git_rebase(&self, project_id: &str, dir: &str, req: crate::gitrebase::RebaseRequest, op: Arc<Op>) -> Result<Flow<crate::gitrebase::RebaseOutcome>, String> {
        let d = dir.to_string();
        let (d1, r1) = (d.clone(), req.clone());
        self.checked(move || crate::gitrebase::check(&d1, &r1).map(|_| ())).await?;
        self.flow(project_id, dir, false, move || crate::gitrebase::rebase(&d, &req, Some(op))).await
    }

    /// Apply a patch. As commits (`git am`) it moves HEAD: the services of the directory restart around it. To the worktree only it
    /// changes files like an edit does: nothing stops (and the page says so).
    pub async fn git_patch_apply(&self, project_id: &str, dir: &str, req: crate::gitpatch::PatchApplyRequest) -> Result<Flow<crate::gitpatch::PatchApplyOutcome>, String> {
        let d = dir.to_string();
        let (d1, r1) = (d.clone(), req.clone());
        self.checked(move || crate::gitpatch::check_apply(&d1, &r1).map(|_| ())).await?;
        if req.as_commits {
            return self.flow(project_id, dir, false, move || crate::gitpatch::apply_patch(&d, &req)).await;
        }
        let outcome = self.checked(move || crate::gitpatch::apply_patch(&d, &req)).await?;
        self.emit_envs_changed(project_id);
        Ok(Flow { outcome, restarted: vec![], held: vec![], deps: vec![] })
    }

    pub async fn git_skip(&self, project_id: &str, dir: &str) -> Result<Flow<gitbranch::ContinueOutcome>, String> {
        let d = dir.to_string();
        let d1 = d.clone();
        self.checked(move || gitbranch::check_skip(&d1).map(|_| ())).await?;
        self.flow(project_id, dir, false, move || gitbranch::skip_operation(&d)).await
    }

    /// `rebase --continue` and the like. `fold`: changes in the worktree of a rebase that waits at an `edit` are amended into that
    /// commit first (without it the outcome is `dirty` and nothing happens).
    pub async fn git_continue(&self, project_id: &str, dir: &str, fold: bool) -> Result<Flow<gitbranch::ContinueOutcome>, String> {
        let d = dir.to_string();
        let d1 = d.clone();
        self.checked(move || gitbranch::check_continue(&d1).map(|_| ())).await?;
        self.flow(project_id, dir, false, move || gitbranch::continue_with(&d, fold)).await
    }
}

/// An outcome with the services that were restarted around it and the dependency hints.
#[derive(Debug, Clone, Serialize)]
pub struct Flow<T> {
    pub outcome: T,
    pub restarted: Vec<String>,
    /// Services that stay stopped until the rebase that waits for the user ends.
    pub held: Vec<String>,
    pub deps: Vec<DepHint>,
}

/// A service whose dependency files changed.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DepHint {
    /// `repo/service`
    pub service: String,
    /// Relative to the worktree.
    pub files: Vec<String>,
    /// `pnpm install` and the like, when the lock files say which.
    pub install: Option<String>,
}

/// Dependency manifests and lock files (`requirements*.txt` too).
pub fn is_dep_file(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    matches!(name.as_str(), "package.json" | "package-lock.json" | "npm-shrinkwrap.json" | "pnpm-lock.yaml" | "yarn.lock" | "bun.lockb" | "bun.lock" | "pyproject.toml" | "poetry.lock" | "uv.lock" | "pom.xml")
        || (name.starts_with("requirements") && name.ends_with(".txt"))
}

/// Which of `services` (`repo/service`, its `cwd` relative to the worktree) a changed file concerns: it lies in the service's directory,
/// or in a directory above it (a lock file at the root of a workspace).
pub fn dep_hints_for(services: &[(String, String)], files: &[String], worktree: &Path) -> Vec<DepHint> {
    let mut out = vec![];
    for (svc, cwd) in services {
        let cwd = cwd.trim_matches(['/', '\\']).replace('\\', "/");
        let mine: Vec<String> = files
            .iter()
            .filter(|f| is_dep_file(f))
            .filter(|f| {
                let dir = f.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
                dir.is_empty() || cwd == dir || cwd.starts_with(&format!("{dir}/")) || dir.starts_with(&format!("{cwd}/")) || cwd.is_empty()
            })
            .cloned()
            .collect();
        if mine.is_empty() {
            continue;
        }
        let install = crate::prepare::install_hint(&worktree.join(&cwd), worktree, &mine);
        out.push(DepHint { service: svc.clone(), files: mine, install });
    }
    out
}
