// Logic of the interactive rebase dialog without UI: the rows (oldest first, like the todo list of git),
// what each action may be used on, the groups squash / fixup make, the preview "N 个提交会变成 M 个", the messages of reword and squash, and
// the request that goes to the backend. No runtime imports, so `node --test` can run it directly.

import type { GitRebaseAction, GitRebaseCommit, GitRebaseItem, GitRebasePlan, GitRebaseRequest } from "./types";
import { paren, sep, t } from "./i18n.ts";

export const ACTIONS: { id: GitRebaseAction; label: string; key: string; tip: string }[] = [
  { id: "pick", get label() { return t("选取"); }, key: "P", get tip() { return t("保留这个提交"); } },
  { id: "reword", get label() { return t("改写消息"); }, key: "R", get tip() { return t("保留，但编辑消息"); } },
  { id: "edit", get label() { return t("停下来编辑"); }, key: "E", get tip() { return t("变基停在这个提交，让你修改它（改文件、修正、再插入提交），然后继续"); } },
  { id: "squash", get label() { return t("压缩"); }, key: "S", get tip() { return t("合并进上一个提交，消息合在一起"); } },
  { id: "fixup", get label() { return t("修复§变基"); }, key: "F", get tip() { return t("合并进上一个提交，丢掉这个提交的消息"); } },
  { id: "drop", get label() { return t("删除§变基"); }, key: "D", get tip() { return t("删除这个提交（它的更改不再在分支上）"); } },
];

export interface Row {
  c: GitRebaseCommit;
  action: GitRebaseAction;
  /** the new message of a `reword` row (`null`: not edited yet, the original is the start) */
  text: string | null;
}

export const initialRows = (plan: GitRebasePlan): Row[] => plan.commits.map((c) => ({ c, action: "pick", text: null }));

export const messageOf = (r: Row) => r.text ?? r.c.message;

/** The index of the first row that is kept (not dropped), -1 when all are dropped. */
export function firstKept(rows: Row[]): number {
  return rows.findIndex((r) => r.action !== "drop");
}

const joins = (a: GitRebaseAction) => a === "squash" || a === "fixup";

/** Can row `i` be squashed / fixed up? Only when a kept row is before it. */
export function canJoin(rows: Row[], i: number): boolean {
  return rows.slice(0, i).some((r) => r.action !== "drop");
}

/** Why `action` cannot be set on row `i` (`null`: it can). */
export function actionWhy(rows: Row[], i: number, action: GitRebaseAction): string | null {
  if (joins(action) && !canJoin(rows, i)) return i === 0 ? t("第一个提交前面没有可以合并进去的提交") : t("前面的提交都被删除了，没有可以合并进去的提交");
  return null;
}

export function setAction(rows: Row[], i: number, action: GitRebaseAction): Row[] {
  if (actionWhy(rows, i, action) || rows[i].action === action) return rows;
  return rows.map((r, k) => (k === i ? { ...r, action, text: action === "reword" ? (r.text ?? r.c.message) : r.text } : r));
}

/** Problems that stop the start, by row: a squash / fixup with nothing before it, a reword with an empty message. */
export function problems(rows: Row[]): (string | null)[] {
  return rows.map((r, i) => {
    if (joins(r.action) && !canJoin(rows, i)) return t("前面没有可以合并进去的提交");
    if (r.action === "reword" && !messageOf(r).trim()) return t("消息不能是空的");
    return null;
  });
}

export function firstProblem(rows: Row[]): string | null {
  if (!rows.length) return t("没有提交");
  if (firstKept(rows) < 0) return t("至少要保留一个提交（全部删除请用「重置」）");
  return problems(rows).find((p) => p) ?? null;
}

export function moveRow(rows: Row[], i: number, dir: 1 | -1): Row[] {
  const j = i + dir;
  if (i < 0 || j < 0 || j >= rows.length || i >= rows.length) return rows;
  const out = rows.slice();
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

/** Row `from` dragged to the place of row `to`. */
export function moveTo(rows: Row[], from: number, to: number): Row[] {
  if (from === to || from < 0 || to < 0 || from >= rows.length || to >= rows.length) return rows;
  const out = rows.slice();
  const [r] = out.splice(from, 1);
  out.splice(to, 0, r);
  return out;
}

/** The action a key sets (`P`, `R`, `S`, `F`, `D`; any case). */
export function keyAction(key: string): GitRebaseAction | null {
  const k = key.toLowerCase();
  return ({ p: "pick", r: "reword", e: "edit", s: "squash", f: "fixup", d: "drop" } as Record<string, GitRebaseAction>)[k] ?? null;
}

export interface Group {
  head: number;
  /** the rows folded into the head (indexes) */
  members: number[];
}

/** What the rows make: a group per kept row that is not squashed / fixed up, with the rows folded into it. */
export function groupsOf(rows: Row[]): Group[] {
  const out: Group[] = [];
  rows.forEach((r, i) => {
    if (r.action === "drop") return;
    if (joins(r.action)) out[out.length - 1]?.members.push(i);
    else out.push({ head: i, members: [] });
  });
  return out;
}

/** The message a group gets when nothing is typed: the head's, then those of the `squash` rows (a `fixup` adds none), a blank line between. */
export function defaultGroupMessage(rows: Row[], g: Group): string {
  const parts = [messageOf(rows[g.head])];
  for (const m of g.members) if (rows[m].action === "squash") parts.push(messageOf(rows[m]));
  return parts.join("\n\n");
}

/** The message of a group as the dialog shows it: `text`, and the messages of the commits it was put together from. */
export interface GroupText {
  text: string;
  parts: string[];
}

/** What the dialog shows for a group when the step with the messages opens (again): what was typed stays, commits that came in since are added. */
export function groupText(rows: Row[], g: Group, prev?: GroupText): GroupText {
  const parts = [messageOf(rows[g.head]), ...g.members.filter((m) => rows[m].action === "squash").map((m) => messageOf(rows[m]))];
  if (!prev || prev.text === prev.parts.join("\n\n")) return { text: defaultGroupMessage(rows, g), parts };
  const left = [...prev.parts];
  const added = parts.filter((p) => {
    const i = left.indexOf(p);
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
  return { text: added.length ? [prev.text.trimEnd(), ...added].join("\n\n") : prev.text, parts };
}

/** Groups that have a `squash` row: the ones whose message the dialog asks about before it starts. */
export function squashGroups(rows: Row[]): Group[] {
  return groupsOf(rows).filter((g) => g.members.some((m) => rows[m].action === "squash"));
}

export interface Preview {
  before: number;
  after: number;
  dropped: number;
  squashed: number;
  reworded: number;
  /** rows set to `edit`: the rebase stops at each of them */
  edits: number;
  moved: boolean;
}

/** Did the order of the kept rows change (against the original order of the plan)? */
function reordered(rows: Row[], original: GitRebaseCommit[]): boolean {
  const idx = new Map(original.map((c, i) => [c.hash, i]));
  const order = rows.map((r) => idx.get(r.c.hash) ?? -1);
  return order.some((v, i) => v !== i);
}

export function preview(rows: Row[], original: GitRebaseCommit[]): Preview {
  return {
    before: rows.length,
    after: groupsOf(rows).length,
    dropped: rows.filter((r) => r.action === "drop").length,
    squashed: rows.filter((r) => joins(r.action)).length,
    reworded: rows.filter((r) => r.action === "reword").length,
    edits: rows.filter((r) => r.action === "edit").length,
    moved: reordered(rows, original),
  };
}

export function previewText(p: Preview): string {
  const bits: string[] = [];
  if (p.moved) bits.push(t("顺序变了"));
  if (p.dropped) bits.push(t("{dropped} 个删除", { dropped: p.dropped }));
  if (p.squashed) bits.push(t("{squashed} 个合并", { squashed: p.squashed }));
  if (p.reworded) bits.push(t("{reworded} 个改消息", { reworded: p.reworded }));
  if (p.edits) bits.push(t("{edits} 个会停下来让你修改", { edits: p.edits }));
  return t("{before} 个提交会变成 {after} 个{p2}", { before: p.before, after: p.after, p2: bits.length ? paren(bits.join(sep())) : "" });
}

/** Anything different from what the branch has now? */
export function isChanged(rows: Row[], original: GitRebaseCommit[]): boolean {
  if (rows.length !== original.length) return true;
  if (reordered(rows, original)) return true;
  return rows.some((r) => r.action !== "pick");
}

/** The request: `groupText` holds what the dialog asked for the groups with a `squash` (by hash of the head). */
export function buildRequest(plan: GitRebasePlan, rows: Row[], groupText: Record<string, string> = {}): GitRebaseRequest {
  const gs = groupsOf(rows);
  const items: GitRebaseItem[] = rows.map((r) => ({ hash: r.c.hash, action: r.action }));
  for (const g of gs) {
    const head = rows[g.head];
    const text = groupText[head.c.hash];
    if (text !== undefined && g.members.some((m) => rows[m].action === "squash")) items[g.head].message = text;
    else if (head.action === "reword") items[g.head].message = messageOf(head);
  }
  return { hash: plan.commits[0].hash, expect_head: plan.head, items, ...(plan.onto ? { onto: plan.onto } : {}) };
}

/** The line above the list when some of the commits are pushed. */
export function pushedWarning(plan: GitRebasePlan): string | null {
  if (!plan.pushed) return null;
  const all = plan.pushed === plan.commits.length;
  return t("{p0}已经推送。变基会改写它们，之后推送需要强制推送{p1}。", { p0: all ? t("这些提交都") : t("其中 {pushed} 个提交", { pushed: plan.pushed }), p1: plan.upstream ? paren(plan.upstream) : "" });
}

export function doneText(o: { status: string; before: number; after: number; stop?: { short: string; subject: string } | null }, branch: string | null): string {
  if (o.status === "edit" && o.stop) return t("变基停在 {short} {subject}，供你修改", { short: o.stop.short, subject: o.stop.subject });
  const n = t("{before} 个提交{p1}", { before: o.before, p1: o.before === o.after ? "" : t("变成 {after} 个", { after: o.after }) });
  if (o.status === "ok") return o.before === o.after ? t("已变基 {p0}：重排了 {before} 个提交", { p0: branch ?? "HEAD", before: o.before }) : t("已变基 {p0}：{n}", { p0: branch ?? "HEAD", n });
  return t("变基停在了中间：{p0}", { p0: o.status === "conflict" ? t("有文件冲突") : t("需要处理") });
}
