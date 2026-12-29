// State and operations of the Git page that outlive its components: what is ticked in each worktree,
// the messages being written, the view preferences, the running operations (progress, cancel) and the notifications.

import { create } from "zustand";
import { api } from "./api";
import { buildPatch, computeDiff, textSig } from "./diffmodel";
import { fileCheck, includedFiles, loadHistory, mergeSelection, pushHistory, reconcile, saveHistory, subjectOf, type Selection } from "./gitchanges";
import { useStore, type ConfirmState } from "./store";
export type { GitTab } from "./store";
import { fetchText } from "./gitbranches";
import { localChangesAfter } from "./gitkept";
import type { GitCheckoutRequest, GitCommitFile, GitCommitOutcome, GitLastCommit, GitStatus, GitStatusEntry, GitSyncResult } from "./types";
import { colon, sep, t } from "./i18n.ts";


const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

function ls(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

const PREFS_KEY = "kovra.git.prefs";

interface Prefs {
  flat: boolean;
  diffMode: "side" | "unified";
  ignoreWs: boolean;
  showIgnored: boolean;
  listWidth: number;
  /** syntax highlighting of the viewers (Settings → Git) */
  syntax: boolean;
  /** long lines go on in the next line */
  wrap: boolean;
  /** the words that changed inside a line are marked */
  words: boolean;
  /** everything of the file, not only around the changes */
  whole: boolean;
  /** lines that only bring something in are left out */
  noImports: boolean;
}

const DEFAULT_PREFS: Prefs = { flat: false, diffMode: "unified", ignoreWs: false, showIgnored: false, listWidth: 304, syntax: true, wrap: true, words: true, whole: false, noImports: false };

function loadPrefs(): Prefs {
  try {
    const v = JSON.parse(ls()?.getItem(PREFS_KEY) ?? "{}");
    return {
      flat: typeof v.flat === "boolean" ? v.flat : DEFAULT_PREFS.flat,
      diffMode: v.diffMode === "side" ? "side" : "unified",
      ignoreWs: v.ignoreWs === true,
      showIgnored: v.showIgnored === true,
      syntax: v.syntax !== false,
      wrap: v.wrap !== false,
      words: v.words !== false,
      whole: v.whole === true,
      noImports: v.noImports === true,
      listWidth: typeof v.listWidth === "number" ? Math.min(640, Math.max(260, v.listWidth)) : DEFAULT_PREFS.listWidth,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

/** What belongs to one worktree and is kept while the page is closed. */
export interface WtState {
  sel: Selection;
  /** paths the selection has already been decided for */
  seen: Set<string>;
  message: string;
  amend: boolean;
  /** the message written before 修正上一次提交 was ticked */
  draft: string;
  /** the commit 修正上一次提交 was ticked for, with the message it had */
  amendOf: { hash: string; message: string } | null;
  /** the file whose diff is open */
  openFile: string | null;
  /** folded keys of the list */
  collapsed: Set<string>;
}

const blankWt = (): WtState => ({ sel: { checked: {}, partial: {} }, seen: new Set(), message: "", amend: false, draft: "", amendOf: null, openFile: null, collapsed: new Set() });

export interface GitOp {
  id: string;
  label: string;
  path: string;
  /** the last line git printed ("Receiving objects: 45%") */
  line: string;
  startedAt: number;
}

const KEPT_KEY = "kovra.git.kept";

function loadKept(): Record<string, string[]> {
  try {
    const v = JSON.parse(ls()?.getItem(KEPT_KEY) ?? "{}");
    return Object.fromEntries(Object.entries(v).filter((e): e is [string, string[]] => Array.isArray(e[1]) && e[1].every((x) => typeof x === "string")));
  } catch {
    return {};
  }
}

function setKept(path: string, change: (shas: string[]) => string[]) {
  const { [norm(path)]: had = [], ...rest } = useGitUi.getState().kept;
  const now = change(had);
  const kept = now.length ? { ...rest, [norm(path)]: now } : rest;
  useGitUi.setState({ kept });
  try {
    ls()?.setItem(KEPT_KEY, JSON.stringify(kept));
  } catch {
    /* known until the window closes */
  }
}

export const keptOf = (path: string): string | null => useGitUi.getState().kept[norm(path)]?.slice(-1)[0] ?? null;
/** The local changes of the worktree are in the stash `sha`. */
export const keep = (path: string, sha: string) => setKept(path, (l) => [...l.filter((x) => x !== sha), sha]);
/** They came back, or the user does not want them. */
export const forgetKept = (path: string, sha: string) => setKept(path, (l) => l.filter((x) => x !== sha));
export const useKept = (path: string): string | null => useGitUi((s) => s.kept[norm(path)]?.slice(-1)[0]) ?? null;

/** A dialog of the Git page (shown by `GitDialogs`). */
export type GitDialog =
  | { kind: "newBranch"; path: string; base?: string; name?: string }
  | { kind: "rename"; path: string; name: string; hasUpstream: boolean }
  | { kind: "checkoutRef"; path: string }
  | { kind: "smart"; path: string; req: GitCheckoutRequest; files: string[]; from: string; label: string }
  | { kind: "update"; path: string }
  | { kind: "push"; path: string; branch?: string; force?: boolean; note?: string; /** push only up to this commit (full hash) */ upto?: string }
  | { kind: "reset"; path: string; target: string }
  | { kind: "reword"; path: string; hash: string; message: string; above: number }
  | { kind: "tag"; path: string; hash: string }
  | { kind: "revert"; path: string; hash: string; parents: { hash: string; subject: string }[] }
  | { kind: "stash"; path: string; /** only these files */ files?: string[] }
  | { kind: "unstash"; path: string; sha: string; pop?: boolean }
  | { kind: "stashBranch"; path: string; sha: string; message: string }
  | { kind: "stashRefused"; path: string; sha: string; message: string; files: string[]; output: string }
  | { kind: "conflicts"; path: string }
  | { kind: "rebase"; path: string; hash: string; /** the rebase dialog: the commits of `upstream..HEAD` go onto `onto` */ upstream?: string; onto?: string }
  | { kind: "squash"; path: string; hashes: string[] }
  | { kind: "dropCommits"; path: string; hashes: string[] }
  | { kind: "merge"; path: string; target?: string }
  | { kind: "rebaseOnto"; path: string; target?: string }
  | { kind: "shelve"; path: string; files: string[] }
  | { kind: "patchCreate"; path: string; source: { kind: "changes"; files: string[] } | { kind: "commits"; hashes: string[] } | { kind: "shelf"; id: string; name: string } }
  | { kind: "patchApply"; path: string; text?: string }
  | { kind: "branchFiles"; path: string; files: string[]; mode: "compare" | "get" }
  | { kind: "continueDirty"; path: string; files: string[]; stop: string }
  | { kind: "gotoRef"; path: string }
  | { kind: "remotes"; path: string }
  | { kind: "compareRefs"; path: string }
  | { kind: "tagDelete"; path: string; name: string }
  | { kind: "tagPush"; path: string; name: string }
  | { kind: "rejected"; path: string; branch: string; /** the branch that is checked out */ current: string | null; remote: string; target: string; behind: number | null; stale: boolean; tags: boolean; setUpstream: boolean; force: boolean };

/** A closable tab of the Git page that shows one file: the viewer (`file`) or its history (`history`); the tab is `view:<id>`. */
export interface ViewTab {
  id: string;
  kind: "file" | "history";
  /** the file as it is named at `rev` (or in the worktree) */
  file: string;
  /** a commit (the version shown), `null`: the file in the worktree */
  rev: string | null;
  /** Annotate is on when the tab opens */
  annotate?: boolean;
  /** scroll to this line (1-based) when the tab opens */
  line?: number;
  /** the history tab: the name the file has in the worktree now (the history is asked for that name) */
  now?: string;
}

export const MAX_VIEWS = 8;

/** A compare tab of the Git page (`cmp:<id>`). */
export interface CompareTab {
  id: string;
  /**
   * `branch`: <x> against the current branch; `worktree`: <x> against the files in the worktree; `commit`: what the commit <x> changed
   * (against its first parent); `commits`: the commit <y> (older) against the commit <x>
   */
  kind: "branch" | "worktree" | "commit" | "commits" | "refs";
  x: string;
  /** the older commit of `commits` */
  y?: string;
  /** what <x> is called in the title (a short hash) */
  label?: string;
  /** `worktree`: only these files (the compare of the selected files with a branch) */
  paths?: string[];
  /** the other side, for the title ("main" or the short hash) */
  cur: string;
}

export const MAX_COMPARES = 5;

interface GitUi extends Prefs {
  dialog: GitDialog | null;
  setDialog: (d: GitDialog | null) => void;
  /** the branch popup is open */
  popupOpen: boolean;
  setPopup: (v: boolean) => void;
  compares: Record<string, CompareTab[]>;
  views: Record<string, ViewTab[]>;
  per: Record<string, WtState>;
  ops: Record<string, GitOp>;
  /** the Git console is open */
  consoleOpen: boolean;
  /** bumped when the page should read the status again */
  tick: number;
  /** bumped when the log should be read again (something wrote to the repository) */
  logTick: number;
  bumpLog: () => void;
  /** a commit the log should select once it has it (the new hash of a reworded commit) */
  logFocus: { path: string; hash: string; n: number } | null;
  focusLogCommit: (path: string, hash: string) => void;
  /** the merge tool is open on this file of the worktree (it fills the Git page) */
  merge: { path: string; file: string } | null;
  setMerge: (m: { path: string; file: string } | null) => void;
  /** bumped when the stash list should be read again */
  stashTick: number;
  wantShelf: boolean;
  bumpStash: () => void;
  /** bumped when 继续 of the state bar should take the focus (the last conflict was settled) */
  continueTick: number;
  focusContinue: () => void;
  /** bumped when the commit message box should take the focus (Alt+0) */
  focusTick: number;
  focusMessage: () => void;
  setPrefs: (p: Partial<Prefs>) => void;
  wt: (path: string) => WtState;
  patchWt: (path: string, p: Partial<WtState> | ((s: WtState) => Partial<WtState>)) => void;
  reconcileWt: (path: string, entries: GitStatusEntry[]) => void;
  /** worktree → the stashes with local changes that an operation set aside there and that did not come back, the newest last (`gitkept.ts`) */
  kept: Record<string, string[]>;
  setConsole: (v: boolean) => void;
  bump: () => void;
}

export const useGitUi = create<GitUi>((set, get) => ({
  ...loadPrefs(),
  dialog: null,
  setDialog: (dialog) => set({ dialog }),
  popupOpen: false,
  setPopup: (popupOpen) => set({ popupOpen }),
  compares: {},
  views: {},
  per: {},
  ops: {},
  kept: loadKept(),
  consoleOpen: false,
  tick: 0,
  logTick: 0,
  bumpLog: () => set((s) => ({ logTick: s.logTick + 1 })),
  logFocus: null,
  focusLogCommit: (path, hash) => set((s) => ({ logFocus: { path, hash, n: (s.logFocus?.n ?? 0) + 1 } })),
  merge: null,
  setMerge: (merge) => set({ merge }),
  stashTick: 0,
  /** the 储藏与搁置 tab shows the shelf the next time it is looked at (the 查看 of the toast of a shelve) */
  wantShelf: false,
  bumpStash: () => set((s) => ({ stashTick: s.stashTick + 1 })),
  continueTick: 0,
  focusContinue: () => set((s) => ({ continueTick: s.continueTick + 1 })),
  focusTick: 0,
  focusMessage: () => set((s) => ({ focusTick: s.focusTick + 1 })),
  setPrefs(p) {
    set(p);
    const { flat, diffMode, ignoreWs, showIgnored, listWidth, syntax, wrap, words, whole, noImports } = get();
    try {
      ls()?.setItem(PREFS_KEY, JSON.stringify({ flat, diffMode, ignoreWs, showIgnored, listWidth, syntax, wrap, words, whole, noImports }));
    } catch {
      /* not remembered */
    }
  },
  wt: (path) => get().per[norm(path)] ?? blankWt(),
  patchWt(path, p) {
    const k = norm(path);
    set((s) => {
      const cur = s.per[k] ?? blankWt();
      return { per: { ...s.per, [k]: { ...cur, ...(typeof p === "function" ? p(cur) : p) } } };
    });
  },
  reconcileWt(path, entries) {
    const cur = get().wt(path);
    const r = reconcile(cur.sel, cur.seen, entries.filter((e) => e.kind !== "ignored"));
    // nothing decided is lost: only touch the state when something changed
    const same = JSON.stringify(r.sel) === JSON.stringify(cur.sel) && r.seen.size === cur.seen.size && [...r.seen].every((x) => cur.seen.has(x));
    if (!same) get().patchWt(path, { sel: r.sel, seen: r.seen });
  },
  setConsole: (consoleOpen) => set({ consoleOpen }),
  bump: () => set((s) => ({ tick: s.tick + 1 })),
}));

// ---- the message being written: something else may take its place in the box, it is never gone -----------------------

/** The storage of the messages that were written in a worktree and not committed (the pure functions know one key). */
const typedStore = (path: string) => {
  const key = (k: string) => `${k}:${norm(path)}`;
  return { getItem: (k: string) => ls()?.getItem(key(k)) ?? null, setItem: (k: string, v: string) => ls()?.setItem(key(k), v) };
};
/** Messages that were in the box of the commit panel and made room for another one, the newest first (提交消息历史 lists them). */
export const typedMessages = (path: string): string[] => loadHistory(typedStore(path));
export function rememberTyped(path: string, message: string) {
  if (message.trim()) saveHistory(typedStore(path), pushHistory(typedMessages(path), message));
}

/** 修正上一次提交 ticked: the box shows the message of the commit, what was written so far waits in `draft`. */
export function startAmend(path: string, last: GitLastCommit | null | undefined) {
  const { wt, patchWt } = useGitUi.getState();
  if (wt(path).amend) {
    if (last && wt(path).amendOf?.hash === last.hash) return;
    stopAmend(path);
  }
  patchWt(path, (s) => ({ amend: true, draft: s.message, message: last?.message ?? s.message, amendOf: last ? { hash: last.hash, message: last.message } : null }));
}

/** …and unticked: what was written before is back; a changed message of the commit is kept in the history. */
export function stopAmend(path: string) {
  const { wt, patchWt } = useGitUi.getState();
  const s = wt(path);
  if (!s.amend) return;
  if (s.message.trim() !== (s.amendOf?.message ?? "").trim()) rememberTyped(path, s.message);
  patchWt(path, { amend: false, message: s.draft, draft: "", amendOf: null });
}

/** The last commit is `last` now. When 修正上一次提交 was ticked for another one it is unticked (a checkout, an abort, a commit in a terminal …). */
export function settleAmend(path: string, last: GitLastCommit | null): boolean {
  const s = useGitUi.getState().wt(path);
  if (!s.amend || !s.amendOf || s.amendOf.hash === last?.hash) return false;
  stopAmend(path);
  return true;
}

/** Put the message that git or Kovra prepared for the next commit into the box, unless the user has written one: then it waits in the history. */
export function offerMessage(path: string, message: string): boolean {
  stopAmend(path);
  const { wt, patchWt } = useGitUi.getState();
  const own = wt(path).message;
  if (own.trim() && own.trim() !== message.trim()) {
    rememberTyped(path, message);
    return false;
  }
  patchWt(path, { message });
  return true;
}

// ---- events -------------------------------------------------------------------------------------

let wired = false;
/** `git-progress` lines for the running operations, `git-changed` from the watcher of the open worktree. Safe to call twice. */
export function initGitEvents() {
  if (wired) return;
  wired = true;
  void api.on("git-progress", (p) => {
    useGitUi.setState((s) => (s.ops[p.op_id] ? { ops: { ...s.ops, [p.op_id]: { ...s.ops[p.op_id], line: p.line } } } : s));
  });
  void api.on("git-changed", (c) => {
    const here = useStore.getState().gitPage;
    if (here && norm(here.path) === norm(c.path) && document.visibilityState === "visible") useGitUi.getState().bump();
  });
}

// ---- running operations -------------------------------------------------------------------------

let opSeq = 0;
/**
 * What an error about reading a repository means, in whichever language the backend wrote it (it follows the language
 * setting): not a repository, gone (the folder or the repository left the project), or something else.
 */
export function repoFailure(error: string): "not-repo" | "gone" | null {
  const e = error.toLowerCase();
  if (e.includes("不是 git 仓库") || e.includes("not a git repository")) return "not-repo";
  if (e.includes("目录不存在") || e.includes("不是这个项目的仓库") || e.includes("does not exist") || e.includes("of this project")) return "gone";
  return null;
}

export const newOpId = () => `git-op-${Date.now().toString(36)}-${++opSeq}`;

/** Run `go` as an operation of `path`: the page shows its progress and 取消 until it ends. */
export async function withOp<T>(path: string, label: string, go: (id: string) => Promise<T>): Promise<T> {
  const id = newOpId();
  useGitUi.setState((s) => ({ ops: { ...s.ops, [id]: { id, label, path, line: "", startedAt: Date.now() } } }));
  try {
    return await go(id);
  } finally {
    useGitUi.setState((s) => {
      const { [id]: _gone, ...rest } = s.ops;
      void _gone;
      return { ops: rest };
    });
  }
}

export const cancelOp = (id: string) => void api.gitCancel(id).catch(() => undefined);

export const opsOf = (ops: Record<string, GitOp>, path: string) => Object.values(ops).filter((o) => norm(o.path) === norm(path));

/** The confirm dialog as a question: true for the confirm button, false for anything else. */
export function ask(c: Omit<ConfirmState, "onConfirm" | "onCancel">): Promise<boolean> {
  return new Promise((resolve) => useStore.getState().askConfirm({ ...c, onConfirm: () => resolve(true), onCancel: () => resolve(false) }));
}

const AUTH_TEXT = () => t("需要登录，请先在终端里执行一次 git fetch 完成认证");

/** Toast for the end of a fetch / push / update, with the git output to unfold. */
function syncToast(kind: string, path: string, r: GitSyncResult, extra = "") {
  const st = useStore.getState();
  const what = kind === "fetch" ? t("获取") : kind === "push" ? t("推送") : t("更新");
  if (r.cancelled) return st.notify(t("已取消{what}", { what }));
  if (!r.ok) {
    const actions = r.auth ? [{ label: t("在终端里打开"), fn: () => void st.openIn("terminal", [path]), primary: true }] : undefined;
    return st.notify(r.auth ? t("{what}失败：{AUTH_TEXT}", { what, AUTH_TEXT: AUTH_TEXT() }) : t("{what}失败", { what }), "error", undefined, { output: r.output, actions });
  }
  const text =
    kind === "fetch" ? fetchText(r.fetched) : kind === "push" ? (r.set_upstream ? t("已推送，并把上游设为 {p0}", { p0: r.command.replace(/^git push -u /, "").replace(" ", "/") }) : t("已推送")) : /up to date/i.test(r.output) ? t("已经是最新") : t("已更新");
  st.notify(text + extra, "info", undefined, { output: r.output, life: r.output ? 7000 : undefined });
}

/** 获取 / 推送 / 更新 the worktree `path`. Resolves with the result (also when git refused). */
export async function runSync(kind: "fetch" | "push" | "update", path: string): Promise<GitSyncResult | null> {
  const st = useStore.getState();
  const pid = st.projectId;
  if (!pid) return null;
  const label = kind === "fetch" ? t("正在获取…") : kind === "push" ? t("正在推送…") : t("正在更新…");
  try {
    if (kind === "update") {
      // an update changes the files: the services of the directory restart around it
      const running = await api.gitRunning(pid, path);
      if (running.length) {
        const ok = await ask({
          title: t("更新会重启正在运行的服务"),
          body: t("{p0} 正在这个工作树里运行。更新会先停止它们，更新完成后按原来的状态重新启动，避免读到半新半旧的文件。", { p0: running.join(sep()) }),
          confirmLabel: t("更新并重启"),
        });
        if (!ok) return null;
      }
    }
    const res = await withOp(path, label, (id) => api.gitSync(pid, path, kind, id));
    const extra = res.restarted.length ? t("，已重启 {p0}", { p0: res.restarted.join(sep()) }) : "";
    syncToast(kind, path, res.sync, extra);
    useGitUi.getState().bump();
    useGitUi.getState().bumpLog();
    if (kind !== "push") void useStore.getState().refresh();
    return res.sync;
  } catch (e) {
    useStore.getState().notify(msg(e), "error");
    useGitUi.getState().bump();
    return null;
  }
}

// ---- commit ---------------------------------------------------------------------------------------

export interface CommitInput {
  path: string;
  entries: GitStatusEntry[];
  status: GitStatus;
  message: string;
  amend: boolean;
  push: boolean;
  noVerify: boolean;
  signoff?: boolean;
}

export type CommitEnd = { kind: "ok"; outcome: GitCommitOutcome } | { kind: "hook"; output: string } | { kind: "error" };

/** The files of the commit: whole ones, and for a half ticked file the patch of its ticked blocks (read again, checked against the diff the ticks were made on). */
async function commitFiles(pid: string, path: string, entries: GitStatusEntry[], sel: Selection): Promise<GitCommitFile[]> {
  const out: GitCommitFile[] = [];
  for (const e of includedFiles(entries, sel)) {
    const p = sel.partial[e.path];
    if (fileCheck(e.path, sel) === "some" && p) {
      const d = await api.gitFileDiff(pid, path, e.path, e.from);
      const m = computeDiff(d.old_text, d.new_text);
      if (!m || textSig(d.old_text, d.new_text) !== p.sig) throw t("{path} 在勾选块之后又更改了，请重新检查它的勾选", { path: e.path });
      const patch = buildPatch(e.path, m, new Set(p.on));
      if (!patch) throw t("{path} 没有勾选任何块", { path: e.path });
      out.push({ path: e.path, from: e.from, patch });
    } else out.push({ path: e.path, from: e.from });
  }
  return out;
}

/** Commit what is ticked (optionally pushing). Notifies; the page refreshes itself. */
export async function commitSelected(c: CommitInput): Promise<CommitEnd> {
  const st = useStore.getState();
  const pid = st.projectId;
  if (!pid) return { kind: "error" };
  const ui = useGitUi.getState();
  try {
    const { sel, amendOf } = ui.wt(c.path);
    if (c.amend && amendOf) {
      const last = await api.gitLastCommit(pid, c.path);
      if (settleAmend(c.path, last)) throw t("最近一次提交已经不是 {short} 了，没有修正它。你写的消息还在，看一下再提交", { short: amendOf.hash.slice(0, 7) });
    }
    const files = await commitFiles(pid, c.path, c.entries, c.status.operation === "merge" ? mergeSelection(sel, c.entries) : sel);
    const out = await withOp(c.path, c.push ? t("正在提交并推送…") : t("正在提交…"), (id) =>
      api.gitCommit(pid, c.path, { message: c.message, amend: c.amend, no_verify: c.noVerify, push: c.push, signoff: !!c.signoff, files }, id),
    );
    if (out.status === "hook_failed") return { kind: "hook", output: out.output };
    // what was committed is no longer ticked; the next status decides about the rest
    const committed = new Set(files.map((f) => f.path));
    ui.patchWt(c.path, (s) => ({
      // (an amend: the message that was written before; otherwise whatever was typed while the commit ran)
      message: s.amend ? s.draft : s.message.trim() === c.message.trim() ? "" : s.message,
      amend: false,
      draft: "",
      amendOf: null,
      sel: { checked: Object.fromEntries(Object.entries(s.sel.checked).filter(([k]) => !committed.has(k))), partial: Object.fromEntries(Object.entries(s.sel.partial).filter(([k]) => !committed.has(k))) },
      seen: new Set([...s.seen].filter((k) => !committed.has(k))),
    }));
    const short = out.hash?.slice(0, 7) ?? "";
    // a merge ends with this commit: what was set aside when it started can come back
    const local = c.status.operation === "merge" ? await localChangesAfter(c.path, {}) : null;
    const title = `${c.amend ? t("已修正提交") : t("已提交")} ${short} ${subjectOf(c.message)}`.trim() + (local?.note ?? "");
    if (out.push) {
      const p = out.push;
      if (p.ok) {
        const where = p.set_upstream ? t("；这个分支还没有上游，已用 {command} 推送并设置上游", { command: p.command }) : t("；已推送");
        st.notify(`${title}${where}`, "info", undefined, { output: [out.output, p.output].filter(Boolean).join("\n\n"), life: 8000 });
      } else if (p.cancelled) st.notify(t("{title}；推送已取消，提交保留在本地", { title }), "info", undefined, { output: out.output });
      else
        st.notify(t("{title}，但推送失败{p1}", { title, p1: p.auth ? `${colon()}${AUTH_TEXT()}` : "" }), "error", undefined, {
          output: p.output,
          actions: p.auth ? [{ label: t("在终端里打开"), fn: () => void st.openIn("terminal", [c.path]), primary: true }] : undefined,
        });
    } else st.notify(title, "info", undefined, { output: out.output, life: local?.kept ? undefined : 6000, actions: local?.actions });
    useGitUi.getState().bump();
    void st.refresh();
    return { kind: "ok", outcome: out };
  } catch (e) {
    st.notify(msg(e), "error");
    useGitUi.getState().bump();
    return { kind: "error" };
  }
}


const BLANK_WT = blankWt();
/** The state of one worktree (a stable blank one when nothing was kept yet). */
export const useWt = (path: string): WtState => useGitUi((s) => s.per[norm(path)]) ?? BLANK_WT;
