// The port that is shown is the port the program answers on (src/lib/ports.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { forgetPort, mainPort, portHooks, realPorts, tookIt } from "../src/lib/ports.ts";

const row = (o) => ({ key: "p::main::web/web", status: "not_started", started_at_ms: null, port: 5174, url: "http://localhost:5174", external: null, ...o });
const look = (o) => realPorts({ environments: [{ services: [row(o)] }] }).environments[0].services[0];
const again = (s, o) => realPorts({ environments: [{ services: [{ ...s, ...o }] }] }).environments[0].services[0];
const follows = [];
portHooks.follow = (f) => follows.push(f);
const tick = () => new Promise((r) => setTimeout(r));

test("the port of a program: what its output names, never a debugger's", () => {
  const no = () => false;
  assert.equal(mainPort([3000], no), 3000);
  assert.equal(mainPort([3000, 9229], no), 3000);
  assert.equal(mainPort([9229], no), null);
  assert.equal(mainPort([3000, 8080], (p) => p === 8080), 8080);
  assert.equal(mainPort([3000, 51200], no), 3000);
  assert.equal(mainPort([51200], no), 51200, "one the system picked is still its port");
  assert.equal(mainPort([51200, 51201], no), null);
});

test("a program that takes its port", () => {
  const key = "p::main::a/a";
  const s = look({ key, status: "running", started_at_ms: 1 });
  assert.deepEqual([s.port, s.next_port, s.asked_port], [5174, undefined, undefined]);
  const edited = look({ key, status: "running", started_at_ms: 1, port: 6000, url: "http://localhost:6000" });
  assert.deepEqual([edited.port, edited.next_port, edited.url], [5174, 6000, "http://localhost:5174"], "a change waits for the restart: it still answers on the old one");
  const down = again(edited, { status: "stopped" });
  assert.deepEqual([down.port, down.next_port, down.url], [6000, undefined, "http://localhost:6000"]);
  assert.equal(again(down, { status: "running", started_at_ms: 2 }).port, 6000);
});

test("a port written into the program wins over the planned one, in this run and after it", async () => {
  const key = "p::main::b/b";
  follows.length = 0;
  assert.equal(look({ key, status: "starting", started_at_ms: 1 }).port, 5174);
  const s = look({ key, status: "running", started_at_ms: 1, listening_elsewhere: [8000] });
  assert.deepEqual([s.port, s.next_port, s.asked_port, s.url], [8000, undefined, 5174, "http://localhost:8000"], "nothing waits for a restart");
  look({ key, status: "running", started_at_ms: 1, listening_elsewhere: [8000] });
  await tick();
  assert.deepEqual(follows, [{ key, asked: 5174, port: 8000, sure: false }], "told once for a run");
  assert.equal(look({ key, status: "stopped" }).port, 8000, "stopped: what the next run will have");
  assert.equal(look({ key, status: "starting", started_at_ms: 2 }).port, 8000);
  // it is the stored port now
  const kept = look({ key, status: "running", started_at_ms: 2, listening_elsewhere: [8000], port: 8000, url: "http://localhost:8000" });
  assert.deepEqual([kept.port, kept.next_port], [8000, undefined]);
});

test("another port asked of such a program: tried, and put right again", async () => {
  const key = "p::main::c/c";
  look({ key, status: "running", started_at_ms: 1, listening_elsewhere: [8000] });
  forgetPort(key);
  const edited = look({ key, status: "running", started_at_ms: 1, port: 6000, listening_elsewhere: [8000] });
  assert.deepEqual([edited.port, edited.next_port], [8000, 6000]);
  assert.equal(look({ key, status: "starting", started_at_ms: 2, port: 6000 }).port, 6000);
  const s = look({ key, status: "running", started_at_ms: 2, port: 6000, listening_elsewhere: [8000] });
  assert.deepEqual([s.port, s.asked_port], [8000, 6000]);
  await tick();
  assert.equal(follows.at(-1).asked, 6000, "the same port is followed again");
});

test("a port that was only late, and a program that was changed to take it", () => {
  const key = "p::main::d/d";
  look({ key, status: "running", started_at_ms: 1, listening_elsewhere: [8000] });
  tookIt(key);
  assert.equal(look({ key, status: "running", started_at_ms: 1, listening_elsewhere: [8000] }).port, 5174);
  look({ key, status: "running", started_at_ms: 2, listening_elsewhere: [8000] });
  assert.equal(look({ key, status: "running", started_at_ms: 3 }).port, 5174);
  assert.equal(look({ key, status: "stopped" }).port, 5174, "what it did before is forgotten");
});

test("started somewhere else: the port of that process", () => {
  const key = "p::main::e/e";
  assert.equal(look({ key, status: "external", external: { ports: [5174, 9229] } }).port, 5174);
  const s = look({ key, status: "external", external: { ports: [9000] } });
  assert.deepEqual([s.port, s.next_port], [9000, undefined]);
  assert.equal(again(s, { status: "not_started", external: null }).port, 5174, "and Kovra's own again when it is gone");
  assert.equal(look({ key, port: null, url: null, status: "running", started_at_ms: 1 }).port, null);
});
