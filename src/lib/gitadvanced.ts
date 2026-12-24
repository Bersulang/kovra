// The actions of the Git file and history features as functions that ask, run, notify and refresh: interactive rebase (with its 撤销), tags
// (checkout, push, delete with the remotes, 撤销 of a delete) and the compare of two refs.

import { api } from "./api";
import { confirmRestart, notifyDeps, openCompare, refreshAll, restartedText } from "./gitactions";
import { checkoutCommit, newBranchHere } from "./gitlogactions";
import { doneText, buildRequest, type Row } from "./gitrebase";
import { tagDeleteDone } from "./gittags";
import { localChanges } from "./gitkept";
import { newOpId, useGitUi, withOp } from "./gitstore";
import { useStore } from "./store";
import type { GitRebasePlan } from "./types";
import { sep, t } from "./i18n.ts";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const st = () => useStore.getState();
const ui = () => useGitUi.getState();
const short = (h: string) => h.slice(0, 7);

// ---- interactive rebase -----------------------------------------------------------------------------------

export const openRebase = (path: string, hash: string) => ui().setDialog({ kind: "rebase", path, hash });

/** Start the rebase of the dialog. Resolves with whether it ran (also when it stopped on a conflict). */
export async function runRebase(path: string, plan: GitRebasePlan, rows: Row[], groupText: Record<string, string>): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  if (!(await confirmRestart(path, t("变基")))) return false;
  const s = st();
  const req = buildRequest(plan, rows, groupText);
  try {
    const res = await withOp(path, t("正在变基…"), (id) => api.gitRebase(pid, path, req, id));
    const o = res.outcome;
    if (o.status === "edit") {
      s.notify(t("{doneText}{p1}。改完在页顶的状态条里继续", { doneText: doneText(o, o.branch), p1: res.held?.length ? t("；{p0} 保持停止，变基结束后再启动", { p0: res.held.join(sep()) }) : "" }) + localChanges(path, o, "", true).note, "info", undefined, { output: o.output, life: 12_000 });
      refreshAll();
      return true;
    }
    if (o.status !== "ok") {
      s.notify(t("{doneText}。在上方的状态条里解决冲突后继续，或中止变基{restartedText}", { doneText: doneText(o, o.branch), restartedText: restartedText(res.restarted) }) + localChanges(path, o, "", true).note, "error", undefined, { output: o.output, life: 12_000 });
      refreshAll();
      return true;
    }
    const local = localChanges(path, o, t("；本地更改已先储藏、变基后恢复"));
    s.notify(`${doneText(o, o.branch)}${local.note}${restartedText(res.restarted)}`, local.kept ? "error" : "info", undefined, {
      output: o.output,
      life: 14_000,
      actions: [...local.actions, ...(o.head ? [{ label: t("撤销"), primary: !local.actions.length, fn: () => void undoRebase(path, o.orig, o.head!) }] : [])],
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

/** 撤销 of a rebase: `reset --keep` to where the branch was, only while it is still where the rebase left it. */
export async function undoRebase(path: string, orig: string, head: string): Promise<void> {
  const pid = st().projectId;
  if (!pid) return;
  if (!(await confirmRestart(path, t("撤销变基")))) return;
  try {
    const res = await withOp(path, t("正在撤销变基…"), () => api.gitReset(pid, path, { target: orig, mode: "keep", expect_head: head }));
    st().notify(t("已撤销变基，分支回到 {short}{restartedText}", { short: short(res.outcome.to), restartedText: restartedText(res.restarted) }));
  } catch (e) {
    st().notify(msg(e), "error");
  }
  refreshAll();
}

// ---- tags --------------------------------------------------------------------------------------------------

export const checkoutTag = (path: string, name: string) => checkoutCommit(path, name);
export const branchFromTag = (path: string, name: string) => newBranchHere(path, name);
export const openTagDelete = (path: string, name: string) => ui().setDialog({ kind: "tagDelete", path, name });
export const openTagPush = (path: string, name: string) => ui().setDialog({ kind: "tagPush", path, name });

/** 与当前比较: the compare tab of the tag against the current branch. */
export function compareTag(path: string, name: string, cur: string) {
  openCompare(path, "branch", name, cur);
}

export async function runTagDelete(path: string, tag: string, remotes: string[]): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  const s = st();
  try {
    const o = await withOp(path, t("正在删除标签…"), (id) => api.gitTagDelete(pid, path, tag, remotes, id));
    s.notify(tagDeleteDone(tag, o.deleted_remote, o.failed_remote), o.failed_remote.length ? "error" : "info", undefined, {
      life: 12_000,
      actions: [{ label: t("撤销"), primary: true, fn: () => void undoTagDelete(path, tag, o.object, o.deleted_remote) }],
    });
    ui().bump();
    ui().bumpLog();
    return true;
  } catch (e) {
    s.notify(msg(e), "error");
    ui().bumpLog();
    return false;
  }
}

async function undoTagDelete(path: string, name: string, object: string, remotes: string[]) {
  const pid = st().projectId;
  if (!pid) return;
  try {
    await api.gitTagRestore(pid, path, name, object);
    st().notify(t("已恢复标签 {name}{p1}", { name, p1: remotes.length ? t("（{p0} 上的已经删除，需要的话再推送一次）", { p0: remotes.join(sep()) }) : "" }));
  } catch (e) {
    st().notify(msg(e), "error");
  }
  ui().bumpLog();
}

export async function runTagPush(path: string, name: string, remote: string): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  const s = st();
  try {
    const r = await withOp(path, t("正在推送标签 {name}…", { name }), (id) => api.gitTagPush(pid, path, remote, name, id));
    if (r.cancelled) s.notify(t("已取消推送"));
    else if (!r.ok) s.notify(r.auth ? t("推送失败：需要登录，请先在终端里执行一次 git fetch 完成认证") : t("推送标签失败：{remote} 上可能已有同名但不同的标签（Kovra 不会强制覆盖）", { remote }), "error", undefined, { output: r.output, actions: r.auth ? [{ label: t("在终端里打开"), fn: () => void s.openIn("terminal", [path]), primary: true }] : undefined });
    else s.notify(t("已把标签 {name} 推送到 {remote}", { name, remote }), "info", undefined, { output: r.output, life: 6000 });
    ui().bumpLog();
    return r.ok;
  } catch (e) {
    s.notify(msg(e), "error");
    return false;
  }
}

export { newOpId };
