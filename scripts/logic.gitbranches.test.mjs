// Logic of the branch popup and the branch operations (src/lib/gitbranches.ts): rows, search, stars, submenus, remembered choices, texts.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRows,
  commitTip,
  compareTitle,
  depsText,
  fetchText,
  fileList,
  highlight,
  installCommand,
  isProtected,
  loadFolded,
  loadMethod,
  loadStars,
  matches,
  pushLine,
  relTime,
  repoKey,
  saveFolded,
  saveMethod,
  saveStars,
  starKeyOf,
  stateText,
  submenuFor,
  updateText,
} from "../src/lib/gitbranches.ts";

const local = (name, o = {}) => ({ name, sha: "a".repeat(40), upstream: null, ahead: 0, behind: 0, gone: false, current: false, used_in: null, subject: "s", author: "a", time: 1000, ...o });
const remote = (name, o = {}) => ({ name, remote: name.split("/")[0], short: name.split("/").slice(1).join("/"), sha: "b".repeat(40), subject: "s", author: "a", time: 1000, local: null, ...o });
const info = (o = {}) => ({
  current: "dev",
  detached: false,
  head: "abc1234",
  head_subject: "x",
  recent: ["main", "feature/a"],
  local: [local("dev", { current: true }), local("main"), local("feature/a"), local("feature/b"), local("fix/x"), local("solo")],
  remote: [remote("origin/main", { local: "main" }), remote("origin/feature/c"), remote("origin/release/1")],
  remotes: ["origin"],
  ...o,
});
const opts = (o = {}) => ({ query: "", stars: new Set(["local:main"]), collapsed: new Set(), ...o });
const labels = (rows) => rows.map((r) => (r.kind === "branch" ? `${" ".repeat(r.depth)}${r.starred ? "*" : ""}${r.label}` : r.kind === "empty" ? `(${r.text})` : `${r.kind}:${r.label}`));

test("matches: every word, any order, case ignored", () => {
  assert.ok(matches("Feature/682-Login", "login 682"));
  assert.ok(matches("feature/x", ""));
  assert.ok(!matches("feature/x", "feature y"));
  assert.ok(matches("origin/main", "ORIGIN"));
});

test("highlight cuts a name into runs and flags the matching ones", () => {
  assert.deepEqual(highlight("feature/login", ""), [{ text: "feature/login", hit: false }]);
  assert.deepEqual(highlight("feature/login", "log"), [{ text: "feature/", hit: false }, { text: "log", hit: true }, { text: "in", hit: false }]);
  assert.deepEqual(highlight("aXa", "a x"), [{ text: "aXa", hit: true }]);
  assert.deepEqual(highlight("abcabc", "bc").map((r) => r.hit), [false, true, false, true]);
});

test("rows: recent, local with stars first and folders by prefix, remote per remote", () => {
  const rows = buildRows(info(), opts());
  assert.deepEqual(labels(rows), [
    "group:最近",
    " *main",
    " feature/a",
    "group:本地",
    " *main",
    " dev",
    "folder:feature/",
    "  a",
    "  b",
    "folder:fix/",
    "  x",
    " solo",
    "group:远程",
    "group:origin",
    "  main",
    "folder:feature/",
    "   c",
    "folder:release/",
    "   1",
  ]);
  const g = rows.filter((r) => r.kind === "group");
  assert.deepEqual(g.map((r) => [r.key, r.count, r.open]), [["recent", 2, true], ["local", 6, true], ["remote", 3, true], ["remote:origin", 3, true]]);
  const folder = rows.find((r) => r.kind === "folder" && r.key === "local/feature");
  assert.equal(folder.count, 2);
  assert.equal(rows.find((r) => r.kind === "branch" && r.key === "local:feature/b").label, "b");
});

test("rows: folding hides what is inside; a search ignores the folds and shows every branch once", () => {
  const rows = buildRows(info(), opts({ collapsed: new Set(["local/feature", "remote"]) }));
  const l = labels(rows);
  assert.ok(!l.includes("  a") && l.includes("folder:feature/") && !l.includes("group:origin"));
  assert.equal(rows.find((r) => r.kind === "folder" && r.key === "local/feature").open, false);
  assert.equal(rows.find((r) => r.kind === "group" && r.key === "remote").open, false);
  const found = buildRows(info(), opts({ query: "feature", collapsed: new Set(["local/feature", "local"]) }));
  assert.deepEqual(labels(found), ["group:本地", "folder:feature/", "  a", "  b", "group:远程", "group:origin", "folder:feature/", "   c"]);
  assert.ok(found.every((r) => r.kind !== "group" || r.open), "groups are open while searching");
  // the recent group is left out of a search: a branch is listed once
  assert.equal(found.filter((r) => r.kind === "branch" && r.entry.b.name === "feature/a").length, 1);
});

test("rows: no hit says so; stars of remote branches are by their full name", () => {
  assert.deepEqual(labels(buildRows(info(), opts({ query: "zzz" }))), ["(没有匹配的分支)"]);
  assert.deepEqual(labels(buildRows(info({ remote: [] }), opts({ query: "zzz" }))), ["(没有匹配的分支)"]);
  const rows = buildRows(info(), opts({ stars: new Set(["remote:origin/release/1"]) }));
  const r = rows.find((x) => x.kind === "branch" && x.entry.kind === "remote" && x.entry.b.name === "origin/release/1");
  assert.equal(r.starred, true);
  assert.equal(r.label, "release/1", "a starred branch is pinned above the folders of its group, with its whole name");
  assert.equal(starKeyOf(r.entry), "remote:origin/release/1");
  // an empty list of remotes is built from the branches
  assert.ok(labels(buildRows(info({ remotes: [] }), opts())).includes("group:origin"));
});

test("rows: a recent branch that no longer exists is not listed", () => {
  const rows = buildRows(info({ recent: ["gone", "main", "feature/b"] }), opts());
  assert.deepEqual(rows.filter((r) => r.kind === "branch" && r.recent).map((r) => r.entry.b.name), ["main", "feature/b"]);
  assert.deepEqual(labels(buildRows(info({ recent: [] }), opts())).slice(0, 1), ["group:本地"], "no recent branches, no group");
});

const ctx = { cur: "dev", detached: false };
const ids = (items) => items.filter((i) => !i.separator).map((i) => i.id);

test("submenu of a local branch, the current one and a remote one", () => {
  assert.deepEqual(ids(submenuFor({ kind: "local", b: local("main") }, ctx)), ["checkout", "newFrom", "checkoutRebase", "compare", "diffWorktree", "rebaseOnto", "merge", "mergeDialog", "rebaseDialog", "update", "push", "rename", "delete"]);
  assert.deepEqual(ids(submenuFor({ kind: "local", b: local("dev", { current: true }) }, ctx)), ["newFrom", "update", "push", "rename", "rebaseDialog"]);
  assert.deepEqual(ids(submenuFor({ kind: "remote", b: remote("origin/x") }, ctx)), ["checkout", "newFrom", "compare", "diffWorktree", "rebaseOnto", "merge", "mergeDialog", "rebaseDialog", "deleteRemote"]);
  const items = submenuFor({ kind: "local", b: local("main") }, ctx);
  const by = (id) => items.find((i) => i.id === id);
  assert.equal(by("newFrom").label, "基于 'main' 新建分支…");
  assert.equal(by("checkoutRebase").label, "签出并变基到 'dev'");
  assert.equal(by("compare").label, "与 'dev' 比较");
  assert.equal(by("rebaseOnto").label, "将 'dev' 变基到 'main'");
  assert.equal(by("merge").label, "将 'main' 合并到 'dev'");
  assert.equal(by("delete").danger, true);
  assert.equal(submenuFor({ kind: "remote", b: remote("origin/x") }, ctx).find((i) => i.id === "deleteRemote").danger, true);
});

test("submenu: what is greyed out says why", () => {
  const used = submenuFor({ kind: "local", b: local("x", { used_in: { label: "web_682", path: "C:/w" } }) }, ctx);
  for (const id of ["checkout", "checkoutRebase", "delete"]) {
    const i = used.find((m) => m.id === id);
    assert.equal(i.disabled, true, id);
    assert.match(i.why, /web_682/);
  }
  assert.ok(!used.find((m) => m.id === "merge").disabled, "merging a branch of another worktree is fine");
  const detached = submenuFor({ kind: "local", b: local("x") }, { cur: "abc1234", detached: true });
  assert.equal(detached.find((m) => m.id === "merge").disabled, true);
  assert.equal(detached.find((m) => m.id === "rebaseOnto").disabled, true);
  assert.match(detached.find((m) => m.id === "merge").why, /detached HEAD/);
  assert.equal(detached.find((m) => m.id === "merge").label, "将 'x' 合并到 'abc1234'");
  assert.ok(!detached.find((m) => m.id === "compare").disabled);
  const noUp = submenuFor({ kind: "local", b: local("x") }, ctx).find((m) => m.id === "update");
  assert.equal(noUp.disabled, true);
  assert.match(noUp.why, /还没有上游/);
  const gone = submenuFor({ kind: "local", b: local("x", { upstream: "origin/x", gone: true }) }, ctx).find((m) => m.id === "update");
  assert.match(gone.why, /已经被删除/);
  assert.ok(!submenuFor({ kind: "local", b: local("x", { upstream: "origin/x" }) }, ctx).find((m) => m.id === "update").disabled);
  assert.equal(submenuFor({ kind: "local", b: local("dev", { current: true }) }, ctx).find((m) => m.id === "update").disabled, true);
});

function memory() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
}

test("stars: main, master and develop at first, then what was saved", () => {
  const s = memory();
  const key = repoKey("p", "web");
  assert.deepEqual([...loadStars(s, key)].sort(), ["local:develop", "local:main", "local:master"]);
  saveStars(s, key, new Set(["local:x", "remote:origin/y"]));
  assert.deepEqual([...loadStars(s, key)].sort(), ["local:x", "remote:origin/y"]);
  saveStars(s, key, new Set());
  assert.equal(loadStars(s, key).size, 0, "everything unstarred stays unstarred (it is not the default again)");
  assert.deepEqual([...loadStars(s, repoKey("p", "api"))].sort(), ["local:develop", "local:main", "local:master"], "per repository");
  s.setItem(`kovra.git.stars.${key}`, "not json");
  assert.equal(loadStars(s, key).size, 3, "garbage falls back to the default");
  assert.equal(loadStars(null, key).size, 3);
  assert.doesNotThrow(() => saveStars({ getItem: () => null, setItem: () => { throw new Error("full"); } }, key, new Set()));
});

test("folded groups and the update method are remembered", () => {
  const s = memory();
  assert.equal(loadFolded(s).size, 0);
  saveFolded(s, new Set(["local/feature", "remote"]));
  assert.deepEqual([...loadFolded(s)].sort(), ["local/feature", "remote"]);
  assert.equal(loadMethod(s, "k"), null);
  saveMethod(s, "k", "rebase");
  assert.equal(loadMethod(s, "k"), "rebase");
  saveMethod(s, "k", "merge");
  assert.equal(loadMethod(s, "k"), "merge");
  saveMethod(s, "k", null);
  assert.equal(loadMethod(s, "k"), null, "back to asking every time");
  s.setItem("kovra.git.update.k", "ff");
  assert.equal(loadMethod(s, "k"), null, "only merge and rebase are remembered");
  assert.equal(loadMethod(null, "k"), null);
});

test("texts: fetch, update, dependencies, state", () => {
  assert.equal(fetchText(null), "已获取");
  assert.equal(fetchText({ new: 0, updated: 0, deleted: 0 }), "已获取，没有新的内容");
  assert.equal(fetchText({ new: 1, updated: 2, deleted: 3 }), "已获取：新增 1 个、更新 2 个、删除 3 个远程分支");
  assert.equal(fetchText({ new: 0, updated: 2, deleted: 0 }), "已获取：更新 2 个远程分支");
  const o = { sync: { ok: true }, method: "merge", stashed: false, stash_conflict: false, conflicts: false, stash_kept: false, commits: 3, files: 5, up_to_date: false };
  assert.equal(updateText(o), "更新了 3 个提交、5 个文件");
  assert.match(updateText({ ...o, stashed: true }), /先储藏、更新后恢复/);
  assert.match(updateText({ ...o, stashed: true, stash_conflict: true }), /恢复时有冲突，储藏保留着/);
  assert.equal(updateText({ ...o, commits: 0, files: 0, up_to_date: true }), "已经是最新");
  assert.match(updateText({ ...o, conflicts: true, method: "rebase", sync: { ok: false } }), /冲突（变基）/);
  assert.equal(updateText({ ...o, sync: { ok: false } }), "更新失败");
  const deps = [{ service: "web/ui", files: ["apps/web/package.json", "pnpm-lock.yaml", "packages/x/package.json"], install: "pnpm install" }, { service: "api/svc", files: ["requirements.txt"], install: null }];
  assert.equal(depsText(deps), "依赖文件变了：web/ui（package.json、pnpm-lock.yaml）、api/svc（requirements.txt）。Kovra 只在缺少依赖时自动安装，这次可能需要手动安装");
  assert.equal(installCommand(deps), "pnpm install");
  assert.equal(installCommand([deps[1]]), null);
  assert.equal(stateText({ kind: "merge", target: "feature/x", branch: "main", step: 0, total: 0 }, 2), "正在合并 'feature/x' 到 'main' · 2 个文件有冲突");
  assert.equal(stateText({ kind: "rebase", target: "develop", branch: "x", step: 2, total: 4 }, 0), "正在变基到 'develop'，第 2 / 4 个提交 · 冲突已解决");
  assert.equal(stateText({ kind: "rebase", target: null, branch: null, step: 0, total: 0 }, 1), "正在变基 · 1 个文件有冲突");
  assert.equal(stateText({ kind: "cherry-pick", target: "abc1234", branch: "x", step: 0, total: 0 }, 1), "正在优选 abc1234 · 1 个文件有冲突");
  assert.equal(compareTitle("develop", "main"), "develop ↔ main");
  assert.equal(pushLine("a", "origin", "b"), "a → origin : b");
});

test("file lists are cut with 「还有 N 个」; protected branches; relative times; the hover text", () => {
  assert.deepEqual(fileList(["a", "b", "c"], 2), { shown: ["a", "b"], more: 1 });
  assert.deepEqual(fileList(Array.from({ length: 8 }, (_, i) => String(i))), { shown: Array.from({ length: 8 }, (_, i) => String(i)), more: 0 });
  assert.equal(fileList(Array.from({ length: 11 }, (_, i) => String(i))).more, 3);
  assert.ok(isProtected("main") && isProtected("master") && isProtected("develop") && !isProtected("feature/main"));
  const now = 1_000_000 * 1000;
  assert.equal(relTime(1_000_000 - 5, now), "刚刚");
  assert.equal(relTime(1_000_000 - 300, now), "5 分钟前");
  assert.equal(relTime(1_000_000 - 3 * 3600, now), "3 小时前");
  assert.equal(relTime(1_000_000 - 2 * 86400, now), "2 天前");
  assert.equal(relTime(1_000_000 - 90 * 86400, now), "3 个月前");
  assert.equal(relTime(1_000_000 - 800 * 86400, now), "2 年前");
  assert.equal(relTime(1_000_000 + 50, now), "刚刚");
  assert.equal(commitTip({ kind: "local", b: local("x", { sha: "1234567890", subject: "fix: y", author: "Li", time: 1_000_000 - 7200 }) }, now), "1234567 fix: y · Li · 2 小时前");
});
