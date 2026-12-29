// How the services of a copy are laid out by who uses whom (src/lib/net.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
const { layNet, ways } = await import("../src/lib/net.ts");
const colOf = (n, id) => n.at.get(id).col;

test("who uses stands before who is used, and a line past a column has its own place there", () => {
  const edges = [["web", "api"], ["web", "auth"], ["web", "jobs"], ["api", "auth"]];
  const n = layNet(["web", "api", "auth", "jobs", "docs"], edges);
  assert.deepEqual([colOf(n, "web"), colOf(n, "api"), colOf(n, "jobs"), colOf(n, "auth")], [0, 1, 1, 2]);
  assert.deepEqual(n.alone, ["docs"]);
  assert.equal(n.cols, 3);
  assert.equal(n.via[1].length, 1);
  assert.equal(n.via[1][0].col, 1);
  for (const id of ["api", "jobs"]) assert.ok(Math.abs(n.at.get(id).y - n.via[1][0].y) >= 52 + 8, "not under a card");
  assert.equal(new Set(["web", "api", "auth"].map((id) => n.at.get(id).y)).size, 1, "what follows each other stands in one line");
});
test("a circle, a service that uses itself and one that is not there end nothing", () => {
  const n = layNet(["a", "b", "c"], [["a", "b"], ["b", "c"], ["c", "a"], ["a", "a"], ["a", "gone"]]);
  assert.equal(n.at.size, 3);
  assert.equal(n.via.length, 5);
  assert.equal(new Set([colOf(n, "a"), colOf(n, "b"), colOf(n, "c")]).size, 3);
});
test("many in one column do not lie on each other", () => {
  const ids = ["web", ...Array.from({ length: 12 }, (_, i) => `s${i}`)];
  const n = layNet(ids, ids.slice(1).map((s) => ["web", s]));
  const ys = ids.slice(1).map((s) => n.at.get(s).y).sort((a, b) => a - b);
  for (let i = 1; i < ys.length; i++) assert.ok(ys[i] - ys[i - 1] >= 104 + 20);
  assert.ok(n.height >= 12 * 104);
});
test("nothing connected: no columns", () => {
  const n = layNet(["a", "b"], []);
  assert.deepEqual([n.cols, n.alone.length], [0, 2]);
});
test("what follows each other is joined by a straight line, and lines between the same columns turn at places of their own", () => {
  const draw = (ids, edges, moved = () => false, shift = {}) => {
    const n = layNet(ids, edges);
    return ways(n, edges, (id) => [n.at.get(id).col * 340 + (shift[id]?.[0] ?? 0), n.at.get(id).y + (shift[id]?.[1] ?? 0)], 240, moved);
  };
  const chain = draw(["web", "api", "auth"], [["web", "api"], ["web", "auth"], ["api", "auth"]]);
  assert.match(chain[0], /^M[\d. ]+L[\d. ]+$/, "one straight piece");
  assert.match(chain[2], /^M[\d. ]+L[\d. ]+$/);
  assert.ok(chain[1].includes("Q"), "the long way round has corners");
  // where each goes up or down
  const turn = (d) => d.match(/Q([\d.]+) /)[1];
  const four = draw(["web", "admin", "api", "auth"], [["web", "api"], ["web", "auth"], ["admin", "api"], ["admin", "auth"]]);
  assert.notEqual(turn(four[1]), turn(four[2]));
  // pulled to the left of what uses it: still a line, and nothing that is no number
  const back = draw(["a", "b"], [["a", "b"]], () => true, { b: [-700, 300] });
  assert.ok(!/NaN|undefined/.test(back[0] + four.join() + chain.join()));
  assert.deepEqual(draw(["a", "b"], [["a", "a"], ["a", "gone"], ["a", "b"]]).map(Boolean), [false, false, true]);
});
