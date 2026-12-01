// Debug panel + caption bar. Display only.
const $ = (id) => document.getElementById(id);

export class Debug {
  constructor() { this.lines = []; this.spark = $("spark")?.getContext("2d"); this.sparkData = []; }
  caption(who, text, dim = false) { const el = $("caption"); if (!el) return; el.dataset.who = who; el.classList.toggle("dim", dim); el.textContent = `${who === "tutor" ? "Tutor" : "You"}: ${text}`; }
  log(e, d = {}) {
    const line = `${(performance.now() / 1000).toFixed(1)}s ${e} ${Object.keys(d).length ? JSON.stringify(d).slice(0, 110) : ""}`;
    this.lines.push(line); if (this.lines.length > 40) this.lines.shift();
    const el = $("log"); if (el) { el.textContent = this.lines.join("\n"); el.scrollTop = el.scrollHeight; }
  }
  stats(o) { const el = $("stats"); if (el) el.textContent = Object.entries(o).map(([k, v]) => `${k}: ${v}`).join("\n"); }
  // pitch delta sparkline with the nod threshold line
  pitch(delta, thr) {
    if (!this.spark) return;
    this.sparkData.push(delta); if (this.sparkData.length > 90) this.sparkData.shift();
    const c = this.spark, w = c.canvas.width, h = c.canvas.height, y = (v) => h / 2 - (v / 0.12) * (h / 2);
    c.clearRect(0, 0, w, h); c.strokeStyle = "#c33"; c.beginPath(); c.moveTo(0, y(thr)); c.lineTo(w, y(thr)); c.stroke();
    c.strokeStyle = "#2b4acb"; c.beginPath(); this.sparkData.forEach((v, i) => (i ? c.lineTo((i / 90) * w, y(v)) : c.moveTo(0, y(v)))); c.stroke();
  }
}
