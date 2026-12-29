// How the services over time are drawn (src/lib/plot.ts) and how output is read (src/output/readable.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

const { bytes, join, onLine, smooth, stack, thin, ticks, topOf } = await import("../src/lib/plot.ts");
const { Reader } = await import("../src/output/readable.ts");
const { classify } = await import("../src/lib/logmodel.ts");

const MIN = 60_000;
const run = (from, points, more = {}) => ({ from, to: null, end: null, code: null, pid: null, points, errors: [], ...more });

test("readings are averaged at fixed times, so the line keeps its shape while the window moves on", () => {
  const pts = Array.from({ length: 60 }, (_, i) => [1_000_000 + i * 5000, i % 2 ? 4 : 2, 100]);
  const a = thin(run(1_000_000, pts), "cpu", 1_000_000, 1_300_000, 20_000);
  assert.equal(a.length, 1);
  assert.ok(a[0].length >= 14 && a[0].length <= 17);
  assert.ok(a[0].slice(1, -1).every((p) => p.v === 3));
  const b = thin(run(1_000_000, pts), "cpu", 1_030_000, 1_330_000, 20_000);
  const at = new Map(a[0].map((p) => [p.t, p.v]));
  assert.ok(b[0].slice(1).every((p) => at.get(p.t) === p.v));
});

test("the line breaks where nothing was read for a while", () => {
  const r = run(0, [[100_000, 1, 1], [105_000, 1, 1], [400_000, 2, 1], [405_000, 2, 1]]);
  assert.equal(thin(r, "cpu", 0, 500_000, 5000).length, 2);
  // CPU is not known at the first reading, memory is
  const s = run(0, [[5000, null, 7], [10_000, 1, 8]]);
  assert.deepEqual([thin(s, "cpu", 0, 20_000, 5000)[0].length, thin(s, "mem", 0, 20_000, 5000)[0].length], [1, 2]);
});

test("what is new is joined to what is known, once", () => {
  const known = [run(1000, [[2000, 1, 1], [7000, 1, 1]], { errors: [3000] })];
  const next = join(known, [run(1000, [[7000, 1, 1], [12_000, 2, 2]], { to: 13_000, end: "crashed", code: 1, errors: [3000, 12_900] }), run(20_000, [])], 0);
  assert.equal(next.length, 2);
  assert.deepEqual(next[0].points.map((p) => p[0]), [2000, 7000, 12_000]);
  assert.deepEqual([next[0].errors, next[0].end, next[1].from], [[3000, 12_900], "crashed", 20_000]);
  // too old: the ended run goes
  assert.equal(join(next, [], 14_000).length, 1);
});

test("bands lie on each other, with upright edges where a service starts and stops", () => {
  const g = (...p) => p.map(([t, v]) => ({ t, v }));
  const { layers, max } = stack([[[g([0, 10], [100_000, 10])]], [[g([20_000, 5], [60_000, 5])]]], 0, 100_000, 10_000);
  assert.equal(max, 15);
  assert.ok(layers[0].shapes[0].every((p) => p.lo === 0 && p.hi === 10));
  const [b] = layers[1].shapes;
  assert.deepEqual([b[0].t, b.at(-1).t, b[0].lo, b[0].hi], [20_000, 60_000, 10, 15]);
  // two services in one band add up; it has a second shape after a pause
  const two = stack([[[g([0, 1], [10_000, 1]), g([50_000, 2], [60_000, 2])], [g([0, 4], [10_000, 4])]]], 0, 60_000, 5000).layers[0];
  assert.deepEqual([two.shapes.length, two.shapes[0][0].hi, two.shapes[1][0].hi], [2, 5, 2]);
  assert.equal(onLine(two.parts, 30_000), null);
  assert.equal(onLine(two.parts, 5000), 5);
});

test("the scale ends at a round number, the axis stands at round times", () => {
  assert.deepEqual([topOf(1.2, "cpu"), topOf(17, "cpu"), topOf(99, "cpu")], [2, 20, 100]);
  assert.equal(bytes(topOf(350 * 1048576, "mem")), "400 MB");
  assert.equal(bytes(topOf(1100 * 1048576, "mem")), "2 GB");
  const day = new Date(2026, 0, 5, 9, 3).getTime();
  const t = ticks(day, day + 60 * MIN, 8 * MIN).map((x) => new Date(x).getMinutes());
  assert.deepEqual(t, [10, 20, 30, 40, 50, 0]);
  assert.equal(smooth([[0, 5], [10, 1]]), "M0.0 5.0C5.0 5.0 5.0 1.0 10.0 1.0");
});

let id = 0;
const lines = (...texts) => {
  let prev = null;
  return texts.map((text, i) => ({ id: ++id, key: "k", seq: id, ts: 1000 + i * 10, text, level: (prev = classify(text, prev)) }));
};
const read = (...texts) => {
  const r = new Reader();
  r.add(lines(...texts));
  return r.items;
};

test("requests, structured lines and repeated lines get their place", () => {
  const a = read('INFO:     127.0.0.1:51234 - "GET /api/images?page=1 HTTP/1.1" 200 OK', 'INFO:     127.0.0.1:51235 - "GET /api/images?page=1 HTTP/1.1" 200 OK', '{"level":"info","ts":1,"msg":"order placed","id":9120}', "2026-12-25 10:00:00 INFO ready", "ready");
  assert.deepEqual(a.map((x) => x.kind), ["request", "line", "line"]);
  assert.deepEqual([a[0].method, a[0].path, a[0].status, a[0].n], ["GET", "/api/images?page=1", 200, 2]);
  assert.deepEqual([a[1].text, a[1].more], ["order placed", [["id", "9120"]]]);
  assert.deepEqual([a[2].text, a[2].n], ["ready", 2]);
});

test("an error is one card: what it says, where it is, its code", () => {
  const [py] = read("Traceback (most recent call last):", '  File "/app/venv/site-packages/uvicorn/main.py", line 587, in run', '  File "/app/run.py", line 12, in <module>', "    main()", "ValueError: no total");
  assert.deepEqual([py.kind, py.head, py.at.file, py.at.line], ["error", "ValueError: no total", "/app/run.py", 12]);
  const [rs] = read("error[E0382]: borrow of moved value: `x`", " --> src/main.rs:5:20", "  |", "4 | let y = x;", "5 | println!(\"{x}\");", "  |            ^ value borrowed here", "  |");
  assert.deepEqual([rs.at.file, rs.at.line], ["src/main.rs", 5]);
  assert.deepEqual(rs.code, [[4, "let y = x;", false], [5, 'println!("{x}");', true]]);
  const [go] = read('{"level":"error","caller":"store/pool.go:41","msg":"connect refused"}');
  assert.deepEqual([go.head, go.at.file], ["connect refused", "store/pool.go"]);
  const [js] = read("TypeError: x is undefined", "    at load (/app/node_modules/lib/a.js:1:2)", "    at main (/app/src/cart.ts:9:3)");
  assert.deepEqual([js.at.file, js.at.line], ["/app/src/cart.ts", 9]);
});

test("the same error again only counts, and lines added later go on where the last ones ended", () => {
  const r = new Reader();
  r.add(lines("ERROR boom", "", "ERROR boom", "", "fine"));
  assert.deepEqual(r.items.map((x) => [x.kind, x.n]), [["error", 2], ["line", 1]]);
  const n = r.items.length;
  r.add(lines("fine"));
  assert.equal(r.items.length, n);
  assert.equal(r.changed, n - 1, "the last one changed: it came again");
});

test("the current run begins after the line that was typed", async () => {
  const { currentRun } = await import("../src/output/readable.ts");
  const run = (cmd, ...l) => currentRun(l.map((text, i) => ({ id: i, seq: i, ts: 0, key: "k", level: null, text })), cmd).map((x) => x.text);
  assert.deepEqual(run("npm run dev", "old", "PS C:\\code\\my web> npm run dev '--' --port 1", "ready"), ["ready"]);
  assert.deepEqual(run("npm run dev", "hop\\api> npm run dev", "a", "PS C:\\x\\api> npm run dev", "b"), ["b"]);
  assert.deepEqual(run("go run .", "me@box:~/web$ go run .", "ready"), ["ready"]);
  assert.deepEqual(run("npm run dev", "$ npm run dev", "ready"), ["ready"]);
  assert.deepEqual(run("npm run dev", "src/a.test.ts > npm run dev works", "> web@1.0.0 dev", "error: npm run dev failed"), ["src/a.test.ts > npm run dev works", "> web@1.0.0 dev", "error: npm run dev failed"]);
});

test("services of a new project with the same port get ports next to each other", async () => {
  const { spreadPorts } = await import("../src/lib/project.ts");
  const r = spreadPorts([
    { name: "a", path: "", services: { x: { launcher: "node", port: 3000 }, y: { launcher: "custom", cmd: "./run", port: 3001 } } },
    { name: "b", path: "", services: { x: { launcher: "vite", port: 3000 }, z: { launcher: "vite" } } },
    { name: "c", path: "", services: { x: { launcher: "custom", cmd: "serve {{port}}", port: 3000 } } },
  ]);
  assert.deepEqual(r.flatMap((x) => Object.values(x.services).map((s) => s.port)), [3000, 3001, 3002, undefined, 3003]);
});

test("a new run does not go on with the error of the last one", async () => {
  const { LogStore } = await import("../src/lib/logmodel.ts");
  const st = new LogStore();
  const l = (seq, text) => ({ seq, ts_ms: seq, text });
  st.load("k", [l(1, "Error: boom"), l(2, "    at x (a.js:1:2)")]);
  st.startRun("k");
  st.append("k", [l(3, "npm notice run dev"), l(4, "ready")]);
  assert.deepEqual(st.lines("k").map((x) => x.level), ["error", "error", null, null]);
});
