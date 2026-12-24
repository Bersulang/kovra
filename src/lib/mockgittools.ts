// The demo backend of the Git tools: shelf, patches, the file-level actions of a commit (优选 / 还原所选更改,
// 获取这个版本), the commit message history, and the compare of selected files with a branch. Like the rest of the mock it is a small model:
// the files of the demo worktrees (mockgitwork.ts) are changed in memory, nothing touches git.
//
// URL parameters (`gitwork=`): `pickconflict` (优选 / 还原所选更改 stops on a conflict in the first file).

import { applyPatch, createTwoFilesPatch, parsePatch } from "diff";
import { workFor, logGit } from "./mockgitwork";
import type { GitWorkCtx } from "./mockgitwork";
import { mockGitBranch } from "./mockgitbranch";
import { historyDetail } from "./mockgit";
import type { BranchHooks } from "./mockgitbranch";
import type {
  GitChangesOutcome,
  GitFile,
  GitFileDiff,
  GitMessageEntry,
  GitPatchCheck,
  GitPatchFile,
  GitPatchFileInfo,
  GitPatchApplyOutcome,
  GitPatchSel,
  GitPatchText,
  GitFlow,
  GitShelfFile,
  GitShelfItem,
  GitShelfRestore,
  GitShelfSel,
  GitVersionsOutcome,
  GitWorktreeCompare,
} from "./types";
import { ZE } from "./mockl";

const q = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
const SCENARIO = q.get("gitwork") ?? "";

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const short = (h: string) => h.slice(0, 7);

const CMDS = new Set([
  "git_shelf_list",
  "git_shelf_create",
  "git_shelf_diff",
  "git_shelf_patch",
  "git_shelf_restore",
  "git_shelf_delete",
  "git_shelf_undelete",
  "git_shelf_rename",
  "git_patch_create",
  "git_patch_commits",
  "git_patch_check",
  "git_patch_apply",
  "git_apply_changes",
  "git_get_versions",
  "git_undo_apply",
  "git_message_history",
  "git_compare_paths",
]);
export const isToolCmd = (cmd: string) => CMDS.has(cmd);

// ---- undo snapshots --------------------------------------------------------------------------------------------------

interface Snap {
  path: string;
  files: Record<string, { head: string | null; index: string | null; wt: string | null; conflict?: boolean; renameFrom?: string } | undefined>;
  after: Record<string, string | null>;
  /** what a restore took off the shelf */
  shelf?: ShelfStored;
}
const snaps = new Map<string, Snap>();
let snapSeq = 1;

function snapBefore(path: string, paths: string[]): Snap {
  const w = workFor(path);
  const files: Snap["files"] = {};
  for (const p of paths) files[p] = w.files[p] ? { ...w.files[p] } : undefined;
  return { path, files, after: {} };
}

function snapCommit(s: Snap): string | null {
  const w = workFor(s.path);
  let changed = false;
  for (const p of Object.keys(s.files)) {
    s.after[p] = w.files[p]?.wt ?? null;
    if ((s.files[p]?.wt ?? null) !== s.after[p]) changed = true;
  }
  if (!changed) return null;
  const id = `undo-${snapSeq++}`;
  snaps.set(id, s);
  return id;
}

function undo(path: string, id: string): number {
  const s = snaps.get(id);
  if (!s) throw ZE("这次操作已经不能撤销了", "This operation can no longer be undone");
  const w = workFor(path);
  for (const p of Object.keys(s.files)) {
    if ((w.files[p]?.wt ?? null) !== s.after[p]) throw ZE(`${p} 在这次操作之后又改过了，不能撤销（会覆盖你的更改）`, `${p} changed after this operation; it can't be undone (that would overwrite your changes)`);
  }
  for (const [p, f] of Object.entries(s.files)) {
    if (f) w.files[p] = { ...f };
    else delete w.files[p];
  }
  if (s.shelf) {
    const taken = s.shelf;
    const cur = listOf(path).find((x) => x.item.id === taken.item.id);
    if (cur) {
      cur.item.files.push(...taken.item.files.filter((f) => !cur.data[f.path]));
      cur.data = { ...taken.data, ...cur.data };
    } else listOf(path).unshift(taken);
    trash.set(norm(path), trashOf(path).filter((x) => x.item.id !== taken.item.id));
  }
  snaps.delete(id);
  return Object.keys(s.files).length;
}

// ---- patch text ---------------------------------------------------------------------------------------------------------

/** The `git diff` text of one file: old and new content (`null`: the file is not there on that side). */
function fileDiffText(path: string, from: string | null, oldT: string | null, newT: string | null, binary = false): string {
  const a = from ?? path;
  if (binary) return `diff --git a/${a} b/${path}\nindex 1111111..2222222 100644\nGIT binary patch\nliteral 10\nHcmV?d00001\n\nliteral 12\nIcmV?d00001\n\n`;
  const head = [`diff --git a/${a} b/${path}`];
  if (oldT === null) head.push("new file mode 100644");
  else if (newT === null) head.push("deleted file mode 100644");
  else if (from) head.push(`similarity index 78%`, `rename from ${from}`, `rename to ${path}`);
  head.push(`index 3f2a1b7..9c8d4e2 100644`);
  const body = createTwoFilesPatch(oldT === null ? "/dev/null" : `a/${a}`, newT === null ? "/dev/null" : `b/${path}`, oldT ?? "", newT ?? "", "", "", { context: 3 })
    .split("\n")
    .slice(2)
    .join("\n");
  return `${head.join("\n")}\n${body.endsWith("\n") ? body : `${body}\n`}`;
}

function sectionsOf(text: string): { path: string; from: string | null; text: string }[] {
  const out: { path: string; from: string | null; text: string }[] = [];
  const parts = text.split(/^(?=diff --git )/m).filter((s) => s.startsWith("diff --git "));
  for (const s of parts) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(s);
    if (!m) continue;
    const rn = /^rename from (.+)$/m.exec(s);
    out.push({ path: m[2], from: rn ? rn[1] : m[1] !== m[2] ? m[1] : null, text: s.endsWith("\n") ? s : `${s}\n` });
  }
  return out;
}

const countPm = (s: string) => ({ added: s.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length, removed: s.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---")).length });

function patchOf(path: string, sel: GitPatchSel): string {
  const w = workFor(path);
  if (sel.patch) return sel.patch.endsWith("\n") ? sel.patch : `${sel.patch}\n`;
  const x = w.files[sel.path];
  if (!x) throw ZE(`找不到文件：${sel.path}`, `File not found: ${sel.path}`);
  if (x.binary) return fileDiffText(sel.path, null, x.head, x.wt, true);
  if (sel.untracked || (x.head === null && x.index === null)) return fileDiffText(sel.path, null, null, x.wt ?? "");
  const from = x.renameFrom ?? null;
  const old = from ? (w.files[from]?.head ?? "") : x.head;
  return fileDiffText(sel.path, from, old, x.wt);
}

// ---- shelf ----------------------------------------------------------------------------------------------------------------

interface ShelfStored {
  item: GitShelfItem;
  /** per file: the version it applies to and the shelved version (`null`: not there) */
  data: Record<string, { old: string | null; new: string | null; patch: string | null; from: string | null; binary: boolean }>;
}
const shelves = new Map<string, ShelfStored[]>();
const trash = new Map<string, ShelfStored[]>();
let shelfSeq = 1;
const listOf = (path: string) => shelves.get(norm(path)) ?? (shelves.set(norm(path), []), shelves.get(norm(path))!);
const trashOf = (path: string) => trash.get(norm(path)) ?? (trash.set(norm(path), []), trash.get(norm(path))!);

function seedShelf(path: string) {
  if (shelves.has(norm(path))) return;
  shelves.set(norm(path), []);
  if (SCENARIO === "noshelf" || !/[\\/]web$/i.test(path)) return;
  const old = "export const retry = 1;\nexport const timeout = 3000;\n";
  const nw = "export const retry = 3;\nexport const timeout = 5000;\nexport const backoff = true;\n";
  listOf(path).push({
    item: { id: `s-${shelfSeq++}`, name: ZE("请求重试的实验", "request retry experiment"), time: Date.now() - 26 * 3600_000, base: "9f3c2ab41d7e5c08a6b1f2e3d4c5b6a798012345", worktree: path, files: [{ path: "src/api/retry.ts", status: "modified", binary: false, partial: false, added: 2, removed: 1 }, { path: "src/utils/backoff.ts", status: "added", binary: false, partial: false, added: 4, removed: 0 }] },
    data: { "src/api/retry.ts": { old, new: nw, patch: fileDiffText("src/api/retry.ts", null, old, nw), from: null, binary: false }, "src/utils/backoff.ts": { old: null, new: "export function backoff(n: number) {\n  return 2 ** n * 100;\n}\n", patch: fileDiffText("src/utils/backoff.ts", null, null, "export function backoff(n: number) {\n  return 2 ** n * 100;\n}\n"), from: null, binary: false } },
  });
  listOf(path).push({
    item: { id: `s-${shelfSeq++}`, name: ZE("登录页的文案", "login page copy"), time: Date.now() - 3 * 86400_000, base: "9f3c2ab41d7e5c08a6b1f2e3d4c5b6a798012345", worktree: path, files: [{ path: "src/views/Login.vue", status: "modified", binary: false, partial: true, added: 3, removed: 3 }] },
    data: { "src/views/Login.vue": { old: ZE("<h1>登录</h1>\n<p>请输入账号</p>\n", "<h1>Sign in</h1>\n<p>Enter your account</p>\n"), new: ZE("<h1>欢迎回来</h1>\n<p>请输入账号和密码</p>\n", "<h1>Welcome back</h1>\n<p>Enter your account and password</p>\n"), patch: fileDiffText("src/views/Login.vue", null, ZE("<h1>登录</h1>\n<p>请输入账号</p>\n", "<h1>Sign in</h1>\n<p>Enter your account</p>\n"), ZE("<h1>欢迎回来</h1>\n<p>请输入账号和密码</p>\n", "<h1>Welcome back</h1>\n<p>Enter your account and password</p>\n")), from: null, binary: false } },
  });
}

function shelfCreate(ctx: GitWorkCtx, name: string, sels: GitShelfSel[]): GitShelfItem {
  const w = workFor(ctx.path);
  seedShelf(ctx.path);
  if (!sels.length) throw ZE("没有选中要搁置的文件", "No files selected to shelve");
  if (!name.trim()) throw ZE("请给这个搁置项起个名字", "Give the shelf a name");
  if (w.op) throw ZE(`正在进行${w.op.kind === "merge" ? "合并" : "变基"}，现在不能搁置：先在页顶的状态条里继续或中止它`, `A ${w.op.kind === "merge" ? "merge" : "rebase"} is in progress, so you can't shelve now: continue or abort it from the bar at the top first`);
  const data: ShelfStored["data"] = {};
  const files: GitShelfFile[] = [];
  for (const s of sels) {
    const x = w.files[s.path];
    if (!x) throw ZE(`找不到文件：${s.path}`, `File not found: ${s.path}`);
    if (x.conflict) throw ZE(`${s.path} 还有冲突，先解决冲突`, `${s.path} still has conflicts; resolve them first`);
    const from = s.from ?? null;
    const oldT = from ? (w.files[from]?.head ?? null) : x.head;
    let newT: string | null = x.wt;
    let patch: string;
    if (s.patch) {
      if (s.keep === undefined) throw ZE(`${s.path} 只搁置了一部分块，但没有给出留下的部分`, `Only some hunks of ${s.path} were shelved, but the remaining part is missing`);
      const sel = applyPatch(x.head ?? "", s.patch);
      if (sel === false) throw ZE(`无法应用 ${s.path} 勾选的块（文件可能在选择之后又更改了）`, `Couldn't apply the checked hunks of ${s.path} (the file may have changed since)`);
      newT = sel;
      patch = s.patch;
    } else patch = x.binary ? fileDiffText(s.path, null, x.head, x.wt, true) : fileDiffText(s.path, from, oldT, x.wt);
    const c = countPm(patch);
    data[s.path] = { old: oldT, new: newT, patch, from, binary: !!x.binary };
    files.push({ path: s.path, from, status: s.kind === "untracked" || s.kind === "added" ? "added" : s.kind === "deleted" ? "deleted" : s.kind === "renamed" ? "renamed" : "modified", binary: !!x.binary, partial: !!s.patch, added: x.binary ? null : c.added, removed: x.binary ? null : c.removed });
  }
  // the changes leave the worktree
  for (const s of sels) {
    const x = w.files[s.path];
    if (s.patch) {
      x.wt = s.keep ? (applyPatch(x.head ?? "", s.keep) as string) : x.head;
      x.index = x.head;
    } else if (s.kind === "untracked" || s.kind === "added") delete w.files[s.path];
    else if (s.kind === "renamed") {
      if (s.from && w.files[s.from]) {
        w.files[s.from].index = w.files[s.from].head;
        w.files[s.from].wt = w.files[s.from].head;
      }
      delete w.files[s.path];
    } else {
      x.index = x.head;
      x.wt = x.head;
      if (x.modeHead) x.modeWt = x.modeHead;
    }
  }
  const item: GitShelfItem = { id: `s-${shelfSeq++}`, name: name.trim(), time: Date.now(), base: ctx.hooks?.headHash() ?? "0000000", worktree: ctx.path, files };
  listOf(ctx.path).unshift({ item, data });
  logGit(ctx.path, ZE(`（搁置 ${files.length} 个文件：${item.name}）`, `(shelve ${files.length} files: ${item.name})`), "");
  return item;
}

function shelfRestore(ctx: GitWorkCtx, id: string, pick: string[] | null, keep: boolean): GitShelfRestore {
  const w = workFor(ctx.path);
  const st = listOf(ctx.path).find((s) => s.item.id === id);
  if (!st) throw ZE("这个搁置项已经不存在", "This shelf no longer exists");
  if (w.op) throw ZE(`正在进行${w.op.kind === "merge" ? "合并" : "变基"}，现在不能恢复搁置的更改：先在页顶的状态条里继续或中止它`, `A ${w.op.kind === "merge" ? "merge" : "rebase"} is in progress, so you can't unshelve now: continue or abort it from the bar at the top first`);
  const paths = pick ?? st.item.files.map((f) => f.path);
  if (!paths.length) throw ZE("没有选中文件", "No files selected");
  for (const p of paths) {
    const d = st.data[p];
    if (!d) throw ZE(`搁置项里没有 ${p}`, `${p} isn't in the shelf`);
    if (d.old === null && w.files[p] && w.files[p].wt !== null) throw ZE(`${p} 已经存在，恢复会覆盖它：先移走或删除这个文件`, `${p} already exists and unshelving would overwrite it: move or delete it first`);
  }
  const snap = snapBefore(ctx.path, [...paths, ...paths.map((p) => st.data[p].from).filter((x): x is string => !!x)]);
  const conflicted: string[] = [];
  for (const p of paths) {
    const d = st.data[p];
    const x = w.files[p];
    if (d.new === null) {
      if (x) x.wt = null;
    } else if (!x) w.files[p] = { head: null, index: null, wt: d.new, binary: d.binary };
    else if (d.binary || x.wt === (d.old ?? "") || x.wt === null) x.wt = d.new;
    else {
      const r = d.patch && !d.binary ? applyPatch(x.wt, d.patch, { fuzzFactor: 2 }) : false;
      if (r === false) {
        x.wt = ZE(`<<<<<<< 现在的文件\n${x.wt}=======\n${d.new}>>>>>>> 搁置的更改\n`, `<<<<<<< current file\n${x.wt}=======\n${d.new}>>>>>>> shelved changes\n`);
        x.conflict = true;
        conflicted.push(p);
      } else x.wt = r;
    }
    if (d.from && w.files[d.from]) w.files[d.from].wt = null;
  }
  const all = paths.length === st.item.files.length;
  let deleted = false;
  if (!keep) {
    snap.shelf = { item: { ...st.item, files: st.item.files.filter((f) => paths.includes(f.path)) }, data: Object.fromEntries(paths.map((p) => [p, st.data[p]])) };
    if (all) {
      listOf(ctx.path).splice(listOf(ctx.path).indexOf(st), 1);
      trashOf(ctx.path).unshift(st);
      deleted = true;
    } else {
      st.item.files = st.item.files.filter((f) => !paths.includes(f.path));
      for (const p of paths) delete st.data[p];
    }
  }
  logGit(ctx.path, `git apply --3way（${st.item.name}）`, "", { code: conflicted.length ? 1 : 0 });
  return { status: conflicted.length ? "conflict" : "ok", conflicted, files: paths.length, deleted, output: conflicted.length ? `error: patch failed: ${conflicted[0]}\nApplied patch to '${conflicted[0]}' with conflicts.` : "", undo_id: snapCommit(snap), method: conflicted.length ? "3way" : "exact" };
}

function shelfDiff(ctx: GitWorkCtx, id: string, file: string): GitFileDiff {
  const st = listOf(ctx.path).find((s) => s.item.id === id);
  const d = st?.data[file];
  if (!st || !d) throw ZE(`搁置项里没有 ${file}`, `${file} isn't in the shelf`);
  return {
    path: file,
    from: d.from,
    binary: d.binary,
    too_large: false,
    note: null,
    old_exists: d.old !== null,
    new_exists: d.new !== null,
    old_text: d.old ?? "",
    new_text: d.new ?? "",
    old_size: (d.old ?? "").length,
    new_size: (d.new ?? "").length,
    eol_old: "lf",
    eol_new: "lf",
    eol_changed: false,
  };
}

// ---- patches -------------------------------------------------------------------------------------------------------------

const SAMPLE_PATCH = fileDiffText("docs/hello.md", null, null, ZE("# 你好\n\n本地启动：pnpm dev\n", "# Hello\n\nRun locally: pnpm dev\n"));

function checkText(ctx: GitWorkCtx, text: string): GitPatchCheck {
  if (!text.trim()) throw ZE("补丁是空的", "The patch is empty");
  const secs = sectionsOf(text);
  if (!secs.length) throw ZE("这不是一个补丁（找不到 diff）", "This isn't a patch (no diff found)");
  const w = workFor(ctx.path);
  const files: GitPatchFileInfo[] = [];
  const problems: string[] = [];
  for (const s of secs) {
    const kind: GitPatchFileInfo["kind"] = /^new file mode/m.test(s.text) ? "added" : /^deleted file mode/m.test(s.text) ? "deleted" : s.from ? "renamed" : "modified";
    const binary = s.text.includes("GIT binary patch");
    const c = countPm(s.text);
    files.push({ path: s.path, from: s.from, kind, added: binary ? null : c.added, removed: binary ? null : c.removed, binary });
    const x = w.files[s.path];
    if (kind === "added") {
      if (x && x.wt !== null) problems.push(`error: ${s.path}: already exists in working directory`);
    } else if (!x || x.wt === null) problems.push(`error: ${s.path}: No such file or directory`);
    else if (!binary && kind === "modified") {
      const r = applyPatch(x.wt, s.text.slice(s.text.indexOf("@@")), { fuzzFactor: 0 });
      if (r === false && /^@@/m.test(s.text)) problems.push(`error: patch failed: ${s.path}:${/^@@ -(\d+)/m.exec(s.text)?.[1] ?? 1}\nerror: ${s.path}: patch does not apply`);
    }
  }
  const mbox = text.startsWith("From ") && /\nSubject: /.test(text);
  const subjects = mbox ? [...text.matchAll(/^Subject: (?:\[PATCH[^\]]*\]\s*)?(.+)$/gm)].map((m) => m[1]) : [];
  return { files, clean: !problems.length, clean_3way: false, problem: problems.slice(0, 6).join("\n"), mbox, subjects };
}

function applyText(ctx: GitWorkCtx, req: { text: string; three_way: boolean; index: boolean; as_commits: boolean }): GitFlow<GitPatchApplyOutcome> {
  const w = workFor(ctx.path);
  if (w.op) throw ZE(`正在进行${w.op.kind === "merge" ? "合并" : "变基"}，现在不能应用补丁：先在页顶的状态条里继续或中止它`, `A ${w.op.kind === "merge" ? "merge" : "rebase"} is in progress, so you can't apply a patch now: continue or abort it from the bar at the top first`);
  const c = checkText(ctx, req.text);
  const flow = (o: GitPatchApplyOutcome, restarted: string[] = []): GitFlow<GitPatchApplyOutcome> => ({ outcome: o, restarted, deps: [], held: [] });
  if (req.as_commits) {
    if (!c.mbox) throw ZE("这个补丁不是 git format-patch 的格式，不能作为提交应用", "This patch isn't in git format-patch format, so it can't be applied as commits");
    if (Object.values(w.files).some((f) => f.head !== null && f.wt !== f.head)) throw ZE("作为提交应用要求工作区是干净的：先提交或储藏当前的更改", "Applying as commits needs a clean working tree: commit or stash the current changes first");
    w.ahead += Math.max(1, c.subjects.length);
    logGit(ctx.path, "git am --3way --keep-cr", `Applying: ${c.subjects[0] ?? "patch"}`);
    ctx.hooks?.changed();
    return flow({ status: "ok", conflicted: [], output: `Applying: ${c.subjects[0] ?? "patch"}`, files: c.files.length, commits: Math.max(1, c.subjects.length), undo_id: null, method: "am" }, ctx.running());
  }
  if (!c.clean) throw ZE(`补丁不能干净地应用：\n${c.problem}`, `The patch doesn't apply cleanly:\n${c.problem}`);
  const paths = c.files.flatMap((f) => [f.path, ...(f.from ? [f.from] : [])]);
  const snap = snapBefore(ctx.path, paths);
  for (const s of sectionsOf(req.text)) {
    const info = c.files.find((f) => f.path === s.path)!;
    const x = w.files[s.path];
    const hunks = s.text.indexOf("@@") >= 0 ? s.text.slice(s.text.indexOf("@@")) : "";
    if (info.kind === "added") {
      const body = parsePatch(`--- /dev/null\n+++ b/${s.path}\n${hunks}`)[0]?.hunks.flatMap((h) => h.lines.filter((l) => l.startsWith("+")).map((l) => `${l.slice(1)}\n`)).join("") ?? "";
      w.files[s.path] = { head: null, index: req.index ? body : null, wt: body };
    } else if (info.kind === "deleted") {
      if (x) x.wt = null;
    } else if (x && !info.binary) {
      const r = applyPatch(x.wt ?? "", hunks);
      if (r !== false) x.wt = r;
    } else if (x) x.wt = `${x.wt ?? ""}`;
    if (req.index && w.files[s.path]) w.files[s.path].index = w.files[s.path].wt;
  }
  logGit(ctx.path, `git apply${req.index ? " --index" : ""}${req.three_way ? " --3way" : ""}`, "");
  return flow({ status: "ok", conflicted: [], output: "", files: c.files.length, commits: 0, undo_id: snapCommit(snap), method: "exact" });
}

function commitPatches(ctx: GitWorkCtx, hooks: BranchHooks, hashes: string[]): GitPatchFile[] {
  const hist = hooks.history();
  return hashes.map((h, i) => {
    const c = hist.commits.find((x) => x.hash.startsWith(h));
    if (!c) throw ZE(`找不到提交 ${h}`, `Commit ${h} not found`);
    const d = historyDetail(hist, c.hash);
    const body = d.files
      .map((f) => fileDiffText(f.path, f.from, f.status === "A" ? null : ZE(`旧内容 ${short(c.hash)}\n`, `old content ${short(c.hash)}\n`), f.status === "D" ? null : ZE(`新内容 ${short(c.hash)}\n第二行\n`, `new content ${short(c.hash)}\nsecond line\n`)))
      .join("");
    const text = `From ${c.hash} Mon Sep 17 00:00:00 2001\nFrom: ${c.author} <${c.email}>\nDate: ${new Date(c.time * 1000).toUTCString()}\nSubject: [PATCH] ${c.subject}\n\n---\n ${d.files.length} files changed\n\n${body}`;
    void ctx;
    return { name: `${String(i + 1).padStart(4, "0")}-${c.subject.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 52)}.patch`, text };
  });
}

// ---- message history ---------------------------------------------------------------------------------------------------------

const MINE = [
  ZE("fix: 修复订单列表分页多请求一次的问题\n\n最后一页点击下一页时仍会发出请求。", "fix: no extra request when paging the order list\n\nClicking Next on the last page still sent a request."),
  ZE("feat: 订单导出 CSV", "feat: export orders as CSV"),
  ZE("refactor: 拆分订单表格组件", "refactor: split the order table component"),
  ZE("chore: 升级 element-plus 到 2.9", "chore: upgrade element-plus to 2.9"),
  ZE("docs: 补充本地启动消息", "docs: add local setup notes"),
  ZE("fix(auth): token 过期后自动跳回登录页", "fix(auth): back to sign-in when the token expires"),
  ZE("feat(pay): 支付结果页增加重试按钮", "feat(pay): retry button on the payment result page"),
  ZE("test: 订单金额格式化的单元测试", "test: unit tests for order amount formatting"),
  ZE("perf: 订单列表改成虚拟滚动", "perf: virtual scrolling for the order list"),
  ZE("style: 统一按钮的圆角", "style: consistent button corners"),
  ZE("build: 调整 vite 的分包策略", "build: tune vite chunking"),
  ZE("revert: 回滚对退款流程的更改", "revert: roll back the refund flow changes"),
  ZE("feat: 增加暗色主题", "feat: add a dark theme"),
  ZE("fix: 修复在 Windows 上路径分隔符的问题", "fix: path separators on Windows"),
];
const drafts = new Map<string, string[]>();

export function rememberMessage(path: string, message: string) {
  const k = norm(path);
  const list = (drafts.get(k) ?? []).filter((m) => m.trim() !== message.trim());
  list.unshift(message.trimEnd());
  drafts.set(k, list.slice(0, 20));
}

function history(path: string): GitMessageEntry[] {
  const d = drafts.get(norm(path)) ?? [];
  const out: GitMessageEntry[] = [];
  const seen = new Set<string>();
  for (const [src, list] of [["draft", d], ["mine", MINE]] as const) {
    for (const m of list) {
      if (!m.trim() || seen.has(m.trim())) continue;
      seen.add(m.trim());
      out.push({ message: m, source: src });
    }
  }
  return out.slice(0, 50);
}

// ---- the commands -----------------------------------------------------------------------------------------------------------------

const saved = new Map<string, string>();
export const mockSaveText = (dest: string, text: string) => (saved.set(dest, text), null);
export const mockReadText = (src: string) => saved.get(src) ?? SAMPLE_PATCH;

export async function mockGitTools(cmd: string, ctx: GitWorkCtx, a: Record<string, unknown>): Promise<unknown> {
  const w = workFor(ctx.path);
  seedShelf(ctx.path);
  switch (cmd) {
    case "git_shelf_list":
      await sleep(30);
      return listOf(ctx.path).map((s) => s.item);
    case "git_shelf_create":
      await sleep(120);
      return shelfCreate(ctx, (a.request as { name: string }).name, (a.request as { files: GitShelfSel[] }).files);
    case "git_shelf_diff":
      await sleep(20);
      return shelfDiff(ctx, a.id as string, a.file as string);
    case "git_shelf_patch": {
      const st = listOf(ctx.path).find((s) => s.item.id === a.id);
      if (!st) throw ZE("这个搁置项已经不存在", "This shelf no longer exists");
      return Object.values(st.data).map((d) => d.patch ?? "").join("");
    }
    case "git_shelf_restore":
      await sleep(120);
      return shelfRestore(ctx, a.id as string, (a.files as string[] | null) ?? null, !!a.keep);
    case "git_shelf_delete": {
      const l = listOf(ctx.path);
      const i = l.findIndex((s) => s.item.id === a.id);
      if (i < 0) throw ZE("这个搁置项已经不存在", "This shelf no longer exists");
      trashOf(ctx.path).unshift(...l.splice(i, 1));
      return null;
    }
    case "git_shelf_undelete": {
      const t = trashOf(ctx.path);
      const i = t.findIndex((s) => s.item.id === a.id);
      if (i < 0) throw ZE("这个搁置项已经不能恢复了", "This shelf can no longer be restored");
      const [s] = t.splice(i, 1);
      listOf(ctx.path).unshift(s);
      return s.item;
    }
    case "git_shelf_rename": {
      const st = listOf(ctx.path).find((s) => s.item.id === a.id);
      if (!st) throw ZE("这个搁置项已经不存在", "This shelf no longer exists");
      if (!String(a.name).trim()) throw ZE("名字不能是空的", "The name can't be empty");
      st.item.name = String(a.name).trim();
      return null;
    }
    case "git_patch_create": {
      await sleep(60);
      const sels = a.files as GitPatchSel[];
      if (!sels.length) throw ZE("没有选中要导出的文件", "No files selected to export");
      const text = sels.map((s) => patchOf(ctx.path, s)).join("");
      return { text, files: sels.length, binary: (text.match(/GIT binary patch/g) ?? []).length } satisfies GitPatchText;
    }
    case "git_patch_commits":
      await sleep(60);
      return commitPatches(ctx, ctx.hooks!, a.hashes as string[]);
    case "git_patch_check":
      await sleep(40);
      return checkText(ctx, a.text as string);
    case "git_patch_apply":
      await sleep(150);
      return applyText(ctx, a.request as { text: string; three_way: boolean; index: boolean; as_commits: boolean });
    case "git_apply_changes": {
      await sleep(80);
      const r = a.request as { rev: string; from: string | null; files: string[]; mode: "pick" | "revert" };
      if (w.op) throw ZE(`正在进行${w.op.kind === "merge" ? "合并" : "变基"}，现在不能${r.mode === "pick" ? "优选" : "还原"}更改：先在页顶的状态条里继续或中止它`, `A ${w.op.kind === "merge" ? "merge" : "rebase"} is in progress, so you can't ${r.mode === "pick" ? "cherry-pick" : "revert"} changes now: continue or abort it from the bar at the top first`);
      const snap = snapBefore(ctx.path, r.files);
      const conflicted: string[] = [];
      const what = r.from && r.from !== r.rev ? `${short(r.from)}..${short(r.rev)}` : short(r.rev);
      r.files.forEach((p, i) => {
        const x = w.files[p] ?? (w.files[p] = { head: null, index: null, wt: "" });
        const mark = r.mode === "pick" ? ZE(`// 优选自 ${what}\n`, `// cherry-picked from ${what}\n`) : ZE(`// 还原了 ${what} 的更改\n`, `// reverted the changes of ${what}\n`);
        if (SCENARIO === "pickconflict" && i === 0) {
          x.wt = ZE(`<<<<<<< 现在的文件\n${x.wt ?? ""}=======\n${mark}>>>>>>> ${short(r.rev)}\n`, `<<<<<<< current file\n${x.wt ?? ""}=======\n${mark}>>>>>>> ${short(r.rev)}\n`);
          x.conflict = true;
          conflicted.push(p);
        } else x.wt = `${x.wt ?? ""}${mark}`;
      });
      const [older, newer] = [`${short(r.from ?? r.rev)}^`, short(r.rev)];
      logGit(ctx.path, `git diff ${r.mode === "pick" ? `${older} ${newer}` : `${newer} ${older}`} -- ${r.files.join(" ")} | git apply --3way`, "", { code: conflicted.length ? 1 : 0 });
      return { status: conflicted.length ? "conflict" : "ok", applied: r.files.length, conflicted, output: conflicted.length ? "Applied patch with conflicts." : "", undo_id: snapCommit(snap), method: conflicted.length ? "3way" : "exact" } satisfies GitChangesOutcome;
    }
    case "git_get_versions": {
      await sleep(80);
      const files = a.files as { file: string; rev_path: string }[];
      const rev = String(a.rev);
      if (rev.includes("zzzz")) throw ZE(`找不到提交 ${rev}`, `Commit ${rev} not found`);
      const snap = snapBefore(ctx.path, files.map((f) => f.file));
      const dirty: string[] = [];
      for (const f of files) {
        if (f.rev_path.includes("missing")) throw ZE(`${rev} 里没有 ${f.rev_path}`, `${f.rev_path} doesn't exist in ${rev}`);
        const x = w.files[f.file] ?? (w.files[f.file] = { head: null, index: null, wt: null });
        if (x.wt !== null && x.wt !== x.head) dirty.push(f.file);
        const base = x.head ?? "";
        x.wt = rev === "HEAD" ? base : ZE(`${base}// ${short(rev)} 里的版本\n`, `${base}// the version in ${short(rev)}\n`);
      }
      logGit(ctx.path, `git cat-file --filters ${short(rev)}:${files[0]?.rev_path}`, "");
      return { restored: files.length, were_dirty: dirty, undo_id: snapCommit(snap) } satisfies GitVersionsOutcome;
    }
    case "git_undo_apply":
      await sleep(40);
      return undo(ctx.path, a.id as string);
    case "git_message_history":
      await sleep(40);
      return history(ctx.path);
    case "git_compare_paths": {
      const paths = a.paths as string[];
      const r = (await mockGitBranch("git_compare_worktree", ctx, ctx.hooks!, { x: a.x })) as GitWorktreeCompare;
      const files: GitFile[] = paths.map((p, i) => r.files.find((f) => f.path === p) ?? { status: "M", path: p, from: null, added: 2 + i, removed: 1 });
      return { files, total_files: files.length, truncated: false } satisfies GitWorktreeCompare;
    }
  }
  throw ZE(`未知的命令：${cmd}`, `Unknown command: ${cmd}`);
}
