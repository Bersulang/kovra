// The line diff of the Git page and the patch of the ticked blocks (src/lib/diffmodel.ts). `npm run test:logic`.
// The patches are checked against the real git (`git apply --cached` in a temp repository).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySelected, blockRows, buildPatch, buildRows, computeDiff, joinLines, revertBlock, splitLines, stats, textSig, wordSegs } from "../src/lib/diffmodel.ts";

const lines = (n, f = (i) => `line ${i}`) => Array.from({ length: n }, (_, i) => f(i + 1)).join("\n") + "\n";
const blocks = (a, b) => computeDiff(a, b).blocks.map((x) => [x.oldStart, x.oldCount, x.newStart, x.newCount]);

test("lines keep their line breaks, also the missing one at the end", () => {
  assert.deepEqual(splitLines(""), []);
  assert.deepEqual(splitLines("a"), [{ text: "a", eol: "" }]);
  assert.deepEqual(splitLines("a\r\nb\nc"), [
    { text: "a", eol: "\r\n" },
    { text: "b", eol: "\n" },
    { text: "c", eol: "" },
  ]);
  for (const s of ["", "a", "a\n", "a\r\nb\r\n", "a\r\nb\nc", "\n\n", "x\r\n\r\ny"]) assert.equal(joinLines(splitLines(s)), s);
});

test("blocks: changes, insertions, deletions and the ends of the file", () => {
  assert.deepEqual(blocks("a\nb\nc\n", "a\nb\nc\n"), []);
  assert.deepEqual(blocks("a\nb\nc\n", "a\nB\nc\n"), [[1, 1, 1, 1]]);
  assert.deepEqual(blocks("a\nb\nc\n", "a\nb\nx\ny\nc\n"), [[2, 0, 2, 2]]);
  assert.deepEqual(blocks("a\nb\nc\n", "a\nc\n"), [[1, 1, 1, 0]]);
  assert.deepEqual(blocks("", "a\nb\n"), [[0, 0, 0, 2]]);
  assert.deepEqual(blocks("a\nb\n", ""), [[0, 2, 0, 0]]);
  assert.deepEqual(blocks("a\nb\nc\nd\ne\n", "A\nb\nc\nd\nE\n"), [
    [0, 1, 0, 1],
    [4, 1, 4, 1],
  ]);
  assert.deepEqual(stats(computeDiff("a\nb\nc\n", "a\nx\ny\n")), { added: 2, removed: 2 });
});

test("a missing line break at the end of the file is a change of that line; a different line break alone is not", () => {
  assert.deepEqual(blocks("a\nb", "a\nb\n"), [[1, 1, 1, 1]]);
  assert.deepEqual(blocks("a\r\nb\r\n", "a\nb\n"), []);
});

test("ignoring whitespace hides blocks that only differ in it", () => {
  assert.equal(computeDiff("a  b\n  c\n", "a b\nc\n", { ignoreWs: true }).blocks.length, 0);
  assert.equal(computeDiff("a  b\n  c\n", "a b\nc\n").blocks.length, 1);
});

test("rows: unchanged lines between blocks fold, and a fold can be opened", () => {
  const a = lines(40);
  const b = a.replace("line 3\n", "line three\n").replace("line 37\n", "line thirty-seven\n");
  const m = computeDiff(a, b);
  const rows = buildRows(m, "side");
  const folds = rows.filter((r) => r.type === "fold");
  assert.equal(folds.length, 1);
  // lines 1-2 and 4-6 around the first block, 34-36 and 38-40 around the second: 13 lines shown, 40 - 2 = 38 unchanged in all
  assert.equal(rows.filter((r) => r.type === "ctx").length, 2 + 3 + 3 + 3);
  assert.equal(folds[0].hidden, 38 - (2 + 3 + 3 + 3));
  const opened = buildRows(m, "side", new Set([folds[0].id]));
  assert.equal(opened.filter((r) => r.type === "fold").length, 0);
  assert.equal(opened.filter((r) => r.type === "ctx").length, 38);
  // a short unchanged run is shown, not folded
  const small = buildRows(computeDiff(lines(12), lines(12).replace("line 2\n", "x\n").replace("line 11\n", "y\n")), "side");
  assert.equal(small.filter((r) => r.type === "fold").length, 0);
  assert.deepEqual(buildRows(computeDiff("a\n", "a\n"), "side"), []);
  // a change far from the start folds the top of the file too
  const late = buildRows(computeDiff(lines(30), lines(30).replace("line 25\n", "x\n")), "unified");
  assert.equal(late[0].type, "fold");
  assert.equal(late[0].hidden, 24 - 3);
});

test("rows: side by side pairs lines, unified lists the removed ones first; numbers count from 1", () => {
  const m = computeDiff("a\nb\nc\nd\n", "a\nB\nC\nX\nd\n");
  const side = buildRows(m, "side");
  const chg = side.filter((r) => r.type === "chg");
  assert.deepEqual(
    chg.map((r) => [r.l?.text ?? null, r.r?.text ?? null]),
    [
      ["b", "B"],
      ["c", "C"],
      [null, "X"],
    ],
  );
  assert.deepEqual(
    chg.map((r) => r.first),
    [true, false, false],
  );
  assert.equal(chg[0].l.no, 2);
  assert.equal(chg[2].r.no, 4);
  const uni = buildRows(m, "unified").filter((r) => r.type === "chg");
  assert.deepEqual(
    uni.map((r) => (r.l ? `-${r.l.text}` : `+${r.r.text}`)),
    ["-b", "-c", "+B", "+C", "+X"],
  );
  assert.deepEqual(
    blockRows(side).map((x) => x.block),
    [0],
  );
});

test("words: only the words that differ are marked, and lines with little in common are not", () => {
  const w = wordSegs("const total = price * count;", "const total = price * quantity;");
  assert.deepEqual(
    w.a.filter((s) => s.changed).map((s) => s.text),
    ["count"],
  );
  assert.deepEqual(
    w.b.filter((s) => s.changed).map((s) => s.text),
    ["quantity"],
  );
  assert.equal(w.a.map((s) => s.text).join(""), "const total = price * count;");
  assert.equal(wordSegs("aaaa bbbb", "xxxx yyyy zzzz wwww"), null);
  assert.equal(wordSegs("", "x"), null);
});

test("signature changes with either text", () => {
  assert.notEqual(textSig("a", "b"), textSig("a", "c"));
  assert.notEqual(textSig("a", "b"), textSig("x", "b"));
  assert.equal(textSig("a", "b"), textSig("a", "b"));
});

test("revert: a block goes back to the old text and the others stay", () => {
  const a = "a\nb\nc\nd\ne\n";
  const b = "a\nB\nc\nD\nX\ne\n";
  const m = computeDiff(a, b);
  assert.equal(revertBlock(m, 0), "a\nb\nc\nD\nX\ne\n");
  assert.equal(revertBlock(m, 1), "a\nB\nc\nd\ne\n");
  assert.equal(revertBlock(computeDiff("a\n", "a\nb\n"), 0), "a\n");
  assert.equal(revertBlock(computeDiff("a\r\nb\r\n", "a\r\nx\r\n"), 0), "a\r\nb\r\n");
  // the old last line had no break: it is back as it was
  assert.equal(revertBlock(computeDiff("a\nb", "a\nB\nc\n"), 0), "a\nb");
});

test("patch: shape of a single block, with context and counts", () => {
  const a = lines(10);
  const m = computeDiff(a, a.replace("line 5\n", "five\n"));
  const p = buildPatch("src/a.txt", m, new Set([0]));
  assert.equal(p, "diff --git a/src/a.txt b/src/a.txt\n--- a/src/a.txt\n+++ b/src/a.txt\n@@ -2,7 +2,7 @@\n line 2\n line 3\n line 4\n-line 5\n+five\n line 6\n line 7\n line 8\n");
  assert.equal(buildPatch("a.txt", m, new Set()), null);
  const q = buildPatch('a b/"q".txt', m, new Set([0]));
  assert.ok(q.startsWith('diff --git "a/a b/\\"q\\".txt" "b/a b/\\"q\\".txt"\n'));
});

// ---- against the real git ----

const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "core.autocrlf=false", "-c", "user.name=T", "-c", "user.email=t@x", ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
const gitIn = (dir, input, ...args) => execFileSync("git", ["-C", dir, "-c", "core.autocrlf=false", ...args], { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });

function withRepo(fn) {
  const dir = mkdtempSync(join(tmpdir(), "kovra-diff-"));
  try {
    git(dir, "init", "-q", "-b", "main");
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Commit `oldText`, make a patch for `selected` against it, apply it to the index and compare with what the model says. */
function check(dir, oldText, newText, selected) {
  writeFileSync(join(dir, "f.txt"), oldText);
  git(dir, "add", "f.txt");
  git(dir, "commit", "-q", "--allow-empty", "-m", "x");
  const m = computeDiff(oldText, newText);
  const patch = buildPatch("f.txt", m, selected);
  if (patch) gitIn(dir, patch, "apply", "--cached", "--whitespace=nowarn", "-");
  const staged = execFileSync("git", ["-C", dir, "show", ":f.txt"], { encoding: "buffer" }).toString("utf8");
  assert.equal(staged, applySelected(m, selected), `index after applying the patch\n${patch}`);
  git(dir, "reset", "-q", "--hard");
  return { m, patch };
}

test("patch applies with git for every subset of the blocks, hunks shared or apart", () => {
  withRepo((dir) => {
    const a = lines(60);
    // blocks at 3, 6 (the same hunk as the first), 30, 32 and 58
    const b = a.replace("line 3\n", "three\n").replace("line 6\n", "six\nsix and a half\n").replace("line 30\n", "").replace("line 32\n", "thirty-two\n").replace("line 58\n", "fifty-eight\n");
    const m = computeDiff(a, b);
    assert.ok(m.blocks.length >= 4);
    const n = m.blocks.length;
    for (let mask = 0; mask < 1 << n; mask++) {
      const sel = new Set(m.blocks.filter((_, i) => mask & (1 << i)).map((x) => x.id));
      check(dir, a, b, sel);
    }
  });
});

test("patch: the ends of the file, empty files, a missing last line break and CRLF", () => {
  withRepo((dir) => {
    const cases = [
      ["a\nb\nc\n", "X\na\nb\nc\nY\n"],
      ["a\nb\nc\n", "b\n"],
      ["a\nb\nc\n", ""],
      ["", "a\nb\n"],
      ["a\nb", "a\nb\nc"],
      ["a\nb\n", "a\nb"],
      ["a\nb\nc", "a\nB\nc"],
      ["a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\nd\r\n"],
      ["a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\r\ni\r\n", "A\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\r\nI\r\n"],
      ["x\n", "x\n\n\n"],
      [lines(12), lines(12).replace("line 1\n", "").replace("line 12\n", "")],
    ];
    for (const [a, b] of cases) {
      const m = computeDiff(a, b);
      const n = m.blocks.length;
      for (let mask = 1; mask < 1 << n; mask++) check(dir, a, b, new Set(m.blocks.filter((_, i) => mask & (1 << i)).map((x) => x.id)));
      // all blocks give the new text (with the file's own line breaks), none the old one
      assert.equal(applySelected(m, new Set(m.blocks.map((x) => x.id))), b);
      assert.equal(applySelected(m, new Set()), a);
    }
  });
});

test("patch: random edits, random selections (seeded)", () => {
  let seed = 12345;
  const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  withRepo((dir) => {
    for (let round = 0; round < 40; round++) {
      const old = Array.from({ length: 5 + Math.floor(rnd() * 40) }, (_, i) => `row ${i} ${"x".repeat(i % 5)}`);
      const next = [...old];
      for (let k = 0; k < 1 + Math.floor(rnd() * 6); k++) {
        const at = Math.floor(rnd() * (next.length + 1));
        const r = rnd();
        if (r < 0.4) next.splice(at, 0, `new ${round}-${k}`);
        else if (r < 0.7 && next.length) next.splice(Math.min(at, next.length - 1), 1);
        else if (next.length) next[Math.min(at, next.length - 1)] = `changed ${round}-${k}`;
      }
      const eol = rnd() < 0.3 ? "\r\n" : "\n";
      const tail = rnd() < 0.2 ? "" : eol;
      const a = old.join(eol) + (old.length ? tail : "");
      const b = next.join(eol) + (next.length ? tail : "");
      const m = computeDiff(a, b);
      const sel = new Set(m.blocks.filter(() => rnd() < 0.5).map((x) => x.id));
      check(dir, a, b, sel);
    }
  });
});

test("mixed line endings: each line keeps its own, in a partial commit and in a block that is put back", () => {
  let seed = 99;
  const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const eol = () => (rnd() < 0.5 ? "\n" : "\r\n");
  const mixed = (ls) => new Set(ls.map((l) => (l.endsWith("\r\n") ? 2 : 1))).size > 1;
  let commits = 0;
  let reverts = 0;
  withRepo((dir) => {
    for (let round = 0; round < 400; round++) {
      const old = Array.from({ length: 4 + Math.floor(rnd() * 25) }, (_, i) => `row ${i}${eol()}`);
      // the lines of the new text; `src`: the old line it is
      const next = old.map((text, src) => ({ text, src }));
      for (let k = 0; k < 1 + Math.floor(rnd() * 5); k++) {
        const at = Math.floor(rnd() * next.length);
        const r = rnd();
        if (r < 0.4) next.splice(at, 0, { text: `new ${round}-${k}${eol()}`, src: -1 });
        else if (r < 0.65 && next.length > 1) next.splice(at, 1);
        else next[at] = { text: `changed ${round}-${k}${eol()}`, src: -1 };
      }
      if (!mixed(old) || !mixed(next.map((l) => l.text))) continue;
      const a = old.join("");
      const b = next.map((l) => l.text).join("");
      const m = computeDiff(a, b);
      const sel = new Set(m.blocks.filter(() => rnd() < 0.5).map((x) => x.id));
      // (git is asked now and then: a process each time is slow)
      const ask = round % 25 === 0;
      if (ask) check(dir, a, b, sel);
      // what git has in the index is made of the exact lines of the two texts
      const want = [];
      let oi = 0;
      for (const x of m.blocks) {
        want.push(...old.slice(oi, x.oldStart), ...(sel.has(x.id) ? next.slice(x.newStart, x.newStart + x.newCount).map((l) => l.text) : old.slice(x.oldStart, x.oldStart + x.oldCount)));
        oi = x.oldStart + x.oldCount;
      }
      want.push(...old.slice(oi));
      assert.equal(applySelected(m, sel), want.join(""), `round ${round}`);
      if (sel.size) commits++;
      for (const x of m.blocks) {
        const text = [...next.slice(0, x.newStart).map((l) => l.text), ...old.slice(x.oldStart, x.oldStart + x.oldCount), ...next.slice(x.newStart + x.newCount).map((l) => l.text)].join("");
        assert.equal(revertBlock(m, x.id), text, `round ${round}, block ${x.id} put back`);
        reverts++;
        if (!ask || x.id) continue;
        // and git agrees: taking the change of the block out of the file with `git apply -R`
        writeFileSync(join(dir, "f.txt"), b);
        const one = computeDiff(text, b);
        const patch = buildPatch("f.txt", one, new Set(one.blocks.map((y) => y.id)));
        if (patch) gitIn(dir, patch, "apply", "-R", "--whitespace=nowarn", "-");
        assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), text);
      }
    }
    git(dir, "reset", "-q", "--hard");
  });
  assert.ok(commits > 60 && reverts > 150, `${commits} commits, ${reverts} reverts`);
  // a file of one kind on each side: the conversion of autocrlf, in both directions
  assert.equal(revertBlock(computeDiff("a\nb\nc\n", "a\r\nB\r\nc\r\n"), 0), "a\r\nb\r\nc\r\n");
  assert.equal(applySelected(computeDiff("a\nb\nc\n", "a\r\nB\r\nc\r\n"), new Set([0])), "a\nB\nc\n");
});
