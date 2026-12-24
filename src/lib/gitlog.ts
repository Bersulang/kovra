// Logic of the log's actions without UI: the selection of commits, what the context menu offers and why
// an item is grey, the filters of the toolbar (what they send to git, how they are remembered and summarised), the highlight, the texts of the
// reset dialog and the notifications. No runtime imports, so `node --test` can run it directly.

import type { GitCommitFacts, GitCommit, GitLogFacts, GitLogFilter, GitResetMode, GitResetPlan } from "./types";
import { clauses, labels, t } from "./i18n.ts";

export const shortHash = (h: string) => h.slice(0, 7);

// ---------------------------------------------------------------------------------------------
// selection: click, Ctrl+click, Shift+click, Shift+arrows
// ---------------------------------------------------------------------------------------------

/** The commits that are selected (`picks`), the one the keyboard is on (`cursor`) and where a Shift range starts (`anchor`), all by hash. */
export interface Sel {
  anchor: string | null;
  cursor: string | null;
  picks: string[];
}

export const NO_SEL: Sel = { anchor: null, cursor: null, picks: [] };

const sortLike = (order: string[], hashes: Iterable<string>): string[] => {
  const at = new Map(order.map((h, i) => [h, i]));
  return [...new Set(hashes)].filter((h) => at.has(h)).sort((a, b) => at.get(a)! - at.get(b)!);
};

function between(order: string[], a: string, b: string): string[] {
  const i = order.indexOf(a);
  const j = order.indexOf(b);
  if (i < 0 || j < 0) return [b];
  return order.slice(Math.min(i, j), Math.max(i, j) + 1);
}

/** A click on `hash`: plain = just it, Ctrl = toggle it, Shift = from the anchor to it (Ctrl+Shift adds the range to what is selected). */
export function clickSel(sel: Sel, order: string[], hash: string, mods: { ctrl?: boolean; shift?: boolean }): Sel {
  if (mods.shift && sel.anchor && order.includes(sel.anchor)) {
    const range = between(order, sel.anchor, hash);
    return { anchor: sel.anchor, cursor: hash, picks: sortLike(order, mods.ctrl ? [...sel.picks, ...range] : range) };
  }
  if (mods.ctrl) {
    const has = sel.picks.includes(hash);
    return { anchor: hash, cursor: hash, picks: sortLike(order, has ? sel.picks.filter((h) => h !== hash) : [...sel.picks, hash]) };
  }
  return { anchor: hash, cursor: hash, picks: [hash] };
}

/** The keyboard moved to `hash`: alone, or with Shift the range from the anchor. */
export function moveSel(sel: Sel, order: string[], hash: string, extend: boolean): Sel {
  if (!extend || !sel.anchor || !order.includes(sel.anchor)) return { anchor: hash, cursor: hash, picks: [hash] };
  return { anchor: sel.anchor, cursor: hash, picks: sortLike(order, between(order, sel.anchor, hash)) };
}

/** What is selected, as commits in the order of the log (newest first); hashes that are gone are dropped. */
export function selectedCommits(commits: GitCommit[], sel: Sel): GitCommit[] {
  const set = new Set(sel.picks);
  return commits.filter((c) => set.has(c.hash));
}

/** The selection after the list was read again: what is still there. */
export function keepSel(sel: Sel, order: string[]): Sel {
  const has = new Set(order);
  const picks = sel.picks.filter((h) => has.has(h));
  if (!picks.length) return NO_SEL;
  return { anchor: sel.anchor && has.has(sel.anchor) ? sel.anchor : picks[0], cursor: sel.cursor && has.has(sel.cursor) ? sel.cursor : picks[picks.length - 1], picks };
}

/**
 * The files of several selected commits as one list: only when they follow each other on one line (each is the first parent of the next and
 * none is a merge). Returns the oldest and the newest; the diff runs from the oldest's parent to the newest.
 */
export function linearRange(commitsNewestFirst: { hash: string; parents: string[] }[]): { oldest: string; newest: string; root: boolean } | null {
  const c = commitsNewestFirst;
  if (c.length < 2) return null;
  for (let i = 0; i < c.length; i++) {
    if (c[i].parents.length > 1) return null;
    if (i + 1 < c.length && c[i].parents[0] !== c[i + 1].hash) return null;
  }
  const oldest = c[c.length - 1];
  return { oldest: oldest.hash, newest: c[0].hash, root: oldest.parents.length === 0 };
}

// ---------------------------------------------------------------------------------------------
// the context menu
// ---------------------------------------------------------------------------------------------

export const opName = (op: string) => (op === "merge" ? t("合并") : op === "rebase" ? t("变基") : op === "cherry-pick" ? t("优选") : op === "am" ? t("应用补丁") : t("还原"));

export interface MenuEntry {
  id: string;
  label: string;
  /** items of one group stand together; a separator comes between groups */
  group: number;
  disabled?: boolean;
  /** why it is grey */
  why?: string;
  danger?: boolean;
}

/**
 * The items of the menu of the selected commits (`commits`, newest first), with the reason of every grey one. `facts` are what the backend says
 * about them (`null`: not read yet); `cur` is the name of the current branch (or the short hash when detached).
 */
export function menuModel(input: { commits: GitCommit[]; facts: GitLogFacts | null; cur: string }): MenuEntry[] {
  const { commits, facts, cur } = input;
  const n = commits.length;
  const one = n === 1;
  const f = (h: string) => facts?.items.find((i) => i.hash === h);
  const busy = facts?.operation ? t("正在进行{opName}，请先继续或中止它", { opName: opName(facts.operation) }) : undefined;
  const pending = !facts ? t("还在读取提交的状态…") : undefined;
  const single = one ? undefined : t("只能对单个提交使用（现在选了 {n} 个）", { n });
  const first = commits[0];
  const fact = one && first ? f(first.hash) : undefined;
  const missing = one && facts && !fact ? t("读不到这个提交的状态") : undefined;
  const entry = (id: string, label: string, group: number, why?: string, danger?: boolean): MenuEntry => ({ id, label, group, ...(why ? { disabled: true, why } : {}), ...(danger ? { danger: true } : {}) });

  const head = facts?.head ?? null;
  const out: MenuEntry[] = [];
  // 1. copy
  out.push(entry("copy-hash", n > 1 ? t("复制哈希（每行一个）") : t("复制哈希"), 0), entry("copy-short", n > 1 ? t("复制短哈希（每行一个）") : t("复制短哈希"), 0), entry("copy-subject", n > 1 ? t("复制提交消息（每行一个）") : t("复制提交消息"), 0));
  // 2. where to
  out.push(entry("checkout", t("签出修订"), 1, single ?? (facts?.detached && first && head === first.hash ? t("已经签出了这个提交") : undefined)));
  out.push(entry("new-branch", t("基于此新建分支…"), 1, single), entry("new-tag", t("新建标签…"), 1, single));
  // 3. change the branch
  const merges = commits.filter((c) => c.parents.length > 1);
  const applied = commits.filter((c) => f(c.hash)?.applied);
  const pickWhy = busy ?? pending ?? (merges.length ? (one ? t("合并提交不能优选") : t("所选里有 {mergesCount} 个合并提交，合并提交不能优选", { mergesCount: merges.length })) : undefined) ?? (applied.length ? (one ? t("这个提交已经在当前分支上") : t("所选里有 {appliedCount} 个提交已经在当前分支上，请去掉它们", { appliedCount: applied.length })) : undefined) ?? missing;
  out.push(entry("cherry-pick", n > 1 ? t("优选 {n} 个提交", { n }) : t("优选"), 2, pickWhy));
  const revertWhy = busy ?? (n > 1 && merges.length ? t("合并提交要单独还原：它需要选择主线父提交") : undefined);
  out.push(entry("revert", n > 1 ? t("还原 {n} 个提交", { n }) : t("还原提交"), 2, revertWhy));
  out.push(entry("reset", t("将 '{cur}' 重置到此处…", { cur }), 2, single ?? busy, true));
  // 4. my own commits
  const undoWhy = single ?? busy ?? pending ?? missing ?? (fact && head !== fact.hash ? t("只能撤销当前分支最新的提交") : undefined) ?? (fact?.merge ? t("合并提交不能撤销") : undefined) ?? (fact?.root ? t("这是第一个提交，没有上一个可以回到") : undefined) ?? (fact?.pushed ? t("这个提交已经推送，撤销后需要强制推送") : undefined);
  out.push(entry("undo", t("撤销提交"), 3, undoWhy));
  const rewordWhy =
    single ??
    busy ??
    pending ??
    missing ??
    (fact && !fact.on_head ? t("这个提交不在当前分支上") : undefined) ??
    (fact?.pushed ? t("这个提交已经推送，改写会改变已经发布的历史") : undefined) ??
    (fact && head !== fact.hash && fact.merge ? t("合并提交不能编辑消息（只有最新的合并提交可以）") : undefined) ??
    (fact && head !== fact.hash && fact.merge_above ? t("它和当前位置之间有合并提交，改写会破坏合并") : undefined);
  out.push(entry("reword", t("编辑提交消息…"), 3, rewordWhy));
  const rebaseWhy =
    single ??
    busy ??
    pending ??
    missing ??
    (facts?.detached === false && fact && !fact.on_head ? t("这个提交不在当前分支上") : undefined) ??
    (fact && !fact.on_head ? t("这个提交不在当前分支上") : undefined) ??
    (fact?.merge ? t("合并提交不能作为变基的起点") : undefined) ??
    (fact?.merge_above ? t("它和当前位置之间有合并提交，交互式变基不能改写合并") : undefined) ??
    (fact && fact.above + 1 > 200 ? t("从这里到当前位置超过 200 个提交") : undefined);
  out.push(entry("rebase", t("从这里进行交互式变基…"), 3, rebaseWhy));
  // 4b. rewrite the history of the branch without a dialog of the interactive rebase: the selected commits are squashed / dropped
  const facts6 = commits.map((c) => f(c.hash));
  const oldest = facts6.reduce<GitCommitFacts | undefined>((a, x) => (x && (!a || x.above > a.above) ? x : a), undefined);
  const rewriteBase =
    busy ??
    pending ??
    (facts6.some((x) => !x) ? t("读不到所选提交的状态") : undefined) ??
    (facts6.some((x) => x && !x.on_head) ? (one ? t("这个提交不在当前分支上") : t("所选的提交必须都在当前分支上")) : undefined) ??
    (facts6.some((x) => x?.merge) ? t("合并提交不能压缩或删除（它们会破坏合并）") : undefined) ??
    (oldest?.merge_above ? t("它和当前位置之间有合并提交，改写会破坏合并") : undefined) ??
    (oldest && oldest.above + 1 > 200 ? t("从最早的所选提交到当前位置超过 200 个提交") : undefined);
  if (n >= 2) out.push(entry("squash", t("压缩 {n} 个提交…", { n }), 3, rewriteBase));
  out.push(entry("drop-commits", n > 1 ? t("删除 {n} 个提交…", { n }) : t("删除提交…"), 3, rewriteBase, true));
  const pushWhy = single ?? pending ?? missing ?? (facts?.detached ? t("现在不在任何分支上（detached HEAD）") : undefined) ?? (fact && !fact.on_head ? t("只能推送当前分支上的提交") : undefined) ?? (fact?.pushed ? t("这个提交已经推送了") : undefined);
  out.push(entry("push-upto", t("推送到此处为止…"), 3, pushWhy));
  out.push(entry("make-patch", n > 1 ? t("创建补丁（{n} 个提交）…", { n }) : t("创建补丁…"), 4));
  // 5. compare
  out.push(entry("compare-local", t("与本地比较"), 4, single), entry("open-diff", t("在新标签中打开差异"), 4, single));
  if (n >= 2) out.push(entry("compare-two", t("比较这两个提交"), 4, n === 2 ? undefined : t("只能比较两个提交（现在选了 {n} 个）", { n })));
  return out;
}

// ---------------------------------------------------------------------------------------------
// filters
// ---------------------------------------------------------------------------------------------

export type DatePreset = "none" | "1d" | "7d" | "30d" | "custom";
export type HighlightMode = "none" | "branch" | "mine";

/** What the toolbar of the log has set (kept per repository). */
export interface LogFilterState {
  /** refs; empty = every branch; `["HEAD"]` = the current branch only */
  branches: string[];
  /** e-mail addresses */
  authors: string[];
  preset: DatePreset;
  /** `YYYY-MM-DD`, for `custom` */
  from: string;
  to: string;
  paths: string[];
  highlight: HighlightMode;
}

export const emptyFilter = (): LogFilterState => ({ branches: [], authors: [], preset: "none", from: "", to: "", paths: [], highlight: "none" });

const DAYS = { "1d": 1, "7d": 7, "30d": 30 } as const;

/** Is a date filter set that makes sense (a custom range needs at least one date, and the start may not be after the end)? */
export function customRangeError(from: string, to: string): string | null {
  if (!from && !to) return t("选择开始或结束日期");
  if (from && to && from > to) return t("开始日期不能晚于结束日期");
  return null;
}

/** The filter that is applied: a custom range with an error is not. */
export function effectiveFilter(s: LogFilterState): LogFilterState {
  return s.preset === "custom" && customRangeError(s.from, s.to) ? { ...s, preset: "none" } : s;
}

export function isFiltered(s: LogFilterState): boolean {
  const e = effectiveFilter(s);
  return e.branches.length > 0 || e.authors.length > 0 || e.preset !== "none" || e.paths.length > 0;
}

/** What goes to `git_log`: the scope and the filter (`null` when nothing is set). `["HEAD"]` is the old "当前分支" scope. */
export function filterRequest(s: LogFilterState): { scope: "all" | "head"; filter: GitLogFilter | null } {
  const e = effectiveFilter(s);
  const headOnly = e.branches.length === 1 && e.branches[0] === "HEAD";
  const f: GitLogFilter = {
    branches: headOnly ? [] : e.branches,
    authors: e.authors,
    // (git takes a date alone for that day at the present time of day)
    since: e.preset === "custom" ? (e.from ? `${e.from} 00:00:00` : null) : e.preset !== "none" ? `${DAYS[e.preset]} ${DAYS[e.preset] === 1 ? "day" : "days"} ago` : null,
    until: e.preset === "custom" && e.to ? `${e.to} 23:59:59` : null,
    paths: e.paths,
  };
  const empty = !f.branches.length && !f.authors.length && !f.since && !f.until && !f.paths.length;
  return { scope: headOnly ? "head" : "all", filter: empty ? null : f };
}

export const toggleIn = <T>(list: T[], v: T): T[] => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

export function branchSummary(branches: string[]): string {
  if (!branches.length) return t("分支§种类");
  if (branches.length === 1) return branches[0] === "HEAD" ? t("当前分支") : branches[0];
  return t("{branchesCount} 个分支", { branchesCount: branches.length });
}

export function authorSummary(authors: string[], me: string | null, names: Record<string, string> = {}): string {
  if (!authors.length) return t("作者");
  if (authors.length === 1) return me && authors[0].toLowerCase() === me.toLowerCase() ? t("我") : (names[authors[0]] ?? authors[0].split("@")[0]);
  return t("{authorsCount} 位作者", { authorsCount: authors.length });
}

export function dateSummary(s: LogFilterState): string {
  const e = effectiveFilter(s);
  if (e.preset === "none") return t("日期");
  if (e.preset === "custom") return `${e.from ? e.from.slice(5).replace("-", "/") : "…"} – ${e.to ? e.to.slice(5).replace("-", "/") : "…"}`;
  return { "1d": t("最近 1 天"), "7d": t("最近 7 天"), "30d": t("最近 30 天") }[e.preset];
}

export function pathSummary(paths: string[]): string {
  if (!paths.length) return t("路径");
  if (paths.length === 1) {
    const p = paths[0].replace(/\/$/, "");
    return p.length > 18 ? `…${p.slice(-17)}` : p;
  }
  return t("{pathsCount} 个路径", { pathsCount: paths.length });
}

export const filterKey = (projectId: string, repo: string) => `kovra.git.logfilter.${projectId}|${repo}`;

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, 50) : []);

export function loadFilter(storage: Pick<Storage, "getItem"> | null, key: string): LogFilterState {
  try {
    const v = JSON.parse(storage?.getItem(key) ?? "null");
    if (!v || typeof v !== "object") return emptyFilter();
    const preset: DatePreset = ["none", "1d", "7d", "30d", "custom"].includes(v.preset) ? v.preset : "none";
    const date = (x: unknown) => (typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : "");
    const highlight: HighlightMode = v.highlight === "branch" || v.highlight === "mine" ? v.highlight : "none";
    return { branches: strings(v.branches), authors: strings(v.authors), preset, from: date(v.from), to: date(v.to), paths: strings(v.paths), highlight };
  } catch {
    return emptyFilter();
  }
}

export function saveFilter(storage: Pick<Storage, "setItem" | "removeItem"> | null, key: string, s: LogFilterState) {
  try {
    const blank = JSON.stringify(s) === JSON.stringify(emptyFilter());
    if (blank) storage?.removeItem(key);
    else storage?.setItem(key, JSON.stringify(s));
  } catch {
    /* not remembered */
  }
}

/** `branches` that are really refs of the repository (a branch that was deleted since is dropped). */
export function pruneBranches(branches: string[], refs: { name: string }[]): string[] {
  const names = new Set(refs.map((r) => r.name));
  return branches.filter((b) => b === "HEAD" || names.has(b));
}

// ---------------------------------------------------------------------------------------------
// highlight
// ---------------------------------------------------------------------------------------------

/**
 * Which rows are the ones the highlight is about (`null`: no highlight). `branch`: only the current branch has them (`unique`, from git);
 * `mine`: the author's address is `me`.
 */
export function highlightFlags(mode: HighlightMode, commits: { hash: string; email: string }[], unique: Set<string> | null, me: string | null): boolean[] | null {
  if (mode === "branch") return unique ? commits.map((c) => unique.has(c.hash)) : null;
  if (mode === "mine") return me ? commits.map((c) => c.email.toLowerCase() === me.toLowerCase()) : null;
  return null;
}

export const HIGHLIGHT_LABEL: Record<HighlightMode, string> = labels({ none: "不高亮", branch: "当前分支独有的提交", mine: "我的提交" });

// ---------------------------------------------------------------------------------------------
// reset
// ---------------------------------------------------------------------------------------------

export const RESET_MODES: { id: GitResetMode; label: string; desc: string; danger?: boolean }[] = [
  { id: "soft", get label() { return t("软"); }, get desc() { return t("保留更改，并保持暂存（相当于撤销这些提交，更改还在暂存区）"); } },
  { id: "mixed", get label() { return t("混合"); }, get desc() { return t("保留更改，取消暂存（默认）"); } },
  { id: "hard", get label() { return t("硬"); }, get desc() { return t("丢弃所有更改：未提交的更改也会丢失"); }, danger: true },
  { id: "keep", get label() { return t("保留"); }, get desc() { return t("保留未提交的更改；更改和目标版本冲突时拒绝重置"); } },
];

/** "当前分支 'main' 会从 abc1234 移到 def5678，3 个提交不再在这个分支上". */
export function resetSummary(p: GitResetPlan): string {
  const who = p.detached ? "HEAD" : t("当前分支 '{cur}'", { cur: p.cur });
  if (p.same) return t("{who}已经在 {to} 上。", { who, to: p.to });
  const drop = p.dropped ? t("，{dropped} 个提交不再在{p1}", { dropped: p.dropped, p1: p.detached ? t("这个位置上") : t("这个分支上") }) : t("，没有提交离开这个分支（只是向前移动）");
  return t("{who} 会从 {from} 移到 {to}{drop}", { who, from: p.from, to: p.to, drop });
}

export const resetPushedWarning = (p: GitResetPlan): string | null => (p.dropped_pushed ? t("这些提交里有已经推送的：重置之后再推送需要强制推送。") : null);

/** The sentence under the red button of a hard reset. */
export function resetHardWarning(p: GitResetPlan): string {
  const parts: string[] = [];
  if (p.dropped) parts.push(t("{dropped} 个提交不再在{p1}", { dropped: p.dropped, p1: p.detached ? t("这个位置上") : t("这个分支上") }));
  if (p.changed) parts.push(t("{changed} 个文件的未提交更改会丢失，不能恢复", { changed: p.changed }));
  return parts.length ? t("{p0}。未跟踪的文件不受影响。", { p0: clauses(parts) }) : t("没有未提交的更改，也没有提交会离开：工作区已经是这个版本。");
}

/** The undo of a reset: what to send to `git_reset` (`null`: there is none, and why). */
export function resetUndo(o: { from: string; to: string; mode: GitResetMode; dirty_before: boolean }): { request: { target: string; mode: GitResetMode; expect_head: string } } | { why: string } {
  if (o.from === o.to) return { why: t("没有移动，不需要撤销") };
  if (o.mode === "hard" && o.dirty_before) return { why: t("硬重置丢弃了未提交的更改，无法撤销") };
  const mode: GitResetMode = o.mode === "soft" ? "soft" : o.mode === "mixed" ? "mixed" : "keep";
  return { request: { target: o.from, mode, expect_head: o.to } };
}

export const RESET_NAME: Record<GitResetMode, string> = labels({ soft: "软", mixed: "混合", hard: "硬", keep: "保留" });

// ---------------------------------------------------------------------------------------------
// compare tabs of commits
// ---------------------------------------------------------------------------------------------

/** Title of a compare tab: `branch` `<x> ↔ <cur>`, `worktree` `<x> ↔ 工作区`, `commit` `<hash> 的更改`, `commits` `<older> ↔ <newer>`. */
export function tabTitle(tab: { kind: string; x: string; cur: string; y?: string; label?: string }): string {
  const x = tab.label ?? tab.x;
  if (tab.kind === "refs") return `${tab.y ?? tab.cur} ↔ ${tab.x}`;
  if (tab.kind === "commits") return `${shortHash(tab.y ?? tab.cur)} ↔ ${shortHash(tab.x)}`;
  if (tab.kind === "worktree") return t("{x} ↔ 工作区", { x });
  if (tab.kind === "commit") return t("{x} 的更改", { x });
  return `${x} ↔ ${tab.cur}`;
}

// ---------------------------------------------------------------------------------------------
// notifications
// ---------------------------------------------------------------------------------------------

export const pickDoneText = (kind: "cherry-pick" | "revert", n: number) => (kind === "revert" ? t("已还原 {n} 个提交", { n }) : t("已优选 {n} 个提交", { n }));

/** What the toast says when a pick stops: a conflict (files), or a commit that became empty. */
export function pickStopText(kind: "cherry-pick" | "revert", status: "conflict" | "stopped"): string {
  const name = kind === "revert" ? t("还原") : t("优选");
  return status === "conflict" ? t("{name}遇到冲突：解决冲突后点页顶的「继续」，或「跳过」这个提交、「中止」{name}", { name }) : t("{name}停住了：这个提交的更改已经在当前分支里（变成了空提交）。点页顶的「跳过」，或「中止」", { name });
}

/** The first line of a commit message is long: the hint of the reword dialog. */
export const subjectTooLong = (message: string) => (message.split("\n")[0] ?? "").length > 72;

/** How a reword says what it did. */
export const rewordDoneText = (hash: string, rewritten: number) => t("已修改 {shortHash} 的消息{p1}", { shortHash: shortHash(hash), p1: rewritten > 1 ? t("（它上面的 {p0} 个提交也改写了，哈希变了）", { p0: rewritten - 1 }) : "" });
