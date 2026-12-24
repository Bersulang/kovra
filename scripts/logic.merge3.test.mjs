// The three-way merge of the merge tool (src/lib/merge3.ts). `npm run test:logic`.
// The blocks and the results are checked against the real git: `git merge-file` (the merge, `--ours`, `--theirs`, `--union`) on temp files,
// and `git merge` + `git checkout --ours / --theirs` in a temp repository.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accept, acceptAll, align, anchors, applyNonConflicting, build, conflictCount, edit, ignore, isSettled, joinText, navigation, remainingConflicts, resetChunk, splitText, textOf } from "../src/lib/merge3.ts";

const T = (...ls) => ls.join("\n") + "\n";
const nine = (edits = {}) => T(...Array.from({ length: 9 }, (_, i) => edits[i + 1] ?? `l${i + 1}`));

/** The ranges of the blocks in the result: sorted, inside the text, not overlapping. */
function check(s) {
  let end = 0;
  for (const c of s.chunks) {
    assert.ok(c.result[0] >= end, `block ${c.id} starts at ${c.result[0]} before the end ${end} of the one before`);
    assert.ok(c.result[1] >= c.result[0], `block ${c.id} is inverted`);
    assert.ok(c.result[1] <= s.lines.length, `block ${c.id} ends after the text`);
    end = c.result[1];
  }
}

/** What a block that nobody typed in is made of: the lines of the sides applied, in order, or the base. */
function expected(s, c) {
  return c.order.length ? c.order.flatMap((side) => s.docs[side].slice(c[side][0], c[side][1])) : s.docs.base.slice(c.base[0], c.base[1]);
}
function consistent(s) {
  check(s);
  for (const c of s.chunks) if (!c.manual) assert.deepEqual(s.lines.slice(c.result[0], c.result[1]), expected(s, c), `block ${c.id}`);
}

test("text is split at line feeds and joined again without loss", () => {
  for (const t of ["", "a", "a\n", "a\nb", "\n\n", "a\n\nb\n"]) assert.equal(joinText(splitText(t)), t);
  assert.deepEqual(splitText("a\nb\n"), ["a", "b", ""]);
});

test("nothing changed: no blocks, the result is the text", () => {
  const s = build(nine(), nine(), nine());
  assert.deepEqual(s.chunks, []);
  assert.equal(textOf(s), nine());
  assert.equal(remainingConflicts(s), 0);
});

test("a change only one side made is taken from it", () => {
  const a = build(nine(), nine({ 3: "ours3" }), nine());
  assert.equal(a.chunks.length, 1);
  assert.equal(a.chunks[0].kind, "ours");
  assert.deepEqual(a.chunks[0].s, { ours: "applied", theirs: "none" });
  assert.equal(textOf(a), nine({ 3: "ours3" }));
  const b = build(nine(), nine(), nine({ 5: "theirs5" }));
  assert.equal(b.chunks[0].kind, "theirs");
  assert.equal(textOf(b), nine({ 5: "theirs5" }));
  assert.equal(remainingConflicts(a) + remainingConflicts(b), 0);
});

test("changes far from each other are both in the result", () => {
  const s = build(nine(), nine({ 2: "ours2" }), nine({ 6: "theirs6" }));
  assert.deepEqual(s.chunks.map((c) => c.kind), ["ours", "theirs"]);
  assert.equal(textOf(s), nine({ 2: "ours2", 6: "theirs6" }));
  assert.equal(conflictCount(s), 0);
  consistent(s);
});

test("changes that touch are a conflict, like in git", () => {
  const s = build(nine(), nine({ 3: "ours3" }), nine({ 4: "theirs4" }));
  assert.equal(s.chunks.length, 1);
  assert.equal(s.chunks[0].kind, "conflict");
  assert.deepEqual(s.chunks[0].base, [2, 4]);
  assert.equal(textOf(s), nine(), "a conflict starts as the base");
  assert.equal(remainingConflicts(s), 1);
});

test("the same change on both sides is taken once", () => {
  const s = build(nine(), nine({ 3: "same" }), nine({ 3: "same" }));
  assert.equal(s.chunks[0].kind, "same");
  assert.equal(textOf(s), nine({ 3: "same" }));
  assert.equal(remainingConflicts(s), 0);
  // both deleted the same line
  const d = build(nine(), T("l1", "l2", "l4", "l5", "l6", "l7", "l8", "l9"), T("l1", "l2", "l4", "l5", "l6", "l7", "l8", "l9"));
  assert.equal(d.chunks[0].kind, "same");
  assert.equal(textOf(d), T("l1", "l2", "l4", "l5", "l6", "l7", "l8", "l9"));
});

test("different changes of the same lines are a conflict that keeps the base until it is settled", () => {
  const s = build(nine(), nine({ 3: "ours3" }), nine({ 3: "theirs3" }));
  const c = s.chunks[0];
  assert.equal(c.kind, "conflict");
  assert.deepEqual([c.ours, c.theirs, c.base, c.result], [[2, 3], [2, 3], [2, 3], [2, 3]]);
  assert.deepEqual(c.s, { ours: "pending", theirs: "pending" });
  assert.equal(textOf(s), nine());
  assert.equal(isSettled(c), false);
});

test("both sides adding at the same place, and files that are new on both sides", () => {
  const s = build(T("a", "b"), T("a", "ours", "b"), T("a", "theirs", "b"));
  assert.equal(s.chunks[0].kind, "conflict");
  assert.deepEqual(s.chunks[0].base, [1, 1]);
  assert.deepEqual(s.chunks[0].result, [1, 1]);
  const n = build("", "ours\n", "theirs\n");
  assert.equal(n.chunks[0].kind, "conflict");
  assert.equal(textOf(n), "");
  assert.equal(textOf(accept(n, 0, "ours")), "ours\n");
  assert.equal(textOf(accept(accept(n, 0, "theirs"), 0, "ours")), "theirs\nours\n");
});

test("accepting a side replaces the block, the other side is then appended, in the order of the clicks", () => {
  const s = build(nine(), nine({ 3: "ours3" }), nine({ 3: "theirs3" }));
  const a = accept(s, 0, "ours");
  assert.equal(textOf(a), nine({ 3: "ours3" }));
  assert.deepEqual(a.chunks[0].s, { ours: "applied", theirs: "pending" });
  assert.equal(remainingConflicts(a), 0, "one side is enough");
  const both = accept(a, 0, "theirs");
  assert.equal(textOf(both), T("l1", "l2", "ours3", "theirs3", "l4", "l5", "l6", "l7", "l8", "l9"));
  assert.deepEqual(both.chunks[0].order, ["ours", "theirs"]);
  const rev = accept(accept(s, 0, "theirs"), 0, "ours");
  assert.equal(textOf(rev), T("l1", "l2", "theirs3", "ours3", "l4", "l5", "l6", "l7", "l8", "l9"));
  // accepting a side twice changes nothing; the other side replaces after the first was ignored
  assert.equal(textOf(accept(a, 0, "ours")), textOf(a));
  const swap = accept(ignore(a, 0, "ours"), 0, "theirs");
  assert.equal(textOf(swap), nine({ 3: "theirs3" }));
  consistent(both);
  consistent(rev);
});

test("accepting moves the blocks after it", () => {
  const s = build(nine(), T("l1", "o2a", "o2b", "o2c", "l3", "l4", "l5", "l6", "ours7", "l8", "l9"), nine({ 2: "t2", 7: "theirs7" }));
  assert.deepEqual(s.chunks.map((c) => c.kind), ["conflict", "conflict"]);
  const a = accept(s, 0, "ours");
  assert.equal(a.lines.length, 12);
  const b = accept(a, 1, "theirs");
  assert.equal(textOf(b), T("l1", "o2a", "o2b", "o2c", "l3", "l4", "l5", "l6", "theirs7", "l8", "l9"));
  assert.equal(remainingConflicts(b), 0);
  consistent(b);
});

test("ignoring a change takes it out of the result", () => {
  const s = build(nine(), nine({ 3: "ours3" }), nine({ 6: "theirs6" }));
  const i = ignore(s, 0, "ours");
  assert.equal(textOf(i), nine({ 6: "theirs6" }));
  assert.equal(i.chunks[0].s.ours, "ignored");
  // it can be taken after all
  assert.equal(textOf(accept(i, 0, "ours")), nine({ 3: "ours3", 6: "theirs6" }));
  // a conflict whose two sides are both ignored is settled with the base; with one side ignored it is still open
  const c = build(nine(), nine({ 3: "o" }), nine({ 3: "t" }));
  assert.equal(remainingConflicts(ignore(c, 0, "ours")), 1);
  const both = ignore(ignore(c, 0, "ours"), 0, "theirs");
  assert.equal(remainingConflicts(both), 0);
  assert.equal(textOf(both), nine());
  // ignoring one of two applied sides leaves the other
  const two = accept(accept(c, 0, "ours"), 0, "theirs");
  assert.equal(textOf(ignore(two, 0, "ours")), nine({ 3: "t" }));
  assert.equal(textOf(ignore(two, 0, "theirs")), nine({ 3: "o" }));
});

test("a block can be reset to the base", () => {
  const s = build(nine(), nine({ 3: "o" }), nine({ 3: "t" }));
  const r = resetChunk(accept(s, 0, "ours"), 0);
  assert.equal(textOf(r), nine());
  assert.deepEqual(r.chunks[0].s, { ours: "pending", theirs: "pending" });
  assert.equal(remainingConflicts(r), 1);
  const o = resetChunk(build(nine(), nine({ 3: "o" }), nine()), 0);
  assert.equal(textOf(o), nine());
  assert.deepEqual(o.chunks[0].s, { ours: "pending", theirs: "none" });
});

test("applying the changes that do not conflict, from one side or from both", () => {
  const none = build(nine(), nine({ 2: "o2", 8: "o8" }), nine({ 5: "t5", 8: "t8" }), { autoApply: "none" });
  assert.equal(textOf(none), nine());
  assert.deepEqual(none.chunks.map((c) => c.kind), ["ours", "theirs", "conflict"]);
  assert.equal(textOf(applyNonConflicting(none, "ours")), nine({ 2: "o2" }));
  assert.equal(textOf(applyNonConflicting(none, "theirs")), nine({ 5: "t5" }));
  const both = applyNonConflicting(none, "both");
  assert.equal(textOf(both), nine({ 2: "o2", 5: "t5" }));
  assert.equal(remainingConflicts(both), 1, "the conflict is left");
  // it is what the first build does
  assert.equal(textOf(build(nine(), nine({ 2: "o2", 8: "o8" }), nine({ 5: "t5", 8: "t8" }))), textOf(both));
  consistent(both);
});

test("accept all: the result is that version, whole", () => {
  const ours = nine({ 2: "o2", 3: "o3", 8: "o8" });
  const theirs = T("l1", "t2", "l4", "l5", "t5a", "t5b", "l6", "l7", "l8", "l9", "end");
  const s = build(nine(), ours, theirs);
  const o = acceptAll(s, "ours");
  const t = acceptAll(s, "theirs");
  assert.equal(textOf(o), ours);
  assert.equal(textOf(t), theirs);
  assert.equal(remainingConflicts(o), 0);
  assert.equal(remainingConflicts(t), 0);
  consistent(o);
  consistent(t);
  // and it can go on from there
  const x = accept(o, 0, "theirs");
  assert.notEqual(textOf(x), ours);
  consistent(x);
});

test("typing in the result: blocks it touches count as settled, the ones after it move", () => {
  const s = build(nine(), nine({ 3: "o3", 8: "o8" }), nine({ 3: "t3", 8: "t8" }));
  assert.equal(s.chunks.length, 2);
  // a line typed in the first conflict
  const lines = s.lines.slice();
  lines[2] = "mine3";
  const a = edit(s, joinText(lines));
  assert.equal(a.chunks[0].manual, true);
  assert.equal(isSettled(a.chunks[0]), true);
  assert.equal(a.chunks[1].manual, false);
  assert.deepEqual(a.chunks[1].result, s.chunks[1].result);
  // two lines added before the first: both move
  const b = edit(s, "x\ny\n" + textOf(s));
  assert.deepEqual(b.chunks.map((c) => c.result), s.chunks.map((c) => [c.result[0] + 2, c.result[1] + 2]));
  assert.equal(b.chunks.every((c) => !c.manual), true);
  // lines added between them: only the second moves
  const withMid = textOf(s).replace("l5\n", "l5\nnew\nnew2\n");
  const c = edit(s, withMid);
  assert.deepEqual(c.chunks[0].result, s.chunks[0].result);
  assert.deepEqual(c.chunks[1].result, [s.chunks[1].result[0] + 2, s.chunks[1].result[1] + 2]);
  // a block grows when typed into and then takes a side again as a whole
  const grown = edit(s, textOf(s).replace("l3\n", "mine3a\nmine3b\n"));
  assert.equal(grown.chunks[0].manual, true);
  assert.equal(grown.chunks[0].result[1] - grown.chunks[0].result[0], 2);
  // typing right after the last line of a block is outside of it
  const after = edit(s, textOf(s).replace("l3\n", "l3\nmore\nlines\n"));
  assert.equal(after.chunks[0].manual, false);
  assert.deepEqual(after.chunks[0].result, s.chunks[0].result);
  const back = accept(grown, 0, "ours");
  assert.equal(back.chunks[0].manual, false);
  assert.equal(textOf(back), textOf(accept(s, 0, "ours")));
  consistent(back);
  // typing at the very start or end of a block's neighbours leaves it alone
  const edge = edit(s, "first\n" + textOf(s));
  assert.equal(edge.chunks[0].manual, false);
});

test("an edit across several blocks keeps the ranges in order", () => {
  const s = build(nine(), nine({ 2: "o2", 4: "o4", 6: "o6", 8: "o8" }), nine({ 2: "t2", 4: "t4", 6: "t6", 8: "t8" }));
  assert.equal(s.chunks.length, 4);
  // everything from line 3 to line 7 is replaced by one line
  const lines = s.lines;
  const n = [...lines.slice(0, 2), "gone", ...lines.slice(8)];
  const e = edit(s, joinText(n));
  check(e);
  assert.equal(e.chunks.filter((c) => c.manual).length, 3);
  assert.equal(e.chunks[0].manual, false);
});

test("empty blocks: typing next to them does not settle them", () => {
  const s = build(T("a", "b"), T("a", "ours", "b"), T("a", "theirs", "b"));
  assert.deepEqual(s.chunks[0].result, [1, 1]);
  const typed = edit(s, T("a", "x", "b"));
  check(typed);
  assert.equal(typed.chunks[0].manual, false, "an insertion at the place of an empty block is not in it");
  assert.deepEqual(typed.chunks[0].result, [1, 1]);
  // replacing the lines around it does
  const over = edit(s, "z\n");
  assert.equal(over.chunks[0].manual, true);
  check(over);
});

test("random edits keep the blocks consistent", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let round = 0; round < 60; round++) {
    const base = Array.from({ length: 30 }, (_, i) => `l${i}`);
    const ours = base.map((l, i) => (rnd() < 0.2 ? `o${i}` : l));
    const theirs = base.map((l, i) => (rnd() < 0.2 ? `t${i}` : l));
    let s = build(base.join("\n"), ours.join("\n"), theirs.join("\n"));
    for (let step = 0; step < 12; step++) {
      const r = rnd();
      if (r < 0.5) {
        const lines = s.lines.slice();
        const at = Math.floor(rnd() * (lines.length + 1));
        const del = Math.floor(rnd() * 4);
        const ins = Array.from({ length: Math.floor(rnd() * 3) }, (_, k) => `e${round}-${step}-${k}`);
        lines.splice(at, del, ...ins);
        s = edit(s, joinText(lines));
        check(s);
      } else if (s.chunks.length) {
        const id = Math.floor(rnd() * s.chunks.length);
        const side = rnd() < 0.5 ? "ours" : "theirs";
        const op = rnd();
        s = op < 0.5 ? accept(s, id, side) : op < 0.8 ? ignore(s, id, side) : resetChunk(s, id);
        check(s);
      }
    }
    // blocks nobody typed in still hold what the sides they took say
    for (const c of s.chunks) if (!c.manual) assert.deepEqual(s.lines.slice(c.result[0], c.result[1]), expected(s, c));
  }
});

test("the panes are aligned through the blocks", () => {
  const s = build(nine(), T("l1", "o2a", "o2b", "o2c", "l3", "l4", "l5", "l6", "l7", "l8", "l9"), nine({ 2: "t2" }), { autoApply: "none" });
  const a = anchors(s);
  assert.deepEqual(a[0], [0, 0, 0]);
  assert.deepEqual(a[a.length - 1], [s.docs.ours.length, s.lines.length, s.docs.theirs.length]);
  for (let i = 1; i < a.length; i++) for (let k = 0; k < 3; k++) assert.ok(a[i][k] >= a[i - 1][k]);
  // before the block the panes line up; after it the left one is 2 lines ahead of the result
  assert.deepEqual(align(a, 1, 0), [0, 0, 0]);
  assert.deepEqual(align(a, 1, 5), [7, 5, 5]);
  assert.deepEqual(align(a, 0, 7), [7, 5, 5]);
  assert.deepEqual(align(a, 2, 5), [7, 5, 5]);
  // inside the block the position is spread over its lines
  const mid = align(a, 0, 2);
  assert.ok(mid[1] > 1 && mid[1] < 2);
  // past the end
  assert.equal(align(a, 1, 99)[0] >= s.docs.ours.length - 1, true);
});

test("navigation: the open conflicts first, then what is left to take, then all", () => {
  const s = build(nine(), nine({ 2: "o2", 5: "o5", 8: "o8" }), nine({ 2: "t2", 8: "t8" }));
  assert.deepEqual(s.chunks.map((c) => c.kind), ["conflict", "ours", "conflict"]);
  assert.deepEqual(navigation(s), [0, 2]);
  const one = accept(s, 0, "ours");
  assert.deepEqual(navigation(one), [2]);
  const all = accept(one, 2, "theirs");
  // nothing open: the changes that can still be taken (the other side of the conflicts), else all
  assert.deepEqual(navigation(all), [0, 2]);
  const done = acceptAll(s, "ours");
  assert.deepEqual(navigation(done), [0, 1, 2].filter((i) => done.chunks[i].s.theirs !== "none"));
});

test("ignoring blanks does not make blocks out of blank changes", () => {
  const base = T("a", "b", "c");
  const ours = T("a", "  b  ", "c");
  assert.equal(build(base, ours, base).chunks.length, 1);
  const ws = build(base, ours, base, { ignoreWs: true });
  assert.equal(ws.chunks.length, 0);
  assert.equal(textOf(ws), ours, "the text of ours is kept");
  // both sides changed it, differing only by blanks: not a conflict
  const t = T("a", "b ", "c");
  assert.equal(build(base, ours, t).chunks[0].kind, "conflict");
  assert.equal(build(base, ours, t, { ignoreWs: true }).chunks.length, 0);
  const real = build(T("a", "b", "c"), T("a", "x  y", "c"), T("a", "x y", "c"), { ignoreWs: true });
  assert.equal(real.chunks[0].kind, "same");
});

test("a big file is merged quickly", () => {
  const n = 20000;
  const base = Array.from({ length: n }, (_, i) => `line ${i}`);
  const ours = base.slice();
  const theirs = base.slice();
  for (let i = 100; i < n; i += 400) ours[i] = `ours ${i}`;
  for (let i = 300; i < n; i += 400) theirs[i] = `theirs ${i}`;
  for (let i = 500; i < n; i += 2000) {
    ours[i] = `o ${i}`;
    theirs[i] = `t ${i}`;
  }
  const t0 = Date.now();
  const s = build(base.join("\n"), ours.join("\n"), theirs.join("\n"));
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
  assert.equal(conflictCount(s), 10);
  consistent(s);
});

// ---- against the real git ---------------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "kovra-merge3-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });

/** `git merge-file -p [flag]`: the text and the number of conflicts. */
function mergeFile(ours, base, theirs, flag) {
  writeFileSync(join(dir, "ours.txt"), ours);
  writeFileSync(join(dir, "base.txt"), base);
  writeFileSync(join(dir, "theirs.txt"), theirs);
  const r = spawnSync("git", ["merge-file", "-p", ...(flag ? [flag] : []), join(dir, "ours.txt"), join(dir, "base.txt"), join(dir, "theirs.txt")], { encoding: "utf8" });
  assert.ok(r.status !== null && r.status >= 0 && r.status < 127, `merge-file failed: ${r.stderr}`);
  return { text: r.stdout, conflicts: r.status };
}

/** Take every conflict from ours (`ours`), from theirs, or ours then theirs (`union`). */
function resolveAll(s, how) {
  let cur = s;
  for (const c of s.chunks) {
    if (c.kind !== "conflict") continue;
    if (how === "ours" || how === "union") cur = accept(cur, c.id, "ours");
    if (how === "theirs") cur = accept(cur, c.id, "theirs");
    if (how === "union") cur = accept(cur, c.id, "theirs");
  }
  return cur;
}

function compare(base, ours, theirs, label, union = true) {
  const s = build(base, ours, theirs);
  const plain = mergeFile(ours, base, theirs);
  // git splits a conflict where its two sides have lines in common and joins conflicts that lie close together: the counts can differ,
  // but there is a conflict for one exactly when there is one for the other
  const mine = conflictCount(s);
  const info = `${label}\n${JSON.stringify({ base, ours, theirs })}\n${plain.text}`;
  assert.equal(mine === 0, plain.conflicts === 0, `${info}\nconflicts: ${mine} against ${plain.conflicts}`);
  if (plain.conflicts === 0) assert.equal(textOf(s), plain.text, `${label}: the merge`);
  // whole sides taken for every conflict give the same text whichever way the conflicts are cut; ours then theirs repeats the lines the two sides share
  // when git cuts a conflict around them (random files skip it)
  for (const [how, flag] of [["ours", "--ours"], ["theirs", "--theirs"], ["union", "--union"]]) {
    if (how === "union" && !union) continue;
    assert.equal(textOf(resolveAll(s, how)), mergeFile(ours, base, theirs, flag).text, `${info}\n${how}`);
  }
  consistent(s);
  return plain.conflicts;
}

test("merges match git merge-file on hand-made files", () => {
  const cases = {
    "clean, two far changes": [nine(), nine({ 2: "o2" }), nine({ 7: "t7" })],
    "one conflict": [nine(), nine({ 3: "o3" }), nine({ 3: "t3" })],
    "two conflicts and a clean change": [nine(), nine({ 2: "o2", 5: "o5", 8: "o8" }), nine({ 2: "t2", 8: "t8" })],
    "touching changes": [nine(), nine({ 3: "o3" }), nine({ 4: "t4" })],
    "same change": [nine(), nine({ 3: "same" }), nine({ 3: "same" })],
    "insert on both sides at the same place": [nine(), T("l1", "l2", "ours", "l3", "l4", "l5", "l6", "l7", "l8", "l9"), T("l1", "l2", "theirs", "l3", "l4", "l5", "l6", "l7", "l8", "l9")],
    "delete against change": [nine(), T("l1", "l2", "l4", "l5", "l6", "l7", "l8", "l9"), nine({ 3: "t3" })],
    "added at the end": [nine(), nine() + "ours-end\n", nine() + "theirs-end\n"],
    "no final line break on one side": [nine(), nine({ 9: "o9" }).slice(0, -1), nine()],
    "both new": ["", "ours\nmore\n", "theirs\n"],
    "lines moved": [nine(), T("l2", "l3", "l1", "l4", "l5", "l6", "l7", "l8", "l9"), nine({ 8: "t8" })],
  };
  for (const [label, [b, o, t]] of Object.entries(cases)) compare(b, o, t, label);
});

/** A side's edits of the base lines: by index, replace / delete / insert after. */
function render(base, ops) {
  const out = [];
  base.forEach((l, i) => {
    const op = ops.get(i);
    if (!op) out.push(l);
    else if (op.k === "r") out.push(op.t);
    else if (op.k === "i") out.push(l, op.t);
  });
  return out.join("\n") + "\n";
}

test("merges match git merge-file on random files", () => {
  let seed = 20260125;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  let withConflicts = 0;
  let clean = 0;
  for (let round = 0; round < 120; round++) {
    const n = 12 + Math.floor(rnd() * 20);
    const base = Array.from({ length: n }, (_, i) => `line${i}`);
    const density = [0.05, 0.1, 0.2][round % 3];
    const ours = new Map();
    const theirs = new Map();
    for (let i = 0; i < n; i++) {
      const shared = rnd() < density / 3;
      const op = (tag) => {
        const r = rnd();
        return r < 0.5 ? { k: "r", t: `${tag}${i}` } : r < 0.75 ? { k: "d" } : { k: "i", t: `${tag}${i}x` };
      };
      if (shared) {
        const o = op("s");
        ours.set(i, o);
        theirs.set(i, o);
        continue;
      }
      if (rnd() < density) ours.set(i, op("o"));
      if (rnd() < density) theirs.set(i, op("t"));
    }
    const c = compare(base.join("\n") + "\n", render(base, ours), render(base, theirs), `round ${round}`, false);
    if (c) withConflicts++;
    else clean++;
  }
  assert.ok(withConflicts > 20 && clean > 20, `${withConflicts} with conflicts, ${clean} clean`);
});

test("accepting all matches git checkout --ours / --theirs in a real merge", () => {
  const repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const base = nine();
  writeFileSync(join(repo, "f.txt"), base);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "switch", "-q", "-c", "feature");
  const theirs = nine({ 2: "t2", 3: "t3", 8: "t8" });
  writeFileSync(join(repo, "f.txt"), theirs);
  git(repo, "commit", "-q", "-am", "feature");
  git(repo, "switch", "-q", "main");
  const ours = nine({ 3: "o3", 5: "o5" });
  writeFileSync(join(repo, "f.txt"), ours);
  git(repo, "commit", "-q", "-am", "main");
  assert.throws(() => git(repo, "merge", "feature"));
  // the versions come from the index stages, as the window reads them
  const stage = (n) => git(repo, "show", `:${n}:f.txt`);
  const s = build(stage(1), stage(2), stage(3));
  assert.equal(remainingConflicts(s) > 0, true);
  const withMarkers = readFileSync(join(repo, "f.txt"), "utf8");
  assert.match(withMarkers, /<<<<<<< HEAD/);
  const mine = textOf(acceptAll(s, "ours"));
  const them = textOf(acceptAll(s, "theirs"));
  git(repo, "checkout", "--ours", "--", "f.txt");
  assert.equal(readFileSync(join(repo, "f.txt"), "utf8"), mine);
  git(repo, "checkout", "--theirs", "--", "f.txt");
  assert.equal(readFileSync(join(repo, "f.txt"), "utf8"), them);
  // and git's own conflict file is what `merge-file` makes of the same three versions, so the blocks are the same ones
  git(repo, "checkout", "-m", "--", "f.txt");
  const rebuilt = readFileSync(join(repo, "f.txt"), "utf8");
  assert.equal((rebuilt.match(/^<<<<<<< /gm) ?? []).length, conflictCount(s));
});

test("a common line taken in by an edit comes back when a side is accepted", () => {
  const base = T("import a", "import b", "x = 1", "end");
  const s0 = build(base, base.replace("x = 1", "x = 2"), base.replace("x = 1", "x = 3"));
  const joined = edit(s0, T("import a", "import bx = 1", "end"));
  assert.equal(textOf(accept(joined, 0, "ours")), T("import a", "import b", "x = 2", "end"), "Backspace at the start of the block, then a side");
  assert.equal(textOf(resetChunk(joined, 0)), base);
  const back = edit(joined, base);
  assert.deepEqual([back.chunks, back.lines], [s0.chunks, s0.lines], "typed back: as if nothing had happened, also the conflict is open again");
  assert.equal(textOf(accept(back, 0, "theirs")), T("import a", "import b", "x = 3", "end"));
  // the other edge, and a selection over both neighbours
  assert.equal(textOf(accept(edit(s0, T("import a", "import b", "x = 1end")), 0, "ours")), T("import a", "import b", "x = 2", "end"));
  const over = edit(s0, T("import a", "typed", ""));
  assert.equal(textOf(over), T("import a", "typed", ""), "what was typed stays until a side is taken");
  assert.equal(textOf(accept(over, 0, "ours")), T("import a", "import b", "x = 2", "end"));
  // a neighbour that was changed on its own before keeps that change
  const own = edit(edit(s0, base.replace("import b", "import c")), T("import a", "import cx = 1", "end"));
  assert.equal(textOf(accept(own, 0, "ours")), T("import a", "import c", "x = 2", "end"));
});

test("an edit at two places at once leaves the lines between them alone", () => {
  const base = nine();
  const s = build(base, nine({ 2: "o2", 5: "o5", 8: "o8" }), nine({ 2: "t2", 5: "t5", 8: "t8" }));
  const e = edit(s, nine({ 1: "L1", 2: "typed", 8: "typed8" }));
  check(e);
  assert.deepEqual(e.chunks.map((c) => c.manual), [true, false, true]);
  assert.equal(textOf(accept(accept(e, 1, "ours"), 2, "theirs")), nine({ 1: "L1", 2: "typed", 5: "o5", 8: "t8" }));
});

test("text outside the blocks survives any sequence of edits and actions", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const int = (n) => Math.floor(rnd() * n);
  let undone = 0;
  let spanning = 0;
  for (let round = 0; round < 1500; round++) {
    const n = 6 + int(14);
    const base = Array.from({ length: n }, (_, i) => `c${i}`);
    const side = (tag) => base.flatMap((l, i) => (rnd() < 0.25 ? (rnd() < 0.3 ? [] : rnd() < 0.5 ? [`${tag}${i}`] : [`${tag}${i}`, `${tag}${i}b`]) : [l])).join("\n") + "\n";
    let s = build(base.join("\n") + "\n", side("o"), side("t"), { autoApply: rnd() < 0.5 ? "all" : "none" });
    // every line of the text between the blocks, by name; one the user replaces is no longer counted
    const inside = new Set(s.chunks.flatMap((c) => base.slice(c.base[0], c.base[1])));
    const kept = base.filter((l) => !inside.has(l));
    const changed = new Set();
    let before = null;
    for (let step = 0; step < 14; step++) {
      const r = rnd();
      const id = int(Math.max(1, s.chunks.length));
      const what = rnd() < 0.5 ? "ours" : "theirs";
      const from = s;
      if (r < 0.5) {
        // replace a run of lines, join two, split one, or type a line
        const l = s.lines;
        const p = int(l.length);
        const k = int(5);
        let next;
        if (rnd() < 0.4 && p + 1 < l.length) next = [...l.slice(0, p), l[p] + l[p + 1], ...l.slice(p + 2)];
        else next = [...l.slice(0, p), ...Array.from({ length: int(3) }, (_, i) => `u${round}_${step}_${i}`), ...l.slice(Math.min(l.length - 1, p + k))];
        s = edit(s, next.join("\n"));
        const now = new Map();
        for (const x of next) now.set(x, (now.get(x) ?? 0) + 1);
        let hit = false;
        for (const x of kept) if (l.includes(x) && !now.has(x)) (changed.add(x), (hit = true));
        if (hit) spanning++;
        before = from;
      } else if (r < 0.65 && before) {
        const text = textOf(before);
        s = edit(s, text);
        assert.equal(textOf(s), text);
        assert.deepEqual(s.chunks, before.chunks, `round ${round}: typing back gives the blocks back`);
        for (const x of kept) if (before.lines.includes(x)) changed.delete(x);
        before = null;
        undone++;
      } else {
        before = null;
        if (!s.chunks.length) continue;
        if (r < 0.8) s = accept(s, id, what);
        else if (r < 0.87) s = ignore(s, id, what);
        else if (r < 0.94) s = resetChunk(s, id);
        else s = applyNonConflicting(s, "both");
      }
      check(s);
      const must = kept.filter((x) => !changed.has(x));
      assert.deepEqual(s.lines.filter((x) => must.includes(x)), must, `round ${round}, step ${step}`);
      // and what is outside the blocks now, plus what the blocks hold for later, is all of it in order: nothing is forgotten or doubled
      if (s.chunks.every((c) => !c.manual)) for (const x of kept) assert.ok(s.lines.filter((y) => y === x).length <= 1, `${x} twice in round ${round}`);
    }
    // every block taken from a side: all common lines that an edit next to a block had taken in are back, in order
    for (const c of s.chunks) s = c.s.ours === "none" ? accept(s, c.id, "theirs") : accept(s, c.id, "ours");
    const left = s.lines.filter((x) => kept.includes(x));
    assert.deepEqual(left, kept.filter((x) => left.includes(x)), `round ${round}: order and no doubles at the end`);
  }
  assert.ok(undone > 300 && spanning > 300, `${undone} undone, ${spanning} over a neighbour`);
});
