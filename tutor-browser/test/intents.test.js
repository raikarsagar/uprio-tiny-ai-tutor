import test from "node:test";
import assert from "node:assert/strict";
import { router, readJson } from "./helpers.js";

const cases = readJson("shared/intent_cases.json");

test(`intent routing: ${cases.length} shared cases`, () => {
  assert.ok(cases.length >= 40);
  const fails = [];
  for (const c of cases) {
    const got = router.route(c.text, c.state, c.accept ? { accept: c.accept, acceptFlags: c.acceptFlags } : null).intent;
    if (got !== c.expect) fails.push(`"${c.text}" [${c.state}] expected ${c.expect}, got ${got}`);
  }
  assert.deepEqual(fails, []);
});

test("'no, not yet' is a no, not a yes", () => assert.equal(router.route("No, not yet.", "AWAITING_YESNO").intent, "no"));
test("yes/no intents are only valid while a yes/no is pending", () => {
  assert.notEqual(router.route("yes", "PRESENTING").intent, "yes");
});

test("slide targets: first / number / last / previous (shared cases)", () => {
  for (const c of readJson("shared/slide_target_cases.json")) assert.deepEqual(router.slideTarget(c.text), c.expect, c.text);
});
