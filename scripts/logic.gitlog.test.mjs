// Logic of the log's actions (src/lib/gitlog.ts): selection, the context menu and its reasons, filters, highlight, reset, texts.
import assert from "node:assert/strict";
import test from "node:test";
import {
  authorSummary,
  branchSummary,
  clickSel,
  customRangeError,
  dateSummary,
  effectiveFilter,
  emptyFilter,
  filterKey,
  filterRequest,
  highlightFlags,
  isFiltered,
  keepSel,
  linearRange,
  loadFilter,
  menuModel,
  moveSel,
  NO_SEL,
  pathSummary,
  pickDoneText,
  pickStopText,
  pruneBranches,
  resetHardWarning,
  resetPushedWarning,
  resetSummary,
  resetUndo,
  rewordDoneText,
  saveFilter,
  selectedCommits,
  subjectTooLong,
  tabTitle,
  toggleIn,
} from "../src/lib/gitlog.ts";

const order = ["h0", "h1", "h2", "h3", "h4", "h5"]; // newest first

test("selection: click, Ctrl+click, Shift+click and the keyboard", () => {
  let s = clickSel(NO_SEL, order, "h2", {});
  assert.deepEqual(s, { anchor: "h2", cursor: "h2", picks: ["h2"] });
  s = clickSel(s, order, "h4", { shift: true });
  assert.deepEqual(s.picks, ["h2", "h3", "h4"], "Shift: from the anchor to the click");
  assert.equal(s.anchor, "h2");
  s = clickSel(s, order, "h0", { shift: true });
  assert.deepEqual(s.picks, ["h0", "h1", "h2"], "Shift again: the range from the same anchor, the other way");
  s = clickSel(s, order, "h5", { ctrl: true });
  assert.deepEqual(s.picks, ["h0", "h1", "h2", "h5"], "Ctrl adds, in the order of the log");
  s = clickSel(s, order, "h1", { ctrl: true });
  assert.deepEqual(s.picks, ["h0", "h2", "h5"], "Ctrl on a selected one takes it out");
  s = clickSel(s, order, "h3", {});
  assert.deepEqual(s.picks, ["h3"], "a plain click selects just it");
  s = clickSel({ anchor: "h1", cursor: "h1", picks: ["h1", "h5"] }, order, "h3", { shift: true, ctrl: true });
  assert.deepEqual(s.picks, ["h1", "h2", "h3", "h5"], "Ctrl+Shift adds the range");
  // the keyboard
  s = moveSel(NO_SEL, order, "h0", false);
  assert.deepEqual(s.picks, ["h0"]);
  s = moveSel(s, order, "h1", true);
  s = moveSel(s, order, "h2", true);
  assert.deepEqual(s.picks, ["h0", "h1", "h2"], "Shift+down extends");
  s = moveSel(s, order, "h1", true);
  assert.deepEqual(s.picks, ["h0", "h1"], "Shift+up shrinks again");
  s = moveSel(s, order, "h4", false);
  assert.deepEqual(s, { anchor: "h4", cursor: "h4", picks: ["h4"] });
  // a hash that is not in the list: just it
  assert.deepEqual(clickSel({ anchor: "gone", cursor: "gone", picks: ["gone"] }, order, "h2", { shift: true }).picks, ["h2"]);
});

test("selection: the commits of the selection, and what is left after a reload", () => {
  const commits = order.map((h) => ({ hash: h, parents: [], author: "a", email: "a@x", time: 1, subject: h }));
  assert.deepEqual(selectedCommits(commits, { anchor: "h3", cursor: "h1", picks: ["h1", "h3", "gone"] }).map((c) => c.hash), ["h1", "h3"]);
  const kept = keepSel({ anchor: "h1", cursor: "h3", picks: ["h1", "h3"] }, ["h0", "h3", "h9"]);
  assert.deepEqual(kept, { anchor: "h3", cursor: "h3", picks: ["h3"] });
  assert.deepEqual(keepSel({ anchor: "h1", cursor: "h1", picks: ["h1"] }, ["h9"]), NO_SEL);
});

test("linearRange: only commits that follow each other on one line", () => {
  const c = (hash, ...parents) => ({ hash, parents });
  assert.deepEqual(linearRange([c("c", "b"), c("b", "a"), c("a", "root")]), { oldest: "a", newest: "c", root: false });
  assert.deepEqual(linearRange([c("b", "a"), c("a")]), { oldest: "a", newest: "b", root: true });
  assert.equal(linearRange([c("c", "b"), c("a", "root")]), null, "a gap");
  assert.equal(linearRange([c("m", "b", "x"), c("b", "a")]), null, "a merge");
  assert.equal(linearRange([c("c", "x"), c("b", "a")]), null, "not parent and child");
  assert.equal(linearRange([c("c", "b")]), null, "one commit is no range");
});

const commit = (hash, o = {}) => ({ hash, parents: ["p"], author: "a", email: "a@x", time: 1, subject: "s", ...o });
const fact = (hash, o = {}) => ({ hash, merge: false, root: false, on_head: true, pushed: false, applied: true, merge_above: false, above: 0, ...o });
const facts = (items, o = {}) => ({ head: "h0", branch: "main", detached: false, upstream: "origin/main", operation: null, dirty: false, items, ...o });
const byId = (m) => Object.fromEntries(m.map((e) => [e.id, e]));

test("menu: a commit of the branch, not pushed: everything is there", () => {
  const m = byId(menuModel({ commits: [commit("h0")], facts: facts([fact("h0")]), cur: "main" }));
  assert.deepEqual(Object.keys(m), ["copy-hash", "copy-short", "copy-subject", "checkout", "new-branch", "new-tag", "cherry-pick", "revert", "reset", "undo", "reword", "rebase", "drop-commits", "push-upto", "make-patch", "compare-local", "open-diff"]);
  for (const id of ["checkout", "new-branch", "new-tag", "revert", "reset", "undo", "reword", "rebase", "push-upto", "compare-local", "open-diff"]) assert.ok(!m[id].disabled, `${id} is enabled`);
  assert.equal(m["reset"].label, "将 'main' 重置到此处…");
  assert.ok(m["reset"].danger);
  assert.ok(m["cherry-pick"].disabled && /已经在当前分支上/.test(m["cherry-pick"].why), "it is on the branch: nothing to pick");
  assert.deepEqual(menuModel({ commits: [commit("h0")], facts: facts([fact("h0")]), cur: "main" }).map((e) => e.group), [0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3, 3, 3, 4, 4, 4], "five groups");
});

test("menu: a commit of another branch can be picked, not reworded or undone", () => {
  const m = byId(menuModel({ commits: [commit("x1")], facts: facts([fact("x1", { on_head: false, applied: false })]), cur: "main" }));
  assert.ok(!m["cherry-pick"].disabled);
  assert.ok(m["undo"].disabled && /最新/.test(m["undo"].why));
  assert.ok(m["reword"].disabled && /不在当前分支/.test(m["reword"].why));
  assert.ok(m["push-upto"].disabled && /当前分支上/.test(m["push-upto"].why));
  assert.ok(!m["revert"].disabled && !m["checkout"].disabled);
});

test("menu: why undo, reword and push are grey", () => {
  const one = (f, o = {}) => byId(menuModel({ commits: [commit("h0", o.c)], facts: facts([fact("h0", f)], o.facts), cur: "main" }));
  assert.match(one({ pushed: true })["undo"].why, /已经推送/);
  assert.match(one({ pushed: true })["reword"].why, /已经推送/);
  assert.match(one({ pushed: true })["push-upto"].why, /已经推送/);
  assert.match(one({ merge: true }, { c: { parents: ["a", "b"] } })["undo"].why, /合并提交/);
  assert.ok(!one({ merge: true }, { c: { parents: ["a", "b"] } })["reword"].disabled, "the latest merge commit can be reworded");
  assert.match(one({ root: true })["undo"].why, /第一个提交/);
  const old = (f) => byId(menuModel({ commits: [commit("h3")], facts: facts([fact("h3", f)]), cur: "main" }));
  assert.match(old({})["undo"].why, /最新/);
  assert.ok(!old({})["reword"].disabled, "an older commit with nothing in the way can be reworded");
  assert.match(old({ merge_above: true })["reword"].why, /合并提交/);
  assert.ok(!old({})["rebase"].disabled && !old({ pushed: true })["rebase"].disabled, "a rebase may start at a pushed commit (the dialog warns)");
  assert.match(old({ merge_above: true })["rebase"].why, /合并提交/);
  assert.match(old({ merge: true })["rebase"].why, /合并提交/);
  assert.match(old({ on_head: false })["rebase"].why, /不在当前分支/);
  assert.match(old({ merge: true })["reword"].why, /合并提交/);
  assert.match(one({}, { facts: { detached: true } })["push-upto"].why, /detached/);
});

test("menu: an operation in progress greys the writes", () => {
  const m = byId(menuModel({ commits: [commit("h0")], facts: facts([fact("h0", { applied: false })], { operation: "rebase" }), cur: "main" }));
  for (const id of ["cherry-pick", "revert", "reset", "undo", "reword", "rebase"]) assert.ok(m[id].disabled && /正在进行变基/.test(m[id].why), `${id} waits for the rebase`);
  assert.ok(!m["checkout"].disabled && !m["new-tag"].disabled && !m["compare-local"].disabled, "reading and tagging go on");
  assert.match(byId(menuModel({ commits: [commit("h0")], facts: facts([], { operation: "revert" }), cur: "main" }))["reset"].why, /还原/);
});

test("menu: several commits keep what works for several and say why the rest does not", () => {
  const cs = [commit("c3"), commit("c2"), commit("c1")];
  const fs = facts(cs.map((c) => fact(c.hash, { on_head: false, applied: false })));
  const m = byId(menuModel({ commits: cs, facts: fs, cur: "main" }));
  assert.equal(m["cherry-pick"].label, "优选 3 个提交");
  assert.equal(m["revert"].label, "还原 3 个提交");
  assert.ok(!m["cherry-pick"].disabled && !m["revert"].disabled);
  for (const id of ["checkout", "new-branch", "new-tag", "reset", "undo", "reword", "rebase", "push-upto", "compare-local", "open-diff"]) assert.ok(m[id].disabled && /单个提交/.test(m[id].why) && /3 个/.test(m[id].why), `${id}: one commit only`);
  assert.ok(m["compare-two"].disabled && /两个提交/.test(m["compare-two"].why), "three: not comparable");
  assert.equal(m["copy-hash"].label, "复制哈希（每行一个）");
  const two = byId(menuModel({ commits: cs.slice(0, 2), facts: facts(cs.slice(0, 2).map((c) => fact(c.hash, { on_head: false, applied: false }))), cur: "main" }));
  assert.ok(!two["compare-two"].disabled, "exactly two: 比较这两个提交");
  assert.ok(!byId(menuModel({ commits: [cs[0]], facts: fs, cur: "main" }))["compare-two"], "one commit: no such item");
  // one of them applied already, one a merge
  const some = byId(menuModel({ commits: cs, facts: facts([fact("c3", { applied: false, on_head: false }), fact("c2", { applied: true }), fact("c1", { applied: false, on_head: false })]), cur: "main" }));
  assert.ok(some["cherry-pick"].disabled && /1 个提交已经在当前分支上/.test(some["cherry-pick"].why));
  const mg = byId(menuModel({ commits: [commit("m", { parents: ["a", "b"] }), commit("c")], facts: facts([fact("m", { merge: true, applied: false }), fact("c", { applied: false })]), cur: "main" }));
  assert.ok(mg["cherry-pick"].disabled && /合并提交/.test(mg["cherry-pick"].why));
  assert.ok(mg["revert"].disabled && /单独还原/.test(mg["revert"].why));
  const alone = byId(menuModel({ commits: [commit("m", { parents: ["a", "b"] })], facts: facts([fact("m", { merge: true, applied: false })]), cur: "main" }));
  assert.ok(!alone["revert"].disabled && alone["cherry-pick"].disabled, "a single merge commit can be reverted (the dialog asks for the mainline), not picked");
});

test("menu: facts not read yet, detached HEAD and the current commit", () => {
  const m = byId(menuModel({ commits: [commit("h0")], facts: null, cur: "main" }));
  assert.match(m["cherry-pick"].why, /读取/);
  assert.match(m["undo"].why, /读取/);
  assert.ok(!m["checkout"].disabled && !m["new-branch"].disabled && !m["reset"].disabled, "what needs no facts is there at once");
  const det = byId(menuModel({ commits: [commit("h0")], facts: facts([fact("h0")], { detached: true, branch: null }), cur: "abc1234" }));
  assert.match(det["checkout"].why, /已经签出/);
  assert.equal(det["reset"].label, "将 'abc1234' 重置到此处…");
  const unknown = byId(menuModel({ commits: [commit("zz")], facts: facts([fact("h0")]), cur: "main" }));
  assert.match(unknown["undo"].why, /读不到/);
});

test("filters: what goes to git", () => {
  assert.deepEqual(filterRequest(emptyFilter()), { scope: "all", filter: null });
  assert.deepEqual(filterRequest({ ...emptyFilter(), branches: ["HEAD"] }), { scope: "head", filter: null }, "[HEAD] is the old 当前分支 scope");
  const r = filterRequest({ ...emptyFilter(), branches: ["main", "origin/dev", "v1.0"], authors: ["a@x"], preset: "7d", paths: ["src/"] });
  assert.equal(r.scope, "all");
  assert.deepEqual(r.filter, { branches: ["main", "origin/dev", "v1.0"], authors: ["a@x"], since: "7 days ago", until: null, paths: ["src/"] });
  assert.equal(filterRequest({ ...emptyFilter(), preset: "1d" }).filter.since, "1 day ago");
  assert.equal(filterRequest({ ...emptyFilter(), preset: "30d" }).filter.since, "30 days ago");
  const c = filterRequest({ ...emptyFilter(), preset: "custom", from: "2026-11-01", to: "2026-11-05" }).filter;
  assert.deepEqual([c.since, c.until], ["2026-11-01 00:00:00", "2026-11-05 23:59:59"], "the first and the last day are whole days");
  assert.deepEqual(filterRequest({ ...emptyFilter(), preset: "custom", from: "2026-11-01" }).filter.until, null);
  assert.deepEqual(filterRequest({ ...emptyFilter(), branches: ["HEAD", "main"] }).filter.branches, ["HEAD", "main"], "HEAD with another ref stays a filter");
  // a custom range with an error is not applied
  assert.equal(filterRequest({ ...emptyFilter(), preset: "custom", from: "2026-11-09", to: "2026-11-01" }).filter, null);
  assert.equal(customRangeError("2026-11-09", "2026-11-01"), "开始日期不能晚于结束日期");
  assert.ok(customRangeError("", ""));
  assert.equal(customRangeError("2026-11-01", ""), null);
  assert.equal(effectiveFilter({ ...emptyFilter(), preset: "custom" }).preset, "none");
});

test("filters: is anything set, and the summaries of the pills", () => {
  assert.ok(!isFiltered(emptyFilter()));
  assert.ok(!isFiltered({ ...emptyFilter(), highlight: "mine" }), "the highlight is not a filter");
  assert.ok(isFiltered({ ...emptyFilter(), branches: ["HEAD"] }) && isFiltered({ ...emptyFilter(), authors: ["a@x"] }) && isFiltered({ ...emptyFilter(), preset: "7d" }) && isFiltered({ ...emptyFilter(), paths: ["a"] }));
  assert.ok(!isFiltered({ ...emptyFilter(), preset: "custom", from: "2026-11-09", to: "2026-11-01" }));
  assert.equal(branchSummary([]), "分支");
  assert.equal(branchSummary(["HEAD"]), "当前分支");
  assert.equal(branchSummary(["origin/dev"]), "origin/dev");
  assert.equal(branchSummary(["a", "b", "c"]), "3 个分支");
  assert.equal(authorSummary([], "me@x"), "作者");
  assert.equal(authorSummary(["ME@x"], "me@x"), "我");
  assert.equal(authorSummary(["li@x"], "me@x", { "li@x": "Li Na" }), "Li Na");
  assert.equal(authorSummary(["li@x"], null), "li");
  assert.equal(authorSummary(["a@x", "b@x"], null), "2 位作者");
  assert.equal(dateSummary(emptyFilter()), "日期");
  assert.equal(dateSummary({ ...emptyFilter(), preset: "7d" }), "最近 7 天");
  assert.equal(dateSummary({ ...emptyFilter(), preset: "custom", from: "2026-11-01", to: "2026-11-05" }), "11/01 – 11/05");
  assert.equal(dateSummary({ ...emptyFilter(), preset: "custom", from: "2026-11-01" }), "11/01 – …");
  assert.equal(pathSummary([]), "路径");
  assert.equal(pathSummary(["src/"]), "src");
  assert.equal(pathSummary(["a/very/long/path/to/some/file.ts"]).length, 18);
  assert.equal(pathSummary(["a", "b"]), "2 个路径");
  assert.deepEqual(toggleIn(["a"], "b"), ["a", "b"]);
  assert.deepEqual(toggleIn(["a", "b"], "a"), ["b"]);
  assert.deepEqual(pruneBranches(["HEAD", "main", "gone"], [{ name: "main" }, { name: "dev" }]), ["HEAD", "main"]);
});

test("filters are remembered per repository, and a broken value is ignored", () => {
  const mem = new Map();
  const st = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v), removeItem: (k) => void mem.delete(k) };
  const key = filterKey("p1", "web");
  assert.notEqual(key, filterKey("p1", "api"));
  assert.deepEqual(loadFilter(st, key), emptyFilter());
  const f = { branches: ["main"], authors: ["a@x"], preset: "custom", from: "2026-11-01", to: "2026-11-05", paths: ["src/"], highlight: "branch" };
  saveFilter(st, key, f);
  assert.deepEqual(loadFilter(st, key), f);
  assert.deepEqual(loadFilter(st, filterKey("p1", "api")), emptyFilter());
  saveFilter(st, key, emptyFilter());
  assert.ok(!mem.has(key), "nothing set: nothing kept");
  mem.set(key, "{not json");
  assert.deepEqual(loadFilter(st, key), emptyFilter());
  mem.set(key, JSON.stringify({ branches: "x", authors: [1, "a@x"], preset: "weird", from: "yesterday", highlight: "xx", paths: null }));
  assert.deepEqual(loadFilter(st, key), { ...emptyFilter(), authors: ["a@x"] });
  assert.deepEqual(loadFilter(null, key), emptyFilter());
  assert.doesNotThrow(() => saveFilter({ setItem: () => { throw new Error("full"); }, removeItem: () => {} }, key, f));
});

test("highlight: the branch's own commits, my commits", () => {
  const cs = [{ hash: "a", email: "Me@x" }, { hash: "b", email: "you@x" }, { hash: "c", email: "me@x" }];
  assert.equal(highlightFlags("none", cs, null, "me@x"), null);
  assert.deepEqual(highlightFlags("mine", cs, null, "me@x"), [true, false, true], "addresses compare without case");
  assert.equal(highlightFlags("mine", cs, null, null), null, "no user.email: nothing to highlight");
  assert.deepEqual(highlightFlags("branch", cs, new Set(["b"]), null), [false, true, false]);
  assert.equal(highlightFlags("branch", cs, null, null), null, "not read yet");
});

test("reset: texts and the undo", () => {
  const plan = { cur: "main", detached: false, from: "abc1234", to: "def5678", to_full: "x", subject: "s", dropped: 3, dropped_pushed: true, changed: 2, untracked: 1, same: false };
  assert.equal(resetSummary(plan), "当前分支 'main' 会从 abc1234 移到 def5678，3 个提交不再在这个分支上");
  assert.match(resetSummary({ ...plan, detached: true, cur: "abc1234" }), /^HEAD 会从 abc1234 移到 def5678，3 个提交不再在这个位置上$/);
  assert.match(resetSummary({ ...plan, dropped: 0 }), /向前移动/);
  assert.match(resetSummary({ ...plan, same: true }), /已经在 def5678 上/);
  assert.match(resetPushedWarning(plan), /强制推送/);
  assert.equal(resetPushedWarning({ ...plan, dropped_pushed: false }), null);
  assert.equal(resetHardWarning(plan), "3 个提交不再在这个分支上，2 个文件的未提交更改会丢失，不能恢复。未跟踪的文件不受影响。");
  assert.match(resetHardWarning({ ...plan, dropped: 0, changed: 0 }), /没有未提交的更改/);
  const o = { from: "A", to: "B", mode: "mixed", dirty_before: false };
  assert.deepEqual(resetUndo(o), { request: { target: "A", mode: "mixed", expect_head: "B" } });
  assert.deepEqual(resetUndo({ ...o, mode: "soft" }).request.mode, "soft");
  assert.deepEqual(resetUndo({ ...o, mode: "keep" }).request.mode, "keep");
  assert.deepEqual(resetUndo({ ...o, mode: "hard" }).request.mode, "keep", "a hard reset of a clean tree is undone with keep");
  assert.match(resetUndo({ ...o, mode: "hard", dirty_before: true }).why, /无法撤销/);
  assert.match(resetUndo({ ...o, to: "A" }).why, /不需要/);
  assert.ok(resetUndo({ ...o, mode: "mixed", dirty_before: true }).request, "mixed and soft keep the changes: undo stays");
});

test("tab titles and the notification texts", () => {
  assert.equal(tabTitle({ kind: "branch", x: "develop", cur: "main" }), "develop ↔ main");
  assert.equal(tabTitle({ kind: "worktree", x: "develop", cur: "main" }), "develop ↔ 工作区");
  assert.equal(tabTitle({ kind: "worktree", x: "9f3c2ab41d", cur: "main", label: "9f3c2ab" }), "9f3c2ab ↔ 工作区");
  assert.equal(tabTitle({ kind: "commit", x: "9f3c2ab41d", cur: "", label: "9f3c2ab" }), "9f3c2ab 的更改");
  assert.equal(tabTitle({ kind: "commits", x: "bbbbbbbbbbbb", y: "aaaaaaaaaaaa", cur: "aaaaaaa", label: "bbbbbbb" }), "aaaaaaa ↔ bbbbbbb", "the older commit first");
  assert.equal(pickDoneText("cherry-pick", 3), "已优选 3 个提交");
  assert.equal(pickDoneText("revert", 1), "已还原 1 个提交");
  assert.match(pickStopText("cherry-pick", "conflict"), /冲突.*继续.*跳过.*中止.*优选/);
  assert.match(pickStopText("revert", "stopped"), /变成了空提交/);
  assert.ok(subjectTooLong("x".repeat(73)) && !subjectTooLong("x".repeat(72)) && !subjectTooLong(`short\n${"x".repeat(100)}`));
  assert.equal(rewordDoneText("abcdef1234", 1), "已修改 abcdef1 的消息");
  assert.match(rewordDoneText("abcdef1234", 4), /上面的 3 个提交也改写了/);
});
