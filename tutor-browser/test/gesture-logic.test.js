import test from "node:test";
import assert from "node:assert/strict";
import { HandRaiseDetector, NodDetector } from "../public/js/gesture-logic.js";

const DT = 1000 / 12;
const run = (det, frames) => { const ev = []; frames.forEach((f, i) => { const r = det.push({ t: i * DT, ...f }); if (r) ev.push(r); }); return ev; };
const still = (n, pitch = 0.1, yaw = 0) => Array.from({ length: n }, () => ({ pitch, yaw }));
const nodFrames = (amp = 0.06, ms = 500) => Array.from({ length: Math.round(ms / DT) + 1 }, (_, i) => ({ pitch: 0.1 + amp * Math.sin((Math.PI * i * DT) / ms), yaw: 0 }));

test("clean nod fires when armed", () => {
  const d = new NodDetector(); run(d, still(30)); d.arm();
  assert.deepEqual(run(d, [...nodFrames(), ...still(6)]).map((e) => e), ["nod"]);
});
test("the same nod while unarmed is counted, not delivered", () => {
  const d = new NodDetector();
  assert.deepEqual(run(d, [...still(30), ...nodFrames(), ...still(6)]), ["nod_unarmed"]);
  assert.equal(d.unarmedCount, 1);
});
test("slow look-down and back (2 s) does not fire", () => {
  const d = new NodDetector(); run(d, still(30)); d.arm();
  assert.deepEqual(run(d, [...nodFrames(0.06, 2000), ...still(8)]), []);
});
test("a look-down that stays down does not fire", () => {
  const d = new NodDetector(); run(d, still(30)); d.arm();
  const down = Array.from({ length: 30 }, (_, i) => ({ pitch: 0.1 + Math.min(0.06, i * 0.01), yaw: 0 }));
  assert.deepEqual(run(d, down), []);
});
test("a head turn with a pitch wobble does not fire", () => {
  const d = new NodDetector(); run(d, still(30)); d.arm();
  const turn = nodFrames().map((f, i, a) => ({ ...f, yaw: (0.3 * i) / a.length }));
  assert.deepEqual(run(d, [...turn, ...still(6)]), []);
});
test("a tiny movement below the threshold does not fire", () => {
  const d = new NodDetector(); run(d, still(30)); d.arm();
  assert.deepEqual(run(d, [...nodFrames(0.012), ...still(6)]), []);
});
test("a gentle nod (0.03) fires; the old threshold would have missed it", () => {
  const d = new NodDetector(); run(d, still(30)); d.arm();
  assert.deepEqual(run(d, [...nodFrames(0.03, 700), ...still(6)]), ["nod"]);
});
test("a slow, small nod over 1.1 s fires", () => {
  const d = new NodDetector(); run(d, still(30)); d.arm();
  assert.deepEqual(run(d, [...nodFrames(0.035, 1100), ...still(6)]), ["nod"]);
});
test("landmark jitter alone (+/-0.008 for 20 s, 5 and 12 fps) never fires", () => {
  for (const fps of [12, 5]) {
    let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.016;
    const d = new NodDetector(); d.arm(); const dt = 1000 / fps; let fired = 0;
    for (let i = 0; i < fps * 20; i++) if (d.push({ t: i * dt, pitch: 0.1 + rnd(), yaw: rnd() })) fired++;
    assert.equal(fired, 0, `fps ${fps}`);
  }
});
test("refractory: two nods inside 1.5 s fire once", () => {
  const d = new NodDetector(); run(d, still(30)); d.arm();
  assert.equal(run(d, [...nodFrames(), ...nodFrames(), ...still(6)]).length, 1);
});
test("a nod works at a different distance (pitch is normalised, so only the offset moves)", () => {
  const d = new NodDetector(); run(d, still(30, 0.25)); d.arm();
  assert.deepEqual(run(d, [...nodFrames(0.06).map((f) => ({ ...f, pitch: f.pitch + 0.15 })), ...still(6, 0.25)]), ["nod"]);
});

const hand = (up, n) => Array.from({ length: n }, () => ({ nose: { y: 0.5 }, wrists: [{ y: up ? 0.3 : 0.9, visibility: 0.9 }] }));
test("wrist above the nose for 600 ms fires once", () => assert.deepEqual(run(new HandRaiseDetector(), [...hand(false, 12), ...hand(true, 8), ...hand(false, 6)]), ["hand_raise"]));
test("wrist above the nose for 200 ms does not fire", () => assert.deepEqual(run(new HandRaiseDetector(), [...hand(false, 12), ...hand(true, 2), ...hand(false, 12)]), []));
test("a hand held up for 5 s fires exactly once", () => assert.equal(run(new HandRaiseDetector(), [...hand(false, 12), ...hand(true, 60)]).length, 1));
test("hand down for 1.2 s then up again fires a second time", () => {
  assert.equal(run(new HandRaiseDetector(), [...hand(true, 12), ...hand(false, 15), ...hand(true, 12)]).length, 2);
});
test("low-visibility wrist is ignored", () => {
  const f = Array.from({ length: 20 }, () => ({ nose: { y: 0.5 }, wrists: [{ y: 0.3, visibility: 0.2 }] }));
  assert.deepEqual(run(new HandRaiseDetector(), f), []);
});

test("onset: a nod reports when the head started down; a hand reports when the raised stretch began", () => {
  const d = new NodDetector(); let n = 0; const ev = [];
  for (const f of [...still(30), ...nodFrames(), ...still(6)]) { if (n === 30) d.arm(); const r = d.push({ t: n * DT, ...f }); if (r) ev.push(n * DT); n++; }
  assert.equal(ev.length, 1);
  const lag = ev[0] - d.lastOnset;
  assert.ok(lag > 150 && lag < 700, `nod onset-to-detect ${lag} ms`);
  const h = new HandRaiseDetector(); let j = 0, fired = null;
  for (const f of [...hand(false, 12), ...hand(true, 20)]) { if (h.push({ t: j * DT, ...f })) fired = j * DT; j++; }
  assert.ok(Math.abs(h.lastOnset - 12 * DT) < 1e-6, `hand onset ${h.lastOnset}`);
  assert.ok(fired - h.lastOnset >= 330 && fired - h.lastOnset <= 700, `hand onset-to-detect ${fired - h.lastOnset} ms`);
});

import { FrameGate } from "../public/js/gesture-logic.js";
const rate = (inFps, target) => { const g = new FrameGate(target); let n = 0; for (let i = 0; i < inFps * 10; i++) if (g.ready(i * 1000 / inFps)) n++; return n / 10; };
test("frame gate reaches the target rate from a 15 fps camera (was 7.5 with the gap rule)", () => { const r = rate(15, 12); assert.ok(r >= 11 && r <= 12.5, `${r} fps`); });
test("frame gate reaches the target rate from a 30 fps camera", () => { const r = rate(30, 12); assert.ok(r >= 11.5 && r <= 12.5, `${r} fps`); });
test("frame gate never exceeds the camera rate and does not burst after a stall", () => {
  assert.ok(rate(8, 12) <= 8.01);
  const g = new FrameGate(12); let burst = 0; g.ready(0); for (let t = 3000; t < 3080; t += 10) if (g.ready(t)) burst++; // the next normal slot is 83 ms later
  assert.equal(burst, 1, "one frame after a 3 s stall, then back to the normal spacing");
});
