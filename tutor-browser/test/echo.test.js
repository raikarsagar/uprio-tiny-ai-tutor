import test from "node:test";
import assert from "node:assert/strict";
import { isEcho, toWords } from "../public/js/echo.js";

const LINE = "What do we multiply four by to get one hundred? Twenty-five, because four times twenty-five is one hundred.";

test("digits are spoken-form normalised", () => {
  assert.deepEqual(toWords("75%"), ["seventy", "five", "percent"]);
  assert.deepEqual(toWords("37.5"), ["thirty", "seven", "point", "five"]);
  assert.deepEqual(toWords("Twenty-five"), ["twenty", "five"]);
});
test("MUST NOT DROP: a real question that reuses a few of the tutor's words", () => {
  const r = isEcho("Wait, why do we multiply by 25?", [LINE, ""]);
  assert.equal(r.echo, false, JSON.stringify(r));
});
test("MUST NOT DROP: the interim of that question", () => assert.equal(isEcho("wait why do we", [LINE]).echo, false));
test("MUST DROP: the tutor's own fragment coming back (digits as Deepgram writes them)", () => {
  assert.equal(isEcho("four times 25 is one hundred", [LINE]).echo, true);
});
test("MUST DROP: echo of the previous utterance", () => assert.equal(isEcho("shall we move on", ["Got it? Shall we move on to the next trick?"]).echo, true));
