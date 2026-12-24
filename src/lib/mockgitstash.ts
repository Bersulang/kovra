// The demo stashes and conflicts of the Git page in mock mode: stashes with tracked, staged and
// untracked files, applying them (refused by local changes, conflicting, clean), and the three versions of conflicted files for the
// conflict list and the merge tool. Nothing here touches git: stashes live in memory, per repository, and work on the demo working tree.
//
// URL parameters: `stash=none` or `gitwork=nostash` (the repository has no stashes), `gitwork=conflicts` (a merge stopped with one file of every kind of
// conflict); the existing `merging`, `rebasing` and `updateconflict` stop with `src/router.ts` as before.

import { diffLines } from "diff";
import { logGit, mockSleep, workFor } from "./mockgitwork";
import type { GitWorkCtx } from "./mockgitwork";
import type { GitConflictKind, GitConflicts, GitConflictSides, GitFileDiff, GitFlow, GitResolveItem, GitResolveOutcome, GitStashApplyOutcome, GitStashBranchOutcome, GitStashDropOutcome, GitStashEntry, GitStashFile, GitStashFiles, GitStashOutcome } from "./types";
import { ZE } from "./mockl";

const q = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
const SCENARIO = q.get("gitwork") ?? "";

const L = (...lines: string[]) => lines.join("\n") + "\n";
const hex = (n: number) => (0x5e00000 + n * 104729).toString(16).slice(-7).padStart(7, "0");
const fakeSha = (n: number) => (hex(n) + hex(n * 3) + hex(n * 5) + hex(n * 7) + hex(n * 11)).slice(0, 40);

// ---- the three versions of the conflicted files ------------------------------------------------------

interface MFileLike {
  head: string | null;
  index: string | null;
  wt: string | null;
  conflict?: boolean;
  binary?: boolean;
  size?: number;
}

export interface Versions {
  kind: GitConflictKind;
  base: string | null;
  ours: string | null;
  theirs: string | null;
  binary?: boolean;
  size?: number;
}

const ROUTER_BASE = L(
  'import { createRouter, createWebHistory } from "vue-router";',
  'import Home from "@/views/Home.vue";',
  'import Order from "@/views/Order.vue";',
  'import Login from "@/views/Login.vue";',
  "",
  "export const routes = [",
  '  { path: "/", component: Home },',
  '  { path: "/orders", component: Order },',
  '  { path: "/login", component: Login },',
  "];",
  "",
  "export const router = createRouter({",
  "  history: createWebHistory(),",
  "  routes,",
  "});",
);
const ROUTER_OURS = L(
  'import { createRouter, createWebHistory } from "vue-router";',
  'import Home from "@/views/Home.vue";',
  'import Order from "@/views/Order.vue";',
  'import Login from "@/views/Login.vue";',
  'import Refund from "@/views/Refund.vue";',
  "",
  "export const routes = [",
  '  { path: "/", component: Home },',
  ZE('  { path: "/orders", component: Order, meta: { title: "订单" } },', "  { path: \"/orders\", component: Order, meta: { title: \"Orders\" } },"),
  '  { path: "/login", component: Login },',
  "];",
  "",
  "export const router = createRouter({",
  "  history: createWebHistory(),",
  "  routes,",
  "  scrollBehavior: () => ({ top: 0 }),",
  "});",
);
const ROUTER_THEIRS = L(
  'import { createRouter, createWebHistory } from "vue-router";',
  'import Home from "@/views/Home.vue";',
  'import Order from "@/views/Order.vue";',
  'import Login from "@/views/Login.vue";',
  'import Search from "@/views/Search.vue";',
  "",
  "export const routes = [",
  '  { path: "/", component: Home },',
  '  { path: "/orders", component: OrderV2 },',
  '  { path: "/login", component: Login },',
  "];",
  "",
  "export const router = createRouter({",
  "  history: createWebHistory(import.meta.env.BASE_URL),",
  "  routes,",
  "});",
);

const CLIENT_BASE = L('import axios from "axios";', "", "export const http = axios.create({", '  baseURL: "/api",', "  timeout: 10000,", "});", "", "http.interceptors.response.use((r) => r.data);");
const CLIENT_OURS = CLIENT_BASE.replace("timeout: 10000", "timeout: 15000");
const CLIENT_THEIRS = CLIENT_BASE.replace('baseURL: "/api"', "baseURL: import.meta.env.VITE_API").replace("timeout: 10000", "timeout: 8000");

const USER_STORE = L('import { defineStore } from "pinia";', "", 'export const useUser = defineStore("user", {', "  state: () => ({ name: \"\" }),", "});");
const AUTH_JS = L(ZE("// 旧的登录逻辑", "// the old login logic"), "export function login(user) {", "  return fetch(\"/login\", { method: \"POST\", body: user });", "}");
const CHANGELOG_OURS = L(ZE("# 更新记录", "# Changelog"), "", "## 2.3.1", ZE("- 修复订单列表分页", "- Fix order list paging"));
const CHANGELOG_THEIRS = L("# Changelog", "", "## 2.3.1", "- fix order list paging", "- add refund page");

/** What a conflicted path looks like (`src/router.ts` has been the conflicted file of the demo). */
export function versionsOf(path: string): Versions {
  switch (path) {
    case "src/router.ts":
      return { kind: "both_modified", base: ROUTER_BASE, ours: ROUTER_OURS, theirs: ROUTER_THEIRS };
    case "src/api/client.ts":
      return { kind: "both_modified", base: CLIENT_BASE, ours: CLIENT_OURS, theirs: CLIENT_THEIRS };
    case "src/store/user.ts":
      return { kind: "deleted_by_us", base: USER_STORE, ours: null, theirs: USER_STORE.replace('name: ""', 'name: "", token: ""') };
    case "src/legacy/auth.js":
      return { kind: "deleted_by_them", base: AUTH_JS, ours: AUTH_JS.replace("fetch(", "window.fetch("), theirs: null };
    case "docs/CHANGELOG.md":
      return { kind: "both_added", base: null, ours: CHANGELOG_OURS, theirs: CHANGELOG_THEIRS };
    case "assets/banner.png":
      return { kind: "both_modified", base: "\u0000PNG-base", ours: "\u0000PNG-ours", theirs: "\u0000PNG-theirs", binary: true, size: 48213 };
    default:
      return { kind: "both_modified", base: L("one", "two", "three"), ours: L("one", "two (ours)", "three"), theirs: L("one", "two (theirs)", "three") };
  }
}

const REASON: Partial<Record<GitConflictKind, string>> = {
  deleted_by_us: ZE("你这一边删除了这个文件，对方修改了它：保留对方的版本，或者删除文件", "You deleted this file and they modified it: keep their version, or delete the file"),
  deleted_by_them: ZE("对方删除了这个文件，你修改了它：保留你的版本，或者删除文件", "They deleted this file and you modified it: keep your version, or delete the file"),
  both_deleted: ZE("两边都删除了这个文件", "Both sides deleted this file"),
  added_by_us: ZE("只有一边新增了这个文件", "Only one side added this file"),
  added_by_them: ZE("只有一边新增了这个文件", "Only one side added this file"),
};

/** The conflicts the `conflicts` scenario starts a merge with, besides `src/router.ts`. */
export const EXTRA_CONFLICTS = ["src/api/client.ts", "src/store/user.ts", "src/legacy/auth.js", "docs/CHANGELOG.md", "assets/banner.png"];

export function conflictedPaths(ctx: GitWorkCtx): string[] {
  const w = workFor(ctx.path);
  return Object.entries(w.files)
    .filter(([, f]) => f.conflict)
    .map(([p]) => p)
    .sort();
}

function conflictsOf(ctx: GitWorkCtx): GitConflicts {
  logGit(ctx.path, "git ls-files -u -z", "", { read: true });
  const files = conflictedPaths(ctx).map((path) => {
    const v = versionsOf(path);
    const mergeable = (v.kind === "both_modified" || v.kind === "both_added") && !v.binary;
    return { path, kind: v.kind, binary: !!v.binary, mergeable, reason: v.binary ? ZE("二进制文件，只能整个接受一边", "Binary file; accept one side as a whole") : (REASON[v.kind] ?? null) };
  });
  return { files, total: files.length, truncated: false };
}

function sidesOf(ctx: GitWorkCtx, file: string): GitConflictSides {
  const w = workFor(ctx.path);
  if (!w.files[file]?.conflict) throw ZE(`${file} 没有冲突（可能已经解决）`, `${file} has no conflicts (they may be resolved already)`);
  const v = versionsOf(file);
  logGit(ctx.path, `git cat-file --batch  # :1:${file} :2:${file} :3:${file}`, "", { read: true });
  const mergeable = (v.kind === "both_modified" || v.kind === "both_added") && !v.binary;
  const sizes = [v.base, v.ours, v.theirs].map((t) => (t == null ? null : (v.size ?? t.length)));
  return {
    path: file,
    kind: v.kind,
    mergeable,
    reason: v.binary ? ZE("二进制文件，只能整个接受一边", "Binary file; accept one side as a whole") : (REASON[v.kind] ?? null),
    binary: !!v.binary,
    base: mergeable ? v.base : null,
    ours: mergeable ? v.ours : null,
    theirs: mergeable ? v.theirs : null,
    eol: "lf",
    sizes,
  };
}

function resolve(ctx: GitWorkCtx, items: GitResolveItem[]): GitResolveOutcome {
  const w = workFor(ctx.path);
  if (!items.length) throw ZE("没有选中要处理的文件", "No files selected");
  for (const i of items) if (!w.files[i.path]?.conflict) throw ZE(`${i.path} 没有冲突（可能已经解决）`, `${i.path} has no conflicts (they may be resolved already)`);
  for (const i of items) {
    const f = w.files[i.path];
    const v = versionsOf(i.path);
    const text = i.action === "content" ? (i.content ?? "") : i.action === "ours" ? v.ours : v.theirs;
    f.conflict = false;
    if (text == null) {
      // a side that deleted the file: taking it removes the file
      if (f.head === null) delete w.files[i.path];
      else {
        f.index = null;
        f.wt = null;
      }
      logGit(ctx.path, `git rm -q -f -- ${i.path}`, "");
    } else {
      f.wt = text;
      f.index = text;
      if (f.head === null && f.wt === null) delete w.files[i.path];
      logGit(ctx.path, i.action === "content" ? `git add -- ${i.path}` : `git checkout --${i.action} -- ${i.path} && git add -- ${i.path}`, "");
    }
  }
  return { resolved: items.map((i) => i.path), remaining: conflictedPaths(ctx).filter((p) => !items.some((i) => i.path === p)) };
}

/** A merge that stopped with every kind of conflict (the `conflicts` scenario): the files are conflicted in the demo working tree. */
export function seedConflicts(w: { files: Record<string, MFileLike> }) {
  const router = (w.files["src/router.ts"] ??= { head: ROUTER_BASE, index: ROUTER_BASE, wt: ROUTER_BASE });
  router.conflict = true;
  for (const p of EXTRA_CONFLICTS) {
    const v = versionsOf(p);
    const f = (w.files[p] ??= { head: v.base ?? v.ours, index: v.base ?? v.ours, wt: v.ours ?? v.theirs, binary: v.binary, size: v.size });
    f.conflict = true;
  }
}

// ---- stashes -----------------------------------------------------------------------------------------

interface SFile {
  group: "tracked" | "index" | "untracked";
  path: string;
  from?: string;
  status: "A" | "M" | "D" | "R";
  old: string | null;
  neu: string | null;
}

interface Stash {
  sha: string;
  base: string;
  indexSha: string;
  untrackedSha: string | null;
  time: number;
  branch: string | null;
  message: string;
  raw: string;
  wip: boolean;
  files: SFile[];
  /** applying it conflicts in this file (the file as it is now against the one in the stash) */
  conflict?: string;
}

const states = new Map<string, Stash[]>();
let seq = 100;
const NOW = () => Math.floor(Date.now() / 1000);

const PAGER = L("<template>", '  <div class="pager">', ZE('    <button @click="prev">上一页</button>', "    <button @click=\"prev\">Previous</button>"), '    <span>{{ page }} / {{ pages }}</span>', ZE('    <button @click="next">下一页</button>', "    <button @click=\"next\">Next</button>"), "  </div>", "</template>");
const ORDER_A = L("<template>", '  <div class="order-page">', ZE("    <h1>订单列表</h1>", "    <h1>Orders</h1>"), '    <OrderTable :rows="rows" />', "  </div>", "</template>");
const ORDER_B = L("<template>", '  <div class="order-page">', ZE("    <h1>订单列表</h1>", "    <h1>Orders</h1>"), '    <OrderTable :rows="rows" :loading="loading" />', '    <Pager :page="page" :pages="pages" @change="load" />', "  </div>", "</template>");
const TABLE_A = L("<template>", '  <el-table :data="rows">', ZE('    <el-table-column prop="id" label="编号" />', "    <el-table-column prop=\"id\" label=\"ID\" />"), "  </el-table>", "</template>");
const TABLE_B = L("<template>", '  <el-table :data="rows" v-loading="loading">', ZE('    <el-table-column prop="id" label="编号" />', "    <el-table-column prop=\"id\" label=\"ID\" />"), ZE('    <el-table-column prop="status" label="状态" />', "    <el-table-column prop=\"status\" label=\"Status\" />"), "  </el-table>", "</template>");
const PKG_A = L("{", '  "name": "web",', '  "version": "2.3.0"', "}");
const PKG_B = L("{", '  "name": "web",', '  "version": "2.3.1",', '  "private": true', "}");
const ORDER_API_A = L('import { http } from "./client";', "", "export function fetchOrders(q) {", '  return http.get("/orders", { params: q });', "}");
const ORDER_API_B = L('import { http } from "./client";', "", "export function fetchOrders(q) {", '  return http.get("/orders", { params: q, timeout: 20000 });', "}", "", "export function exportOrders(q) {", '  return http.get("/orders/export", { params: q });', "}");
const FORMAT_A = L("export function formatPrice(cents: number) {", "  return (cents / 100).toFixed(2);", "}");
const FORMAT_B = L("export function formatPrice(cents: number) {", "  return (cents / 100).toFixed(2);", "}", "", "export function formatDate(ts: number) {", "  return new Date(ts).toLocaleDateString();", "}");
const ESLINT_A = L("module.exports = {", '  extends: ["eslint:recommended"],', "};");
const ESLINT_B = L("module.exports = {", '  extends: ["eslint:recommended"],', "  rules: { \"no-unused-vars\": \"off\" },", "};");
const NOTES = L(ZE("# 分页组件的想法", "# Pager component ideas"), "", ZE("- 每页条数可配置", "- Configurable page size"), ZE("- 记住上次的页码", "- Remember the last page"));

function seedStashes(): Stash[] {
  if (SCENARIO === "nostash" || q.get("stash") === "none") return [];
  const n = NOW();
  const mk = (i: number, minutes: number, rest: Omit<Stash, "sha" | "base" | "indexSha" | "untrackedSha" | "time"> & { untracked?: boolean }): Stash => ({
    sha: fakeSha(i),
    base: fakeSha(i + 1000),
    indexSha: fakeSha(i + 2000),
    untrackedSha: rest.untracked ? fakeSha(i + 3000) : null,
    time: n - minutes * 60,
    ...rest,
  });
  return [
    mk(1, 25, {
      branch: "fix/683-order-page",
      message: ZE("试一下新的分页组件", "try the new pager component"),
      raw: ZE("On fix/683-order-page: 试一下新的分页组件", "On fix/683-order-page: try the new pager component"),
      wip: false,
      untracked: true,
      files: [
        { group: "tracked", path: "src/views/Order.vue", status: "M", old: ORDER_A, neu: ORDER_B },
        { group: "tracked", path: "src/components/OrderTable.vue", status: "M", old: TABLE_A, neu: TABLE_B },
        { group: "index", path: "src/components/OrderTable.vue", status: "M", old: TABLE_A, neu: TABLE_B },
        { group: "untracked", path: "src/components/Pager.vue", status: "A", old: null, neu: PAGER },
        { group: "untracked", path: "notes-pager.md", status: "A", old: null, neu: NOTES },
      ],
    }),
    mk(2, 3 * 60, {
      branch: "fix/683-order-page",
      message: ZE("Kovra 智能签出 fix/683-order-page → release/2.3", "Kovra smart checkout fix/683-order-page → release/2.3"),
      raw: ZE("On fix/683-order-page: Kovra 智能签出 fix/683-order-page → release/2.3", "On fix/683-order-page: Kovra smart checkout fix/683-order-page → release/2.3"),
      wip: false,
      files: [
        { group: "tracked", path: "package.json", status: "M", old: PKG_A, neu: PKG_B },
        { group: "tracked", path: "src/api/order.ts", status: "M", old: ORDER_API_A, neu: ORDER_API_B },
      ],
    }),
    mk(3, 26 * 60, {
      branch: "main",
      message: ZE("升级依赖", "upgrade dependencies"),
      raw: ZE("WIP on main: 4be1c7a 升级依赖", "WIP on main: 4be1c7a upgrade dependencies"),
      wip: true,
      conflict: "src/api/client.ts",
      files: [
        { group: "tracked", path: "src/api/client.ts", status: "M", old: CLIENT_BASE, neu: CLIENT_THEIRS },
        { group: "tracked", path: "src/utils/format.ts", status: "A", old: null, neu: FORMAT_B },
        { group: "index", path: "src/utils/format.ts", status: "A", old: null, neu: FORMAT_B },
      ],
    }),
    mk(4, 3 * 24 * 60, {
      branch: null,
      message: ZE("临时关掉 eslint 的未使用变量检查", "turn off eslint's unused-variable check for now"),
      raw: ZE("On (no branch): 临时关掉 eslint 的未使用变量检查", "On (no branch): turn off eslint's unused-variable check for now"),
      wip: false,
      files: [{ group: "tracked", path: ".eslintrc.cjs", status: "M", old: ESLINT_A, neu: ESLINT_B }],
    }),
    mk(5, 20 * 24 * 60, {
      branch: "release/2.2",
      message: ZE("暂存区里的半成品", "half-done work from the index"),
      raw: ZE("On release/2.2: 暂存区里的半成品", "On release/2.2: half-done work from the index"),
      wip: false,
      files: [
        { group: "tracked", path: "src/utils/format.ts", status: "M", old: FORMAT_A, neu: FORMAT_B },
        { group: "index", path: "src/utils/format.ts", status: "M", old: FORMAT_A, neu: FORMAT_B },
        { group: "tracked", path: "package.json", status: "M", old: PKG_A, neu: PKG_B },
      ],
    }),
  ];
}

const stashesOf = (ctx: GitWorkCtx): Stash[] => {
  const k = ctx.hooks?.repo ?? ctx.path;
  let s = states.get(k);
  if (!s) states.set(k, (s = seedStashes()));
  return s;
};

export const stashCount = (ctx: GitWorkCtx) => stashesOf(ctx).length;

function count(a: string | null, b: string | null): [number, number] {
  let add = 0;
  let del = 0;
  for (const p of diffLines(a ?? "", b ?? "")) {
    const n = p.count ?? 0;
    if (p.added) add += n;
    else if (p.removed) del += n;
  }
  return [add, del];
}

function entryOf(s: Stash, i: number): GitStashEntry {
  return {
    index: i,
    name: `stash@{${i}}`,
    sha: s.sha,
    base: s.base,
    index_sha: s.indexSha,
    untracked_sha: s.untrackedSha,
    time: s.time,
    branch: s.branch,
    message: s.message,
    raw: s.raw,
    wip: s.wip,
    smart: s.raw.includes("Kovra "),
  };
}

function find(ctx: GitWorkCtx, sha: string): { s: Stash; i: number } {
  const list = stashesOf(ctx);
  const i = list.findIndex((x) => x.sha === sha);
  if (i < 0) throw ZE("这个储藏已经不存在（可能已经被应用、弹出或删除）", "This stash no longer exists (it may have been applied, popped or dropped)");
  return { s: list[i], i };
}

function filesOf(ctx: GitWorkCtx, sha: string): GitStashFiles {
  const { s, i } = find(ctx, sha);
  logGit(ctx.path, `git diff --name-status ${s.base.slice(0, 7)} ${s.sha.slice(0, 7)}`, "", { read: true });
  const files: GitStashFile[] = s.files.map((f) => {
    const [added, removed] = count(f.old, f.neu);
    return { group: f.group, status: f.status, path: f.path, from: f.from ?? null, added, removed };
  });
  return { entry: entryOf(s, i), files, total: files.length, truncated: false };
}

/** The read-only diff of one file of a stash (`git_ref_diff` with the stash's commits), or null when the revisions are not a stash's. */
export function stashRefDiff(ctx: GitWorkCtx, a: Record<string, unknown>): GitFileDiff | null {
  const right = a.right as string | null;
  const s = stashesOf(ctx).find((x) => x.base === a.left && (x.sha === right || x.indexSha === right || x.untrackedSha === right));
  if (!s) return null;
  const group = right === s.sha ? "tracked" : right === s.indexSha ? "index" : "untracked";
  const f = s.files.find((x) => x.group === group && x.path === a.file);
  if (!f) throw ZE(`储藏里没有 ${a.file as string}`, `${a.file as string} isn't in the stash`);
  const oldT = f.old ?? "";
  const newT = f.neu ?? "";
  return { path: f.path, from: f.from ?? null, binary: false, too_large: false, note: null, old_exists: f.old !== null, new_exists: f.neu !== null, old_text: oldT, new_text: newT, old_size: oldT.length, new_size: newT.length, eol_old: "lf", eol_new: "lf", eol_changed: false };
}

function push(ctx: GitWorkCtx, req: { message?: string | null; include_untracked: boolean; keep_index: boolean; paths?: string[] | null }): GitStashOutcome {
  const w = workFor(ctx.path);
  if (Object.values(w.files).some((f) => f.conflict)) throw ZE("还有冲突的文件，先解决冲突再储藏", "Some files are still conflicted; resolve them before stashing");
  if (req.paths && !req.paths.length) throw ZE("没有选中要储藏的文件", "No files selected to stash");
  const want = (p: string) => !req.paths || req.paths.some((x) => x === p || p.startsWith(`${x.replace(/\/$/, "")}/`));
  const files: SFile[] = [];
  for (const [path, f] of Object.entries(w.files)) {
    if (!want(path) || f.binary) continue;
    const untracked = f.head === null && f.index === null && f.wt !== null;
    if (untracked) {
      if (req.include_untracked) files.push({ group: "untracked", path, status: "A", old: null, neu: f.wt });
      continue;
    }
    const changed = f.head !== f.wt || f.head !== f.index;
    if (!changed || f.renameFrom) continue;
    const status = f.head === null ? "A" : f.wt === null ? "D" : "M";
    files.push({ group: "tracked", path, status, old: f.head, neu: f.wt });
    if (f.index !== f.head) files.push({ group: "index", path, status: f.head === null ? "A" : f.index === null ? "D" : "M", old: f.head, neu: f.index });
  }
  if (!files.length) return { created: false, sha: null, output: "No local changes to save" };
  const branch = ctx.branch;
  const subject = w.last?.subject ?? "init";
  const msg = (req.message ?? "").split(/\s+/).filter(Boolean).join(" ");
  const raw = msg ? `On ${branch ?? "(no branch)"}: ${msg}` : `WIP on ${branch ?? "(no branch)"}: ${(w.last?.hash ?? "4be1c7a").slice(0, 7)} ${subject}`;
  const st: Stash = {
    sha: fakeSha(++seq),
    base: fakeSha(seq + 1000),
    indexSha: fakeSha(seq + 2000),
    untrackedSha: files.some((f) => f.group === "untracked") ? fakeSha(seq + 3000) : null,
    time: NOW(),
    branch,
    message: msg || subject,
    raw,
    wip: !msg,
    files,
  };
  stashesOf(ctx).unshift(st);
  // the working tree goes back to HEAD (the staged state stays with `keep_index`)
  for (const f of files) {
    const x = w.files[f.path];
    if (!x) continue;
    if (f.group === "untracked") delete w.files[f.path];
    else if (f.group === "tracked") {
      if (x.head === null && !req.keep_index) delete w.files[f.path];
      else if (x.head !== null) {
        const keep = req.keep_index ? x.index : x.head;
        x.index = req.keep_index ? x.index : x.head;
        x.wt = keep;
      }
    }
  }
  logGit(ctx.path, `git stash push${req.include_untracked ? " --include-untracked" : ""}${req.keep_index ? " --keep-index" : ""}${msg ? ` -m ${JSON.stringify(msg)}` : ""}${req.paths ? ` -- ${req.paths.join(" ")}` : ""}`, `Saved working directory and index state ${raw}`);
  ctx.hooks?.changed();
  return { created: true, sha: st.sha, output: `Saved working directory and index state ${raw}` };
}

/** The local changes that a smart operation sets aside: a stash, whose hash is returned (`null`: nothing to stash). */
export function stashAside(ctx: GitWorkCtx, message: string): string | null {
  const w = workFor(ctx.path);
  const open = Object.values(w.files).filter((f) => f.conflict);
  for (const f of open) f.conflict = false;
  const o = push(ctx, { message, include_untracked: true, keep_index: false, paths: Object.entries(w.files).filter(([, f]) => !open.includes(f)).map(([p]) => p) });
  for (const f of open) f.conflict = true;
  return o.sha;
}

function apply(ctx: GitWorkCtx, req: { sha: string; index: boolean; pop: boolean }): GitStashApplyOutcome {
  const w = workFor(ctx.path);
  const { s, i } = find(ctx, req.sha);
  const command = `git stash ${req.pop ? "pop" : "apply"}${req.index ? " --index" : ""} stash@{${i}}`;
  if (w.op && Object.values(w.files).some((f) => f.conflict)) throw ZE("还有冲突的文件，先解决冲突再应用储藏", "Some files are still conflicted; resolve them before applying a stash");
  const tracked = s.files.filter((f) => f.group === "tracked");
  // local changes in the files the stash touches stand in its way, as in git
  const dirty = tracked.filter((f) => {
    const x = w.files[f.path];
    return x && x.head !== null && (x.wt !== x.head || x.index !== x.head);
  });
  if (dirty.length) {
    const out = `error: Your local changes to the following files would be overwritten by merge:\n${dirty.map((f) => `\t${f.path}`).join("\n")}\nPlease commit your changes or stash them before you merge.\nAborting\nThe stash entry is kept in case you need it again.`;
    logGit(ctx.path, command, out, { code: 1 });
    return { status: "refused", files: dirty.map((f) => f.path), output: out, dropped: false };
  }
  const staged = new Map(s.files.filter((f) => f.group === "index").map((f) => [f.path, f]));
  for (const f of tracked) {
    if (f.path === s.conflict) continue;
    const x = (w.files[f.path] ??= { head: f.old, index: f.old, wt: f.old });
    x.wt = f.neu;
    x.index = req.index && staged.has(f.path) ? staged.get(f.path)!.neu : f.status === "A" ? f.neu : x.head;
  }
  for (const f of s.files.filter((x) => x.group === "untracked")) w.files[f.path] = { head: null, index: null, wt: f.neu };
  if (s.conflict) {
    const v = versionsOf(s.conflict);
    const x = (w.files[s.conflict] ??= { head: v.base, index: v.base, wt: v.ours });
    x.conflict = true;
    const out = `Auto-merging ${s.conflict}\nCONFLICT (content): Merge conflict in ${s.conflict}\nThe stash entry is kept in case you need it again.`;
    logGit(ctx.path, command, out, { code: 1 });
    ctx.hooks?.changed();
    return { status: "conflict", files: [s.conflict], output: out, dropped: false };
  }
  if (req.pop) stashesOf(ctx).splice(i, 1);
  const out = req.pop ? `Dropped stash@{${i}} (${s.sha.slice(0, 7)})` : "";
  logGit(ctx.path, command, out);
  ctx.hooks?.changed();
  return { status: "ok", files: [], output: out, dropped: req.pop };
}

function branch(ctx: GitWorkCtx, sha: string, name: string): GitFlow<GitStashBranchOutcome> {
  const h = ctx.hooks;
  const { s, i } = find(ctx, sha);
  if (!h) throw ZE("没有分支信息", "No branch information");
  if (!name.trim()) throw ZE("请填写分支名", "Enter a branch name");
  if (h.locals().some((b) => b.name === name.trim())) throw ZE(`已经有名为 ${name.trim()} 的分支`, `A branch named ${name.trim()} already exists`);
  h.addLocal(name.trim());
  h.setBranch(name.trim());
  const w = workFor(ctx.path);
  for (const f of s.files.filter((x) => x.group === "tracked")) {
    const x = (w.files[f.path] ??= { head: f.old, index: f.old, wt: f.old });
    x.wt = f.neu;
  }
  for (const f of s.files.filter((x) => x.group === "untracked")) w.files[f.path] = { head: null, index: null, wt: f.neu };
  stashesOf(ctx).splice(i, 1);
  const output = `Switched to a new branch '${name.trim()}'\nDropped stash@{${i}} (${s.sha.slice(0, 7)})`;
  logGit(ctx.path, `git stash branch ${name.trim()} stash@{${i}}`, output);
  h.changed();
  return { outcome: { status: "ok", branch: name.trim(), files: [], output }, restarted: ctx.running(), deps: [] };
}

function drop(ctx: GitWorkCtx, sha: string): GitStashDropOutcome {
  const { s, i } = find(ctx, sha);
  stashesOf(ctx).splice(i, 1);
  logGit(ctx.path, `git stash drop stash@{${i}}`, `Dropped stash@{${i}} (${s.sha})`);
  return { sha: s.sha, raw: s.raw, message: s.message };
}

/** Stashes that were dropped, so that 恢复 (`git stash store`) can bring them back. */
const dropped = new Map<string, Stash>();

export async function mockGitStash(cmd: string, ctx: GitWorkCtx, a: Record<string, unknown>): Promise<unknown> {
  switch (cmd) {
    case "git_stash_list":
      await mockSleep(25);
      logGit(ctx.path, "git stash list", "", { read: true });
      return stashesOf(ctx).map(entryOf);
    case "git_stash_files":
      await mockSleep(30);
      return filesOf(ctx, a.sha as string);
    case "git_stash_push":
      await mockSleep(120);
      return push(ctx, a.request as Parameters<typeof push>[1]);
    case "git_stash_apply":
      await mockSleep(140);
      return apply(ctx, a.request as Parameters<typeof apply>[1]);
    case "git_stash_branch": {
      await mockSleep(200);
      const r = a.request as { sha: string; name: string };
      return branch(ctx, r.sha, r.name);
    }
    case "git_stash_drop": {
      const { s } = find(ctx, a.sha as string);
      dropped.set(s.sha, s);
      await mockSleep(40);
      return drop(ctx, a.sha as string);
    }
    case "git_stash_store": {
      const s = dropped.get(a.sha as string);
      if (!s) throw ZE("不是有效的储藏", "Not a valid stash");
      stashesOf(ctx).unshift(s);
      dropped.delete(s.sha);
      logGit(ctx.path, `git stash store -m ${JSON.stringify(a.raw)} ${s.sha.slice(0, 7)}`, "");
      return null;
    }
    case "git_stash_clear": {
      const n = stashesOf(ctx).length;
      for (const s of stashesOf(ctx)) dropped.set(s.sha, s);
      stashesOf(ctx).length = 0;
      logGit(ctx.path, "git stash clear", "");
      return n;
    }
    case "git_conflicts":
      await mockSleep(40);
      return conflictsOf(ctx);
    case "git_conflict_sides":
      await mockSleep(60);
      return sidesOf(ctx, a.file as string);
    case "git_conflict_resolve":
      await mockSleep(80);
      return resolve(ctx, a.items as GitResolveItem[]);
    default:
      throw ZE(`未知的命令：${cmd}`, `Unknown command: ${cmd}`);
  }
}

export const isStashCmd = (cmd: string) => cmd.startsWith("git_stash_") || cmd === "git_conflicts" || cmd === "git_conflict_sides" || cmd === "git_conflict_resolve";
