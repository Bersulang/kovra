import type { StatusFilter } from "./procs";
import type { ReactNode } from "react";
import { create } from "zustand";
import { api, isTauri } from "./api";
import { logStore } from "./logmodel";
import { portHooks, realPorts, tookIt, type Follow } from "./ports";
import * as termhub from "./termhub";
import { samePath, sourceRows } from "./project";
import { aggregateStatus, serviceLabel, shellShort } from "./status";
import { usage } from "./usage";
import { appearedTitle, extKey } from "./external";
import type {
  UnreadableProject,
  CloseChoice,
  Conflict,
  EnvironmentInfo,
  EnvironmentsView,
  ExternalBlock,
  ExternalChoice,
  ExternalProc,
  KillItem,
  Project,
  RepoFiles,
  RunningSummary,
  ServiceInfo,
  ServiceStatusEvent,
  Settings,
  StartEnvResult,
  ShellList,
  SwitchPreflight,
  SwitchRequest,
  TermInfo,
  Tools,
} from "./types";
import { list, sep, t } from "./i18n.ts";

const params = new URLSearchParams(window.location.search);

function lsGet(k: string): string | null {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function lsSet(k: string, v: string) {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* ignore */
  }
}
function lsRemove(k: string) {
  try {
    localStorage.removeItem(k);
  } catch {
    /* ignore */
  }
}
function lsJson<T>(k: string, fallback: T): T {
  const raw = lsGet(k);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

export interface ToastItem {
  id: number;
  text: string;
  /** what git printed: unfolded with 查看输出 */
  output?: string;
  /** `crash`: a service went down (a red dot, the last error line in `detail`); `external`: an external process took a port (a blue ring, `ext` says which) */
  kind: "info" | "error" | "crash" | "external";
  /** a second, quieter line (the last error line of a crash) */
  detail?: string;
  /** a button on the toast ("撤销", "重启") */
  action?: { label: string; fn: () => void };
  /** several buttons (the first one `primary`) */
  actions?: { label: string; fn: () => void; primary?: boolean }[];
  /** the command line and ports of the external process a toast is about */
  ext?: { cmd: string | null; ports: number[] };
  /** how long it stays, ms (default 3 s; errors stay until closed) */
  life?: number;
}

/** The tabs of a service page. */
export type SettingsTab = "general" | "terminal" | "git" | "ai" | "data" | "about";
export type ServiceTab = "logs" | "terminal" | "settings";
export type TermColor = "blue" | "green" | "amber" | "purple" | "red";

/** What a service (key) or an environment is in the middle of; drives the optimistic status and the spinners. */
export type PendingOp = "starting" | "stopping" | "restarting";

export interface ConfirmState {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  /** the button that backs out (default 取消) */
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
  /** the dialog was closed without confirming (Esc, 取消) */
  onCancel?: () => void;
}

/**
 * Work on a page that is not saved yet (`setUnsaved`): whatever leaves the page asks first (`guard`). A page registers its own
 * under a name of its own while it has some, and takes it back when it is saved or gone.
 */
export interface Unsaved {
  /** the question, and what would be lost */
  title: string;
  body: ReactNode;
  /** 放弃修改 was chosen: put the page back to what is saved (it may stay on screen) */
  discard: () => void;
}

/** The names the editors of the Git page register their unsaved work under. */
export const UNSAVED_MERGE = "git-merge";
export const UNSAVED_DIFF = "git-diff";

export interface PromptState {
  title: string;
  label: string;
  value: string;
  confirmLabel: string;
  onSubmit: (value: string) => string | null | Promise<string | null>;
}

/** What the external processes page does when it opens: unfold a process, search for something. */
export interface ExtRequest {
  /** `extKey` of the process to unfold */
  expand?: string;
  query?: string;
}

/** "N services cannot start: external processes hold their ports" (全部启动). */
export interface ExtConflictAsk {
  env: string;
  blocks: ExternalBlock[];
  restart: boolean;
}

/** What ending processes came to: how many ended, and what did not (with the reason). */
export interface EndReport {
  ended: number;
  failed: KillItem[];
}

/** The directory a branch switch is about. */
export interface SwitchTarget {
  env: string;
  repo: string;
  worktree: string;
}

/** "Switching will restart services / there are uncommitted changes": asked before anything happens. */
export interface SwitchAsk {
  target: SwitchTarget;
  req: SwitchRequest;
  pre: SwitchPreflight;
}

/** git (or the checks before it) refused: shown as it is. */
export interface SwitchFail {
  target: SwitchTarget;
  branch: string;
  message: string;
}

/** The environment's own worktrees lack local configuration files the main directories have. */
export interface MissingAsk {
  env: string;
  /** limit copying to one repository (starting a single service) */
  repo: string | null;
  items: RepoFiles[];
  go: () => Promise<unknown>;
}

/** A terminal the user opened under a service (a tab of its page): what the backend says, plus what the window knows. */
export interface TermItem {
  info: TermInfo;
  /** the name of its shell ("pwsh"); the tab adds a number to the second one of the same name (`termTitles`) */
  base: string;
  project: string;
  env: string;
  /** key of the service it belongs to */
  service: string;
}

/** The tabs of the Git page. */
export type GitTab = "commit" | "log" | "stash" | `cmp:${string}` | `view:${string}`;

/** What the Git page shows: a tab, and the repository with the directory it reads (a worktree, or the main directory). */
export interface GitTarget {
  tab: GitTab;
  repo: string;
  path: string;
}

/** Target for the port-conflict dialog: a service key, optionally pre-selecting an action. */
export type PortFixTarget = string | { key: string; choice?: "kill" | "port" };

const isActiveStatus = (st: string) => st === "starting" || st === "running";

const normPath = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

interface State {
  ready: boolean;
  fatal: string | null;
  projects: Project[];
  /** projects whose file cannot be read right now (one that was open before is still in `projects`, as it was) */
  unreadable: UnreadableProject[];
  projectId: string | null;
  view: EnvironmentsView | null;
  selectedEnv: string | null;
  settings: Settings | null;
  toasts: ToastItem[];
  /** service key (or `env:<id>` for a whole environment) -> what it is doing right now */
  pending: Record<string, PendingOp>;
  /** what this machine can open folders with (VS Code, terminal) */
  tools: Tools | null;
  /** the sidebar is folded away (Ctrl+B) */
  sidebarHidden: boolean;
  /** the width the user dragged the sidebar to (null = the default: 240 px, 188 px in a narrow window) */
  sidebarWidth: number | null;
  /** the folded sidebar floats over the page while the pointer is on the left edge or the 侧栏 button */
  sidebarPeek: boolean;
  /** what each environment's main area shows: `s:<service key>`, or nothing = the overview (remembered) */
  sel: Record<string, string>;
  /** the one environment whose services the sidebar lists */
  expandedEnv: string | null;
  /** the process table shows only this environment (null = all of them) */
  envFilter: string | null;
  /** the status strip of the process table */
  statusFilter: StatusFilter;
  /** groups by environment, or one flat table */
  groupBy: "env" | "none";
  /** environment groups folded in the table (a missing entry = the default for the group) */
  collapsed: Record<string, boolean>;
  /** the main area shows the merged log page */
  logsPage: boolean;
  /** All projects are looked at (nothing of the open one is on screen). */
  home: boolean;
  /** the port-conflict dialog of a process (service key, or key + preferred initial choice) */
  portFix: PortFixTarget | null;
  setPortFix: (target: PortFixTarget | null) => void;
  setEnvFilter: (id: string | null) => void;
  /** Ctrl+1..9 and the sidebar: filter to this environment, the same again clears the filter. */
  toggleEnvFilter: (id: string) => void;
  setStatusFilter: (f: StatusFilter) => void;
  setGroupBy: (g: "env" | "none") => void;
  setCollapsed: (env: string, v: boolean) => void;
  openLogs: (mode?: "history") => void;
  /** the logs page starts with what is on disk */
  logsMode: "history" | null;
  /** the open tab of each service page */
  tabs: Record<string, ServiceTab>;
  /** service key -> the terminal its page shows: the id of an extra terminal, absent = the service's own */
  termTab: Record<string, string>;
  /** terminal tab key (`own:<svcKey>` or extra terminal id) -> user-chosen custom label */
  termLabels: Record<string, string>;
  /** terminal tab key (`own:<svcKey>` or extra terminal id) -> user-chosen color dot */
  termColors: Record<string, TermColor>;
  setTermLabel: (key: string, label: string) => void;
  setTermColor: (key: string, color: TermColor | null) => void;
  /** what leaving the page on screen would lose, by who registered it (`service-settings`, ...): empty = nothing */
  unsaved: Record<string, Unsaved>;
  /** the settings tab is opened with the 高级 part unfolded */
  settingsAdv: boolean;
  paletteOpen: boolean;
  /** a repository whose branch drop-down should open (the command palette asks for it; the drop-down in the page answers) */
  branchRequest: string | null;
  /** the terminals the user opened (they live while the app runs) */
  terms: TermItem[];
  /** service key -> id of its terminal (known from the status events, and from asking for it) */
  svcTerms: Record<string, string>;
  /** terminal id -> name of its shell ("Windows PowerShell") */
  shellNames: Record<string, string>;
  /** the shell id of a service's own terminal (its tab is named after it, like the extra ones) */
  shellIds: Record<string, string>;
  shells: ShellList | null;
  /** environment id whose repository directories are being adjusted */
  adjustRepos: string | null;
  addProject: boolean;
  newEnv: boolean;
  /** the "添加服务" dialog */
  addService: boolean;
  projectSettings: boolean;
  deleteEnv: string | null;
  settingsOpen: boolean;
  /** the section the settings open on (通用 by default) */
  settingsTab: SettingsTab;
  closeConfirm: RunningSummary | null;
  conflict: { env: string; conflicts: Conflict[]; restart: boolean } | null;
  /** the processes Kovra did not start that belong to a project (all projects), as of the last scan */
  external: ExternalProc[];
  /** the main area shows the external processes page */
  externalPage: boolean;
  extRequest: ExtRequest | null;
  /** service key -> the external process that kept it from starting (the page shows 「端口 … 被外部进程占用，没有启动」) */
  blocked: Record<string, ExternalBlock>;
  /** the question about ending several processes together */
  extBatch: ExternalProc[] | null;
  extConflict: ExtConflictAsk | null;
  confirm: ConfirmState | null;
  prompt: PromptState | null;
  /** directories (normalised) whose branch Kovra is switching at the moment */
  switching: Record<string, boolean>;
  switchAsk: SwitchAsk | null;
  switchFail: SwitchFail | null;
  /** the "新建分支" dialog */
  newBranch: SwitchTarget | null;
  missingAsk: MissingAsk | null;
  /** the Git page is in the main area: its tab, repository and directory */
  gitPage: GitTarget | null;
  /** where the page was last, per project: opening it again (sidebar, Alt+0) goes back there */
  gitLast: Record<string, { repo: string; path: string }>;
  /** bumped whenever local configuration files were copied, so that what shows "missing" looks again */
  localFilesVersion: number;

  init: () => Promise<void>;
  reloadProjects: () => Promise<void>;
  /** Open a project; asks first when something is not saved. Resolves with whether it was opened. */
  selectProject: (id: string) => Promise<boolean>;
  /** Show an environment the way it was left (the overview the first time). */
  selectEnv: (id: string) => void;
  /** Show an environment's overview. */
  openEnv: (id: string) => void;
  refresh: () => Promise<void>;
  /** What the main area of the open environment shows: a service (`s:<key>`), or "" for the overview. */
  select: (what: string) => void;
  /** Open a service page of the open environment, on a tab. */
  openService: (key: string, tab?: ServiceTab, advanced?: boolean) => void;
  setTab: (key: string, tab: ServiceTab) => void;
  /** Show a copy (the main directory or a worktree) of any project. */
  openCopy: (project: string, env: string) => Promise<void>;
  /** The list of a project's worktrees is shown, instead of one copy. */
  trees: boolean;
  openTrees: (project: string) => Promise<void>;
  /** Go to a service of any project. */
  peek: (key: string, tab?: ServiceTab) => Promise<void>;
  /** The service that is shown in a copy: its own, or one of the main directory that it uses. */
  pick: (env: string, key: string, tab?: ServiceTab) => void;
  /** Run something that is about the project of `key`, opening it behind the page on screen when another one is open. */
  withProject: (key: string, go: () => void) => Promise<void>;
  /** Show the service's own terminal ("") or one of its extra terminals on its page. */
  showTerm: (key: string, id: string) => void;
  setUnsaved: (who: string, work: Unsaved | null) => void;
  /** Leave the page on screen: run `go` now, or after 「放弃修改」 when something on it is not saved (`stay`: the user went on editing). */
  guard: (go: () => void, stay?: () => void) => void;
  setExpanded: (id: string | null) => void;
  setSidebarHidden: (v: boolean) => void;
  setSidebarWidth: (v: number | null) => void;
  setSidebarPeek: (v: boolean) => void;
  setPaletteOpen: (v: boolean) => void;
  setBranchRequest: (repo: string | null) => void;
  setAdjustRepos: (env: string | null) => void;
  /** Open an extra terminal under a service (its directory, its variables) and show it. */
  openTerminal: (serviceKey: string, shell?: string | null) => Promise<void>;
  closeTerminal: (id: string) => Promise<void>;
  notify: (text: string, kind?: ToastItem["kind"], action?: ToastItem["action"], extra?: Pick<ToastItem, "detail" | "life" | "actions" | "ext" | "output">) => void;
  dismissToast: (id: number) => void;
  /** open directories in the file manager / VS Code / a terminal */
  openIn: (kind: "explorer" | "vscode" | "terminal", paths: string[]) => Promise<void>;

  setAddProject: (v: boolean) => void;
  setNewEnv: (v: boolean) => void;
  goHome: () => void;
  /** Close what covers the open project (a service, Git, the logs …). */
  goProject: () => void;
  /** Start / stop the main directory of any project, also one that is not open. */
  startProject: (id: string) => Promise<void>;
  stopProject: (id: string) => Promise<void>;
  setAddService: (v: boolean) => void;
  setProjectSettings: (v: boolean) => void;
  setDeleteEnv: (id: string | null) => void;
  /** open (on a section; 通用 when none is named) or close the settings */
  setSettingsOpen: (v: boolean, tab?: SettingsTab) => void;
  askConfirm: (c: ConfirmState | null) => void;
  askPrompt: (p: PromptState | null) => void;
  answerClose: (choice: CloseChoice, remember: boolean) => Promise<void>;
  dismissClose: () => void;
  updateSettings: (patch: Partial<Settings>) => Promise<string | null>;

  startEnv: (env: string) => Promise<void>;
  confirmConflict: () => Promise<void>;
  dismissConflict: () => void;
  confirmExtConflict: (choice: ExternalChoice) => Promise<void>;
  dismissExtConflict: () => void;
  /** Show the external processes page (optionally unfolded on a process, or searching for something). */
  openExternal: (req?: ExtRequest) => void;
  setExtRequest: (r: ExtRequest | null) => void;
  setExtBatch: (p: ExternalProc[] | null) => void;
  applyExternal: (items: ExternalProc[], quiet?: boolean) => void;
  /** Scan now. */
  refreshExternal: () => Promise<void>;
  /** End process trees. Toasts "已结束 n 个进程" unless something failed (then the report says what). */
  endExternal: (targets: { pid: number; created_at: number; name: string }[]) => Promise<EndReport>;
  /** End the external process of a service and start the service in Kovra's terminal. */
  takeOver: (key: string, p: { pid: number; created_at: number }, how?: "take" | "kill") => Promise<void>;
  stopEnv: (env: string) => Promise<void>;
  restartEnv: (env: string) => Promise<void>;
  startService: (key: string) => Promise<void>;
  stopService: (key: string) => Promise<void>;
  restartService: (key: string) => Promise<void>;
  /** Restart a crashed service, then start the services it was blocking. */
  restartCrashed: (key: string, blocked: string[]) => Promise<void>;
  clearLogs: (keys: string[]) => Promise<void>;
  /** The terminal of a service: its shell is created when it has none (so what is selected is a prompt). */
  ensureServiceTerm: (key: string) => Promise<string | null>;
  /** Back to the command Kovra assembles. */
  resetCommand: (key: string) => Promise<void>;
  /** The current command becomes the service's fixed start command (written to the project file). */
  pinCommand: (key: string) => Promise<void>;
  hideEnv: (env: string) => Promise<void>;
  /**
   * Choose the port of a service in `env` (`null`: back to the automatic one), optionally restarting the service when it runs.
   * Resolves with the backend's error text, or null when it was saved.
   */
  setServicePort: (env: string, s: ServiceInfo, port: number | null, restart: boolean) => Promise<string | null>;

  /** Switch a directory to another branch (asks first when something would be disturbed). Resolves with an error text only when `inline`. */
  switchBranch: (target: SwitchTarget, req: SwitchRequest, inline?: boolean) => Promise<string | null>;
  confirmSwitch: () => Promise<void>;
  dismissSwitch: () => void;
  dismissSwitchFail: () => void;
  setNewBranch: (target: SwitchTarget | null) => void;
  /**
   * Show the Git page on a tab. Without a repository it goes to where it was last, else to the open environment's first repository;
   * `path` is the directory to read (default: the repository's own directory). A path alone (the actions of notifications) goes to that
   * worktree, whatever project is open by now. `then` runs when the page is there (not when unsaved work keeps the user where they are).
   */
  openGit: (tab: GitTab, repo?: string, path?: string, then?: () => void) => void;
  /** Another repository or worktree on the Git page. */
  setGitTarget: (repo: string, path: string) => void;
  setGitTab: (tab: GitTab, then?: () => void) => void;
  confirmMissing: (copy: boolean) => Promise<void>;
  dismissMissing: () => void;
  /** Copy the local files an environment's worktrees lack. */
  fillLocalFiles: (env: string, repo?: string) => Promise<RepoFiles[]>;
}

let toastId = 0;
let subscribed = false;
/** `extKey`s of the external processes that were announced (or were there at the start): each is news once. */
const announced = new Set<string>();

function envKeys(env: EnvironmentInfo | undefined): string[] {
  return env ? env.services.map((s) => s.key) : [];
}

async function syncLogs(env: EnvironmentInfo | undefined) {
  const keys = envKeys(env);
  await Promise.all(
    keys
      .filter((k) => !logStore.isLoaded(k))
      .map(async (k) => {
        try {
          logStore.load(k, await api.getLogs(k));
        } catch {
          /* no logs yet */
        }
      }),
  );
}

/**
 * What an environment's main area shows: what it showed last (kept in memory and in localStorage) while that still exists, else
 * the overview (also the first time).
 */
function ensureSelection(env: EnvironmentInfo) {
  const st = useStore.getState();
  const pid = st.projectId;
  const valid = (w: string | undefined | null) => !!w && w.startsWith("s:") && [...env.services, ...(st.view?.environments.flatMap((e) => e.services) ?? [])].some((s) => s.key === w.slice(2));
  const have = st.sel[env.id];
  if (valid(have)) return;
  // the home page is the process table: a service page that was open before the restart is not brought back
  void pid;
  const pick = "";
  if (have !== pick) useStore.setState({ sel: { ...st.sel, [env.id]: pick } });
}


/** A status event updates the row that shows the process. */
export function patchView(view: EnvironmentsView, ev: ServiceStatusEvent): EnvironmentsView {
  const { key, ...rt } = ev;
  // a row that an external process runs stays "external" through events that say nothing is running in Kovra (the shell was created, ...)
  const patch = (s: ServiceInfo): ServiceInfo => (s.key === key ? { ...s, ...rt, listening_elsewhere: rt.listening_elsewhere, status: s.status === "external" && !isActiveStatus(rt.status) ? "external" : rt.status } : s);
  const environments = view.environments.map((e) => {
    if (!e.services.some((s) => s.key === key)) return e;
    const services = e.services.map(patch);
    return { ...e, services, status: aggregateStatus(services) };
  });
  return realPorts({ ...view, environments });
}

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

/** What a read that repeats in the background fails with at the moment, by what is read. */
const failing = new Map<string, string>();

/** The terminals of services that are being asked for: a second request waits for the first one instead of opening another shell. */
const ensuring = new Map<string, Promise<string | null>>();

/**
 * A program answers on another port than the one it was given (it is written into it, or its configuration says so): that port becomes the
 * service's own. What cannot be saved (another worktree has the same one) is only shown.
 */
async function followPort({ key, asked, port, sure }: Follow) {
  const [pid, env, short] = key.split("::");
  const [repo, service] = short.split("/");
  const st = useStore.getState;
  const defOf = () => st().projects.find((p) => p.id === pid)?.repos.find((r) => r.name === repo)?.services[service];
  // (one that opens its helpers first may open the port it was given a moment later)
  if (!sure && defOf()?.change_port !== false) {
    await new Promise((r) => setTimeout(r, 4000));
    if (await api.lookupPort(asked).catch(() => null)) {
      tookIt(key);
      return st().refresh();
    }
  }
  const def = defOf();
  if (!def) return;
  const all = st().view?.environments.find((e) => e.id === env)?.services ?? [];
  const row = all.find((s) => s.key === key);
  try {
    if (env === "main" || def.change_port === false) {
      await api.saveService(pid, repo, service, { ...def, port });
      if (row?.port_source === "user") await api.setServicePort(pid, env, short, null);
    } else await api.setServicePort(pid, env, short, port);
    await st().reloadProjects();
    if (pid === st().projectId) await st().refresh();
  } catch {
    /* it is shown all the same */
  }
  st().notify(t("{name} 实际在端口 {port} 上，已经按它显示", { name: row ? serviceLabel(row, all) : service, port }));
}
portHooks.follow = (f) => void followPort(f);
portHooks.said = (key, port) => {
  const from = logStore.runStart(key);
  const re = new RegExp(`(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1?\\]|\\bport)\\W{1,3}${port}\\b`, "i");
  return logStore.lines(key).some((l) => l.seq >= from && re.test(l.text));
};

/** The element that had the focus when the command palette opened; it gets the focus back when the palette closes. */
let paletteReturn: HTMLElement | null = null;
export const takePaletteReturn = () => {
  const el = paletteReturn;
  paletteReturn = null;
  return el;
};

export const useStore = create<State>((set, get) => {
  const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
    try {
      await fn();
      return true;
    } catch (e) {
      get().notify(msg(e), "error");
      return false;
    }
  };

  /** A read in the background failed: the same message is shown once, until the read works again or fails with another one. */
  const readFailed = (what: string, e: unknown) => {
    const text = msg(e);
    const known = [...failing.values()].includes(text);
    failing.set(what, text);
    if (!known) get().notify(text, "error");
  };

  /** Leave the page on screen, unless `stays` says that it is still the one shown afterwards (nothing is lost then, nothing is asked). */
  const leave = (stays: boolean, go: () => void) => (stays ? go() : get().guard(go));
  const mayLeave = () => new Promise<boolean>((done) => get().guard(() => done(true), () => done(false)));
  const onServicePages = () => !get().gitPage && !get().logsPage && !get().externalPage;
  /** What the main area shows of the open environment: `s:<service key>`, or "" (also while another page covers it). */
  const shownPage = () => {
    const { selectedEnv, sel } = get();
    return selectedEnv && onServicePages() ? (sel[selectedEnv] ?? "") : "";
  };

  /** The worktrees the Git page has shown, with their project and repository: a notification can be about any of them. */
  const gitPlaces = new Map<string, { projectId: string; repo: string }>();
  /** The project and repository `path` belongs to: in the open project, as the Git page knew it, or the directory of a repository of another one. */
  const gitPlace = (path: string): { projectId: string; repo: string } | null => {
    const { projectId, projects, view } = get();
    const has = (at: { projectId: string; repo: string }) => projects.some((p) => p.id === at.projectId && p.repos.some((r) => r.name === at.repo));
    const known = [...gitPlaces].filter(([p, at]) => samePath(p, path) && has(at)).map(([, at]) => at);
    const row = (view?.environments ?? []).flatMap((e) => sourceRows(e)).find((r) => r.path && samePath(r.path, path));
    if (projectId && row) return { projectId, repo: row.repo };
    const own = projects.flatMap((p) => p.repos.filter((r) => samePath(r.path, path)).map((r) => ({ projectId: p.id, repo: r.name })));
    const all = [...known, ...own];
    return all.find((at) => at.projectId === projectId) ?? all[0] ?? null;
  };
  /** Where `openGit` goes in the open project. */
  const gitTarget = (repo?: string, path?: string): { repo: string; path: string } | null => {
    const { projectId, projects, gitPage, gitLast, view, selectedEnv } = get();
    const project = projects.find((p) => p.id === projectId);
    if (!project || !projectId) return null;
    let want: { repo: string; path: string } | undefined = repo ? { repo, path: path ?? "" } : (gitPage ?? gitLast[projectId]);
    // (the repository it was on may have left the project meanwhile)
    if (!repo && want && !project.repos.some((x) => x.name === want!.repo)) want = undefined;
    if (!want) {
      const env = view?.environments.find((e) => e.id === selectedEnv);
      const row = env ? sourceRows(env).find((r) => r.kind !== "absent" && r.path) : undefined;
      want = row ? { repo: row.repo, path: row.path ?? "" } : { repo: project.repos[0]?.name ?? "", path: "" };
    }
    const r = project.repos.find((x) => x.name === want!.repo);
    return r ? { repo: r.name, path: want.path || r.path } : null;
  };
  /** Go to a tab of a worktree on the Git page. The tab that is shown stays as it is, only the merge tool (it covers the page) is left for it. */
  const leaveGit = (tab: GitTab, path: string, go: () => void) => {
    const { gitPage, unsaved } = get();
    leave(!!gitPage && gitPage.tab === tab && samePath(gitPage.path, path) && !unsaved[UNSAVED_MERGE], go);
  };

  /** Show a project from scratch (whatever was on screen is gone: `selectProject` asks about unsaved work). */
  const openProject = async (id: string, home = false) => {
    const switching = get().projectId != null;
    lsSet("kovra.project", id);
    set((st) => ({
      projectId: id,
      view: null,
      selectedEnv: null,
      expandedEnv: null,
      envFilter: switching ? null : st.envFilter,
      adjustRepos: null,
      deleteEnv: null,
      portFix: null,
      unsaved: {},
      gitPage: null,
      logsPage: false,
      externalPage: false,
      trees: false,
      home,
    }));
    await get().refresh();
  };

  const mark = (keys: string[], op: PendingOp | null) =>
    set((st) => {
      const p = { ...st.pending };
      for (const k of keys) {
        if (op) p[k] = op;
        else delete p[k];
      }
      return { pending: p };
    });

  /** Run `go` with the keys shown as busy (optimistic "启动中" / "停止中" / "重启中", spinner, no second click). */
  const busy = async (keys: string[], op: PendingOp, go: () => Promise<unknown>): Promise<boolean> => {
    mark(keys, op);
    try {
      return await run(go);
    } finally {
      mark(keys, null);
    }
  };

  const envName = (id: string) => get().view?.environments.find((e) => e.id === id)?.name ?? id;
  const allRows = () => get().view?.environments.flatMap((e) => e.services.map((s) => ({ s, all: e.services }))) ?? [];
  const keysOfEnv = (id: string) => get().view?.environments.find((e) => e.id === id)?.services.map((s) => s.key) ?? [];
  const nameOfKey = (key: string) => {
    const hit = allRows().find((r) => r.s.key === key);
    return hit ? serviceLabel(hit.s, hit.all) : (key.split("::")[2] ?? key);
  };

  /** A toast once every one of `keys` runs (not when one crashes: the banner says that). A restart has to pass through "not running" first. */
  const toastWhenRunning = (keys: string[], text: string, restart: boolean) => {
    let seen = !restart;
    let finished = false;
    let unsub: () => void = () => undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      finished = true;
      unsub();
      if (timer) clearTimeout(timer);
    };
    const check = () => {
      if (finished) return;
      const rows = keys.map((k) => allRows().find((r) => r.s.key === k)?.s);
      if (rows.some((r) => r?.status === "crashed")) return stop();
      if (rows.some((r) => r && r.status !== "running")) seen = true;
      if (seen && rows.length && rows.every((r) => r?.status === "running")) {
        stop();
        // (the picture of the project says it by itself)
        if (get().home || document.hidden) get().notify(text);
      }
    };
    unsub = useStore.subscribe(check);
    timer = setTimeout(() => !finished && stop(), 120_000);
    check();
  };

  /** Before starting something of a non-main environment: its worktrees may lack local configuration files. */
  const withLocalFiles = async (env: string, repo: string | null, go: () => Promise<unknown>, shown: string[] = [], op: PendingOp = "starting") => {
    const pid = get().projectId;
    const e = get().view?.environments.find((x) => x.id === env);
    if (!pid || !e || e.is_main) {
      await go();
      return;
    }
    // the look at the files takes a moment: the click is answered at once
    mark(shown, op);
    let items: RepoFiles[] = [];
    try {
      items = await api.missingLocalFiles(pid, env);
    } catch {
      /* cannot tell: start anyway */
    }
    if (repo) items = items.filter((i) => i.repo === repo);
    if (items.length) {
      mark(shown, null);
      set({ missingAsk: { env, repo, items, go } });
    } else await go();
  };

  const runSwitch = async (target: SwitchTarget, req: SwitchRequest, inline: boolean): Promise<string | null> => {
    const pid = get().projectId!;
    const key = normPath(target.worktree);
    set({ switching: { ...get().switching, [key]: true } });
    try {
      const r = await api.switchBranch(pid, target.repo, target.worktree, req);
      await get().refresh();
      get().notify(
        !r.changed
          ? t("{repo} 已经在 {branch} 上", { repo: target.repo, branch: r.branch })
          : t("{repo} 已切换到 {branch}{p2}", { repo: target.repo, branch: r.branch, p2: r.restarted.length ? t("，已重启 {p0}", { p0: r.restarted.join(sep()) }) : "" }),
      );
      return null;
    } catch (e) {
      await get().refresh();
      if (inline) return msg(e);
      set({ switchFail: { target, branch: req.branch, message: msg(e) } });
      return null;
    } finally {
      const { [key]: _gone, ...rest } = get().switching;
      void _gone;
      set({ switching: rest });
    }
  };

  /**
   * A service went down: a light toast with the last error line and a 重启 button, unless its page is the one on screen. The
   * message waits a moment so that the exit and the last lines of the terminal have arrived.
   */
  const announceCrash = (key: string) => {
    const pid = get().projectId;
    if (!pid || !key.startsWith(`${pid}::`)) return;
    setTimeout(() => {
      const st = get();
      const hit = allRows().find((r) => r.s.key === key);
      if (!hit || hit.s.status !== "crashed") return;
      // (a page of Git, the logs or the external processes covers the service's own page: it does not say so then)
      if (shownPage() === `s:${key}`) return;
      // the picture of the whole project shows it, too: the capsule is broken, the first line says so
      if (!st.home && onServicePages() && !shownPage()) return;
      const last = logStore.lastError(key)?.text.trim();
      const blocked = hit.all.filter((d) => d.blocked_by === `${hit.s.repo}/${hit.s.service}`).map((d) => d.key);
      st.notify(t("{serviceLabel} 已崩溃", { serviceLabel: serviceLabel(hit.s, hit.all) }), "crash", { label: t("重启"), fn: () => void get().restartCrashed(key, blocked) }, { detail: last || hit.s.reason || undefined, life: 12_000 });
    }, 500);
  };

  /** What a start that came back with `started: false` asks: external processes first, then shared directories. */
  const afterStart = (env: string, r: StartEnvResult, restart: boolean): boolean => {
    if (r.external.length) {
      set({ extConflict: { env, blocks: r.external, restart } });
      return false;
    }
    if (!r.started && r.conflicts.length) {
      set({ conflict: { env, conflicts: r.conflicts, restart } });
      return false;
    }
    return r.started;
  };

  /** An external process has taken the port of a service while Kovra ran: 15 s of 接管 / 查看 / 忽略. */
  const announceExternal = (p: ExternalProc) => {
    const svc = p.services[0];
    if (!svc) return;
    const name = nameOfKey(svc.key);
    get().notify(appearedTitle(p.source_kind, p.source, name), "external", undefined, {
      life: 15_000,
      ext: { cmd: p.cmdline, ports: p.ports },
      actions: [
        { label: t("接管"), primary: true, fn: () => void get().takeOver(svc.key, p) },
        { label: t("查看"), fn: () => get().openExternal({ expand: extKey(p) }) },
        { label: t("忽略"), fn: () => undefined },
      ],
    });
  };

  return {
    ready: false,
    fatal: null,
    projects: [],
    unreadable: [],
    projectId: null,
    view: null,
    selectedEnv: null,
    settings: null,
    toasts: [],
    pending: {},
    tools: null,
    sidebarHidden: lsGet("kovra.sidebar") === "0",
    sidebarWidth: Number(lsGet("kovra.sidebar.width")) || null,
    sidebarPeek: false,
    sel: {},
    expandedEnv: null,
    envFilter: params.get("env"),
    portFix: null,
    setPortFix: (portFix) => set({ portFix }),
    statusFilter: "all",
    groupBy: (lsGet("kovra.groupBy") as "env" | "none" | null) ?? "env",
    collapsed: {},
    logsPage: false,
    home: true,
    tabs: {},
    termTab: {},
    termLabels: lsJson<Record<string, string>>("kovra.termLabels", {}),
    termColors: lsJson<Record<string, TermColor>>("kovra.termColors", {}),
    setTermLabel(key, label) {
      const trimmed = label.trim();
      set((st) => {
        const next = { ...st.termLabels };
        if (trimmed) next[key] = trimmed;
        else delete next[key];
        const persisted = Object.fromEntries(Object.entries(next).filter(([k]) => k.startsWith("own:")));
        lsSet("kovra.termLabels", JSON.stringify(persisted));
        return { termLabels: next };
      });
    },
    setTermColor(key, color) {
      set((st) => {
        const next = { ...st.termColors };
        if (color) next[key] = color;
        else delete next[key];
        const persisted = Object.fromEntries(Object.entries(next).filter(([k]) => k.startsWith("own:")));
        lsSet("kovra.termColors", JSON.stringify(persisted));
        return { termColors: next };
      });
    },
    unsaved: {},
    settingsAdv: false,
    paletteOpen: false,
    branchRequest: null,
    terms: [],
    svcTerms: {},
    shellNames: {},
    shellIds: {},
    shells: null,
    adjustRepos: null,
    addProject: false,
    newEnv: false,
    addService: false,
    projectSettings: false,
    trees: false,
    deleteEnv: null,
    settingsOpen: false,
    settingsTab: "general",
    closeConfirm: null,
    conflict: null,
    external: [],
    externalPage: false,
    extRequest: null,
    blocked: {},
    extBatch: null,
    extConflict: null,
    confirm: null,
    prompt: null,
    switching: {},
    switchAsk: null,
    switchFail: null,
    newBranch: null,
    logsMode: null,
    gitPage: null,
    gitLast: {},
    missingAsk: null,
    localFilesVersion: 0,

    async init() {
      // (「重试」 on the screen that says that the data cannot be read)
      if (get().fatal) set({ fatal: null, ready: false });
      try {
        if (!subscribed) {
          subscribed = true;
          await api.on("service-status", (ev) => {
            const v = get().view;
            const was = v?.environments.flatMap((e) => e.services).find((s) => s.key === ev.key)?.status;
            // a new run: what the terminal printed before is its history, errors from before are old news
            if (ev.status === "starting" && was !== "starting" && was !== "running") {
              logStore.startRun(ev.key);
              usage.startRun(ev.key);
            }
            usage.record(ev.key, ev.cpu_pct, ev.mem_bytes);
            const old = get().svcTerms[ev.key];
            if (ev.term && ev.term !== old) set((st) => ({ svcTerms: { ...st.svcTerms, [ev.key]: ev.term! } }));
            if (v) set({ view: patchView(v, ev) });
            // the service has another shell: the terminal of the last one goes
            if (ev.term && old && ev.term !== old) termhub.disposeTerm(old);
            if (ev.status === "crashed" && was && was !== "crashed") announceCrash(ev.key);
          });
          await api.on("log-batch", (b) => logStore.append(b.key, b.lines));
          // 「配置文件变动时自动重启」: a restart Kovra made by itself, or the pause after it crashed twice right after them
          await api.on("service-auto-restart", (ev) => {
            const pid = get().projectId;
            if (!pid || !ev.key.startsWith(`${pid}::`)) return;
            const name = nameOfKey(ev.key);
            if (ev.paused) get().notify(t("{name} 自动重启后连续崩溃，已暂停自动重启", { name }), "error", undefined, { life: 12_000 });
            else get().notify(t("{name}：{files} 已变动，已自动重启", { name, files: list(ev.files) }));
          });
          // a click on `file:line` in a terminal: VS Code at that line, else the file manager
          termhub.hub.onOpenFile = (file, line, col) => {
            const name = file.split(/[\\/]/).pop();
            api
              .openFileAt(file, line, col)
              .then((where) => get().notify(where === "vscode" ? t("已在 VS Code 中打开 {name}:{line}", { name, line }) : t("没有找到 VS Code，已在资源管理器中定位 {name}", { name })))
              .catch((e) => get().notify(msg(e), "error"));
          };
          await api.on("term-output", (o) => termhub.feed(o.id, o.data, o.end));
          await api.on("term-exit", (x) => {
            termhub.exited(x.id, x.code);
            // an extra terminal whose shell ended (`exit`) is gone: its tab goes away by itself
            if (get().terms.some((term) => term.info.id === x.id)) void get().closeTerminal(x.id);
            // the one of a service stays while it is on screen (the page gets a new shell when it is opened again, or on Enter)
            else if (!termhub.getHandle(x.id)?.el.isConnected) termhub.disposeTerm(x.id);
          });
          termhub.hub.onReopen = (id) => {
            const key = Object.entries(get().svcTerms).find(([, term]) => term === id)?.[0];
            if (!key) return;
            termhub.hub.focusNext = true;
            void get()
              .ensureServiceTerm(key)
              .then((term) => !term && (termhub.hub.focusNext = false));
          };
          await api.on("envs-changed", (e) => {
            if (e.project_id === get().projectId) void get().refresh();
            void get().reloadProjects();
          });
          await api.on("external-changed", (e) => get().applyExternal(e.items));
          await api.on("close-requested", (summary) => set({ closeConfirm: summary }));
          // the backend only asks before quitting when it knows that something would be lost
          await api.on("quit-requested", () => get().answerClose("stop_and_exit", false));
          let told = false;
          const tell = () => {
            const some = Object.keys(get().unsaved).length > 0;
            if (some !== told) void api.setUnsaved((told = some)).catch(() => undefined);
          };
          void api.setUnsaved(false).catch(() => undefined);
          useStore.subscribe(tell);
          // a click on the "service crashed" notification: show that environment
          await api.on("open-env", (ev) => {
            const go = () => get().selectEnv(ev.env_id);
            if (ev.project_id === get().projectId) go();
            else void get().selectProject(ev.project_id).then((opened) => opened && go());
          });
          // worktrees created elsewhere show up: look again when the window gets focus and every 5 seconds
          // (one look at a time: a slow one must not queue up behind itself)
          let looking = false;
          const look = async () => {
            if (looking) return;
            looking = true;
            try {
              if (get().unreadable.length) await get().reloadProjects();
              await get().refresh();
            } finally {
              looking = false;
            }
          };
          window.addEventListener("focus", () => void look());
          setInterval(() => {
            if (document.visibilityState === "visible") void look();
          }, 5000);
        }
        const [{ projects, unreadable }, settings] = await Promise.all([api.listProjects(), api.getSettings()]);
        termhub.hub.fontSize = settings.terminal_font_size;
        // the window is there at once (sidebar and a skeleton); the environments follow
        set({ projects, unreadable, settings, ready: true });
        void api.settingsNotice().then(
          (text) => text && get().notify(text, "error"),
          () => undefined,
        );
        // terminals the user opened that survived a reload of the page have no tab any more: end them rather than leave them
        // behind (the shells of the services stay: they are the services)
        void api.listTerminals().then(
          (list) => list.filter((term) => !term.owner).forEach((term) => void api.closeTerminal(term.id)),
          () => undefined,
        );
        // what is there at the start only counts in the badge: no toast
        void api.listExternal().then(
          (items) => get().applyExternal(items, true),
          () => undefined,
        );
        void api.listShells().then(
          (shells) => {
            termhub.setWindowsBuild(shells.windows_build);
            set({ shells });
          },
          () => set({ shells: { shells: [], default: null } }),
        );
        void api.toolsInfo().then(
          (tools) => set({ tools }),
          () => set({ tools: { vscode: false, terminal: "powershell" } }),
        );
        const all = [...projects, ...unreadable];
        const first = all.find((x) => x.id === params.get("project")) ?? all.find((x) => x.id === lsGet("kovra.project")) ?? all[0];
        // all projects first; a single one is opened at once
        if (first) await openProject(first.id, all.length > 1 && (!params.get("project") || !all.some((x) => x.id === params.get("project"))));
        set({ ready: true });
      } catch (e) {
        set({ fatal: msg(e), ready: true });
      }
    },

    async reloadProjects() {
      try {
        const { projects, unreadable } = await api.listProjects();
        failing.delete("projects");
        const cur = get().projectId;
        const broken = unreadable.some((u) => u.id === cur);
        const repaired = !broken && get().unreadable.some((u) => u.id === cur);
        // the open project stays on screen as it was read before
        const kept = broken ? get().projects.filter((p) => p.id === cur) : [];
        set({ projects: [...projects, ...kept], unreadable });
        if (cur && !broken && !projects.some((p) => p.id === cur)) {
          const next = projects[0] ?? unreadable[0];
          // the open one is gone: back to all of them
          if (next) await openProject(next.id, true);
          else set({ projectId: null, view: null, selectedEnv: null });
        } else if (repaired) await get().refresh();
      } catch (e) {
        readFailed("projects", e);
      }
    },

    async selectProject(id) {
      if (!(await mayLeave())) return false;
      if (id === get().projectId && get().view) {
        get().goProject();
        return true;
      }
      await openProject(id);
      return true;
    },

    async refresh() {
      const id = get().projectId;
      const unreadable = () => get().unreadable.some((u) => u.id === id);
      if (!id || unreadable()) return;
      try {
        const view = await api.getEnvironments(id);
        if (get().projectId !== id) return;
        failing.delete("environments");
        const want = get().selectedEnv ?? params.get("env") ?? lsGet(`kovra.env.${id}`);
        const env = view.environments.find((e) => e.id === want) ?? view.environments[0];
        const cur = get().view;
        // keep object identity when nothing changed (the poll runs every few seconds)
        if (!cur || JSON.stringify(cur) !== JSON.stringify(view)) set({ view });
        if (get().selectedEnv !== (env?.id ?? null)) set({ selectedEnv: env?.id ?? null, expandedEnv: env?.id ?? null });
        const curFilter = get().envFilter;
        if (curFilter && !view.environments.some((e) => e.id === curFilter)) set({ envFilter: null });
        // the process table shows the last output line of every process, in every environment
        await Promise.all(view.environments.map((e) => syncLogs(e)));
        if (env) ensureSelection(env);
      } catch (e) {
        // (when it is the project's file, the page says so)
        await get().reloadProjects();
        if (!unreadable()) readFailed("environments", e);
      }
    },

    selectEnv(id) {
      leave(onServicePages() && id === get().selectedEnv, () => {
        const { projectId, view } = get();
        if (projectId) lsSet(`kovra.env.${projectId}`, id);
        // a filter that is on follows the environment that is chosen
        set((st) => ({ selectedEnv: id, expandedEnv: id, trees: false, home: false, externalPage: false, gitPage: null, logsPage: false, envFilter: st.envFilter ? id : null }));
        const env = view?.environments.find((e) => e.id === id);
        void syncLogs(env).then(() => env && ensureSelection(env));
      });
    },
    openEnv(id) {
      get().guard(() => {
        get().selectEnv(id);
        get().select("");
      });
    },

    select(what) {
      leave(onServicePages() && what === shownPage(), () => {
        const { selectedEnv, projectId } = get();
        if (!selectedEnv) return;
        set((st) => ({ sel: { ...st.sel, [selectedEnv]: what }, trees: false, home: false, externalPage: false, gitPage: null, logsPage: false }));
        if (projectId) {
          if (what) lsSet(`kovra.sel.${projectId}.${selectedEnv}`, what);
          else lsRemove(`kovra.sel.${projectId}.${selectedEnv}`);
        }
      });
    },
    openService(key, tab = "logs", advanced = false) {
      leave(shownPage() === `s:${key}` && tab === (get().tabs[key] ?? "logs"), () => {
        // the process table lists every environment: the service's own environment becomes the open one
        const owner = get().view?.environments.find((e) => e.services.some((s) => s.key === key));
        if (owner && owner.id !== get().selectedEnv) {
          const { projectId } = get();
          if (projectId) lsSet(`kovra.env.${projectId}`, owner.id);
          set({ selectedEnv: owner.id, expandedEnv: owner.id });
        }
        get().select(`s:${key}`);
        set((st) => ({ tabs: { ...st.tabs, [key]: tab }, settingsAdv: advanced }));
      });
    },
    async withProject(key, go) {
      const id = key.split("::")[0];
      if (get().projectId !== id || !get().view) {
        if (!(await mayLeave())) return;
        await openProject(id, get().home);
      }
      go();
    },
    async openCopy(project, env) {
      if (get().projectId === project && get().view) return get().openEnv(env);
      if (!(await mayLeave())) return;
      lsSet(`kovra.env.${project}`, env);
      const read = openProject(project);
      set({ selectedEnv: env, expandedEnv: env });
      await read;
    },
    async openTrees(project) {
      if (get().projectId !== project || !get().view) {
        if (!(await mayLeave())) return;
        await openProject(project);
        return set({ trees: true });
      }
      get().guard(() => set({ trees: true, home: false, externalPage: false, gitPage: null, logsPage: false }));
    },
    async peek(key, tab = "logs") {
      const [, env] = key.split("::");
      await get().withProject(key, () => get().pick(env, key, tab));
    },
    pick(env, key, tab) {
      leave(!get().home && get().selectedEnv === env && get().sel[env] === `s:${key}` && (!tab || tab === (get().tabs[key] ?? "logs")), () =>
        set((s) => ({ selectedEnv: env, expandedEnv: env, trees: false, home: false, sel: { ...s.sel, [env]: `s:${key}` }, tabs: tab ? { ...s.tabs, [key]: tab } : s.tabs, settingsAdv: false, externalPage: false, gitPage: null, logsPage: false })),
      );
    },
    setTab(key, tab) {
      leave(tab === (get().tabs[key] ?? "logs"), () => set((st) => ({ tabs: { ...st.tabs, [key]: tab } })));
    },
    showTerm(key, id) {
      get().guard(() =>
        set((st) => {
          const next = { ...st.termTab };
          if (id) next[key] = id;
          else delete next[key];
          return { termTab: next, tabs: { ...st.tabs, [key]: "terminal" } };
        }),
      );
    },
    setUnsaved(who, work) {
      const { [who]: had, ...rest } = get().unsaved;
      if (work) set({ unsaved: { ...rest, [who]: work } });
      else if (had) set({ unsaved: rest });
    },
    guard(go, stay) {
      const [first] = Object.values(get().unsaved);
      if (!first) return go();
      get().askConfirm({
        title: first.title,
        body: first.body,
        confirmLabel: t("放弃修改"),
        cancelLabel: t("继续编辑"),
        danger: true,
        onConfirm: () => {
          const works = Object.values(get().unsaved);
          set({ unsaved: {} });
          for (const w of works) w.discard();
          go();
        },
        onCancel: stay,
      });
    },
    setExpanded: (expandedEnv) => set({ expandedEnv }),
    setEnvFilter: (envFilter) => set({ envFilter }),
    toggleEnvFilter(id) {
      get().guard(() => {
        const on = get().envFilter !== id;
        set({ envFilter: on ? id : null });
        if (on) get().selectEnv(id);
        // the table is what shows the filter: leave a service page, the Git page and the others
        const env = get().selectedEnv;
        set((st) => ({ home: false, externalPage: false, gitPage: null, logsPage: false, sel: env ? { ...st.sel, [env]: "" } : st.sel }));
      });
    },
    setStatusFilter: (statusFilter) => set({ statusFilter }),
    setGroupBy(groupBy) {
      lsSet("kovra.groupBy", groupBy);
      set({ groupBy });
    },
    setCollapsed: (env, v) => set((st) => ({ collapsed: { ...st.collapsed, [env]: v } })),
    openLogs: (mode) => get().guard(() => set({ logsMode: mode ?? null, home: false, logsPage: true, externalPage: false, gitPage: null })),
    setSidebarHidden(v) {
      lsSet("kovra.sidebar", v ? "0" : "1");
      set({ sidebarHidden: v, sidebarPeek: false });
    },
    setSidebarWidth(v) {
      lsSet("kovra.sidebar.width", v == null ? "" : String(Math.round(v)));
      set({ sidebarWidth: v });
    },
    setSidebarPeek: (sidebarPeek) => set({ sidebarPeek }),
    setPaletteOpen: (paletteOpen) => {
      // Leave the field that had the focus before the palette takes it: an input left focused under the palette (with a Chinese IME
      // composing in it) kept an empty IME window and a stale focus ring drawn over the palette in WebView2. The palette gives the
      // focus back when it closes (takePaletteReturn).
      if (paletteOpen && !get().paletteOpen) {
        const el = document.activeElement;
        paletteReturn = el instanceof HTMLElement && el !== document.body ? el : null;
        paletteReturn?.blur();
      }
      set({ paletteOpen });
    },
    setBranchRequest: (branchRequest) => set({ branchRequest }),
    setAdjustRepos: (adjustRepos) => set({ adjustRepos }),

    async openTerminal(serviceKey, shell) {
      const pid = get().projectId;
      const [, env, short] = serviceKey.split("::");
      if (!pid || !env || !short) return;
      const cur = get().shells ?? (await api.listShells().catch(() => null));
      try {
        const info = await api.createTerminal(pid, env, short, shell ?? get().settings?.default_shell ?? null, termhub.hub.size.cols, termhub.hub.size.rows);
        const item: TermItem = { info, base: shellShort(info.shell), project: pid, env, service: serviceKey };
        set((st) => ({ terms: [...st.terms, item], shells: st.shells ?? cur, termTab: { ...st.termTab, [serviceKey]: info.id } }));
        // the page of the service, on its terminal tab
        get().openService(serviceKey, "terminal");
      } catch (e) {
        get().notify(msg(e), "error");
      }
    },
    async closeTerminal(id) {
      const term = get().terms.find((x) => x.info.id === id);
      await api.closeTerminal(id).catch(() => undefined);
      termhub.disposeTerm(id);
      set((st) => {
        const next = { ...st.termTab };
        if (term && next[term.service] === id) delete next[term.service];
        const nextLabels = { ...st.termLabels };
        delete nextLabels[id];
        const nextColors = { ...st.termColors };
        delete nextColors[id];
        return { terms: st.terms.filter((x) => x.info.id !== id), termTab: next, termLabels: nextLabels, termColors: nextColors };
      });
    },

    notify(text, kind = "info", action, extra) {
      // at most three at a time: the oldest makes room
      set((st) => ({ toasts: [...st.toasts, { id: ++toastId, text, kind, action, ...extra }].slice(-3) }));
    },
    dismissToast: (id) => set((st) => ({ toasts: st.toasts.filter((toast) => toast.id !== id) })),
    async openIn(kind, paths) {
      const unique = [...new Set(paths.filter(Boolean))];
      if (!unique.length) return;
      try {
        const used = await api.openIn(kind, unique);
        const names: Record<string, string> = { explorer: t("资源管理器"), vscode: "VS Code", wt: "Windows Terminal", powershell: "PowerShell" };
        get().notify(t("已在 {p0} 中打开", { p0: names[used] ?? used }));
      } catch (e) {
        get().notify(msg(e), "error");
      }
    },

    setAddProject: (addProject) => set({ addProject }),
    setNewEnv: (newEnv) => set({ newEnv }),
      goHome: () => get().guard(() => set({ home: true, gitPage: null, externalPage: false, logsPage: false, newEnv: false })),
    goProject() {
      get().guard(() => {
        const env = get().selectedEnv;
        set((s) => ({ trees: false, home: false, externalPage: false, gitPage: null, logsPage: false, sel: env ? { ...s.sel, [env]: "" } : s.sel }));
      });
    },
    async startProject(id) {
      if (get().projectId !== id || !get().view) {
        if (!(await mayLeave())) return;
        await openProject(id, get().home);
      }
      const main = get().view?.environments.find((e) => e.is_main);
      if (main) await get().startEnv(main.id);
    },
    async stopProject(id) {
      if (get().projectId !== id || !get().view) {
        if (!(await mayLeave())) return;
        await openProject(id, get().home);
      }
      for (const e of get().view?.environments ?? []) if (e.services.some((s) => isActiveStatus(s.status))) await get().stopEnv(e.id);
    },
    setAddService: (addService) => set({ addService }),
    setProjectSettings: (projectSettings) => set({ projectSettings }),
    setDeleteEnv: (deleteEnv) => set({ deleteEnv }),
    setSettingsOpen: (settingsOpen, tab) => set(settingsOpen ? { settingsOpen, settingsTab: tab ?? "general" } : { settingsOpen }),
    askConfirm: (confirm) => set({ confirm }),
    askPrompt: (prompt) => set({ prompt }),
    dismissClose: () => set({ closeConfirm: null }),

    async answerClose(choice, remember) {
      set({ closeConfirm: null });
      if (choice === "stop_and_exit" && !(await mayLeave())) return;
      await run(async () => {
        await api.closeChoice(choice, remember);
        if (remember) set({ settings: await api.getSettings() });
        if (!isTauri && choice === "stop_and_exit") get().notify(t("演示模式：真实应用会在这里停止所有服务并退出"));
      });
    },

    async updateSettings(patch) {
      const cur = get().settings;
      if (!cur) return t("设置尚未加载");
      const next = { ...cur, ...patch };
      try {
        await api.saveSettings(next);
        termhub.setFontSize(next.terminal_font_size);
        set({ settings: next });
        // the backend now writes in the new language: what it already put together (names, hints) is read again
        if (next.language !== cur.language) void get().refresh();
        return null;
      } catch (e) {
        return msg(e);
      }
    },

    startEnv: (env) => {
      const idle = keysOfEnv(env).filter((k) => !allRows().some((r) => r.s.key === k && isActiveStatus(r.s.status)));
      const shown = [`env:${env}`, ...idle];
      return withLocalFiles(
        env,
        null,
        async () => {
          let started = false;
          const ok = await busy(shown, "starting", async () => {
            started = afterStart(env, await api.startEnv(get().projectId!, env, false), false);
          });
          if (ok && started) toastWhenRunning(keysOfEnv(env), t("{envName} 已全部运行", { envName: envName(env) }), false);
        },
        shown,
        "starting",
      );
    },
    confirmConflict: async () => {
      const c = get().conflict;
      set({ conflict: null });
      if (!c) return;
      const keys = keysOfEnv(c.env);
      let started = false;
      const ok = await busy([`env:${c.env}`, ...keys], c.restart ? "restarting" : "starting", async () => {
        started = afterStart(c.env, await api.startEnv(get().projectId!, c.env, true), c.restart);
      });
      if (ok && started) toastWhenRunning(keys, t("{envName} 已全部运行", { envName: envName(c.env) }), c.restart);
    },
    dismissConflict: () => set({ conflict: null }),
    confirmExtConflict: async (choice) => {
      const c = get().extConflict;
      set({ extConflict: null });
      if (!c) return;
      const keys = keysOfEnv(c.env);
      let started = false;
      // (a restart has stopped the services already: from here on it is a start)
      const ok = await busy([`env:${c.env}`, ...keys], "starting", async () => {
        started = afterStart(c.env, await api.startEnv(get().projectId!, c.env, false, choice), false);
      });
      void get().refreshExternal();
      const left = choice === "skip" ? c.blocks.map((b) => b.key) : [];
      if (ok && started) toastWhenRunning(keys.filter((k) => !left.includes(k)), `${envName(c.env)} ${choice === "skip" ? t("其余服务已运行") : t("已全部运行")}`, false);
    },
    dismissExtConflict: () => set({ extConflict: null }),
    openExternal: (req) => get().guard(() => set({ home: false, externalPage: true, gitPage: null, logsPage: false, extRequest: req ?? null })),
    setExtRequest: (extRequest) => set({ extRequest }),
    setExtBatch: (extBatch) => set({ extBatch }),
    applyExternal: (items, quiet = false) => {
      const pid = get().projectId;
      // a service whose start was held back is no longer held back when its process is gone
      const blocked = Object.fromEntries(Object.entries(get().blocked).filter(([, b]) => items.some((p) => p.pid === b.process.pid && p.created_at === b.process.created_at)));
      set({ external: items, blocked: Object.keys(blocked).length === Object.keys(get().blocked).length ? get().blocked : blocked });
      for (const p of items) {
        const k = extKey(p);
        if (announced.has(k)) continue;
        // only a process that showed up while Kovra ran and holds a service is news (of the open project: a toast about another
        // one would say nothing), and it is news once
        if (quiet || (p.appeared && p.services.length)) {
          announced.add(k);
          if (!quiet && p.project_id === pid) announceExternal(p);
        }
      }
    },
    refreshExternal: async () => {
      try {
        get().applyExternal(await api.refreshExternal());
      } catch (e) {
        get().notify(msg(e), "error");
      }
    },
    endExternal: async (targets) => {
      let ended = 0;
      const failed: KillItem[] = [];
      for (const term of targets) {
        try {
          for (const i of await api.killExternal(term.pid, term.created_at)) {
            if (i.result === "ended" || i.result === "gone") ended++;
            else failed.push(i);
          }
        } catch (e) {
          failed.push({ pid: term.pid, name: term.name, result: "failed", message: msg(e) });
        }
      }
      await get().refreshExternal();
      void get().refresh();
      if (!failed.length) get().notify(t("已结束 {ended} 个进程", { ended }));
      return { ended, failed };
    },
    takeOver: async (key, p, _how = "take") => {
      const pid = get().projectId;
      const [, env, short] = key.split("::");
      if (!pid || !env || !short) return;
      const name = nameOfKey(key);
      const ok = await busy([key], "starting", async () => {
        await api.takeOver(pid, env, short, p.pid, p.created_at);
      });
      const { [key]: _gone, ...rest } = get().blocked;
      void _gone;
      set({ blocked: rest });
      void get().refreshExternal();
      await get().refresh();
      if (ok) toastWhenRunning([key], t("已接管 {name}，正在 Kovra 中运行", { name }), false);
    },
    stopEnv: async (env) => {
      const pid = get().projectId!;
      const e = get().view?.environments.find((x) => x.id === env);
      const keys = (e?.services ?? []).filter((s) => isActiveStatus(s.status)).map((s) => s.key);
      const ok = await busy([`env:${env}`, ...keys], "stopping", () => api.stopEnv(pid, env));
      if (ok) get().notify(t("已停止 {envName}", { envName: envName(env) }));
    },
    restartEnv: (env) => {
      const keys = keysOfEnv(env);
      const shown = [`env:${env}`, ...keys];
      return withLocalFiles(
        env,
        null,
        async () => {
          let started = false;
          const ok = await busy(shown, "restarting", async () => {
            started = afterStart(env, await api.restartEnv(get().projectId!, env, false), true);
          });
          if (ok && started) toastWhenRunning(keys, t("{envName} 已全部重启", { envName: envName(env) }), true);
        },
        shown,
        "restarting",
      );
    },
    startService: async (key) => {
      const go = () =>
        withLocalFiles(
          key.split("::")[1],
          key.split("::")[2]?.split("/")[0] ?? null,
          async () => {
            let held: ExternalBlock | null = null;
            const ok = await busy([key], "starting", async () => {
              held = (await api.startService(key)).blocked_by_external;
            });
            if (held) {
              // nothing was started: the page of the service says who holds the port
              set((st) => ({ blocked: { ...st.blocked, [key]: held! } }));
              get().openService(key, "terminal");
            } else if (ok) toastWhenRunning([key], t("{nameOfKey} 已启动", { nameOfKey: nameOfKey(key) }), false);
          },
          [key],
          "starting",
        );
      // a port that cannot be given is the same one in every directory: the copy that has it makes room first
      const me = allRows().find((r) => r.s.key === key)?.s;
      const other = me?.single
        ? get()
            .view?.environments.flatMap((e) => e.services.map((s) => ({ e, s })))
            .find(({ s }) => s.key !== key && s.repo === me.repo && s.service === me.service && (isActiveStatus(s.status) || s.status === "external"))
        : undefined;
      if (!other) return go();
      const { e, s } = other;
      get().askConfirm({
        title: t("先停掉{where}的 {name}？", { where: e.is_main ? t("主目录") : `“${e.name}”`, name: nameOfKey(key) }),
        body: t("两份都用端口 {port}，一次只能跑一份。", { port: s.port ?? "" }),
        confirmLabel: t("停掉并启动"),
        onConfirm: async () => {
          if (s.status === "external" && s.external) return get().takeOver(key, s.external);
          if (await busy([s.key], "stopping", () => api.stopService(s.key))) await go();
        },
      });
    },
    stopService: async (key) => {
      const ok = await busy([key], "stopping", () => api.stopService(key));
      if (ok) get().notify(t("已停止 {nameOfKey}", { nameOfKey: nameOfKey(key) }));
    },
    restartService: (key) =>
      withLocalFiles(
        key.split("::")[1],
        key.split("::")[2]?.split("/")[0] ?? null,
        async () => {
          const ok = await busy([key], "restarting", () => api.restartService(key));
          if (ok) toastWhenRunning([key], t("{nameOfKey} 已重启", { nameOfKey: nameOfKey(key) }), true);
        },
        [key],
        "restarting",
      ),
    restartCrashed: async (key, blocked) => {
      const ok = await busy([key, ...blocked], "restarting", async () => {
        await api.restartService(key);
        for (const k of blocked) await api.startService(k);
      });
      if (ok) toastWhenRunning([key], t("{nameOfKey} 已重启", { nameOfKey: nameOfKey(key) }), true);
    },
    hideEnv: async (env) => {
      const pid = get().projectId;
      if (!pid) return;
      // the page of the open environment goes with it
      if (env === get().selectedEnv && !(await mayLeave())) return;
      const name = envName(env);
      await run(async () => {
        await api.hideEnv(pid, env);
        await get().refresh();
        get().notify(t("已从列表中隐藏“{name}”，工作树还在；可在项目设置里重新显示", { name }));
      });
    },
    setServicePort: async (env, s, port, restart) => {
      const pid = get().projectId;
      if (!pid) return t("没有打开的项目");
      const name = nameOfKey(s.key);
      try {
        const ch = await api.setServicePort(pid, env, `${s.repo}/${s.service}`, port);
        await get().refresh();
        get().notify(port == null ? t("{name} 的端口已恢复为 {port}", { name, port: ch.port }) : t("{name} 的端口已改为 {port}{p2}", { name, port: ch.port, p2: isActiveStatus(s.status) && !restart ? t("，重启后生效") : "" }));
        // services that connect to it keep the old address until they are restarted
        for (const a of ch.affected.filter((x) => x.running)) {
          const an = (a.env === env ? "" : `${a.env_name} / `) + nameOfKey(a.key);
          get().notify(t("{an} 连接了 {name}，重启 {an} 才会使用新端口", { an, name }), "info", { label: t("重启 {an}", { an }), fn: () => void get().restartService(a.key) }, { life: 30_000 });
        }
        if (restart && isActiveStatus(s.status)) await get().restartService(s.key);
        return null;
      } catch (e) {
        return msg(e);
      }
    },
    clearLogs: async (keys) => {
      await run(async () => {
        await Promise.all(keys.map((k) => api.clearLogs(k)));
        keys.forEach((k) => {
          logStore.clear(k);
          const id = get().svcTerms[k];
          const h = id ? termhub.getHandle(id) : undefined;
          if (h) termhub.clearTerm(h);
        });
      });
    },
    ensureServiceTerm: (key) => {
      const asked = ensuring.get(key);
      if (asked) return asked;
      const ask = async (): Promise<string | null> => {
        const before = get().svcTerms[key];
        try {
          const term = await api.ensureServiceTerminal(key, termhub.hub.size.cols, termhub.hub.size.rows);
          const old = get().svcTerms[key];
          // an event has named a newer one while the answer was on its way (the service was started in a shell of its own)
          if (old && old !== before && old !== term.id && !termhub.hasEnded(old)) return ask();
          set((st) =>
            st.svcTerms[key] === term.id && st.shellNames[term.id] === term.shell_name && st.shellIds[term.id] === term.shell
              ? st
              : { svcTerms: { ...st.svcTerms, [key]: term.id }, shellNames: { ...st.shellNames, [term.id]: term.shell_name }, shellIds: { ...st.shellIds, [term.id]: term.shell } },
          );
          if (old && old !== term.id) termhub.disposeTerm(old);
          return term.id;
        } catch (e) {
          get().notify(msg(e), "error");
          return null;
        }
      };
      const going = ask().finally(() => ensuring.delete(key));
      ensuring.set(key, going);
      return going;
    },
    resetCommand: async (key) => {
      await run(async () => {
        await api.resetServiceCommand(key);
        get().notify(t("已恢复默认启动命令"));
        void get().refresh();
      });
    },
    pinCommand: async (key) => {
      await run(async () => {
        const cmd = await api.pinServiceCommand(key);
        get().notify(t("已设为固定启动命令：{cmd}", { cmd }));
        await get().refresh();
      });
    },

    // ---- switching branches ----
    async switchBranch(target, req, inline = false) {
      const pid = get().projectId;
      if (!pid || get().switching[normPath(target.worktree)]) return null;
      let pre: SwitchPreflight;
      try {
        pre = await api.switchPreflight(pid, target.repo, target.worktree);
      } catch (e) {
        if (inline) return msg(e);
        set({ switchFail: { target, branch: req.branch, message: msg(e) } });
        return null;
      }
      // something would be disturbed: say so first
      if (pre.dirty.length || pre.running.length) {
        set({ switchAsk: { target, req, pre } });
        return null;
      }
      return runSwitch(target, req, inline);
    },
    async confirmSwitch() {
      const a = get().switchAsk;
      set({ switchAsk: null });
      if (a) await runSwitch(a.target, a.req, false);
    },
    dismissSwitch: () => set({ switchAsk: null }),
    dismissSwitchFail: () => set({ switchFail: null }),
    setNewBranch: (newBranch) => set({ newBranch }),
    openGit(tab, repo, path, then) {
      if (!repo && path) {
        const at = gitPlace(path);
        if (!at) return get().notify(t("找不到 {path}：它可能已经从项目里移除", { path }), "error");
        if (at.projectId !== get().projectId) return void get().selectProject(at.projectId).then((opened) => opened && get().openGit(tab, at.repo, path, then));
        repo = at.repo;
      }
      const target = gitTarget(repo, path);
      const { projectId } = get();
      if (!target || !projectId) return;
      leaveGit(tab, target.path, () => {
        gitPlaces.set(target.path, { projectId, repo: target.repo });
        set((st) => ({ home: false, gitPage: { tab, ...target }, gitLast: { ...st.gitLast, [projectId]: target }, externalPage: false, logsPage: false }));
        then?.();
      });
    },
    setGitTarget(repo, path) {
      const { projectId, gitPage } = get();
      if (!projectId || !gitPage) return;
      leaveGit(gitPage.tab, path, () => {
        gitPlaces.set(path, { projectId, repo });
        set((st) => ({ gitPage: { ...gitPage, repo, path }, gitLast: { ...st.gitLast, [projectId]: { repo, path } } }));
      });
    },
    setGitTab(tab, then) {
      const g = get().gitPage;
      if (!g) return;
      leaveGit(tab, g.path, () => {
        set({ gitPage: { ...g, tab } });
        then?.();
      });
    },
    // ---- local configuration files ----
    async confirmMissing(copy) {
      const a = get().missingAsk;
      set({ missingAsk: null });
      if (!a) return;
      await run(async () => {
        if (copy) {
          const done = await api.syncLocalFiles(get().projectId!, a.env, a.repo ?? undefined);
          const n = done.reduce((s, d) => s + d.files.length, 0);
          if (n) get().notify(t("已从主目录复制 {n} 个本地配置文件", { n }));
          set({ localFilesVersion: get().localFilesVersion + 1 });
        }
        await a.go();
      });
    },
    dismissMissing: () => set({ missingAsk: null }),
    async fillLocalFiles(env, repo) {
      const pid = get().projectId;
      if (!pid) return [];
      try {
        const done = await api.syncLocalFiles(pid, env, repo);
        const n = done.reduce((s, d) => s + d.files.length, 0);
        get().notify(n ? t("已从主目录复制 {n} 个本地配置文件：{p1}", { n, p1: done.flatMap((d) => d.files).join(sep()) }) : t("没有需要补齐的文件"));
        set({ localFilesVersion: get().localFilesVersion + 1 });
        return done;
      } catch (e) {
        get().notify(msg(e), "error");
        return [];
      }
    },
  };
});
