// Ticking the local files that come along into a new worktree (src/lib/localfiles.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { localFiles, LOOK_FOR, tick } from "../src/lib/localfiles.ts";

const USUAL = [".env", ".env.*", "application-local.*", "config.local.*", "local.settings.json"];
const found = [
  { repo: "web", files: [".env.development.local", ".env.production", ".local/old/.env.staging", "apps/admin/.env", "certs/dev.pem"] },
  { repo: "api", files: [".env"] },
];
const show = (rules) => localFiles(found, rules, USUAL).map((r) => `${r.on ? "x" : "-"} ${r.name} ${r.places.map((p) => [p.repo, p.dir].filter(Boolean).join("/")).join(",")}`.trim());

test("one line for a name, with where it is; hidden folders are left out", () => {
  assert.deepEqual(show(USUAL), ["x .env.development.local web", "x .env.production web", "x .env web/apps/admin,api", "- dev.pem web/certs"]);
  assert.ok(show([...USUAL, ".local/old/.env.staging"]).includes("x .env.staging web/.local/old"), "a path that was written down counts");
});

test("not wanted: only that name goes, the others a rule stood for stay", () => {
  const rows = localFiles(found, USUAL, USUAL);
  const rules = tick(USUAL, rows, ".env.production", false);
  assert.deepEqual(rules, [".env", "application-local.*", "config.local.*", "local.settings.json", ".env.development.local"]);
  assert.deepEqual(show(rules), ["x .env.development.local web", "- .env.production web", "x .env web/apps/admin,api", "- dev.pem web/certs"]);
  const back = tick(rules, localFiles(found, rules, USUAL), ".env.production", true);
  assert.equal(back.at(-1), ".env.production");
  assert.deepEqual(show(back), show(USUAL));
  assert.deepEqual(tick(back, localFiles(found, back, USUAL), ".env", true), back, "already there: nothing is added");
});

test("a name that is nowhere yet is shown until it is taken back", () => {
  const rules = [...USUAL, "dev.json"];
  assert.equal(show(rules).at(-1), "x dev.json");
  assert.deepEqual(tick(rules, localFiles(found, rules, USUAL), "dev.json", false), USUAL);
  assert.equal(show(tick(USUAL, localFiles(found, USUAL, USUAL), "dev.pem", true)).at(-1), "x dev.pem web/certs");
  assert.ok(LOOK_FOR.includes(".env*"));
});
