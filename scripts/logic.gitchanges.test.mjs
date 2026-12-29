// The change list of the Git page: groups, tree, checkbox model, message history (src/lib/gitchanges.ts). `npm run test:logic`.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absPath, blocksOn, buildList, checkable, defaultChecked, entryTip, fileCheck, filesCheck, fmtBytes, foldableKeys, groupOf, ignorePattern, includedFiles, isStaged, loadHistory, mergeSelection, pushHistory, reconcile, saveHistory, setBlock, setFiles, splitPath, subjectTooLong } from "../src/lib/gitchanges.ts";

const e = (path, kind = "modified", extra = {}) => ({ path, from: null, index: ".", worktree: kind === "untracked" ? "?" : "M", kind, mode_head: "100644", mode_wt: "100644", score: null, ...extra });
const sel0 = { checked: {}, partial: {} };

test("paths split into directory and name, a folder entry keeps its name", () => {
  assert.deepEqual(splitPath("a/b/c.txt"), { dir: "a/b", name: "c.txt" });
  assert.deepEqual(splitPath("c.txt"), { dir: "", name: "c.txt" });
  assert.deepEqual(splitPath("a/b/"), { dir: "a", name: "b" });
});

test("groups: tracked changes, untracked files, ignored ones", () => {
  assert.equal(groupOf(e("a")), "changes");
  assert.equal(groupOf(e("a", "conflicted")), "changes");
  assert.equal(groupOf(e("a", "untracked")), "untracked");
  assert.equal(groupOf(e("a", "ignored")), "ignored");
  assert.equal(defaultChecked(e("a")), true);
  assert.equal(defaultChecked(e("a", "untracked")), false);
  assert.equal(defaultChecked(e("a", "conflicted")), false);
  assert.equal(checkable(e("a", "ignored")), false);
});

test("tree: directories first, chains of single directories are joined, groups in order", () => {
  const rows = buildList([e("README.md"), e("src/views/order/List.vue"), e("src/views/order/Detail.vue"), e("src/main.ts"), e("notes.md", "untracked"), e("docs/a.md", "untracked")], { flat: false, collapsed: new Set() });
  assert.deepEqual(
    rows.map((r) => (r.type === "group" ? `# ${r.label}` : r.type === "dir" ? `${"  ".repeat(r.depth - 1)}${r.label}/` : `${"  ".repeat(r.depth - 1)}${r.entry.path.split("/").pop()}`)),
    ["# 这次提交", "src/", "  views/order/", "    Detail.vue", "    List.vue", "  main.ts", "README.md", "# 未跟踪的文件", "docs/", "  a.md", "notes.md"],
  );
  const held = buildList([e("src/main.ts"), e(".env.local"), e("fight.ts", "conflicted")], { flat: true, collapsed: new Set(), held: new Set([".env.local", "fight.ts", "gone.ts"]) });
  assert.deepEqual(held.map((r) => (r.type === "group" ? `# ${r.label}` : r.entry.path)), ["# 这次提交", "fight.ts", "src/main.ts", "# 先不提交", ".env.local"], "what is held back stands apart, a conflict does not");
  const dir = rows.find((r) => r.type === "dir" && r.label === "views/order");
  assert.equal(dir.files.length, 2);
});

test("tree: a folded group or directory hides what is inside; flat lists by file name", () => {
  const list = [e("src/a.ts"), e("src/b.ts"), e("z/a.ts")];
  const folded = buildList(list, { flat: false, collapsed: new Set(["d:changes:src"]) });
  assert.deepEqual(folded.map((r) => r.type), ["group", "dir", "dir", "file"]);
  assert.equal(folded[1].collapsed, true);
  assert.deepEqual(buildList(list, { flat: false, collapsed: new Set(["g:changes"]) }).map((r) => r.type), ["group"]);
  const flat = buildList(list, { flat: true, collapsed: new Set() });
  assert.deepEqual(flat.filter((r) => r.type === "file").map((r) => r.entry.path), ["src/a.ts", "z/a.ts", "src/b.ts"]);
  assert.ok(flat.every((r) => r.type !== "dir"));
  assert.deepEqual(foldableKeys(list), ["g:changes", "d:changes:src", "d:changes:z"]);
  assert.deepEqual(buildList([], { flat: false, collapsed: new Set() }), []);
});

test("checkbox model: files, groups and directories with their three states", () => {
  const files = [e("a"), e("b"), e("c", "conflicted")];
  let sel = setFiles(sel0, files, true);
  assert.equal(fileCheck("a", sel), "all");
  assert.equal(fileCheck("c", sel), "none", "a conflicted file cannot be included");
  assert.equal(filesCheck(files, sel), "all", "the conflicted one does not count");
  sel = setFiles(sel, [files[0]], false);
  assert.equal(filesCheck(files, sel), "some");
  assert.deepEqual(includedFiles(files, sel).map((x) => x.path), ["b"]);
  assert.equal(filesCheck([], sel), "none");
  assert.equal(filesCheck([e("x", "ignored")], sel), "none");
});

test("blocks: unticking one makes the file half ticked, the last one unticks it, all of them make it whole again", () => {
  const ids = [0, 1, 2];
  let sel = setFiles(sel0, [e("f")], true);
  sel = setBlock(sel, "f", 1, false, ids, "s1");
  assert.equal(fileCheck("f", sel), "some");
  assert.deepEqual([...blocksOn(sel, "f", ids, "s1")], [0, 2]);
  sel = setBlock(sel, "f", 0, false, ids, "s1");
  sel = setBlock(sel, "f", 2, false, ids, "s1");
  assert.equal(fileCheck("f", sel), "none");
  assert.equal(sel.partial.f, undefined);
  // a block of an unticked file: the file is in with that block only
  sel = setBlock(sel, "f", 2, true, ids, "s1");
  assert.equal(fileCheck("f", sel), "some");
  assert.deepEqual([...blocksOn(sel, "f", ids, "s1")], [2]);
  sel = setBlock(sel, "f", 0, true, ids, "s1");
  sel = setBlock(sel, "f", 1, true, ids, "s1");
  assert.equal(fileCheck("f", sel), "all");
  assert.equal(sel.partial.f, undefined);
  // a selection made on another diff of the file does not count
  sel = setBlock(setFiles(sel0, [e("g")], true), "g", 0, false, ids, "old");
  assert.deepEqual([...blocksOn(sel, "g", ids, "new")], ids);
});

test("reconcile: new tracked files are ticked, the user's choices and partial selections stay, vanished files are forgotten", () => {
  const a = e("a");
  const b = e("b");
  const u = e("u", "untracked");
  let r = reconcile(sel0, new Set(), [a, b, u]);
  assert.deepEqual(r.sel.checked, { a: true, b: true, u: false });
  let sel = setFiles(r.sel, [b], false);
  sel = setFiles(sel, [u], true);
  sel = setBlock(sel, "a", 0, false, [0, 1], "s");
  r = reconcile(sel, r.seen, [a, b, u, e("c")]);
  assert.deepEqual(r.sel.checked, { a: true, b: false, u: true, c: true });
  assert.deepEqual(r.sel.partial.a.on, [1]);
  r = reconcile(r.sel, r.seen, [a]);
  assert.deepEqual(Object.keys(r.sel.checked), ["a"]);
  // a file that came back after it had gone is new again
  r = reconcile(r.sel, r.seen, [a, b]);
  assert.equal(r.sel.checked.b, true);
});

test("tooltips explain staged-and-changed files, renames and conflicts", () => {
  assert.match(entryTip(e("a", "modified", { index: "M", worktree: "M" })), /已暂存，工作区里又有更改/);
  assert.match(entryTip(e("a", "modified", { index: "M", worktree: "." })), /已暂存$/);
  assert.match(entryTip(e("n", "renamed", { from: "o", index: "R", score: 87 })), /o → n\n重命名（相似度 87%）/);
  assert.match(entryTip(e("c", "conflicted", { index: "U", worktree: "U" })), /有冲突/);
});

test("message: a long subject is noticed, history keeps 20 distinct messages, newest first", () => {
  assert.equal(subjectTooLong("x".repeat(72)), false);
  assert.equal(subjectTooLong("x".repeat(73)), true);
  assert.equal(subjectTooLong(`short\n${"x".repeat(100)}`), false);
  assert.equal(subjectTooLong("中".repeat(72)), false);
  let h = [];
  for (let i = 0; i < 25; i++) h = pushHistory(h, `m${i}`);
  assert.equal(h.length, 20);
  assert.equal(h[0], "m24");
  h = pushHistory(h, "m10");
  assert.equal(h[0], "m10");
  assert.equal(h.filter((x) => x === "m10").length, 1);
  assert.deepEqual(pushHistory(["a"], "   "), ["a"]);
  const store = new Map();
  const st = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  saveHistory(st, h);
  assert.deepEqual(loadHistory(st), h);
  assert.deepEqual(loadHistory(null), []);
  assert.deepEqual(loadHistory({ getItem: () => "{broken" }), []);
});

test("sizes", () => {
  assert.equal(fmtBytes(12), "12 B");
  assert.equal(fmtBytes(2048), "2.0 KB");
  assert.equal(fmtBytes(5 * 1024 * 1024), "5.0 MB");
});

test("absolute paths use the separators of the system", () => {
  assert.equal(absPath("C:\\code\\web", "src/a b.ts"), "C:\\code\\web\\src\\a b.ts");
  assert.equal(absPath("C:/code/web/", "src/a.ts"), "C:\\code\\web\\src\\a.ts", "a root as git writes it");
  assert.equal(absPath("\\\\srv\\share\\web", "a.ts"), "\\\\srv\\share\\web\\a.ts");
  assert.equal(absPath("/Users/x/web", "src/a.ts"), "/Users/x/web/src/a.ts");
  assert.equal(absPath("/Users/x/web/", "vendor/lib/"), "/Users/x/web/vendor/lib", "a folder");
  assert.equal(absPath("/Users/x/web", "odd\\name.ts"), "/Users/x/web/odd\\name.ts", "a backslash is a letter there");
});

test("the rule for .gitignore means the file and nothing else, for git itself", () => {
  const dir = mkdtempSync(join(tmpdir(), "kovra-ignore-"));
  try {
    execFileSync("git", ["init", "-q", dir]);
    // (git is asked about names only: files like these cannot be made on every system)
    const ignores = (rule, names) => {
      writeFileSync(join(dir, ".gitignore"), `${rule}\n`);
      let out = "";
      try {
        out = execFileSync("git", ["-C", dir, "check-ignore", "--no-index", "-z", "--stdin"], { input: names.map((n) => `${n}\0`).join(""), encoding: "utf8" });
      } catch (e) {
        if (e.status !== 1) throw e; // 1: none of them is ignored
      }
      return out.split("\0").filter(Boolean);
    };
    const cases = [
      ["pages/[id].tsx", "pages/i.tsx", "sub/pages/[id].tsx"],
      ["app/[...slug]/page.tsx", "app/./page.tsx", "app/s/page.tsx"],
      ["a*b.txt", "axb.txt", "ab.txt"],
      ["what?.md", "whats.md"],
      ["!important", "important"],
      ["#notes#", "notes"],
      ["ends with space ", "ends with space"],
      ["two spaces  ", "two spaces", "two spaces "],
      [" starts with one", "starts with one"],
      ["plain/file.ts", "file.ts", "other/plain/file.ts"],
      ["[a", "a"],
      ["a]b", "ab"],
      ["名字 [1].txt", "名字 1.txt"],
    ];
    // (a path with a backslash means a folder on Windows)
    if (process.platform !== "win32") cases.push(["back\\slash.txt", "backslash.txt"], ["back\\*x ", "back*x ", "back\\yx "], ["ends\\", "ends"]);
    for (const [name, ...others] of cases) assert.deepEqual(ignores(ignorePattern(e(name, "untracked")), [name, ...others]), [name], `${JSON.stringify(name)} → ${ignorePattern(e(name))}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("while a merge is in progress the ticks show what git commits: the whole index", () => {
  const staged = e("merged.ts", "modified", { index: "M", worktree: "." });
  const both = e("both.ts", "modified", { index: "M", worktree: "M" });
  const local = e("local.ts");
  const some = e("some.ts");
  const fresh = e("new.ts", "untracked", { index: "?" });
  const open = e("open.ts", "conflicted", { index: "U", worktree: "U" });
  const list = [staged, both, local, some, fresh, open];
  assert.deepEqual(list.map(isStaged), [true, true, false, false, false, false]);
  const sel = {
    checked: { "merged.ts": false, "both.ts": true, "local.ts": true, "some.ts": true, "new.ts": false },
    partial: { "both.ts": { sig: "s", on: [0], total: 3 }, "some.ts": { sig: "s", on: [1], total: 2 } },
  };
  const m = mergeSelection(sel, list);
  assert.deepEqual(includedFiles(list, m).map((x) => x.path), ["merged.ts", "both.ts", "local.ts"], "staged files are in whatever their tick says, a file with single blocks ticked is not");
  assert.deepEqual(m.partial, {}, "no single blocks");
  assert.equal(sel.checked["merged.ts"], false, "the ticks themselves are left for later");
});
