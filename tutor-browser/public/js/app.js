// Boot and wiring for Setup A. Everything runs here; the Node server only holds keys.
import { CFG } from "./config.js";
import { loadRouter } from "./intents.js";
import { TutorController } from "./controller.js";
import { Player } from "./player.js";
import { Tts } from "./tts.js";
import { Stt } from "./stt.js";
import { Mic } from "./mic.js";
import { TurnAssembler } from "./turn.js";
import { llmAnswer } from "./llm.js";
import { Metrics } from "./metrics.js";
import { Debug } from "./debug.js";
import { Deck } from "/deck/deck.js";

const q = new URLSearchParams(location.search);
const flags = { loopback: q.get("loopback") === "1", lite: q.get("lite") === "1", vision: q.get("vision") !== "0", debug: q.get("debug") === "1", mic: q.get("mic") !== "0", autostart: q.get("autostart") !== "0" && q.get("echotest") !== "1", echotest: q.get("echotest") === "1" };
const $ = (id) => document.getElementById(id);
const status = (t) => { $("status").textContent = t; };
const debug = new Debug();
const metrics = new Metrics({ loopback: flags.loopback, lite: flags.lite });
const getToken = async () => (await (await fetch("/api/dg-token")).json()).access_token;
window.tutor = { flags }; // for the console / tests
addEventListener("error", (e) => metrics.event("client_error", { message: String(e.message).slice(0, 160), where: `${e.filename?.split("/").pop()}:${e.lineno}` }));
addEventListener("unhandledrejection", (e) => metrics.event("client_error", { message: String(e.reason?.message || e.reason).slice(0, 160), kind: "promise" }));

function lessonTexts(lesson) {
  const out = [...Object.values(CFG.FIXED)];
  for (const s of lesson.slides) {
    out.push(s.recap);
    for (const st of s.steps) {
      out.push(st.say, st.hint, st.onCorrect, st.onWrong, st.onGiveUp);
      for (const k of ["onYes", "onNo", "onSilence"]) if (st[k]) out.push(st[k].say);
    }
  }
  return out.filter(Boolean);
}

async function boot() {
  status("Loading lesson…");
  const lesson = await (await fetch("/deck/lesson.json")).json();
  const router = await loadRouter();
  const deck = new Deck($("deck")); await deck.load("/deck/slides.html");

  status("Starting audio…");
  const player = new Player({ loopback: flags.loopback }); await player.init();
  const tts = new Tts({ getToken, log: debug.log.bind(debug) }); await tts.connect(); tts.keepWarm();
  window.tutor.tts = tts; window.tutor.player = player;
  await tts.precache(lessonTexts(lesson), (d, n) => status(`Preparing lesson… ${d}/${n}`));

  status("Waiting for microphone and camera permission…");
  let ctl; let lastVadEnd = null; let echoProbe = null; // echo test: sees every STT result while the tutor plays
  const stt = new Stt({
    getToken, log: (e, d) => { debug.log(e, d); metrics.event(e, d); },
    on: { results: (r) => { echoProbe?.(r); turns.onResults(r); }, utteranceEnd: (t) => turns.onUtteranceEnd(t), speechStarted: () => { debug.log("speech_started"); ctl?.onSpeechStarted(); } },
  });
  const turns = new TurnAssembler({
    stt,
    onInterim: (t) => { debug.caption("you", t, true); ctl?.onInterim(t); },
    onTurn: (text, meta) => { debug.caption("you", text); meta.extra = { ...meta.extra, t_vad_end: lastVadEnd }; ctl.onFinalTurn(text, meta); },
  });
  // The local energy detector reacts within ~20 ms (Deepgram's SpeechStarted takes ~0.7 s); it only ever holds the post-answer pause.
  const mic = new Mic({ onFrame: (pcm) => stt.send(pcm), onVad: (k, t) => { if (k === "end") lastVadEnd = t; else ctl?.onSpeechStarted(); } });
  if (flags.mic) {
    await mic.start(); await stt.start();
    debug.log("mic_settings", { echoCancellation: mic.settings.echoCancellation, noiseSuppression: mic.settings.noiseSuppression });
  }

  let vision = null; const visionState = { fps: "-", ms: "-", delegate: "-", nodUnarmed: 0 };
  if (flags.vision && flags.mic) {
    const { Vision } = await import("./vision.js");
    vision = new Vision({
      video: $("cam"), overlay: $("overlay"), lite: flags.lite, log: (e, d) => { debug.log(e, d); metrics.event(e, d); },
      onGesture: (type, meta) => {
        const onset = meta.onset != null ? Math.round(meta.t - meta.onset) : null; // gesture started -> recognised
        if (type === "nod_unarmed") metrics.event("nod_unarmed", { onset_to_detect_ms: onset }); else metrics.event(type === "nod" ? "nod_fired" : "hand_fired", { onset_to_detect_ms: onset });
        ctl.onGesture(type, meta);
      },
      onFrame: (s) => { Object.assign(visionState, s); debug.pitch(s.delta, CFG.NOD_DOWN); $("b-hand").classList.toggle("on", s.handUp); },
    });
    await vision.start(); window.tutor.vision = vision;
  }

  // ---- io for the controller ----
  const timers = {};
  const io = {
    now: () => performance.now(),
    setTimer: (n, ms, fn) => { clearTimeout(timers[n]); timers[n] = setTimeout(fn, ms); },
    clearTimer: (n) => clearTimeout(timers[n]),
    speak(text, { cacheKey, onStart, onEnd }) {
      debug.caption("tutor", text);
      const utt = player.newUtterance({ onStart: (tPlay) => onStart({ tTtsFirstAudio: utt.tFirstData, tPlaybackStart: tPlay }), onEnd });
      const key = cacheKey ?? text, playCached = () => { utt.push(tts.cache.get(key)); utt.end(); };
      const stream = () => tts.stream(text, utt).catch((e) => { debug.log("tts_failed", { error: String(e) }); utt.end(); });
      if (tts.cache.has(key)) playCached();
      else if (tts.inflight.has(key)) tts.inflight.get(key).then(() => { if (utt.stopped) return; if (tts.cache.has(key)) playCached(); else stream(); });
      else stream();
      return { stop() { utt.stop(); tts.cancel(); } };
    },
    stopAudio: () => { player.stopAll(); tts.cancel(); },
    // sentence 1 streams over the socket at once; later sentences are fetched while the earlier ones play
    llmAnswer: (req, cb) => { let first = true; return llmAnswer(req, { ...cb, onSentence: (s) => { if (first) first = false; else tts.prefetch(s); cb.onSentence(s); } }); },
    deck: { show: (i, o) => deck.show(i, o), reveal: (id) => deck.reveal(id) },
    nod: { arm: () => { vision?.nod.arm(); $("b-nod").classList.add("on"); }, disarm: () => { vision?.nod.disarm(); $("b-nod").classList.remove("on"); } },
    log: (e, d) => { debug.log(e, d); metrics.event(e, d); }, // includes each "turn" (transcript + intent) so the processing log is complete
    metric: (r) => { metrics.turn(r); debug.log("latency", { kind: r.kind, ms: r.latency_ms, median: metrics.medianLatency() }); },
  };
  ctl = new TutorController({ lesson, router, io, cfg: CFG });
  window.tutor.ctl = ctl; window.tutor.metrics = metrics;

  setInterval(() => {
    $("b-state").textContent = ctl.state;
    debug.stats({
      state: ctl.state, "median latency ms": metrics.medianLatency() ?? "-", turns: metrics.turns.length,
      "echo dropped": ctl.stats.echoDropped, "barge-ins": ctl.stats.bargeIns, "nod unarmed": ctl.stats.nodUnarmed,
      vision: `${visionState.delegate} ${visionState.fps}fps ${visionState.ms}ms`,
    });
  }, 250);
  metrics.event("session_start");
  setInterval(() => metrics.event("vision_stats", { fps: visionState.fps, ms: visionState.ms, delegate: visionState.delegate }), 5000);
  const usage = () => metrics.post({ usage: "session", stt_seconds: Math.round(stt.billedSeconds()), tts_chars: tts.chars });
  setInterval(usage, 15000); addEventListener("pagehide", () => { usage(); metrics.event("session_end"); });

  const pauseBtn = $("pauseBtn");
  pauseBtn.disabled = false;
  pauseBtn.onclick = () => {
    const pausing = ctl.state !== "PAUSED";
    if (pausing) ctl.pause(); else ctl.unpause();
    pauseBtn.setAttribute("aria-pressed", String(pausing)); pauseBtn.textContent = pausing ? "Resume" : "Pause";
    if (pausing) debug.caption("tutor", "Paused. Press Resume when you are ready.", true);
  };
  setInterval(() => { if (ctl.state === "ENDED") pauseBtn.disabled = true; }, 500);

  if (flags.debug) addTests({ tts, player, lesson });
  if (flags.echotest) addEchoTest({ tts, player, lesson, mic, setProbe: (f) => { echoProbe = f; } });
  $("start").remove();
  if (flags.autostart) ctl.start();
}

// Manual checks for phase A3 (?debug=1): plays cached lines back to back, streams a line, and cuts one mid-sentence.
function addTests({ tts, player, lesson }) {
  const box = $("tests"); box.hidden = false;
  const btn = (label, fn) => { const b = document.createElement("button"); b.textContent = label; b.onclick = fn; box.append(b); };
  const play = (text) => new Promise((res) => { const u = player.newUtterance({ onStart: (t) => debug.log("play_start", { t: Math.round(t) }), onEnd: res }); const c = tts.cache.get(text); if (c) { u.push(c); u.end(); } else tts.stream(text, u); window.tutor.lastUtt = u; });
  btn("play slide 1 lines", async () => { for (const s of lesson.slides[0].steps) await play(s.say); });
  btn("stream a line", () => play("This sentence was streamed over the web socket."));
  btn("stop after 700ms", () => { play("This is a long sentence that we will cut off in the middle to test the stop."); const t0 = performance.now(); setTimeout(() => { window.tutor.lastUtt.stop(); tts.cancel(); debug.log("stopped", { after_ms: Math.round(performance.now() - t0) }); }, 700); });
}

// Echo test (?echotest=1, optionally &loopback=1): plays about 15 s of tutor lines on the speakers while the student stays
// silent, and counts the words speech-to-text hears. Every word heard is the tutor's own voice coming back.
function addEchoTest({ tts, player, lesson, mic, setProbe }) {
  const box = $("tests"); box.hidden = false;
  const b = document.createElement("button"); b.textContent = `Run echo test (${flags.loopback ? "loopback ON" : "loopback off"}): stay silent`; box.append(b);
  const lines = lesson.slides[1].steps.filter((s) => s.type === "line").map((s) => s.say).slice(1, 5);
  const play = (text) => new Promise((res) => { const u = player.newUtterance({ onStart: () => {}, onEnd: res }); u.push(tts.cache.get(text)); u.end(); });
  b.onclick = async () => {
    b.disabled = true; const finals = []; let interims = 0; const t0 = performance.now();
    setProbe((r) => { if (!r.text) return; if (r.isFinal) finals.push(r.text); else interims++; });
    for (const l of lines) await play(l);
    await new Promise((r) => setTimeout(r, 1500)); // late echo still arrives after the audio stops
    setProbe(null);
    const words = finals.join(" ").split(/\s+/).filter(Boolean).length, secs = Math.round((performance.now() - t0) / 1000);
    metrics.event("echo_test", { loopback: flags.loopback, seconds: secs, words_heard: words, finals: finals.length, interims, heard: finals.join(" | ").slice(0, 300), mic_echo_cancellation: mic.settings?.echoCancellation });
    debug.log("echo_test", { loopback: flags.loopback, words_heard: words });
    b.textContent = `Done: heard ${words} of the tutor's words in ${secs} s (loopback ${flags.loopback ? "ON" : "off"}). ${flags.loopback ? "" : "Now reload with &loopback=1 and run it again."}`;
  };
}

$("startBtn").onclick = async () => {
  $("startBtn").disabled = true;
  try { await boot(); } catch (e) { console.error(e); status(`Failed: ${e.message}`); $("startBtn").disabled = false; }
};
