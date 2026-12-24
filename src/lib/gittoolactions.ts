// The actions of the Git tools as functions that ask, run, notify and refresh: squash / drop commits, the merge and
// rebase dialogs, 继续 at an edit stop, the file-level actions of a commit (优选 / 还原所选更改, 获取这个版本), 与分支比较 / 从分支获取, the shelf,
// patches (create, apply).

import { api } from "./api";
import { buildPatch, computeDiff, textSig } from "./diffmodel";
import { confirmRestart, notifyDeps, openCompare, refreshAll, restartedText } from "./gitactions";
import { localChanges, localChangesAfter } from "./gitkept";
import { openMerge } from "./gitstashactions";
import { fileCheck, includedFiles } from "./gitchanges";
import { patchFileName } from "./gittools";
import { ask, offerMessage, startAmend, useGitUi, withOp } from "./gitstore";
import { useStore } from "./store";
import type { GitIntegrateRequest, GitPatchSel, GitRebasePlan, GitRebaseRequest, GitShelfItem, GitShelfSel, GitStatusEntry } from "./types";
import { sep, t } from "./i18n.ts";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const st = () => useStore.getState();
const ui = () => useGitUi.getState();
const short = (h: string) => h.slice(0, 7);
const heldText = (h?: string[]) => (h?.length ? t("；{p0} 保持停止，变基结束后再启动", { p0: h.join(sep()) }) : "");

// ---- squash and drop commits (the engine of the interactive rebase, without its dialog) -----------------------------------

/** `hashes` oldest first. */
export const openSquash = (path: string, hashes: string[]) => ui().setDialog({ kind: "squash", path, hashes });
export const openDropCommits = (path: string, hashes: string[]) => ui().setDialog({ kind: "dropCommits", path, hashes });

/** Run a rewrite made of the interactive rebase (squash / drop). Resolves true when it ran (also when it stopped on a conflict). */
export async function runRewrite(path: string, req: GitRebaseRequest, what: string): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  if (!(await confirmRestart(path, what))) return false;
  const s = st();
  try {
    const res = await withOp(path, t("正在{what}…", { what }), (id) => api.gitRebase(pid, path, req, id));
    const o = res.outcome;
    if (o.status !== "ok") {
      s.notify(t("{what}停在了中间：{p1}。在上方的状态条里解决后继续，或中止{restartedText}", { what, p1: o.status === "conflict" ? t("有文件冲突") : t("需要处理"), restartedText: restartedText(res.restarted) }) + localChanges(path, o, "", true).note, "error", undefined, { output: o.output, life: 12_000 });
      refreshAll();
      return true;
    }
    const local = localChanges(path, o, t("；本地更改已先储藏、完成后恢复"));
    s.notify(t("已{what}：{before} 个提交变成 {after} 个{stash}{restartedText}", { what, before: o.before, after: o.after, stash: local.note, restartedText: restartedText(res.restarted) }), local.kept ? "error" : "info", undefined, {
      output: o.output,
      life: 14_000,
      actions: [...local.actions, ...(o.head ? [{ label: t("撤销"), primary: !local.actions.length, fn: () => void undoRewrite(path, o.orig, o.head!) }] : [])],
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

/** The tail of the branch is dropped: nothing is left to replay, the branch goes back to the start of the list (`reset --keep`: local changes stay). */
export async function runDropTail(path: string, plan: GitRebasePlan): Promise<boolean> {
  const pid = st().projectId;
  if (!pid || !plan.base) return false;
  if (!(await confirmRestart(path, t("删除提交")))) return false;
  const s = st();
  try {
    const res = await withOp(path, t("正在删除提交…"), () => api.gitReset(pid, path, { target: plan.base!, mode: "keep", expect_head: plan.head }));
    s.notify(t("已删除 {commitsCount} 个提交，分支回到 {short}{restartedText}", { commitsCount: plan.commits.length, short: short(res.outcome.to), restartedText: restartedText(res.restarted) }), "info", undefined, {
      life: 14_000,
      actions: [{ label: t("撤销"), primary: true, fn: () => void undoRewrite(path, plan.head, plan.base!) }],
    });
    refreshAll();
    return true;
  } catch (e) {
    s.notify(msg(e), "error");
    refreshAll();
    return false;
  }
}

async function undoRewrite(path: string, orig: string, head: string): Promise<void> {
  const pid = st().projectId;
  if (!pid) return;
  if (!(await confirmRestart(path, t("撤销")))) return;
  try {
    const res = await withOp(path, t("正在撤销…"), () => api.gitReset(pid, path, { target: orig, mode: "keep", expect_head: head }));
    st().notify(t("已撤销，分支回到 {short}{restartedText}", { short: short(res.outcome.to), restartedText: restartedText(res.restarted) }));
  } catch (e) {
    st().notify(msg(e), "error");
  }
  refreshAll();
}

// ---- merge and rebase dialogs -----------------------------------------------------------------------------------------------

export const openMergeDialog = (path: string, target?: string) => ui().setDialog({ kind: "merge", path, target });
export const openRebaseDialog = (path: string, target?: string) => ui().setDialog({ kind: "rebaseOnto", path, target });

/** Merge with the options of the dialog; `squash` / `no_commit` leave the result in the worktree (the commit panel gets the message). */
export async function runMerge(path: string, req: GitIntegrateRequest): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  if (!(await confirmRestart(path, t("合并")))) return false;
  const s = st();
  try {
    const res = await withOp(path, t("正在合并…"), () => api.gitIntegrate(pid, path, req));
    const o = res.outcome;
    if (o.status === "would_overwrite") {
      const shown = o.files.slice(0, 8).join(sep()) + (o.files.length > 8 ? t(" 等 {filesCount} 个文件", { filesCount: o.files.length }) : "");
      const ok = await ask({ title: t("本地更改挡住了合并"), body: t("{p0} 和要合并的内容冲突。可以先把本地更改储藏起来，合并完成后再恢复。", { p0: shown || t("本地的更改") }), confirmLabel: t("储藏后继续") });
      refreshAll();
      return ok ? runMerge(path, { ...req, smart: true }) : false;
    }
    if (o.status === "conflict") {
      s.notify(t("合并遇到冲突：解决冲突后点页顶的「继续」，或「中止」") + localChanges(path, o, "", true).note, "error", undefined, { output: o.output, actions: [{ label: t("查看更改"), fn: () => s.openGit("commit", undefined, path), primary: true }] });
      refreshAll();
      return false;
    }
    const local = localChanges(path, o, t("；本地更改已先储藏、完成后恢复"));
    if (o.pending_commit) {
      const own = !!o.message && !offerMessage(path, o.message);
      s.notify((req.squash ? t("已压缩合并：更改留在工作区，没有提交。去提交页检查并提交") : t("合并完成但还没有提交：结果在工作区里。去提交页检查并提交")) + (own ? t("。提交面板里已有消息，没有换掉它；合并的消息在「提交消息历史」里") : "") + local.note, local.kept ? "error" : "info", undefined, {
        output: o.output,
        life: 10_000,
        actions: [{ label: t("去提交页"), primary: true, fn: () => s.openGit("commit", undefined, path, () => ui().focusMessage()) }],
      });
    } else s.notify(t("合并完成{p0}{restartedText}", { p0: local.note, restartedText: restartedText(res.restarted) }), local.kept ? "error" : "info", undefined, { output: o.output, life: o.output && !local.kept ? 6000 : undefined, actions: local.actions });
    notifyDeps(res.deps);
    refreshAll();
    return true;
  } catch (e) {
    s.notify(msg(e), "error");
    refreshAll();
    return false;
  }
}

// ---- 继续 at an edit stop ----------------------------------------------------------------------------------------------------

/** 继续 a rebase; at an `edit` stop with changes in the worktree the user is asked first (`fold`: amend them into the commit it stopped at). */
export async function continueRebase(path: string, fold = false): Promise<void> {
  const pid = st().projectId;
  if (!pid) return;
  try {
    const res = await withOp(path, t("正在继续…"), () => api.gitOpContinue(pid, path, fold));
    const o = res.outcome;
    if (o.status === "dirty") {
      const stop = (await api.gitStatus(pid, path)).op_detail?.stop;
      ui().setDialog({ kind: "continueDirty", path, files: o.files, stop: stop ? `${stop.short} ${stop.subject}` : t("这个提交") });
      return;
    }
    if (o.status === "conflict") st().notify(t("下一个提交也有冲突，解决后再点「继续」"), "error", undefined, { output: o.output });
    else if (o.status === "unresolved") st().notify(t("还有 {filesCount} 个文件有冲突，全部解决（标记为已解决）后才能继续", { filesCount: o.files.length }), "error");
    else if (o.status === "stopped" && o.stop) st().notify(t("变基停在 {short} {subject}{heldText}", { short: o.stop.short, subject: o.stop.subject, heldText: heldText(res.held) }), "info", undefined, { output: o.output });
    else {
      const local = await localChangesAfter(path, o);
      st().notify(t("变基已完成{restartedText}", { restartedText: restartedText(res.restarted) }) + local.note, local.kept ? "error" : "info", undefined, { output: o.output, actions: local.actions });
      notifyDeps(res.deps);
    }
  } catch (e) {
    st().notify(msg(e), "error");
  }
  refreshAll();
}

/** At an `edit` stop: the commit panel with 修正上一次提交 ticked (its message filled in). */
export async function modifyStoppedCommit(path: string) {
  const pid = st().projectId;
  const last = pid ? await api.gitLastCommit(pid, path).catch(() => null) : null;
  startAmend(path, last);
  st().setGitTab("commit", () => ui().focusMessage());
}

// ---- the file-level actions of a commit --------------------------------------------------------------------------------------

const filesText = (n: number, first: string) => (n === 1 ? first : t("{n} 个文件", { n }));

function undoAction(path: string, id: string | null, what: string) {
  // (the project the change was made in: another one can be open when it is undone)
  const pid = st().projectId;
  return id && pid
    ? [
        {
          label: t("撤销"),
          primary: true,
          fn: () => {
            void api
              .gitUndoApply(pid, path, id)
              .then(() => st().notify(t("已撤销{what}", { what })))
              .catch((e) => st().notify(msg(e), "error"))
              // (what came from the shelf is there again)
              .finally(() => (ui().bumpStash(), refreshAll()));
          },
        },
      ]
    : undefined;
}

/** 优选 / 还原所选更改: what commit `rev` (or the commits `from`..=`rev`) did to the files is applied to / taken from the worktree; nothing is committed. */
export async function applyChanges(path: string, rev: string, files: string[], mode: "pick" | "revert", from: string | null = null): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  const s = st();
  const word = mode === "pick" ? t("优选") : t("还原");
  try {
    const o = await api.gitApplyChanges(pid, path, rev, files, mode, from);
    if (o.status === "conflict") {
      s.notify(t("{word}所选更改：{conflictedCount} 个文件有冲突，冲突标记在文件里。在更改列表里解决", { word, conflictedCount: o.conflicted.length }), "error", undefined, { output: o.output, life: 12_000, actions: [...(undoAction(path, o.undo_id, word) ?? []), { label: t("查看更改"), fn: () => s.openGit("commit", undefined, path) }] });
    } else {
      s.notify(t("{filesText}的更改已{p1}到工作区，去提交页查看（没有提交）", { filesText: filesText(o.applied, files[0]), p1: mode === "pick" ? t("应用") : t("反向应用") }), "info", undefined, {
        output: o.output,
        life: 12_000,
        actions: [...(undoAction(path, o.undo_id, word) ?? []), { label: t("去提交页"), fn: () => s.openGit("commit", undefined, path) }],
      });
    }
    refreshAll();
    return true;
  } catch (e) {
    s.notify(msg(e), "error");
    return false;
  }
}

/** 获取这个版本: the files become what they are in `rev` (worktree only), after a confirmation; 撤销 puts them back. */
export async function getVersions(path: string, rev: string, files: { file: string; rev_path: string }[], label = short(rev)): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  const names = files.map((f) => f.file);
  const shown = names.slice(0, 8).join(sep()) + (names.length > 8 ? t(" 等 {namesCount} 个文件", { namesCount: names.length }) : "");
  const ok = await ask({ title: t("获取 {label} 里的版本？", { label }), body: t("{shown} 会被换成 {label} 里的内容，写进工作区，不提交。工作区里这些文件没有提交的更改会被覆盖（完成后的通知里可以撤销）。", { shown, label }), confirmLabel: t("获取"), danger: true });
  return ok && takeVersions(path, rev, files, label);
}

/** `getVersions` without the question (it has been asked). */
export async function takeVersions(path: string, rev: string, files: { file: string; rev_path: string }[], label = short(rev)): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  const names = files.map((f) => f.file);
  const s = st();
  try {
    const o = await api.gitGetVersions(pid, path, rev, files);
    s.notify(t("{filesText}已换成 {label} 里的版本{p2}，更改在提交页里", { filesText: filesText(o.restored, names[0]), label, p2: o.were_dirty.length ? t("（{were_dirtyCount} 个有未提交的更改，已被覆盖）", { were_dirtyCount: o.were_dirty.length }) : "" }), "info", undefined, {
      life: 12_000,
      actions: [...(undoAction(path, o.undo_id, t("获取")) ?? []), { label: t("去提交页"), fn: () => s.openGit("commit", undefined, path) }],
    });
    refreshAll();
    return true;
  } catch (e) {
    s.notify(msg(e), "error");
    return false;
  }
}

// ---- compare with a branch, get from a branch ---------------------------------------------------------------------------------

export const openBranchFiles = (path: string, files: string[], mode: "compare" | "get") => ui().setDialog({ kind: "branchFiles", path, files, mode });

/** 与分支比较: the compare tab of `ref` against the worktree, limited to the files (the first file is shown at once). */
export async function compareWithBranch(path: string, ref: string, files: string[]): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  try {
    const r = await api.gitComparePaths(pid, path, ref, files);
    if (!r.files.length) {
      st().notify(files.length === 1 ? t("{p0} 和 {ref} 上的版本没有差别", { p0: files[0], ref }) : t("这 {filesCount} 个文件和 {ref} 上的版本没有差别", { filesCount: files.length, ref }));
      return false;
    }
    const missing = files.length === 1 && r.files[0].status === "A";
    if (missing) st().notify(t("{ref} 上没有 {p1}，比较里它显示为新增", { ref, p1: files[0] }));
    openCompare(path, "worktree", ref, "", { label: ref, paths: files });
    return true;
  } catch (e) {
    st().notify(msg(e), "error");
    return false;
  }
}

/** 从分支获取: the files of the worktree become their versions on `ref`. */
export async function getFromBranch(path: string, ref: string, files: string[]): Promise<boolean> {
  return getVersions(path, ref, files.map((f) => ({ file: f, rev_path: f })), ref);
}

// ---- shelf -------------------------------------------------------------------------------------------------------------------------

export const openShelve = (path: string, files: string[]) => ui().setDialog({ kind: "shelve", path, files });

/** What goes to the shelf for `paths`: whole files, and for a half ticked file the blocks that are ticked (and the blocks that stay). */
async function shelfSels(pid: string, path: string, entries: GitStatusEntry[], paths: string[]): Promise<GitShelfSel[]> {
  const sel = ui().wt(path).sel;
  const out: GitShelfSel[] = [];
  for (const e of entries.filter((x) => paths.includes(x.path))) {
    const kind = (e.kind === "untracked" ? "untracked" : e.kind === "added" ? "added" : e.kind === "deleted" ? "deleted" : e.kind === "renamed" ? "renamed" : "modified") as GitShelfSel["kind"];
    const p = sel.partial[e.path];
    if (fileCheck(e.path, sel) === "some" && p && kind === "modified") {
      const d = await api.gitFileDiff(pid, path, e.path, e.from);
      const m = computeDiff(d.old_text, d.new_text);
      if (!m || textSig(d.old_text, d.new_text) !== p.sig) throw t("{path} 在勾选块之后又更改了，请重新检查它的勾选", { path: e.path });
      const on = new Set(p.on);
      const patch = buildPatch(e.path, m, on);
      const keep = buildPatch(e.path, m, new Set(m.blocks.map((b) => b.id).filter((id) => !on.has(id))));
      if (!patch) throw t("{path} 没有勾选任何块", { path: e.path });
      out.push({ path: e.path, from: e.from, kind, patch, keep: keep ?? null });
      if (!keep) out[out.length - 1] = { path: e.path, from: e.from, kind };
    } else out.push({ path: e.path, from: e.from, kind });
  }
  return out;
}

/** The files the shelve dialog starts with: those the commit panel has ticked (whole or in part). */
export async function ticked(path: string): Promise<string[]> {
  const pid = st().projectId;
  if (!pid) return [];
  const status = await api.gitStatus(pid, path, false);
  return includedFiles(status.entries, ui().wt(path).sel).map((e) => e.path);
}

export async function runShelve(path: string, name: string, paths: string[]): Promise<GitShelfItem | null> {
  const pid = st().projectId;
  if (!pid) return null;
  const s = st();
  try {
    const status = await api.gitStatus(pid, path, false);
    const files = await shelfSels(pid, path, status.entries, paths);
    const item = await api.gitShelfCreate(pid, path, { name, files });
    s.notify(t("已搁置「{name}」（{filesCount} 个文件）：它们从工作区移走了，在「储藏与搁置」里可以恢复", { name: item.name, filesCount: item.files.length }), "info", undefined, {
      life: 8000,
      actions: [{ label: t("查看"), primary: true, fn: () => (useGitUi.setState({ wantShelf: true }), s.openGit("stash", undefined, path)) }],
    });
    ui().bumpStash();
    refreshAll();
    return item;
  } catch (e) {
    s.notify(msg(e), "error");
    // (the item can be there all the same: files in use that could not be taken out of the worktree)
    ui().bumpStash();
    refreshAll();
    return null;
  }
}

export async function restoreShelf(path: string, item: GitShelfItem, files: string[] | null, keep: boolean): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  const s = st();
  try {
    const o = await api.gitShelfRestore(pid, path, item.id, files, keep);
    const what = t("{filesText}已从「{name}」恢复", { filesText: filesText(o.files, files?.[0] ?? item.files[0]?.path ?? ""), name: item.name });
    if (o.status === "conflict") {
      s.notify(t("{what}，但 {conflictedCount} 个文件有冲突：冲突标记在文件里，在更改列表里解决", { what, conflictedCount: o.conflicted.length }), "error", undefined, {
        output: o.output,
        life: 12_000,
        actions: [...(undoAction(path, o.undo_id, t("恢复")) ?? []), { label: t("查看更改"), fn: () => s.openGit("commit", undefined, path) }],
      });
    } else {
      s.notify(`${what}${o.deleted ? t("，搁置项已删除") : keep ? t("，搁置项保留") : ""}${o.method === "3way" ? t("（三方合并）") : ""}`, "info", undefined, {
        output: o.output,
        life: 10_000,
        actions: [...(undoAction(path, o.undo_id, t("恢复")) ?? []), { label: t("查看更改"), fn: () => s.openGit("commit", undefined, path) }],
      });
    }
    ui().bumpStash();
    refreshAll();
    return true;
  } catch (e) {
    s.notify(msg(e), "error");
    ui().bumpStash();
    return false;
  }
}

export async function deleteShelf(path: string, item: GitShelfItem): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  const ok = await ask({ title: t("删除搁置项「{name}」？", { name: item.name }), body: t("{filesCount} 个文件的更改会从搁置里删除。它会先放进回收区，通知里可以撤销，7 天后清除。", { filesCount: item.files.length }), confirmLabel: t("删除"), danger: true });
  if (!ok) return false;
  try {
    await api.gitShelfDelete(pid, path, item.id);
    st().notify(t("已删除搁置项「{name}」", { name: item.name }), "info", undefined, {
      life: 10_000,
      actions: [
        {
          label: t("撤销"),
          primary: true,
          fn: () => {
            void api
              .gitShelfUndelete(pid, path, item.id)
              .then(() => st().notify(t("已恢复搁置项「{name}」", { name: item.name })))
              .catch((e) => st().notify(msg(e), "error"))
              .finally(() => ui().bumpStash());
          },
        },
      ],
    });
    ui().bumpStash();
    return true;
  } catch (e) {
    st().notify(msg(e), "error");
    return false;
  }
}

export async function renameShelf(path: string, item: GitShelfItem, name: string): Promise<boolean> {
  const pid = st().projectId;
  if (!pid) return false;
  try {
    await api.gitShelfRename(pid, path, item.id, name);
    ui().bumpStash();
    return true;
  } catch (e) {
    st().notify(msg(e), "error");
    return false;
  }
}

// ---- patches ------------------------------------------------------------------------------------------------------------------------

export const openPatchCreate = (path: string, source: Extract<import("./gitstore").GitDialog, { kind: "patchCreate" }>["source"]) => ui().setDialog({ kind: "patchCreate", path, source });
export const openPatchApply = (path: string, text?: string) => ui().setDialog({ kind: "patchApply", path, text });

/** The selected files (blocks of them) of the changes list as `PatchSel` (untracked files are read as new files). */
export async function patchSels(pid: string, path: string, paths: string[]): Promise<GitPatchSel[]> {
  const status = await api.gitStatus(pid, path, false);
  const sel = ui().wt(path).sel;
  const out: GitPatchSel[] = [];
  for (const e of status.entries.filter((x) => paths.includes(x.path))) {
    const p = sel.partial[e.path];
    if (fileCheck(e.path, sel) === "some" && p && e.kind === "modified") {
      const d = await api.gitFileDiff(pid, path, e.path, e.from);
      const m = computeDiff(d.old_text, d.new_text);
      if (!m || textSig(d.old_text, d.new_text) !== p.sig) throw t("{path} 在勾选块之后又更改了，请重新检查它的勾选", { path: e.path });
      const patch = buildPatch(e.path, m, new Set(p.on));
      if (patch) {
        out.push({ path: e.path, from: e.from, patch });
        continue;
      }
    }
    out.push({ path: e.path, from: e.from, untracked: e.kind === "untracked" });
  }
  return out;
}

/** Save the text where the user says (the save dialog). Resolves with the path, `null` when cancelled or failed. */
export async function savePatch(text: string, defaultName: string): Promise<string | null> {
  const dest = await api.pickSaveFile(defaultName);
  if (!dest) return null;
  try {
    await api.gitSaveText(dest, text);
    return dest;
  } catch (e) {
    st().notify(msg(e), "error");
    return null;
  }
}

export { patchFileName, openMerge };
