// The actions of the log's context menu as functions that ask, run, notify and refresh: checkout of a
// commit, cherry-pick, revert, reset (with its 撤销), undo commit, reword, tags, compare tabs, push up to a commit.

import { api } from "./api";
import { checkout, confirmRestart, notifyDeps, openCompare, openPush, refreshAll, restartedText } from "./gitactions";
import { pickDoneText, pickStopText, RESET_NAME, resetHardWarning, resetUndo, rewordDoneText, shortHash } from "./gitlog";
import { localChanges } from "./gitkept";
import { ask, offerMessage, useGitUi, withOp } from "./gitstore";
import { useStore } from "./store";
import type { GitPickRequest, GitResetMode, GitResetPlan, GitResetRequest } from "./types";
import { isEn, sep, t } from "./i18n.ts";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const st = () => useStore.getState();
const ui = () => useGitUi.getState();

// ---- checkout, branch, tag ------------------------------------------------------------------------------

/** 签出修订: says what detached HEAD means (and which services restart), then checks the commit out. */
export async function checkoutCommit(path: string, hash: string): Promise<void> {
  const pid = st().projectId;
  if (!pid) return;
  const running = await api.gitRunning(pid, path).catch(() => [] as string[]);
  const restart = running.length ? t("{p0} 正在这个工作树里运行，会先停止，签出后按原来的状态重新启动。", { p0: running.join(sep()) }) : "";
  const ok = await ask({
    title: t("签出 {shortHash}？", { shortHash: shortHash(hash) }),
    body: t("签出后处于 detached HEAD：不在任何分支上，之后的提交不属于任何分支，切换走以后可能找不到。需要继续开发时，先基于它新建分支。{restart}", { restart }),
    confirmLabel: t("签出"),
  });
  if (ok) await checkout(path, { kind: "ref", target: hash }, shortHash(hash), true);
}

export const newBranchHere = (path: string, hash: string) => ui().setDialog({ kind: "newBranch", path, base: hash });
export const newTagHere = (path: string, hash: string) => ui().setDialog({ kind: "tag", path, hash });

/** The tag is made; it is not pushed (the push dialog's 推送标签 does that, and only for annotated tags). */
export async function createTag(path: string, hash: string, name: string, message: string): Promise<string | null> {
  const pid = st().projectId;
  if (!pid) return t("没有打开的项目");
  try {
    const tag = await api.gitTagCreate(pid, path, name, hash, message);
    st().notify(
      tag.annotated
        ? t("已在 {shortHash} 上创建附注标签 {name}。标签不会自动推送：推送时勾选「推送标签」", { shortHash: shortHash(hash), name: tag.name })
        : t("已在 {shortHash} 上创建标签 {name}。标签不会自动推送；「推送标签」只带附注标签，轻量标签要在终端里 git push origin {name}", { shortHash: shortHash(hash), name: tag.name }),
      "info",
      undefined,
      { life: 8000 },
    );
    refreshAll();
    return null;
  } catch (e) {
    return msg(e);
  }
}

// ---- cherry-pick, revert --------------------------------------------------------------------------------

async function runPick(path: string, req: GitPickRequest): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  const what = req.kind === "revert" ? t("还原") : t("优选");
  if (!req.smart && !(await confirmRestart(path, what))) return false;
  const s = st();
  try {
    const res = await withOp(path, t("正在{what}…", { what }), () => api.gitPick(pid, path, req));
    const o = res.outcome;
    if (o.status === "would_overwrite") {
      const shown = o.files.slice(0, 8).join(sep()) + (o.files.length > 8 ? t(" 等 {filesCount} 个文件", { filesCount: o.files.length }) : "");
      refreshAll();
      const ok = await ask({ title: t("本地更改挡住了{what}", { what }), body: t("{p0} 和要{what}的内容冲突。可以先把本地更改储藏起来，{what}完成后再恢复。", { p0: shown || t("本地的更改"), what }), confirmLabel: t("储藏后继续") });
      return ok ? runPick(path, { ...req, smart: true }) : false;
    }
    if (o.status === "conflict" || o.status === "stopped") {
      s.notify(pickStopText(req.kind, o.status) + localChanges(path, o, "", true).note, "error", undefined, { output: o.output, actions: [{ label: t("查看更改"), fn: () => s.openGit("commit", undefined, path), primary: true }] });
      refreshAll();
      return false;
    }
    const n = req.hashes.length;
    const local = localChanges(path, o, t("；本地更改已先储藏、完成后恢复"));
    s.notify(`${pickDoneText(req.kind, n)}${local.note}${restartedText(res.restarted)}`, local.kept ? "error" : "info", undefined, { output: o.output, life: o.output && !local.kept ? 6000 : undefined, actions: local.actions });
    notifyDeps(res.deps);
    refreshAll();
    return !local.kept;
  } catch (e) {
    s.notify(msg(e), "error");
    refreshAll();
    return false;
  }
}

/** 优选: `hashes` newest first as the log lists them; they are applied from the oldest. */
export const cherryPick = (path: string, hashes: string[]) => runPick(path, { kind: "cherry-pick", hashes: [...hashes].reverse() });

/** 还原提交: newest first. A merge commit comes with the parent that stays the mainline. */
export const revertCommits = (path: string, hashes: string[], mainline?: number) => runPick(path, { kind: "revert", hashes, mainline: mainline ?? null });

export const openRevertMerge = (path: string, hash: string, parents: { hash: string; subject: string }[]) => ui().setDialog({ kind: "revert", path, hash, parents });

// ---- reset ----------------------------------------------------------------------------------------------

export const openReset = (path: string, target: string) => ui().setDialog({ kind: "reset", path, target });

/** The reset; a hard one asks again and names what is lost. Resolves true when it ran. */
export async function runReset(path: string, plan: GitResetPlan, mode: GitResetMode): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  if (mode === "hard") {
    const ok = await ask({ title: t("硬重置到 {to}？", { to: plan.to }), body: resetHardWarning(plan), confirmLabel: t("硬重置"), danger: true });
    if (!ok) return false;
  }
  if ((mode === "hard" || mode === "keep") && !(await confirmRestart(path, t("重置")))) return false;
  const s = st();
  try {
    const res = await withOp(path, t("正在重置…"), () => api.gitReset(pid, path, { target: plan.to_full, mode }));
    const o = res.outcome;
    const u = resetUndo(o);
    const where = plan.detached ? "HEAD" : plan.cur;
    s.notify(t("已把 {where} 重置到 {to}（{p2}）{p3}{restartedText}", { where, to: plan.to, p2: RESET_NAME[mode], p3: "why" in u ? `${isEn() ? ". " : "。"}${u.why}` : "", restartedText: restartedText(res.restarted) }), "info", undefined, {
      output: o.output,
      life: 12_000,
      actions: "request" in u ? [{ label: t("撤销"), primary: true, fn: () => void undoReset(path, u.request) }] : undefined,
    });
    notifyDeps(res.deps);
    refreshAll();
    return true;
  } catch (e) {
    s.notify(msg(e), "error");
    refreshAll();
    return false;
  }
}

/** 撤销 of a reset: the branch goes back (only while it is still where the reset left it). */
async function undoReset(path: string, request: GitResetRequest): Promise<void> {
  const pid = st().projectId;
  if (!pid) return;
  if (request.mode === "keep" && !(await confirmRestart(path, t("撤销重置")))) return;
  try {
    const res = await withOp(path, t("正在撤销重置…"), () => api.gitReset(pid, path, request));
    st().notify(t("已撤销重置，分支回到 {shortHash}{restartedText}", { shortHash: shortHash(res.outcome.to), restartedText: restartedText(res.restarted) }));
  } catch (e) {
    st().notify(msg(e), "error");
  }
  refreshAll();
}

// ---- undo commit, reword --------------------------------------------------------------------------------

/** 撤销提交: the changes are staged again, the message goes into the commit panel, the page shows 提交. */
export async function undoCommit(path: string): Promise<void> {
  const pid = st().projectId;
  if (!pid) return;
  const s = st();
  try {
    const o = await api.gitUndoCommit(pid, path);
    const has = ui().wt(path).message.trim();
    if (!has) ui().patchWt(path, { message: o.message, amend: false, draft: "" });
    s.setGitTab("commit");
    ui().focusMessage();
    s.notify(t("已撤销提交 {shortHash} {subject}：更改回到了更改列表{p2}", { shortHash: shortHash(o.hash), subject: o.subject, p2: has ? t("（提交面板里已有消息，没有覆盖；可以从「提交消息历史」找回它）") : t("，消息已填入提交面板") }), "info", undefined, { life: 8000 });
    ui().remember(o.message);
  } catch (e) {
    s.notify(msg(e), "error");
  }
  refreshAll();
}

/** Open 编辑消息: reads the whole message and how many commits above it are written again. */
export async function openReword(path: string, hash: string): Promise<void> {
  const pid = st().projectId;
  if (!pid) return;
  try {
    const [d, f] = await Promise.all([api.gitCommitDetail(pid, path, hash), api.gitLogFacts(pid, path, [hash])]);
    ui().setDialog({ kind: "reword", path, hash: d.hash, message: d.message, above: f.items[0]?.above ?? 0 });
  } catch (e) {
    st().notify(msg(e), "error");
  }
}

/** The new message is written. Resolves with git's refusal (for the dialog) or null. */
export async function runReword(path: string, hash: string, message: string): Promise<string | null> {
  const pid = st().projectId;
  if (!pid) return t("没有打开的项目");
  try {
    const o = await api.gitReword(pid, path, hash, message);
    st().notify(rewordDoneText(hash, o.rewritten), "info", undefined, { life: 6000 });
    ui().focusLogCommit(path, o.hash);
    refreshAll();
    return null;
  } catch (e) {
    return msg(e);
  }
}

// ---- compare, push --------------------------------------------------------------------------------------

/** 与本地比较: the commit against the files in the worktree. */
export const compareLocal = (path: string, hash: string) => openCompare(path, "worktree", hash, "", { label: shortHash(hash) });

/** 在新标签中打开差异: what the commit changed, against its first parent. */
export const openCommitDiff = (path: string, hash: string) => openCompare(path, "commit", hash, "", { label: shortHash(hash) });

/** 比较这两个提交: `older` against `newer`. */
export const compareTwo = (path: string, older: string, newer: string) => openCompare(path, "commits", newer, shortHash(older), { y: older, label: shortHash(newer) });

/** 推送到此处为止…: the push dialog for the commits up to this one. */
export const pushUpTo = (path: string, hash: string) => openPush(path, undefined, false, t("只推送到 {shortHash} 为止：它上面的提交留在本地，不会被推送。", { shortHash: shortHash(hash) }), hash);
