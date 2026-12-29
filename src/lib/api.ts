// Single entry point for every backend call. Outside Tauri the mock backend is used.

import { realPorts } from "./ports";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import type { Run } from "./plot";
import type {
  CreatedEnv,
  ProjectList,
  GitShelfItem,
  GitShelfSel,
  GitShelfRestore,
  GitPatchSel,
  GitPatchText,
  GitPatchFile,
  GitPatchCheck,
  GitPatchApplyRequest,
  GitPatchApplyOutcome,
  GitChangesOutcome,
  GitVersionsOutcome,
  GitWriteOutcome,
  GitMessageEntry,
  BranchList,
  CloseChoice,
  DiskLogContent,
  DiskLogFile,
  EffectiveService,
  PortChange,
  PortCheck,
  EnvironmentsView,
  EventMap,
  Nearby,
  TaskDef,
  TaskStatus,
  GitChangeRef,
  GitCommitDetail,
  GitCommitOutcome,
  GitCommitRequest,
  GitConsoleEntry,
  GitDiscardResult,
  GitFileDiff,
  GitLastCommit,
  GitStatus,
  GitUpdateResult,
  GitSyncResult,
  GitBranches,
  GitCheckoutOutcome,
  GitCheckoutRequest,
  GitCompareResult,
  GitContinueOutcome,
  GitDeleteOutcome,
  GitFlow,
  GitIntegrateOutcome,
  GitIntegrateRequest,
  GitNameCheck,
  GitPushOutcome,
  GitPushPreview,
  GitPushRequest,
  GitRevInfo,
  GitUpdateMethod,
  GitUpdateOutcome,
  GitWorktreeCompare,
  GitLogPage,
  GitAuthors,
  GitLogFacts,
  GitLogFilter,
  GitPickRequest,
  GitResetOutcome,
  GitResetPlan,
  GitResetRequest,
  GitRewordOutcome,
  GitFileView,
  GitAbortOutcome,
  GitBlame,
  GitFileHistory,
  GitRestoreOutcome,
  GitRebasePlan,
  GitRebaseRequest,
  GitRebaseOutcome,
  GitTagInfo,
  GitTagRemote,
  GitTagDeleteOutcome,
  GitRemoteInfo,
  GitRemoteCheck,
  GitRemoteOutcome,
  GitTagCheck,
  GitTagOutcome,
  GitStashEntry,
  GitStashFiles,
  GitStashRequest,
  GitStashOutcome,
  GitStashApplyRequest,
  GitStashApplyOutcome,
  GitStashBranchOutcome,
  GitStashDropOutcome,
  GitConflicts,
  GitConflictSides,
  GitResolveItem,
  GitResolveOutcome,
  GitUndoOutcome,
  ExternalChoice,
  ExternalProc,
  KillItem,
  PortHolder,
  StartServiceResult,
  TakeOverResult,
  Launcher,
  LogLine,
  NewEnvForm,
  NewEnvRepo,
  Project,
  ProjectSettings,
  Removal,
  Repo,
  CommandChoice,
  RepoCandidates,
  RepoFiles,
  RepoFound,
  RepoInspection,
  RunningSummary,
  ServiceDef,
  ServiceOptions,
  ServiceTerm,
  Settings,
  ShellList,
  StartEnvResult,
  SwitchPreflight,
  SwitchRequest,
  SwitchResult,
  TermInfo,
  TermSnapshot,
  Tools,
  AppInfo,
  CliInfo,
  UpdateCheck,
  Autostart,
  WorktreeOption,
} from "./types";
import { t } from "./i18n.ts";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export interface Backend {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  on<K extends keyof EventMap>(event: K, cb: (payload: EventMap[K]) => void): Promise<() => void>;
}

const realBackend: Backend = {
  call: (cmd, args) => invoke(cmd, args),
  on: (event, cb) => listen(event, (e) => cb(e.payload as never)),
};

type MockModule = typeof import("./mock");
let mockPromise: Promise<MockModule> | null = null;
const loadMock = () => (mockPromise ??= import("./mock"));

const lazyMockBackend: Backend = {
  call: async <T>(cmd: string, args?: Record<string, unknown>) => (await loadMock()).mockBackend.call<T>(cmd, args),
  on: async (event, cb) => (await loadMock()).mockBackend.on(event, cb),
};

const backend: Backend = isTauri ? realBackend : lazyMockBackend;

const call = <T>(cmd: string, args?: Record<string, unknown>) => backend.call<T>(cmd, args);

export const api = {
  // ---- projects ----
  listProjects: () => call<ProjectList>("list_projects"),
  getProject: (id: string) => call<Project>("get_project", { id }),
  /** Save a project put together in "添加项目" (the backend recognises the links between services). */
  createProject: (project: Project) => call<Project>("create_project", { project }),
  renameProject: (id: string, name: string) => call<null>("rename_project", { id, name }),
  deleteProject: (id: string) => call<null>("delete_project", { id }),
  saveService: (projectId: string, repo: string, service: string, def: ServiceDef) =>
    call<null>("save_service", { projectId, repo, service, def }),
  /** 添加服务 > 添加仓库: append repositories to the project (validated: paths exist, no duplicates). Resolves with the project. */
  addRepos: (projectId: string, repos: Repo[]) => call<Project>("add_repos", { projectId, repos }),
  /** 添加服务 > 在现有仓库里加一个服务 (an existing name is an error). */
  addService: (projectId: string, repo: string, service: string, def: ServiceDef) => call<null>("add_service", { projectId, repo, service, def }),
  /** Take a service out of the project (stopped everywhere first); `removeRepo` also drops the repository when it was the last service. */
  removeService: (projectId: string, repo: string, service: string, removeRepo: boolean) => call<Removal>("remove_service", { projectId, repo, service, removeRepo }),
  saveProjectSettings: (projectId: string, settings: ProjectSettings) => call<null>("save_project_settings", { projectId, settings }),
  rescanLinks: (projectId: string) => call<number>("rescan_links", { projectId }),
  serviceOptions: (projectId: string, repo: string, service: string) =>
    call<ServiceOptions>("service_options", { projectId, repo, service }),

  // ---- adding a project ----
  findRepos: (path: string) => call<RepoFound[]>("find_repos", { path }),
  inspectRepo: (path: string) => call<RepoInspection>("inspect_repo", { path }),
  commandChoices: (projectId: string, repo: string) => call<CommandChoice[]>("command_choices", { projectId, repo }),
  /** The whole list of launch presets (the "启动方式" drop-down). */
  nearbyProjects: () => call<Nearby[]>("nearby_projects"),
  /** The runs of the services in the last two hours (`since`: only what is newer). */
  usageHistory: (since: number | null) => call<{ key: string; runs: Run[] }[]>("usage_history", { since }),
  listTasks: (projectId: string) => call<TaskDef[]>("list_tasks", { projectId }),
  runTask: (projectId: string, env: string, id: string) => call<TaskStatus>("run_task", { projectId, env, id }),
  stopTask: (key: string) => call<null>("stop_task", { key }),
  taskRuns: () => call<TaskStatus[]>("task_runs"),
  taskLogs: (key: string) => call<LogLine[]>("task_logs", { key }),
  listLaunchers: () => call<Launcher[]>("list_launchers"),
  /** The service definition a preset gives for the repository at `path`. */
  launcherService: (path: string, id: string, cwd = "") => call<ServiceDef>("launcher_service", { path, id, cwd }),

  // ---- environments ----
  getEnvironments: (projectId: string) => call<EnvironmentsView>("get_environments", { projectId }).then(realPorts),
  newEnvForm: (projectId: string) => call<NewEnvForm>("new_env_form", { projectId }),
  createEnv: (projectId: string, name: string, repos: NewEnvRepo[]) => call<CreatedEnv>("create_env", { projectId, name, repos }),
  renameEnv: (projectId: string, env: string, name: string) => call<null>("rename_env", { projectId, env, name }),
  hideEnv: (projectId: string, env: string) => call<null>("hide_env", { projectId, env }),
  unhideEnv: (projectId: string, env: string) => call<null>("unhide_env", { projectId, env }),
  deleteEnv: (projectId: string, env: string, removeWorktrees: boolean) => call<null>("delete_env", { projectId, env, removeWorktrees }),
  setMember: (projectId: string, env: string, repo: string, worktree: string | null) =>
    call<null>("set_member", { projectId, env, repo, worktree }),
  repoWorktrees: (projectId: string, repo: string) => call<WorktreeOption[]>("repo_worktrees", { projectId, repo }),

  // ---- branches ----
  listBranches: (projectId: string, repo: string, worktree: string) => call<BranchList>("list_branches", { projectId, repo, worktree }),
  /** Uncommitted changes and running services a switch would touch. */
  switchPreflight: (projectId: string, repo: string, worktree: string) => call<SwitchPreflight>("switch_preflight", { projectId, repo, worktree }),
  /** Stops the directory's services, switches, starts them again. Rejects with git's own message when git refuses. */
  switchBranch: (projectId: string, repo: string, worktree: string, request: SwitchRequest) =>
    call<SwitchResult>("switch_branch", { projectId, repo, worktree, request }),

  // ---- git graph: read-only ----
  /** A page of the history of a repository directory or worktree of the project; `scope`: every branch, or what HEAD reaches. */
  gitLog: (projectId: string, repoPath: string, scope: "all" | "head", skip: number, limit: number, filter?: GitLogFilter | null) => call<GitLogPage>("git_log", { projectId, repoPath, scope, skip, limit, filter: filter ?? null }),
  /** The whole message and the changed files of a commit. */
  gitCommitDetail: (projectId: string, repoPath: string, hash: string) => call<GitCommitDetail>("git_commit_detail", { projectId, repoPath, hash }),

  // ---- the Git page ----
  /** Branch, upstream, ahead / behind, the changed files and who commits; `showIgnored` also lists ignored files and folders. */
  gitStatus: (projectId: string, path: string, showIgnored = false) => call<GitStatus>("git_status", { projectId, path, showIgnored }),
  /** HEAD version and the worktree version of a file (of the old path for a rename). */
  gitFileDiff: (projectId: string, path: string, file: string, from?: string | null) => call<GitFileDiff>("git_file_diff", { projectId, path, file, from: from ?? null }),
  /** Save the worktree side of a diff. `base`: the text the edit started from; a file with another content by now is left alone (`changed`). */
  gitWriteFile: (projectId: string, path: string, file: string, content: string, base?: string | null) => call<GitWriteOutcome>("git_write_file", { projectId, path, file, content, base: base ?? null }),
  /** `repo/service` running in the directory: asked before an operation that changes its files. */
  gitRunning: (projectId: string, path: string) => call<string[]>("git_running", { projectId, path }),
  /** Roll files back to HEAD (the services of the directory restart around it). */
  gitDiscard: (projectId: string, path: string, items: GitChangeRef[]) => call<GitDiscardResult>("git_discard", { projectId, path, items }),
  /** Untracked files to the Recycle Bin. */
  gitDeleteUntracked: (projectId: string, path: string, files: string[]) => call<number>("git_delete_untracked", { projectId, path, files }),
  /** Append a rule to .gitignore; false when it was there already. */
  gitIgnore: (projectId: string, path: string, pattern: string) => call<boolean>("git_ignore", { projectId, path, pattern }),
  /** `git add` for files whose conflict was settled by hand. */
  gitResolve: (projectId: string, path: string, files: string[]) => call<null>("git_resolve", { projectId, path, files }),
  gitLastCommit: (projectId: string, path: string) => call<GitLastCommit | null>("git_last_commit", { projectId, path }),
  /** Commit the files (whole, or only the hunks of their `patch`), optionally pushing. `opId` names the operation for progress and cancel. */
  gitCommit: (projectId: string, path: string, request: GitCommitRequest, opId: string) => call<GitCommitOutcome>("git_commit", { projectId, path, request, opId }),
  /** `fetch`, `push` or `update` (fast-forward pull). */
  gitSync: (projectId: string, path: string, kind: "fetch" | "push" | "update", opId: string) => call<GitUpdateResult>("git_sync", { projectId, path, kind, opId }),
  gitCancel: (opId: string) => call<boolean>("git_cancel", { opId }),
  /** `git-changed` events for the worktree until `gitUnwatch`. */
  gitWatch: (projectId: string, path: string) => call<null>("git_watch", { projectId, path }),
  gitUnwatch: (path: string) => call<null>("git_unwatch", { path }),
  // ---- the Git page ----
  gitBranches: (projectId: string, path: string) => call<GitBranches>("git_branches", { projectId, path }),
  gitCheckBranchName: (projectId: string, path: string, name: string) => call<GitNameCheck>("git_check_branch_name", { projectId, path, name }),
  gitResolveRef: (projectId: string, path: string, rev: string) => call<GitRevInfo>("git_resolve_ref", { projectId, path, rev }),
  /** Stops the directory's services, checks out, starts them again. `would_overwrite` when git refused because of local changes. */
  gitCheckout: (projectId: string, path: string, request: GitCheckoutRequest) => call<GitFlow<GitCheckoutOutcome>>("git_checkout", { projectId, path, request }),
  gitBranchRename: (projectId: string, path: string, old: string, name: string) => call<boolean>("git_branch_rename", { projectId, path, old, new: name }),
  gitBranchDelete: (projectId: string, path: string, name: string, force: boolean) => call<GitDeleteOutcome>("git_branch_delete", { projectId, path, name, force }),
  gitBranchRestore: (projectId: string, path: string, name: string, sha: string) => call<null>("git_branch_restore", { projectId, path, name, sha }),
  gitRemoteBranchDelete: (projectId: string, path: string, remote: string, branch: string, opId: string) => call<GitSyncResult>("git_remote_branch_delete", { projectId, path, remote, branch, opId }),
  gitUpdateBranch: (projectId: string, path: string, name: string, opId: string) => call<GitSyncResult>("git_update_branch", { projectId, path, name, opId }),
  gitUpdateProject: (projectId: string, path: string, method: GitUpdateMethod, opId: string) => call<GitFlow<GitUpdateOutcome>>("git_update_project", { projectId, path, method, opId }),
  gitIntegrate: (projectId: string, path: string, request: GitIntegrateRequest) => call<GitFlow<GitIntegrateOutcome>>("git_integrate", { projectId, path, request }),
  gitOpAbort: (projectId: string, path: string) => call<GitFlow<GitAbortOutcome>>("git_op_abort", { projectId, path }),
  gitOpContinue: (projectId: string, path: string, fold = false) => call<GitFlow<GitContinueOutcome>>("git_op_continue", { projectId, path, fold }),
  gitPushPreview: (projectId: string, path: string, branch?: string | null, remote?: string | null, target?: string | null, upto?: string | null) => call<GitPushPreview>("git_push_preview", { projectId, path, branch: branch ?? null, remote: remote ?? null, target: target ?? null, upto: upto ?? null }),
  gitPush: (projectId: string, path: string, request: GitPushRequest, opId: string) => call<GitPushOutcome>("git_push", { projectId, path, request, opId }),
  gitCompare: (projectId: string, path: string, x: string) => call<GitCompareResult>("git_compare", { projectId, path, x }),
  gitCompareWorktree: (projectId: string, path: string, x: string) => call<GitWorktreeCompare>("git_compare_worktree", { projectId, path, x }),
  /** One file between two revisions; `right` null: the worktree's file. Read only. */
  gitRefDiff: (projectId: string, path: string, file: string, from: string | null, left: string, right: string | null) => call<GitFileDiff>("git_ref_diff", { projectId, path, file, from, left, right }),
  // ---- the Git page: the log's context menu, filters ----
  gitLogAuthors: (projectId: string, path: string) => call<GitAuthors>("git_log_authors", { projectId, path }),
  gitLogFacts: (projectId: string, path: string, hashes: string[]) => call<GitLogFacts>("git_log_facts", { projectId, path, hashes }),
  /** hashes of the commits only the current branch has */
  gitLogUnique: (projectId: string, path: string) => call<string[]>("git_log_unique", { projectId, path }),
  gitTrackedPaths: (projectId: string, path: string) => call<string[]>("git_tracked_paths", { projectId, path }),
  /** Cherry-pick or revert (the services of the directory stop and start again). `conflict` / `stopped` leave the operation in progress. */
  gitPick: (projectId: string, path: string, request: GitPickRequest) => call<GitFlow<GitIntegrateOutcome>>("git_pick", { projectId, path, request }),
  gitResetPlan: (projectId: string, path: string, target: string) => call<GitResetPlan>("git_reset_plan", { projectId, path, target }),
  gitReset: (projectId: string, path: string, request: GitResetRequest) => call<GitFlow<GitResetOutcome>>("git_reset", { projectId, path, request }),
  gitUndoCommit: (projectId: string, path: string) => call<GitUndoOutcome>("git_undo_commit", { projectId, path }),
  gitReword: (projectId: string, path: string, hash: string, message: string) => call<GitRewordOutcome>("git_reword", { projectId, path, hash, message }),
  gitCheckTagName: (projectId: string, path: string, name: string) => call<GitTagCheck>("git_check_tag_name", { projectId, path, name }),
  gitTagCreate: (projectId: string, path: string, name: string, hash: string, message?: string | null) => call<GitTagOutcome>("git_tag_create", { projectId, path, name, hash, message: message ?? null }),
  /** files changed between two revisions (`from` null: the empty tree) */
  gitRevFiles: (projectId: string, path: string, from: string | null, to: string) => call<GitWorktreeCompare>("git_rev_files", { projectId, path, from, to }),
  gitCompareCommits: (projectId: string, path: string, a: string, b: string) => call<GitCompareResult>("git_compare_commits", { projectId, path, a, b }),
  gitOpSkip: (projectId: string, path: string) => call<GitFlow<GitContinueOutcome>>("git_op_skip", { projectId, path }),
  // ---- the Git page: stashes and conflicts ----
  gitStashList: (projectId: string, path: string) => call<GitStashEntry[]>("git_stash_list", { projectId, path }),
  gitStashFiles: (projectId: string, path: string, sha: string) => call<GitStashFiles>("git_stash_files", { projectId, path, sha }),
  gitStashPush: (projectId: string, path: string, request: GitStashRequest) => call<GitStashOutcome>("git_stash_push", { projectId, path, request }),
  gitStashApply: (projectId: string, path: string, request: GitStashApplyRequest) => call<GitStashApplyOutcome>("git_stash_apply", { projectId, path, request }),
  /** A new branch on the commit the stash was made on, with the stash applied: a checkout, so the directory's services restart. */
  gitStashBranch: (projectId: string, path: string, sha: string, name: string) => call<GitFlow<GitStashBranchOutcome>>("git_stash_branch", { projectId, path, request: { sha, name } }),
  gitStashDrop: (projectId: string, path: string, sha: string) => call<GitStashDropOutcome>("git_stash_drop", { projectId, path, sha }),
  gitStashStore: (projectId: string, path: string, sha: string, raw: string) => call<null>("git_stash_store", { projectId, path, sha, raw }),
  gitStashClear: (projectId: string, path: string) => call<number>("git_stash_clear", { projectId, path }),
  gitConflicts: (projectId: string, path: string) => call<GitConflicts>("git_conflicts", { projectId, path }),
  gitConflictSides: (projectId: string, path: string, file: string) => call<GitConflictSides>("git_conflict_sides", { projectId, path, file }),
  gitConflictResolve: (projectId: string, path: string, items: GitResolveItem[]) => call<GitResolveOutcome>("git_conflict_resolve", { projectId, path, items }),
  // ---- the Git module: files, rebase, tags, remotes ----
  gitFileView: (projectId: string, path: string, file: string, rev: string | null) => call<GitFileView>("git_file_view", { projectId, path, file, rev }),
  gitBlame: (projectId: string, path: string, file: string, rev: string | null, ignoreWs: boolean, opId: string) => call<GitBlame>("git_blame", { projectId, path, file, rev, ignoreWs, opId }),
  gitFileHistory: (projectId: string, path: string, file: string, skip: number, limit: number) => call<GitFileHistory>("git_file_history", { projectId, path, file, skip, limit }),
  gitFileRestore: (projectId: string, path: string, file: string, rev: string, revPath: string) => call<GitRestoreOutcome>("git_file_restore", { projectId, path, file, rev, revPath }),
  gitRebasePlan: (projectId: string, path: string, hash: string) => call<GitRebasePlan>("git_rebase_plan", { projectId, path, hash }),
  gitRebase: (projectId: string, path: string, request: GitRebaseRequest, opId: string) => call<GitFlow<GitRebaseOutcome>>("git_rebase", { projectId, path, request, opId }),
  gitTags: (projectId: string, path: string) => call<GitTagInfo[]>("git_tags", { projectId, path }),
  gitTagRemotes: (projectId: string, path: string, name: string, opId: string) => call<GitTagRemote[]>("git_tag_remotes", { projectId, path, name, opId }),
  gitTagDelete: (projectId: string, path: string, name: string, remotes: string[], opId: string) => call<GitTagDeleteOutcome>("git_tag_delete", { projectId, path, name, remotes, opId }),
  gitTagRestore: (projectId: string, path: string, name: string, object: string) => call<null>("git_tag_restore", { projectId, path, name, object }),
  gitTagPush: (projectId: string, path: string, remote: string, name: string, opId: string) => call<GitSyncResult>("git_tag_push", { projectId, path, remote, name, opId }),
  gitRemotes: (projectId: string, path: string) => call<GitRemoteInfo[]>("git_remotes", { projectId, path }),
  gitRemoteCheck: (projectId: string, path: string, name: string | null, url: string | null, ignore: string | null) => call<GitRemoteCheck>("git_remote_check", { projectId, path, name, url, ignore }),
  gitRemoteAdd: (projectId: string, path: string, name: string, url: string) => call<GitRemoteOutcome>("git_remote_add", { projectId, path, name, url }),
  gitRemoteRename: (projectId: string, path: string, old: string, name: string) => call<GitRemoteOutcome>("git_remote_rename", { projectId, path, old, new: name }),
  gitRemoteSetUrl: (projectId: string, path: string, request: { name: string; url: string; push_url?: string | null }) => call<GitRemoteOutcome>("git_remote_set_url", { projectId, path, request }),
  gitRemoteRemove: (projectId: string, path: string, name: string) => call<GitRemoteOutcome>("git_remote_remove", { projectId, path, name }),
  // ---- the Git module ----
  gitRebasePlanRange: (projectId: string, path: string, upstream: string, onto: string) => call<GitRebasePlan>("git_rebase_plan_range", { projectId, path, upstream, onto }),
  gitRangeCount: (projectId: string, path: string, a: string, b: string) => call<number>("git_range_count", { projectId, path, a, b }),
  gitShelfList: (projectId: string, path: string) => call<GitShelfItem[]>("git_shelf_list", { projectId, path }),
  gitShelfCreate: (projectId: string, path: string, request: { name: string; files: GitShelfSel[] }) => call<GitShelfItem>("git_shelf_create", { projectId, path, request }),
  gitShelfDiff: (projectId: string, path: string, id: string, file: string) => call<GitFileDiff>("git_shelf_diff", { projectId, path, id, file }),
  gitShelfPatch: (projectId: string, path: string, id: string) => call<string>("git_shelf_patch", { projectId, path, id }),
  gitShelfRestore: (projectId: string, path: string, id: string, files: string[] | null, keep: boolean) => call<GitShelfRestore>("git_shelf_restore", { projectId, path, id, files, keep }),
  gitShelfDelete: (projectId: string, path: string, id: string) => call<null>("git_shelf_delete", { projectId, path, id }),
  gitShelfUndelete: (projectId: string, path: string, id: string) => call<GitShelfItem>("git_shelf_undelete", { projectId, path, id }),
  gitShelfRename: (projectId: string, path: string, id: string, name: string) => call<null>("git_shelf_rename", { projectId, path, id, name }),
  gitPatchCreate: (projectId: string, path: string, files: GitPatchSel[]) => call<GitPatchText>("git_patch_create", { projectId, path, files }),
  gitPatchCommits: (projectId: string, path: string, hashes: string[]) => call<GitPatchFile[]>("git_patch_commits", { projectId, path, hashes }),
  gitSaveText: (dest: string, text: string) => call<null>("git_save_text", { dest, text }),
  gitPatchCheck: (projectId: string, path: string, text: string) => call<GitPatchCheck>("git_patch_check", { projectId, path, text }),
  gitPatchApply: (projectId: string, path: string, request: GitPatchApplyRequest) => call<GitFlow<GitPatchApplyOutcome>>("git_patch_apply", { projectId, path, request }),
  /** What commit `rev` did to the files; with `from` (the oldest) what the commits `from`..=`rev`, which follow each other, did together. */
  gitApplyChanges: (projectId: string, path: string, rev: string, files: string[], mode: "pick" | "revert", from?: string | null) => call<GitChangesOutcome>("git_apply_changes", { projectId, path, request: { rev, from: from ?? null, files, mode } }),
  gitGetVersions: (projectId: string, path: string, rev: string, files: { file: string; rev_path: string }[]) => call<GitVersionsOutcome>("git_get_versions", { projectId, path, rev, files }),
  gitUndoApply: (projectId: string, path: string, id: string) => call<number>("git_undo_apply", { projectId, path, id }),
  gitMessageHistory: (projectId: string, path: string) => call<GitMessageEntry[]>("git_message_history", { projectId, path }),
  gitComparePaths: (projectId: string, path: string, x: string, paths: string[]) => call<GitWorktreeCompare>("git_compare_paths", { projectId, path, x, paths }),
  gitConsole: () => call<GitConsoleEntry[]>("git_console"),
  gitConsoleClear: () => call<null>("git_console_clear"),

  // ---- local configuration files ----
  /** Files the environment's own worktrees lack compared with the main directories. */
  missingLocalFiles: (projectId: string, env: string) => call<RepoFiles[]>("missing_local_files", { projectId, env }),
  /** Copy them from the main directories (never over an existing file); `repo` limits it to one repository. */
  syncLocalFiles: (projectId: string, env: string, repo?: string) => call<RepoFiles[]>("sync_local_files", { projectId, env, repo }),
  /** "将会复制": what the patterns select in the main directories. */
  previewLocalFiles: (projectId: string, patterns: string[]) => call<RepoFiles[]>("preview_local_files", { projectId, patterns }),
  scanLocalFiles: (projectId: string, env: string) => call<RepoCandidates[]>("scan_local_files", { projectId, env }),
  copyChosenLocalFiles: (projectId: string, env: string, picks: { repo: string; files: string[] }[]) => call<RepoFiles[]>("copy_chosen_local_files", { projectId, env, picks }),

  startEnv: (projectId: string, env: string, force = false, external?: ExternalChoice) => call<StartEnvResult>("start_env", { projectId, env, force, external }),
  stopEnv: (projectId: string, env: string) => call<null>("stop_env", { projectId, env }),
  restartEnv: (projectId: string, env: string, force = false, external?: ExternalChoice) => call<StartEnvResult>("restart_env", { projectId, env, force, external }),
  /** Resolves with `blocked_by_external` (nothing started) when a listed external process holds the service's port. */
  startService: (key: string) => call<StartServiceResult>("start_service", { key }),
  stopService: (key: string) => call<null>("stop_service", { key }),
  restartService: (key: string) => call<null>("restart_service", { key }),

  // ---- external processes ----
  /** The processes Kovra did not start that belong to a project, as of the last scan (all projects). */
  listExternal: () => call<ExternalProc[]>("list_external"),
  /** Scan now. */
  refreshExternal: () => call<ExternalProc[]>("refresh_external"),
  /** End a listed process and everything below it (children first). One item per process. */
  killExternal: (pid: number, createdAt: number) => call<KillItem[]>("kill_external", { pid, createdAt }),
  /** End the external process of a service, wait for its port and start the service in its own terminal. */
  takeOver: (projectId: string, env: string, service: string, pid: number, createdAt: number) => call<TakeOverResult>("take_over", { projectId, env, service, pid, createdAt }),
  /** Who listens on a port, whether or not it has to do with the project. */
  lookupPort: (port: number) => call<PortHolder | null>("lookup_port", { port }),

  getLogs: (key: string, afterSeq?: number, limit = 200000) => call<LogLine[]>("get_logs", { key, afterSeq, limit }),
  /** The terminal of a service (its shell is created now when it has none). */
  ensureServiceTerminal: (key: string, cols: number, rows: number) => call<ServiceTerm>("ensure_service_terminal", { key, cols, rows }),
  /** Back to the command Kovra assembles ("恢复默认命令"). */
  resetServiceCommand: (key: string) => call<null>("reset_service_command", { key }),
  /** Make the current command the service's fixed start command (written to the project file); resolves with the command. */
  pinServiceCommand: (key: string) => call<string>("pin_service_command", { key }),
  clearLogs: (key: string) => call<null>("clear_logs", { key }),
  logFilePath: (key: string) => call<string>("log_file_path", { key }),
  listProjectLogFiles: (projectId: string) => call<DiskLogFile[]>("list_project_log_files", { projectId }),
  readLogFile: (path: string, tailLines = 5000) => call<DiskLogContent>("read_log_file", { path, tailLines }),

  /** Would this port do for `service` (`repo/service`) in `env`? The backend decides; nothing is saved. */
  checkServicePort: (projectId: string, env: string, service: string, port: number) => call<PortCheck>("check_service_port", { projectId, env, service, port }),
  /** Choose the port of a service in an environment; `null` restores the automatic port (the project's default for the main environment). */
  setServicePort: (projectId: string, env: string, service: string, port: number | null) => call<PortChange>("set_service_port", { projectId, env, service, port }),
  getEffectiveConfig: (projectId: string, env: string) => call<EffectiveService[]>("get_effective_config", { projectId, env }),
  projectFilePath: (projectId: string) => call<string>("project_file_path", { projectId }),
  /** Open the project file (or a repo's .kovra.yaml) in the system default program. */
  openConfig: (projectId: string, repo?: string) => call<string>("open_config", { projectId, repo }),

  // ---- user terminals ----
  listShells: () => call<ShellList>("list_shells"),
  /** A terminal under a service (`repo/service`): in its directory, with its variables. */
  createTerminal: (projectId: string, env: string, service: string, shell: string | null, cols: number, rows: number) =>
    call<TermInfo>("create_terminal", { projectId, env, service, shell, cols, rows }),
  writeTerminal: (id: string, data: string) => call<null>("write_terminal", { id, data }),
  resizeTerminal: (id: string, cols: number, rows: number) => call<null>("resize_terminal", { id, cols, rows }),
  closeTerminal: (id: string) => call<null>("close_terminal", { id }),
  listTerminals: () => call<TermInfo[]>("list_terminals"),
  /** Everything a terminal printed so far (a terminal that is shown later has its history). */
  termSnapshot: (id: string) => call<TermSnapshot>("term_snapshot", { id }),

  getSettings: () => call<Settings>("get_settings"),
  /** what was wrong with the settings file, told once */
  settingsNotice: () => call<string | null>("settings_notice"),
  saveSettings: (settings: Settings) => call<null>("save_settings", { settings }),
  /** The language of the system as a tag (`zh-CN`, `en-US`…): what 跟随系统 follows. */
  systemLanguage: () => call<string>("system_language"),

  runningSummary: () => call<RunningSummary>("running_summary"),
  closeChoice: (choice: CloseChoice, remember: boolean) => call<null>("close_choice", { choice, remember }),
  /** Unsaved work in the window: quitting from outside of it (the tray, the taskbar) asks here first. */
  setUnsaved: (unsaved: boolean) => call<null>("set_unsaved", { unsaved }),
  quitApp: (stopServices: boolean) => call<null>("quit_app", { stopServices }),

  on: <K extends keyof EventMap>(event: K, cb: (payload: EventMap[K]) => void) => backend.on(event, cb),

  /** System folder picker (several folders at once). Returns [] when cancelled. */
  pickFolders: async (): Promise<string[]> => {
    // test hook: end-to-end tests cannot drive the native dialog, so they may provide the answer
    const hook = (window as unknown as { __kovraPickFolders?: () => string[] }).__kovraPickFolders;
    if (hook) return hook();
    if (!isTauri) return (await loadMock()).mockPickFolders();
    const r = await openDialog({ directory: true, multiple: true, title: t("选择仓库文件夹，或包含多个仓库的上级文件夹") });
    return r == null ? [] : Array.isArray(r) ? r : [r];
  },

  /** The save dialog of the system for a patch (`null`: cancelled). Tests answer through `__kovraPickSave`. */
  pickSaveFile: async (defaultName: string, filterName = t("补丁"), ext = "patch"): Promise<string | null> => {
    const hook = (window as unknown as { __kovraPickSave?: (n: string) => string | null }).__kovraPickSave;
    if (hook) return hook(defaultName);
    if (!isTauri) return `C:/mock/${defaultName}`;
    return saveDialog({ defaultPath: defaultName, filters: [{ name: filterName, extensions: [ext] }, { name: t("所有文件"), extensions: ["*"] }] });
  },
  /** The open dialog of the system for a patch file (`null`: cancelled). Tests answer through `__kovraPickOpen`. */
  pickOpenFile: async (): Promise<string | null> => {
    const hook = (window as unknown as { __kovraPickOpen?: () => string | null }).__kovraPickOpen;
    if (hook) return hook();
    if (!isTauri) return "C:/mock/import.patch";
    const r = await openDialog({ multiple: false, directory: false, filters: [{ name: t("补丁"), extensions: ["patch", "diff"] }, { name: t("所有文件"), extensions: ["*"] }] });
    return typeof r === "string" ? r : null;
  },
  gitReadText: (src: string) => call<string>("git_read_text", { src }),

  /** Open an address in the system browser. */
  openUrl: async (url: string) => {
    if (isTauri) await call<null>("open_url", { url });
    else window.open(url, "_blank", "noopener");
  },

  /** What this machine can open folders with. */
  toolsInfo: () => call<Tools>("tools_info"),
  /** Version, data folders and the system (设置 → 关于 / 数据). */
  appInfo: () => call<AppInfo>("app_info"),
  /** Ask the release feed whether a newer version is out. */
  checkUpdate: () => call<UpdateCheck>("check_update"),
  downloadUpdate: () => call<void>("download_update"),
  /** Download (events: update-progress), verify and install the update found by checkUpdate; the app restarts. */
  installUpdate: () => call<null>("install_update"),
  getAutostart: () => call<Autostart>("get_autostart"),
  setAutostart: (enabled: boolean, hidden: boolean) => call<Autostart>("set_autostart", { enabled, hidden }),
  /** Where the `kovra` command line is, whether it is on PATH, and the local API's port (设置 → AI 工具). */
  cliInfo: () => call<CliInfo>("cli_info"),
  cliAddToPath: () => call<CliInfo>("cli_add_to_path"),
  /** Open directories in the file manager, VS Code or a terminal; resolves with what was used. */
  openIn: (kind: "explorer" | "vscode" | "terminal", paths: string[]) => call<string>("open_in", { kind, paths }),
  /** `file:line` of a log line: VS Code at that line, else the file manager. Resolves with `vscode` or `explorer`. */
  openFileAt: (path: string, line: number, col?: number) => call<string>("open_file_at", { path, line, col }),

  /** Make the title bar follow the app's theme (`null` = the system's). */
  setWindowTheme: async (theme: "light" | "dark" | null) => {
    if (!isTauri) return;
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().setTheme(theme);
    } catch {
      /* a title bar that stays as it is is not worth an error */
    }
  },

  /** Show a file in the system file manager. */
  reveal: async (path: string) => {
    if (isTauri) await revealItemInDir(path);
  },
};
