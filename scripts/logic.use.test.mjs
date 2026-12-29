// The blocks of the process page and what counts as out of the ordinary (src/lib/use.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
const { blocks, busy, growing } = await import("../src/lib/use.ts");
const MIN = 60_000;
const MB = 1048576;
const now = 200 * MIN;
const run = (from, f) => {
  const points = [];
  for (let at = from; at <= now; at += 5000) points.push([at, ...f((at - from) / MIN)]);
  return { from, to: null, end: null, code: null, pid: null, points, errors: [] };
};

test("the blocks fill the whole and do not lie on each other", () => {
  const b = blocks([1120, 640, 590, 310, 240, 180, 150, 1].map((v, i) => ({ id: String(i), v })), 1.9);
  assert.equal(b.length, 8);
  assert.ok(Math.abs(b.reduce((n, x) => n + x.w * x.h, 0) - 10_000) < 1);
  for (const p of b) for (const q of b) if (p !== q) assert.ok(p.x + p.w <= q.x + 0.01 || q.x + q.w <= p.x + 0.01 || p.y + p.h <= q.y + 0.01 || q.y + q.h <= p.y + 0.01);
  assert.ok(b.find((x) => x.id === "0").w * b.find((x) => x.id === "0").h > b.find((x) => x.id === "3").w * b.find((x) => x.id === "3").h);
  assert.ok(Math.min(...b.map((x) => x.w * x.h)) > 300, "the smallest can still be pressed");
  assert.deepEqual(blocks([], 2), []);
  assert.deepEqual(blocks([{ id: "a", v: 0 }], 2), [{ id: "a", x: 0, y: 0, w: 100, h: 100 }]);
});
test("memory that grows and grows is told, filling up at the start is not", () => {
  const g = growing(run(now - 60 * MIN, (m) => [1, (300 + (m > 30 ? (m - 30) * 20 : 0)) * MB]), now);
  assert.equal(g.minutes, 30);
  assert.ok(g.bytes > 500 * MB);
  assert.equal(growing(run(now - 60 * MIN, (m) => [1, Math.min(900, 100 + m * 400) * MB]), now), null, "it only filled up");
  assert.equal(growing(run(now - 60 * MIN, (m) => [1, (m > 40 && m < 45 ? 300 + (m - 40) * 100 : m >= 45 ? 800 : 300) * MB]), now), null, "it grew and stays");
  assert.equal(growing(run(now - 2 * MIN, (m) => [1, m * 900 * MB]), now), null, "too short");
  assert.equal(growing({ ...run(now - 60 * MIN, (m) => [1, m * 90 * MB]), to: now }, now), null);
});
test("a core that is busy all the time is told after five minutes", () => {
  assert.deepEqual(busy(run(now - 60 * MIN, (m) => [m > 52 ? 12.5 : 1, MB]), 8, now), { cores: 1, minutes: 7 });
  assert.equal(busy(run(now - 60 * MIN, (m) => [m > 57 ? 12.5 : 1, MB]), 8, now), null);
  assert.equal(busy(run(now - 60 * MIN, () => [5, MB]), 8, now), null);
  assert.equal(busy(run(now - 20 * MIN, () => [25, MB]), 8, now).cores, 2);
});
test("what happened to a service: a start right after an end is a restart, a crash stays told", async () => {
  const { eventsOf } = await import("../src/lib/plot.ts");
  const r = (from, to, end) => ({ from, to, end, code: null, pid: null, points: [[from, 1, 10 * MB], [(to ?? now) - 1, 2, 20 * MB]], errors: [] });
  const runs = [r(0, 10 * MIN, "stopped"), r(10 * MIN + 2000, 40 * MIN, "crashed"), r(40 * MIN + 1000, 90 * MIN, "stopped"), r(100 * MIN, null, null)];
  assert.deepEqual(eventsOf(runs, 5 * MIN, now).map((e) => [e.kind, e.t / MIN]), [["restarted", 10 + 2 / 60], ["crashed", 40], ["restarted", 40 + 1 / 60], ["stopped", 90], ["started", 100]]);
  assert.equal(eventsOf(runs, 5 * MIN, now)[1].mem, 20 * MB, "where the line ended");
  assert.deepEqual(eventsOf([], 0, now), []);
});
test("the services in the order the user has put them; the ones of another copy keep their places", async () => {
  const { inOrder, placed } = await import("../src/lib/order.ts");
  const same = (x) => x;
  assert.deepEqual(inOrder(["a", "b", "c"], same, []), ["a", "b", "c"]);
  assert.deepEqual(inOrder(["a", "b", "c", "d"], same, ["c", "x", "a"]), ["c", "a", "b", "d"], "what is new comes after them");
  assert.deepEqual(placed([], ["a", "b", "c", "d"], ["c", "a"]), ["c", "b", "a", "d"], "only the moved ones change places");
  assert.deepEqual(placed(["x", "b", "a"], ["b", "a", "c"], ["c", "a", "b"]), ["x", "c", "a", "b"], "x is in another copy");
});
