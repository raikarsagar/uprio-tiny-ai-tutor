// Runs the 8 video moments (shared/scenario.json) through the controller with a fake io and a virtual clock.
import test from "node:test";
import assert from "node:assert/strict";
import { makeHarness, lesson, readJson } from "./helpers.js";
import { CFG } from "../public/js/config.js";

const S2 = lesson.slides[1].steps, S1 = lesson.slides[0].steps, S3 = lesson.slides[2].steps;
const ids = readJson("shared/scenario.json").map((s) => s.id);
const texts = (h) => h.spoken.map((s) => s.text);

test("scenario file defines m1..m8 and the negative cases", () => {
  assert.deepEqual(ids, ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "n1", "n2"]);
});

test("m1: slide 1 plays out silently, check-in times out, tutor moves on", () => {
  const h = makeHarness(); h.ctl.start();
  assert.ok(h.runUntil(() => h.ctl.state === "AWAITING_YESNO", 60000));
  assert.deepEqual(texts(h), S1.map((s) => s.say), "all slide-1 lines in order, nothing skipped");
  assert.ok(h.nod.armed, "nod armed at the check-in");
  h.advance(S1.at(-1).silenceMs + 100);
  assert.equal(h.speakingNow(), S1.at(-1).onSilence.say);
  assert.ok(h.runUntil(() => h.speakingNow() === S2[0].say, 30000), "then slide 2 starts");
  assert.ok(h.shows.some((s) => s.i === 1));
});

test("m2: interrupt mid-sentence, get an answer, the interrupted line is re-spoken", () => {
  const h = makeHarness(); h.ctl.start();
  assert.ok(h.playTo(S2[2].say)); h.advance(400);
  h.ctl.onInterim("wait why do we");
  assert.equal(h.stopped, 1, "audio stopped"); assert.equal(h.active, null);
  assert.equal(h.ctl.state, "LISTENING");
  h.ctl.onFinalTurn("Wait, why do we multiply by 25?");
  assert.equal(h.llmCalls.length, 1);
  assert.match(h.llmCalls[0].context, /Trick 1/, "answers from the slide-2 context");
  assert.ok(h.runUntil(() => h.speakingNow() === S2[2].say && texts(h).filter((t) => t === S2[2].say).length === 2, 20000), "interrupted line re-spoken");
  assert.deepEqual(h.metrics.at(-1) && Object.keys(h.metrics.at(-1)).includes("latency_ms"), true);
});

test("m3: 'say that again' replays the LLM answer, with no new LLM call", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S2[2].say); h.advance(400);
  h.ctl.onInterim("wait why do we"); h.ctl.onFinalTurn("Wait, why do we multiply by 25?");
  assert.ok(h.runUntil(() => h.ctl.state === "LISTENING" && h.ctl.graceResume, 20000), "answer finished, in the grace window");
  const before = h.spoken.length;
  h.ctl.onFinalTurn("Sorry, say that again.");
  assert.equal(h.llmCalls.length, 1);
  assert.ok(h.runUntil(() => h.spoken.length >= before + 2, 10000));
  assert.deepEqual(texts(h).slice(before, before + 2), ["Because four times twenty-five is one hundred.", "So we do the same to the top."]);
});

test("m4: off-topic goes to the LLM, then the lesson resumes", () => {
  const h = makeHarness({ llmAnswer: ["I like stories about maths!", "Now back to our percentages."] }); h.ctl.start(); h.playTo(S2[1].say); h.advance(300);
  h.ctl.onInterim("what's your favourite"); h.ctl.onFinalTurn("What's your favourite movie?");
  assert.equal(h.llmCalls.length, 1);
  assert.ok(h.runUntil(() => texts(h).filter((t) => t === S2[1].say).length === 2, 20000), "resumed");
});

test("m5: silent hand raise stops the tutor; 'go back' recaps slide 1 and re-asks its check-in", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S2[3].say); h.advance(500);
  h.ctl.onGesture("hand_raise");
  assert.equal(h.stopped, 1); assert.equal(h.speakingNow(), CFG.FIXED.yesGoAhead);
  assert.ok(h.runUntil(() => h.ctl.state === "LISTENING" && !h.active, 5000));
  h.ctl.onGesture("hand_raise"); assert.equal(h.count("hand_raise"), 1, "second raise while they have the turn is ignored");
  h.ctl.onFinalTurn("Go back to the last slide.");
  assert.equal(h.shows.at(-1).i, 0); assert.equal(h.shows.at(-1).revealAll, true);
  assert.ok(h.runUntil(() => h.ctl.state === "AWAITING_YESNO", 20000));
  assert.ok(texts(h).includes(lesson.slides[0].recap) && texts(h).at(-1) === S1.at(-1).say);
  assert.ok(h.nod.armed);
});

test("m6: a nod at the check-in answers yes and returns to slide 2 where it was left", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S2[3].say); h.advance(500);
  h.ctl.onGesture("hand_raise"); h.runUntil(() => h.ctl.state === "LISTENING" && !h.active, 5000);
  h.ctl.onFinalTurn("Go back to the last slide."); h.runUntil(() => h.ctl.state === "AWAITING_YESNO", 20000);
  h.ctl.onGesture("nod");
  assert.equal(h.nod.armed, false);
  assert.ok(h.runUntil(() => h.shows.at(-1).i === 1, 10000), "moves to slide 2 after the spoken yes");
  const show = h.shows.at(-1);
  assert.ok(show.reveal.includes(S2[0].reveal) && show.reveal.includes(S2[2].reveal), "slide-2 reveals restored: " + show.reveal);
  assert.ok(h.runUntil(() => h.speakingNow() === S2[3].say, 20000), "resumes the saved line, not slide 2 step 0");
});

test("m7: 10 s of silence after the question gives a hint, then the answer", () => {
  const h = makeHarness(); h.ctl.start(); assert.ok(h.playTo(S3.find((s) => s.type === "question").say));
  assert.ok(h.runUntil(() => h.ctl.state === "AWAITING_ANSWER", 20000));
  const q = S3.find((s) => s.type === "question");
  h.advance(q.silenceMs - 100); assert.notEqual(h.speakingNow(), q.hint);
  h.advance(200); assert.equal(h.speakingNow(), q.hint);
  assert.ok(h.runUntil(() => h.ctl.state === "AWAITING_ANSWER" && !h.active, 20000));
  h.advance(CFG.SILENCE_AFTER_HINT_MS + 100); assert.equal(h.speakingNow(), q.onGiveUp);
  assert.ok(h.revealed.includes("s3-answer"));
});

test("m8: 'umm, wait, I think...' at the final check-in is not a turn, and does not end the lesson", () => {
  const h = makeHarness(); h.ctl.start();
  assert.ok(h.playTo(S3.at(-1).say)); assert.ok(h.runUntil(() => h.ctl.state === "AWAITING_YESNO", 20000));
  h.advance(3000);
  h.ctl.onInterim("um wait"); h.ctl.onFinalTurn("Um, wait, I think...");
  assert.equal(h.llmCalls.length, 0);
  h.advance(2700);
  assert.equal(h.speakingNow(), CFG.FIXED.takeYourTime); assert.equal(h.ctl.state, "LISTENING");
  h.advance(3000); assert.notEqual(h.ctl.state, "ENDED"); assert.equal(h.llmCalls.length, 0);
});

test("m8b: trailing words that continue into a real sentence are joined, not dropped", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S2[1].say); h.advance(300); h.ctl.onInterim("wait why do we");
  h.ctl.onFinalTurn("Um, wait, I think..."); h.advance(1000);
  h.ctl.onFinalTurn("why is it twenty five");
  assert.equal(h.llmCalls.length, 1); assert.match(h.llmCalls[0].user, /wait, I think\.\.\. why is it twenty five/);
});

test("n1: the tutor's own words coming back do not barge in", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S2[2].say); h.advance(400);
  h.ctl.onInterim("four times 25 is one hundred");
  assert.equal(h.stopped, 0); assert.equal(h.ctl.stats.echoDropped, 1); assert.ok(h.active);
});

test("n1b: a real question that reuses the tutor's words does barge in", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S2[2].say); h.advance(400);
  h.ctl.onInterim("Wait, why do we multiply by 25?");
  assert.equal(h.stopped, 1); assert.equal(h.ctl.stats.echoDropped, 0);
});

test("n1c: SpeechStarted-style single noise words do not barge in", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S2[2].say); h.advance(400);
  h.ctl.onInterim("hmm"); assert.equal(h.stopped, 0);
});

test("n2: a nod while not armed is ignored and counted", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S2[1].say); h.advance(300);
  h.ctl.onGesture("nod");
  assert.equal(h.ctl.stats.nodUnarmed, 1); assert.equal(h.ctl.state, "PRESENTING"); assert.equal(h.stopped, 0);
});

test("silence timers: a doubt asked during a check-in re-asks the check-in and restarts its timer", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S1.at(-1).say); h.runUntil(() => h.ctl.state === "AWAITING_YESNO", 20000);
  h.advance(3000); h.ctl.onInterim("but why is it a hundred"); h.advance(1000);
  assert.notEqual(h.speakingNow(), S1.at(-1).onSilence.say, "silence timer paused while the student talks");
  h.ctl.onFinalTurn("but why is it a hundred");
  assert.ok(h.runUntil(() => texts(h).filter((t) => t === S1.at(-1).say).length === 2, 20000), "check-in re-asked after the answer");
});

test("'move on' by voice behaves as yes", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S1[2].say); h.advance(200);
  h.ctl.onInterim("let's move on"); h.ctl.onFinalTurn("Let's move on.");
  assert.ok(h.runUntil(() => h.shows.some((s) => s.i === 1), 20000));
});

test("a stalled LLM falls back after the timeout and the lesson resumes", () => {
  const h = makeHarness({ llmAnswer: [] }); // never sends a first token before timeout? (first token fires at 300 ms)
  h.io.llmAnswer = (req) => { h.llmCalls.push(req); return { abort() {} }; };
  h.ctl.start(); h.playTo(S2[1].say); h.advance(300); h.ctl.onInterim("what is a quarter"); h.ctl.onFinalTurn("what is a quarter");
  h.advance(CFG.LLM_TIMEOUT_MS + 50); assert.equal(h.speakingNow(), CFG.FIXED.llmFail);
  assert.ok(h.runUntil(() => texts(h).filter((t) => t === S2[1].say).length === 2, 20000));
});

test("after 'go back' the re-asked check-in waits long enough for a nod (CHECKIN_REVISIT_MS)", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S2[3].say); h.advance(500);
  h.ctl.onGesture("hand_raise"); h.runUntil(() => h.ctl.state === "LISTENING" && !h.active, 5000);
  h.ctl.onFinalTurn("Go back to the last slide."); assert.ok(h.runUntil(() => h.ctl.state === "AWAITING_YESNO", 20000));
  h.advance(CFG.CHECKIN_REVISIT_MS - 1500);
  assert.equal(h.ctl.state, "AWAITING_YESNO", "still waiting well past the normal slide-1 timeout");
  h.ctl.onGesture("nod");
  assert.ok(h.runUntil(() => h.shows.at(-1).i === 1, 10000));
});

test("a first pass through slide 1 still times out at its own, shorter wait (video moment 1)", () => {
  const h = makeHarness(); h.ctl.start();
  assert.ok(h.runUntil(() => h.ctl.state === "AWAITING_YESNO", 60000));
  h.advance(S1.at(-1).silenceMs + 100);
  assert.equal(h.speakingNow(), S1.at(-1).onSilence.say);
});

test("pause silences the tutor and ignores speech and gestures; resume re-speaks the interrupted line", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S2[2].say); h.advance(400);
  h.ctl.pause();
  assert.equal(h.ctl.state, "PAUSED"); assert.equal(h.stopped, 1); assert.equal(h.active, null);
  const before = h.spoken.length;
  h.ctl.onInterim("wait why do we"); h.ctl.onFinalTurn("Wait, why do we multiply by 25?"); h.ctl.onGesture("hand_raise"); h.ctl.onGesture("nod");
  h.advance(30000);
  assert.equal(h.spoken.length, before, "nothing is spoken while paused, even after a long time");
  assert.equal(h.llmCalls.length, 0); assert.equal(h.ctl.stats.nodUnarmed, 0);
  h.ctl.unpause();
  assert.equal(h.speakingNow(), S2[2].say, "the interrupted line is re-spoken");
});

test("pause during a check-in cancels its silence timer; resume re-asks it", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S1.at(-1).say); h.runUntil(() => h.ctl.state === "AWAITING_YESNO", 20000);
  h.advance(3000); h.ctl.pause(); h.advance(60000);
  assert.equal(h.ctl.state, "PAUSED"); assert.ok(!h.nod.armed);
  h.ctl.unpause(); assert.equal(h.speakingNow(), S1.at(-1).say);
});

test("pause during an LLM answer cancels it", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S2[1].say); h.advance(300); h.ctl.onInterim("what is a quarter"); h.ctl.onFinalTurn("what is a quarter");
  h.advance(350); h.ctl.pause(); h.advance(5000);
  assert.equal(h.ctl.state, "PAUSED"); assert.equal(h.active, null);
});

// ---- go-back targets (bugs found in the live LiveKit session) ----
test("go back to the FIRST slide from slide 3 jumps straight there", () => {
  const h = makeHarness(); h.ctl.start(); assert.ok(h.playTo(S3[2].say)); h.advance(400);
  h.ctl.onInterim("go back to the first"); h.ctl.onFinalTurn("Go back to the first slide.");
  assert.equal(h.shows.at(-1).i, 0); assert.equal(h.shows.at(-1).revealAll, true);
  assert.ok(h.runUntil(() => h.ctl.state === "AWAITING_YESNO", 20000));
  assert.equal(texts(h).at(-1), S1.at(-1).say);
});

test("after going back, 'the last slide' means the slide the student came from", () => {
  const h = makeHarness(); h.ctl.start(); assert.ok(h.playTo(S3[2].say)); h.advance(400);
  h.ctl.onInterim("go back to the first"); h.ctl.onFinalTurn("Go back to the first slide.");
  assert.ok(h.runUntil(() => h.ctl.state === "AWAITING_YESNO", 20000));
  h.ctl.onFinalTurn("Let's go back to the last slide.");
  assert.ok(h.runUntil(() => h.shows.at(-1).i === 2, 10000), "returned to slide 3");
  assert.ok(h.shows.at(-1).reveal.includes(S3[0].reveal), "slide 3 reveals restored");
  assert.ok(h.runUntil(() => h.speakingNow() === S3[2].say, 20000), "resumes the interrupted line on slide 3");
  assert.ok(!texts(h).includes(CFG.FIXED.firstSlide), "never says 'already on the first slide'");
});

test("yes after jumping back two slides walks forward by recaps to where the student was", () => {
  const h = makeHarness(); h.ctl.start(); assert.ok(h.playTo(S3[2].say)); h.advance(400);
  h.ctl.onInterim("go back to the first"); h.ctl.onFinalTurn("Go back to the first slide.");
  assert.ok(h.runUntil(() => h.ctl.state === "AWAITING_YESNO", 20000));
  h.ctl.onFinalTurn("Yes.");
  assert.ok(h.runUntil(() => texts(h).includes(lesson.slides[1].recap), 20000), "slide 2 is recapped, not re-taught");
  assert.ok(h.runUntil(() => h.ctl.state === "AWAITING_YESNO", 20000)); h.ctl.onFinalTurn("Yes.");
  assert.ok(h.runUntil(() => h.speakingNow() === S3[2].say, 20000), "back on slide 3 at the saved line");
});

test("go to slide 2 from slide 3, and plain 'go back' on slide 1 with nowhere to return", () => {
  const h = makeHarness(); h.ctl.start(); assert.ok(h.playTo(S3[1].say)); h.advance(300);
  h.ctl.onInterim("take me to slide"); h.ctl.onFinalTurn("Take me to slide two.");
  assert.equal(h.shows.at(-1).i, 1);
  const h2 = makeHarness(); h2.ctl.start(); assert.ok(h2.playTo(S1[2].say)); h2.advance(300);
  h2.ctl.onInterim("go back please"); h2.ctl.onFinalTurn("Go back please.");
  assert.equal(h2.speakingNow(), CFG.FIXED.firstSlide);
});

test("speech starting during the pause after an answer holds the resume, so 'say that again' is not talked over", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S2[2].say); h.advance(400);
  h.ctl.onInterim("wait why do we"); h.ctl.onFinalTurn("Wait, why do we multiply by 25?");
  assert.ok(h.runUntil(() => h.ctl.state === "LISTENING" && h.ctl.graceResume && !h.active, 20000));
  h.advance(700); h.ctl.onSpeechStarted();      // the student starts talking 0.7 s into the pause
  h.advance(1300);                               // past the 1.5 s pause, words not transcribed yet
  assert.notEqual(h.speakingNow(), S2[2].say, "the lesson did not resume over the student");
  h.ctl.onFinalTurn("Sorry, say that again.");
  assert.equal(h.speakingNow(), "Because four times twenty-five is one hundred.");
});

test("speech-started is ignored while the tutor is talking (it fires on the tutor's own voice)", () => {
  const h = makeHarness(); h.ctl.start(); h.playTo(S2[1].say); h.advance(300);
  h.ctl.onSpeechStarted(); assert.equal(h.stopped, 0); assert.equal(h.ctl.state, "PRESENTING");
});

test("answering 'no' while the final check-in question is still being asked ends the lesson (no LLM)", () => {
  const h = makeHarness(); h.ctl.start(); assert.ok(h.playTo(S3.at(-1).say)); h.advance(800);
  h.ctl.onInterim("nope that's all"); h.ctl.onFinalTurn("Nope. That's all. Thanks.");
  assert.equal(h.llmCalls.length, 0);
  assert.ok(h.runUntil(() => h.ctl.state === "ENDED", 20000));
});

test("answering the quiz while it is still being asked counts as the answer", () => {
  const h = makeHarness(); h.ctl.start(); const q = S3.find((s) => s.type === "question"); assert.ok(h.playTo(q.say)); h.advance(600);
  h.ctl.onInterim("forty percent"); h.ctl.onFinalTurn("Forty percent.");
  assert.equal(h.llmCalls.length, 0); assert.equal(h.speakingNow(), q.onCorrect);
});
