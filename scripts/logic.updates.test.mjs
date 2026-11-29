// The update check's rules (src/lib/updatecheck.ts). Run with `node --test scripts/logic.updates.test.mjs`.
import test from "node:test";
import assert from "node:assert/strict";
import { CHECK_EVERY_MS, checkDue, percentOf } from "../src/lib/updatecheck.ts";

test("the background check runs at most once in 24 hours", () => {
  const now = 1_800_000_000_000;
  assert.equal(checkDue(null, now), true);
  assert.equal(checkDue(now - 60_000, now), false);
  assert.equal(checkDue(now - CHECK_EVERY_MS + 1, now), false);
  assert.equal(checkDue(now - CHECK_EVERY_MS, now), true);
  // a clock that was set back, or a damaged value, does not silence the check for good
  assert.equal(checkDue(now + 5 * CHECK_EVERY_MS, now), true);
  assert.equal(checkDue(Number.NaN, now), true);
});

test("download progress in whole percent", () => {
  assert.equal(percentOf(0, 100), 0);
  assert.equal(percentOf(999, 1000), 99);
  assert.equal(percentOf(2000, 1000), 100);
  assert.equal(percentOf(500, null), 0);
  assert.equal(percentOf(500, 0), 0);
});
