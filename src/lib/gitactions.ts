// The branch operations of the Git page as functions that ask, run, notify and refresh: checkout (smart /
// force), create / rename / delete, update project, merge / rebase, push, compare tabs, the merge / rebase in progress.

import { api } from "./api";
import { copyText } from "./clipboard";
import { depsText, installCommand, loadMethod, repoKey, saveMethod, updateText } from "./gitbranches";
import { ask, cancelOp, MAX_COMPARES, MAX_VIEWS, runSync, useGitUi, withOp, type CompareTab, type ViewTab } from "./gitstore";
import { localChanges, localChangesAfter } from "./gitkept";
import { useStore } from "./store";
import type { GitCheckoutOutcome, GitCheckoutRequest, GitDepHint, GitFlow, GitIntegrateRequest, GitPushRequest, GitUpdateMethod } from "./types";
import { sep, t } from "./i18n.ts";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const st = () => useStore.getState();
const ui = () => useGitUi.getState();
const AUTH_TEXT = () => t("需要登录，请先在终端里执行一次 git fetch 完成认证");

function ls(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

/** The key that remembers choices of the repository whose worktree is `path` (the page's repository). */
export function keyFor(path: string): string {
  const s = st();
  const g = s.gitPage;
  const repo = g && norm(g.path) === norm(path) ? g.repo : (s.projects.find((p) => p.id === s.projectId)?.repos.find((r) => norm(r.path) === norm(path))?.name ?? path);
  return repoKey(s.projectId ?? "", repo);
}

/** After anything that changed the repository: the page reads again, the environments too. */
export function refreshAll() {
  ui().bump();
  ui().bumpLog();
  void st().refresh();
}

/** The services that run in the worktree are stopped and started again around the operation: say so first. */
export async function confirmRestart(path: string, what: string): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  let running: string[] = [];
  try {
    running = await api.gitRunning(pid, path);
  } catch {
    return true;
  }
  if (!running.length) return true;
  return ask({
    title: t("{what}会重启正在运行的服务", { what }),
    body: t("{p0} 正在这个工作树里运行。{what}会先停止它们，完成后按原来的状态重新启动，避免读到半新半旧的文件。", { p0: running.join(sep()), what }),
    confirmLabel: t("{what}并重启", { what }),
  });
}

/** The notification about changed dependency files, with the install command to copy when there is one. */
export function notifyDeps(deps: GitDepHint[]) {
  if (!deps.length) return;
  const cmd = installCommand(deps);
  st().notify(depsText(deps), "info", undefined, {
    life: 12_000,
    actions: cmd ? [{ label: t("复制安装命令"), fn: () => void copyText(cmd) }] : undefined,
  });
}

export const restartedText = (r: string[]) => (r.length ? t("，已重启 {p0}", { p0: r.join(sep()) }) : "");

// ---- checkout -------------------------------------------------------------------------------------------

/** Check out (or create) a branch; asks when services run there, and offers 智能签出 / 强制签出 when local changes are in the way. */
export async function checkout(path: string, req: GitCheckoutRequest, label?: string, confirmed = false): Promise<GitCheckoutOutcome | null> {
  const pid = st().projectId;
  if (!pid) return null;
  const changesFiles = !(req.kind === "create" && req.checkout === false);
  if (changesFiles && !confirmed && (req.strategy ?? "normal") === "normal" && !(await confirmRestart(path, t("签出")))) return null;
  try {
    const res = await withOp(path, t("正在签出…"), () => api.gitCheckout(pid, path, req));
    refreshAll();
    return await afterCheckout(path, req, res, label);
  } catch (e) {
    st().notify(msg(e), "error");
    refreshAll();
    return null;
  }
}

async function afterCheckout(path: string, req: GitCheckoutRequest, res: GitFlow<GitCheckoutOutcome>, label?: string): Promise<GitCheckoutOutcome> {
  const o = res.outcome;
  const s = st();
  if (o.status === "would_overwrite") {
    const g = s.gitPage;
    const from = g && norm(g.path) === norm(path) ? t("当前分支") : t("当前");
    ui().setDialog({ kind: "smart", path, req, files: o.files, from, label: label ?? req.target });
    return o;
  }
  if (o.unchanged) {
    if (req.kind === "create" && req.checkout === false) s.notify(t("已创建分支 {target}", { target: req.target }));
    else s.notify(t("已经在 {p0} 上", { p0: o.branch ?? req.target }));
    return o;
  }
  const where = o.detached ? t("已签出 {target}（detached HEAD：不在任何分支上，新的提交不属于任何分支）", { target: req.target }) : req.kind === "create" ? t("已创建并签出分支 {branch}", { branch: o.branch }) : t("已签出 {branch}", { branch: o.branch });
  const local = localChanges(path, o, t("；本地更改已先储藏、签出后恢复"));
  if (local.kept) {
    s.notify(where + local.note, "error", undefined, {
      output: o.output,
      actions: [...local.actions, { label: t("查看更改"), fn: () => s.openGit("commit", undefined, path), primary: !local.actions.length }],
    });
  } else {
    const smart = local.note || (req.strategy === "force" ? t("；本地更改已丢弃") : "");
    s.notify(where + smart + restartedText(res.restarted), "info", undefined, { output: o.output, life: o.output ? 6000 : undefined });
  }
  notifyDeps(res.deps);
  if (o.ff) {
    const ff = o.ff;
    const yes = await ask({ title: t("快进本地分支？"), body: t("本地的 {branch} 比 {remote_ref} 落后 {behind} 个提交，没有自己的提交。要把它快进到 {remote_ref} 吗？", { branch: o.branch, remote_ref: ff.remote_ref, behind: ff.behind }), confirmLabel: t("快进") });
    if (yes) await integrate(path, { kind: "ff", target: ff.remote_ref }, t("快进"));
  }
  return o;
}

/** 强制签出: asks once more, then checks out with `git switch -f`. */
export async function forceCheckout(path: string, req: GitCheckoutRequest, files: string[]): Promise<void> {
  const shown = files.slice(0, 8).join(sep()) + (files.length > 8 ? t(" 等 {filesCount} 个文件", { filesCount: files.length }) : "");
  const ok = await ask({ title: t("强制签出？"), body: t("{p0}更改会丢失，不能恢复。", { p0: shown ? t("{shown} 的", { shown }) : t("本地的") }), confirmLabel: t("强制签出"), danger: true });
  if (ok) await checkout(path, { ...req, strategy: "force" });
}

// ---- create / rename / delete ---------------------------------------------------------------------------

export async function renameBranch(path: string, from: string, to: string): Promise<string | null> {
  const pid = st().projectId;
  if (!pid) return t("没有打开的项目");
  try {
    const up = await api.gitBranchRename(pid, path, from, to);
    st().notify(t("已把分支 {from} 重命名为 {to}{p2}", { from, to, p2: up ? t("（远程分支不会改名）") : "" }));
    refreshAll();
    return null;
  } catch (e) {
    return msg(e);
  }
}

export async function deleteBranch(path: string, name: string, cur: string): Promise<void> {
  const pid = st().projectId;
  if (!pid) return;
  const s = st();
  try {
    let force = false;
    let o = await api.gitBranchDelete(pid, path, name, false);
    if (o.status === "unmerged") {
      const ok = await ask({
        title: t("删除没有合并的分支？"),
        body: t("'{name}' 有 {unmerged} 个提交没有合并到 '{cur}'，删除后只能通过「恢复」找回。", { name, unmerged: o.unmerged, cur }),
        confirmLabel: t("强制删除"),
        danger: true,
      });
      if (!ok) return;
      force = true;
      o = await api.gitBranchDelete(pid, path, name, true);
    }
    const remote = o.remote;
    s.notify(t("已删除分支 {name}{p1}", { name, p1: force ? t("（未合并）") : "" }), "info", undefined, {
      life: 10_000,
      actions: [
        {
          label: t("恢复"),
          primary: true,
          fn: () => {
            api
              .gitBranchRestore(pid, path, name, o.sha)
              .then(() => {
                st().notify(t("已恢复分支 {name}", { name }));
                refreshAll();
              })
              .catch((e) => st().notify(msg(e), "error"));
          },
        },
        ...(remote ? [{ label: t("同时删除远程分支 {remote}…", { remote }), fn: () => void deleteRemoteBranch(path, remote) }] : []),
      ],
    });
    refreshAll();
  } catch (e) {
    s.notify(msg(e), "error");
    refreshAll();
  }
}

/** `git push <remote> --delete <branch>` after a confirmation in danger red. `full` is `origin/x`. */
export async function deleteRemoteBranch(path: string, full: string): Promise<void> {
  const pid = st().projectId;
  if (!pid) return;
  const at = full.indexOf("/");
  const remote = full.slice(0, at);
  const branch = full.slice(at + 1);
  const ok = await ask({ title: t("删除远程分支？"), body: t("远程仓库 {remote} 上的分支 {branch} 会被删除，所有人都会受影响。", { remote, branch }), confirmLabel: t("删除远程分支"), danger: true });
  if (!ok) return;
  try {
    const r = await withOp(path, t("正在删除远程分支…"), (id) => api.gitRemoteBranchDelete(pid, path, remote, branch, id));
    reportSimple(t("删除远程分支"), path, r, t("已删除远程分支 {full}", { full }));
  } catch (e) {
    st().notify(msg(e), "error");
  }
  refreshAll();
}

function reportSimple(what: string, path: string, r: { ok: boolean; cancelled: boolean; auth: boolean; output: string }, done: string) {
  const s = st();
  if (r.cancelled) return s.notify(t("已取消{what}", { what }));
  if (!r.ok) {
    const actions = r.auth ? [{ label: t("在终端里打开"), fn: () => void s.openIn("terminal", [path]), primary: true }] : undefined;
    return s.notify(r.auth ? t("{what}失败：{AUTH_TEXT}", { what, AUTH_TEXT: AUTH_TEXT() }) : t("{what}失败", { what }), "error", undefined, { output: r.output, actions });
  }
  s.notify(done, "info", undefined, { output: r.output, life: r.output ? 6000 : undefined });
}

/** 更新 a branch: the current one is the whole 更新项目; another one is fast-forwarded with `git fetch <remote> <b>:<b>`. */
export async function updateBranch(path: string, name: string, current: boolean): Promise<void> {
  if (current) return updateProject(path);
  const pid = st().projectId;
  if (!pid) return;
  try {
    const r = await withOp(path, t("正在更新分支…"), (id) => api.gitUpdateBranch(pid, path, name, id));
    reportSimple(t("更新分支"), path, r, t("已把 {name} 快进到上游", { name }));
  } catch (e) {
    st().notify(msg(e), "error");
  }
  refreshAll();
}

// ---- update project ---------------------------------------------------------------------------------------

/** 更新项目: asks 合并 / 变基 the first time (and remembers when asked to), then runs. */
export async function updateProject(path: string, forceAsk = false): Promise<void> {
  const key = keyFor(path);
  const method = forceAsk ? null : loadMethod(ls(), key);
  if (!method) {
    ui().setDialog({ kind: "update", path });
    return;
  }
  await runUpdate(path, method);
}

export function rememberMethod(path: string, m: GitUpdateMethod | null) {
  saveMethod(ls(), keyFor(path), m);
}

export async function runUpdate(path: string, method: GitUpdateMethod): Promise<void> {
  const pid = st().projectId;
  if (!pid) return;
  if (!(await confirmRestart(path, t("更新")))) return;
  const s = st();
  try {
    const res = await withOp(path, t("正在更新…"), (id) => api.gitUpdateProject(pid, path, method, id));
    const o = res.outcome;
    const local = localChanges(path, o, t("；本地更改已先储藏、更新后恢复"), o.conflicts);
    if (o.sync.cancelled) s.notify(t("已取消更新") + (local.kept ? local.note : ""), local.kept ? "error" : "info", undefined, { actions: local.actions });
    else if (!o.sync.ok && !o.conflicts) {
      const actions = o.sync.auth ? [{ label: t("在终端里打开"), fn: () => void s.openIn("terminal", [path]), primary: !local.actions.length }] : [];
      s.notify((o.sync.auth ? t("更新失败：{AUTH_TEXT}", { AUTH_TEXT: AUTH_TEXT() }) : t("更新失败")) + (local.kept ? local.note : ""), "error", undefined, { output: o.sync.output, actions: [...local.actions, ...actions] });
    } else if (o.conflicts || local.kept) {
      s.notify(updateText(o) + local.note, "error", undefined, { output: o.sync.output, actions: [...local.actions, { label: t("查看更改"), fn: () => s.openGit("commit", undefined, path), primary: !local.actions.length }] });
    } else {
      s.notify(updateText(o) + local.note + restartedText(res.restarted), "info", undefined, {
        output: o.sync.output,
        life: 8000,
        actions: o.commits ? [{ label: t("查看日志"), fn: () => s.openGit("log", undefined, path) }] : undefined,
      });
    }
    notifyDeps(res.deps);
  } catch (e) {
    s.notify(msg(e), "error");
  }
  refreshAll();
}

// ---- merge, rebase ---------------------------------------------------------------------------------------

/** Merge / rebase / fast-forward / checkout-and-rebase; local changes in the way are offered a smart run. Resolves true when it finished without conflicts. */
export async function integrate(path: string, req: GitIntegrateRequest, what: string): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  if (!(await confirmRestart(path, what))) return false;
  const s = st();
  try {
    const res = await withOp(path, t("正在{what}…", { what }), () => api.gitIntegrate(pid, path, req));
    const o = res.outcome;
    if (o.status === "would_overwrite") {
      const shown = o.files.slice(0, 8).join(sep()) + (o.files.length > 8 ? t(" 等 {filesCount} 个文件", { filesCount: o.files.length }) : "");
      const ok = await ask({ title: t("本地更改挡住了{what}", { what }), body: t("{p0} 和要{what}的内容冲突。可以先把本地更改储藏起来，{what}完成后再恢复。", { p0: shown || t("本地的更改"), what }), confirmLabel: t("储藏后继续") });
      refreshAll();
      return ok ? integrate(path, { ...req, smart: true }, what) : false;
    }
    if (o.status === "conflict") {
      s.notify(t("{what}遇到冲突：解决冲突后点页顶的「继续」，或「中止」", { what }) + localChanges(path, o, "", true).note, "error", undefined, {
        output: o.output,
        actions: [{ label: t("查看更改"), fn: () => s.openGit("commit", undefined, path), primary: true }],
      });
      refreshAll();
      return false;
    }
    const local = localChanges(path, o, t("；本地更改已先储藏、完成后恢复"));
    s.notify(t("{what}完成{p1}{restartedText}", { what, p1: local.note, restartedText: restartedText(res.restarted) }), local.kept ? "error" : "info", undefined, { output: o.output, life: o.output && !local.kept ? 6000 : undefined, actions: local.actions });
    notifyDeps(res.deps);
    refreshAll();
    return !local.kept;
  } catch (e) {
    s.notify(msg(e), "error");
    refreshAll();
    return false;
  }
}

/** 中止 the merge / rebase / cherry-pick in progress (after a confirmation). */
export async function abortOperation(path: string, kind: string): Promise<void> {
  const pid = st().projectId;
  if (!pid) return;
  const name = kind === "merge" ? t("合并") : kind === "rebase" ? t("变基") : kind === "revert" ? t("还原") : kind === "am" ? t("应用补丁") : t("优选");
  const ok = await ask({ title: t("中止{name}？", { name }), body: t("{name}到目前为止的结果会被丢弃，分支回到{name}之前的样子。已经解决的冲突也会还原。", { name }), confirmLabel: t("中止{name}", { name }), danger: true });
  if (!ok) return;
  if (!(await confirmRestart(path, t("中止{name}", { name })))) return;
  try {
    const res = await withOp(path, t("正在中止{name}…", { name }), () => api.gitOpAbort(pid, path));
    const local = await localChangesAfter(path, res.outcome);
    st().notify(t("已中止{name}{restartedText}", { name, restartedText: restartedText(res.restarted) }) + local.note, local.kept ? "error" : "info", undefined, { actions: local.actions });
  } catch (e) {
    st().notify(msg(e), "error");
  }
  refreshAll();
}

/** 跳过 the commit a rebase / cherry-pick / revert stopped at, and go on with the next. */
export async function skipOperation(path: string): Promise<void> {
  const pid = st().projectId;
  if (!pid) return;
  try {
    const res = await withOp(path, t("正在跳过…"), () => api.gitOpSkip(pid, path));
    const o = res.outcome;
    if (o.status === "conflict") st().notify(t("下一个提交也有冲突，解决后再点「继续」，或「跳过」"), "error", undefined, { output: o.output });
    else {
      const local: Awaited<ReturnType<typeof localChangesAfter>> = o.status === "ok" ? await localChangesAfter(path, o) : { note: "", kept: false, actions: [] };
      st().notify(t("已跳过这个提交{restartedText}", { restartedText: restartedText(res.restarted) }) + local.note, local.kept ? "error" : "info", undefined, { output: o.output, actions: local.actions });
      notifyDeps(res.deps);
    }
  } catch (e) {
    st().notify(msg(e), "error");
  }
  refreshAll();
}

/** 继续 a rebase / cherry-pick (a merge is committed in the commit panel). */
export async function continueOperation(path: string): Promise<void> {
  const pid = st().projectId;
  if (!pid) return;
  try {
    const res = await withOp(path, t("正在继续…"), () => api.gitOpContinue(pid, path));
    const o = res.outcome;
    if (o.status === "conflict") st().notify(t("下一个提交也有冲突，解决后再点「继续」"), "error", undefined, { output: o.output });
    else if (o.status === "unresolved") st().notify(t("还有 {filesCount} 个文件有冲突，全部解决（标记为已解决）后才能继续", { filesCount: o.files.length }), "error");
    else {
      const local = await localChangesAfter(path, o);
      st().notify(t("已完成{restartedText}", { restartedText: restartedText(res.restarted) }) + local.note, local.kept ? "error" : "info", undefined, { output: o.output, actions: local.actions });
      notifyDeps(res.deps);
    }
  } catch (e) {
    st().notify(msg(e), "error");
  }
  refreshAll();
}

// ---- push ------------------------------------------------------------------------------------------------

/** Push now (the dialog has been answered). A rejection opens the 推送被拒绝 dialog. Resolves true when the push went through. */
export async function pushNow(path: string, req: GitPushRequest): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  const s = st();
  try {
    const o = await withOp(path, req.force_lease ? t("正在强制推送…") : t("正在推送…"), (id) => api.gitPush(pid, path, req, id));
    const r = o.sync;
    if (r.cancelled) s.notify(t("已取消推送"));
    else if (o.rejected && req.commit) {
      // (merging or rebasing would change the commits: the one that was chosen is no longer there)
      s.notify(t("推送被拒绝：远程分支 {remote}/{target} 有本地没有的提交。先更新项目，再推送", { remote: req.remote, target: req.target }), "error", undefined, { output: r.output });
    } else if (o.rejected) {
      const current = await api.gitStatus(pid, path).then((x) => x.branch, () => req.branch ?? null);
      ui().setDialog({ kind: "rejected", path, branch: req.branch ?? current ?? "", current, remote: req.remote, target: req.target, behind: o.rejected.behind, stale: o.rejected.kind === "stale", tags: !!req.tags, setUpstream: !!req.set_upstream, force: !!req.force_lease });
    } else if (!r.ok) {
      const actions = r.auth ? [{ label: t("在终端里打开"), fn: () => void s.openIn("terminal", [path]), primary: true }] : undefined;
      s.notify(r.auth ? t("推送失败：{AUTH_TEXT}", { AUTH_TEXT: AUTH_TEXT() }) : t("推送失败"), "error", undefined, { output: r.output, actions });
    } else {
      const what = `${req.branch ? `${req.branch} → ` : ""}${req.remote}/${req.target}`;
      s.notify(t("已推送 {what}{p1}{p2}", { what, p1: r.set_upstream ? t("，并设置为上游") : "", p2: req.force_lease ? t("（强制，--force-with-lease）") : "" }), "info", undefined, { output: r.output, life: r.output ? 7000 : undefined });
      refreshAll();
      return true;
    }
  } catch (e) {
    s.notify(msg(e), "error");
  }
  refreshAll();
  return false;
}

/** Open the push dialog for `branch` (default: the current one). */
export function openPush(path: string, branch?: string, force = false, note?: string, upto?: string) {
  ui().setDialog({ kind: "push", path, branch, force, note, upto });
}

// ---- compare ---------------------------------------------------------------------------------------------

/** Open (or go to) the compare tab of `x`. */
export function openCompare(path: string, kind: CompareTab["kind"], x: string, cur: string, extra: { y?: string; label?: string; paths?: string[] } = {}) {
  const k = norm(path);
  const list = ui().compares[k] ?? [];
  const have = list.find((tab) => tab.kind === kind && tab.x === x && tab.y === extra.y && (tab.paths ?? []).join("\n") === (extra.paths ?? []).join("\n"));
  const s = st();
  if (have) return s.setGitTab(`cmp:${have.id}`);
  if (list.length >= MAX_COMPARES) return s.notify(t("最多同时打开 {MAX_COMPARES} 个比较标签，请先关闭一个", { MAX_COMPARES }), "error");
  const tab: CompareTab = { id: `${Date.now().toString(36)}${list.length}`, kind, x, cur, ...extra };
  // (no tab is added when unsaved work keeps the user where they are)
  s.guard(() => {
    useGitUi.setState((u) => ({ compares: { ...u.compares, [k]: [...(u.compares[k] ?? []), tab] } }));
    s.setGitTab(`cmp:${tab.id}`);
  });
}

/** Open (or show) a file viewer / history tab. */
export function openView(path: string, v: Omit<ViewTab, "id">) {
  const k = norm(path);
  const list = ui().views[k] ?? [];
  const same = (tab: ViewTab) => tab.kind === v.kind && tab.file === v.file && tab.rev === v.rev;
  const have = list.find(same);
  const s = st();
  if (have) {
    if (v.annotate || v.line) useGitUi.setState((u) => ({ views: { ...u.views, [k]: (u.views[k] ?? []).map((tab) => (tab.id === have.id ? { ...tab, annotate: v.annotate || tab.annotate, line: v.line ?? tab.line,} : tab)) } }));
    return s.setGitTab(`view:${have.id}`);
  }
  if (list.length >= MAX_VIEWS) return s.notify(t("最多同时打开 {MAX_VIEWS} 个文件标签，请先关闭一个", { MAX_VIEWS }), "error");
  const tab: ViewTab = { id: `${Date.now().toString(36)}${list.length}`, ...v };
  s.guard(() => {
    useGitUi.setState((u) => ({ views: { ...u.views, [k]: [...(u.views[k] ?? []), tab] } }));
    s.setGitTab(`view:${tab.id}`);
  });
}

export function closeView(path: string, id: string) {
  const k = norm(path);
  useGitUi.setState((u) => ({ views: { ...u.views, [k]: (u.views[k] ?? []).filter((tab) => tab.id !== id) } }));
  const g = st().gitPage;
  if (g && g.tab === `view:${id}`) st().setGitTab("commit");
}

/** Ctrl+W: close the tab that is shown when it can be closed (a compare tab or a file tab). */
export function closeCurrentTab(path: string): boolean {
  const g = st().gitPage;
  if (!g || norm(g.path) !== norm(path)) return false;
  if (g.tab.startsWith("cmp:")) return (closeCompare(path, g.tab.slice(4)), true);
  if (g.tab.startsWith("view:")) return (closeView(path, g.tab.slice(5)), true);
  return false;
}

export function closeCompare(path: string, id: string) {
  const k = norm(path);
  useGitUi.setState((u) => ({ compares: { ...u.compares, [k]: (u.compares[k] ?? []).filter((tab) => tab.id !== id) } }));
  const g = st().gitPage;
  if (g && g.tab === `cmp:${id}`) st().setGitTab("commit");
}

// ---- shortcuts and palette -------------------------------------------------------------------------------

/** Make sure the Git page is open (on the tab it shows, else 提交) and return its worktree. */
export function ensureGit(): string | null {
  const s = st();
  if (!s.gitPage) s.openGit("commit");
  return st().gitPage?.path ?? null;
}

export { cancelOp, runSync };
