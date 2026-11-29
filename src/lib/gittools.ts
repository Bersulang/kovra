// Pure logic of the Git tools: squash / drop requests built from the log, the options of the merge
// and rebase dialogs (what excludes what, the command shown), the commit message history and checks, the shelf and patch names, the
// candidates of "go to hash / branch / tag", the texts of the edit stop. No runtime imports, so `node --test` can run it.

import type { GitMessageEntry, GitRebaseCommit, GitRebaseItem, GitRebasePlan, GitRebaseRequest, GitStopInfo } from "./types";
import { t } from "./i18n.ts";

// ---- squash and drop (they use the engine of the interactive rebase without its dialog) ----------------------------------

/** The message of the squashed commit before the user edits it: the messages of the commits, oldest first, a blank line between. */
export function squashMessage(commits: { message: string }[]): string {
  return commits.map((c) => c.message.replace(/\s+$/, "")).join("\n\n");
}

/**
 * The request that squashes the selected commits. `plan` starts at the oldest selected commit (it is the first of `plan.commits`): it stays
 * where it is, the other selected ones follow it as `squash` (their order kept), the unselected ones keep their order after them.
 */
export function squashRequest(plan: GitRebasePlan, selected: string[], message: string): GitRebaseRequest {
  const sel = new Set(selected);
  const [head, ...rest] = plan.commits;
  const items: GitRebaseItem[] = [{ hash: head.hash, action: "pick", message }];
  for (const c of rest) if (sel.has(c.hash)) items.push({ hash: c.hash, action: "squash" });
  for (const c of rest) if (!sel.has(c.hash)) items.push({ hash: c.hash, action: "pick" });
  return { hash: head.hash, expect_head: plan.head, items };
}

/** The selected commits of the plan, oldest first (the plan lists everything from the oldest selected to HEAD). */
export const selectedOf = (plan: GitRebasePlan, selected: string[]): GitRebaseCommit[] => plan.commits.filter((c) => selected.includes(c.hash));

/** Are all the commits from the first selected one up to HEAD selected? Then there is nothing to replay: the branch just goes back (`reset --keep`). */
export const dropsTail = (plan: GitRebasePlan, selected: string[]): boolean => plan.commits.every((c) => selected.includes(c.hash));

/** Why the selected commits cannot be dropped (`null`: they can): the tail of a branch that starts at its first commit has nothing to go back to. */
export function dropProblem(plan: GitRebasePlan, selected: string[]): string | null {
  if (dropsTail(plan, selected) && !plan.base) return t("这会删掉分支上的全部提交，没有可以回到的位置");
  return null;
}

export function dropRequest(plan: GitRebasePlan, selected: string[]): GitRebaseRequest {
  const sel = new Set(selected);
  return { hash: plan.commits[0].hash, expect_head: plan.head, items: plan.commits.map((c) => ({ hash: c.hash, action: sel.has(c.hash) ? "drop" : "pick" })) };
}

/** The text above the squash dialog: how many commits become one, and the push warning. */
export function squashSummary(n: number, pushed: number): { text: string; warn: string | null } {
  return { text: t("{n} 个提交会合并成 1 个", { n }), warn: pushed ? t("其中 {pushed} 个提交已经推送。合并会改写历史，之后推送需要强制推送。", { pushed }) : null };
}

export function dropSummary(n: number, pushed: number): { text: string; warn: string | null } {
  return { text: t("{n} 个提交的更改会从分支上消失", { n }), warn: pushed ? t("其中 {pushed} 个提交已经推送，之后推送需要强制推送。", { pushed }) : null };
}

// ---- the merge dialog -------------------------------------------------------------------------------------------------

export interface MergeOpts {
  no_ff: boolean;
  ff_only: boolean;
  squash: boolean;
  no_commit: boolean;
  message: boolean;
}

export const noMergeOpts = (): MergeOpts => ({ no_ff: false, ff_only: false, squash: false, no_commit: false, message: false });

export const MERGE_CHIPS: { id: keyof MergeOpts; label: string; tip: string }[] = [
  { id: "no_ff", label: "--no-ff", get tip() { return t("即使能快进也创建合并提交"); } },
  { id: "ff_only", label: "--ff-only", get tip() { return t("只允许快进，否则拒绝合并"); } },
  { id: "squash", label: "--squash", get tip() { return t("把所有更改压成一份留在工作区，不创建提交也不记录合并"); } },
  { id: "no_commit", label: "--no-commit", get tip() { return t("合并后先不提交，让你检查结果"); } },
  { id: "message", get label() { return t("-m 消息"); }, get tip() { return t("自定义合并提交的消息"); } },
];

/** Why the option cannot be turned on with the ones that are on (`null`: it can). */
export function mergeOptionWhy(o: MergeOpts, id: keyof MergeOpts): string | null {
  if (o[id]) return null;
  if (id === "ff_only" && o.no_ff) return t("--ff-only 和 --no-ff 互相矛盾");
  if (id === "no_ff" && o.ff_only) return t("--no-ff 和 --ff-only 互相矛盾");
  if (id === "ff_only" && o.squash) return t("--ff-only 和 --squash 不能同时使用");
  if (id === "squash" && o.ff_only) return t("--squash 和 --ff-only 不能同时使用");
  if (id === "squash" && o.no_ff) return t("--squash 和 --no-ff 不能同时使用");
  if (id === "no_ff" && o.squash) return t("--no-ff 和 --squash 不能同时使用");
  if (id === "message" && o.squash) return t("--squash 不创建提交，消息用不上（去提交页写）");
  if (id === "message" && o.ff_only) return t("--ff-only 不创建合并提交，消息用不上");
  if (id === "squash" && o.message) return t("--squash 不创建提交，先去掉自定义消息");
  if (id === "ff_only" && o.message) return t("--ff-only 不创建合并提交，先去掉自定义消息");
  return null;
}

/** The command the merge dialog will run (shown live under the options). */
export function mergeCommand(target: string, o: MergeOpts, message: string): string {
  const parts = ["git", "merge"];
  if (o.no_ff) parts.push("--no-ff");
  if (o.ff_only) parts.push("--ff-only");
  if (o.squash) parts.push("--squash");
  if (o.no_commit) parts.push("--no-commit");
  const m = message.trim();
  if (o.message && m && !o.squash && !o.ff_only) parts.push("-m", JSON.stringify(m.split("\n")[0] + (m.includes("\n") ? "…" : "")));
  else if (!o.squash) parts.push("--no-edit");
  parts.push(target.trim() || t("<分支>"));
  return parts.join(" ");
}

export interface RebaseOpts {
  interactive: boolean;
  rebase_merges: boolean;
  keep_empty: boolean;
}

export const noRebaseOpts = (): RebaseOpts => ({ interactive: false, rebase_merges: false, keep_empty: false });

export const REBASE_CHIPS: { id: keyof RebaseOpts; label: string; tip: string }[] = [
  { id: "interactive", get label() { return t("交互式"); }, get tip() { return t("在下一步里排序、压缩、编辑这些提交"); } },
  { id: "rebase_merges", label: "--rebase-merges", get tip() { return t("保留这些提交里的合并提交（重建它们）"); } },
  { id: "keep_empty", label: "--keep-empty", get tip() { return t("保留没有更改的提交"); } },
];

/** Why a rebase option cannot be on with the others. */
export function rebaseOptionWhy(o: RebaseOpts, id: keyof RebaseOpts): string | null {
  if (o[id]) return null;
  if (id === "interactive" && o.rebase_merges) return t("交互式变基不能改写合并提交，不能和 --rebase-merges 同时使用");
  if (id === "rebase_merges" && o.interactive) return t("--rebase-merges 不能用在交互式变基里（交互式变基不能改写合并）");
  if (id === "keep_empty" && o.interactive) return t("交互式变基里空提交会被丢掉（因为重排或删除而变空的提交）：不能保留");
  if (id === "interactive" && o.keep_empty) return t("交互式变基里空提交会被丢掉，不能和 --keep-empty 同时使用");
  return null;
}

export function rebaseCommand(onto: string, from: string, o: RebaseOpts): string {
  const parts = ["git", "rebase"];
  if (o.interactive) parts.push("-i");
  if (o.rebase_merges) parts.push("--rebase-merges");
  if (o.keep_empty) parts.push("--keep-empty");
  const text = onto.trim() || t("<分支>");
  if (from.trim()) parts.push("--onto", text, from.trim());
  else parts.push(text);
  return parts.join(" ");
}

/** "会把 N 个提交接到 X 后面" for the rebase dialog; `null` while the count is not known. */
export function rebasePreview(n: number | null, onto: string): string {
  if (n == null) return "";
  return n === 0 ? t("没有要变基的提交（当前分支已经在它后面）") : t("会把 {n} 个提交接到 {p1} 后面", { n, p1: onto.trim() });
}

// ---- the commit panel ---------------------------------------------------------------------------------------------------

export interface MessageNote {
  level: "warn" | "info";
  text: string;
}

/** The checks of the commit message (IDEA's Commit message inspection): they do not stop the commit. */
export function inspectMessage(message: string): MessageNote[] {
  const out: MessageNote[] = [];
  if (!message.trim()) {
    out.push({ level: "warn", text: t("提交消息是空的") });
    return out;
  }
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  const first = [...lines[0]].length;
  if (first > 72) out.push({ level: "info", text: t("第一行有 {first} 个字符，超过 72 个", { first }) });
  if (lines.length > 1 && lines[1].trim() !== "") out.push({ level: "info", text: t("第二行应该是空行（标题和正文之间）") });
  return out;
}

/** The history list filtered by what was typed (every word must be in the message, any case). */
export function filterHistory(list: GitMessageEntry[], q: string): GitMessageEntry[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return list;
  return list.filter((e) => words.every((w) => e.message.toLowerCase().includes(w)));
}

// ---- shelf, patches -------------------------------------------------------------------------------------------------------

const base = (p: string) => p.split("/").pop() ?? p;

/** The name a new shelved item starts with: the first line of the message being written, else the first file. */
export function shelfDefaultName(files: string[], message: string): string {
  const first = message.trim().split("\n")[0]?.trim();
  if (first) return first.slice(0, 80);
  if (!files.length) return "";
  return files.length === 1 ? base(files[0]) : t("{base} 等 {filesCount} 个文件", { base: base(files[0]), filesCount: files.length });
}

/** The file name the save dialog starts with: `<branch>.patch`, without what Windows does not allow in a name. */
export function patchFileName(branch: string | null, hashes?: string[]): string {
  const b = (branch ?? "changes").replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "") || "changes";
  if (hashes?.length === 1) return `${hashes[0].slice(0, 7)}.patch`;
  return `${b}.patch`;
}

/** What the apply dialog says about the files of a patch ("新增 2 · 修改 3 · 删除 1"). */
export function patchSummary(files: { kind: string }[]): string {
  const n = (k: string) => files.filter((f) => f.kind === k).length;
  const bits = [[t("新增§状态"), n("added")], [t("修改§状态"), n("modified")], [t("重命名§状态"), n("renamed")], [t("删除§状态"), n("deleted")]].filter(([, c]) => c) as [string, number][];
  return bits.map(([text, c]) => `${text} ${c}`).join(" · ") || t("没有文件");
}

// ---- go to hash / branch / tag --------------------------------------------------------------------------------------------

export const GOTO_LIMIT = 5000;

export interface GotoCandidate {
  /** what goes into the box */
  text: string;
  kind: "branch" | "remote" | "tag" | "hash";
  /** the commit it is on (when the list knows) */
  hint?: string;
}

/** Completions of the box: refs that contain the text (prefix first), then loaded commits whose hash starts with it. */
export function gotoCandidates(q: string, refs: { name: string; kind: "branch" | "remote" | "tag"; target?: string }[], hashes: string[], max = 12): GotoCandidate[] {
  const text = q.trim().toLowerCase();
  if (!text) return refs.slice(0, max).map((r) => ({ text: r.name, kind: r.kind, hint: r.target?.slice(0, 7) }));
  const hit = refs.filter((r) => r.name.toLowerCase().includes(text));
  hit.sort((a, b) => Number(!a.name.toLowerCase().startsWith(text)) - Number(!b.name.toLowerCase().startsWith(text)) || a.name.length - b.name.length);
  const out: GotoCandidate[] = hit.map((r) => ({ text: r.name, kind: r.kind, hint: r.target?.slice(0, 7) }));
  if (/^[0-9a-f]{2,40}$/.test(text)) for (const h of hashes) if (h.startsWith(text)) out.push({ text: h.slice(0, 10), kind: "hash", hint: undefined });
  return out.slice(0, max);
}

/** Is the text a commit hash (or a prefix of one)? */
export const isHashLike = (q: string) => /^[0-9a-f]{4,40}$/i.test(q.trim());

// ---- the edit stop --------------------------------------------------------------------------------------------------------

export function stopText(s: GitStopInfo): string {
  return s.kind === "edit" ? t("变基停在 {short} {subject}，供你修改", { short: s.short, subject: s.subject }) : t("变基在 {short} 之后暂停（break）", { short: s.short });
}

/** The capsule of the branch while a rebase waits. */
export const stopChip = (s: GitStopInfo) => t("变基中（停在 {short}）", { short: s.short });

// ---- picking several files of a list (Ctrl+click, Shift+click) -------------------------------------------------------------

/**
 * What a click does to the set of picked files of a list: a plain click clears it (the clicked one is the selection), Ctrl+click adds or
 * removes the clicked one (the current selection `anchor` is part of it), Shift+click picks the range from `anchor`. Returns the picked
 * paths in list order; fewer than two means nothing is picked beyond the selection.
 */
export function clickMulti(paths: string[], anchor: string | null, picked: string[], clicked: string, mods: { ctrl: boolean; shift: boolean }): string[] {
  if (mods.shift && anchor != null) {
    const a = paths.indexOf(anchor);
    const b = paths.indexOf(clicked);
    if (a < 0 || b < 0) return [];
    const [lo, hi] = a < b ? [a, b] : [b, a];
    return paths.slice(lo, hi + 1);
  }
  if (mods.ctrl) {
    const set = new Set(picked.length ? picked : anchor != null ? [anchor] : []);
    if (set.has(clicked)) set.delete(clicked);
    else set.add(clicked);
    return paths.filter((p) => set.has(p));
  }
  return [];
}

/** The files a menu on `file` works on: all the picked ones when `file` is among them, else just `file`. */
export function menuFiles<T extends { path: string }>(files: T[], picked: string[], file: T): T[] {
  return picked.length > 1 && picked.includes(file.path) ? files.filter((f) => picked.includes(f.path)) : [file];
}
