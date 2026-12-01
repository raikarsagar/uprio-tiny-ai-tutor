# Setup A: browser-native tutor

Everything runs in the browser except a small Node server that holds the API keys. Read `00-overview.md` first: the lesson schema, intents, state machine, echo guard, LLM prompt, gesture maths and metrics schema are defined there and are **not repeated** here.

## A0. Architecture

```
Browser (one page)
 ├─ deck (web/deck)                      ← controller calls show/reveal
 ├─ mic ─► AudioWorklet (PCM16 16 kHz) ─► WebSocket ─► Deepgram STT (nova-3)
 │                                         ◄─ Results / SpeechStarted / UtteranceEnd
 ├─ controller (state machine, intents, timers, echo guard)
 │     ├─ ask ─► fetch /api/llm (streamed text) ─► sentence splitter
 │     └─ speak ─► Deepgram TTS WebSocket (aura-2) ─► player (WebAudio) ─► speakers
 │                 (lesson lines: pre-synthesised at startup, played from cache)
 ├─ camera ─► 320 px canvas ─► MediaPipe Face + Pose (lite) ─► gesture-logic ─► controller
 └─ debug panel + metrics ─► POST /api/metrics

Node server (tutor-browser/server.js)
 ├─ GET  /api/dg-token   → POST https://api.deepgram.com/v1/auth/grant {ttl_seconds: 30} → {access_token}
 ├─ POST /api/llm        → OpenRouter chat/completions (stream, SSE) → re-emitted as chunked text/plain
 ├─ POST /api/tts        → Deepgram REST TTS (for the startup pre-cache; keeps the key server-side)
 ├─ POST /api/metrics    → append a JSON line to metrics/A-<date>.jsonl
 └─ static: / → tutor-browser/public, /deck → web/deck, /shared → shared, /models → models
```

## A1. Files to create

```
tutor-browser/
├── package.json           # "type":"module"; no runtime deps needed (OpenRouter is plain fetch + SSE). Node ≥ 20 (uses --env-file, global fetch)
├── server.js
├── public/
│   ├── index.html         # layout: deck ~75% width, right column: webcam (mirrored) + debug panel; caption bar under deck; Start button
│   ├── css/app.css
│   └── js/
│       ├── config.js        # all constants from 00 §5 and §9 + Deepgram URLs/params
│       ├── app.js           # boot: Start button (user gesture → AudioContext + getUserMedia), wires modules
│       ├── pcm-worklet.js   # AudioWorkletProcessor: downsample to 16 kHz mono Int16, post 20 ms frames
│       ├── mic.js           # getUserMedia(audio constraints) + worklet + local RMS VAD (for metrics)
│       ├── stt.js           # Deepgram listen WS client, emits interim/final/speechStarted/utteranceEnd
│       ├── tts.js           # Deepgram speak WS client + REST pre-cache via /api/tts
│       ├── player.js        # WebAudio playback queue, stop(), playback-start timestamps, optional echo loopback
│       ├── echo.js          # self-transcript filter (00 §6)
│       ├── intents.js       # loads shared/intents.json, route(text, state, step) → intent
│       ├── llm.js           # fetch /api/llm stream → async iterator of sentences
│       ├── controller.js    # PURE state machine; all side effects through an injected `io`
│       ├── vision.js        # camera, MediaPipe init, throttled frame loop, adaptive fps
│       ├── gesture-logic.js # PURE: HandRaiseDetector, NodDetector (00 §9)
│       ├── metrics.js       # per-turn record builder, POST /api/metrics
│       └── debug.js         # panel: state, transcripts, echo drops, vision fps/ms, Δpitch sparkline, latency
└── test/
    ├── intents.test.js
    ├── gesture-logic.test.js
    └── scenario.test.js     # runs shared/scenario.json through controller with fake io + virtual clock
scripts/download_models.sh   # (repo root) curl MediaPipe .task files into models/
scripts/latency_report.py    # (repo root) see 00 §10
```

**Key rule:** `controller.js` must not touch the DOM, WebSocket, AudioContext or `setTimeout` directly. It receives:

```js
io = {
  now(),                            // ms
  setTimer(name, ms, fn), clearTimer(name),
  speak(text, {cacheKey}) -> { started: Promise<t>, ended: Promise<{interrupted:boolean}>, stop() },
  stopAudio(),
  llmStream(messages, context) -> AsyncIterable<string sentence>  (+ abort()),
  deck: { show(i, opts), reveal(id) },
  nod: { arm(), disarm() },
  log(event, data), metric(record)
}
```

The tests implement a fake `io` with a virtual clock. The live app implements it with real modules.

---

## Phase A1: Node server

**Steps**
1. `npm init -y` and set `"type":"module"`. No SDK is needed.
2. `server.js` uses Node's built-in `http`. No framework is needed. Run it with `node --env-file=../.env server.js`. Port `5173`.
3. `GET /api/dg-token`: POST to `https://api.deepgram.com/v1/auth/grant` with header `Authorization: Token ${DEEPGRAM_API_KEY}` and body `{"ttl_seconds":30}`. Return `{access_token}`. On non-200, return 502 with the error body logged.
   - **A 403 "Insufficient permissions" means the API key's role is below Member.** It still works for STT and TTS with the `Token` header, but it can't mint browser tokens. Either the user creates a Member-role key, or the server proxies the two Deepgram WebSockets (the `ws` package, upstream header `Authorization: Token <key>`). Record which in `DEVIATIONS.md`.
4. `POST /api/llm` takes body `{system, history:[{role:"user"|"assistant", text}], user}`.
   - `fetch("https://openrouter.ai/api/v1/chat/completions", {method:"POST", headers:{Authorization:`Bearer ${OPENROUTER_API_KEY}`, "Content-Type":"application/json", "X-Title":"uprio-tiny-tutor"}, body: JSON.stringify({model: process.env.LLM_MODEL, messages:[{role:"system",content:system}, ...history, {role:"user",content:user}], stream:true, temperature:0.3, max_tokens:120, reasoning: JSON.parse(process.env.LLM_REASONING)})})`.
   - **Parse the SSE stream:**
     - Buffer by `\n`.
     - Skip lines starting with `:`.
     - For `data: [DONE]`, end the stream.
     - Otherwise parse the JSON and write `choices[0]?.delta?.content` (if non-empty) straight to the client response (`Transfer-Encoding: chunked`, `text/plain`).
   - When a chunk has `usage`, append `{"usage":"llm", model, ...usage}` to the metrics jsonl.
   - If the client disconnects (barge-in abort), abort the upstream fetch too, using an `AbortController` tied to `req.on("close")`.
   - On upstream non-200: log the body and return 502. A 400 that mentions reasoning means the model doesn't allow disabling it; see 00 §7.
5. `POST /api/tts` takes body `{text}`. Proxy to Deepgram REST TTS with `model=aura-2-thalia-en&encoding=linear16&sample_rate=24000` and return the raw PCM bytes. **Confirmed 2026-12-01:** `POST https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=24000` with body `{"text": ...}` returns HTTP 200 with a **WAV (RIFF) header by default**, about 0.8 s to first byte for a short line. Either pass `container=none` (`VERIFY:` the parameter) or strip the WAV header (parse to the `data` chunk; don't assume exactly 44 bytes) before treating the rest as raw PCM16.
6. `POST /api/metrics` appends `JSON.stringify(body)+"\n"` to `metrics/A-YYYY-MM-DD.jsonl`.
7. Static file serving, with correct MIME types for `.js` (`text/javascript`), `.json`, `.task` (`application/octet-stream`), `.css` and `.html`. Block path traversal (`..`).

**Acceptance**
- [ ] `curl localhost:5173/api/dg-token` returns `{"access_token":"ey..."}`.
- [ ] `curl -N -XPOST localhost:5173/api/llm -d '{"system":"Be brief","history":[],"user":"What is 3/4 as a percent?"}'` streams text within ~2 s.
- [ ] `curl -XPOST localhost:5173/api/tts -d '{"text":"Hello"}' -o /tmp/x.pcm` gives a non-empty file. Check it with `ffplay -f s16le -ar 24000 -ac 1 /tmp/x.pcm` if ffplay is available.
- [ ] `git status` shows no `.env`.

## Phase A2: pure logic plus offline tests (no audio yet)

**Steps**
1. `intents.js`: implements 00 §4 exactly, including the trailing-off detector `isTrailing(text)` and the AWAITING_YESNO precedence.
2. `gesture-logic.js`: `HandRaiseDetector.push({t, wrists:[{x,y,visibility}], nose})` returns `"hand_raise" | null`. `NodDetector.push({t, pitch, yaw, facePresent})` returns `"nod" | null`, with `arm()`, `disarm()` and an `unarmedCount`. The maths is in 00 §9.
3. `controller.js`: implements 00 §5 against the `io` interface above.
4. Tests (`node --test`):
   - **intents:** a table of at least 40 utterances. Include `"no not yet"` → `no`, `"sorry say that again"` → `repeat`, `"go back to the last slide"` → `go_back`, `"umm wait i think"` → trailing/filler, `"forty"` and `"40 percent"` → correct, `"thirty"` → wrong, and `"what's your favourite movie"` → `ask`.
   - **gesture-logic, with synthetic sequences at 12 fps:**
     - a clean nod (Δpitch 0 → 0.06 → 0 over 500 ms) fires
     - a slow look-down (over 2 s) doesn't fire
     - a head turn (yaw 0.3) with pitch noise doesn't fire
     - a wrist above the nose for 600 ms fires once
     - a wrist above the nose for 200 ms doesn't fire
     - refractory periods are respected
   - **scenario:** every id in `shared/scenario.json` passes, plus the 2 negative cases in 00 §8.

**Acceptance**
- [ ] `cd tutor-browser && node --test` passes with every scenario id listed by name in the output.

## Phase A3: speaking (TTS + player + the echo experiment)

**Steps**
1. **`player.js`**
   - One `AudioContext`, created on the Start click.
   - `playPcm16(chunk, sampleRate=24000)`: convert Int16 LE to Float32 and create an `AudioBuffer`.
   - Schedule each chunk at `max(ctx.currentTime + 0.03, playhead)` and advance `playhead`.
   - **Keep any leftover odd byte between chunks.** A WebSocket chunk can split a sample.
   - Record `t_playback_start = performance.now() + (startAt - ctx.currentTime)*1000` for the first chunk of an utterance.
   - `stop()` stops all scheduled sources, resets `playhead`, and resolves `ended` with `{interrupted:true}`.
   - Route all output through one `GainNode` (`out`).
2. **`tts.js`, streaming**
   - WebSocket `wss://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=24000`.
   - Authenticate with a fresh `/api/dg-token`: `new WebSocket(url, ["bearer", jwt])`. **Confirmed 2026-12-01:** `["bearer", jwt]` opens both the listen and speak sockets, and `["token", jwt]` is rejected. The `token` scheme is only for raw API keys, which must never reach the browser. Fetch a new token for every (re)connect; it only has to be valid at the handshake.
   - **Messages:** send `{"type":"Speak","text":...}` and then `{"type":"Flush"}`. Binary frames are audio. `{"type":"Flushed"}` marks the end of the audio for that flush. To barge in, send `{"type":"Clear"}` and call `player.stop()` immediately; don't wait for `Cleared`. `VERIFY:` the `Speak` type name.
   - Reconnect on close with a new token.
3. **Pre-cache.** At startup, after Start, synthesise through `/api/tts` (4 at a time):
   - every `say`, `hint`, `onCorrect`/`onWrong`/`onGiveUp`, every `onYes`/`onNo`/`onSilence` `say`, and every recap in `lesson.json`
   - the fixed phrases: "Yes? Go ahead.", "Take your time. What were you thinking?", "No worries, let's carry on.", "We're already on the first slide.", "Hmm, let me think about that another way."
   - Store PCM by text. `speak(text)` plays from the cache when it has it, and uses the streaming WS otherwise (LLM answers).
   - Show "Preparing lesson… n/N" until it finishes.
4. **`lastSpoken` audio.** When a streamed LLM answer finishes, keep its PCM so `repeat` replays it instantly.
5. **Build the loopback output path now; the echo experiment itself runs in A4.**
   - Chrome's echo canceller may not subtract audio played through WebAudio or `<audio>`; historically it only referenced WebRTC remote audio.
   - Option **L (loopback)**, toggled by `?loopback=1`:
     - `out` connects **only** to `ctx.createMediaStreamDestination()`, **not** to `ctx.destination`, or you hear the audio twice.
     - Add that stream's track to `RTCPeerConnection` pc1 and connect it locally to pc2 (exchange the offer/answer and ICE in-page).
     - Play pc2's remote stream in an `<audio autoplay>` element.
   - That makes our TTS "remote WebRTC audio", which the echo canceller references.
   - In loopback mode, `t_playback_start` (computed from the AudioContext) doesn't include the WebRTC jitter buffer. Log `loopback:true` on every metric record and note that roughly 20–60 ms of extra output delay isn't measured; confirm it with the video ground-truth check in A7.

**Acceptance**
- [ ] Start → "Preparing lesson" completes. A test button plays slide 1's lines back to back with no gaps or clicks.
- [ ] A test button streams an arbitrary sentence through the WS and plays it. `t_playback_start` is logged.
- [ ] Calling `stop()` mid-sentence silences audio within 100 ms (by ear and by log).
- [ ] `?loopback=1` plays the same audio once (not doubled) with no glitches.

## Phase A4: listening (mic + STT)

**Steps**
1. **`mic.js`**
   - `getUserMedia({audio:{echoCancellation:true, noiseSuppression:true, autoGainControl:true, channelCount:1}})`.
   - Pipe it into `pcm-worklet.js`, which resamples from `ctx.sampleRate` to 16000 (linear interpolation is fine) and posts 20 ms Int16 frames (320 samples).
   - Also compute RMS per frame for a simple local VAD: speech when RMS is above the noise floor × 3, with a 200 ms hangover. It's used only as a secondary `t_speech_end` source.
2. **`stt.js`**
   - WS `wss://api.deepgram.com/v1/listen?model=nova-3&language=en-US&encoding=linear16&sample_rate=16000&channels=1&interim_results=true&endpointing=300&utterance_end_ms=1000&vad_events=true&smart_format=true&punctuate=true`.
   - Optionally add keyterm prompting for "percent", "fraction", "denominator" (`VERIFY:` the nova-3 `keyterm` param).
   - Same auth approach as A3.
   - Record `streamStartPerf` when the first audio frame is sent. Deepgram word times are seconds since stream start, so `perfTime(t) = streamStartPerf + t*1000`.
   - **Events emitted:**
     - `interim(text, words)` when `type=="Results" && !is_final`
     - `final(text, words, speechFinal)` when `is_final`
     - `speechStarted()`
     - `utteranceEnd(lastWordEnd)`; ignore it when `last_word_end == -1`
   - Reconnect automatically if the socket closes. The mic stays open for the whole lesson.
3. **Turn assembly** (in the controller adapter):
   - Accumulate `final` segments into the current utterance.
   - Commit a turn on `speechFinal` or `utteranceEnd`, unless `intents.isTrailing(utterance)`, in which case apply the TRAIL_GRACE rule.
   - Set `t_speech_end = perfTime(lastWord.end)`.
4. The caption bar shows the interim text in grey and the committed text in black. The debug panel shows the raw events.
5. **Echo experiment** (needs A3's player and loopback):
   - Mic and STT running, laptop speakers at normal volume, the user silent.
   - Play a 15 s cached paragraph (slide 2's lines back to back) twice: once normally, once with `?loopback=1`.
   - Count the words STT transcribes in each run.
   - Record both counts in `NOTES.md` (draft) and make the better option the default.

**Acceptance**
- [ ] The echo experiment counts are recorded: words transcribed without and with loopback.
- [ ] Speaking "three quarters is seventy five percent" shows interim words within ~300 ms of speaking and a committed final.
- [ ] After "umm, wait, I think" and silence, no turn is committed during the grace period. The trailing handler runs after 2.5 s.
- [ ] The mic WS stays open for 10 minutes. Leave it idle and check that it reconnects if it drops.

## Phase A5: wire the controller to real IO (presenting + listening)

**Steps**
1. Implement the real `io` in `app.js`: `speak` → cache or TTS WS plus player; `deck` → `Deck`; timers → `setTimeout`; `llmStream` → `llm.js`; `metric` → `metrics.js`.
2. **Reveal sync:** call `deck.reveal(step.reveal)` when `speak().started` resolves, which is the moment the first sample plays, not when the request is sent.
3. **Barge-in path:**
   - `stt.interim` while `player.isPlaying` or the controller is THINKING/ANSWERING → `echo.isEcho(text, currentUtteranceText, prevUtteranceText)`.
   - If it isn't an echo and has ≥ `BARGE_MIN_WORDS` words → `controller.bargeIn()`, which calls `io.stopAudio()`, sends TTS `Clear`, and aborts any LLM fetch with `AbortController`.
   - `speechStarted` alone never triggers a barge-in.
4. **LLM path:** `llm.js` reads the response body stream and splits it into sentences (00 §7). The first sentence goes to TTS straight away. Log `t_llm_first_token` and `t_first_sentence`.

**Acceptance (human, with the user)**
- [ ] Slide 1 plays end to end, with reveals in time with the voice. After 6 s of silence it says "I'll take that as a yes" and moves to slide 2.
- [ ] Interrupting slide 2 with a question stops the voice, answers from the slide content, and then re-speaks the interrupted line.
- [ ] "Sorry, say that again" replays the answer instantly, without calling the LLM.
- [ ] "What's your favourite movie?" gets one friendly line, then the lesson resumes.
- [ ] Laptop speakers at normal volume: the tutor doesn't interrupt itself. Check `echo_dropped` in the debug panel.

## Phase A6: gestures

**Steps**
1. `scripts/download_models.sh` curls `face_landmarker.task` and `pose_landmarker_lite.task` into `models/`. `VERIFY:` the URLs on the MediaPipe model pages; they are usually under `https://storage.googleapis.com/mediapipe-models/...`.
2. **`vision.js`**
   - Import `@mediapipe/tasks-vision` from jsDelivr with an exact version (`npm view @mediapipe/tasks-vision version`), and the wasm from the same version's `/wasm` folder.
   - Create `FaceLandmarker` (`runningMode:"VIDEO"`, `numFaces:1`) and `PoseLandmarker` (lite, `runningMode:"VIDEO"`, `numPoses:1`). Use `delegate:"GPU"`, falling back to `"CPU"` if creation throws.
   - **Frame loop:**
     - Use `video.requestVideoFrameCallback`, or `requestAnimationFrame` as a fallback.
     - Skip frames to hold `VISION_FPS`. Draw each processed frame onto a 320 px wide canvas, then run `face.detectForVideo(canvas, t)` and `pose.detectForVideo(canvas, t)` with a strictly increasing `t`.
     - Measure the time taken. Apply the adaptive fps rule (00 §9.3).
     - Run pose **and** face on every processed frame, so `nod_unarmed` is measured honestly (00 §9.2). Only `?lite=1` may run face when armed only, and lite runs are flagged in the log.
   - Compute `pitch`, `yaw` and the wrists exactly as in 00 §9, and push them to the detectors.
3. **Controller hooks:** a `hand_raise` event → `controller.handRaise()`. A `nod` event → `controller.nod()`, delivered only when armed; otherwise count it as `nod_unarmed` and log it.
4. **Debug overlay:**
   - the mirrored webcam with dots on the nose, eyes and wrists
   - a "NOD ARMED" badge
   - a 3 s `Δpitch` sparkline with the threshold line
   - hand state, vision ms and fps
   - the running count of `nod_unarmed`
5. **Calibration helper:** a "Calibrate nod" button records 5 s of you nodding and 5 s of normal movement. It prints the peak `Δpitch` for each, to help choose `NOD_DOWN`. Save the chosen values in `config.js`.

**Acceptance (human)**
- [ ] Raising a hand silently while the tutor speaks stops it within ~0.7 s and it says "Yes? Go ahead." Then "go back to the last slide" shows slide 1 fully revealed, gives the recap, and asks the check-in.
- [ ] A single nod at "shall we move on?" advances to the **saved** position on slide 2.
- [ ] Over 2 minutes of normal listening (looking at the screen, small head movements, glancing at notes), `nod_unarmed` is recorded. Report that number.
- [ ] With DevTools set to 6× CPU throttling, the vision fps adapts downward and audio doesn't stutter. Record the vision ms before and after.

## Phase A7: metrics, low-end mode, report

**Steps**
1. `metrics.js` builds one record per committed turn (00 §10) and POSTs it. Session events are logged as separate lines.
2. **Usage totals** for the cost estimate:
   - STT seconds = wall time the STT WS was streaming
   - TTS characters = all characters sent to the WS plus the pre-cache characters
   - LLM tokens from `/api/llm` usage logs
3. `scripts/latency_report.py` (00 §10).
4. **Low-end mode.** `?lite=1` sets `VISION_FPS=8` and 256 px frames, and runs face only when armed. Optional: send mic audio as Opus via `MediaRecorder` (`audio/webm;codecs=opus`, 100 ms timeslice) and drop the `encoding`/`sample_rate` params, since Deepgram detects the container. Measure the latency cost of that option.
5. **Ground-truth check:** in the recorded video, measure 5 turns by eye or waveform, from the student's last word to the tutor's first sound. Compare with the logged median and note the gap.

**Acceptance**
- [ ] After a full run of the 8-moment script, `python3 scripts/latency_report.py metrics/A-*.jsonl` prints the median, p90 and breakdown.
- [ ] Usage totals are logged.

## Phase A8: live rehearsal checklist (run before recording)

Laptop speakers, no headphones, normal volume, a quiet room.

1. Slide 1 silent, then auto-advance.
2. Interrupt slide 2 with a question.
3. "Sorry, say that again."
4. "What's your favourite movie?"
5. Silent hand raise, then "go back to the last slide".
6. Silent nod at "move on?"
7. Stay silent 10 s at the question: hint, then answer.
8. "Umm, wait, I think…": waits, then "Take your time…".

For each moment, write pass/fail and any oddities into `NOTES.md` (draft).

## Known risks and fallbacks (setup A)

| Risk | Detection | Fallback |
|---|---|---|
| Browser echo cancellation ignores WebAudio output, so the tutor hears itself | A3 echo experiment | Loopback via RTCPeerConnection. Raise `ECHO_SIMILARITY` gating. Duck output volume while the student is speaking |
| JWT not accepted on the browser WS | 401 or close on open | Server-side WS proxy |
| LLM first token is slow (> 1.5 s) | `llm_first - commit` in the report | Confirm reasoning is off; `provider:{sort:"latency"}`; shorten the prompt; try the other candidate model in 00 §7 |
| A false nod from looking down at the keyboard | `nod_unarmed` count | Raise `NOD_DOWN`; require the return phase; only armed during check-ins |
| MediaPipe GPU delegate fails | init error | CPU delegate + lite mode |
