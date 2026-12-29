// What a program that waits asks (src/lib/ask.ts), and the output of tools of different languages (src/output/readable.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
const { answerOf, askOf } = await import("../src/lib/ask.ts");
const { Reader } = await import("../src/output/readable.ts");
const { classify } = await import("../src/lib/logmodel.ts");
let id = 0;
const read = (...texts) => {
  const r = new Reader();
  let prev = null;
  r.add(texts.map((text, i) => ({ id: ++id, key: "k", seq: id, ts: 1000 + i * 10, text, level: (prev = classify(text, prev)) })));
  return r.items;
};

test("yes or no, a word, a password", () => {
  assert.deepEqual(askOf(["Port 3000 is in use", "? Use port 3001 instead? (Y/n) "]), { q: "Use port 3001 instead?", kind: "yn" });
  assert.equal(askOf(["Proceed [y/N]: "]).kind, "yn");
  assert.deepEqual(askOf(["Enter migration name: "]), { q: "Enter migration name:", kind: "text" });
  assert.equal(askOf(["me@box's password: "]).kind, "secret");
  assert.equal(answerOf({ q: "", kind: "yn" }, "n"), "n\r");
});
test("a list: the marked line, the ones around it, and the keys that go to another", () => {
  const a = askOf(["starting", "? Select a device › - Use arrow-keys. Return to submit.", "❯   Pixel 9", "    iPhone 17", "    Chrome"]);
  assert.deepEqual([a.kind, a.options, a.at], ["list", ["Pixel 9", "iPhone 17", "Chrome"], 0]);
  assert.equal(answerOf(a, "Chrome"), "\x1b[B\x1b[B\r");
  assert.equal(answerOf({ ...a, at: 2 }, "Pixel 9"), "\x1b[A\x1b[A\r");
});
test("output that only looks like it asks nothing", () => {
  for (const l of [["GET /health 200"], ["PS C:\\code\\web> "], ["me@box:~/web$ "], ["ready in 300 ms"], ["  ➜  Local:   http://localhost:5173/"], [""], []]) assert.equal(askOf(l), null, l.join("|"));
});

test("requests of Gin, Rails, Next and pino, with the time they took", () => {
  const one = (...l) => read(...l).filter((x) => x.kind === "request").map((x) => [x.method, x.path, x.status, x.ms]);
  assert.deepEqual(one('[GIN] 2026/12/28 - 15:24:40 | 500 |   12.5ms |       127.0.0.1 | GET      "/ping"'), [["GET", "/ping", 500, 12.5]]);
  assert.deepEqual(one('Started GET "/posts" for ::1 at 2026-12-28 15:24:40 +0800', "Completed 200 OK in 18ms (Views: 12.1ms)"), [["GET", "/posts", 200, 18]]);
  assert.deepEqual(one(" POST /api/login 401 in 1288ms"), [["POST", "/api/login", 401, 1288]]);
  assert.deepEqual(one('{"level":30,"req":{"method":"GET","url":"/a"},"res":{"statusCode":200},"responseTime":12}'), [["GET", "/a", 200, 12]]);
  assert.deepEqual(one('INFO:     127.0.0.1:52001 - "GET /health HTTP/1.1" 200 OK'), [["GET", "/health", 200, null]]);
});
test("what stands in front of the message is put aside, not lost", () => {
  const [spring] = read("2026-12-28T15:24:40.120+08:00  INFO 4120 --- [nio-8080-exec-1] c.shop.OrderController  : order 1001 created");
  assert.deepEqual([spring.text, spring.more], ["order 1001 created", [["logger", "c.shop.OrderController"], ["thread", "nio-8080-exec-1"]]]);
  assert.equal(read("[2026-12-28 15:24:40,120: INFO/ForkPoolWorker-1] Task mail.send succeeded")[0].text, "Task mail.send succeeded");
  const [net] = read("info: Microsoft.Hosting.Lifetime[14]", "      Now listening on: http://localhost:5000");
  assert.deepEqual([net.text, net.more], ["Now listening on: http://localhost:5000", [["logger", "Microsoft.Hosting.Lifetime"]]]);
  const [bad] = read('time=2026-12-28T15:24:40Z level=error msg="payment failed" order=1001');
  assert.deepEqual([bad.kind, bad.head, bad.sub], ["error", "payment failed", "order 1001"]);
});
test("the programs of one command are told apart", () => {
  assert.deepEqual(read("api-1  | INFO:     Application startup complete.", "db-1   | 2026-12-28 07:24:40 UTC [1] FATAL:  password authentication failed").map((x) => [x.src, x.text ?? x.head]), [["api", "Application startup complete."], ["db", "password authentication failed"]]);
});
test("a Go panic is one error, and tools that cannot start are errors", () => {
  assert.equal(read("panic: index out of range", "", "goroutine 1 [running]:", "main.main()", "\t/app/main.go:9 +0x1d").length, 1);
  for (const l of ["npm error code ERESOLVE", "FAIL src/b.test.ts", "'pnpm' is not recognized as an internal or external command", "bash: pnpm: command not found"]) assert.equal(read(l)[0].kind, "error", l);
  assert.deepEqual(read("0 errors, 2 warnings", "loaded ErrorBoundary.tsx").map((x) => x.kind), ["line", "line"]);
});
test("the request that failed stands by itself after its error", () => {
  assert.deepEqual(read("Error: order 12 has no price", "    at price (/app/a.js:3:9)", "GET /orders/12 500 3ms", "GET / 200 1ms").map((x) => [x.kind, x.status ?? x.head]), [["error", "Error: order 12 has no price"], ["request", 500], ["request", 200]]);
  assert.equal(read("Error: GET /orders 500 failed")[0].kind, "error");
});
