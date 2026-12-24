// The branch commands of the Git page in mock mode: branches with ahead / behind and a last commit,
// checkout (smart / force), create / rename / delete with restore, update, merge / rebase with conflicts, push (rejected, force), compare.
// A small model on top of the demo project (worktrees, local and remote branches of mock.ts) and the demo working tree (mockgitwork.ts).
//
// URL parameters (`gitwork=`): `rejected` (the first push is rejected: the remote has 3 new commits), `updateconflict` (an update stops on a conflict),
// `popconflict` (restoring a smart-checkout stash conflicts), `merging` / `rebasing` (a merge / rebase is in progress),
// `slow` (as before: fetch / push / update take 4 s). The branch `release/2.3` cannot be checked out over local changes; merging or rebasing
// `feature/refactor-auth` always conflicts.

import type {
  GitAbortOutcome,
  GitBranches,
  GitCheckoutOutcome,
  GitCheckoutRequest,
  GitCommit,
  GitCompareResult,
  GitContinueOutcome,
  GitDeleteOutcome,
  GitFile,
  GitFileDiff,
  GitFlow,
  GitIntegrateOutcome,
  GitIntegrateRequest,
  GitLocalBranch,
  GitNameCheck,
  GitPushOutcome,
  GitPushPreview,
  GitPushRequest,
  GitRemoteBranch,
  GitRevInfo,
  GitSyncResult,
  GitUpdateOutcome,
  GitUsedIn,
  GitWorktreeCompare,
} from "./types";
import { cancelledOps, dropChanges, logGit, mockSleep, workFor } from "./mockgitwork";
import type { GitWorkCtx } from "./mockgitwork";
import { fileTextAt } from "./mockgitfile";
import { clearPick, continueEdit, endEdit, goOn, mockGitLogOps, pushedUpto, uptoPreview } from "./mockgitlog";
import { stashAside } from "./mockgitstash";
import type { History } from "./mockgit";
import { ZE } from "./mockl";

const q = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
const SCENARIO = q.get("gitwork") ?? "";

/** What the demo project offers the branch commands (and lets them change). */
export interface BranchHooks {
  repo: string;
  /** every local branch of the repository, with the directory it is checked out in (if another one) */
  locals: () => { name: string; used_in: GitUsedIn | null }[];
  /** remote-tracking branches that have no local branch */
  remoteOnly: () => string[];
  /** the branch this directory is on (null: detached) */
  current: () => string | null;
  setBranch: (name: string | null) => void;
  addLocal: (name: string) => void;
  removeLocal: (name: string) => void;
  renameLocal: (from: string, to: string) => void;
  removeRemote: (name: string) => void;
  /** the newest commits of the repository (the demo history) */
  commits: (skip: number, n: number) => GitCommit[];
  changed: () => void;
  /** the demo history of the repository (changed by the log's operations) */
  history: () => History;
  /** the commit HEAD is on in this directory */
  headHash: () => string;
  /** HEAD goes to a commit that is not a branch (null: back to the branch) */
  setDetachedHead: (hash: string | null) => void;
}

const PEOPLE = [ZE("张伟", "Alex Chen"), "Li Na", ZE("王磊", "Sam Lee"), "Alex", "Chen Yu"];
const SUBJECTS = [ZE("feat: 订单列表支持按状态筛选", "feat: filter the order list by status"), ZE("fix: 修复分页在最后一页多请求一次的问题", "fix: no extra request on the last page"), ZE("refactor: 把请求封装成统一的 client", "refactor: wrap requests in one client"), ZE("chore: 升级依赖", "chore: upgrade dependencies"), ZE("feat: 导出 CSV", "feat: export CSV"), ZE("fix: 登录过期后跳回原页面", "fix: return to the page after the session expires"), ZE("test: 补充支付回调的用例", "test: cover the payment callback"), ZE("docs: 更新本地启动消息", "docs: update the local setup notes")];
const strHash = (s: string) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);
const sha = (s: string) => (strHash(s).toString(16) + strHash(s + "x").toString(16) + strHash(s + "y").toString(16) + strHash(s + "z").toString(16) + strHash(s + "w").toString(16)).padEnd(40, "0").slice(0, 40);

/** Branches that have a counterpart on the remote. */
const TRACKED = new Set(["main", "develop", "fix/683-order-page", "feature/682-login", "feature/pay-page", "feature/684-refund", "feature/686-search", "fix/typo", "feature/dark-mode", "release/2.3"]);
const CONFLICT_CHECKOUT = "release/2.3";
const CONFLICT_MERGE = "feature/refactor-auth";
const UNMERGED = /refactor|pay|wip|search/;

interface RepoState {
  reflog: string[];
  deleted: Map<string, { sha: string; upstream: string | null }>;
  /** remote branches created by a push or removed by 删除远程分支 */
  pushed: Set<string>;
  gone: Set<string>;
  /** branch -> commits ahead of / behind its upstream (for the ones that are not checked out here) */
  counts: Map<string, [number, number]>;
  rejectedOnce: boolean;
  stashes: number;
}

const states = new Map<string, RepoState>();
function stateOf(repo: string): RepoState {
  let s = states.get(repo);
  if (!s) {
    s = { reflog: ["main", "develop", "feature/refactor-auth", "release/2.3"], deleted: new Map(), pushed: new Set(), gone: new Set(["release/2.3"]), counts: new Map(), rejectedOnce: SCENARIO === "rejected", stashes: 0 };
    states.set(repo, s);
  }
  return s;
}

const countsOf = (st: RepoState, name: string): [number, number] => {
  let c = st.counts.get(name);
  if (!c) {
    const h = strHash(name);
    c = [h % 4, (h >> 3) % 3];
    st.counts.set(name, c);
  }
  return c;
};

function localBranch(ctx: GitWorkCtx, h: BranchHooks, st: RepoState, name: string, used_in: GitUsedIn | null): GitLocalBranch {
  const cur = h.current() === name;
  const w = workFor(ctx.path);
  const hs = strHash(name);
  const tracked = (cur ? !!w.upstream : TRACKED.has(name) || st.pushed.has(name)) && !st.deleted.has(name);
  const [a, b] = cur ? [w.ahead, w.behind] : tracked ? countsOf(st, name) : [0, 0];
  return {
    name,
    sha: sha(name),
    upstream: tracked ? (cur && w.upstream ? w.upstream : `origin/${name}`) : null,
    ahead: a,
    behind: b,
    gone: !cur && st.gone.has(name) && tracked,
    current: cur,
    used_in,
    subject: SUBJECTS[hs % SUBJECTS.length],
    author: PEOPLE[hs % PEOPLE.length],
    time: Math.floor(Date.now() / 1000) - 3600 * (2 + (hs % 400)),
  };
}

function branchesOf(ctx: GitWorkCtx, h: BranchHooks): GitBranches {
  const st = stateOf(h.repo);
  const cur = h.current();
  const local = h.locals().map((l) => localBranch(ctx, h, st, l.name, l.used_in));
  const remote: GitRemoteBranch[] = [];
  const add = (name: string, localName: string | null) => {
    const hs = strHash(name);
    remote.push({ name, remote: "origin", short: name.replace(/^origin\//, ""), sha: sha(name), subject: SUBJECTS[(hs >> 2) % SUBJECTS.length], author: PEOPLE[(hs >> 2) % PEOPLE.length], time: Math.floor(Date.now() / 1000) - 3600 * (5 + (hs % 300)), local: localName });
  };
  for (const l of local) if (l.upstream && !l.gone) add(l.upstream, l.name);
  for (const r of h.remoteOnly()) add(r, null);
  const w = workFor(ctx.path);
  return {
    current: cur,
    detached: cur == null,
    head: cur == null ? sha("detached").slice(0, 7) : sha(cur).slice(0, 7),
    head_subject: w.last?.subject ?? SUBJECTS[0],
    recent: st.reflog.filter((n) => n !== cur && local.some((l) => l.name === n)).slice(0, 5),
    local,
    remote,
    remotes: ["origin"],
  };
}

const validName = (n: string) => !!n && !/[\s~^:?*\[\\]|\.\.|@\{|\/\/|^[-/]|[/.]$|\.lock$/.test(n);

function checkName(h: BranchHooks, name: string): GitNameCheck {
  const n = name.trim();
  if (!n) return { valid: false, error: ZE("请填写分支名", "Enter a branch name"), exists: false, used_in: null };
  if (!validName(n)) return { valid: false, error: ZE(`“${n}”不是合法的分支名`, `“${n}” isn't a valid branch name`), exists: false, used_in: null };
  const l = h.locals().find((x) => x.name === n);
  return { valid: true, error: null, exists: !!l, used_in: l?.used_in ?? null };
}

function resolveRef(h: BranchHooks, rev: string): GitRevInfo {
  const r = rev.trim();
  const bad = (error: string): GitRevInfo => ({ ok: false, error, hash: null, subject: null, kind: null });
  if (!r || /\s/.test(r) || r.startsWith("-")) return bad(ZE(`不是有效的分支或修订：${rev}`, `Not a valid branch or revision: ${rev}`));
  const locals = h.locals().map((l) => l.name);
  if (locals.includes(r)) return { ok: true, error: null, hash: sha(r).slice(0, 7), subject: SUBJECTS[strHash(r) % SUBJECTS.length], kind: "branch" };
  if (/^origin\//.test(r)) return { ok: true, error: null, hash: sha(r).slice(0, 7), subject: SUBJECTS[strHash(r) % SUBJECTS.length], kind: "remote" };
  if (/^v\d/.test(r)) return { ok: true, error: null, hash: sha(r).slice(0, 7), subject: "chore: release " + r, kind: "tag" };
  if (/^[0-9a-f]{7,40}$/.test(r) || /^HEAD(~\d+)?$/.test(r)) return { ok: true, error: null, hash: /^HEAD/.test(r) ? sha("detached").slice(0, 7) : r.slice(0, 7), subject: SUBJECTS[strHash(r) % SUBJECTS.length], kind: "commit" };
  return bad(ZE(`找不到“${r}”：它不是分支、标签或提交`, `Couldn't find “${r}”: it's not a branch, tag or commit`));
}

const flow = <T>(outcome: T, ctx: GitWorkCtx, extra: Partial<GitFlow<T>> = {}): GitFlow<T> => ({ outcome, restarted: ctx.running(), deps: [], ...extra });

function checkout(ctx: GitWorkCtx, h: BranchHooks, r: GitCheckoutRequest): GitFlow<GitCheckoutOutcome> {
  const st = stateOf(h.repo);
  const w = workFor(ctx.path);
  const base: GitCheckoutOutcome = { status: "ok", branch: h.current(), detached: false, unchanged: false, files: [], output: "", stashed: false, stash_conflict: false, ff: null };
  const strategy = r.strategy ?? "normal";
  let end: string | null = r.target;
  let detach = false;
  let detachAt: string | null = null;
  let ff: GitCheckoutOutcome["ff"] = null;
  const locals = h.locals();
  if (r.kind === "local") {
    const l = locals.find((x) => x.name === r.target);
    if (!l) throw ZE(`分支 ${r.target} 不存在`, `Branch ${r.target} does not exist`);
    if (h.current() === r.target) return { outcome: { ...base, unchanged: true }, restarted: [], deps: [] };
    if (l.used_in) throw ZE(`分支 ${r.target} 已在 ${l.used_in.label} 中使用（${l.used_in.path}），同一个分支不能同时在两个目录签出。`, `Branch ${r.target} is in use in ${l.used_in.label} (${l.used_in.path}); a branch can't be checked out in two folders at once.`);
  } else if (r.kind === "remote") {
    const short = r.target.replace(/^origin\//, "");
    const l = locals.find((x) => x.name === short);
    if (l) {
      if (l.used_in) throw ZE(`分支 ${short} 已在 ${l.used_in.label} 中使用（${l.used_in.path}），同一个分支不能同时在两个目录签出。`, `Branch ${short} is in use in ${l.used_in.label} (${l.used_in.path}); a branch can't be checked out in two folders at once.`);
      const [a, b] = countsOf(st, short);
      if (h.current() === short) return { outcome: { ...base, unchanged: true }, restarted: [], deps: [] };
      if (a === 0 && b > 0) ff = { remote_ref: r.target, behind: b };
    }
    end = short;
  } else if (r.kind === "ref") {
    const info = resolveRef(h, r.target);
    if (!info.ok) throw info.error!;
    detach = true;
    end = null;
    const hit = /^[0-9a-f]{7,40}$/.test(r.target) ? h.history().commits.find((c) => c.hash.startsWith(r.target)) : undefined;
    detachAt = hit?.hash ?? null;
  } else {
    const c = checkName(h, r.target);
    if (!c.valid) throw c.error!;
    if (c.exists && !r.overwrite) throw ZE(`已经有名为 ${r.target} 的分支，请换一个名字，或勾选「覆盖已有分支」`, `A branch named ${r.target} already exists; pick another name, or check “Overwrite the existing branch”`);
    if (c.used_in) throw ZE(`分支 ${r.target} 已在 ${c.used_in.label} 中使用（${c.used_in.path}），不能覆盖它。`, `Branch ${r.target} is in use in ${c.used_in.label} (${c.used_in.path}) and can't be overwritten.`);
    if (!c.exists) h.addLocal(r.target);
    if (r.checkout === false) {
      h.changed();
      return { outcome: { ...base, unchanged: true }, restarted: [], deps: [] };
    }
  }
  const dirty = Object.values(w.files).some((f) => f.head !== null && (f.wt !== f.head || f.index !== f.head) && !f.conflict);
  const dirtyFiles = Object.entries(w.files).filter(([, f]) => f.head !== null && f.wt !== f.head && !f.conflict).map(([p]) => p);
  const refuses = strategy === "normal" && dirty && end === CONFLICT_CHECKOUT;
  if (refuses) return { outcome: { ...base, status: "would_overwrite", files: dirtyFiles, output: "error: Your local changes to the following files would be overwritten by checkout" }, restarted: ctx.running(), deps: [] };
  let stashed = false;
  let conflict = false;
  let kept: string | null = null;
  const from = h.current();
  if (strategy === "smart" && dirty) {
    stashed = true;
    st.stashes += 1;
    // (`popfail`: the changes do not come back, for another reason than a conflict)
    if (SCENARIO === "popconflict" || SCENARIO === "popfail") kept = stashAside(ctx, ZE(`Kovra 智能签出 ${from} → ${end ?? r.target}`, `Kovra smart checkout ${from} → ${end ?? r.target}`));
    if (SCENARIO === "popconflict") conflict = true;
    else st.stashes -= 1;
  }
  if (strategy === "force") dropChanges(ctx.path);
  h.setBranch(end);
  h.setDetachedHead(end == null ? detachAt : null);
  if (from) st.reflog = [from, ...st.reflog.filter((n) => n !== from)];
  h.changed();
  return {
    outcome: { ...base, branch: end, detached: detach, stashed, stash_conflict: conflict, stash_kept: !!kept, stash_sha: kept, ff, output: detach ? `HEAD is now at ${sha(r.target).slice(0, 7)}` : `Switched to branch '${end}'` },
    restarted: ctx.running(),
    deps: r.target.includes("pay") || r.target === "release/2.3" ? [{ service: `${h.repo}/${h.repo === "web" ? "web" : "api"}`, files: ["package.json", "package-lock.json"], install: h.repo === "web" ? "npm install" : null }] : [],
  };
}

function rename(h: BranchHooks, from: string, to: string): boolean {
  const c = checkName(h, to);
  if (!c.valid) throw c.error!;
  if (c.exists) throw ZE(`已经有名为 ${to} 的分支`, `A branch named ${to} already exists`);
  if (!h.locals().some((l) => l.name === from)) throw ZE(`分支 ${from} 不存在`, `Branch ${from} does not exist`);
  h.renameLocal(from, to);
  const st = stateOf(h.repo);
  st.reflog = st.reflog.map((n) => (n === from ? to : n));
  h.changed();
  return TRACKED.has(from);
}

function remove(ctx: GitWorkCtx, h: BranchHooks, name: string, force: boolean): GitDeleteOutcome {
  const st = stateOf(h.repo);
  const l = h.locals().find((x) => x.name === name);
  if (!l) throw ZE(`分支 ${name} 不存在`, `Branch ${name} does not exist`);
  if (h.current() === name) throw ZE("不能删除当前所在的分支，请先签出别的分支", "Can't delete the current branch; check out another one first");
  if (l.used_in) throw ZE(`分支 ${name} 正在 ${l.used_in.path} 中使用，不能删除`, `Branch ${name} is in use in ${l.used_in.path} and can't be deleted`);
  const cur = h.current() ?? "HEAD";
  const unmerged = UNMERGED.test(name) ? 2 + (strHash(name) % 3) : 0;
  const remote = TRACKED.has(name) && !st.deleted.has(name) ? `origin/${name}` : null;
  if (unmerged && !force) return { status: "unmerged", sha: sha(name), remote, unmerged, base: cur };
  h.removeLocal(name);
  st.deleted.set(name, { sha: sha(name), upstream: remote });
  void ctx;
  h.changed();
  return { status: "ok", sha: sha(name), remote, unmerged: 0, base: cur };
}

function stalePush(ctx: GitWorkCtx, h: BranchHooks, req: GitPushRequest): GitPushOutcome | null {
  const st = stateOf(h.repo);
  const command = `git push${req.set_upstream ? " -u" : ""}${req.tags ? " --follow-tags" : ""}${req.force_lease ? " --force-with-lease" : ""} ${req.remote} ${req.branch ?? h.current()}:${req.target}`;
  if (st.rejectedOnce && !req.force_lease) {
    st.rejectedOnce = false;
    const output = `To https://git.example.com/demo/web.git\n ! [rejected]        ${req.branch ?? h.current()} -> ${req.target} (non-fast-forward)\nerror: failed to push some refs to 'https://git.example.com/demo/web.git'\nhint: Updates were rejected because the tip of your current branch is behind`;
    logGit(ctx.path, command, output, { code: 1 });
    return { sync: { ok: false, cancelled: false, auth: false, output, set_upstream: false, command }, rejected: { kind: "behind", behind: 3 } };
  }
  return null;
}

function previewOf(ctx: GitWorkCtx, h: BranchHooks, branch: string | null, remote: string | null, target: string | null, upto: string | null = null): GitPushPreview {
  const cur = h.current();
  const b = branch || cur;
  if (!b) throw ZE("现在不在任何分支上（detached HEAD），不能推送", "Not on any branch (detached HEAD); can't push");
  const w = workFor(ctx.path);
  const st = stateOf(h.repo);
  const isCur = b === cur;
  const tracked = isCur ? !!w.upstream : TRACKED.has(b) || st.pushed.has(b);
  const t = target || (isCur && w.upstream ? w.upstream.replace(/^origin\//, "") : b);
  const newBranch = !(tracked && (!target || target === b));
  const n = isCur ? (newBranch ? Math.max(w.ahead, 3) : w.ahead) : newBranch ? 3 : countsOf(st, b)[0];
  const base: GitPushPreview = {
    branch: b,
    upstream: tracked ? (isCur && w.upstream ? w.upstream : `origin/${b}`) : null,
    remotes: ["origin"],
    remote: remote || "origin",
    target: t,
    new_branch: newBranch,
    commits: h.commits(0, n),
    total: n,
    protected: ["main", "master", "develop"].includes(t) || ["main", "master", "develop"].includes(b),
    behind: 0,
  };
  return upto && isCur ? uptoPreview(ctx, h, base, upto) : base;
}

function operation(ctx: GitWorkCtx, kind: "merge" | "rebase", target: string, branch: string | null) {
  const w = workFor(ctx.path);
  w.op = { kind, target, branch, step: kind === "rebase" ? 1 : 0, total: kind === "rebase" ? 3 : 0, message: kind === "merge" ? `Merge branch '${target}' into ${branch ?? "HEAD"}\n\n# Conflicts:\n#\tsrc/router.ts` : null, applying: kind === "rebase" ? ZE("9f3c2ab 修复订单列表分页", "9f3c2ab fix order list paging") : null };
  if (w.files["src/router.ts"]) w.files["src/router.ts"].conflict = true;
}

function integrate(ctx: GitWorkCtx, h: BranchHooks, r: GitIntegrateRequest): GitFlow<GitIntegrateOutcome> {
  const w = workFor(ctx.path);
  if (w.op) throw ZE("正在进行合并 / 变基 / 优选，请先继续或中止它", "A merge / rebase / cherry-pick is in progress; continue or abort it first");
  const dirty = Object.values(w.files).some((f) => f.head !== null && f.wt !== f.head && !f.conflict);
  const dirtyFiles = Object.entries(w.files).filter(([, f]) => f.head !== null && f.wt !== f.head && !f.conflict).map(([p]) => p);
  const out: GitIntegrateOutcome = { status: "ok", files: [], output: "", stashed: false, stash_conflict: false, stash_kept: false, branch: h.current() };
  if (r.kind === "merge") {
    if (r.ff_only && r.no_ff) throw ZE("--ff-only 和 --no-ff 互相矛盾", "--ff-only and --no-ff contradict each other");
    if (r.ff_only && r.squash) throw ZE("--ff-only 和 --squash 不能同时使用（压缩合并不会快进）", "--ff-only and --squash can't be used together (a squash merge never fast-forwards)");
    if (r.squash && r.no_ff) throw ZE("--squash 和 --no-ff 不能同时使用", "--squash and --no-ff can't be used together");
    if ((r.squash || r.ff_only) && (r.message ?? "").trim()) throw r.squash ? ZE("--squash 不会创建提交，自定义消息用不上（去提交页写）", "--squash makes no commit, so there's no use for a message (write it on the commit tab)") : ZE("--ff-only 不会创建合并提交，自定义消息用不上", "--ff-only makes no merge commit, so there's no use for a message");
    // (a branch of the remote is ahead of this one in a straight line: it can be fast-forwarded; any other has diverged)
    if (r.ff_only && !r.target.startsWith("origin/")) throw "fatal: Not possible to fast-forward, aborting.";
  }
  if (r.kind !== "checkout_rebase" && h.current() == null) throw ZE("现在不在任何分支上（detached HEAD），不能合并或变基", "Not on any branch (detached HEAD); can't merge or rebase");
  const needsSmart = dirty && (r.kind === "rebase" || r.kind === "checkout_rebase" || r.target === "develop");
  if (needsSmart && !r.smart) return flow({ ...out, status: "would_overwrite", files: dirtyFiles, output: "error: cannot rebase: You have unstaged changes." }, ctx);
  if (r.kind === "checkout_rebase") {
    h.setBranch(r.target);
    out.branch = r.target;
  }
  out.stashed = needsSmart && !!r.smart;
  if (r.target === CONFLICT_MERGE || (r.kind === "checkout_rebase" && r.base === CONFLICT_MERGE)) {
    operation(ctx, r.kind === "merge" || r.kind === "ff" ? "merge" : "rebase", r.kind === "checkout_rebase" ? (r.base ?? r.target) : r.target, h.current());
    out.status = "conflict";
    if (out.stashed) out.stash_sha = stashAside(ctx, ZE(`Kovra 智能${r.kind === "merge" ? "合并" : "变基"} ${r.target}`, `Kovra smart ${r.kind === "merge" ? "merge" : "rebase"} ${r.target}`));
    out.stash_kept = out.stashed;
    out.output = "CONFLICT (content): Merge conflict in src/router.ts\nAutomatic merge failed; fix conflicts and then commit the result.";
    logGit(ctx.path, `git ${r.kind === "rebase" || r.kind === "checkout_rebase" ? "rebase" : "merge"} ${r.target}`, out.output, { code: 1 });
    h.changed();
    return flow(out, ctx);
  }
  if (r.kind === "ff" || r.kind === "merge") w.behind = r.target.startsWith("origin/") ? 0 : w.behind;
  if (r.kind === "merge" && r.target.startsWith("origin/")) w.ahead += 1;
  if (r.kind === "merge" && (r.squash || r.no_commit)) {
    // the result waits in the worktree: a staged file stands for the merged changes
    const merged = ZE(`// 来自 ${r.target} 的更改\nexport const merged = true;\n`, `// changes from ${r.target}\nexport const merged = true;\n`);
    w.files["src/merged-changes.ts"] = { head: null, index: merged, wt: merged };
    out.pending_commit = true;
    out.output = r.squash ? "Squash commit -- not updating HEAD\nAutomatic merge went well; stopped before committing as requested" : "Automatic merge went well; stopped before committing as requested";
    out.message = r.squash ? ZE(`Squashed commit of the following:\n\ncommit 9f3c2ab41d7e5c08a6b1f2e3d4c5b6a798012345\nAuthor: Alex <alex@example.com>\n\n    修复订单列表分页`, `Squashed commit of the following:\n\ncommit 9f3c2ab41d7e5c08a6b1f2e3d4c5b6a798012345\nAuthor: Alex <alex@example.com>\n\n    fix order list paging`) : `Merge branch '${r.target}' into ${h.current() ?? "HEAD"}`;
    if (r.no_commit) w.op = { kind: "merge", target: r.target, branch: h.current(), step: 0, total: 0, message: out.message, applying: null };
    logGit(ctx.path, `git ${["merge", r.no_ff ? "--no-ff" : "", r.squash ? "--squash" : "", "--no-commit", r.target].filter(Boolean).join(" ")}`, out.output);
    h.changed();
    return flow(out, ctx);
  }
  out.output = r.kind === "ff" ? "Fast-forward" : r.kind === "merge" ? "Merge made by the 'ort' strategy." : "Successfully rebased and updated refs/heads/" + (h.current() ?? "HEAD") + ".";
  logGit(ctx.path, `git ${r.kind === "rebase" || r.kind === "checkout_rebase" ? "rebase" : "merge"} ${r.target}`, out.output);
  h.changed();
  return flow(out, ctx, { deps: r.target === "develop" ? [{ service: "web/web", files: ["pnpm-lock.yaml"], install: "pnpm install" }] : [] });
}

function compareFiles(h: BranchHooks, x: string): GitFile[] {
  const base = hashFiles(x);
  void h;
  return base;
}

function hashFiles(x: string): GitFile[] {
  const n = 3 + (strHash(x) % 4);
  const names = ["src/views/Order.vue", "src/api/order.ts", "src/utils/format.ts", "src/components/OrderTable.vue", "package.json", "README.md", "src/router.ts"];
  return Array.from({ length: n }, (_, i) => {
    const st = i === 0 ? "A" : i === 2 ? "D" : "M";
    return { status: st, path: names[(i + (strHash(x) % 3)) % names.length], from: null, added: st === "D" ? 0 : 3 + i * 4, removed: st === "A" ? 0 : i * 2 };
  });
}

export async function mockGitBranch(cmd: string, ctx: GitWorkCtx, h: BranchHooks, a: Record<string, unknown>): Promise<unknown> {
  const w = workFor(ctx.path);
  switch (cmd) {
    case "git_branches":
      await mockSleep(40);
      logGit(ctx.path, "git for-each-ref --sort=-committerdate refs/heads refs/remotes", "", { read: true });
      return branchesOf(ctx, h);
    case "git_check_branch_name":
      await mockSleep(15);
      logGit(ctx.path, `git check-ref-format --branch ${a.name}`, "", { read: true });
      return checkName(h, a.name as string);
    case "git_resolve_ref":
      await mockSleep(15);
      return resolveRef(h, a.rev as string);
    case "git_checkout": {
      await mockSleep(500);
      const r = a.request as GitCheckoutRequest;
      const res = checkout(ctx, h, r);
      logGit(ctx.path, `git switch ${r.strategy === "force" ? "-f " : ""}${r.kind === "create" ? "-c " : ""}${r.target}`, res.outcome.output, { code: res.outcome.status === "ok" ? 0 : 1 });
      return res;
    }
    case "git_branch_rename": {
      await mockSleep(80);
      const up = rename(h, a.old as string, a.new as string);
      logGit(ctx.path, `git branch -m ${a.old} ${a.new}`, "");
      return up;
    }
    case "git_branch_delete": {
      await mockSleep(80);
      const o = remove(ctx, h, a.name as string, !!a.force);
      logGit(ctx.path, `git branch ${a.force ? "-D" : "-d"} ${a.name}`, o.status === "ok" ? `Deleted branch ${a.name} (was ${o.sha.slice(0, 7)}).` : "error: The branch is not fully merged.", { code: o.status === "ok" ? 0 : 1 });
      return o;
    }
    case "git_branch_restore": {
      const st = stateOf(h.repo);
      const c = checkName(h, a.name as string);
      if (!c.valid) throw c.error!;
      if (c.exists) throw ZE(`分支 ${a.name} 已经存在，不能恢复`, `Branch ${a.name} already exists and can't be restored`);
      h.addLocal(a.name as string);
      st.deleted.delete(a.name as string);
      logGit(ctx.path, `git branch ${a.name} ${String(a.sha).slice(0, 7)}`, "");
      h.changed();
      return null;
    }
    case "git_remote_branch_delete": {
      await mockSleep(300);
      const st = stateOf(h.repo);
      const name = `${a.remote}/${a.branch}`;
      h.removeRemote(name);
      st.gone.add(a.branch as string);
      const output = ` - [deleted]         ${a.branch}`;
      logGit(ctx.path, `git push ${a.remote} --delete ${a.branch}`, output);
      return { ok: true, cancelled: false, auth: false, output, set_upstream: false, command: `git push ${a.remote} --delete ${a.branch}` } satisfies GitSyncResult;
    }
    case "git_update_branch": {
      await mockSleep(300);
      const st = stateOf(h.repo);
      const c = countsOf(st, a.name as string);
      st.counts.set(a.name as string, [c[0], 0]);
      logGit(ctx.path, `git fetch origin ${a.name}:${a.name}`, "");
      return { ok: true, cancelled: false, auth: false, output: `   4be1c7a..e02d9f1  ${a.name} -> ${a.name}`, set_upstream: false, command: `git fetch origin ${a.name}:${a.name}` } satisfies GitSyncResult;
    }
    case "git_update_project": {
      const method = a.method as "merge" | "rebase" | "ff";
      const opId = a.opId as string;
      if (!w.upstream) throw ZE(`分支 ${h.current()} 还没有上游，不能更新。先推送一次（会设置上游）。`, `Branch ${h.current()} has no upstream yet, so it can't be updated. Push it once first (that sets the upstream).`);
      if (w.op) throw ZE("正在进行合并 / 变基 / 优选，请先继续或中止它", "A merge / rebase / cherry-pick is in progress; continue or abort it first");
      const command = `git pull ${method === "rebase" ? "--rebase" : method === "ff" ? "--ff-only" : "--no-rebase"}`;
      await mockSleep(SCENARIO === "slow" ? 2500 : 700);
      if (cancelledOps.delete(opId)) return flow({ sync: { ok: false, cancelled: true, auth: false, output: "", set_upstream: false, command }, method, stashed: false, stash_conflict: false, conflicts: false, stash_kept: false, commits: 0, files: 0, up_to_date: false } satisfies GitUpdateOutcome, ctx, { restarted: [] });
      const dirty = Object.values(w.files).some((f) => f.head !== null && f.wt !== f.head && !f.conflict);
      const stashed = dirty && method !== "ff";
      const base = { method, stashed, stash_conflict: false, conflicts: false, stash_kept: false, commits: 0, files: 0, up_to_date: false };
      if (SCENARIO === "updateconflict") {
        operation(ctx, method === "rebase" ? "rebase" : "merge", w.upstream, h.current());
        const output = "CONFLICT (content): Merge conflict in src/router.ts\nAutomatic merge failed; fix conflicts and then commit the result.";
        logGit(ctx.path, command, output, { code: 1 });
        h.changed();
        return flow({ ...base, sync: { ok: false, cancelled: false, auth: false, output, set_upstream: false, command }, conflicts: true, stash_kept: stashed, stash_sha: stashed ? stashAside(ctx, ZE(`Kovra 更新项目 ${h.current()}`, `Kovra update project ${h.current()}`)) : null } satisfies GitUpdateOutcome, ctx);
      }
      if (method === "ff" && w.ahead > 0 && w.behind > 0) {
        const output = "fatal: Not possible to fast-forward, aborting.";
        logGit(ctx.path, command, output, { code: 128 });
        return flow({ ...base, stashed: false, sync: { ok: false, cancelled: false, auth: false, output, set_upstream: false, command } } satisfies GitUpdateOutcome, ctx, { restarted: [] });
      }
      const n = w.behind;
      w.behind = 0;
      if (n && method === "merge" && w.ahead > 0) w.ahead += 1;
      const output = n ? `Updating 4be1c7a..e02d9f1\nFast-forward\n src/views/Order.vue | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)` : "Already up to date.";
      logGit(ctx.path, command, output);
      h.changed();
      return flow({ ...base, sync: { ok: true, cancelled: false, auth: false, output, set_upstream: false, command }, stash_conflict: stashed && SCENARIO === "popconflict", stash_kept: stashed && SCENARIO === "popconflict", commits: n, files: n ? 3 : 0, up_to_date: n === 0 } satisfies GitUpdateOutcome, ctx, { restarted: n ? ctx.running() : [], deps: n ? [{ service: "web/web", files: ["package.json", "pnpm-lock.yaml"], install: "pnpm install" }] : [] });
    }
    case "git_integrate":
      await mockSleep(500);
      return integrate(ctx, h, a.request as GitIntegrateRequest);
    case "git_op_abort": {
      if (!w.op) throw ZE("没有正在进行的合并 / 变基 / 优选", "No merge / rebase / cherry-pick in progress");
      const edit = w.op.kind === "rebase" ? endEdit(ctx, h, "abort") : null;
      if (edit) return { ...edit, outcome: { kind: "rebase" } } satisfies GitFlow<GitAbortOutcome>;
      const kind = w.op.kind;
      w.op = null;
      clearPick(ctx.path);
      for (const f of Object.values(w.files)) f.conflict = false;
      logGit(ctx.path, `git ${kind} --abort`, "");
      h.changed();
      return flow({ kind } satisfies GitAbortOutcome, ctx);
    }
    case "git_op_continue": {
      if (!w.op) throw ZE("没有正在进行的合并 / 变基 / 优选", "No merge / rebase / cherry-pick in progress");
      if (w.op.kind === "merge") throw ZE("合并要在「提交」标签里提交（消息已预先填好）", "Commit the merge on the “Commit” tab (the message is filled in)");
      const edit = w.op.kind === "rebase" ? continueEdit(ctx, h, !!a.fold) : null;
      if (edit) return edit;
      const left = Object.entries(w.files).filter(([, f]) => f.conflict).map(([p]) => p);
      if (left.length) return flow({ status: "unresolved", files: left, output: "" } satisfies GitContinueOutcome, ctx, { restarted: [] });
      if (w.op.kind === "cherry-pick" || w.op.kind === "revert") return flow(goOn(ctx, h, false), ctx);
      if (w.op.step < w.op.total) {
        w.op = { ...w.op, step: w.op.step + 1 };
        if (w.files["src/router.ts"]) w.files["src/router.ts"].conflict = true;
        h.changed();
        return flow({ status: "conflict", files: ["src/router.ts"], output: "CONFLICT (content): Merge conflict in src/router.ts" } satisfies GitContinueOutcome, ctx, { restarted: [] });
      }
      w.op = null;
      logGit(ctx.path, `git rebase --continue`, "Successfully rebased");
      h.changed();
      return flow({ status: "ok", files: [], output: "Successfully rebased and updated refs/heads/" + (h.current() ?? "HEAD") + "." } satisfies GitContinueOutcome, ctx);
    }
    case "git_push_preview":
      await mockSleep(60);
      return previewOf(ctx, h, (a.branch as string | null) ?? null, (a.remote as string | null) ?? null, (a.target as string | null) ?? null, (a.upto as string | null) ?? null);
    case "git_push": {
      const req = a.request as GitPushRequest;
      const opId = a.opId as string;
      if (req.force_lease && (["main", "master", "develop"].includes(req.target) || ["main", "master", "develop"].includes(req.branch ?? h.current() ?? ""))) throw ZE("受保护的分支（main / master / develop）不能强制推送", "Protected branches (main / master / develop) can't be force pushed");
      await mockSleep(SCENARIO === "slow" ? 1500 : 450);
      if (cancelledOps.delete(opId)) return { sync: { ok: false, cancelled: true, auth: false, output: "", set_upstream: false, command: "git push" }, rejected: null } satisfies GitPushOutcome;
      if (SCENARIO === "authfail") {
        const output = "fatal: could not read Username for 'https://git.example.com': terminal prompts disabled";
        logGit(ctx.path, "git push", output, { code: 128 });
        return { sync: { ok: false, cancelled: false, auth: true, output, set_upstream: false, command: "git push" }, rejected: null } satisfies GitPushOutcome;
      }
      const rej = stalePush(ctx, h, req);
      if (rej) return rej;
      const b = req.branch ?? h.current();
      const st = stateOf(h.repo);
      const upto = req.commit ?? null;
      const what = upto ? upto.slice(0, 7) : b;
      const command = `git push${req.set_upstream && !upto ? " -u" : ""}${req.tags ? " --follow-tags" : ""}${req.force_lease ? " --force-with-lease" : ""} ${req.remote} ${what}:${req.target}`;
      const out = `To https://git.example.com/demo/web.git\n   4be1c7a..9f3c2ab  ${what} -> ${req.target}`;
      if (upto) {
        pushedUpto(ctx, h, upto);
        logGit(ctx.path, command, out);
        h.changed();
        return { sync: { ok: true, cancelled: false, auth: false, output: out, set_upstream: false, command }, rejected: null } satisfies GitPushOutcome;
      }
      if (b === h.current()) {
        w.ahead = 0;
        if (req.set_upstream || !w.upstream) w.upstream = `origin/${req.target}`;
        if (w.last) w.last.pushed = true;
      } else {
        st.counts.set(b!, [0, countsOf(st, b!)[1]]);
        st.pushed.add(b!);
      }
      logGit(ctx.path, command, out);
      h.changed();
      return { sync: { ok: true, cancelled: false, auth: false, output: out, set_upstream: !!req.set_upstream, command }, rejected: null } satisfies GitPushOutcome;
    }
    case "git_compare": {
      await mockSleep(120);
      const x = a.x as string;
      const cur = h.current() ?? sha("detached").slice(0, 7);
      const nx = 2 + (strHash(x) % 3);
      const nc = strHash(x) % 3;
      const files = compareFiles(h, x);
      logGit(ctx.path, `git log HEAD..${x}`, "", { read: true });
      return { cur, x, base: h.commits(nx + 4 + nc, 1)[0]?.hash ?? null, only_x: h.commits(0, nx), count_x: nx, only_cur: h.commits(nx + 4, nc), count_cur: nc, files, total_files: files.length, truncated: false } satisfies GitCompareResult;
    }
    case "git_compare_worktree": {
      await mockSleep(100);
      const files = compareFiles(h, a.x as string);
      return { files, total_files: files.length, truncated: false } satisfies GitWorktreeCompare;
    }
    case "git_ref_diff": {
      await mockSleep(25);
      const file = a.file as string;
      const own = w.files[file];
      // a file of the demo history between two commits of it (file history, annotate in a diff)
      const lr = a.left as string;
      const rr = a.right as string | null;
      if (!own && /^[0-9a-f]{7,40}\^?$/.test(lr) && (rr === null || /^[0-9a-f]{7,40}$/.test(rr))) {
        const from = (a.from as string | null) ?? file;
        const o = fileTextAt(ctx, h, from, lr);
        const n = fileTextAt(ctx, h, file, rr);
        return { path: file, from: (a.from as string | null) ?? null, binary: false, too_large: false, note: null, old_exists: o !== null, new_exists: n !== null, old_text: o ?? "", new_text: n ?? "", old_size: (o ?? "").length, new_size: (n ?? "").length, eol_old: "lf", eol_new: "lf", eol_changed: false } satisfies GitFileDiff;
      }
      const base: GitFileDiff = { path: file, from: (a.from as string | null) ?? null, binary: false, too_large: false, note: null, old_exists: true, new_exists: true, old_text: "", new_text: "", old_size: 0, new_size: 0, eol_old: "lf", eol_new: "lf", eol_changed: false };
      if (own && !own.binary && !own.size) {
        const oldT = own.head ?? "";
        const newT = (a.right == null ? own.wt : own.index ?? own.wt) ?? "";
        return { ...base, old_exists: own.head !== null, new_exists: newT !== "", old_text: oldT, new_text: newT, old_size: oldT.length, new_size: newT.length };
      }
      if (own?.binary) return { ...base, binary: true, old_size: own.size ?? 9000, new_size: own.size ?? 9000 };
      const oldT = ["export const routes = [", '  { path: "/", component: Home },', '  { path: "/orders", component: Order },', "];", ""].join("\n");
      const newT = ["export const routes = [", '  { path: "/", component: Home },', '  { path: "/orders", component: OrderV2 },', '  { path: "/refunds", component: Refund },', "];", ""].join("\n");
      return { ...base, old_text: oldT, new_text: newT, old_size: oldT.length, new_size: newT.length };
    }
    default:
      return mockGitLogOps(cmd, ctx, h, a);
  }
}
