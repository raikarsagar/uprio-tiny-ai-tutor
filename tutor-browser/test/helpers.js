import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRouter } from "../public/js/intents.js";
import { CFG } from "../public/js/config.js";
import { TutorController } from "../public/js/controller.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
export const lesson = readJson("web/deck/lesson.json");
export const router = createRouter(readJson("shared/intents.json"));

// Fake io with a virtual clock. Speech lasts 50 ms per character unless the test holds it.
export function makeHarness({ llmAnswer = ["Because four times twenty-five is one hundred.", "So we do the same to the top."] } = {}) {
  let now = 0; const timers = new Map(); let seq = 0;
  const h = { events: [], spoken: [], stopped: 0, llmCalls: [], revealed: [], shows: [], nod: { armed: false, arms: 0 }, metrics: [], active: null };
  const io = {
    now: () => now,
    setTimer: (name, ms, fn) => timers.set(name, { at: now + ms, fn, seq: seq++ }),
    clearTimer: (name) => timers.delete(name),
    speak(text, o) {
      const rec = { text, t: now, interrupted: false }; h.spoken.push(rec);
      const key = "speech:" + seq++;
      o.onStart?.({ tTtsFirstAudio: now, tPlaybackStart: now });
      timers.set(key, { at: now + text.length * 50, seq: seq++, fn: () => { h.active = null; o.onEnd(false); } });
      h.active = { rec, key };
      return { stop() { rec.interrupted = true; timers.delete(key); h.active = null; } };
    },
    stopAudio() { h.stopped++; },
    llmAnswer(req, cb) {
      h.llmCalls.push(req); const keys = [];
      const at = (ms, fn) => { const k = "llm:" + seq++; keys.push(k); timers.set(k, { at: now + ms, seq: seq++, fn }); };
      at(300, () => cb.onFirstToken());
      llmAnswer.forEach((s, i) => at(400 + i * 100, () => cb.onSentence(s)));
      at(400 + llmAnswer.length * 100, () => cb.onDone(llmAnswer.join(" ")));
      return { abort: () => keys.forEach((k) => timers.delete(k)) };
    },
    deck: { show: (i, o) => h.shows.push({ i, ...o }), reveal: (id) => h.revealed.push(id) },
    nod: { arm() { h.nod.armed = true; h.nod.arms++; }, disarm() { h.nod.armed = false; } },
    log: (e, d) => h.events.push({ e, ...d }),
    metric: (r) => h.metrics.push(r),
  };
  const ctl = new TutorController({ lesson, router, io, cfg: CFG });
  h.ctl = ctl; h.io = io;
  h.advance = (ms) => {
    const end = now + ms;
    for (;;) {
      let next = null;
      for (const [k, t] of timers) if (t.at <= end && (!next || t.at < next[1].at || (t.at === next[1].at && t.seq < next[1].seq))) next = [k, t];
      if (!next) break;
      timers.delete(next[0]); now = Math.max(now, next[1].at); next[1].fn();
    }
    now = end;
  };
  h.runUntil = (pred, max = 600000, step = 50) => { for (let t = 0; t < max; t += step) { if (pred()) return true; h.advance(step); } return pred(); };
  h.speakingNow = () => h.active?.rec.text;
  h.has = (e) => h.events.some((x) => x.e === e);
  h.count = (e) => h.events.filter((x) => x.e === e).length;
  // Drive the lesson until `text` is being spoken, answering check-ins with a yes so we pass through them.
  h.playTo = (text, { answerWith = { question: "forty" } } = {}) => {
    for (let i = 0; i < 20000; i++) {
      if (h.speakingNow() === text) return true;
      if (ctl.state === "AWAITING_YESNO") ctl.onFinalTurn("yes");
      else if (ctl.state === "AWAITING_ANSWER") ctl.onFinalTurn(answerWith.question);
      h.advance(50);
    }
    return false;
  };
  return h;
}
