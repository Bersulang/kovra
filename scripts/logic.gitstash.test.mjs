// Texts of the stash tab and the conflict list (src/lib/gitstash.ts). `npm run test:logic`.
import test from "node:test";
import assert from "node:assert/strict";
import { filesSummary, groupFiles, sideNames, smartLabel, stashConflictText, stashNote } from "../src/lib/gitstash.ts";

const f = (group, path) => ({ group, path, status: "M", from: null, added: 1, removed: 0 });

test("smart stashes say which operation left them", () => {
  assert.equal(smartLabel({ smart: true, message: "Kovra 智能签出 a → b" }), "智能签出");
  assert.equal(smartLabel({ smart: true, message: "Kovra 更新项目 main" }), "更新项目");
  assert.equal(smartLabel({ smart: false, message: "x" }), null);
});

test("files are grouped tracked, staged, untracked and empty groups vanish", () => {
  const g = groupFiles([f("untracked", "u"), f("tracked", "a"), f("index", "a")]);
  assert.deepEqual(g.map((x) => x.group), ["tracked", "index", "untracked"]);
  assert.deepEqual(groupFiles([f("tracked", "a")]).map((x) => x.group), ["tracked"]);
  assert.equal(filesSummary([f("tracked", "a"), f("index", "a"), f("untracked", "u")]), "2 个文件（1 个已跟踪、1 个暂存、1 个未跟踪）");
  assert.equal(filesSummary([f("tracked", "a")]), "1 个文件");
});

test("the names of the two sides follow the operation", () => {
  assert.deepEqual(sideNames("merge", { target: "feature/x", branch: "main", applying: null }, "main"), { ours: "main", theirs: "feature/x", note: null });
  const r = sideNames("rebase", { target: "develop", branch: "feature", applying: "abc1234 fix" }, "feature");
  assert.equal(r.ours, "develop");
  assert.equal(r.theirs, "abc1234 fix");
  assert.match(r.note, /反过来/);
  assert.equal(sideNames("cherry-pick", { target: "abc", branch: "main", applying: "abc fix" }, "main").theirs, "abc fix");
  assert.equal(sideNames("revert", { target: "abc", branch: "main", applying: null }, "main").theirs, "还原 abc");
  assert.equal(sideNames("am", { target: null, branch: "main", applying: "fix paging" }, "main").theirs, "fix paging");
  assert.equal(sideNames("am", null, "main").theirs, "要应用的补丁");
  assert.deepEqual(sideNames(null, null, "main"), { ours: "main", theirs: "储藏", note: null });
});

test("conflicts left by a stash say the stash stays", () => {
  assert.match(stashConflictText(2), /2 个文件有冲突.*应用储藏.*储藏仍然保留/);
  assert.match(stashConflictText(0), /可以在「储藏」标签里删除/);
});

test("local changes that an operation set aside: back, kept for whatever reason, or waiting", () => {
  const sha = "1a2b3c4d5e6f";
  const back = "；本地更改已先储藏、完成后恢复";
  assert.equal(stashNote({}, back), "");
  assert.equal(stashNote({ stashed: true, stash_kept: false, stash_conflict: false }, back), back);
  // never "they are back" when they are not, and always which stash has them
  const kept = stashNote({ stashed: true, stash_kept: true, stash_sha: sha }, back);
  assert.match(kept, /没有放回工作区.*储藏 1a2b3c4/);
  const conflict = stashNote({ stashed: true, stash_kept: true, stash_conflict: true, stash_sha: sha }, back);
  assert.match(conflict, /恢复时有冲突：储藏保留着（储藏 1a2b3c4）/);
  const waits = stashNote({ stashed: true, stash_kept: true, stash_sha: sha }, back, true);
  assert.match(waits, /储藏 1a2b3c4里，结束后可以恢复/);
  for (const x of [kept, conflict, waits]) assert.ok(!x.includes("完成后恢复"), x);
  assert.match(stashNote({ stash_kept: true, stash_sha: null }, back), /储藏列表/);
  // a rebase that holds them itself: they are in no stash yet
  assert.match(stashNote({ stashed: true, stash_kept: false }, back, true), /由 git 收着.*自动放回/);
});
