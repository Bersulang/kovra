// The lane graph of the git graph dialog and the helpers around it (src/lib/gitgraph.ts). `npm run test:logic`.
import test from "node:test";
import assert from "node:assert/strict";
import { LANE_COLORS, commitMatches, envsByBranch, formatCommitDate, layoutGraph, nextMatch, refPills } from "../src/lib/gitgraph.ts";

const c = (hash, ...parents) => ({ hash, parents });
const cols = (rows) => rows.map((r) => r.col);

test("graph: a straight line is one lane, dots in column 0, nothing coming in at the top", () => {
  const g = layoutGraph([c("c", "b"), c("b", "a"), c("a")]);
  assert.deepEqual(cols(g.rows), [0, 0, 0]);
  assert.equal(g.width, 1);
  assert.deepEqual(g.rows[0].top, []);
  assert.deepEqual(g.rows[0].bottom, [{ from: 0, to: 0, color: g.rows[0].color }]);
  assert.equal(g.rows[1].top.length, 1);
  assert.deepEqual(g.rows[2].bottom, [], "a root has no line below it");
  assert.equal(new Set(g.rows.map((r) => r.color)).size, 1, "one lane keeps its colour");
  assert.ok(g.rows.every((r) => !r.merge && r.pass.length === 0));
});

test("graph: a fork opens a second lane that converges on the common parent", () => {
  //   f (feature)   m (main)
  //    \  /
  //     a
  const g = layoutGraph([c("f", "a"), c("m", "a"), c("a")]);
  assert.deepEqual(cols(g.rows), [0, 1, 0]);
  assert.notEqual(g.rows[0].color, g.rows[1].color, "the branches have different colours");
  assert.deepEqual(g.rows[1].pass, [{ col: 0, color: g.rows[0].color }], "lane 0 passes by on the left of m");
  assert.deepEqual(g.rows[2].top.map((s) => [s.from, s.to]), [[0, 0], [1, 0]], "lane 1 curves into the dot of lane 0");
  assert.equal(g.rows[2].color, g.rows[0].color);
  assert.equal(g.width, 2);
});

test("graph: a merge draws a curve to the lane of its second parent, which then runs on to the fork point", () => {
  const g = layoutGraph([c("M", "m1", "f2"), c("f2", "f1"), c("m1", "a"), c("f1", "a"), c("a")]);
  assert.equal(g.rows[0].merge, true);
  assert.deepEqual(g.rows[0].bottom.map((s) => [s.from, s.to]), [[0, 0], [0, 1]]);
  assert.deepEqual(cols(g.rows), [0, 1, 0, 1, 0]);
  assert.equal(g.rows[0].bottom[1].color, g.rows[1].color, "the merged branch keeps its colour all the way down");
  assert.equal(g.rows[1].color, g.rows[3].color);
  assert.deepEqual(g.rows[4].top.map((s) => s.from), [0, 1], "a is reached by both lanes");
  assert.equal(g.width, 2);
});

test("graph: a merge whose second parent already waits in a lane joins that lane instead of opening a new one", () => {
  const g = layoutGraph([c("t", "y"), c("M", "m", "y"), c("m", "r"), c("y", "r"), c("r")]);
  // t: lane 0 waits for y. M: nothing waits for it, lane 0 is taken -> lane 1; y already waits in lane 0
  assert.deepEqual(cols(g.rows).slice(0, 2), [0, 1]);
  assert.deepEqual(g.rows[1].bottom.map((s) => [s.from, s.to]), [[1, 1], [1, 0]]);
  assert.equal(g.rows[1].bottom[1].color, g.rows[0].color, "the line takes the colour of the lane it joins");
  assert.equal(g.width, 2);
});

test("graph: an octopus merge opens a lane for every extra parent, each with its own colour", () => {
  const g = layoutGraph([c("O", "a", "b", "d"), c("a", "r"), c("b", "r"), c("d", "r"), c("r")]);
  assert.deepEqual(g.rows[0].bottom.map((s) => [s.from, s.to]), [[0, 0], [0, 1], [0, 2]]);
  assert.equal(new Set(g.rows[0].bottom.map((s) => s.color)).size, 3);
  assert.equal(g.width, 3);
  assert.deepEqual(cols(g.rows), [0, 0, 1, 2, 0]);
  assert.deepEqual(g.rows[4].top.map((s) => s.from), [0, 1, 2], "all three converge on the root");
});

test("graph: freed lanes are reused and the width shrinks again", () => {
  const g = layoutGraph([c("M", "m1", "f"), c("f", "m1"), c("m1", "m0"), c("t", "m0"), c("m0")]);
  assert.deepEqual(cols(g.rows), [0, 1, 0, 1, 0]);
  assert.equal(g.rows[2].width, 2, "lane 1 converges here");
  const g2 = layoutGraph([c("M", "m1", "f"), c("f", "m1"), c("m1", "m0"), c("m0", "m00"), c("m00")]);
  assert.deepEqual(g2.rows.map((r) => r.width), [2, 2, 2, 1, 1]);
  const g3 = layoutGraph([c("a"), c("b", "p"), c("z"), c("p")]);
  assert.deepEqual(cols(g3.rows), [0, 0, 1, 0], "a root frees its column at once, the next tip takes it");
});

test("graph: the colours rotate over the palette and skip the ones in use", () => {
  const tips = Array.from({ length: LANE_COLORS + 2 }, (_, i) => c(`t${i}`, "root"));
  const g = layoutGraph([...tips, c("root")]);
  assert.equal(new Set(g.rows.slice(0, LANE_COLORS).map((r) => r.color)).size, LANE_COLORS);
  assert.ok(g.rows.every((r) => r.color >= 0 && r.color < LANE_COLORS));
  assert.equal(g.width, LANE_COLORS + 2);
});

test("graph: rows do not depend on the commits after them (a page can be appended)", () => {
  const all = [c("M", "m1", "f2"), c("f2", "f1"), c("m1", "a"), c("f1", "a"), c("a", "z"), c("z")];
  const full = layoutGraph(all);
  for (let n = 1; n < all.length; n++) {
    const part = layoutGraph(all.slice(0, n));
    for (let i = 0; i < n; i++) {
      const { width: _w, ...a } = part.rows[i];
      const { width: _x, ...b } = full.rows[i];
      assert.deepEqual(a, b, `row ${i} of prefix ${n}`);
    }
  }
});

test("graph: an empty history and a parent that is not loaded", () => {
  assert.deepEqual(layoutGraph([]), { rows: [], width: 0 });
  const g = layoutGraph([c("b", "a")]);
  assert.equal(g.rows[0].bottom.length, 1, "the line runs on to the bottom edge");
});

test("search: message, author, email and hash prefix", () => {
  const k = { hash: "abc1234def", subject: "Fix the Login redirect", author: "Zhang San", email: "zs@example.com" };
  assert.ok(commitMatches(k, ""));
  assert.ok(commitMatches(k, "login"));
  assert.ok(commitMatches(k, " zhang "));
  assert.ok(commitMatches(k, "EXAMPLE.com"));
  assert.ok(commitMatches(k, "abc12"));
  assert.ok(!commitMatches(k, "1234"), "a hash matches by its start only");
  assert.ok(!commitMatches(k, "nothing"));
});

test("search: next / previous match wraps around", () => {
  const m = [false, true, false, false, true];
  assert.equal(nextMatch(m, -1, 1), 1);
  assert.equal(nextMatch(m, 1, 1), 4);
  assert.equal(nextMatch(m, 4, 1), 1);
  assert.equal(nextMatch(m, 1, -1), 4);
  assert.equal(nextMatch(m, -1, -1), 4);
  assert.equal(nextMatch([false, false], 0, 1), -1);
  assert.equal(nextMatch([], -1, 1), -1);
});

test("date: this year with time, other years date only", () => {
  const now = new Date(2026, 10, 24, 12, 0).getTime();
  const at = (y, mo, d, h, mi) => Math.floor(new Date(y, mo - 1, d, h, mi).getTime() / 1000);
  assert.equal(formatCommitDate(at(2026, 3, 5, 9, 7), now), "03/05 09:07");
  assert.equal(formatCommitDate(at(2025, 12, 31, 23, 59), now), "2025/12/31");
});

test("refs: HEAD first, then local, remote, tag; the checked-out branch is the HEAD pill; environments mark their branches", () => {
  const refs = [
    { name: "v1.0", kind: "tag", target: "h1" },
    { name: "origin/main", kind: "remote", target: "h1" },
    { name: "main", kind: "local", target: "h1" },
    { name: "feat/x", kind: "local", target: "h1" },
    { name: "dev", kind: "local", target: "h2" },
  ];
  const m = refPills(refs, { hash: "h1", branch: "main", detached: false }, { "feat/x": ["682-login"], main: ["主环境"] });
  assert.deepEqual(m.get("h1").map((p) => [p.kind, p.label]), [["head", "main"], ["local", "feat/x"], ["remote", "origin/main"], ["tag", "v1.0"]]);
  assert.deepEqual(m.get("h1")[0].envs, ["主环境"]);
  assert.deepEqual(m.get("h1")[1].envs, ["682-login"]);
  assert.deepEqual(m.get("h2").map((p) => p.kind), ["local"]);
  const d = refPills(refs, { hash: "h2", branch: null, detached: true }, {});
  assert.deepEqual(d.get("h2").map((p) => [p.kind, p.label]), [["head", "h2"], ["local", "dev"]]);
  assert.ok(d.get("h1").every((p) => p.kind !== "head"), "a detached HEAD does not turn a branch into the HEAD pill");
});

test("refs: environments by branch", () => {
  const envs = [
    { name: "主环境", members: [{ repo: "web", worktree: "C:/w", branch: "main" }, { repo: "api", worktree: "C:/a", branch: "main" }] },
    { name: "682-login", members: [{ repo: "web", worktree: "C:/w2", branch: "feat/login" }, { repo: "api", worktree: null, branch: null }] },
    { name: "x", members: [{ repo: "web", worktree: "C:/w3", branch: "main" }] },
  ];
  assert.deepEqual(envsByBranch(envs, "web"), { main: ["主环境", "x"], "feat/login": ["682-login"] });
  assert.deepEqual(envsByBranch(envs, "api"), { main: ["主环境"] });
});
