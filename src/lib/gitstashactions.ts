// The stash and conflict operations of the Git page as functions that ask, run, notify and refresh.

import { api } from "./api";
import { notifyDeps, refreshAll, restartedText } from "./gitactions";
import { filesSummary, stashConflictText } from "./gitstash";
import { ask, forgetKept, useGitUi, withOp } from "./gitstore";
import { useStore } from "./store";
import type { GitResolveItem, GitStashEntry, GitStashRequest } from "./types";
import { t } from "./i18n.ts";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const st = () => useStore.getState();
const ui = () => useGitUi.getState();

function after() {
  refreshAll();
  ui().bumpStash();
}

/** Open the 储藏更改 dialog; `files`: only these are stashed (储藏这些更改… on a file or a folder of the list). */
export function openStash(path: string, files?: string[]) {
  ui().setDialog({ kind: "stash", path, files });
}

/** Stash. `count`: how many files the user chose (a rename has two paths). Resolves true when a stash was made. */
export async function stashPush(path: string, req: GitStashRequest, count?: number): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  try {
    const o = await withOp(path, t("正在储藏…"), () => api.gitStashPush(pid, path, req));
    if (!o.created) st().notify(t("没有可储藏的更改") + (req.include_untracked ? "" : t("（未跟踪的文件要勾选「包含未跟踪的文件」才会被储藏）")), "info", undefined, { output: o.output });
    else st().notify(req.paths ? t("已储藏 {pathsCount} 个文件", { pathsCount: count ?? req.paths.length }) : t("已储藏更改"), "info", undefined, { output: o.output, life: 5000, actions: [{ label: t("查看储藏"), fn: () => st().openGit("stash", undefined, path) }] });
    after();
    return o.created;
  } catch (e) {
    st().notify(msg(e), "error");
    after();
    return false;
  }
}

/** 应用 or 弹出 a stash. `refused` opens the dialog that says why; conflicts keep the stash and go to the conflict list. */
export async function applyStash(path: string, e: GitStashEntry, opts: { index?: boolean; pop?: boolean }, pid = st().projectId): Promise<void> {
  if (!pid) return;
  const what = opts.pop ? t("弹出") : t("应用");
  try {
    const o = await withOp(path, t("正在{what}储藏…", { what }), () => api.gitStashApply(pid, path, { sha: e.sha, index: !!opts.index, pop: !!opts.pop }));
    if (o.status === "refused") {
      ui().setDialog({ kind: "stashRefused", path, sha: e.sha, message: e.message, files: o.files, output: o.output });
    } else if (o.status === "conflict") {
      // (the files have both now: the state bar goes on about them)
      forgetKept(path, e.sha);
      st().notify(t("{what}储藏时有冲突：储藏保留着，冲突的文件在更改列表里", { what }), "error", undefined, {
        output: o.output,
        actions: [{ label: t("解决冲突…"), primary: true, fn: () => goToConflicts(path) }],
      });
    } else {
      forgetKept(path, e.sha);
      st().notify(t("已{what}储藏“{message}”{p2}", { what, message: e.message, p2: opts.pop ? "" : t("（储藏仍然保留）") }), "info", undefined, { output: o.output, life: 5000, actions: [{ label: t("查看更改"), fn: () => st().openGit("commit", undefined, path) }] });
    }
  } catch (err) {
    st().notify(msg(err), "error");
  }
  after();
}

/** 基于储藏新建分支: a checkout, so the services of the worktree restart (asked before). Resolves true when the branch was made. */
export async function branchFromStash(path: string, sha: string, name: string): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  try {
    const r = await withOp(path, t("正在新建分支…"), () => api.gitStashBranch(pid, path, sha, name));
    const o = r.outcome;
    if (o.status === "refused") st().notify(t("本地更改挡住了签出：先储藏或提交它们"), "error", undefined, { output: o.output });
    else if (o.status === "conflict") st().notify(t("已新建分支 {branch}，但应用储藏时有冲突：储藏保留着", { branch: o.branch }), "error", undefined, { output: o.output, actions: [{ label: t("解决冲突…"), primary: true, fn: () => goToConflicts(path) }] });
    else {
      st().notify(t("已基于储藏新建并签出分支 {branch}{restartedText}", { branch: o.branch, restartedText: restartedText(r.restarted) }), "info", undefined, { output: o.output, life: 6000 });
      notifyDeps(r.deps);
    }
    after();
    return o.status !== "refused";
  } catch (err) {
    st().notify(msg(err), "error");
    after();
    return false;
  }
}

/** 删除 a stash after a confirmation; the notification can bring it back for ten seconds. */
export async function dropStash(path: string, e: GitStashEntry, files: number | null): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  const ok = await ask({
    title: t("删除储藏？"),
    body: t("{name}“{message}”{p2}会被删除。删除后 10 秒内可以在通知里恢复。", { name: e.name, message: e.message, p2: files != null ? t("（{files} 个文件）", { files }) : "" }),
    confirmLabel: t("删除储藏"),
    danger: true,
  });
  if (!ok) return false;
  try {
    const d = await api.gitStashDrop(pid, path, e.sha);
    forgetKept(path, e.sha);
    st().notify(t("已删除储藏“{message}”", { message: d.message }), "info", undefined, {
      life: 10_000,
      actions: [
        {
          label: t("恢复"),
          primary: true,
          fn: () => {
            api
              .gitStashStore(pid, path, d.sha, d.raw)
              .then(() => {
                st().notify(t("已恢复储藏“{message}”", { message: d.message }));
                ui().bumpStash();
                refreshAll();
              })
              .catch((err) => st().notify(msg(err), "error"));
          },
        },
      ],
    });
    after();
    return true;
  } catch (err) {
    st().notify(msg(err), "error");
    after();
    return false;
  }
}

/** 清空: two confirmations in danger red. */
export async function clearStashes(path: string, n: number): Promise<boolean> {
  const pid = st().projectId;
  if (!pid || n < 1) return false;
  if (!(await ask({ title: t("清空所有储藏？"), body: t("{n} 个储藏会被删除，不能恢复。", { n }), confirmLabel: t("继续…"), danger: true }))) return false;
  if (!(await ask({ title: t("真的要清空吗？"), body: t("再确认一次：{n} 个储藏里的更改会永久丢失。", { n }), confirmLabel: t("清空 {n} 个储藏", { n }), danger: true }))) return false;
  try {
    const k = await api.gitStashClear(pid, path);
    st().notify(t("已清空 {k} 个储藏", { k }));
  } catch (err) {
    st().notify(msg(err), "error");
  }
  after();
  return true;
}

// ---- conflicts -----------------------------------------------------------------------------------------

export function openConflicts(path: string) {
  ui().setDialog({ kind: "conflicts", path });
}

export function openMerge(path: string, file: string) {
  ui().setDialog(null);
  const m = ui().merge;
  if (m && m.path === path && m.file === file) return;
  const go = () => ui().setMerge({ path, file });
  // (the tool can be open on another file)
  if (m) st().guard(go);
  else go();
}

/** The conflict list of a worktree, from a notification: the page goes there first. */
const goToConflicts = (path: string) => st().openGit("commit", undefined, path, () => openConflicts(path));

/**
 * Settle files (a whole side, or the text of the merge tool). When no file is left with a conflict, 继续 of the state bar takes the focus
 * (a merge: its commit message is prepared there), or, for a stash that was applied with conflicts, the notification says the stash stays.
 */
export async function resolveFiles(path: string, items: GitResolveItem[], op: string | null): Promise<string[] | null> {
  const pid = st().projectId;
  if (!pid) return null;
  try {
    const r = await api.gitConflictResolve(pid, path, items);
    after();
    if (!r.remaining.length) {
      if (op) {
        st().notify(t("所有冲突都解决了：可以继续了"), "info", undefined, { life: 4000 });
        setTimeout(() => ui().focusContinue());
      } else st().notify(stashConflictText(0), "info", undefined, { life: 8000, actions: [{ label: t("打开储藏"), fn: () => st().openGit("stash", undefined, path) }] });
    }
    return r.remaining;
  } catch (e) {
    st().notify(msg(e), "error");
    after();
    return null;
  }
}

export { filesSummary };
