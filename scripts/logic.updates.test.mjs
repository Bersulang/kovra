// The update check's rules (src/lib/updatecheck.ts). Run with `node --test scripts/logic.updates.test.mjs`.
import test from "node:test";
import assert from "node:assert/strict";
import { CHECK_EVERY_MS, checkDue, notesFor, percentOf, TICK_MS } from "../src/lib/updatecheck.ts";

test("the background check runs once an hour, for as long as Kovra runs", () => {
  const now = 1_800_000_000_000;
  assert.equal(checkDue(null, now), true, "always after a start");
  assert.equal(CHECK_EVERY_MS, 60 * 60 * 1000);
  assert.ok(TICK_MS < CHECK_EVERY_MS / 2, "one that failed is tried again soon");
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

test("the notes of a new version in the interface language", () => {
  const both = "- 修复了更新\n- 日志更快\n\n---\n\n- Fixed updates\n- Faster logs\n";
  assert.equal(notesFor(both, false), "- 修复了更新\n- 日志更快");
  assert.equal(notesFor(both, true), "- Fixed updates\n- Faster logs");
  // one block only (an older feed): the same text in both languages
  assert.equal(notesFor("- 只有中文", true), "- 只有中文");
  assert.equal(notesFor("- 只有中文", false), "- 只有中文");
  // nothing: an empty string, so the card shows the link to the changelog instead of an empty box
  assert.equal(notesFor("", false), "");
  assert.equal(notesFor("   \n", true), "");
  assert.equal(notesFor(null, false), "");
  assert.equal(notesFor(undefined, true), "");
  // a dash list item is not the separator
  assert.equal(notesFor("- a\n- b", true), "- a\n- b");
});
