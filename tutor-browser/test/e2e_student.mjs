// Scripted student for Setup A: headless Chrome runs the real page; the microphone is replaced by synthesised speech.
// Same script and the same measurements as Setup B's bot (shared/student_script.json), measured inside the page:
//   response = student's audio ends -> tutor's first sound (at the player's output node, before the OS audio stack)
//   stop     = student starts talking over the tutor -> tutor silent
//   gaps     = silences between tutor lines with no student speech in between
// Needs the Setup A server running (npm start). Usage: node --env-file=../.env test/e2e_student.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const { steps } = JSON.parse(fs.readFileSync(path.join(ROOT, "shared/student_script.json"), "utf8"));
const log = (...a) => console.log(`${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s`, ...a);
const T0 = Date.now();

async function synth(text) {
  const r = await fetch("https://api.deepgram.com/v1/speak?model=aura-2-luna-en&encoding=linear16&sample_rate=16000&container=none", {
    method: "POST", headers: { Authorization: `Token ${process.env.DEEPGRAM_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ text }),
  });
  if (!r.ok) throw new Error(`tts ${r.status}`);
  return Buffer.from(await r.arrayBuffer()).toString("base64");
}

// Runs in the page before any app code.
const INJECT = () => {
  const S = (window.__student = { segs: [], reveals: [], speaking: false, lastLoud: 0, segStart: 0 });
  const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (c) => {
    if (c && c.audio && !c.video) { // the microphone: a stream we can talk into
      S.ctx = new AudioContext({ sampleRate: 16000 });
      S.dest = S.ctx.createMediaStreamDestination();
      const keep = S.ctx.createConstantSource(); keep.offset.value = 0; keep.connect(S.dest); keep.start();
      return S.dest.stream;
    }
    return orig(c); // the camera: Chrome's fake device
  };
  S.play = (b64) => new Promise((res) => {
    const bin = atob(b64), n = bin.length / 2, f = new Float32Array(n);
    for (let i = 0; i < n; i++) { let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8); if (v >= 32768) v -= 65536; f[i] = v / 32768; }
    const buf = S.ctx.createBuffer(1, n, 16000); buf.copyToChannel(f, 0);
    const src = S.ctx.createBufferSource(); src.buffer = buf; src.connect(S.dest);
    const start = performance.now(); src.onended = () => res({ start, end: performance.now() }); src.start();
  });
  new MutationObserver((ms) => {
    for (const m of ms) if (m.target.classList?.contains("shown") && !S.reveals.some((r) => r.id === m.target.id)) S.reveals.push({ id: m.target.id, t: performance.now() });
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ["class"] });
  const mon = setInterval(() => { // tutor sound, segmented with a 250 ms silence rule
    const p = window.tutor?.player; if (!p?.out) return; clearInterval(mon);
    const an = p.ctx.createAnalyser(); an.fftSize = 1024; p.out.connect(an); const b = new Float32Array(an.fftSize);
    setInterval(() => {
      an.getFloatTimeDomainData(b); let s = 0; for (const v of b) s += v * v; const rms = Math.sqrt(s / b.length), now = performance.now();
      if (rms > 0.01) { S.lastLoud = now; if (!S.speaking) { S.speaking = true; S.segStart = now; } }
      else if (S.speaking && now - S.lastLoud > 250) { S.speaking = false; S.segs.push({ start: S.segStart, end: S.lastLoud }); }
    }, 20);
  }, 100);
};

const audio = {};
for (const s of steps) audio[s.say] ??= await synth(s.say);
log(`synthesised ${Object.keys(audio).length} utterances`);

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: "new", userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), "tutor-e2e-")),
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--mute-audio"],
});
const page = await browser.newPage();
page.on("pageerror", (e) => log("PAGE ERROR", e.message));
await page.evaluateOnNewDocument(INJECT);
await page.goto("http://localhost:5173/", { waitUntil: "load" });
await page.click("#startBtn");
await page.waitForFunction(() => !document.getElementById("start") && window.tutor?.ctl, { timeout: 90000 });
log("lesson started");

const state = () => page.evaluate(() => { const S = window.__student; return { now: performance.now(), reveals: S.reveals, segs: S.segs, speaking: S.speaking, lastLoud: S.lastLoud, segStart: S.segStart, ctl: window.tutor.ctl.state }; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = []; let lastSayEnd = 0;

for (const step of steps) {
  const w = step.wait, t0 = Date.now(); let ok = false;
  while (Date.now() - t0 < 90000) {
    const st = await state();
    if (w.reveal && st.reveals.some((r) => r.id === w.reveal)) { await sleep(w.delay_ms || 0); ok = true; break; }
    if (w.tutor_silent_ms) {
      const spokeSince = st.segs.some((g) => g.start > lastSayEnd) || (st.speaking && st.segStart > lastSayEnd);
      if (spokeSince && !st.speaking && st.now - st.lastLoud >= w.tutor_silent_ms) { ok = true; break; }
    }
    await sleep(50);
  }
  if (!ok) { log("TIMEOUT waiting for", step.label); results.push({ ...step, timed_out: true }); continue; }
  const before = await state();
  const said = await page.evaluate((b) => window.__student.play(b), audio[step.say]);
  lastSayEnd = said.end;
  log(`said "${step.say}"`);
  await sleep(6000); // long enough for the reply to start
  results.push({ ...step, say_start: said.start, say_end: said.end, tutor_speaking_at_start: before.speaking });
}
await sleep(5000);
const final = await state();
await browser.close();

// ---- measurements (page clock) ----
const segs = final.segs.concat(final.speaking ? [{ start: final.segStart, end: final.lastLoud }] : []);
for (const r of results) {
  if (r.timed_out) continue;
  r.talked_over = segs.some((g) => g.start < r.say_end && g.end > r.say_end); // tutor still (or again) talking when the student finished
  const next = segs.find((g) => g.start > r.say_end);
  r.response_ms = !r.talked_over && next ? Math.round(next.start - r.say_end) : null;
  if (r.tutor_speaking_at_start) { const cut = segs.find((g) => g.start < r.say_start && g.end >= r.say_start); r.stop_ms = cut ? Math.round(cut.end - r.say_start) : null; }
}
const says = results.filter((r) => !r.timed_out);
const gaps = [];
for (let i = 1; i < segs.length; i++) {
  const a = segs[i - 1].end, b = segs[i].start;
  if (b - a < 3000 && !says.some((r) => r.say_start < b && r.say_end > a)) gaps.push(Math.round(b - a));
}
const out = { setup: "A", when: new Date().toISOString(), steps: results, gaps_ms: gaps, tutor_segments: segs.length, segments: segs.map((g) => [Math.round(g.start), Math.round(g.end)]) };
fs.writeFileSync(path.join(ROOT, "metrics/student-A.json"), JSON.stringify(out, null, 1));
for (const r of results) log(`${r.label.padEnd(34)} ${r.timed_out ? "TIMED OUT" : r.talked_over ? "tutor was still talking when the student finished" : `response ${r.response_ms} ms${r.stop_ms != null ? `, tutor stopped ${r.stop_ms} ms after the student started` : ""}`}`);
log(`gaps between tutor lines: n=${gaps.length}, median ${gaps.sort((x, y) => x - y)[gaps.length >> 1]} ms`);
