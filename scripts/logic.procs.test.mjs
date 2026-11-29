// The logic of the process table: buckets, counts, attention-first groups, the CPU / memory text.
// Run with `npm run test:logic` (Node runs the TypeScript directly).
import test from "node:test";
import assert from "node:assert/strict";
import { allRows, attention, bucketOf, countRows, defaultCollapsed, fmtBytes, fmtUsage, groupRows } from "../src/lib/procs.ts";

const svc = (key, status, extra = {}) => ({ key, repo: "r", service: key, status, blocked_by: null, cpu_pct: null, mem_bytes: null, ...extra });
const env = (id, services) => ({ id, name: id, services });
const MB = 1048576;

test("buckets: four of them, and a pending operation wins", () => {
  assert.equal(bucketOf(svc("a", "running")), "running");
  assert.equal(bucketOf(svc("a", "starting")), "starting");
  assert.equal(bucketOf(svc("a", "crashed")), "crashed");
  assert.equal(bucketOf(svc("a", "stopped")), "stopped");
  assert.equal(bucketOf(svc("a", "not_started")), "stopped");
  // run by an external program: not Kovra's, counted with the stopped ones
  assert.equal(bucketOf(svc("a", "external")), "stopped");
  // waits for an upstream that failed: that is a problem too
  assert.equal(bucketOf(svc("a", "stopped", { blocked_by: "b/api" })), "crashed");
  assert.equal(bucketOf(svc("a", "stopped"), "starting"), "starting");
  assert.equal(bucketOf(svc("a", "running"), "restarting"), "starting");
  assert.equal(bucketOf(svc("a", "running"), "stopping"), "running");
});

test("counts add up to the total", () => {
  const rows = [svc("a", "running"), svc("b", "running"), svc("c", "crashed"), svc("d", "stopped"), svc("e", "starting")].map((s) => ({ s }));
  assert.deepEqual(countRows(rows), { all: 5, running: 2, starting: 1, crashed: 1, stopped: 1 });
  assert.deepEqual(countRows(rows, { a: "stopping", d: "starting" }), { all: 5, running: 2, starting: 2, crashed: 1, stopped: 0 });
});

test("groups: crashed first, then starting, then the rest in the order of the environments", () => {
  const envs = [env("calm", [svc("a", "running")]), env("busy", [svc("b", "starting")]), env("bad", [svc("c", "crashed"), svc("d", "running")]), env("calm2", [svc("e", "stopped")])];
  assert.deepEqual(groupRows(envs, "all").map((g) => g.env.id), ["bad", "busy", "calm", "calm2"]);
  assert.equal(attention(envs[2].services.map((s) => ({ s }))), 0);
  // the status filter drops the rows, and the groups that have none left
  assert.deepEqual(groupRows(envs, "running").map((g) => [g.env.id, g.rows.map((r) => r.s.key)]), [["bad", ["d"]], ["calm", ["a"]]]);
  assert.deepEqual(groupRows(envs, "crashed").map((g) => g.env.id), ["bad"]);
  assert.equal(allRows(envs).length, 5);
});

test("a group is folded by default when all of it is stopped or all of it is fine", () => {
  assert.equal(defaultCollapsed([{ s: svc("a", "stopped") }, { s: svc("b", "not_started") }]), true);
  assert.equal(defaultCollapsed([{ s: svc("a", "running") }, { s: svc("b", "running") }]), true);
  assert.equal(defaultCollapsed([{ s: svc("a", "running") }, { s: svc("b", "crashed") }]), false);
  assert.equal(defaultCollapsed([{ s: svc("a", "running") }, { s: svc("b", "stopped") }]), false);
  assert.equal(defaultCollapsed([]), true);
});

test("CPU and memory: 1.2% · 96 MB, an em dash when there is nothing", () => {
  assert.equal(fmtUsage(svc("a", "running", { cpu_pct: 1.2, mem_bytes: 96 * MB })), "1.2% · 96 MB");
  assert.equal(fmtUsage(svc("a", "running", { cpu_pct: 12.4, mem_bytes: 2.5 * 1024 * MB })), "12% · 2.5 GB");
  assert.equal(fmtUsage(svc("a", "running", { cpu_pct: 0, mem_bytes: 80 * MB })), "0.0% · 80 MB");
  assert.equal(fmtUsage(svc("a", "starting", { cpu_pct: null, mem_bytes: 40 * MB })), "— · 40 MB");
  assert.equal(fmtUsage(svc("a", "stopped", { cpu_pct: 3, mem_bytes: 9 * MB })), "—");
  assert.equal(fmtUsage(svc("a", "running")), "—");
  assert.equal(fmtBytes(100), "1 MB");
});

