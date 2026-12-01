// Pure gesture detectors (plan/00-overview.md section 9). No DOM, no MediaPipe: fed numbers, return events.
import { CFG } from "./config.js";

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// Decides which camera frames to process to hold a target rate. Schedules by due time, not by the gap since the last frame:
// a gap rule with a 15 fps camera and a 12 fps target keeps only every second frame (7.5 fps).
export class FrameGate {
  constructor(fps) { this.setFps(fps); this.due = -Infinity; }
  setFps(fps) { this.period = 1000 / fps; }
  ready(now) {
    if (now < this.due - 1) return false;
    this.due = now - this.due > this.period ? now + this.period : this.due + this.period; // after a stall, restart the schedule
    return true;
  }
}

export class HandRaiseDetector {
  constructor(cfg = CFG) { this.cfg = cfg; this.buf = []; this.armed = true; this.runStart = null; this.lastOnset = null; }

  // wrists: [{y, visibility}], nose: {y}. y grows downward. Returns "hand_raise" or null.
  push({ t, wrists, nose }) {
    const c = this.cfg;
    const raised = !!nose && wrists.some((w) => (w.visibility ?? 1) >= 0.5 && w.y < nose.y - c.HAND_Y_MARGIN);
    this.buf.push({ t, raised });
    if (!raised) this.runStart = null; else if (this.runStart === null) this.runStart = t; // when the current raised stretch began
    const keep = Math.max(c.HAND_HOLD_MS, c.HAND_DOWN_MS) + 200;
    while (this.buf.length && t - this.buf[0].t > keep) this.buf.shift();

    const win = (ms) => this.buf.filter((f) => t - f.t <= ms);
    const spanOk = (w, ms) => w.length >= 3 && t - w[0].t >= ms * 0.8;
    if (this.armed) {
      const w = win(c.HAND_HOLD_MS);
      if (spanOk(w, c.HAND_HOLD_MS) && w.filter((f) => f.raised).length / w.length >= 0.7) {
        this.armed = false; // rising edge only: a hand that stays up fires once
        this.lastOnset = this.runStart;
        return "hand_raise";
      }
    } else {
      const w = win(c.HAND_DOWN_MS);
      if (spanOk(w, c.HAND_DOWN_MS) && w.filter((f) => !f.raised).length / w.length >= 0.7) this.armed = true;
    }
    return null;
  }
}

export class NodDetector {
  constructor(cfg = CFG) {
    this.cfg = cfg; this.ring = []; this.recent = []; this.baseline = null;
    this.armed = false; this.lastFire = -Infinity; this.unarmedCount = 0; this.lastDelta = 0; this.lastOnset = null; this._onset = null;
  }

  arm() {
    const c = this.cfg;
    if (this.recent.length) this.baseline = median(this.recent.map((f) => f.pitch));
    this.armed = true;
    void c;
  }
  disarm() { this.armed = false; }

  // Returns "nod" (armed), "nod_unarmed" (detected while not armed; counted as a false-positive sample) or null.
  push({ t, pitch, yaw, facePresent = true }) {
    const c = this.cfg;
    this.recent.push({ t, pitch });
    while (this.recent.length && t - this.recent[0].t > c.NOD_BASELINE_MS) this.recent.shift();
    if (this.baseline === null) this.baseline = pitch;

    const delta = facePresent ? pitch - this.baseline : this.lastDelta;
    // baseline follows slow drift only; during a quick move it must stay put or the nod would cancel itself
    if (facePresent && Math.abs(delta) < c.NOD_DOWN * 0.5) this.baseline += c.NOD_BASELINE_ALPHA * (pitch - this.baseline);
    this.lastDelta = delta;

    this.ring.push({ t, d: delta, yaw, present: facePresent });
    while (this.ring.length && t - this.ring[0].t > c.NOD_WINDOW_MS) this.ring.shift();
    if (t - this.lastFire < c.NOD_REFRACTORY_MS) return null;
    if (!this._detect()) return null;

    this.lastFire = t; this.ring = []; this.lastOnset = this._onset;
    if (this.armed) return "nod";
    this.unarmedCount++;
    return "nod_unarmed";
  }

  _detect() {
    const c = this.cfg; const r = this.ring; const lo = c.NOD_DOWN * c.NOD_RETURN_RATIO;
    if (r.length < 4 || r.filter((f) => f.present).length / r.length < 0.8) return false;
    let peak = 0;
    for (let i = 1; i < r.length; i++) if (r[i].d > r[peak].d) peak = i;
    if (r[peak].d < c.NOD_DOWN || peak === r.length - 1) return false;
    let start = peak; while (start > 0 && r[start - 1].d >= lo) start--;
    if (start === 0 && r[0].d >= lo) return false; // window began mid-motion: not a clean down-and-back
    let end = peak + 1; while (end < r.length && r[end].d > lo) end++;
    if (end >= r.length) return false; // has not returned yet
    const dur = r[end].t - r[start].t;
    if (dur < c.NOD_MIN_MS || dur > c.NOD_MAX_MS) return false;
    for (let i = start; i <= end; i++) if (Math.abs(r[i].yaw - r[start].yaw) >= c.NOD_MAX_YAW) return false;
    this._onset = r[start].t; // when the head started down: onset-to-detect is the recognition delay
    return true;
  }
}
