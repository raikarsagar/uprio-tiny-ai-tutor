// Per-turn latency records and session events -> POST /api/metrics (appended to metrics/A-<date>.jsonl).
export class Metrics {
  constructor(extra = {}) { this.extra = { setup: "A", ...extra }; this.turns = []; this.counts = {}; }
  post(obj) { try { fetch("/api/metrics", { method: "POST", body: JSON.stringify({ ...this.extra, wall_ms: Date.now(), ...obj }), keepalive: true }); } catch { /* best effort */ } }
  turn(rec) { this.turns.push(rec); this.post(rec); }
  event(name, data = {}) { this.counts[name] = (this.counts[name] || 0) + 1; this.post({ event: name, t: Math.round(performance.now()), ...data }); }
  medianLatency() { const l = this.turns.map((t) => t.latency_ms).filter((x) => Number.isFinite(x)).sort((a, b) => a - b); return l.length ? l[l.length >> 1] : null; }
}
