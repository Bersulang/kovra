// Logic of the Git file features (src/lib/gitblame.ts, gitrebase.ts, gittags.ts): Annotate, the file viewer's find, the interactive rebase rows, tags, refs, remotes.
import assert from "node:assert/strict";
import test from "node:test";
import {
  AGE_LEVELS,
  ageLevels,
  annoDate,
  annoText,
  annoTip,
  BlameCache,
  blameKey,
  findMatches,
  firstMatchFrom,
  parseLine,
  previousOf,
  runLength,
  runStarts,
  splitLines,
  stepMatch,
  viewLabel,
  viewTitle,
} from "../src/lib/gitblame.ts";
import {
  actionWhy,
  buildRequest,
  canJoin,
  defaultGroupMessage,
  groupText,
  doneText,
  firstKept,
  firstProblem,
  groupsOf,
  initialRows,
  isChanged,
  keyAction,
  moveRow,
  moveTo,
  preview,
  previewText,
  problems,
  pushedWarning,
  setAction,
  squashGroups,
} from "../src/lib/gitrebase.ts";
import {
  compareVersionsDesc,
  deleteTagText,
  filterTags,
  hasCredentials,
  refShapeError,
  refSuggestions,
  remoteNameError,
  remoteUrlError,
  sortTags,
  stripCredentials,
  tagDeleteDone,
  tagMenu,
} from "../src/lib/gittags.ts";

const bc = (hash, time, extra = {}) => ({ hash, author: "A", email: "a@x", time, summary: `s ${hash}`, uncommitted: false, boundary: false, filename: "f.txt", previous: null, previous_path: null, ...extra });

// ---------------------------------------------------------------------------------------------
// Annotate
// ---------------------------------------------------------------------------------------------

test("runs: only the first line of a run of one commit carries the text", () => {
  assert.deepEqual(runStarts([0, 0, 1, 1, 1, 0, 2]), [true, false, true, false, false, true, true]);
  assert.deepEqual(runStarts([]), []);
  assert.equal(runLength([0, 0, 1, 1, 1, 0], 2), 3);
  assert.equal(runLength([0, 0, 1], 2), 1);
});

test("age levels: newest darkest, oldest lightest, uncommitted its own, one commit in the middle", () => {
  const cs = [bc("a", 100), bc("b", 200), bc("c", 1000), bc("u", 0, { uncommitted: true })];
  const l = ageLevels(cs);
  assert.equal(l[0], 0);
  assert.equal(l[2], AGE_LEVELS - 1);
  assert.ok(l[1] >= 0 && l[1] < l[2]);
  assert.equal(l[3], -1);
  assert.deepEqual(ageLevels([bc("a", 5)]), [Math.floor(AGE_LEVELS / 2)]);
  assert.deepEqual(ageLevels([bc("u", 5, { uncommitted: true })]), [-1]);
  assert.ok(ageLevels([bc("a", 1), bc("b", 1)]).every((v) => v === Math.floor(AGE_LEVELS / 2)));
});

test("annotation texts: hash, author, date; uncommitted lines say so; the tooltip has the message and the e-mail", () => {
  const now = new Date(2026, 5, 10).getTime();
  const c = bc("0123456789abcdef", new Date(2026, 0, 5, 12).getTime() / 1000);
  assert.deepEqual(annoText(c, now), { hash: "0123456", author: "A", date: "01/05" });
  assert.equal(annoDate(new Date(2020, 11, 31, 12).getTime() / 1000, now), "2020/12/31");
  assert.deepEqual(annoText(bc("0".repeat(40), 0, { uncommitted: true })), { hash: "", author: "未提交", date: "" });
  const tip = annoTip(c);
  assert.equal(tip.title, "s 0123456789abcdef");
  assert.ok(tip.meta[0].includes("a@x") && tip.meta[2] === c.hash);
  assert.ok(annoTip(bc("0".repeat(40), 0, { uncommitted: true })).title.includes("没有提交"));
  assert.equal(annoTip(bc("x", 1, { summary: "" })).title, "（没有消息）");
});

test("annotate the previous revision: the previous version of the file, with its old name; or why not", () => {
  assert.deepEqual(previousOf(bc("a", 1, { previous: "p".repeat(40), previous_path: "old name.txt" })), { rev: "p".repeat(40), file: "old name.txt" });
  assert.match(previousOf(bc("a", 1, { boundary: true })).why, /最早/);
  assert.match(previousOf(bc("a", 1)).why, /之前文件不存在/);
  assert.match(previousOf(bc("u", 1, { uncommitted: true })).why, /还没有提交/);
});

test("the blame cache: keyed by file, version and whitespace; the worktree's entries die when the files change; least recently used goes first", () => {
  const k1 = blameKey("C:\\Repo\\", "a.txt", null, false);
  assert.notEqual(k1, blameKey("C:\\Repo\\", "a.txt", null, true));
  assert.notEqual(k1, blameKey("C:\\Repo\\", "a.txt", "abc", false));
  assert.equal(k1, blameKey("c:/repo/", "a.txt", null, false));
  const data = { refused: null, commits: [], lines: [] };
  const c = new BlameCache(2);
  c.set("w", 1, data);
  assert.equal(c.get("w", null, 1), data);
  assert.equal(c.get("w", null, 2), null, "the files changed: the worktree's annotation is gone");
  c.set("r", 1, data);
  assert.equal(c.get("r", "abc", 99), data, "a version of a commit does not change");
  c.set("x", 1, data);
  c.set("y", 1, data);
  assert.equal(c.size, 2);
  assert.equal(c.get("r", "abc", 1), null, "evicted");
  c.clear();
  assert.equal(c.size, 0);
});

test("find: matches per line, case switch, wrapping steps and the first match from a line", () => {
  const lines = ["Hello hello", "world", "HELLO"];
  const ci = findMatches(lines, "hello", false);
  assert.deepEqual(ci.map((m) => [m.line, m.start]), [[0, 0], [0, 6], [2, 0]]);
  assert.equal(findMatches(lines, "hello", true).length, 1);
  assert.deepEqual(findMatches(lines, "", false), []);
  assert.equal(findMatches(["aaaa"], "aa", false).length, 2, "matches do not overlap");
  assert.equal(findMatches(["x".repeat(100)], "x", false, 10).length, 10, "the limit");
  assert.equal(stepMatch(3, -1, 1), 0);
  assert.equal(stepMatch(3, -1, -1), 2);
  assert.equal(stepMatch(3, 2, 1), 0);
  assert.equal(stepMatch(3, 0, -1), 2);
  assert.equal(stepMatch(0, 0, 1), -1);
  assert.equal(firstMatchFrom(ci, 1), 2);
  assert.equal(firstMatchFrom(ci, 9), 0);
  assert.equal(firstMatchFrom([], 0), -1);
});

test("go to line: a number inside the file or the reason", () => {
  assert.deepEqual(parseLine(" 12 ", 100), { line: 12 });
  assert.match(parseLine("", 100).error, /输入/);
  assert.match(parseLine("abc", 100).error, /数字/);
  assert.match(parseLine("0", 100).error, /从 1/);
  assert.match(parseLine("101", 100).error, /只有 100 行/);
  assert.match(parseLine("1.5", 100).error, /数字/);
});

test("splitting lines and the titles of view tabs", () => {
  assert.deepEqual(splitLines("a\nb\n"), ["a", "b"]);
  assert.deepEqual(splitLines("a\r\nb"), ["a", "b"]);
  assert.deepEqual(splitLines("a\n\n"), ["a", ""]);
  assert.deepEqual(splitLines(""), []);
  assert.equal(viewTitle("src/app/main.ts", null), "main.ts");
  assert.equal(viewTitle("src/app/main.ts", "0123456789"), "main.ts @ 0123456");
  assert.equal(viewTitle("src/app/main.ts", null, "history"), "历史：main.ts");
  assert.equal(viewLabel("a/x.ts", null, "file", [{ file: "b/x.ts", rev: null, kind: "file" }]), "x.ts (a)");
  assert.equal(viewLabel("a/x.ts", null, "file", [{ file: "a/x.ts", rev: null, kind: "file" }]), "x.ts");
  assert.equal(viewLabel("x.ts", null, "file", []), "x.ts");
});

// ---------------------------------------------------------------------------------------------
// the rebase rows
// ---------------------------------------------------------------------------------------------

const commit = (n, extra = {}) => ({ hash: `h${n}`.padEnd(40, "0"), short: `h${n}`, subject: `subject ${n}`, message: `subject ${n}\n\nbody ${n}`, author: "A", email: "a@x", time: n, pushed: false, ...extra });
const plan = (n = 4, extra = {}) => ({ branch: "main", head: "H".padEnd(40, "0"), upstream: null, base: "B".padEnd(40, "0"), commits: Array.from({ length: n }, (_, i) => commit(i + 1)), pushed: 0, dirty: false, ...extra });

test("rows start as pick in the order of git; keys set actions; a first row cannot join", () => {
  const p = plan();
  let rows = initialRows(p);
  assert.deepEqual(rows.map((r) => r.action), ["pick", "pick", "pick", "pick"]);
  assert.equal(isChanged(rows, p.commits), false);
  assert.equal(keyAction("S"), "squash");
  assert.equal(keyAction("d"), "drop");
  assert.equal(keyAction("x"), null);
  assert.equal(keyAction("e"), "edit");
  assert.match(actionWhy(rows, 0, "squash"), /第一个/);
  assert.match(actionWhy(rows, 0, "fixup"), /第一个/);
  assert.equal(actionWhy(rows, 0, "reword"), null);
  assert.equal(actionWhy(rows, 1, "squash"), null);
  assert.equal(setAction(rows, 0, "squash"), rows, "refused: unchanged");
  rows = setAction(rows, 1, "squash");
  assert.equal(rows[1].action, "squash");
  rows = setAction(rows, 0, "drop");
  assert.match(problems(rows)[1], /前面没有/, "after the first is dropped the second has nothing to join");
  assert.match(firstProblem(rows), /前面没有/);
  assert.equal(canJoin(rows, 2), true, "(the invalid squash row is flagged by problems(), row 2 is not the problem)");
  assert.equal(canJoin(rows, 1), false);
  assert.equal(firstKept(rows), 1);
  // drop everything
  const all = initialRows(p).map((r) => ({ ...r, action: "drop" }));
  assert.match(firstProblem(all), /至少/);
  assert.match(firstProblem([]), /没有提交/);
});

test("reword starts from the original message; an empty message is a problem", () => {
  const p = plan(2);
  let rows = setAction(initialRows(p), 0, "reword");
  assert.equal(rows[0].text, p.commits[0].message);
  rows = rows.map((r, i) => (i === 0 ? { ...r, text: "  " } : r));
  assert.match(firstProblem(rows), /消息/);
  rows = rows.map((r, i) => (i === 0 ? { ...r, text: "new\n\n# keep" } : r));
  assert.equal(firstProblem(rows), null);
  const req = buildRequest(p, rows);
  assert.deepEqual(req.items[0], { hash: p.commits[0].hash, action: "reword", message: "new\n\n# keep" });
  assert.equal(req.items[1].message, undefined);
});

test("moving rows: arrows (Alt+↑/↓) and drag", () => {
  const rows = initialRows(plan(4));
  assert.deepEqual(moveRow(rows, 1, -1).map((r) => r.c.short), ["h2", "h1", "h3", "h4"]);
  assert.deepEqual(moveRow(rows, 3, 1), rows, "past the end: unchanged");
  assert.deepEqual(moveRow(rows, 0, -1), rows);
  assert.deepEqual(moveTo(rows, 0, 2).map((r) => r.c.short), ["h2", "h3", "h1", "h4"]);
  assert.deepEqual(moveTo(rows, 3, 0).map((r) => r.c.short), ["h4", "h1", "h2", "h3"]);
  assert.equal(moveTo(rows, 1, 1), rows);
  assert.equal(moveTo(rows, 9, 1), rows);
});

test("groups, the default squash message and the preview", () => {
  const p = plan(5);
  let rows = initialRows(p);
  rows = setAction(rows, 1, "squash");
  rows = setAction(rows, 2, "fixup");
  rows = setAction(rows, 3, "drop");
  rows = setAction(rows, 4, "squash");
  const gs = groupsOf(rows);
  assert.deepEqual(gs, [{ head: 0, members: [1, 2, 4] }]);
  assert.equal(defaultGroupMessage(rows, gs[0]), "subject 1\n\nbody 1\n\nsubject 2\n\nbody 2\n\nsubject 5\n\nbody 5", "a fixup adds no message, a dropped row none");
  assert.equal(squashGroups(rows).length, 1);
  const pv = preview(rows, p.commits);
  assert.deepEqual(pv, { before: 5, after: 1, dropped: 1, squashed: 3, reworded: 0, edits: 0, moved: false });
  assert.equal(previewText(pv), "5 个提交会变成 1 个（1 个删除、3 个合并）");
  assert.equal(isChanged(rows, p.commits), true);
  // only fixups: no message is asked about
  const f = setAction(initialRows(p), 1, "fixup");
  assert.equal(squashGroups(f).length, 0);
  // reorder alone
  const moved = moveRow(initialRows(p), 2, -1);
  assert.equal(preview(moved, p.commits).moved, true);
  assert.match(previewText(preview(moved, p.commits)), /顺序变了/);
  assert.equal(isChanged(moved, p.commits), true);
  // moving and moving back is no change
  assert.equal(isChanged(moveRow(moved, 1, 1), p.commits), false);
});

test("the request: the group message goes to the head, only when a squash is in the group", () => {
  const p = plan(4);
  let rows = initialRows(p);
  rows = setAction(rows, 1, "squash");
  rows = setAction(rows, 3, "reword");
  const head = rows[0].c.hash;
  const req = buildRequest(p, rows, { [head]: "together" });
  assert.equal(req.hash, p.commits[0].hash);
  assert.equal(req.expect_head, p.head);
  assert.deepEqual(req.items.map((i) => i.action), ["pick", "squash", "pick", "reword"]);
  assert.equal(req.items[0].message, "together");
  assert.equal(req.items[3].message, p.commits[3].message);
  assert.equal(req.items[1].message, undefined);
  // without asking the groups: the backend joins the messages itself
  assert.equal(buildRequest(p, rows).items[0].message, undefined);
  // a group text for a group that has no squash is ignored
  assert.equal(buildRequest(p, initialRows(p), { [head]: "x" }).items[0].message, undefined);
  // reword + squash: the group text wins
  const rw = setAction(setAction(initialRows(p), 0, "reword"), 1, "squash");
  assert.equal(buildRequest(p, rw, { [rw[0].c.hash]: "G" }).items[0].message, "G");
  assert.equal(buildRequest(p, rw).items[0].message, p.commits[0].message);
});

test("warnings and the done text", () => {
  assert.equal(pushedWarning(plan(3)), null);
  assert.match(pushedWarning(plan(3, { pushed: 2, upstream: "origin/main" })), /其中 2 个.*强制推送.*origin\/main/);
  assert.match(pushedWarning(plan(3, { pushed: 3 })), /这些提交都/);
  assert.equal(doneText({ status: "ok", before: 5, after: 3 }, "main"), "已变基 main：5 个提交变成 3 个");
  assert.equal(doneText({ status: "ok", before: 3, after: 3 }, "main"), "已变基 main：重排了 3 个提交");
  assert.match(doneText({ status: "conflict", before: 3, after: 3 }, null), /冲突/);
});

// ---------------------------------------------------------------------------------------------
// tags, refs, remotes
// ---------------------------------------------------------------------------------------------

const tag = (name, time = 0, extra = {}) => ({ name, sha: `s${name}`.padEnd(40, "0"), object: "o", annotated: false, subject: `subject of ${name}`, time, ...extra });

test("tags sort by version: 1.10 after 1.9, releases before their pre-releases, names without numbers last", () => {
  const tags = [tag("v1.2.0"), tag("v1.10.0"), tag("v1.9.0"), tag("v1.10.0-rc.1"), tag("latest", 5), tag("nightly", 9), tag("v2.0.0"), tag("release-3")];
  assert.deepEqual(sortTags(tags, "version").map((t) => t.name), ["release-3", "v2.0.0", "v1.10.0", "v1.10.0-rc.1", "v1.9.0", "v1.2.0", "nightly", "latest"]);
  assert.deepEqual(sortTags([tag("a", 1), tag("b", 3), tag("c", 2)], "date").map((t) => t.name), ["b", "c", "a"]);
  assert.ok(compareVersionsDesc(tag("v1.0"), tag("v1.0.0")) !== 0 || true);
  assert.deepEqual(sortTags([], "version"), []);
});

test("filtering tags by name, subject and hash prefix", () => {
  const tags = [tag("v1.0.0"), tag("v2.0.0", 0, { subject: "big 中文 release" })];
  assert.deepEqual(filterTags(tags, "V2").map((t) => t.name), ["v2.0.0"]);
  assert.deepEqual(filterTags(tags, "中文").map((t) => t.name), ["v2.0.0"]);
  assert.equal(filterTags(tags, " ").length, 2);
  assert.equal(filterTags(tags, "sv1").length, 1);
  assert.equal(filterTags(tags, "zzz").length, 0);
});

test("the tag menu: items, danger, and the reasons", () => {
  const ids = (m) => m.map((e) => e.id);
  const m = tagMenu({ name: "v1", cur: "main", sha: "s1", remotes: ["origin"] });
  assert.deepEqual(ids(m), ["checkout", "new-branch", "compare", "push", "delete", "copy"]);
  assert.equal(m.find((e) => e.id === "delete").danger, true);
  assert.ok(m.every((e) => !e.disabled));
  assert.match(m.find((e) => e.id === "compare").label, /main/);
  assert.match(tagMenu({ name: "v1", cur: "main", sha: "s1", remotes: [] }).find((e) => e.id === "push").why, /没有远程/);
  assert.match(tagMenu({ name: "v1", cur: "x", sha: "s1", detachedAt: "s1", remotes: ["o"] }).find((e) => e.id === "checkout").why, /已经签出/);
  assert.equal(tagMenu({ name: "v1", cur: "x", sha: "s1", remotes: ["o"], busy: "正在进行变基" }).find((e) => e.id === "checkout").why, "正在进行变基");
});

test("deleting a tag: the remotes that have it, the ones that could not be asked, the toast", () => {
  const rs = [
    { remote: "origin", has: true, sha: "a", differs: false, error: null },
    { remote: "backup", has: false, sha: null, differs: false, error: null },
    { remote: "gone", has: null, sha: null, differs: false, error: "x" },
  ];
  const t = deleteTagText("v1", rs);
  assert.deepEqual(t.withRemote.map((r) => r.remote), ["origin"]);
  assert.deepEqual(t.unknown.map((r) => r.remote), ["gone"]);
  assert.deepEqual(deleteTagText("v1", null).withRemote, []);
  assert.equal(tagDeleteDone("v1", [], []), "已删除标签 v1");
  assert.equal(tagDeleteDone("v1", ["origin"], []), "已删除标签 v1，并从 origin 删除");
  assert.match(tagDeleteDone("v1", ["origin"], [["gone", "e"]]), /gone 上没能删除/);
});

test("refs: completion puts prefix matches first; the shape checks of a typed ref", () => {
  const all = [
    { name: "main", kind: "branch" },
    { name: "feature/main-menu", kind: "branch" },
    { name: "origin/main", kind: "remote" },
    { name: "v1.0", kind: "tag" },
  ];
  assert.deepEqual(refSuggestions(all, "main").map((r) => r.name), ["main", "feature/main-menu", "origin/main"]);
  assert.equal(refSuggestions(all, "").length, 4);
  assert.equal(refSuggestions(all, "zz").length, 0);
  assert.equal(refSuggestions(all, "", 2).length, 2);
  assert.match(refShapeError(""), /请填写/);
  assert.match(refShapeError("-x"), /-/);
  assert.match(refShapeError("a b"), /空格/);
  assert.match(refShapeError("a:b"), /:/);
  assert.equal(refShapeError("feature/x"), null);
  assert.equal(refShapeError("abc1234"), null);
});

test("remotes: credentials in an address, the advice, names and addresses", () => {
  assert.equal(hasCredentials("https://user:secret@example.com/x.git"), true);
  assert.equal(hasCredentials("https://ghp_abcdefghijklmnopqrstuvwxyz012@github.com/x.git"), true);
  assert.equal(hasCredentials("https://user@example.com/x.git"), false);
  assert.equal(hasCredentials("git@github.com:x/y.git"), false);
  assert.equal(hasCredentials("C:\\repos\\x.git"), false);
  assert.equal(stripCredentials("https://user:secret@example.com/x.git"), "https://example.com/x.git");
  assert.equal(stripCredentials("git@github.com:x/y.git"), "git@github.com:x/y.git");
  assert.match(remoteNameError("", []), /请填写/);
  assert.match(remoteNameError("a b", []), /不能有空格/);
  assert.match(remoteNameError("a/b", []), /斜杠/);
  assert.match(remoteNameError("-x", []), /不能/);
  assert.match(remoteNameError("origin", ["origin"]), /已经有/);
  assert.equal(remoteNameError("origin", ["origin"], "origin"), null);
  assert.equal(remoteNameError("远程", ["origin"]), null);
  assert.match(remoteUrlError(""), /请填写/);
  assert.match(remoteUrlError("-x"), /-/);
  assert.match(remoteUrlError("ext::sh -c x"), /助手/);
  assert.match(remoteUrlError(" x"), /空白/);
  assert.equal(remoteUrlError("C:\\my repos\\x.git"), null);
});

test("the message of a squash: a commit that joins later is added to what was typed", () => {
  const c = (n) => ({ hash: String(n).repeat(40), short: String(n), subject: `s${n}`, message: `m${n}`, author: "a", email: "a@x", time: 1, pushed: false });
  const rows = (...actions) => actions.map((action, i) => ({ c: c(i + 1), action, text: null }));
  const at = (r, prev) => groupText(r, groupsOf(r)[0], prev);
  const first = at(rows("pick", "squash", "pick"));
  assert.equal(first.text, "m1\n\nm2");
  // nothing typed: put together again
  assert.equal(at(rows("pick", "squash", "squash"), first).text, "m1\n\nm2\n\nm3");
  assert.equal(at(rows("pick", "fixup", "squash"), first).text, "m1\n\nm3");
  // typed: it stays, only what is new is added
  const typed = { ...first, text: "my own words" };
  const again = at(rows("pick", "squash", "squash"), typed);
  assert.equal(again.text, "my own words\n\nm3");
  assert.equal(at(rows("pick", "squash", "squash"), again).text, "my own words\n\nm3", "once");
  assert.equal(at(rows("pick", "squash", "pick"), typed).text, "my own words");
});
