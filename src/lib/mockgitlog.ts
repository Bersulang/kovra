// What the log's context menu does, in mock mode: cherry-pick and revert make new commits,
// reset moves the branch, undo commit puts the changes back into the change list, reword writes the commits again (new hashes), tags,
// push up to a commit, and the facts that say what a commit allows. The demo history of mockgit.ts is changed in place; commits no ref
// reaches any more go to the graveyard (the 撤销 of a reset brings them back).
//
// URL parameters (`gitwork=`): `pickconflict` (every cherry-pick and revert stops on a conflict in src/router.ts, also the next commit of a
// series after 继续 / 跳过), `pickoverwrite` (local changes are in the way of a pick: 智能 asks), `pickempty` (a pick stops with an empty commit),
// `allpushed` (nothing of the branch is unpushed: the commits above the upstream are none).

import type { BranchHooks } from "./mockgitbranch";
import { mockGitFile } from "./mockgitfile";
import { ancestors, historyDetail, reindex, type History } from "./mockgit";
import { dropChanges, logGit, mockSleep, workFor } from "./mockgitwork";
import type { GitWorkCtx } from "./mockgitwork";
import type {
  GitAuthors,
  GitCommit,
  GitCommitFacts,
  GitCompareResult,
  GitContinueOutcome,
  GitFile,
  GitFlow,
  GitIntegrateOutcome,
  GitLogFacts,
  GitPickRequest,
  GitRebaseCommit,
  GitRebaseOutcome,
  GitRebasePlan,
  GitRebaseRequest,
  GitPushPreview,
  GitResetOutcome,
  GitResetPlan,
  GitResetRequest,
  GitRewordOutcome,
  GitTagCheck,
  GitTagOutcome,
  GitUndoOutcome,
  GitWorktreeCompare,
} from "./types";
import { stashAside } from "./mockgitstash";
import { ZE } from "./mockl";

const q = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
const SCENARIO = q.get("gitwork") ?? "";

const short = (h: string) => h.slice(0, 7);
const strHash = (s: string) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);
let serial = 0;
const newHash = (seed: string) => {
  const s = `${seed}:${++serial}:new`;
  return (strHash(s).toString(16) + strHash(`${s}a`).toString(16) + strHash(`${s}b`).toString(16) + strHash(`${s}c`).toString(16) + strHash(`${s}d`).toString(16)).padEnd(40, "0").slice(0, 40);
};

/** A pick that stopped, waiting for 继续 / 跳过 / 中止 (per worktree). */
interface PickState {
  kind: "cherry-pick" | "revert";
  current: string;
  rest: string[];
  mainline: number | null;
}
const picks = new Map<string, PickState>();
const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
export const clearPick = (path: string) => void picks.delete(norm(path));

const flow = <T>(outcome: T, ctx: GitWorkCtx, restarted = ctx.running()): GitFlow<T> => ({ outcome, restarted, deps: [] });

// ---- the history ----------------------------------------------------------------------------------

function find(hist: History, hash: string): GitCommit {
  const t = hash.trim();
  // a branch, a remote branch or a tag name (compare any two refs, tag menus)
  const byName = /^[0-9a-f]{7,64}$/.test(t) ? undefined : hist.refs.find((r) => r.name === t);
  if (byName) return hist.commits.find((x) => x.hash === byName.target) ?? find(hist, byName.target);
  if (!/^[0-9a-f]{7,64}$/.test(t)) throw ZE(`找不到“${t}”：它不是分支、标签或提交`, `Couldn't find “${t}”: it's not a branch, tag or commit`);
  const c = hist.commits.find((x) => x.hash.startsWith(t)) ?? [...hist.graveyard.values()].find((x) => x.hash.startsWith(t));
  if (!c) throw ZE(`找不到提交 ${short(t)}`, `Commit ${short(t)} not found`);
  return c;
}

/** Newest first, the commits HEAD reaches. */
function line(hist: History, head: string): GitCommit[] {
  const reach = ancestors(hist, [head]);
  return [...hist.commits].reverse().filter((c) => reach.has(c.hash));
}

/** The commits of the current branch that are not pushed: as many as the status says it is ahead (without an upstream, the top three). */
function unpushed(ctx: GitWorkCtx, hooks: BranchHooks): Set<string> {
  const w = workFor(ctx.path);
  const n = SCENARIO === "allpushed" ? 0 : w.upstream ? w.ahead : 3;
  return new Set(line(hooks.history(), hooks.headHash()).slice(0, n).map((c) => c.hash));
}

/** Put the commits of the graveyard that `hash` needs back (a reset is undone). */
function revive(hist: History, hash: string) {
  const need: GitCommit[] = [];
  const stack = [hash];
  while (stack.length) {
    const x = stack.pop()!;
    const c = hist.graveyard.get(x);
    if (!c || hist.index.has(x)) continue;
    need.push(c);
    stack.push(...c.parents);
  }
  for (const c of need.sort((a, b) => a.time - b.time)) {
    hist.graveyard.delete(c.hash);
    let at = hist.commits.findIndex((x) => x.time > c.time);
    if (at < 0) at = hist.commits.length;
    hist.commits.splice(at, 0, c);
  }
  reindex(hist);
}

/** Commits that no ref and no HEAD reaches go to the graveyard. */
function gc(hist: History, hooks: BranchHooks) {
  const roots = [...hist.refs.map((r) => r.target), hooks.headHash()];
  const keep = ancestors(hist, roots);
  const gone = hist.commits.filter((c) => !keep.has(c.hash));
  if (!gone.length) return;
  for (const c of gone) hist.graveyard.set(c.hash, c);
  hist.commits = hist.commits.filter((c) => keep.has(c.hash));
  reindex(hist);
}

function moveHead(hooks: BranchHooks, hash: string) {
  const hist = hooks.history();
  const b = hooks.current();
  if (!b) return hooks.setDetachedHead(hash);
  const r = hist.refs.find((x) => x.kind === "local" && x.name === b);
  if (r) r.target = hash;
  else hist.refs.push({ name: b, kind: "local", target: hash });
}

function addCommit(hooks: BranchHooks, parents: string[], subject: string, author: string, email: string, seed: string, message?: string, time = Math.floor(Date.now() / 1000)): GitCommit {
  const hist = hooks.history();
  const hash = newHash(seed);
  const c: GitCommit = { hash, parents, author, email, time, subject };
  hist.commits.push(c);
  hist.index.set(hash, hist.commits.length - 1);
  hist.seeds.set(hash, hist.seeds.get(seed) ?? seed);
  if (message) hist.messages.set(hash, message);
  return c;
}

function lastOf(ctx: GitWorkCtx, hooks: BranchHooks) {
  const w = workFor(ctx.path);
  const hist = hooks.history();
  const c = hist.commits[hist.index.get(hooks.headHash()) ?? -1];
  if (!c) return;
  const d = historyDetail(hist, c.hash);
  w.last = { hash: c.hash, subject: c.subject, message: d.message, author: c.author, time: c.time, pushed: !unpushed(ctx, hooks).has(c.hash) };
}

// ---- facts ----------------------------------------------------------------------------------------

export const trackedChanged = (path: string) => Object.values(workFor(path).files).filter((f) => f.head !== null && !f.conflict && (f.wt !== f.head || f.index !== f.head)).length;

function factsOf(ctx: GitWorkCtx, hooks: BranchHooks, hashes: string[]): GitLogFacts {
  const w = workFor(ctx.path);
  const hist = hooks.history();
  const head = hooks.headHash();
  const reach = ancestors(hist, [head]);
  const unp = unpushed(ctx, hooks);
  const remote = ancestors(hist, hist.refs.filter((r) => r.kind === "remote").map((r) => r.target));
  const subjects = new Set(line(hist, head).map((c) => c.subject));
  const items: GitCommitFacts[] = hashes.map((hh) => {
    const c = find(hist, hh);
    const on_head = reach.has(c.hash);
    const merge = c.parents.length > 1;
    const between = on_head && c.hash !== head ? [...reach].filter((x) => !ancestors(hist, [c.hash]).has(x)) : [];
    return {
      hash: c.hash,
      merge,
      root: c.parents.length === 0,
      on_head,
      pushed: on_head ? !unp.has(c.hash) : remote.has(c.hash),
      applied: on_head || (!merge && subjects.has(c.subject)),
      merge_above: between.some((x) => (hist.commits[hist.index.get(x)!]?.parents.length ?? 0) > 1),
      above: between.length,
    };
  });
  return { head, branch: hooks.current(), detached: hooks.current() == null, upstream: w.upstream, operation: w.op?.kind ?? null, dirty: trackedChanged(ctx.path) > 0, items };
}

// ---- cherry-pick and revert -----------------------------------------------------------------------

function applyOne(ctx: GitWorkCtx, hooks: BranchHooks, kind: "cherry-pick" | "revert", hash: string) {
  const hist = hooks.history();
  const w = workFor(ctx.path);
  const orig = find(hist, hash);
  const head = hooks.headHash();
  const c =
    kind === "cherry-pick"
      ? addCommit(hooks, [head], orig.subject, orig.author, orig.email, orig.hash)
      : addCommit(hooks, [head], `Revert "${orig.subject}"`, "Alex", "alex@example.com", orig.hash, `Revert "${orig.subject}"\n\nThis reverts commit ${orig.hash}.`);
  moveHead(hooks, c.hash);
  if (w.upstream) w.ahead += 1;
  lastOf(ctx, hooks);
  logGit(ctx.path, kind === "cherry-pick" ? `git cherry-pick ${short(hash)}` : `git revert --no-edit ${short(hash)}`, `[${hooks.current() ?? "HEAD"} ${short(c.hash)}] ${c.subject}`);
}

function stop(ctx: GitWorkCtx, hooks: BranchHooks, st: PickState, status: "conflict" | "stopped"): GitIntegrateOutcome {
  const w = workFor(ctx.path);
  picks.set(norm(ctx.path), st);
  w.op = { kind: st.kind, target: short(st.current), branch: hooks.current(), step: 0, total: 0, message: null, applying: ZE("9f3c2ab 修复订单列表分页", "9f3c2ab fix order list paging") };
  const f = (w.files["src/router.ts"] ??= { head: "export const routes = [];\n", index: "export const routes = [];\n", wt: "export const routes = [];\n" });
  f.conflict = status === "conflict";
  const output = status === "conflict" ? "CONFLICT (content): Merge conflict in src/router.ts" : "The previous cherry-pick is now empty, possibly due to conflict resolution.";
  logGit(ctx.path, `git ${st.kind} ${short(st.current)}`, output, { code: 1 });
  hooks.changed();
  return { status, files: status === "conflict" ? ["src/router.ts"] : [], output, stashed: false, stash_conflict: false, stash_kept: false, branch: hooks.current() };
}

/** Go on with `queue` (commits still to apply): done, or stopped again. */
function run(ctx: GitWorkCtx, hooks: BranchHooks, kind: "cherry-pick" | "revert", queue: string[], mainline: number | null): GitIntegrateOutcome {
  const out: GitIntegrateOutcome = { status: "ok", files: [], output: "", stashed: false, stash_conflict: false, stash_kept: false, branch: hooks.current() };
  for (let i = 0; i < queue.length; i++) {
    const hash = queue[i];
    if (SCENARIO === "pickconflict") return stop(ctx, hooks, { kind, current: hash, rest: queue.slice(i + 1), mainline }, "conflict");
    if (SCENARIO === "pickempty") return stop(ctx, hooks, { kind, current: hash, rest: queue.slice(i + 1), mainline }, "stopped");
    applyOne(ctx, hooks, kind, hash);
  }
  out.output = `${queue.length} commit${queue.length === 1 ? "" : "s"} applied`;
  hooks.changed();
  return out;
}

function pick(ctx: GitWorkCtx, hooks: BranchHooks, r: GitPickRequest): GitFlow<GitIntegrateOutcome> {
  const w = workFor(ctx.path);
  const hist = hooks.history();
  if (!["cherry-pick", "revert"].includes(r.kind)) throw ZE(`未知的操作：${r.kind}`, `Unknown operation: ${r.kind}`);
  if (!r.hashes.length) throw ZE("没有选中要操作的提交", "No commits selected");
  if (w.op) throw ZE(`正在进行${w.op.kind === "merge" ? "合并" : w.op.kind === "rebase" ? "变基" : w.op.kind === "cherry-pick" ? "优选" : "还原"}，请先继续或中止它`, `A ${w.op.kind === "merge" ? "merge" : w.op.kind === "rebase" ? "rebase" : w.op.kind === "cherry-pick" ? "cherry-pick" : "revert"} is in progress; continue or abort it first`);
  const facts = factsOf(ctx, hooks, r.hashes);
  const full: string[] = [];
  for (const it of facts.items) {
    const c = find(hist, it.hash);
    if (r.kind === "cherry-pick") {
      if (it.merge) throw ZE(`${short(c.hash)} 是合并提交，不能优选`, `${short(c.hash)} is a merge commit and can't be cherry-picked`);
      if (it.applied) throw ZE(`${short(c.hash)} 已经在当前分支上，不需要优选`, `${short(c.hash)} is already on the current branch`);
    } else if (it.merge) {
      if (r.hashes.length > 1) throw ZE("所选里有合并提交：合并提交要单独还原（需要选择主线父提交）", "The selection has merge commits: revert a merge commit on its own (it needs a mainline parent)");
      if (!r.mainline || r.mainline < 1 || r.mainline > c.parents.length) throw ZE(`${short(c.hash)} 是合并提交，请选择主线父提交（1 到 ${c.parents.length}）`, `${short(c.hash)} is a merge commit; choose a mainline parent (1 to ${c.parents.length})`);
    }
    full.push(c.hash);
  }
  if (!w.userName) throw ZE("还没有配置提交者身份（user.name / user.email）", "No committer identity configured (user.name / user.email)");
  const dirty = trackedChanged(ctx.path) > 0;
  if (SCENARIO === "pickoverwrite" && dirty && !r.smart) {
    const files = Object.entries(w.files).filter(([, f]) => f.head !== null && !f.conflict && f.wt !== f.head).map(([p]) => p);
    return flow({ status: "would_overwrite", files, output: "error: Your local changes would be overwritten by cherry-pick.\nhint: Commit your changes or stash them to proceed.", stashed: false, stash_conflict: false, stash_kept: false, branch: hooks.current() } satisfies GitIntegrateOutcome, ctx);
  }
  const out = run(ctx, hooks, r.kind, full, r.mainline ?? null);
  out.stashed = !!r.smart && dirty;
  if (out.stashed && out.status !== "ok") {
    out.stash_sha = stashAside(ctx, ZE(`Kovra 智能${r.kind === "revert" ? "还原" : "优选"} ${hooks.current()}`, `Kovra smart ${r.kind} ${hooks.current()}`));
    out.stash_kept = !!out.stash_sha;
  }
  return flow(out, ctx);
}

/** 继续 / 跳过 of a cherry-pick or revert that stopped: `skip` drops the commit it stopped at. */
export function goOn(ctx: GitWorkCtx, hooks: BranchHooks, skip: boolean): GitContinueOutcome {
  const w = workFor(ctx.path);
  const st = picks.get(norm(ctx.path));
  if (!st) {
    w.op = null;
    return { status: "ok", files: [], output: "" };
  }
  w.op = null;
  for (const f of Object.values(w.files)) f.conflict = false;
  picks.delete(norm(ctx.path));
  if (!skip) applyOne(ctx, hooks, st.kind, st.current);
  const o = run(ctx, hooks, st.kind, st.rest, st.mainline);
  if (o.status !== "ok") return { status: "conflict", files: o.files, output: o.output };
  logGit(ctx.path, `git ${st.kind} ${skip ? "--skip" : "--continue"}`, "");
  hooks.changed();
  return { status: "ok", files: [], output: "" };
}

// ---- reset, undo ------------------------------------------------------------------------------------

function resetPlan(ctx: GitWorkCtx, hooks: BranchHooks, target: string): GitResetPlan {
  const hist = hooks.history();
  const t = find(hist, target);
  const head = hooks.headHash();
  const keep = ancestors(hist, [t.hash]);
  const dropped = line(hist, head).filter((c) => !keep.has(c.hash));
  const unp = unpushed(ctx, hooks);
  const w = workFor(ctx.path);
  const cur = hooks.current();
  return {
    cur: cur ?? short(head),
    detached: cur == null,
    from: short(head),
    to: short(t.hash),
    to_full: t.hash,
    subject: t.subject,
    dropped: dropped.length,
    dropped_pushed: dropped.some((c) => !unp.has(c.hash)),
    changed: trackedChanged(ctx.path),
    untracked: Object.values(w.files).filter((f) => f.head === null && f.index === null && f.wt !== null).length,
    same: t.hash === head,
  };
}

function reset(ctx: GitWorkCtx, hooks: BranchHooks, r: GitResetRequest): GitFlow<GitResetOutcome> {
  const w = workFor(ctx.path);
  const hist = hooks.history();
  if (!["soft", "mixed", "hard", "keep"].includes(r.mode)) throw ZE(`未知的重置方式：${r.mode}`, `Unknown reset mode: ${r.mode}`);
  revive(hist, r.target);
  const t = find(hist, r.target);
  if (w.op) throw ZE("正在进行合并 / 变基 / 优选 / 还原，请先继续或中止它", "A merge / rebase / cherry-pick / revert is in progress; continue or abort it first");
  const head = hooks.headHash();
  if (r.expect_head && r.expect_head !== head) throw ZE("分支在这之后又移动过，不能再撤销这次重置", "The branch moved since, so this reset can't be undone anymore");
  const dirty = trackedChanged(ctx.path) > 0;
  const plan = resetPlan(ctx, hooks, t.hash);
  if (r.mode === "keep" && dirty && plan.dropped > 0 && Object.keys(w.files).some((p) => w.files[p].wt !== w.files[p].head && w.files[p].head !== null && p === "src/views/Order.vue")) {
    throw ZE("有未提交的更改和目标版本冲突，「保留」模式拒绝重置，什么都没有更改：\nerror: Entry 'src/views/Order.vue' not uptodate. Cannot merge.", "Uncommitted changes clash with the target, so “Keep” refused to reset and nothing changed:\nerror: Entry 'src/views/Order.vue' not uptodate. Cannot merge.");
  }
  moveHead(hooks, t.hash);
  gc(hist, hooks);
  if (w.upstream) w.ahead = Math.max(0, w.ahead - plan.dropped);
  if (r.mode === "hard") dropChanges(ctx.path);
  else if (r.mode !== "keep" && plan.dropped > 0) {
    // the changes of the dropped commits come back: staged (soft) or not (mixed)
    const text = ZE(`// ${plan.dropped} 个提交的更改\nexport const dropped = ${plan.dropped};\n`, `// the changes of ${plan.dropped} commits\nexport const dropped = ${plan.dropped};\n`);
    w.files["src/reset-changes.ts"] = r.mode === "soft" ? { head: null, index: text, wt: text } : { head: null, index: null, wt: text };
  }
  lastOf(ctx, hooks);
  const output = `HEAD is now at ${short(t.hash)} ${t.subject}`;
  logGit(ctx.path, `git reset --${r.mode} ${short(t.hash)}`, output);
  hooks.changed();
  return flow({ from: head, to: t.hash, mode: r.mode, output, dirty_before: dirty, dropped: plan.dropped } satisfies GitResetOutcome, ctx, r.mode === "soft" || r.mode === "mixed" ? [] : ctx.running());
}

function undoCommit(ctx: GitWorkCtx, hooks: BranchHooks): GitUndoOutcome {
  const w = workFor(ctx.path);
  const hist = hooks.history();
  const head = hooks.headHash();
  const f = factsOf(ctx, hooks, [head]).items[0];
  if (w.op) throw ZE("正在进行合并 / 变基 / 优选 / 还原，请先继续或中止它", "A merge / rebase / cherry-pick / revert is in progress; continue or abort it first");
  if (f.merge) throw ZE("最新的提交是合并提交，不能撤销", "The latest commit is a merge commit and can't be undone");
  if (f.root) throw ZE("这是仓库的第一个提交，没有可以回到的上一个提交", "This is the repository's first commit; there's no previous one to go back to");
  if (f.pushed) throw ZE("这个提交已经推送，撤销后需要强制推送，所以不提供「撤销提交」", "This commit was pushed and undoing it would need a force push, so “Undo Commit” isn't offered");
  const c = find(hist, head);
  const message = historyDetail(hist, c.hash).message;
  moveHead(hooks, c.parents[0]);
  gc(hist, hooks);
  if (w.upstream) w.ahead = Math.max(0, w.ahead - 1);
  // its changes are staged again
  const text = `// ${c.subject}\nexport const undone = true;\n`;
  w.files["src/undone.ts"] = { head: null, index: text, wt: text };
  lastOf(ctx, hooks);
  logGit(ctx.path, "git reset --soft HEAD~1", "");
  hooks.changed();
  return { hash: c.hash, subject: c.subject, message };
}

// ---- reword -----------------------------------------------------------------------------------------

function reword(ctx: GitWorkCtx, hooks: BranchHooks, hash: string, message: string): GitRewordOutcome {
  const w = workFor(ctx.path);
  const hist = hooks.history();
  const head = hooks.headHash();
  const c = find(hist, hash);
  if (!message.trim()) throw ZE("提交消息不能为空", "The commit message can't be empty");
  if (w.op) throw ZE("正在进行合并 / 变基 / 优选 / 还原，请先继续或中止它", "A merge / rebase / cherry-pick / revert is in progress; continue or abort it first");
  const f = factsOf(ctx, hooks, [c.hash]).items[0];
  if (!f.on_head) throw ZE("这个提交不在当前分支上", "This commit isn't on the current branch");
  if (f.pushed) throw ZE("这个提交已经推送，改写它会改变已经发布的历史", "This commit was pushed; rewriting it changes published history");
  if (c.hash !== head && f.merge) throw ZE("合并提交不能编辑消息（只有最新的合并提交可以）", "A merge commit's message can't be edited (except the latest one)");
  if (c.hash !== head && f.merge_above) throw ZE("它和当前位置之间有合并提交，改写会破坏合并", "There's a merge commit between it and HEAD; rewriting would break the merge");
  const clean = message.replace(/\r\n/g, "\n").trim();
  // the commit and what lies above it (oldest first), written again as copies; the originals go when nothing else reaches them
  const keep = ancestors(hist, [c.hash]);
  const chain = [...line(hist, head)].reverse().filter((x) => x.hash === c.hash || !keep.has(x.hash));
  let prev: string | null = null;
  let first = "";
  for (const o of chain) {
    const parents = o.hash === c.hash ? o.parents : [prev!];
    const subject = o.hash === c.hash ? (clean.split("\n")[0] ?? "") : o.subject;
    const copy: GitCommit = { ...o, hash: newHash(o.hash), parents, subject };
    const at = hist.index.get(o.hash)!;
    hist.commits.splice(at + 1, 0, copy);
    reindex(hist);
    hist.seeds.set(copy.hash, hist.seeds.get(o.hash) ?? o.hash);
    if (o.hash === c.hash) hist.messages.set(copy.hash, clean);
    else if (hist.messages.has(o.hash)) hist.messages.set(copy.hash, hist.messages.get(o.hash)!);
    if (o.hash === c.hash) first = copy.hash;
    prev = copy.hash;
  }
  moveHead(hooks, prev!);
  gc(hist, hooks);
  lastOf(ctx, hooks);
  logGit(ctx.path, chain.length === 1 ? "git commit --amend --only --no-verify -F -" : `git commit-tree × ${chain.length}; git update-ref`, "");
  hooks.changed();
  return { hash: first, head: prev!, rewritten: chain.length };
}

// ---- interactive rebase ----------------------------------------------------------------------

function rebasePlan(ctx: GitWorkCtx, hooks: BranchHooks, hash: string): GitRebasePlan {
  const w = workFor(ctx.path);
  const hist = hooks.history();
  const head = hooks.headHash();
  const c = find(hist, hash);
  if (w.op) throw ZE("正在进行合并 / 变基 / 优选 / 还原，请先继续或中止它", "A merge / rebase / cherry-pick / revert is in progress; continue or abort it first");
  const f = factsOf(ctx, hooks, [c.hash]).items[0];
  if (!f.on_head) throw ZE("这个提交不在当前分支上，不能从它开始变基", "This commit isn't on the current branch, so a rebase can't start from it");
  if (f.merge) throw ZE("这个提交是合并提交，交互式变基不能改写合并", "This is a merge commit, and an interactive rebase can't rewrite merges");
  if (f.merge_above) throw ZE("这个提交和 HEAD 之间有合并提交，交互式变基不能改写合并", "There's a merge commit between this commit and HEAD, and an interactive rebase can't rewrite merges");
  const chain = [...line(hist, head)].reverse().filter((x) => x.hash === c.hash || !ancestors(hist, [c.hash]).has(x.hash));
  const unp = unpushed(ctx, hooks);
  const commits: GitRebaseCommit[] = chain.map((x) => ({ hash: x.hash, short: short(x.hash), subject: x.subject, message: hist.messages.get(x.hash) ?? x.subject, author: x.author, email: x.email, time: x.time, pushed: !unp.has(x.hash) }));
  return { branch: hooks.current(), head, upstream: workFor(ctx.path).upstream, base: c.parents[0] ?? null, commits, pushed: commits.filter((x) => x.pushed).length, dirty: trackedChanged(ctx.path) > 0 };
}

interface RebaseG {
  src: string;
  msg: string;
  extra: string[];
  custom: string | null;
  edit: boolean;
}

/** A rebase that waits at an `edit` (per worktree): what is left to apply, and where the branch was. */
interface RebaseStop {
  rest: RebaseG[];
  prev: string | null;
  orig: string;
  before: number;
  total: number;
  done: number;
}
const stops = new Map<string, RebaseStop>();

/** The commits of the groups, one after the other on `prev`; returns the last. */
function build(hooks: BranchHooks, groups: RebaseG[], start: string | null): string | null {
  const hist = hooks.history();
  let prev = start;
  for (const g of groups) {
    const o = find(hist, g.src);
    const text = (g.custom ?? (g.extra.some((x) => x) ? [g.msg, ...g.extra.filter((x) => x)].join("\n\n") : g.msg)).replace(/\r\n/g, "\n").trim();
    const copy: GitCommit = { ...o, hash: newHash(o.hash), parents: prev ? [prev] : [], subject: text.split("\n")[0] ?? "" };
    hist.commits.push(copy);
    reindex(hist);
    hist.seeds.set(copy.hash, hist.seeds.get(o.hash) ?? o.hash);
    if (text !== o.subject) hist.messages.set(copy.hash, text);
    else if (hist.messages.has(o.hash)) hist.messages.set(copy.hash, hist.messages.get(o.hash)!);
    prev = copy.hash;
  }
  return prev;
}

const stopFlow = <T,>(out: T, ctx: GitWorkCtx): GitFlow<T> => ({ outcome: out, restarted: [], held: ctx.running(), deps: [] });

/** The state bar of a rebase that waits at the commit `hash`. */
function waitAt(ctx: GitWorkCtx, hooks: BranchHooks, st: RebaseStop, branchBase: string | null) {
  const w = workFor(ctx.path);
  const hist = hooks.history();
  const c = find(hist, st.prev!);
  const stop = { kind: "edit" as const, short: short(c.hash), subject: c.subject };
  w.op = { kind: "rebase", target: branchBase ? short(branchBase) : null, branch: hooks.current(), step: st.done, total: st.total, message: null, applying: null, stop };
  stops.set(norm(ctx.path), st);
  return stop;
}

function rebase(ctx: GitWorkCtx, hooks: BranchHooks, req: GitRebaseRequest): GitFlow<GitRebaseOutcome> {
  const w = workFor(ctx.path);
  const hist = hooks.history();
  const plan = rebasePlan(ctx, hooks, req.hash);
  if (plan.head !== find(hist, req.expect_head).hash) throw ZE("分支在你打开这个对话框之后又移动过，请关闭后重新打开", "The branch moved since you opened this dialog; close it and open it again");
  if (req.items.length !== plan.commits.length || req.items.some((i) => !plan.commits.some((c) => c.hash === i.hash)) || new Set(req.items.map((i) => i.hash)).size !== req.items.length) throw ZE("提交列表和分支上的不一致，请关闭后重新打开", "The commit list no longer matches the branch; close and open it again");
  let kept = 0;
  for (const it of req.items) {
    if (it.action === "reword" && !(it.message ?? "").trim()) throw ZE("消息不能是空的", "The message can't be empty");
    if (it.action === "squash" || it.action === "fixup") {
      if (!kept) throw ZE("squash / fixup 不能用在第一个保留的提交上：它前面没有可以合并进去的提交", "squash / fixup can't be used on the first kept commit: there's no commit before it to fold into");
    } else if (it.action !== "drop") kept++;
  }
  if (!kept) throw ZE("至少要保留一个提交（全部删除会让分支回到起点，请用「重置」）", "Keep at least one commit (dropping all of them takes the branch back to its start; use “Reset”)");
  if (!req.onto && req.items.every((i, k) => i.hash === plan.commits[k].hash && i.action === "pick")) throw ZE("没有任何更改：顺序和动作都和现在一样", "Nothing changes: the order and the actions are as they are now");
  const by = new Map(plan.commits.map((c) => [c.hash, c]));
  const orig = plan.head;
  const groups: RebaseG[] = [];
  for (const it of req.items) {
    const c = by.get(it.hash)!;
    if (it.action === "drop") continue;
    if (it.action === "pick" || it.action === "reword" || it.action === "edit") groups.push({ src: c.hash, msg: c.message, extra: [], custom: it.message ?? null, edit: it.action === "edit" });
    else groups[groups.length - 1].extra.push(it.action === "squash" ? c.message : "");
  }
  const base: string | null = req.onto ? find(hist, req.onto).hash : plan.base;
  const k = groups.findIndex((g) => g.edit);
  const upTo = k >= 0 ? k + 1 : groups.length;
  const prev = build(hooks, groups.slice(0, upTo), base);
  moveHead(hooks, prev!);
  gc(hist, hooks);
  lastOf(ctx, hooks);
  if (k >= 0) {
    // stops at the commit with `edit`: the rest waits
    const st: RebaseStop = { rest: groups.slice(upTo), prev, orig, before: plan.commits.length, total: groups.length, done: upTo };
    const stop = waitAt(ctx, hooks, st, base);
    const out: GitRebaseOutcome = { status: "edit", stop, files: [], output: `Stopped at ${stop.short}... ${stop.subject}\nYou can amend the commit now, with\n\n  git commit --amend\n\nOnce you are satisfied with your changes, run\n\n  git rebase --continue`, stashed: false, stash_conflict: false, branch: hooks.current(), orig, head: prev, before: plan.commits.length, after: groups.length };
    logGit(ctx.path, "git rebase -i --autostash " + (base ? short(base) : "--root"), out.output);
    hooks.changed();
    return stopFlow(out, ctx);
  }
  const conflict = SCENARIO === "rebaseconflict";
  const out: GitRebaseOutcome = { status: conflict ? "conflict" : "ok", files: conflict ? ["src/router.ts"] : [], output: conflict ? "CONFLICT (content): Merge conflict in src/router.ts" : "Successfully rebased and updated refs/heads/" + (hooks.current() ?? "HEAD") + ".", stashed: trackedChanged(ctx.path) > 0, stash_conflict: false, branch: hooks.current(), orig, head: prev, before: plan.commits.length, after: groups.length };
  if (conflict) {
    w.op = { kind: "rebase", target: short(base ?? orig), branch: hooks.current(), step: 1, total: groups.length, message: null, applying: `${short(req.items[0].hash)} ${by.get(req.items[0].hash)!.subject}` };
    const f = (w.files["src/router.ts"] ??= { head: "export const routes = [];\n", index: "export const routes = [];\n", wt: "export const routes = [];\n" });
    f.conflict = true;
  }
  logGit(ctx.path, "git rebase -i --autostash " + (base ? short(base) : "--root"), out.output, conflict ? { code: 1 } : {});
  hooks.changed();
  return flow(out, ctx);
}

/** `rebase --continue` for a rebase that waits at an `edit` (`null`: this worktree has none). */
export function continueEdit(ctx: GitWorkCtx, hooks: BranchHooks, fold: boolean): GitFlow<GitContinueOutcome> | null {
  const st = stops.get(norm(ctx.path));
  const w = workFor(ctx.path);
  if (!st && w.op?.stop) {
    // (a stop the demo started with, `gitwork=editstop`: nothing is left to apply)
    w.op = null;
    hooks.changed();
    return flow({ status: "ok", files: [], output: "Successfully rebased" } satisfies GitContinueOutcome, ctx);
  }
  if (!st) return null;
  const changed = Object.entries(w.files).filter(([, f]) => f.head !== null && !f.conflict && (f.wt !== f.head || f.index !== f.head)).map(([p]) => p);
  if (changed.length) {
    if (!fold) return stopFlow({ status: "dirty", files: changed, output: "" } satisfies GitContinueOutcome, ctx);
    for (const p of changed) {
      w.files[p].head = w.files[p].wt;
      w.files[p].index = w.files[p].wt;
    }
    logGit(ctx.path, "git add -u && git commit --amend --no-edit --no-verify", "");
  }
  const upTo = st.rest.findIndex((g) => g.edit);
  const take = upTo >= 0 ? upTo + 1 : st.rest.length;
  const prev = build(hooks, st.rest.slice(0, take), st.prev);
  moveHead(hooks, prev ?? st.prev!);
  gc(hooks.history(), hooks);
  lastOf(ctx, hooks);
  if (upTo >= 0) {
    const next: RebaseStop = { ...st, rest: st.rest.slice(take), prev, done: st.done + take };
    const stop = waitAt(ctx, hooks, next, null);
    logGit(ctx.path, "git rebase --continue", `Stopped at ${stop.short}... ${stop.subject}`);
    hooks.changed();
    return stopFlow({ status: "stopped", files: [], output: `Stopped at ${stop.short}... ${stop.subject}`, stop } satisfies GitContinueOutcome, ctx);
  }
  stops.delete(norm(ctx.path));
  w.op = null;
  logGit(ctx.path, "git rebase --continue", "Successfully rebased");
  hooks.changed();
  return flow({ status: "ok", files: [], output: "Successfully rebased and updated refs/heads/" + (hooks.current() ?? "HEAD") + "." } satisfies GitContinueOutcome, ctx);
}

/** `rebase --abort` / `--skip` at an `edit`: the branch goes back (abort) or the work in the worktree is dropped and the rebase goes on (skip). */
export function endEdit(ctx: GitWorkCtx, hooks: BranchHooks, how: "abort" | "skip"): GitFlow<GitContinueOutcome> | null {
  const st = stops.get(norm(ctx.path));
  const w = workFor(ctx.path);
  if (!st && w.op?.stop) {
    w.op = null;
    hooks.changed();
    return flow({ status: "ok", files: [], output: "" } satisfies GitContinueOutcome, ctx);
  }
  if (!st) return null;
  if (how === "skip") {
    for (const f of Object.values(w.files)) if (f.head !== null) (f.wt = f.head), (f.index = f.head);
    return continueEdit(ctx, hooks, false);
  }
  moveHead(hooks, st.orig);
  gc(hooks.history(), hooks);
  lastOf(ctx, hooks);
  stops.delete(norm(ctx.path));
  w.op = null;
  logGit(ctx.path, "git rebase --abort", "");
  hooks.changed();
  return flow({ status: "ok", files: [], output: "" } satisfies GitContinueOutcome, ctx);
}

/** The plan of an interactive rebase of `upstream..HEAD` onto `onto`. */
function rebasePlanRange(ctx: GitWorkCtx, hooks: BranchHooks, upstream: string, onto: string): GitRebasePlan {
  const hist = hooks.history();
  const u = upstream === "HEAD" ? find(hist, hooks.headHash()) : find(hist, upstream);
  find(hist, onto);
  const head = hooks.headHash();
  const known = ancestors(hist, [u.hash]);
  const chain = [...line(hist, head)].reverse().filter((x) => !known.has(x.hash));
  if (!chain.length) throw ZE(`${upstream} 到 HEAD 之间没有提交，没有什么可以变基的`, `There are no commits between ${upstream} and HEAD; nothing to rebase`);
  const p = rebasePlan(ctx, hooks, chain[0].hash);
  return { ...p, onto };
}

function rangeCount(hooks: BranchHooks, a: string, b: string): number {
  const hist = hooks.history();
  const at = (r: string) => (r === "HEAD" ? find(hist, hooks.headHash()) : find(hist, r));
  const known = ancestors(hist, [at(a).hash]);
  return line(hist, at(b).hash).filter((x) => !known.has(x.hash)).length;
}

// ---- tags --------------------------------------------------------------------------------------------

function checkTag(hooks: BranchHooks, name: string): GitTagCheck {
  const n = name.trim();
  if (!n) return { valid: false, error: ZE("请填写标签名", "Enter a tag name"), exists: false };
  if (/[\s~^:?*[\\]|\.\.|@\{|\/\/|^[-/]|[/.]$|\.lock$|^HEAD$|^@$/.test(n)) return { valid: false, error: ZE(`“${n}”不是合法的标签名`, `“${n}” isn't a valid tag name`), exists: false };
  return { valid: true, error: null, exists: hooks.history().refs.some((r) => r.kind === "tag" && r.name === n) };
}

// ---- compare, files, filters -------------------------------------------------------------------------

function filesBetween(hist: History, from: string | null, to: string): GitFile[] {
  const seen = new Map<string, GitFile>();
  const stop = from ? ancestors(hist, [from]) : new Set<string>();
  let cur: string | undefined = to;
  for (let i = 0; cur && i < 8 && !stop.has(cur); i++) {
    for (const f of historyDetail(hist, cur).files) if (!seen.has(f.path)) seen.set(f.path, f);
    cur = hist.commits[hist.index.get(cur) ?? -1]?.parents[0];
  }
  return [...seen.values()];
}

function authorsOf(hooks: BranchHooks): GitAuthors {
  const by = new Map<string, { name: string; email: string; count: number }>();
  for (const c of hooks.history().commits) {
    const k = c.email.toLowerCase();
    const x = by.get(k);
    if (x) x.count++;
    else by.set(k, { name: c.author, email: c.email, count: 1 });
  }
  return { me: "alex@example.com", authors: [...by.values()].sort((a, b) => b.count - a.count) };
}

function uniqueToHead(hooks: BranchHooks): string[] {
  const hist = hooks.history();
  const cur = hooks.current();
  const others = ancestors(hist, hist.refs.filter((r) => r.kind === "local" && r.name !== cur).map((r) => r.target));
  return line(hist, hooks.headHash()).filter((c) => !others.has(c.hash)).map((c) => c.hash);
}

// ---- push up to a commit ------------------------------------------------------------------------------

/** For the push dialog: the commits up to `upto` that are not pushed. */
export function uptoPreview(ctx: GitWorkCtx, hooks: BranchHooks, base: GitPushPreview, upto: string): GitPushPreview {
  const hist = hooks.history();
  const c = find(hist, upto);
  const l = line(hist, hooks.headHash());
  const idx = l.findIndex((x) => x.hash === c.hash);
  if (idx < 0) throw ZE(`这个提交不在分支 ${base.branch} 上，不能只推送到它`, `This commit isn't on branch ${base.branch}, so you can't push up to it`);
  const total = Math.max(0, unpushedCount(ctx, hooks) - idx);
  return { ...base, commits: l.slice(idx, idx + Math.min(total, 300)), total };
}

export const unpushedCount = (ctx: GitWorkCtx, hooks: BranchHooks) => unpushed(ctx, hooks).size;

/** The push went up to `upto`: what is above it stays unpushed. */
export function pushedUpto(ctx: GitWorkCtx, hooks: BranchHooks, upto: string) {
  const w = workFor(ctx.path);
  const c = find(hooks.history(), upto);
  const idx = line(hooks.history(), hooks.headHash()).findIndex((x) => x.hash === c.hash);
  if (idx < 0) throw ZE("这个提交不在当前分支上", "This commit isn't on the current branch");
  w.ahead = idx;
  w.upstream ??= `origin/${hooks.current()}`;
  lastOf(ctx, hooks);
}

// ---- the commands ---------------------------------------------------------------------------------------

export async function mockGitLogOps(cmd: string, ctx: GitWorkCtx, hooks: BranchHooks, a: Record<string, unknown>): Promise<unknown> {
  const hist = hooks.history();
  switch (cmd) {
    case "git_log_authors":
      await mockSleep(30);
      return authorsOf(hooks);
    case "git_log_facts":
      await mockSleep(25);
      return factsOf(ctx, hooks, a.hashes as string[]);
    case "git_log_unique":
      await mockSleep(30);
      return uniqueToHead(hooks);
    case "git_tracked_paths": {
      const set = new Set<string>(Object.entries(workFor(ctx.path).files).filter(([, f]) => f.head !== null).map(([p]) => p));
      for (const c of hist.commits.slice(-40)) for (const f of historyDetail(hist, c.hash).files) set.add(f.path);
      return [...set].sort();
    }
    case "git_pick":
      await mockSleep(450);
      return pick(ctx, hooks, a.request as GitPickRequest);
    case "git_reset_plan":
      await mockSleep(40);
      return resetPlan(ctx, hooks, a.target as string);
    case "git_reset":
      await mockSleep(300);
      return reset(ctx, hooks, a.request as GitResetRequest);
    case "git_rebase_plan":
      await mockSleep(60);
      return rebasePlan(ctx, hooks, a.hash as string);
    case "git_rebase":
      await mockSleep(700);
      return rebase(ctx, hooks, a.request as GitRebaseRequest);
    case "git_rebase_plan_range":
      await mockSleep(60);
      return rebasePlanRange(ctx, hooks, a.upstream as string, a.onto as string);
    case "git_range_count":
      await mockSleep(20);
      return rangeCount(hooks, a.a as string, a.b as string);
    case "git_undo_commit":
      await mockSleep(150);
      return undoCommit(ctx, hooks);
    case "git_reword":
      await mockSleep(250);
      return reword(ctx, hooks, a.hash as string, a.message as string);
    case "git_check_tag_name":
      await mockSleep(15);
      return checkTag(hooks, a.name as string);
    case "git_tag_create": {
      await mockSleep(80);
      const c = checkTag(hooks, a.name as string);
      if (!c.valid) throw c.error!;
      if (c.exists) throw ZE(`已经有名为 ${String(a.name).trim()} 的标签`, `A tag named ${String(a.name).trim()} already exists`);
      const t = find(hist, a.hash as string);
      const msg = ((a.message as string | null) ?? "").trim();
      hist.refs.push({ name: String(a.name).trim(), kind: "tag", target: t.hash });
      logGit(ctx.path, msg ? `git tag -a ${a.name} -F - ${short(t.hash)}` : `git tag ${a.name} ${short(t.hash)}`, "");
      hooks.changed();
      return { name: String(a.name).trim(), annotated: !!msg } satisfies GitTagOutcome;
    }
    case "git_rev_files": {
      await mockSleep(60);
      const rev = (r: string): string | null => (r.endsWith("^") ? (find(hist, r.slice(0, -1)).parents[0] ?? null) : find(hist, r).hash);
      const files = filesBetween(hist, a.from ? rev(a.from as string) : null, find(hist, a.to as string).hash);
      return { files, total_files: files.length, truncated: false } satisfies GitWorktreeCompare;
    }
    case "git_compare_commits": {
      await mockSleep(80);
      const ca = find(hist, a.a as string);
      const cb = find(hist, a.b as string);
      const ka = ancestors(hist, [ca.hash]);
      const kb = ancestors(hist, [cb.hash]);
      const onlyX = [...hist.commits].reverse().filter((c) => kb.has(c.hash) && !ka.has(c.hash));
      const onlyCur = [...hist.commits].reverse().filter((c) => ka.has(c.hash) && !kb.has(c.hash));
      const files = filesBetween(hist, ca.hash, cb.hash);
      return { cur: short(ca.hash), x: short(cb.hash), only_x: onlyX.slice(0, 300), count_x: onlyX.length, only_cur: onlyCur.slice(0, 300), count_cur: onlyCur.length, files, total_files: files.length, truncated: false } satisfies GitCompareResult;
    }
    case "git_op_skip": {
      const edit = endEdit(ctx, hooks, "skip");
      if (edit) return edit;
      const w = workFor(ctx.path);
      if (!w.op) throw ZE("没有正在进行的变基 / 优选 / 还原", "No rebase / cherry-pick / revert in progress");
      if (w.op.kind === "merge") throw ZE("合并不能跳过，只能提交或中止", "A merge can't be skipped, only committed or aborted");
      if (w.op.kind === "rebase") {
        w.op = w.op.step < w.op.total ? { ...w.op, step: w.op.step + 1 } : null;
        for (const f of Object.values(w.files)) f.conflict = false;
        hooks.changed();
        return flow({ status: "ok", files: [], output: "" } satisfies GitContinueOutcome, ctx);
      }
      const o = goOn(ctx, hooks, true);
      return flow(o, ctx);
    }
    default:
      return mockGitFile(cmd, ctx, hooks, a);
  }
}
