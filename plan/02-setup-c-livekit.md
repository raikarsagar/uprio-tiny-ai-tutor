# Setup C: LiveKit Agents tutor

A Python LiveKit agent runs the STT → LLM → TTS pipeline, the lesson controller and **server-side** gesture detection. The browser is a thin client: it publishes the mic and camera, plays the agent's audio, and renders the deck when the agent calls it over RPC. Read `00-overview.md` first; its contracts apply unchanged.

Only start this setup after setup A passes Phase A5. Reuse A's experience, the shared files, and the logic ported to Python.

## C0. Architecture

```
Browser (tutor-livekit/web)                         LiveKit server (local: livekit-server --dev)
 ├─ mic  (WebRTC, echo cancellation on) ──────────────►│
 ├─ camera 320x240 @ 15 fps ─────────────────────────►│──► Python agent (tutor-livekit/agent)
 ├─ <audio> ◄── agent audio track ◄────────────────────│      ├─ AgentSession: deepgram.STT(nova-3) → OpenRouter LLM → deepgram.TTS(aura-2)
 ├─ deck (web/deck) ◄── RPC deck.show / deck.reveal ◄──│      │   (LLM = Gemini via OpenRouter: openai.LLM.with_openrouter)
 │                                                     │      │   silero VAD + turn-detector model, interruption min_words=2
 └─ debug panel ◄── RPC ui.state / ui.caption / ui.debug│      ├─ TutorController (port of 00 §5)
                                                       │      ├─ Vision task: rtc.VideoStream → MediaPipe (thread) → gesture_logic
Token/static server (tutor-livekit/server.py, aiohttp) │      └─ metrics → metrics/C-<date>.jsonl
 ├─ GET /token → {url, token, room} (unique room per session; the agent is dispatched automatically)
 └─ static: / → tutor-livekit/web, /deck → web/deck, /shared → shared
```

**Why we don't use LiveKit's built-in video input.** `RoomOptions(video_input=True)` samples frames for the **LLM**: by default 1 fps while the user speaks and 1 frame every 3 s otherwise, at 1024×1024 JPEG. That is far too sparse for nods and would add LLM cost. We subscribe to the video track ourselves with `rtc.VideoStream` and keep `video_input` off.

## C1. Files to create

```
tutor-livekit/
├── pyproject.toml        # uv project, Python ≥ 3.11
├── server.py             # token + static server (aiohttp)
├── agent/
│   ├── agent.py          # AgentServer, rtc_session entrypoint, AgentSession config, TutorAgent
│   ├── controller.py     # PURE-ish port of 00 §5; IO via an injected adapter (same shape as A's io)
│   ├── io_livekit.py     # adapter: speak via session.say, deck via RPC, timers via asyncio, llm via generate_reply
│   ├── intents.py        # port of A's intents.js; loads shared/intents.json
│   ├── echo.py           # self-transcript filter (00 §6)
│   ├── gesture_logic.py  # port of A's gesture-logic.js (same constants, same tests)
│   ├── vision.py         # subscribe camera → VideoStream → throttle → MediaPipe in a worker thread
│   └── metrics.py        # jsonl writer + usage totals
├── web/
│   ├── index.html        # same layout as A (deck main, webcam + debug at the right, caption bar), Start button
│   └── app.js            # livekit-client: connect, publish, RPC handlers, debug panel
└── tests/
    ├── test_intents.py   # same table as A's intents.test.js (load it from a shared JSON fixture so both use identical cases)
    ├── test_gesture_logic.py
    └── test_scenario.py  # shared/scenario.json through controller with a fake adapter + virtual clock
```

Move A's intent test table into `shared/intent_cases.json` so JS and Python run identical cases.

---

## Phase C1: infrastructure (LiveKit server, token server, empty agent)

**Steps**
1. **Install the LiveKit server locally:** `brew install livekit`. Run `livekit-server --dev`.
   - `VERIFY:` the dev-mode defaults: URL `ws://localhost:7880`, API key `devkey`, secret `secret`.
   - Put them in `.env` as `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`.
   - Alternative: a LiveKit Cloud project's values.
2. **`uv init tutor-livekit`**, then:
   - `uv add "livekit-agents[deepgram,openai,silero,turn-detector]~=1.8" livekit-api mediapipe numpy python-dotenv aiohttp`. The `openai` extra provides `openai.LLM.with_openrouter`.
   - `uv add --dev pytest pytest-asyncio`
   - `VERIFY:` the extras names and the current major/minor version.
3. **`server.py`** (aiohttp, port 5174), `GET /token`:
   - `room = f"tutor-{uuid4().hex[:8]}"`, `identity = "student"`
   - `token = api.AccessToken(key, secret).with_identity(identity).with_grants(api.VideoGrants(room_join=True, room=room)).to_jwt()`
   - return `{url: LIVEKIT_URL, token, room}`
   - `VERIFY:` the `livekit-api` Python token API.
   - **Dispatch:** register the agent **without** `agent_name`, so it is dispatched automatically to every new room. `VERIFY:` automatic dispatch when `agent_name` is omitted. If you use `agent_name`, add a `RoomConfiguration` agent dispatch to the token instead; that only applies when the room is created, so the room name must be unique per session.
   - Static routes as in C0.
4. **`agent/agent.py`, minimal**
   - `server = AgentServer()`
   - `@server.rtc_session() async def entry(ctx: JobContext)` creates the `AgentSession` (C2) and calls `await session.start(room=ctx.room, agent=TutorAgent())`.
   - `if __name__ == "__main__": cli.run_app(server)`.
   - Start with a trivial agent that does `session.say("Hello, I can hear you")` to prove the pipe works.
   - Run: `uv run agent/agent.py download-files` once (VAD and turn-detector weights), then `uv run agent/agent.py dev`.
5. **`web/app.js`**
   - Import `livekit-client` from jsDelivr ESM with an exact version.
   - Fetch `/token`, create `new Room({adaptiveStream:false, dynacast:false})`, `await room.connect(url, token)`.
   - Enable the mic. Enable the camera at `{resolution:{width:320,height:240,frameRate:15}}` with simulcast off.
   - `VERIFY:` `setMicrophoneEnabled`, `setCameraEnabled`, the capture/publish option names, and audio capture defaults (`echoCancellation` should be true by default).
   - On `TrackSubscribed` for audio, attach it to an `<audio autoplay>` element.
   - Show the local camera preview, mirrored.

**Acceptance**
- [ ] With 4 processes running (livekit-server, the agent, server.py, the browser), clicking Start makes the agent say "Hello, I can hear you" through the speakers.
- [ ] `git status` shows no `.env`.

## Phase C2: session configuration (voice pipeline)

```python
session = AgentSession(
    stt=deepgram.STT(model="nova-3", language="en-US"),             # VERIFY: kwargs (interim results, endpointing, keyterms)
    llm=openai.LLM.with_openrouter(                                 # reads OPENROUTER_API_KEY from env
        model=os.environ["LLM_MODEL"],                               # same model as A (00 §7)
        app_name="uprio-tiny-tutor",
        provider={"sort": "latency"},
    ),  # VERIFY: how to pass temperature, max_tokens and reasoning (json.loads(LLM_REASONING)) (constructor kwargs or extra body)
    tts=deepgram.TTS(model="aura-2-thalia-en"),                     # same voice as A
    vad=silero.VAD.load(),
    turn_handling=TurnHandlingOptions(
        turn_detection=<turn detector model>,   # VERIFY: local model class, e.g. livekit.plugins.turn_detector.multilingual.MultilingualModel()
                                                #   (inference.TurnDetector() may need LiveKit Cloud)
        endpointing={"mode": "fixed", "min_delay": 0.5, "max_delay": 3.0},
        interruption={
            "min_duration": 0.5,
            "min_words": 2,                     # = BARGE_MIN_WORDS; requires STT; echo guard layer 2
            "false_interruption_timeout": 2.0,
            "resume_false_interruption": True,  # resume after noise or empty transcripts (useful against echo)
            # "mode": "adaptive",               # VERIFY: availability with a local --dev server; try it and record the effect
        },
        preemptive_generation={"enabled": False},  # we control replies ourselves (C3); keep it off for clarity
    ),
)
```

`VERIFY:` the `TurnHandlingOptions` import path and the dict versus typed-option forms for the installed version.

**Acceptance**
- [ ] A plain free-chat agent, temporarily on default `instructions`, replies by voice. Barge-in by speaking works. On laptop speakers it does **not** interrupt itself during a 20 s monologue. Log how many false interruptions were seen.

## Phase C3: lesson controller on LiveKit

**Design rule:** the controller owns the conversation. The framework's automatic LLM reply is **always suppressed**: `on_user_turn_completed` raises `StopResponse`. The controller then decides what to say.

**Steps**
1. **Port** `intents.py`, `echo.py`, `gesture_logic.py` and `controller.py` from A. Port the tests too, using the shared fixtures. `controller.py` is the same state machine with an asyncio clock.
2. **`io_livekit.py`** implements the adapter:

   **`speak(text)`**
   - `handle = session.say(text, allow_interruptions=True)`.
   - `started`: resolves when the agent state becomes `speaking` for this handle. Use the `agent_state_changed` event; `VERIFY:` whether `SpeechHandle` exposes a better playout-start signal.
   - `ended`: `await handle.wait_for_playout()`, then `interrupted = handle.interrupted`. `VERIFY:` the `SpeechHandle` API names.
   - `stop()`: `handle.interrupt()`.

   **`stopAudio()`** → `session.interrupt()`.

   **`deck.show / deck.reveal`**
   - `await room.local_participant.perform_rpc(destination_identity="student", method="deck.reveal", payload=json.dumps({...}), response_timeout=2.0)`.
   - Don't await this inside the speech path. Fire it as a task and log any failure.

   **`llmStream(messages, context)`.** Pick one option, and record the choice in `DEVIATIONS.md`:
   - **(a) Preferred:** `session.generate_reply(instructions=<00 §7 prompt filled with slide context>, user_input=<utterance>)`. It returns a `SpeechHandle`, and LiveKit streams the LLM output into TTS for us. `VERIFY:` the `generate_reply` parameters, and that the user utterance gets into the chat context once, not twice.
   - **(b) Fallback:** call OpenRouter yourself (aiohttp streaming, the same request body and SSE parsing as A's `/api/llm`, 00 §7), split into sentences, and feed an async text iterator to `session.say(...)`. `VERIFY:` that `say` accepts `AsyncIterable[str]`.
   - Capture the final answer text into `lastSpoken`. Use the `conversation_item_added` event or the handle's chat items; `VERIFY:` how.

   **timers** → `asyncio` tasks, cancellable by name.

   **`nod.arm()/disarm()`** → flags on the vision task.

   **`log`/`metric`** → `metrics.py`, and mirror them to the browser with RPC `ui.debug` at ≤ 5 Hz.
3. **`TutorAgent(Agent)`**
   - `on_enter`: start `controller.run()` as a task. Its first action is `deck.show(0)`, then present.
   - `on_user_turn_completed(turn_ctx, new_message)`:
     ```python
     text = new_message.text_content or ""
     if echo.is_echo(text, ctl.current_text, ctl.prev_text) and ctl.recently_spoke():
         metrics.log("echo_dropped", text=text)
         # LiveKit may already have cut the line because of this echo: resume right away
         # instead of waiting for LISTEN_TIMEOUT.
         if ctl.last_speech_interrupted():
             ctl.resume()
         raise StopResponse()
     ctl.on_user_turn(text, t_committed=now())   # routes intent, schedules actions (non-blocking)
     raise StopResponse()
     ```
   - Session events:
     - `user_state_changed` → `speaking`: cancel silence timers, record `t_speech_start`. `listening`: record `t_speech_end` (`speech_end_src="livekit_user_state"`).
     - `user_input_transcribed`: show interim captions via RPC `ui.caption`. The trailing-off rule uses the final text.
     - `agent_state_changed` → `speaking`: `t_playback_start ≈ now`. This is when audio is pushed to the track, not when it's heard; note that in the metrics.
4. **Interruption flow.** When the student speaks over a lesson line, LiveKit interrupts the speech itself (min_words=2). The controller sees `ended.interrupted == True` → state LISTENING, keeps `cursor`, then waits for `on_user_turn_completed`.
5. **Repeat.** `session.say(lastSpoken)`. This goes through TTS again, so it is slower than A's cache. Optional: pre-synthesise and pass audio frames to `say(text, audio=...)` (`VERIFY:` the parameter). Note the latency difference in the comparison.
6. **Reveal sync.** Send `deck.reveal` when `started` fires. Measure the skew (`reveal RPC ack time - started`) and log it.

**Acceptance**
- [ ] `uv run pytest` passes: intents (shared cases), gesture_logic, and all 8 scenario ids plus the 2 negative cases.
- [ ] **Human:** moments 1–4 and 7–8 from the rehearsal list work. Moments 5 and 6 come in C4.

## Phase C4: server-side gestures

**Steps**
1. **`vision.py`**
   - In `on_enter`, find the student's camera track, or wait for `track_subscribed` with `KIND_VIDEO`. Open `rtc.VideoStream(track)`.
   - `VERIFY:` the `VideoStream` constructor options (format/size) and frame conversion. The expected form is `frame.convert(rtc.VideoBufferType.RGB24)` then `np.frombuffer(buf.data, np.uint8).reshape(h, w, 3)`, or RGBA with a 4-channel reshape.
2. **Frame loop**
   - Keep only the newest frame. If the worker is busy, drop the frame; never queue.
   - Process at `VISION_FPS = 12`. Downscale to 320 px wide (it's already 320×240 from the browser).
   - Run MediaPipe in **one dedicated thread** (`concurrent.futures.ThreadPoolExecutor(max_workers=1)` + `loop.run_in_executor`). Never run it on the event loop: that would stall audio.
   - Pass `mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)` to `face.detect_for_video(img, ts_ms)` and `pose.detect_for_video(img, ts_ms)`, with a strictly increasing `ts_ms`.
   - Use the `.task` files from `models/`, with the same models as A.
3. **Gesture events.** Feed `gesture_logic.py`, then on events:
   - `hand_raise` → `controller.hand_raise()`, which calls `session.interrupt()` and then says "Yes? Go ahead."
   - `nod` → `controller.nod()`, delivered only when armed; otherwise count it as `nod_unarmed`.
4. **Debug to the browser.** Every 200 ms, send RPC `ui.debug` with `{pitch_delta, yaw, hand, armed, vision_ms, fps, nod_unarmed}`. The browser draws the same sparkline as A.
5. **Gesture latency.** Log `t_gesture_frame` (the frame timestamp, if available; `VERIFY:` the frame `timestamp_us`) against the time the event fired. Optionally, the browser sends `performance.now()` with RPC for a round-trip estimate. Report the hand-raise-to-silence time.
6. **Fallback flag `GESTURES=client`.** The browser runs A's `vision.js` and `gesture-logic.js` and sends `rpc gesture {type}` to the agent, which registers the RPC method `gesture`. Build this only if server-side is unreliable or too slow; it is the A/C comparison point.

**Acceptance (human)**
- [ ] Moment 5: a silent hand raise stops the tutor. "Go back to the last slide" works as in A.
- [ ] Moment 6: a nod advances to slide 2's saved position.
- [ ] `nod_unarmed` over 2 minutes is recorded. The agent process's CPU use is recorded (`top -pid`), and so is the browser's (Chrome Task Manager).

## Phase C5: metrics, comparison, rehearsal

**Steps**
1. `metrics.py` writes the 00 §10 schema to `metrics/C-<date>.jsonl`, including usage totals: STT seconds, TTS characters, LLM tokens. `VERIFY:` whether the `metrics_collected` session event exposes STT, LLM and TTS usage and timings (EOU delay, LLM TTFT, TTS TTFB). If it does, log them alongside our own timestamps.
2. Run the same 8-moment rehearsal (A8 list) on C.
3. **Comparison table** for `NOTES.md`, filled from the logs:

| Metric | A (browser) | C (LiveKit) |
|---|---|---|
| Median latency, speech end → first audio (ms) | | |
| Breakdown: endpointing / LLM first token / TTS first byte / playout | | |
| Self-interruptions on laptop speakers (per 5 min) | | |
| `nod_unarmed` per 2 min | | |
| Hand raise → tutor silent (ms) | | |
| Laptop CPU (browser tab) | | |
| Upload bandwidth (Chrome `webrtc-internals` / devtools) | | |
| Lines of code | | |
| 8 moments passed | /8 | /8 |

**Acceptance**
- [ ] `python3 scripts/latency_report.py metrics/C-*.jsonl` works with the same script as A.
- [ ] The comparison table is filled in.

## Known risks and fallbacks (setup C)

| Risk | Detection | Fallback |
|---|---|---|
| Echo still triggers interruptions despite WebRTC echo cancellation | false interruption count in C2 | `min_words` 3; adaptive interruption mode; echo filter in `on_user_turn_completed` (already there) |
| The turn detector model needs Cloud inference | init error | local plugin model class, or VAD/STT endpointing with `min_delay` 0.8 |
| `generate_reply` duplicates the user message or doesn't take per-call instructions | inspect the chat context in logs | option (b): own Gemini stream into `session.say` |
| MediaPipe blocks the event loop and audio stutters | audible glitches, a loop lag warning | confirm the executor is used; lower `VISION_FPS`; `GESTURES=client` |
| RPC to the browser fails before it's ready | `perform_rpc` timeout at start | wait for the participant to join and for a `ready` RPC from the browser before presenting |
| Deck reveal runs ahead of the voice | skew log | reveal on `agent_state_changed → speaking`; accept ±300 ms and note it |
