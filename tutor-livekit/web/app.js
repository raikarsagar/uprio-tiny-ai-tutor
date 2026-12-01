// Thin client for Setup C: publishes the mic and camera, plays the agent's audio, and obeys the agent's RPC calls
// (show a slide, reveal an element, update captions and the debug panel). All lesson logic lives in the Python agent.
import { Room, RoomEvent, Track } from "https://cdn.jsdelivr.net/npm/livekit-client@2.24.1/dist/livekit-client.esm.mjs";
import { Deck } from "/deck/deck.js";

const $ = (id) => document.getElementById(id);
const status = (t) => { $("status").textContent = t; };
const NOD_DOWN = 0.022; // keep in step with agent/config.py, only used to draw the threshold line
const lines = [];
const log = (l) => { lines.push(`${(performance.now() / 1000).toFixed(1)}s ${l}`); if (lines.length > 40) lines.shift(); $("log").textContent = lines.join("\n"); $("log").scrollTop = 1e9; };
let sparkData = [];

function pitch(delta) {
  const c = $("spark").getContext("2d"), w = c.canvas.width, h = c.canvas.height, y = (v) => h / 2 - (v / 0.12) * (h / 2);
  sparkData.push(delta); if (sparkData.length > 90) sparkData.shift();
  c.clearRect(0, 0, w, h); c.strokeStyle = "#c33"; c.beginPath(); c.moveTo(0, y(NOD_DOWN)); c.lineTo(w, y(NOD_DOWN)); c.stroke();
  c.strokeStyle = "#2b4acb"; c.beginPath(); sparkData.forEach((v, i) => (i ? c.lineTo((i / 90) * w, y(v)) : c.moveTo(0, y(v)))); c.stroke();
}

async function boot() {
  status("Loading…");
  const deck = new Deck($("deck")); await deck.load("/deck/slides.html");
  const { url, token } = await (await fetch("/token")).json();
  const room = new Room({
    adaptiveStream: false, dynacast: false,
    audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    videoCaptureDefaults: { resolution: { width: 320, height: 240, frameRate: 15 } },
    publishDefaults: { simulcast: false },
  });
  const lp = room.localParticipant;
  const ok = (fn) => async (data) => { try { fn(JSON.parse(data.payload || "{}")); } catch (e) { log(`rpc error ${e}`); } return "ok"; };
  lp.registerRpcMethod("deck.show", ok((p) => deck.show(p.i, p.revealAll ? { revealAll: true } : { reveal: p.reveal || [] })));
  lp.registerRpcMethod("deck.reveal", ok((p) => deck.reveal(p.id)));
  lp.registerRpcMethod("ui.caption", ok((p) => { const el = $("caption"); el.classList.toggle("dim", !!p.dim || p.who === "you" && p.dim); el.textContent = `${p.who === "tutor" ? "Tutor" : "You"}: ${p.text}`; }));
  lp.registerRpcMethod("ui.log", ok((p) => log(p.line)));
  lp.registerRpcMethod("ui.debug", ok((p) => {
    $("b-state").textContent = p.state; $("b-nod").classList.toggle("on", !!p.armed); $("b-hand").classList.toggle("on", !!p.hand_up);
    pitch(p.delta || 0);
    $("stats").textContent = [`state: ${p.state}`, `median latency ms: ${p.median_ms ?? "-"}`, `echo dropped: ${p.echo_dropped}`, `barge-ins: ${p.barge_ins}`,
      `nod unarmed: ${p.nod_unarmed}`, `vision (server): ${p.fps}fps ${p.ms}ms  seen ${p.frames_seen} done ${p.frames_processed} dropped ${p.dropped_busy}`].join("\n");
  }));

  room.on(RoomEvent.TrackSubscribed, (track) => { if (track.kind === Track.Kind.Audio) { const el = track.attach(); el.autoplay = true; document.body.append(el); log("agent audio attached"); } });
  room.on(RoomEvent.Disconnected, () => log("disconnected"));
  status("Connecting…");
  await room.connect(url, token);
  await room.startAudio(); // inside the Start click, so the browser lets the agent's audio play
  status("Waiting for microphone and camera permission…");
  await lp.setMicrophoneEnabled(true);
  await lp.setCameraEnabled(true);
  const cam = lp.getTrackPublication(Track.Source.Camera);
  if (cam?.track) cam.track.attach($("cam"));

  status("Waiting for the tutor…");
  let agent = null;
  for (let i = 0; i < 100 && !agent; i++) { agent = [...room.remoteParticipants.values()].find((p) => p.identity !== lp.identity); if (!agent) await new Promise((r) => setTimeout(r, 300)); }
  if (!agent) throw new Error("the agent did not join: is `uv run python -m agent.agent dev` running?");
  window.tutor = { room, deck };
  const pauseBtn = $("pauseBtn"); pauseBtn.disabled = false;
  pauseBtn.onclick = async () => {
    const pausing = pauseBtn.getAttribute("aria-pressed") !== "true";
    await lp.performRpc({ destinationIdentity: agent.identity, method: pausing ? "pause" : "resume", payload: "" });
    pauseBtn.setAttribute("aria-pressed", String(pausing)); pauseBtn.textContent = pausing ? "Resume" : "Pause";
  };
  $("start").remove();
  await lp.performRpc({ destinationIdentity: agent.identity, method: "ready", payload: "", responseTimeout: 15000 });
}

$("startBtn").onclick = async () => {
  $("startBtn").disabled = true;
  try { await boot(); } catch (e) { console.error(e); status(`Failed: ${e.message}`); $("startBtn").disabled = false; }
};
