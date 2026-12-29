// Types mirror the JSON the Rust commands return.

/** `external`: not run by Kovra, but its port is held by a process Kovra did not start. */
export type ServiceStatus = "not_started" | "starting" | "running" | "stopped" | "crashed" | "external";
export type EnvStatus = "stopped" | "partial" | "running" | "crashed";
/** Why a service is "只能运行一份": the port is fixed in the program, or the user turned port changes off. */
export type SingleReason = "port_fixed" | "setting";

/** How a link writes the address: replace the whole value, or append to a comma-separated list. */
export type LinkMode = "replace" | "append";

/** "Environment variable `env` carries the address of service `service`." */
export interface Link {
  env: string;
  /** repo/service */
  service: string;
  host?: string;
  /** found by scanning the project files (as opposed to added by hand) */
  auto?: boolean;
  /** absent in old project files: read as "replace" */
  mode?: LinkMode;
}

export interface ServiceDef {
  /** launch preset id, or "custom" */
  launcher?: string;
  /** only for the custom launcher */
  cmd?: string;
  cwd?: string;
  port?: number;
  port_env?: string;
  change_port?: boolean;
  script?: string;
  profile?: string;
  env?: Record<string, string>;
  wait_for?: string[];
  ready_log?: string;
  links?: Link[];
  /** 「配置文件变动时自动重启」: absent = off; the patterns (relative to the working folder, `*` within a name) it watches */
  restart_on_change?: string[];
}

export interface Repo {
  name: string;
  path: string;
  services: Record<string, ServiceDef>;
}

export interface EnvRecord {
  id: string;
  name?: string;
  hidden?: boolean;
  /** grouped automatically when first discovered (as opposed to created in Kovra) */
  auto?: boolean;
  members: Record<string, string | null>;
}

export interface ProjectSettings {
  dir_pattern: string;
  branch_pattern: string;
  copy_files: string[];
  auto_prepare: boolean;
  last_repos: string[] | null;
  base_branches: Record<string, string>;
}

/** A project file that cannot be read (a typo, another encoding): the other projects work. */
export interface UnreadableProject {
  id: string;
  name: string;
  path: string;
  error: string;
}

export interface ProjectList {
  projects: Project[];
  unreadable: UnreadableProject[];
}

/** A new environment; `warnings`: worktrees that are there although something went wrong (their `post-checkout` hook). */
export interface CreatedEnv {
  id: string;
  warnings: string[];
}

export interface Project {
  id: string;
  name: string;
  repos: Repo[];
  envs?: EnvRecord[];
  ports?: Record<string, Record<string, number>>;
  settings: ProjectSettings;
}

export interface Settings {
  theme: "system" | "light" | "dark";
  /** the interface language: follow the system (`zh*` is Chinese, anything else English), or one of the two */
  language: "system" | "zh" | "en";
  close_behavior: "ask" | "stop_and_exit" | "minimize_to_tray";
  /** terminal font size, 12-18 */
  terminal_font_size: number;
  /** id of the shell new terminals start (`pwsh`, `powershell`, `cmd`, `git-bash`); null = the first one found */
  default_shell: string | null;
  /** look for a new version in the background after start (at most once a day) */
  auto_check_updates: boolean;
}

export interface ServiceRuntime {
  status: ServiceStatus;
  pid: number | null;
  started_at_ms: number | null;
  exited_at_ms: number | null;
  exit_code: number | null;
  blocked_by: string | null;
  /** why it crashed; for a service that is starting: what it waits for before its command runs (another install in its folder) */
  reason: string | null;
  /** the terminal (shell) of the service, once it has one */
  term: string | null;
  /** the command the user ran by hand that made the service run: the current command until it is reset or pinned. null = Kovra's own */
  custom_command: string | null;
  /** CPU share (percent of the whole machine) of the process tree, smoothed over 3 samples; null/absent = not running or no sample yet */
  cpu_pct?: number | null;
  /** working set of the process tree, bytes */
  mem_bytes?: number | null;
  /** its own processes listen on these ports and not on the configured one (the program picked its port itself) */
  listening_elsewhere?: number[] | null;
}

/** Where the port of a service comes from: the user, the project's default (main environment) or Kovra's allocation. */
export type PortSource = "user" | "default" | "auto";

/** What the port popover shows under the input: an error (cannot be saved) and warnings (can). */
export interface PortCheck {
  error: string | null;
  warnings: string[];
}

/** A service that connects to the one whose port changed. */
export interface AffectedService {
  key: string;
  env: string;
  env_name: string;
  /** repo/service */
  service: string;
  /** it is up: it keeps the old port until it is restarted */
  running: boolean;
}

export interface PortChange {
  port: number | null;
  source: PortSource;
  warnings: string[];
  affected: AffectedService[];
}

export interface ServiceInfo extends ServiceRuntime {
  /** key of the process behind the row */
  key: string;
  repo: string;
  service: string;
  single: SingleReason | null;
  /** what that verdict rests on, e.g. "服务设置里没有端口环境变量……" */
  single_basis: string | null;
  /** the launch preset's category; `null` for a hand-written command */
  category: LauncherCategory | null;
  branch: string | null;
  worktree: string;
  /** the port it answers on, or will (ports.ts): what the program does wins over what Kovra planned */
  port: number | null;
  /** the planned port where it differs (only for ports.ts) */
  planned_port?: number;
  /** another port was chosen while it runs: used from the next start */
  next_port?: number;
  /** the port this run was given and did not take */
  asked_port?: number;
  port_source: PortSource;
  url: string | null;
  wait_for: string[];
  error: string | null;
  /** the command Kovra assembles (the current one is `custom_command` when that is set) */
  default_command: string;
  /** `default_command` without the arguments that pass the port (what the UI shows; the port has its own column) */
  shown_command: string;
  /** the shell was started with other variables than the service would get now ("环境变量已变更") */
  env_stale: boolean;
  /** the external process that runs the service while `status` is `external` */
  external: ExtRef | null;
  /** 「配置文件变动时自动重启」; null = off */
  auto_restart: AutoRestartInfo | null;
  /** where the service's requests actually go: the loopback ports its processes are connected to (empty while it is not up;
   * always empty on macOS for now). Missing in data from before this field existed. */
  outbound?: OutboundLink[];
}

/** What the service page shows about 「配置文件变动时自动重启」 (src-tauri/src/cfgwatch.rs). */
export interface AutoRestartInfo {
  patterns: string[];
  /** crashed twice right after automatic restarts: paused until the user starts it */
  paused: boolean;
  last_restart_ms: number | null;
  last_files: string[];
}

/** Kovra restarted a service because its configuration files changed, or paused doing so (`paused`). */
export interface AutoRestartEvent {
  key: string;
  files: string[];
  paused: boolean;
}

/** A dev-server proxy target written as a literal in a config file (no variable controls it). */
export interface HardcodedTarget {
  /** path relative to the service's worktree */
  file: string;
  line: number;
  url: string;
  port: number;
}

/** A port on this machine that a service sends requests to (seen in the connection table). */
export interface OutboundLink {
  port: number;
  /** key of the Kovra service listening there; null for an external process */
  target_key: string | null;
  /** repo/service of that service */
  target: string | null;
  target_env: string | null;
  target_env_name: string | null;
  /** the process listening there when it is not a Kovra service */
  external: { pid: number; name: string } | null;
  last_seen_ms: number;
  /** the source's environment runs its own `target`, and this goes to another environment's */
  wrong_env: boolean;
  /** the source's environment has no `target`, so it uses the main environment's (normal) */
  borrowed: boolean;
  /** the literal proxy target in the service's config files that points at this port */
  hardcoded: HardcodedTarget | null;
}

export interface MemberInfo {
  repo: string;
  /** worktree assigned to the environment; null = the repository is not in this environment */
  worktree: string | null;
  branch: string | null;
  /** its worktree was deleted, but files in this folder could not be removed; deleting the environment again tries once more */
  leftover?: string | null;
  /** Kovra is switching the branch of this directory right now */
  switching: boolean;
}

export interface EnvironmentInfo {
  id: string;
  name: string;
  is_main: boolean;
  source: "main" | "auto" | "record";
  status: EnvStatus;
  members: MemberInfo[];
  /** the environment's own services */
  services: ServiceInfo[];
  last_active_ms: number;
}

export interface EnvironmentsView {
  environments: EnvironmentInfo[];
  hidden: { id: string; name: string }[];
}

export interface Conflict {
  worktree: string;
  env: string;
  services: string[];
}

export interface StartEnvResult {
  started: boolean;
  conflicts: Conflict[];
  /** services whose ports external processes hold: nothing was started until the window says what to do about them */
  external: ExternalBlock[];
}

// ---- external processes ----

export type SourceKind = "vscode" | "cursor" | "windsurf" | "jetbrains" | "claude" | "codex" | "windows_terminal" | "explorer" | "other" | "orphan";

export interface TreeProc {
  pid: number;
  name: string;
  created_at: number;
  /** working set, bytes */
  mem: number;
}

/** A service whose port the process (or something below it) listens on. */
export interface ExtService {
  key: string;
  env: string;
  env_name: string;
  /** repo/service */
  service: string;
  repo: string;
  port: number;
}

/** The directory a process runs in: a repository, and the worktree (null = the main directory). */
export interface ExtDir {
  repo: string;
  path: string;
  worktree: string | null;
}

/** A listed process: the top of its tree. With `pid` it is named by `created_at` (ms since the epoch): ids are reused. */
export interface ExternalProc {
  pid: number;
  created_at: number;
  name: string;
  exe: string | null;
  cmdline: string | null;
  cwd: string | null;
  /** the command line and the directory could not be read ("无权限读取") */
  unreadable: boolean;
  project_id: string;
  ports: number[];
  ghost: boolean;
  ghost_reason: string | null;
  services: ExtService[];
  dir: ExtDir | null;
  source: string;
  source_kind: SourceKind;
  /** the process itself first, then everything below it */
  tree: TreeProc[];
  /** working set of the whole tree, bytes */
  mem: number;
  /** it showed up while Kovra was running */
  appeared: boolean;
}

/** The external process of a service row. */
export interface ExtRef {
  pid: number;
  created_at: number;
  name: string;
  cmdline: string | null;
  source: string;
  source_kind: SourceKind;
  ports: number[];
}

export interface PortHolder {
  port: number;
  pid: number;
  created_at: number;
  name: string;
  cmdline: string | null;
  tree: TreeProc[];
  /** why it cannot be ended from here */
  protected: string | null;
}

/** What happened to one process of an ended tree. */
export interface KillItem {
  pid: number;
  name: string;
  result: "ended" | "gone" | "reused" | "denied" | "failed";
  message: string | null;
}

/** A service that cannot start because a listed external process holds its port. */
export interface ExternalBlock {
  key: string;
  /** repo/service */
  service: string;
  port: number;
  process: ExternalProc;
}

export interface StartServiceResult {
  started: boolean;
  blocked_by_external: ExternalBlock | null;
}

export type ExternalChoice = "kill" | "skip";

export interface TakeOverResult {
  ended: KillItem[];
}

/** A line of plain text from a service's terminal (the record: the error banner and the unread counts read it). */
export interface LogLine {
  seq: number;
  ts_ms: number;
  text: string;
}

/** A persisted `.log` file on disk (`<home>/logs/<project>/<env>/<repo>__<service>[.<n>].log`). */
export interface DiskLogFile {
  path: string;
  env: string;
  repo: string;
  service: string;
  /** 0 = latest log file, 1 = previous run, 2 = 2 runs ago … */
  archive: number;
  size_bytes: number;
  modified_ms: number;
}

/** Tail content read from a persisted `.log` file. */
export interface DiskLogContent {
  path: string;
  lines: string[];
  total_lines: number;
  truncated: boolean;
  size_bytes: number;
}

export interface EffectiveVar {
  name: string;
  value: string;
  /** "generic": KOVRA_ENV / KOVRA_PORT, kept folded away on the variables page */
  source: "service" | "link" | "kovra" | "generic";
  from?: string;
  /** for links */
  mode?: LinkMode;
}

/** What a connection does in one environment. */
export interface EffectiveLink {
  env: string;
  /** repo/service the address comes from */
  service: string;
  mode: LinkMode;
  /** set: the variable gets `value`; same: equal to the project's own value, not set; no_value: append mode, project value unreadable; no_port: nothing to point at */
  state: "set" | "same" | "no_value" | "no_port" | "not_in_env";
  value?: string;
  /** the value in the project's own configuration files, and the file it is read from */
  project_value?: string;
  project_file?: string;
  /** `not_in_env` (replace mode): where the project's value sends the requests, worked out by the backend */
  hint?: LinkHint;
}

/** Where a connection whose target is not in the environment ends up. */
export interface LinkHint {
  /** running / stopped: the main environment's service is (not) running on the configured port; other_port: it uses another one; unknown: the value cannot be read */
  kind: "running" | "stopped" | "other_port" | "unknown";
  /** worth a warning mark on the overview row */
  warn: boolean;
  /** ready-made sentence */
  message: string;
  config_port?: number;
  main_port?: number;
}

export interface EffectiveService {
  key: string;
  repo: string;
  service: string;
  cmd: string;
  custom: boolean;
  cwd: string;
  worktree: string;
  port: number | null;
  url: string | null;
  wait_for: string[];
  ready_log: string | null;
  env: EffectiveVar[];
  links: EffectiveLink[];
}

export interface RunningSummary {
  count: number;
  services: { key: string; status: ServiceStatus }[];
}

export interface ServiceStatusEvent extends ServiceRuntime {
  key: string;
}

export interface LogBatchEvent {
  key: string;
  lines: LogLine[];
}

export interface EnvsChangedEvent {
  project_id: string;
}

export interface Worktree {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  prunable: boolean;
}

export interface WorktreeOption {
  path: string;
  branch: string | null;
  detached: boolean;
  is_main_dir: boolean;
  /** name of the environment that uses it now */
  used_by: string | null;
}

export type LauncherCategory = "frontend" | "backend";

/** One entry of the launch preset list (src-tauri/src/launchers.rs). */
export interface Launcher {
  id: string;
  name: string;
  group: string;
  category: LauncherCategory;
  /** "env": the port goes into a variable; "arg": the command contains {{port}}; "script": read from the script */
  port_mode: "env" | "arg" | "script";
  port_env: string | null;
  default_port: number;
  /** command with nothing detected from a repository (shown nowhere; kept for reference) */
  cmd: string;
  /** what 「配置文件变动时自动重启」 watches when it is switched on; empty: the dev server reads its configuration again itself */
  restart_patterns: string[];
}

export interface LauncherMatch {
  launcher: string;
  category: LauncherCategory;
}

/** What removing a service did to the project (the repository went with its last service, or is left without one). */
export interface Removal {
  repo_removed: boolean;
  repo_empty: boolean;
}

export interface RepoFound {
  name: string;
  path: string;
}

/** A start command 「在现有仓库里加一个服务」 offers: a detected service, a package.json script or a Python entry file. */
export interface CommandChoice {
  /** the command without its port arguments (the port has its own field) */
  label: string;
  /** the whole command, {{port}} included (what 高级选项 starts from) */
  cmd: string;
  group: string;
  /** a name for the service */
  name: string;
  def: ServiceDef;
}

/** A project on this computer that is not in Kovra yet (src-tauri/src/nearby.rs). */
export interface Nearby {
  name: string;
  /** its repositories */
  paths: string[];
  /** what it is made with ("Vite", "Python") */
  kinds: string[];
  services: number;
  /** what each of them is called */
  parts: string[];
  touched_ms: number;
}

/** Something that is done once: tests, a build, a migration (src-tauri/src/tasks.rs). */
export interface TaskDef {
  /** `<repo>:<name>` */
  id: string;
  repo: string;
  name: string;
  cmd: string;
  cwd: string;
  /** the file it was read from; "" = what everybody uses in this language */
  from: string;
}
export interface TaskStatus {
  key: string;
  project_id: string;
  env: string;
  id: string;
  name: string;
  cmd: string;
  state: "running" | "done" | "failed" | "stopped";
  exit_code: number | null;
  started_at_ms: number;
  ended_at_ms: number | null;
  from_seq: number;
}

export interface RepoInspection {
  name: string;
  path: string;
  worktrees: Worktree[];
  /** "kovra" (.kovra.yaml), "unknown", or the preset id of the first service */
  kind: string;
  services: Record<string, ServiceDef>;
  /** service name -> matched preset; services without an entry were not matched to a preset */
  matched: Record<string, LauncherMatch>;
}

export type PortControl = { kind: "env"; name: string } | { kind: "arg" } | { kind: "none" };

export interface ServiceOptions {
  scripts: string[];
  profiles: string[];
  port_control: PortControl;
  can_change_port: boolean;
  default_port: number | null;
  category: LauncherCategory | null;
  single: SingleReason | null;
  single_basis: string | null;
}

export interface RepoChoice {
  repo: string;
  selectable: boolean;
  /** "只能运行一份：<basis>" when every service of the repository is single-instance (it can be ticked, but its services run in one place at a time) */
  reason: string | null;
  single: SingleReason | null;
  basis: string | null;
  selected: boolean;
  base: string;
  branches: string[];
}

export interface NewEnvForm {
  repos: RepoChoice[];
  dir_pattern: string;
  branch_pattern: string;
}

export interface NewEnvRepo {
  repo: string;
  base?: string;
  /** name of the new branch, instead of the project's rule */
  branch?: string;
  /** name of the worktree directory next to the repository */
  dir?: string;
}

/** Where a branch is checked out. */
export interface BranchUsedIn {
  path: string;
  /** "主目录" or the worktree directory name */
  label: string;
  is_main_dir: boolean;
}

export interface BranchItem {
  /** "feature/x", or "origin/feature/x" for a remote branch */
  name: string;
  remote: boolean;
  /** the local branch the switch ends up on */
  local_name: string;
  /** the branch this directory is on now */
  current: boolean;
  /** checked out in another directory: cannot be switched to here */
  used_in: BranchUsedIn | null;
}

export interface BranchList {
  worktree: string;
  current: string | null;
  detached: boolean;
  branches: BranchItem[];
}

export interface SwitchPreflight {
  /** `git status --porcelain` lines */
  dirty: string[];
  /** repo/service running in the directory: stopped and started again by the switch */
  running: string[];
}

export interface SwitchRequest {
  branch: string;
  remote?: boolean;
  create?: boolean;
  base?: string;
}

export interface SwitchResult {
  branch: string;
  changed: boolean;
  restarted: string[];
}

/** Local configuration files of one repository (missing in a worktree, copied, or matched in the main directory). */
export interface RepoFiles {
  repo: string;
  worktree: string | null;
  files: string[];
}

/** A file the 补齐 dialog offers: in the main directory, git-ignored, missing in the worktree. */
export interface LocalCandidate {
  path: string;
  size: number;
  /** the project's copy list names it: ticked from the start */
  suggested: boolean;
}

export interface RepoCandidates {
  repo: string;
  worktree: string;
  files: LocalCandidate[];
}

export type CloseChoice = "stop_and_exit" | "minimize_to_tray";

/** 设置 → 关于 / 数据 (app_info). */
export interface AppInfo {
  version: string;
  /** the dev app: starting at login then registers this build */
  debug_build: boolean;
  exe: string;
  data_dir: string;
  projects_dir: string;
  logs_dir: string;
  settings_file: string;
  os: string;
  webview: string | null;
}

/** cli_info: the `kovra` command line and the local API (设置 → AI 工具). */
export interface CliInfo {
  /** the installed `kovra`; null in a dev build and on macOS for now */
  path: string | null;
  /** its folder is in the user's PATH, so a new terminal finds `kovra` */
  on_path: boolean;
  /** the local API's port while it runs */
  api_port: number | null;
}

/** check_update: this version and, when there is one, the newer one. */
export interface UpdateInfo {
  version: string;
  date: string | null;
  notes: string;
}
export interface UpdateCheck {
  current: string;
  available: UpdateInfo | null;
}

/** Starting at login (the Run key of the current user). */
export interface Autostart {
  supported: boolean;
  enabled: boolean;
  /** starts hidden in the tray */
  hidden: boolean;
  /** the entry points at another copy of Kovra */
  other_exe: string | null;
}

export interface Tools {
  vscode: boolean;
  /** `wt` (Windows Terminal) or `powershell` */
  terminal: string;
}

export interface OpenEnvEvent {
  project_id: string;
  env_id: string;
}

export interface ShellInfo {
  id: "pwsh" | "powershell" | "cmd" | "git-bash";
  name: string;
  path: string;
}

export interface ShellList {
  shells: ShellInfo[];
  default: string | null;
  /** the build number of Windows (what the terminals have to know about ConPTY); null elsewhere */
  windows_build?: number | null;
}

export interface TermInfo {
  id: string;
  shell: string;
  shell_name: string;
  pid: number | null;
  cwd: string;
  cols: number;
  rows: number;
  exited: boolean;
  /** the service whose shell this is; null = a terminal the user opened */
  owner: string | null;
}

export interface TermOutputEvent {
  id: string;
  data: string;
  /** where this chunk ends in everything the terminal ever printed (UTF-16 units) */
  end: number;
}

/** What a terminal printed so far and where that ends. */
export interface TermSnapshot {
  data: string;
  end: number;
}

/** The terminal of a service. */
export interface ServiceTerm {
  id: string;
  shell: string;
  shell_name: string;
  cols: number;
  rows: number;
  created: boolean;
}

export interface TermExitEvent {
  id: string;
  code: number | null;
}

// ---- git graph ----

export interface GitCommit {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  /** author time, Unix seconds */
  time: number;
  subject: string;
}

export interface GitRef {
  name: string;
  kind: "local" | "remote" | "tag";
  /** the commit it points at */
  target: string;
}

export interface GitLogPage {
  commits: GitCommit[];
  refs: GitRef[];
  head: string | null;
  head_branch: string | null;
  detached: boolean;
  more: boolean;
  empty: boolean;
}

export interface GitFile {
  status: string;
  path: string;
  from: string | null;
  added: number | null;
  removed: number | null;
}

export interface GitCommitDetail {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  time: number;
  message: string;
  files: GitFile[];
  total_files: number;
  truncated: boolean;
}

// ---- the Git page ----

export type GitChangeKind = "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted" | "ignored";

export interface GitStatusEntry {
  path: string;
  /** old path of a rename */
  from: string | null;
  /** index column, then worktree column (`.` = unchanged) */
  index: string;
  worktree: string;
  kind: GitChangeKind;
  mode_head: string;
  mode_wt: string;
  /** similarity of a rename, percent */
  score: number | null;
}

export interface GitStatus {
  branch: string | null;
  detached: boolean;
  head: string | null;
  head_subject: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  operation: "merge" | "rebase" | "cherry-pick" | "revert" | "am" | null;
  op_detail?: GitOpDetail | null;
  /** how many stashes the repository has */
  stash_count: number;
  user_name: string | null;
  user_email: string | null;
  entries: GitStatusEntry[];
  truncated: boolean;
}

export interface GitFileDiff {
  path: string;
  from: string | null;
  binary: boolean;
  too_large: boolean;
  note: string | null;
  old_exists: boolean;
  new_exists: boolean;
  old_text: string;
  new_text: string;
  old_size: number;
  new_size: number;
  eol_old: "none" | "lf" | "crlf" | "mixed";
  eol_new: "none" | "lf" | "crlf" | "mixed";
  eol_changed: boolean;
}

export interface GitChangeRef {
  path: string;
  from?: string | null;
  kind: string;
}

export interface GitLastCommit {
  hash: string;
  subject: string;
  message: string;
  author: string;
  time: number;
  pushed: boolean;
}

export interface GitCommitFile {
  path: string;
  from?: string | null;
  /** a unified diff against HEAD: only these hunks are committed */
  patch?: string | null;
}

export interface GitCommitRequest {
  message: string;
  amend: boolean;
  no_verify: boolean;
  push: boolean;
  /** `--signoff` */
  signoff?: boolean;
  files: GitCommitFile[];
}

export interface GitSyncResult {
  ok: boolean;
  cancelled: boolean;
  /** git wanted to ask for a login */
  auth: boolean;
  output: string;
  set_upstream: boolean;
  command: string;
  /** what a fetch changed among the remote branches */
  fetched?: { new: number; updated: number; deleted: number } | null;
}

export interface GitCommitOutcome {
  status: "ok" | "hook_failed";
  hash: string | null;
  subject: string;
  output: string;
  push: GitSyncResult | null;
}

export interface GitUpdateResult {
  sync: GitSyncResult;
  restarted: string[];
}

export interface GitDiscardResult {
  count: number;
  restarted: string[];
}

export interface GitConsoleEntry {
  id: number;
  at: number;
  dir: string;
  command: string;
  millis: number;
  code: number | null;
  output: string;
  read_only: boolean;
  cancelled: boolean;
}

// ---- the Git page: branches, merge / rebase, update, push, compare ----

export interface GitUsedIn {
  path: string;
  label: string;
}

export interface GitLocalBranch {
  name: string;
  sha: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  gone: boolean;
  current: boolean;
  used_in: GitUsedIn | null;
  subject: string;
  author: string;
  /** Unix seconds */
  time: number;
}

export interface GitRemoteBranch {
  /** `origin/feature/x` */
  name: string;
  remote: string;
  /** `feature/x` */
  short: string;
  sha: string;
  subject: string;
  author: string;
  time: number;
  /** the local branch of the same name */
  local: string | null;
}

export interface GitBranches {
  current: string | null;
  detached: boolean;
  head: string | null;
  head_subject: string | null;
  recent: string[];
  local: GitLocalBranch[];
  remote: GitRemoteBranch[];
  remotes: string[];
}

export interface GitNameCheck {
  valid: boolean;
  error: string | null;
  exists: boolean;
  used_in: GitUsedIn | null;
}

export interface GitRevInfo {
  ok: boolean;
  error: string | null;
  hash: string | null;
  subject: string | null;
  kind: "branch" | "remote" | "tag" | "commit" | null;
}

export type GitCheckoutStrategy = "normal" | "smart" | "force";

export interface GitCheckoutRequest {
  target: string;
  kind: "local" | "remote" | "ref" | "create";
  base?: string | null;
  overwrite?: boolean;
  checkout?: boolean;
  strategy?: GitCheckoutStrategy;
}

export interface GitCheckoutOutcome {
  status: "ok" | "would_overwrite";
  branch: string | null;
  detached: boolean;
  unchanged: boolean;
  files: string[];
  output: string;
  stashed: boolean;
  stash_conflict: boolean;
  /** the local changes are still in the stash, whatever the reason (`stash_sha` names it) */
  stash_kept?: boolean;
  stash_sha?: string | null;
  ff: { remote_ref: string; behind: number } | null;
}

export interface GitDepHint {
  service: string;
  files: string[];
  install: string | null;
}

/** An outcome with the services that were restarted around it and the dependency hints. */
export interface GitFlow<T> {
  outcome: T;
  restarted: string[];
  /** services that stay stopped until the rebase that waits for the user ends */
  held?: string[];
  deps: GitDepHint[];
}

export interface GitDeleteOutcome {
  status: "ok" | "unmerged";
  sha: string;
  remote: string | null;
  unmerged: number;
  base: string;
}

export type GitUpdateMethod = "merge" | "rebase" | "ff";

export interface GitUpdateOutcome {
  sync: GitSyncResult;
  method: GitUpdateMethod;
  stashed: boolean;
  stash_conflict: boolean;
  conflicts: boolean;
  /** the local changes are still in the stash, whatever the reason (`stash_sha` names it) */
  stash_kept: boolean;
  stash_sha?: string | null;
  commits: number;
  files: number;
  up_to_date: boolean;
}

export type GitIntegrateKind = "merge" | "rebase" | "ff" | "checkout_rebase";

export interface GitIntegrateRequest {
  kind: GitIntegrateKind;
  target: string;
  base?: string | null;
  smart?: boolean;
  /** the options of the merge dialog */
  no_ff?: boolean;
  ff_only?: boolean;
  squash?: boolean;
  no_commit?: boolean;
  message?: string | null;
  /** the options of the rebase dialog: `git rebase --onto <target> <upstream>` */
  upstream?: string | null;
  rebase_merges?: boolean;
  keep_empty?: boolean;
}

export interface GitIntegrateOutcome {
  /** `stopped`: a cherry-pick / revert stopped without a conflict (the commit became empty) */
  status: "ok" | "conflict" | "would_overwrite" | "stopped";
  files: string[];
  output: string;
  stashed: boolean;
  stash_conflict: boolean;
  /** the local changes are still in the stash, whatever the reason (`stash_sha` names it) */
  stash_kept: boolean;
  stash_sha?: string | null;
  branch: string | null;
  /** `--squash` / `--no-commit`: the result waits in the worktree for a commit */
  pending_commit?: boolean;
  /** the message git prepared for that commit */
  message?: string | null;
}

export interface GitStopInfo {
  kind: "edit" | "break";
  short: string;
  subject: string;
}

export interface GitContinueOutcome {
  /** `dirty`: a rebase that waits at an `edit` has changes (nothing happened); `stopped`: it went on and stopped again */
  status: "ok" | "conflict" | "unresolved" | "dirty" | "stopped";
  files: string[];
  output: string;
  stop?: GitStopInfo | null;
  /** the rebase is over and the local changes it had set aside could not be put back: they are in the stash (`stash_sha` names it) */
  stash_kept?: boolean;
  stash_sha?: string | null;
  /** putting them back left conflicts in files */
  stash_conflict?: boolean;
}

export interface GitAbortOutcome {
  /** what was given up: `merge`, `rebase`, `cherry-pick`, `revert` or `am` */
  kind: string;
  stash_kept?: boolean;
  stash_sha?: string | null;
  stash_conflict?: boolean;
}

export interface GitOpDetail {
  kind: "merge" | "rebase" | "cherry-pick" | "revert" | "am";
  /** a rebase waiting for the user in the middle (`edit` / `break`) */
  stop?: GitStopInfo | null;
  /** the rebase holds local changes it set aside; git puts them back when it ends */
  autostash?: boolean;
  target: string | null;
  branch: string | null;
  step: number;
  total: number;
  message: string | null;
  /** the commit a rebase / cherry-pick / revert is applying (`abc1234 subject`) */
  applying: string | null;
}

export interface GitPushPreview {
  branch: string;
  upstream: string | null;
  remotes: string[];
  remote: string;
  target: string;
  new_branch: boolean;
  commits: GitCommit[];
  total: number;
  protected: boolean;
  behind: number;
}

export interface GitPushRequest {
  /** the local branch; absent: the current one */
  branch?: string | null;
  remote: string;
  target: string;
  set_upstream?: boolean;
  tags?: boolean;
  force_lease?: boolean;
  /** push only up to this commit of the branch */
  commit?: string | null;
}

export interface GitPushOutcome {
  sync: GitSyncResult;
  rejected: { kind: "behind" | "stale"; behind: number | null } | null;
}

export interface GitCompareResult {
  cur: string;
  x: string;
  /** the commit the files are compared from (where the two branches parted) */
  base?: string | null;
  only_x: GitCommit[];
  count_x: number;
  only_cur: GitCommit[];
  count_cur: number;
  files: GitFile[];
  total_files: number;
  truncated: boolean;
}

export interface GitWorktreeCompare {
  files: GitFile[];
  total_files: number;
  truncated: boolean;
}

// ---- the Git page: what the log does to commits ----

/** What the filters of the log narrow it to (run by `git log` itself). */
export interface GitLogFilter {
  /** refs the commits must be reachable from (`HEAD`, branches, remote branches, tags) */
  branches: string[];
  /** author e-mail addresses */
  authors: string[];
  since: string | null;
  until: string | null;
  paths: string[];
}

export interface GitAuthors {
  /** `user.email`: "我" */
  me: string | null;
  authors: { name: string; email: string; count: number }[];
}

export interface GitCommitFacts {
  hash: string;
  merge: boolean;
  root: boolean;
  on_head: boolean;
  pushed: boolean;
  applied: boolean;
  merge_above: boolean;
  /** commits between it and HEAD */
  above: number;
}

export interface GitLogFacts {
  head: string | null;
  branch: string | null;
  detached: boolean;
  upstream: string | null;
  operation: "merge" | "rebase" | "cherry-pick" | "revert" | "am" | null;
  dirty: boolean;
  items: GitCommitFacts[];
}

export interface GitPickRequest {
  kind: "cherry-pick" | "revert";
  /** in the order they are applied */
  hashes: string[];
  mainline?: number | null;
  smart?: boolean;
}

export type GitResetMode = "soft" | "mixed" | "hard" | "keep";

export interface GitResetPlan {
  cur: string;
  detached: boolean;
  from: string;
  to: string;
  to_full: string;
  subject: string;
  dropped: number;
  dropped_pushed: boolean;
  changed: number;
  untracked: number;
  same: boolean;
}

export interface GitResetRequest {
  target: string;
  mode: GitResetMode;
  expect_head?: string | null;
}

export interface GitResetOutcome {
  from: string;
  to: string;
  mode: GitResetMode;
  output: string;
  dirty_before: boolean;
  dropped: number;
}

export interface GitUndoOutcome {
  hash: string;
  subject: string;
  message: string;
}

export interface GitRewordOutcome {
  hash: string;
  head: string;
  rewritten: number;
}

export interface GitTagCheck {
  valid: boolean;
  error: string | null;
  exists: boolean;
}

export interface GitTagOutcome {
  name: string;
  annotated: boolean;
}

export interface EventMap {
  "git-changed": { path: string };
  "task-status": TaskStatus;
  "git-progress": { op_id: string; line: string };
  "term-output": TermOutputEvent;
  "term-exit": TermExitEvent;
  "open-env": OpenEnvEvent;
  "service-status": ServiceStatusEvent;
  "log-batch": LogBatchEvent;
  "envs-changed": EnvsChangedEvent;
  "close-requested": RunningSummary;
  /** quit was asked for while something is not saved */
  "quit-requested": null;
  "external-changed": { items: ExternalProc[] };
  "update-progress": { downloaded: number; total: number | null };
  "service-auto-restart": AutoRestartEvent;
}

export type CloseBehavior = Settings["close_behavior"];

// ---- the Git page: stashes and conflicts ----

export interface GitStashEntry {
  index: number;
  name: string;
  sha: string;
  base: string;
  index_sha: string | null;
  untracked_sha: string | null;
  time: number;
  branch: string | null;
  message: string;
  /** git's own message (`On main: x`), what `store` needs to bring it back */
  raw: string;
  wip: boolean;
  /** left by one of Kovra's smart operations */
  smart: boolean;
}

export interface GitStashFile extends GitFile {
  group: "tracked" | "index" | "untracked";
}

export interface GitStashFiles {
  entry: GitStashEntry;
  files: GitStashFile[];
  total: number;
  truncated: boolean;
}

export interface GitStashRequest {
  message?: string | null;
  include_untracked: boolean;
  keep_index: boolean;
  /** only these files */
  paths?: string[] | null;
}

export interface GitStashOutcome {
  created: boolean;
  sha: string | null;
  output: string;
}

export interface GitStashApplyRequest {
  sha: string;
  index: boolean;
  pop: boolean;
}

export interface GitStashApplyOutcome {
  status: "ok" | "conflict" | "refused";
  files: string[];
  output: string;
  dropped: boolean;
}

export interface GitStashBranchOutcome {
  status: "ok" | "conflict" | "refused";
  branch: string;
  files: string[];
  output: string;
}

export interface GitStashDropOutcome {
  sha: string;
  raw: string;
  message: string;
}

export type GitConflictKind = "both_modified" | "both_added" | "deleted_by_us" | "deleted_by_them" | "both_deleted" | "added_by_us" | "added_by_them";

export interface GitConflictFile {
  path: string;
  kind: GitConflictKind;
  binary: boolean;
  /** the merge tool can open it */
  mergeable: boolean;
  reason: string | null;
}

export interface GitConflicts {
  files: GitConflictFile[];
  total: number;
  truncated: boolean;
}

export interface GitConflictSides {
  path: string;
  kind: GitConflictKind;
  mergeable: boolean;
  reason: string | null;
  binary: boolean;
  base: string | null;
  ours: string | null;
  theirs: string | null;
  eol: "lf" | "crlf";
  sizes: (number | null)[];
}

export interface GitResolveItem {
  path: string;
  action: "ours" | "theirs" | "content";
  content?: string | null;
}

export interface GitResolveOutcome {
  resolved: string[];
  remaining: string[];
}

// ---- the Git module: files, rebase, tags, remotes ----

export interface GitFileView {
  path: string;
  rev: string | null;
  exists: boolean;
  binary: boolean;
  too_large: boolean;
  note: string | null;
  size: number;
  text: string;
  eol: "none" | "lf" | "crlf" | "mixed";
  lines: number;
}

export interface GitBlameCommit {
  hash: string;
  author: string;
  email: string;
  /** author time, Unix seconds */
  time: number;
  summary: string;
  uncommitted: boolean;
  boundary: boolean;
  filename: string;
  previous: string | null;
  previous_path: string | null;
}

export interface GitBlame {
  /** why nothing was done (a file too large to annotate) */
  refused: string | null;
  commits: GitBlameCommit[];
  /** for every line of the file, the index in `commits` */
  lines: number[];
}

export interface GitFileHistoryEntry {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  time: number;
  subject: string;
  /** `A`, `M`, `D`, `R` (renamed here) or `C` */
  status: string;
  /** the file as it is named in this commit */
  path: string;
  old_path: string | null;
  similarity: number | null;
}

export interface GitFileHistory {
  entries: GitFileHistoryEntry[];
  has_more: boolean;
  dirty: boolean;
  exists: boolean;
}

export interface GitRestoreOutcome {
  file: string;
  hash: string;
  was_dirty: boolean;
  created: boolean;
}

export interface GitRebaseCommit {
  hash: string;
  short: string;
  subject: string;
  message: string;
  author: string;
  email: string;
  time: number;
  pushed: boolean;
}

export interface GitRebasePlan {
  branch: string | null;
  head: string;
  upstream: string | null;
  base: string | null;
  /** from the chosen commit up to HEAD, oldest first */
  commits: GitRebaseCommit[];
  pushed: number;
  dirty: boolean;
  onto?: string | null;
}

export type GitRebaseAction = "pick" | "reword" | "edit" | "squash" | "fixup" | "drop";

export interface GitRebaseItem {
  hash: string;
  action: GitRebaseAction;
  message?: string | null;
}

export interface GitRebaseRequest {
  hash: string;
  expect_head: string;
  items: GitRebaseItem[];
  onto?: string | null;
}

export interface GitRebaseOutcome {
  status: "ok" | "conflict" | "stopped" | "edit";
  stop?: GitStopInfo | null;
  files: string[];
  output: string;
  stashed: boolean;
  stash_conflict: boolean;
  /** the local changes are in the stash (not while the rebase waits: git holds them until it ends); `stash_sha` names it */
  stash_kept?: boolean;
  stash_sha?: string | null;
  branch: string | null;
  orig: string;
  head: string | null;
  before: number;
  after: number;
}

export interface GitTagInfo {
  name: string;
  /** the commit it points to */
  sha: string;
  /** what the tag ref holds (the tag object of an annotated tag) */
  object: string;
  annotated: boolean;
  subject: string;
  time: number;
}

export interface GitTagRemote {
  remote: string;
  has: boolean | null;
  sha: string | null;
  differs: boolean;
  error: string | null;
}

export interface GitTagDeleteOutcome {
  name: string;
  object: string;
  deleted_remote: string[];
  failed_remote: [string, string][];
  cancelled: boolean;
}

export interface GitRemoteInfo {
  name: string;
  url: string;
  push_url: string | null;
  branches: number;
  tracking: string[];
  credentials: boolean;
}

export interface GitRemoteCheck {
  name_error: string | null;
  url_error: string | null;
  credentials: boolean;
}

export interface GitRemoteOutcome {
  name: string;
  output: string;
  credentials: boolean;
  branches: number;
}

// ---- the Git module ----

export interface GitShelfFile {
  path: string;
  from?: string | null;
  status: "modified" | "added" | "deleted" | "renamed";
  binary: boolean;
  partial: boolean;
  added: number | null;
  removed: number | null;
}

export interface GitShelfItem {
  id: string;
  name: string;
  /** ms since 1970 */
  time: number;
  base: string;
  worktree: string;
  files: GitShelfFile[];
}

export interface GitShelfSel {
  path: string;
  from?: string | null;
  kind: "modified" | "added" | "deleted" | "renamed" | "untracked";
  /** only these blocks (a unified diff against HEAD) and what stays */
  patch?: string | null;
  keep?: string | null;
}

export interface GitShelfRestore {
  status: "ok" | "conflict";
  conflicted: string[];
  files: number;
  deleted: boolean;
  output: string;
  undo_id: string | null;
  method: string;
}

export interface GitPatchSel {
  path: string;
  from?: string | null;
  patch?: string | null;
  untracked?: boolean;
}

export interface GitPatchText {
  text: string;
  files: number;
  binary: number;
}

export interface GitPatchFile {
  name: string;
  text: string;
}

export interface GitPatchFileInfo {
  path: string;
  from: string | null;
  kind: "added" | "modified" | "deleted" | "renamed";
  added: number | null;
  removed: number | null;
  binary: boolean;
}

export interface GitPatchCheck {
  files: GitPatchFileInfo[];
  clean: boolean;
  clean_3way: boolean;
  problem: string;
  mbox: boolean;
  subjects: string[];
}

export interface GitPatchApplyRequest {
  text: string;
  three_way: boolean;
  index: boolean;
  as_commits: boolean;
}

export interface GitPatchApplyOutcome {
  status: "ok" | "conflict";
  conflicted: string[];
  output: string;
  files: number;
  commits: number;
  undo_id: string | null;
  method: string;
}

export interface GitChangesOutcome {
  status: "ok" | "conflict";
  applied: number;
  conflicted: string[];
  output: string;
  undo_id: string | null;
  method: string;
}

export interface GitWriteOutcome {
  /** `changed`: the file on the disk is not the one the edit started from, nothing was written */
  status: "ok" | "changed";
}

export interface GitVersionsOutcome {
  restored: number;
  were_dirty: string[];
  undo_id: string | null;
}

export interface GitMessageEntry {
  message: string;
  source: "mine" | "draft";
}
