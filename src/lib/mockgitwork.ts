// The demo working trees of the Git page in mock mode: files that are modified, added, deleted,
// renamed, untracked, binary, conflicted, staged and unstaged at once, with multi-hunk diffs, and the operations on them (commit,
// partial commit, rollback, delete, fetch / push / update). Nothing here touches git: a small model of HEAD / index / worktree.
//
// URL parameters: `gitwork=clean` (nothing changed), `nouser` (no user.name), `hook` (a pre-commit hook fails), `authfail` (fetch / push
// ask for a login), `slow` (fetch / push take 4 s, with progress lines, so that 取消 can be tried), `pushed` (the last commit is pushed).

import { applyPatch } from "diff";
import { mockGitBranch, type BranchHooks } from "./mockgitbranch";
import { isToolCmd, mockGitTools, rememberMessage } from "./mockgittools";
import { isStashCmd, mockGitStash, seedConflicts, stashCount, stashRefDiff } from "./mockgitstash";
import type { EventMap, GitChangeKind, GitCommitOutcome, GitCommitRequest, GitConsoleEntry, GitFileDiff, GitLastCommit, GitOpDetail, GitStatus, GitStatusEntry, GitSyncResult, GitWriteOutcome } from "./types";
import { ZE } from "./mockl";

const q = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
const SCENARIO = q.get("gitwork") ?? "";

interface MFile {
  head: string | null;
  index: string | null;
  wt: string | null;
  renameFrom?: string;
  binary?: boolean;
  conflict?: boolean;
  modeHead?: string;
  modeWt?: string;
  /** reported size instead of the text's own (a file too large to show) */
  size?: number;
  score?: number;
}

interface Work {
  files: Record<string, MFile>;
  ignored: string[];
  ahead: number;
  behind: number;
  upstream: string | null;
  last: GitLastCommit | null;
  userName: string | null;
  seq: number;
  /** a merge / rebase / cherry-pick in progress */
  op: GitOpDetail | null;
}

export interface GitWorkCtx {
  path: string;
  branch: string | null;
  /** `repo/service` running in this directory */
  running: () => string[];
  emit: <K extends keyof EventMap>(event: K, payload: EventMap[K]) => void;
  /** the branch commands */
  hooks?: BranchHooks;
}

function eolKind(text: string): "none" | "lf" | "crlf" | "mixed" {
  const crlf = text.split("\r\n").length - 1;
  const lf = text.split("\n").length - 1 - crlf;
  return lf === 0 && crlf === 0 ? "none" : crlf === 0 ? "lf" : lf === 0 ? "crlf" : "mixed";
}

const L = (...lines: string[]) => lines.join("\n") + "\n";

const ORDER_VUE_OLD = L(
  "<template>",
  '  <div class="order-page">',
  '    <h1>{{ title }}</h1>',
  '    <OrderTable :rows="rows" :loading="loading" />',
  '    <el-pagination :total="total" :page-size="pageSize" @current-change="load" />',
  "  </div>",
  "</template>",
  "",
  '<script setup lang="ts">',
  'import { ref, onMounted } from "vue";',
  'import { fetchOrders } from "@/api/order";',
  'import OrderTable from "@/components/OrderTable.vue";',
  "",
  ZE('const title = "订单列表";', "const title = \"Orders\";"),
  "const rows = ref([]);",
  "const total = ref(0);",
  "const pageSize = 20;",
  "const loading = ref(false);",
  "",
  "async function load(page = 1) {",
  "  loading.value = true;",
  "  try {",
  "    const res = await fetchOrders({ page, size: pageSize });",
  "    rows.value = res.items;",
  "    total.value = res.total;",
  "  } finally {",
  "    loading.value = false;",
  "  }",
  "}",
  "",
  "onMounted(() => load());",
  "",
  "function formatPrice(cents: number) {",
  "  return (cents / 100).toFixed(2);",
  "}",
  "",
  "function exportCsv() {",
  "  // TODO",
  "}",
  "</script>",
  "",
  "<style scoped>",
  ".order-page {",
  "  padding: 16px 24px;",
  "}",
  "h1 {",
  "  font-size: 18px;",
  "}",
  "</style>",
);

const ORDER_VUE_NEW = ORDER_VUE_OLD.replace(ZE('const title = "订单列表";', "const title = \"Orders\";"), ZE('const title = "订单管理";', "const title = \"Order management\";"))
  .replace(
    "    rows.value = res.items;\n    total.value = res.total;\n",
    "    rows.value = res.items.map((x) => ({ ...x, price: formatPrice(x.cents) }));\n    total.value = res.total;\n    emit('loaded', res.total);\n    console.debug('orders', res.total);\n",
  )
  .replace("function exportCsv() {\n  // TODO\n}\n", "")
  .replace("h1 {\n  font-size: 18px;\n}", "h1 {\n  font-size: 20px;\n  font-weight: 600;\n}");

const API_OLD = L(
  'import { http } from "./client";',
  "",
  "export interface OrderQuery {",
  "  page: number;",
  "  size: number;",
  "}",
  "",
  "export function fetchOrders(q: OrderQuery) {",
  '  return http.get("/orders", { params: q });',
  "}",
  "",
  "export function fetchOrder(id: string) {",
  "  return http.get(`/orders/${id}`);",
  "}",
);
const API_INDEX = API_OLD.replace("  size: number;\n", "  size: number;\n  status?: string;\n");
const API_WT = API_INDEX.replace('return http.get("/orders", { params: q });', 'return http.get("/orders", { params: q, timeout: 15000 });').replace(
  "export function fetchOrder(id: string) {",
  "export function cancelOrder(id: string) {\n  return http.post(`/orders/${id}/cancel`);\n}\n\nexport function fetchOrder(id: string) {",
);

const TABLE_OLD = L("<template>", "  <el-table :data=\"rows\">", ZE('    <el-table-column prop="id" label="编号" />', "    <el-table-column prop=\"id\" label=\"ID\" />"), ZE('    <el-table-column prop="price" label="金额" />', "    <el-table-column prop=\"price\" label=\"Amount\" />"), "  </el-table>", "</template>");
const TABLE_NEW = TABLE_OLD.replace(ZE('    <el-table-column prop="price" label="金额" />', "    <el-table-column prop=\"price\" label=\"Amount\" />"), ZE('    <el-table-column prop="price" label="金额" align="right" />\n    <el-table-column prop="status" label="状态" />', "    <el-table-column prop=\"price\" label=\"Amount\" align=\"right\" />\n    <el-table-column prop=\"status\" label=\"Status\" />"));

const FORMAT_NEW = L("export function formatPrice(cents: number) {", "  return (cents / 100).toFixed(2);", "}", "", "export function formatDate(ts: number) {", "  return new Date(ts).toLocaleDateString();", "}");

const OLD_HELPER = L(ZE("// 旧的辅助函数，已经没有人用了", "// old helper, no longer used"), "export function oldHelper(x: number) {", "  return x * 2;", "}");

const RETURN_OLD = L("<template>", ZE("  <div>退货申请</div>", "  <div>Return request</div>"), "</template>", "", '<script setup lang="ts">', "const reason = ref(\"\");", "function submit() {", ZE("  // 提交退货申请", "  // submit the return request"), "}", "</script>");
const REFUND_NEW = RETURN_OLD.replace(ZE("退货申请", "Return request"), ZE("退款申请", "Refund request")).replace(ZE("提交退货申请", "Submit the return request"), ZE("提交退款申请", "Submit the refund request"));

const ROUTER_MARK = L("export const routes = [", "<<<<<<< HEAD", '  { path: "/orders", component: Order },', "=======", '  { path: "/orders", component: OrderV2 },', ">>>>>>> feature/orders-v2", "];");
const ROUTER_HEAD = L("export const routes = [", '  { path: "/orders", component: Order },', "];");

const PKG_OLD = L("{", '  "name": "web",', '  "version": "2.3.0",', '  "scripts": {', '    "dev": "vite",', '    "build": "vue-tsc && vite build"', "  }", "}");
const PKG_NEW = PKG_OLD.replace('"version": "2.3.0"', '"version": "2.3.1"').replace('"build": "vue-tsc && vite build"', '"build": "vue-tsc && vite build",\n    "lint": "eslint src"');

const INI_OLD = "[server]\nport=3000\nhost=localhost\n[log]\nlevel=info\n";
const INI_NEW = "[server]\r\nport=3000\r\nhost=0.0.0.0\r\n[log]\r\nlevel=info\r\n";

const DEPLOY = L("#!/bin/sh", "set -e", "npm run build", 'echo "done"');

const PAY_OLD = L("<template>", ZE("  <div>支付</div>", "  <div>Pay</div>"), "</template>");
const PAY_NEW = PAY_OLD.replace(ZE("支付", "Pay"), ZE("支付页面", "Payment page"));

const LOGIN_OLD = L("<template>", "  <form @submit.prevent=\"submit\">", "    <input v-model=\"user\" />", "  </form>", "</template>");
const LOGIN_NEW = LOGIN_OLD.replace("    <input v-model=\"user\" />", ZE("    <input v-model=\"user\" placeholder=\"用户名\" />\n    <input v-model=\"pass\" type=\"password\" />", "    <input v-model=\"user\" placeholder=\"Username\" />\n    <input v-model=\"pass\" type=\"password\" />"));

const hex = (n: number) => (0xabc0000 + n * 7919).toString(16).slice(-7).padStart(7, "0");

const ctx_branch = (path: string) => (/web_682$/i.test(path) ? "feature/682-login" : /web_pay$/i.test(path) ? "feature/pay-page" : /[\\/]web$/i.test(path) ? "fix/683-order-page" : "main");

function seed(path: string): Work {
  const f: Record<string, MFile> = {};
  const same = (t: string): MFile => ({ head: t, index: t, wt: t });
  const w: Work = {
    files: f,
    ignored: ["node_modules/", "dist/", ".env.local"],
    ahead: 0,
    behind: 0,
    upstream: null,
    userName: SCENARIO === "nouser" ? null : "Alex",
    seq: 1,
    op: null,
    last: { hash: "9f3c2ab41d7e5c08a6b1f2e3d4c5b6a798012345", subject: ZE("fix: 修复订单列表分页多请求一次的问题", "fix: no extra request when paging the order list"), message: ZE("fix: 修复订单列表分页多请求一次的问题\n\n最后一页点击下一页时仍会发出请求。", "fix: no extra request when paging the order list\n\nClicking Next on the last page still sent a request."), author: "Alex", time: Math.floor(Date.now() / 1000) - 3 * 3600, pushed: SCENARIO === "pushed" },
  };
  if (SCENARIO === "conflicts") {
    const br = ctx_branch(path);
    w.op = { kind: "merge", target: "feature/refactor-auth", branch: br, step: 0, total: 0, message: `Merge branch 'feature/refactor-auth' into ${br}`, applying: null };
  }
  if (SCENARIO === "editstop") {
    const br = ctx_branch(path);
    w.op = { kind: "rebase", target: "9f3c2ab", branch: br, step: 2, total: 4, message: null, applying: null, stop: { kind: "edit", short: "4be1c7a", subject: ZE("feat: 订单导出 CSV", "feat: export orders as CSV") } };
  }
  if (SCENARIO === "merging" || SCENARIO === "rebasing") {
    const br = ctx_branch(path);
    w.op = SCENARIO === "merging" ? { kind: "merge", target: "feature/refactor-auth", branch: br, step: 0, total: 0, message: `Merge branch 'feature/refactor-auth' into ${br}

# Conflicts:
#	src/router.ts`, applying: null } : { kind: "rebase", target: "develop", branch: br, step: 2, total: 4, message: null, applying: ZE("9f3c2ab 修复订单列表分页", "9f3c2ab fix order list paging") };
  }
  if (SCENARIO === "clean") return w;
  if (/[\\/]web$/i.test(path)) {
    w.upstream = "origin/fix/683-order-page";
    w.ahead = 2;
    w.behind = 1;
    f["src/views/Order.vue"] = { head: ORDER_VUE_OLD, index: ORDER_VUE_OLD, wt: ORDER_VUE_NEW };
    f["src/api/order.ts"] = { head: API_OLD, index: API_INDEX, wt: API_WT };
    f["src/components/OrderTable.vue"] = { head: TABLE_OLD, index: TABLE_NEW, wt: TABLE_NEW };
    f["src/utils/format.ts"] = { head: null, index: FORMAT_NEW, wt: FORMAT_NEW };
    f["src/legacy/old-helper.ts"] = { head: OLD_HELPER, index: OLD_HELPER, wt: null };
    f["src/views/Return.vue"] = { head: RETURN_OLD, index: null, wt: null };
    f["src/views/Refund.vue"] = { head: null, index: RETURN_OLD, wt: REFUND_NEW, renameFrom: "src/views/Return.vue", score: 78 };
    f["src/router.ts"] = { head: ROUTER_HEAD, index: ROUTER_HEAD, wt: ROUTER_MARK, conflict: true };
    f["public/logo.png"] = { head: "\u0000PNG-old", index: "\u0000PNG-old", wt: "\u0000PNG-new", binary: true, size: 18432 };
    f["package.json"] = { head: PKG_OLD, index: PKG_OLD, wt: PKG_NEW };
    f["config/windows.ini"] = { head: INI_OLD, index: INI_OLD, wt: INI_NEW };
    f["scripts/deploy.sh"] = { head: DEPLOY, index: DEPLOY, wt: DEPLOY, modeHead: "100644", modeWt: "100755" };
    f["assets/big-data.json"] = { head: "[]", index: "[]", wt: "[]", size: 5 * 1024 * 1024 };
    f["docs/notes.md"] = { head: null, index: null, wt: L(ZE("# 备注", "# Notes"), "", ZE("- 退款流程待确认", "- Refund flow to be confirmed")) };
    f["src/views/Draft.vue"] = { head: null, index: null, wt: L("<template>", ZE("  <div>草稿</div>", "  <div>Draft</div>"), "</template>") };
    f["scratch/a.txt"] = { head: null, index: null, wt: "a\n" };
    f["scratch/b.txt"] = { head: null, index: null, wt: "b\n" };
    if (SCENARIO === "conflicts") seedConflicts(w);
    // lots of unchanged tracked files, so that "this file is clean" has company
    for (const p of ["src/main.ts", "src/App.vue", "vite.config.ts"]) f[p] = same(L(`// ${p}`));
  } else if (/web_682$/i.test(path)) {
    // a running service, a change in it and two commits to fetch: rolling back and updating restart the service
    w.upstream = "origin/feature/682-login";
    w.behind = 2;
    f["src/views/Login.vue"] = { head: LOGIN_OLD, index: LOGIN_OLD, wt: LOGIN_NEW };
  } else if (/web_pay$/i.test(path)) {
    f["src/views/Pay.vue"] = { head: PAY_OLD, index: PAY_OLD, wt: PAY_NEW };
    // (?scene=tour: something to look at)
    if (new URLSearchParams(window.location.search).get("scene") === "tour") {
      const total = L('import type { CartItem } from "./types";', "", "export function total(items: CartItem[]): number {", "  let sum = 0;", "  for (const item of items) sum += item.price * item.count;", "  return Math.round(sum * 100) / 100;", "}", "", "export function count(items: CartItem[]): number {", "  return items.reduce((n, item) => n + item.count, 0);", "}");
      const now = L('import type { CartItem, Coupon } from "./types";', "", "export function total(items: CartItem[], coupon?: Coupon): number {", "  let cents = 0;", "  for (const item of items) cents += Math.round(item.price * 100) * item.count;", "  if (coupon) cents -= Math.min(coupon.cents, cents);", "  return cents / 100;", "}", "", "export function count(items: CartItem[]): number {", "  return items.reduce((n, item) => n + item.count, 0);", "}");
      f["src/cart/total.ts"] = { head: total, index: total, wt: now };
      const types = L("export interface CartItem {", "  id: string;", "  price: number;", "  count: number;", "}");
      f["src/cart/types.ts"] = { head: types, index: types, wt: types + L("", "export interface Coupon {", "  code: string;", "  cents: number;", "}") };
      return w;
    }
    f["notes.md"] = { head: null, index: null, wt: "todo\n" };
  } else if (/image-api_pay$/i.test(path)) {
    f["app/pay.py"] = { head: "x = 1\n", index: "x = 1\n", wt: "x = 2\n" };
  }
  return w;
}

const works = new Map<string, Work>();
const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
export const workFor = (path: string): Work => workOf(path);
const workOf = (path: string): Work => {
  const k = norm(path);
  let w = works.get(k);
  if (!w) works.set(k, (w = seed(path)));
  return w;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const mockSleep = sleep;

// ---- the console ---------------------------------------------------------------------------------

const consoleLog: GitConsoleEntry[] = [];
let consoleSeq = 1;
export function logGit(dir: string, command: string, output = "", opts: { read?: boolean; code?: number | null; millis?: number; cancelled?: boolean } = {}) {
  logCmd(dir, command, output, opts);
}
function logCmd(dir: string, command: string, output = "", opts: { read?: boolean; code?: number | null; millis?: number; cancelled?: boolean } = {}) {
  consoleLog.push({ id: consoleSeq++, at: Date.now(), dir, command, millis: opts.millis ?? 8 + Math.floor(Math.random() * 30), code: opts.code === undefined ? 0 : opts.code, output, read_only: !!opts.read, cancelled: !!opts.cancelled });
  if (consoleLog.length > 400) consoleLog.shift();
}

// ---- status --------------------------------------------------------------------------------------

function entriesOf(w: Work, showIgnored: boolean): GitStatusEntry[] {
  const out: GitStatusEntry[] = [];
  const renamedFrom = new Set(Object.values(w.files).filter((x) => x.renameFrom && w.files[x.renameFrom]?.index === null).map((x) => x.renameFrom!));
  for (const [path, x] of Object.entries(w.files).sort(([a], [b]) => a.localeCompare(b))) {
    if (renamedFrom.has(path)) continue;
    const e = { path, from: null as string | null, mode_head: x.modeHead ?? "100644", mode_wt: x.modeWt ?? "100644", score: null as number | null };
    if (x.head === null && x.index === null && x.wt !== null) {
      out.push({ ...e, index: ".", worktree: "?", kind: "untracked" });
      continue;
    }
    if (x.conflict) {
      out.push({ ...e, index: "U", worktree: "U", kind: "conflicted" });
      continue;
    }
    const ix = x.head === null && x.index !== null ? "A" : x.head !== null && x.index === null ? "D" : x.head !== x.index ? "M" : ".";
    const wt = x.index !== null && x.wt === null ? "D" : x.index !== x.wt ? "M" : ".";
    // a mode change alone is a change
    const modeOnly = ix === "." && wt === "." && x.modeHead !== x.modeWt && x.modeWt !== undefined;
    if (ix === "." && wt === "." && !modeOnly && !x.size) continue;
    if (ix === "." && wt === "." && x.size && !modeOnly) {
      // a large file: modified (the text itself is a stand-in)
      out.push({ ...e, index: ".", worktree: "M", kind: "modified" });
      continue;
    }
    let kind: GitChangeKind = "modified";
    if (x.renameFrom && w.files[x.renameFrom]) {
      out.push({ ...e, from: x.renameFrom, score: x.score ?? 100, index: "R", worktree: wt, kind: "renamed" });
      continue;
    }
    if (wt === "D" || (ix === "D" && wt === ".")) kind = "deleted";
    else if (ix === "A") kind = "added";
    out.push({ ...e, index: modeOnly ? "." : ix, worktree: modeOnly ? "M" : wt, kind });
  }
  if (showIgnored) for (const p of w.ignored) out.push({ path: p, from: null, index: ".", worktree: "!", kind: "ignored", mode_head: "", mode_wt: "", score: null });
  return out;
}

function statusOf(w: Work, ctx: GitWorkCtx, showIgnored: boolean): GitStatus {
  logCmd(ctx.path, "git status --porcelain=v2 --branch -z --untracked-files=all", "", { read: true });
  const entries = entriesOf(w, showIgnored);
  return {
    branch: ctx.branch,
    detached: !ctx.branch,
    head: ctx.hooks ? ctx.hooks.headHash().slice(0, 7) : w.last ? w.last.hash.slice(0, 7) : null,
    head_subject: w.last?.subject ?? null,
    upstream: w.upstream,
    ahead: w.ahead,
    behind: w.behind,
    operation: w.op?.kind ?? null,
    op_detail: w.op,
    stash_count: stashCount(ctx),
    user_name: w.userName,
    user_email: w.userName ? "alex@example.com" : null,
    entries,
    truncated: false,
  };
}

function diffOf(w: Work, ctx: GitWorkCtx, path: string, from: string | null): GitFileDiff {
  const x = w.files[path];
  if (!x) throw ZE(`找不到文件：${path}`, `File not found: ${path}`);
  const oldFile = from ? w.files[from] : x;
  logCmd(ctx.path, `git cat-file blob HEAD:${from ?? path}`, "", { read: true });
  const base: GitFileDiff = { path, from, binary: false, too_large: false, note: null, old_exists: oldFile.head !== null, new_exists: x.wt !== null, old_text: "", new_text: "", old_size: 0, new_size: 0, eol_old: "none", eol_new: "none", eol_changed: false };
  if (x.binary) return { ...base, binary: true, old_size: x.size ?? 9000, new_size: x.size ?? 9000 };
  if (x.size && x.size > 2 * 1024 * 1024) return { ...base, too_large: true, old_size: x.size, new_size: x.size };
  const oldT = from ? (oldFile.head ?? "") : (x.head ?? "");
  const newT = x.wt ?? "";
  const eo = eolKind(oldT);
  const en = eolKind(newT);
  return { ...base, old_text: oldT, new_text: newT, old_size: oldT.length, new_size: newT.length, eol_old: eo, eol_new: en, eol_changed: !!x.head && x.wt !== null && eo !== en && eo !== "none" && en !== "none" };
}

// ---- operations ----------------------------------------------------------------------------------

const cancelled = new Set<string>();
export const cancelledOps = cancelled;

/** Every uncommitted change of tracked files is gone (a forced checkout). */
export function dropChanges(path: string) {
  for (const f of Object.values(workOf(path).files)) {
    if (f.head !== null) {
      f.index = f.head;
      f.wt = f.head;
      f.conflict = false;
    }
  }
}

async function syncOp(w: Work, ctx: GitWorkCtx, kind: string, opId: string): Promise<{ sync: GitSyncResult; restarted: string[] }> {
  const command = kind === "fetch" ? "git fetch --all --prune" : kind === "update" ? "git pull --ff-only" : w.upstream ? "git push" : `git push -u origin ${ctx.branch}`;
  const fail = (output: string, auth = false): { sync: GitSyncResult; restarted: string[] } => ({ sync: { ok: false, cancelled: false, auth, output, set_upstream: false, command }, restarted: [] });
  if (kind === "push" && !ctx.branch) throw ZE("现在不在任何分支上（detached HEAD），不能推送", "Not on any branch (detached HEAD); can't push");
  const started = Date.now();
  if (SCENARIO === "slow") {
    const lines = ["Enumerating objects: 128, done.", "Counting objects: 100% (128/128), done.", "Compressing objects: 100% (74/74), done.", "Writing objects: 45% (58/128)", "Writing objects: 80% (103/128)"];
    for (let i = 0; i < lines.length * 4; i++) {
      await sleep(250);
      if (cancelled.delete(opId)) {
        logCmd(ctx.path, command, "", { code: null, cancelled: true, millis: Date.now() - started });
        return { sync: { ok: false, cancelled: true, auth: false, output: "", set_upstream: false, command }, restarted: [] };
      }
      ctx.emit("git-progress", { op_id: opId, line: lines[Math.min(lines.length - 1, Math.floor(i / 4))] });
    }
  } else await sleep(kind === "update" ? 500 : 350);
  if (cancelled.delete(opId)) return { sync: { ok: false, cancelled: true, auth: false, output: "", set_upstream: false, command }, restarted: [] };
  if (SCENARIO === "authfail" && kind !== "update") {
    const out = "fatal: could not read Username for 'https://git.example.com': terminal prompts disabled";
    logCmd(ctx.path, command, out, { code: 128, millis: Date.now() - started });
    return fail(out, true);
  }
  let restarted: string[] = [];
  let output = "";
  let setUpstream = false;
  let fetched: { new: number; updated: number; deleted: number } | null = null;
  if (kind === "fetch") {
    output = "From https://git.example.com/demo/web\n   4be1c7a..e02d9f1  develop        -> origin/develop\n * [new branch]      feature/search -> origin/feature/search\n - [deleted]         (none)         -> origin/feature/old";
    fetched = { new: 1, updated: 1, deleted: 1 };
  } else if (kind === "update") {
    if (w.behind === 0) output = "Already up to date.";
    else {
      output = `Updating 4be1c7a..e02d9f1\nFast-forward\n src/views/Order.vue | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)`;
      w.behind = 0;
      restarted = ctx.running();
    }
  } else {
    if (w.ahead === 0 && w.upstream) output = "Everything up-to-date";
    else {
      output = w.upstream ? `To https://git.example.com/demo/web.git\n   4be1c7a..9f3c2ab  ${ctx.branch} -> ${ctx.branch}` : `To https://git.example.com/demo/web.git\n * [new branch]      ${ctx.branch} -> ${ctx.branch}\nbranch '${ctx.branch}' set up to track 'origin/${ctx.branch}'.`;
      setUpstream = !w.upstream;
      w.upstream = `origin/${ctx.branch}`;
      w.ahead = 0;
      if (w.last) w.last.pushed = true;
    }
  }
  logCmd(ctx.path, command, output, { millis: Date.now() - started });
  return { sync: { ok: true, cancelled: false, auth: false, output, set_upstream: setUpstream, command: setUpstream ? `git push -u origin ${ctx.branch}` : command, fetched }, restarted };
}

function commitOp(w: Work, ctx: GitWorkCtx, req: GitCommitRequest, opId: string): Promise<GitCommitOutcome> | GitCommitOutcome {
  if (!req.message.trim()) throw ZE("请填写提交消息", "Enter a commit message");
  if (!w.userName) throw ZE("还没有配置提交者身份（user.name / user.email）。请在终端里执行：\ngit config --global user.name \"你的名字\"", "No committer identity configured (user.name / user.email). Run this in a terminal:\ngit config --global user.name \"Your Name\"");
  if (!req.files.length && !req.amend) throw ZE("没有选中要提交的更改", "No changes selected to commit");
  logCmd(ctx.path, "git reset -q", "");
  for (const f of req.files) {
    const x = w.files[f.path];
    if (!x) throw ZE(`找不到文件：${f.path}`, `File not found: ${f.path}`);
    if (f.patch) {
      const r = applyPatch(x.head ?? "", f.patch);
      if (r === false) throw ZE(`无法暂存 ${f.path} 里勾选的块（文件可能在选择之后又更改了）`, `Couldn't stage the checked hunks of ${f.path} (the file may have changed since)`);
      x.index = r;
      logCmd(ctx.path, "git apply --cached --whitespace=nowarn -", "");
    } else {
      x.index = x.wt;
      if (f.from && w.files[f.from]) w.files[f.from].index = null;
      logCmd(ctx.path, `git add -A -- ${f.path}`, "");
    }
  }
  if (SCENARIO === "hook" && !req.no_verify) {
    const out = "husky - pre-commit hook exited with code 1 (error)\n\n./src/views/Order.vue\n  12:7  error  'total' is assigned a value but never used  no-unused-vars\n\n✖ 1 problem (1 error, 0 warnings)";
    logCmd(ctx.path, "git commit -F -", out, { code: 1 });
    return { status: "hook_failed", hash: null, subject: req.message.split("\n")[0], output: out, push: null };
  }
  // the commit: what is staged becomes HEAD
  for (const [p, x] of Object.entries(w.files)) {
    if (x.index === x.head && !x.renameFrom) continue;
    if (x.index === null) delete w.files[p];
    else {
      x.head = x.index;
      delete x.renameFrom;
      x.modeHead = x.modeWt ?? x.modeHead;
    }
  }
  const hash = (hex(++w.seq) + hex(w.seq * 3) + hex(w.seq * 5) + hex(w.seq * 7) + hex(w.seq * 11)).slice(0, 40);
  const subject = req.message.split("\n")[0];
  const amend = req.amend && !!w.last;
  w.last = { hash, subject, message: req.message, author: w.userName, time: Math.floor(Date.now() / 1000), pushed: false };
  if (!amend) w.ahead += 1;
  rememberMessage(ctx.path, req.message);
  const output = `[${ctx.branch ?? "HEAD"} ${hash.slice(0, 7)}] ${subject}\n ${req.files.length} file${req.files.length === 1 ? "" : "s"} changed`;
  logCmd(ctx.path, req.amend ? "git commit -F - --amend" : "git commit -F -", output, { code: 0 });
  const done: GitCommitOutcome = { status: "ok", hash, subject, output, push: null };
  if (!req.push) return done;
  return syncOp(w, ctx, "push", opId).then((r) => ({ ...done, push: r.sync }));
}

export async function mockGitWork(cmd: string, ctx: GitWorkCtx, a: Record<string, unknown>): Promise<unknown> {
  const w = workOf(ctx.path);
  switch (cmd) {
    case "git_status":
      await sleep(20);
      return statusOf(w, ctx, !!a.showIgnored);
    case "git_file_diff":
      await sleep(15);
      return diffOf(w, ctx, a.file as string, (a.from as string | null) ?? null);
    case "git_write_file": {
      const x = w.files[a.file as string];
      if (!x) throw ZE(`找不到文件：${a.file}`, `File not found: ${a.file}`);
      if (a.base != null && x.wt !== a.base) return { status: "changed" } satisfies GitWriteOutcome;
      x.wt = a.content as string;
      logCmd(ctx.path, ZE(`（保存 ${a.file}）`, `(save ${a.file})`), "", { read: true });
      return { status: "ok" } satisfies GitWriteOutcome;
    }
    case "git_running":
      return ctx.running();
    case "git_discard": {
      const items = a.items as { path: string; from?: string | null; kind: string }[];
      await sleep(150);
      for (const i of items) {
        const x = w.files[i.path];
        if (!x) continue;
        if (i.kind === "added") x.index = null;
        else if (i.kind === "renamed") {
          if (i.from && w.files[i.from]) {
            w.files[i.from].index = w.files[i.from].head;
            w.files[i.from].wt = w.files[i.from].head;
          }
          delete w.files[i.path];
        } else {
          x.index = x.head;
          x.wt = x.head;
          x.conflict = false;
          if (x.modeHead) x.modeWt = x.modeHead;
        }
      }
      logCmd(ctx.path, "git restore --source=HEAD --staged --worktree --pathspec-from-file=- --pathspec-file-nul", "");
      const restarted = ctx.running();
      return { count: items.length, restarted };
    }
    case "git_delete_untracked": {
      const files = a.files as string[];
      for (const p of files) {
        const x = w.files[p.replace(/\/$/, "")];
        if (x && (x.head !== null || x.index !== null)) throw ZE(`${p} 已被 git 跟踪，不能当作未跟踪的文件删除`, `${p} is tracked by git and can't be deleted as an untracked file`);
        for (const k of Object.keys(w.files)) if (k === p || k.startsWith(p.endsWith("/") ? p : `${p}/`)) delete w.files[k];
      }
      logCmd(ctx.path, ZE(`（把 ${files.length} 个文件移到回收站）`, `(move ${files.length} files to the trash)`), "");
      return files.length;
    }
    case "git_ignore":
      logCmd(ctx.path, ZE(`（向 .gitignore 追加 ${a.pattern}）`, `(append ${a.pattern} to .gitignore)`), "");
      for (const k of Object.keys(w.files)) {
        const pat = String(a.pattern);
        const untracked = w.files[k].head === null && w.files[k].index === null;
        if (untracked && (`/${k}` === pat || (pat.endsWith("/") && `/${k}`.startsWith(pat)))) delete w.files[k];
      }
      return true;
    case "git_resolve":
      for (const p of a.files as string[]) if (w.files[p]) w.files[p].conflict = false;
      logCmd(ctx.path, `git add -A -- ${(a.files as string[]).join(" ")}`, "");
      return null;
    case "git_last_commit":
      logCmd(ctx.path, "git log -1 --format=%H%x1f%an%x1f%at%x1f%s%x1f%B", "", { read: true });
      return w.last;
    case "git_commit":
      await sleep(120);
      return commitOp(w, ctx, a.request as GitCommitRequest, a.opId as string);
    case "git_sync":
      return syncOp(w, ctx, a.kind as string, a.opId as string);
    case "git_cancel":
      cancelled.add(a.opId as string);
      return true;
    default:
      if (isStashCmd(cmd)) return mockGitStash(cmd, ctx, a);
      if (isToolCmd(cmd)) return mockGitTools(cmd, ctx, a);
      if (cmd === "git_ref_diff") {
        const d = stashRefDiff(ctx, a);
        if (d) return d;
      }
      if (ctx.hooks && cmd.startsWith("git_")) return mockGitBranch(cmd, ctx, ctx.hooks, a);
      throw ZE(`未知的命令：${cmd}`, `Unknown command: ${cmd}`);
  }
}

export const mockGitCancel = (opId: string) => {
  cancelled.add(opId);
  return true;
};
export const mockGitConsole = () => consoleLog.slice();

if (typeof window !== "undefined") {
  const w = window as unknown as { __mockGitWrite?: (file: string, text: string) => void; __mockGitConsole?: () => string[]; __mockGitHead?: (file: string) => void; __mockGitCommitOutside?: (message: string) => void };
  /** another program saves a file, for the checks */
  w.__mockGitWrite = (file, text) => {
    for (const x of works.values()) if (x.files[file]) x.files[file].wt = text;
  };
  /** the changes of a file are committed in a terminal */
  w.__mockGitHead = (file) => {
    for (const x of works.values()) if (x.files[file]) x.files[file].head = x.files[file].index = x.files[file].wt;
  };
  /** an (empty) commit is made in a terminal */
  w.__mockGitCommitOutside = (message) => {
    for (const x of works.values()) if (x.last) x.last = { ...x.last, hash: (hex(++x.seq + 77) + x.last.hash).slice(0, 40), subject: message, message };
  };
  /** the commands in the Git console, for the checks */
  w.__mockGitConsole = () => consoleLog.map((e) => e.command);
}
export const mockGitConsoleClear = () => {
  consoleLog.length = 0;
};
