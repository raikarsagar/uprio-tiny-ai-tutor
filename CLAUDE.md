# CLAUDE.md

Guide to the implementation, for people and coding agents working in this repo. How to run things is in `README.md`; the write-up with measurements is in `NOTES.md`.

## What this is
A voice tutor that teaches three slides on converting fractions to percentages. It listens all the time, can be interrupted, handles "say that again" and "go back", and reacts to a raised hand (stop) and a nod (yes). Pipeline: Deepgram nova-3 streaming STT → Gemini 2.5 Flash-Lite via OpenRouter (only for student doubts) → Deepgram Aura-2 TTS. No speech-to-speech model.

It is built twice on one shared design:
- **Setup A** (`tutor-browser/`): everything runs in the Chrome tab; a small Node server only holds API keys and proxies the LLM.
- **Setup B** (`tutor-livekit/`): the browser is a thin LiveKit client; the tutor runs in a Python LiveKit Agents worker. Called "C" in `plan/`, script arguments (`run_session.sh C`) and metrics file names (`metrics/C-*.jsonl`).

## The one idea to understand first
The **controller** is a pure state machine with no I/O. It receives three kinds of input (interim speech, committed turns, gestures) and acts only through an injected `io` object (speak, stop audio, ask the LLM, show/reveal on the deck, set/clear timers, arm/disarm the nod detector, log). Each setup supplies its own `io`; the tests supply a fake `io` and a virtual clock. That is why the same logic runs in JavaScript (A) and Python (B) and why the 8 video moments can be tested without a microphone.

States: `PRESENTING` → `AWAITING_YESNO` (check-in) / `AWAITING_ANSWER` (quiz) / `LISTENING` (interrupted) → `THINKING` → `ANSWERING` → back to `LISTENING`, then resume at the cursor; also `PAUSED` and `ENDED`. "Resume" always restarts the interrupted line from its start.

## Shared files (both setups read these; change them, not copies)
| Path | Contents |
|---|---|
| `web/deck/lesson.json` | the lesson: per slide, the spoken lines, which element each reveals, check-ins (`silenceMs`, what to do on yes/no/silence), the quiz (answer, hint, waits), LLM context |
| `web/deck/slides.html`, `deck.css`, `deck.js` | the three slides; `deck.show(i)` and `deck.reveal(id)` |
| `shared/intents.json` | regexes for intents: repeat, go back (and slide targets), next, yes, no, give up, filler, trailing ("umm, wait…"), numbers |
| `shared/prompt.txt` | LLM system prompt (12-year-old, answer only from the slide, 2 short spoken sentences) |
| `shared/intent_cases.json`, `slide_target_cases.json` | table-driven test cases for the intent router, run by both test suites |
| `shared/scenario.json` | the 8 video moments as a scripted scenario, run by both test suites |
| `shared/student_script.json` | the scripted student's lines and timing, used by both end-to-end bots |

Thresholds live in two files that must keep identical values: `tutor-browser/public/js/config.js` and `tutor-livekit/agent/config.py`.

## Setup A modules (`tutor-browser/`)
| File | Role |
|---|---|
| `server.js` | Node server, port 5173: static files, `/api/dg-token` (30 s Deepgram token via `/v1/auth/grant`), `/api/llm` (OpenRouter SSE proxy), `/api/tts` (Aura-2 REST), `/api/metrics` (appends JSONL) |
| `public/js/app.js` | wiring: builds the `io` object, connects mic → STT → turn → controller, vision → controller, controller → TTS/player/deck; URL flags (`?loopback ?lite ?vision=0 ?debug ?echotest`) |
| `controller.js` | the state machine (see above) |
| `intents.js`, `echo.js` | intent router; echo filter (longest contiguous run of words matching the tutor's line) |
| `mic.js`, `pcm-worklet.js` | mic capture with browser echo cancellation, 16 kHz PCM, local energy VAD |
| `stt.js`, `turn.js` | Deepgram live WebSocket; turn commit rule (punctuated final commits at once, otherwise 400 ms more) |
| `llm.js` | streams the LLM answer and splits it into sentences |
| `tts.js`, `player.js` | fixed lines pre-generated and cached; answers streamed over the Aura-2 WebSocket with prefetch and HTTP fallback; WebAudio playback with stop/cut |
| `gesture-logic.js`, `vision.js` | hand-raise and nod detectors (pure maths) and the MediaPipe loop with frame-rate budget |
| `metrics.js`, `debug.js` | per-turn timing records; debug panel and captions |
| `test/*.test.js` | offline tests (`npm test`); `test/e2e_student.mjs` is the scripted student in headless Chrome |

## Setup B modules (`tutor-livekit/`)
| File | Role |
|---|---|
| `agent/agent.py` | entry point: `AgentSession` (Deepgram STT/TTS plugins, Silero VAD, turn detector, LiveKit interruptions off), event wiring, RPC methods `ready`/`pause`/`resume` |
| `agent/controller.py`, `intents.py`, `echo.py`, `gesture_logic.py`, `config.py` | line-for-line ports of the JS modules |
| `agent/io_livekit.py` | the `io` object: `session.say`, interruptions, ordered RPC calls to the page (`deck.show`, `deck.reveal`, captions) |
| `agent/llm_stream.py` | OpenRouter streaming client and sentence splitter |
| `agent/vision.py` | MediaPipe on the student's video track in one worker thread |
| `agent/metrics.py` | the same per-turn JSONL as A |
| `server.py`, `web/` | token server (fresh room per session) and the thin browser client, port 5174 |
| `tests/` | offline tests (`uv run pytest`); `tests/e2e_bot.py` is the scripted student joining a LiveKit room |

## Diagnostics (`scripts/`)
`run_session.sh A|C` starts a setup with all logs and CPU sampling into `logs/<setup>-<ts>/`; `freeze_session.py` keeps the last session in `metrics/final/`; `compare_report.py` writes `metrics/comparison.md`; `bench_services.py` measures the LLM/TTS floor; `spoken_intents.py` runs command phrases through TTS → STT → router.

## Rules when changing things
- Change behaviour in both setups: the JS and Python controller, intents, echo filter, gesture logic and config are kept in step, and both test suites run the same shared cases. Run `npm test` in `tutor-browser/` and `uv run pytest` in `tutor-livekit/`.
- Lesson content and spoken commands belong in `web/deck/lesson.json` and `shared/intents.json`, not in code.
- Never commit keys: `.env` is gitignored, `.env.example` lists every setting. Do not `source .env` in a shell (it breaks the quoted JSON in `LLM_REASONING`).
- Interruptions are owned by the controller (2 words that are not echo), not by Deepgram's or LiveKit's speech-start events; keep it that way so echo cannot stop the tutor.
- Record any change to the plan or any bug found in `plan/DEVIATIONS.md`.
