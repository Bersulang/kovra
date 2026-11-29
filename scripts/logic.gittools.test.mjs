// Logic of the Git tools (src/lib/gittools.ts and the edit action of gitrebase.ts, gitlog.ts menu): squash / drop requests, the options of the merge and
// rebase dialogs, the commit message checks and history, shelf and patch names, go-to candidates, picking several files, the edit stop texts.
import assert from "node:assert/strict";
import test from "node:test";
import {
  clickMulti,
  dropProblem,
  dropsTail,
  dropRequest,
  dropSummary,
  filterHistory,
  gotoCandidates,
  inspectMessage,
  isHashLike,
  MERGE_CHIPS,
  mergeCommand,
  mergeOptionWhy,
  menuFiles,
  noMergeOpts,
  noRebaseOpts,
  patchFileName,
  patchSummary,
  REBASE_CHIPS,
  rebaseCommand,
  rebaseOptionWhy,
  rebasePreview,
  selectedOf,
  shelfDefaultName,
  squashMessage,
  squashRequest,
  squashSummary,
  stopChip,
  stopText,
} from "../src/lib/gittools.ts";
import { ACTIONS, buildRequest, initialRows, keyAction, preview, previewText, setAction } from "../src/lib/gitrebase.ts";
import { menuModel } from "../src/lib/gitlog.ts";
import { stateText } from "../src/lib/gitbranches.ts";

const commit = (n, extra = {}) => ({ hash: `${String(n).repeat(40)}`.slice(0, 40), short: String(n).repeat(7), subject: `commit ${n}`, message: `commit ${n}\n\nbody ${n}`, author: "A", email: "a@e.c", time: 1000 + n, pushed: false, ...extra });
const plan = (n, extra = {}) => ({ branch: "main", head: commit(n).hash, upstream: null, base: "0".repeat(40), commits: Array.from({ length: n }, (_, i) => commit(i + 1)), pushed: 0, dirty: false, ...extra });

test("squash: the messages go oldest first with blank lines, the others follow the first, unselected keep their order", () => {
  const p = plan(5);
  assert.equal(squashMessage([{ message: "one\n" }, { message: "two\n\nbody  " }]), "one\n\ntwo\n\nbody");
  // selected 1, 3, 4 (not adjacent: 2 is between them)
  const sel = [p.commits[0].hash, p.commits[2].hash, p.commits[3].hash];
  const r = squashRequest(p, sel, "merged");
  assert.deepEqual(r.items.map((i) => [i.hash[0], i.action]), [["1", "pick"], ["3", "squash"], ["4", "squash"], ["2", "pick"], ["5", "pick"]]);
  assert.equal(r.items[0].message, "merged");
  assert.equal(r.hash, p.commits[0].hash);
  assert.equal(r.expect_head, p.head);
  assert.equal(r.items.filter((i) => i.message != null).length, 1);
  assert.deepEqual(selectedOf(p, sel).map((c) => c.short[0]), ["1", "3", "4"]);
  assert.deepEqual(squashSummary(3, 1), { text: "3 个提交会合并成 1 个", warn: "其中 1 个提交已经推送。合并会改写历史，之后推送需要强制推送。" });
  assert.equal(squashSummary(2, 0).warn, null);
});

test("drop: the selected become drop, nothing else changes, dropping everything above the start is refused", () => {
  const p = plan(4);
  const r = dropRequest(p, [p.commits[0].hash, p.commits[2].hash]);
  assert.deepEqual(r.items.map((i) => i.action), ["drop", "pick", "drop", "pick"]);
  assert.equal(dropProblem(p, [p.commits[0].hash, p.commits[2].hash]), null);
  assert.equal(dropProblem(p, p.commits.map((c) => c.hash)), null, "the tail goes back with a reset");
  assert.equal(dropsTail(p, p.commits.map((c) => c.hash)), true);
  assert.equal(dropsTail(p, [p.commits[0].hash]), false);
  assert.match(dropProblem({ ...p, base: null }, p.commits.map((c) => c.hash)), /全部提交/);
  assert.match(dropSummary(2, 2).text, /2 个提交的更改会从分支上消失/);
  assert.match(dropSummary(2, 2).warn, /已经推送/);
});

test("merge options: what excludes what, with the reason, and the command that runs", () => {
  const none = noMergeOpts();
  for (const c of MERGE_CHIPS) assert.equal(mergeOptionWhy(none, c.id), null, c.id);
  const on = (...ids) => ids.reduce((o, id) => ({ ...o, [id]: true }), noMergeOpts());
  assert.match(mergeOptionWhy(on("no_ff"), "ff_only"), /--ff-only 和 --no-ff/);
  assert.match(mergeOptionWhy(on("ff_only"), "no_ff"), /互相矛盾/);
  assert.match(mergeOptionWhy(on("squash"), "no_ff"), /--squash/);
  assert.match(mergeOptionWhy(on("squash"), "ff_only"), /--squash/);
  assert.match(mergeOptionWhy(on("ff_only"), "squash"), /--squash/);
  assert.match(mergeOptionWhy(on("no_ff"), "squash"), /--squash/);
  assert.match(mergeOptionWhy(on("squash"), "message"), /不创建提交/);
  assert.match(mergeOptionWhy(on("message"), "squash"), /自定义消息/);
  assert.match(mergeOptionWhy(on("ff_only"), "message"), /--ff-only/);
  assert.equal(mergeOptionWhy(on("no_ff", "no_commit"), "message"), null, "--no-ff, --no-commit and -m go together");
  assert.equal(mergeOptionWhy(on("no_commit"), "squash"), null);
  assert.equal(mergeOptionWhy(on("no_ff"), "no_ff"), null, "a chip that is on can always be turned off");
  // no pair of chips that excludes each other is both on in a legal state: turning on only what is allowed never gives a contradiction
  const ids = MERGE_CHIPS.map((c) => c.id);
  let o = noMergeOpts();
  for (const id of [...ids, ...ids.slice().reverse()]) if (!mergeOptionWhy(o, id)) o = { ...o, [id]: !o[id] };
  assert.ok(!(o.ff_only && o.no_ff) && !(o.squash && o.no_ff) && !(o.squash && o.ff_only) && !(o.squash && o.message));
  assert.equal(mergeCommand("feature", none, ""), "git merge --no-edit feature");
  assert.equal(mergeCommand("feature", on("no_ff"), ""), "git merge --no-ff --no-edit feature");
  assert.equal(mergeCommand("feature", on("squash"), ""), "git merge --squash feature");
  assert.equal(mergeCommand("f", on("no_ff", "message", "no_commit"), "hello\nworld"), 'git merge --no-ff --no-commit -m "hello…" f');
  assert.equal(mergeCommand("", none, ""), "git merge --no-edit <分支>");
});

test("rebase options and the command", () => {
  const none = noRebaseOpts();
  assert.equal(rebaseCommand("main", "", none), "git rebase main");
  assert.equal(rebaseCommand("main", "base", { interactive: false, rebase_merges: true, keep_empty: true }), "git rebase --rebase-merges --keep-empty --onto main base");
  assert.equal(rebaseCommand("main", "", { ...none, interactive: true }), "git rebase -i main");
  assert.match(rebaseOptionWhy({ ...none, interactive: true }, "rebase_merges"), /交互式/);
  assert.match(rebaseOptionWhy({ ...none, rebase_merges: true }, "interactive"), /--rebase-merges/);
  assert.match(rebaseOptionWhy({ ...none, interactive: true }, "keep_empty"), /空/);
  assert.equal(rebaseOptionWhy({ ...none, keep_empty: true }, "rebase_merges"), null);
  assert.equal(REBASE_CHIPS.length, 3);
  assert.equal(rebasePreview(3, " main "), "会把 3 个提交接到 main 后面");
  assert.match(rebasePreview(0, "main"), /没有要变基的提交/);
  assert.equal(rebasePreview(null, "main"), "");
});

test("the commit message checks do not stop anything, they say what is off", () => {
  assert.deepEqual(inspectMessage("   \n"), [{ level: "warn", text: "提交消息是空的" }]);
  assert.deepEqual(inspectMessage("short title\n\nbody"), []);
  assert.deepEqual(inspectMessage("one line"), []);
  assert.match(inspectMessage("x".repeat(73))[0].text, /73 个字符/);
  assert.equal(inspectMessage("x".repeat(72)).length, 0);
  assert.equal(inspectMessage("中".repeat(72)).length, 0, "characters, not bytes");
  const second = inspectMessage("title\nnot blank\n\nbody");
  assert.equal(second.length, 1);
  assert.match(second[0].text, /第二行/);
  assert.equal(inspectMessage("title\r\n\r\nbody").length, 0, "CRLF counts as line ends");
  assert.equal(inspectMessage("x".repeat(80) + "\nsecond").length, 2);
});

test("the message history is searched by words in any order, any case", () => {
  const list = [
    { message: "fix: 修复订单列表分页", source: "draft" },
    { message: "feat: 订单导出 CSV\n\n支持 UTF-8 BOM", source: "mine" },
    { message: "Docs: update README", source: "mine" },
  ];
  assert.equal(filterHistory(list, "").length, 3);
  assert.deepEqual(filterhist("订单"), ["fix: 修复订单列表分页", "feat: 订单导出 CSV\n\n支持 UTF-8 BOM"]);
  assert.deepEqual(filterhist("csv 订单"), ["feat: 订单导出 CSV\n\n支持 UTF-8 BOM"]);
  assert.deepEqual(filterhist("  README  "), ["Docs: update README"]);
  assert.deepEqual(filterhist("bom"), ["feat: 订单导出 CSV\n\n支持 UTF-8 BOM"], "the body is searched too");
  assert.deepEqual(filterhist("nothing"), []);
  function filterhist(q) {
    return filterHistory(list, q).map((e) => e.message);
  }
});

test("shelf and patch names", () => {
  assert.equal(shelfDefaultName(["src/a/b.ts"], ""), "b.ts");
  assert.equal(shelfDefaultName(["a.ts", "b.ts", "c.ts"], ""), "a.ts 等 3 个文件");
  assert.equal(shelfDefaultName(["a.ts"], "  fix: the thing\n\nbody"), "fix: the thing");
  assert.equal(shelfDefaultName([], ""), "");
  assert.equal(shelfDefaultName(["x"], "y".repeat(120)).length, 80);
  assert.equal(patchFileName("feature/login"), "feature-login.patch");
  assert.equal(patchFileName(null), "changes.patch");
  assert.equal(patchFileName("a:b*c?"), "a-b-c.patch");
  assert.equal(patchFileName("main", ["0123456789abcdef"]), "0123456.patch");
  assert.equal(patchSummary([{ kind: "added" }, { kind: "added" }, { kind: "modified" }, { kind: "deleted" }]), "新增 2 · 修改 1 · 删除 1");
  assert.equal(patchSummary([]), "没有文件");
});

test("go to: refs complete by containment (prefix first), hashes by prefix of the loaded commits", () => {
  const refs = [
    { name: "main", kind: "branch", target: "a".repeat(40) },
    { name: "feature/domain", kind: "branch", target: "b".repeat(40) },
    { name: "origin/main", kind: "remote", target: "a".repeat(40) },
    { name: "v1.2.0", kind: "tag", target: "c".repeat(40) },
  ];
  const hashes = ["abc1230000", "abd4560000", "fff0000000"];
  assert.deepEqual(gotoCandidates("ma", refs, hashes).map((c) => c.text), ["main", "origin/main", "feature/domain"], "the one that starts with it first, then the shorter names");
  assert.deepEqual(gotoCandidates("main", refs, hashes).map((c) => c.text), ["main", "origin/main", "feature/domain"]);
  assert.deepEqual(gotoCandidates("do", refs, hashes).map((c) => c.text), ["feature/domain"]);
  assert.deepEqual(gotoCandidates("v1", refs, hashes).map((c) => [c.text, c.kind]), [["v1.2.0", "tag"]]);
  assert.deepEqual(gotoCandidates("ab", refs, hashes).filter((c) => c.kind === "hash").map((c) => c.text), ["abc1230000", "abd4560000"]);
  assert.equal(gotoCandidates("", refs, hashes).length, 4);
  assert.ok(isHashLike("abc1234") && isHashLike("ABCDEF1") && !isHashLike("abc") && !isHashLike("main") && !isHashLike("abc123g"));
  assert.deepEqual(gotoCandidates("zzz", refs, hashes), []);
  assert.equal(gotoCandidates("", refs, hashes, 2).length, 2);
});

test("picking several files of a list: Ctrl toggles, Shift takes the range, a plain click clears", () => {
  const paths = ["a", "b", "c", "d", "e"];
  assert.deepEqual(clickMulti(paths, "b", [], "d", { ctrl: false, shift: true }), ["b", "c", "d"]);
  assert.deepEqual(clickMulti(paths, "d", [], "b", { ctrl: false, shift: true }), ["b", "c", "d"], "backwards too");
  assert.deepEqual(clickMulti(paths, "a", [], "c", { ctrl: true, shift: false }), ["a", "c"], "the selection is part of it");
  assert.deepEqual(clickMulti(paths, "a", ["a", "c"], "c", { ctrl: true, shift: false }), ["a"]);
  assert.deepEqual(clickMulti(paths, "a", ["a", "c"], "e", { ctrl: true, shift: false }), ["a", "c", "e"]);
  assert.deepEqual(clickMulti(paths, "a", ["a", "c"], "d", { ctrl: false, shift: false }), []);
  assert.deepEqual(clickMulti(paths, null, [], "d", { ctrl: false, shift: true }), []);
  const files = paths.map((path) => ({ path }));
  assert.deepEqual(menuFiles(files, ["a", "c"], files[2]).map((f) => f.path), ["a", "c"]);
  assert.deepEqual(menuFiles(files, ["a", "c"], files[3]).map((f) => f.path), ["d"], "a menu on a file outside the picked ones works on it alone");
  assert.deepEqual(menuFiles(files, ["a"], files[0]).map((f) => f.path), ["a"]);
});

test("the edit stop: texts, state bar, and the E key of the rebase dialog", () => {
  const stop = { kind: "edit", short: "abc1234", subject: "add b" };
  assert.equal(stopText(stop), "变基停在 abc1234 add b，供你修改");
  assert.equal(stopChip(stop), "变基中（停在 abc1234）");
  assert.match(stopText({ kind: "break", short: "abc1234", subject: "x" }), /break/);
  const d = { kind: "rebase", target: "main", branch: "x", step: 2, total: 3, stop };
  assert.equal(stateText(d, 0), "变基停在 abc1234 add b，供你修改（第 2 / 3 步）");
  assert.match(stateText(d, 2), /2 个文件有冲突/, "a conflict wins over the stop");
  assert.match(stateText({ kind: "am", target: null, branch: "x", step: 1, total: 2, applying: "Add g" }, 1), /正在应用补丁，第 1 \/ 2 个：Add g · 1 个文件有冲突/);
  // the rebase dialog
  assert.equal(keyAction("e"), "edit");
  assert.ok(ACTIONS.some((a) => a.id === "edit" && a.key === "E"));
  const p = plan(3);
  const rows = setAction(initialRows(p), 1, "edit");
  assert.equal(rows[1].action, "edit");
  assert.match(previewText(preview(rows, p.commits)), /1 个会停下来让你修改/);
  const req = buildRequest({ ...p, onto: "main" }, rows);
  assert.equal(req.onto, "main");
  assert.deepEqual(req.items.map((i) => i.action), ["pick", "edit", "pick"]);
  assert.equal(buildRequest(p, rows).onto, undefined);
});

test("the log menu offers squash and drop only where the history can be rewritten", () => {
  const c = (n, parents = 1) => ({ hash: String(n).repeat(40), parents: Array.from({ length: parents }, (_, i) => `p${i}`), subject: `s${n}`, author: "A", email: "a@e.c", time: 1 });
  const fact = (n, o = {}) => ({ hash: String(n).repeat(40), merge: false, root: false, on_head: true, pushed: false, applied: true, merge_above: false, above: 5 - n, ...o });
  const facts = (items, extra = {}) => ({ head: "9".repeat(40), branch: "main", detached: false, upstream: null, operation: null, dirty: false, items, ...extra });
  const entry = (list, id) => list.find((e) => e.id === id);
  const two = [c(2), c(1)];
  let m = menuModel({ commits: two, facts: facts([fact(1), fact(2)]), cur: "main" });
  assert.equal(entry(m, "squash").disabled, undefined);
  assert.match(entry(m, "squash").label, /压缩 2 个提交/);
  assert.equal(entry(m, "drop-commits").danger, true);
  assert.equal(entry(m, "drop-commits").disabled, undefined);
  // one commit: drop only
  m = menuModel({ commits: [c(1)], facts: facts([fact(1)]), cur: "main" });
  assert.equal(entry(m, "squash"), undefined);
  assert.equal(entry(m, "drop-commits").label, "删除提交…");
  // a merge commit, a commit that is not on the branch, a merge above the oldest, an operation, facts not read yet
  m = menuModel({ commits: two, facts: facts([fact(1), fact(2, { merge: true })]), cur: "main" });
  assert.match(entry(m, "squash").why, /合并提交/);
  m = menuModel({ commits: two, facts: facts([fact(1), fact(2, { on_head: false })]), cur: "main" });
  assert.match(entry(m, "squash").why, /当前分支/);
  m = menuModel({ commits: two, facts: facts([fact(1, { merge_above: true, above: 4 }), fact(2, { above: 3 })]), cur: "main" });
  assert.match(entry(m, "drop-commits").why, /合并提交/);
  m = menuModel({ commits: two, facts: facts([fact(1, { above: 4 }), fact(2, { above: 3, merge_above: true })]), cur: "main" });
  assert.equal(entry(m, "squash").disabled, undefined, "only the oldest decides about merges above");
  m = menuModel({ commits: two, facts: facts([fact(1), fact(2)], { operation: "rebase" }), cur: "main" });
  assert.match(entry(m, "squash").why, /正在进行变基/);
  m = menuModel({ commits: two, facts: null, cur: "main" });
  assert.match(entry(m, "drop-commits").why, /读取/);
  m = menuModel({ commits: two, facts: facts([fact(1, { above: 250 }), fact(2)]), cur: "main" });
  assert.match(entry(m, "squash").why, /200/);
  assert.ok(entry(m, "make-patch"));
});
