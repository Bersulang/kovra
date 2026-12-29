// What a worktree is about (src/lib/worktrees.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { baseNames, madeUp, topOf, treeTitle } from "../src/lib/worktrees.ts";

const f = (o) => ({ at: null, subject: null, top: null, ...o });
const env = (name, ...members) => ({ name, members: members.map(([worktree, branch]) => ({ worktree, branch })) });

test("names that tools make up", () => {
  for (const b of ["worktree-bright-running-fox", "claude/gallant-knuth-1a2b3c", "worktree-vivid-lake", "1b46a80"]) assert.ok(madeUp(b), b);
  for (const b of ["feature/pay-page", "worktree-PAY-204", "fix/typo", "main", "claude/fix-login-page-layout-again", "login-redesign"]) assert.ok(!madeUp(b), b);
});

test("the title: the user's name, a branch that says something, the last commit, the folder", () => {
  const p = "C:/x/.codex/worktrees/a1b2/web";
  assert.deepEqual(treeTitle(env("pay-page", ["C:/web_pay", "feature/pay-page"]), {}), { text: "pay-page" });
  assert.deepEqual(treeTitle(env("Mine", [p, null]), { [p]: f({ subject: "round totals" }) }), { text: "Mine" });
  assert.deepEqual(treeTitle(env("web", [p, null]), {}), { text: "web" }, "nothing is known yet");
  assert.deepEqual(treeTitle(env("web", [p, null]), { [p]: f({ at: 5, subject: "round totals", top: "src/cart" }) }), { text: "round totals" });
  assert.deepEqual(treeTitle(env("web", [p, null]), { [p]: f({ top: "src/cart" }) }), { in: "src/cart" });
  const r = env("worktree-bright-running-fox", ["/r/.claude/worktrees/bright-running-fox", "worktree-bright-running-fox"], ["/api", null]);
  assert.deepEqual(treeTitle(r, { "/r/.claude/worktrees/bright-running-fox": f({ at: 1, subject: "old" }), "/api": f({ at: 2, subject: "new" }) }), { text: "new" });
});

test("the folder that holds all changes", () => {
  assert.equal(topOf(["src/cart/a.ts", "src/cart/new/b.ts"]), "src/cart");
  assert.equal(topOf(["README.md", "src/a.ts"]), null);
  assert.equal(topOf(["a/b/c/d.ts"]), "a/b");
  assert.equal(topOf([]), null);
});

test("where it may have been made from", () => {
  assert.deepEqual(baseNames("feature/x", ["feature/x", "main", "origin/main", "origin/develop", "y"], "y"), ["feature/x", "main", "origin/main", "origin/develop"]);
  assert.deepEqual(baseNames(null, ["main"], "main"), []);
});
