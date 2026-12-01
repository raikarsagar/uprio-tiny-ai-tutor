# Tiny AI Tutor

Voice tutor that teaches three slides on fraction to percentage, listens, and reacts to a raised hand and a nod.
Pipeline: Deepgram STT, then an LLM (Gemini through OpenRouter), then Deepgram TTS. No speech-to-speech model.

Two implementations share one deck (`web/deck`) and one lesson script (`web/deck/lesson.json`):
- `tutor-browser/`: everything in the browser plus a small Node key server (Setup A)
- `tutor-livekit/`: a LiveKit Agents voice agent in Python (Setup B; called "C" in the plan files, script arguments and metrics file names)

## Demo videos and explainer
| What | Link |
|---|---|
| Setup A (browser tutor) demo video | https://drive.google.com/file/d/16w_AlS3cmCa9pLgZR3pDKSp7R1rKHtCK/view?usp=sharing |
| Setup B (LiveKit agent) demo video | https://drive.google.com/file/d/1k1YTJmOHyxRhj05CRMoEcK6GexYtXZwv/view?usp=sharing |
| Explainer page: overall approach, modules, Setup A and B architecture diagrams, measured comparison | https://claude.ai/artifact/XS1LKtcFBfU6XB6X6J1zxZ?sk=SsIBqxYICB9sfm5LW-Nq5w (offline copies: [`docs/explainer.html`](docs/explainer.html), [`docs/explainer.pdf`](docs/explainer.pdf)) |

## Documents in this repo
| File | What it contains |
|---|---|
| `README.md` | this file: how to set up, run and test both setups, and the diagnostics commands |
| `CLAUDE.md` | guide to the implementation: the shared controller design, what every module and shared file does in each setup, and the rules for changing them |
| `NOTES.md` | the write-up: tech stack and Deepgram/LiveKit configuration per setup, challenges, latency (median, method, breakdown), cost for 10 minutes, how nods are detected and false fires, path to production for 1,000 students, bandwidth, desktop packaging, next improvements, time spent, and future directions (guardrails and proctoring, personalised learning) |
| `docs/explainer.html`, `docs/explainer.pdf` | copies of the explainer page: the shared design, state machine, gesture recognition, Setup A and B architecture diagrams and the measured comparison (open the HTML in a browser; the PDF is the same page printed) |
| `metrics/comparison.md` | generated report comparing A and B: response times, breakdown, gesture speed, CPU and memory, service floor, log health, the identical scripted student, the echo test |
| `plan/00-overview.md` | the original plan: problem analysis, the shared design (lesson, controller, intents, echo filter, gestures, metrics) and decisions common to both setups |
| `plan/01-setup-a-browser.md` | step-by-step build plan for Setup A, the browser tutor |
| `plan/02-setup-c-livekit.md` | step-by-step build plan for Setup B, the LiveKit agent |
| `plan/DEVIATIONS.md` | running log of every change from the plan and every bug found while testing, with its cause and fix |

## Setup
1. Copy `.env.example` to `.env` and fill in `DEEPGRAM_API_KEY` (Owner or Admin role, needed to mint browser tokens) and `OPENROUTER_API_KEY`.
2. `scripts/download_models.sh` downloads the MediaPipe models into `models/`.

## Setup A: browser tutor
```
cd tutor-browser
npm start                      # node --env-file=../.env server.js  ->  http://localhost:5173
npm test                       # 59 offline tests: intents, echo filter, gestures, the 8 video moments
node test/e2e_student.mjs      # scripted student talks to the running tutor in headless Chrome -> metrics/student-A.json
```
Open http://localhost:5173, click **Start lesson**, and allow the microphone and camera.
Use laptop speakers (not headphones); that is part of the test.

Useful URL flags: `?loopback=1` routes the tutor's voice through a local WebRTC loop so Chrome's echo canceller can see it,
`?lite=1` lowers the vision load, `?vision=0` turns the camera models off, `?debug=1&mic=0&autostart=0` is an audio-only check page,
`?echotest=1` adds an echo-test button (the tutor talks for 23 s; it logs how many words speech-to-text heard).

Metrics are appended to `metrics/A-<date>.jsonl`; `scripts/compare_report.py` summarises them (see Diagnostics).

## Setup B: LiveKit agent
Needs LiveKit server 1.13 or newer (`brew upgrade livekit`; older servers lack RPC) and `uv`. Do not `source .env` in the shell:
the agent and token server read it themselves, and a plain `source` strips the quotes from `LLM_REASONING`.
```
livekit-server --dev                                   # ws://localhost:7880, keys devkey / secret
cd tutor-livekit
uv sync
uv run python -m agent.agent download-files            # once: VAD and turn-detector weights
uv run python -m agent.agent dev                       # the tutor
uv run python server.py                                # token + page at http://localhost:5174
uv run pytest                                          # 40 offline tests (same shared cases as Setup A)
uv run python tests/e2e_bot.py                         # scripted student, no microphone needed -> metrics/student-B.json
```
Open http://localhost:5174, press Start, allow the microphone and camera. Set `LITE=1` before starting the agent for a lighter vision load.
Metrics go to `metrics/C-<date>.jsonl`.

## Diagnostics: comparing A and B
Close other Chrome tabs first (the CPU sampler cannot tell tabs apart), use the same speakers and lighting for both runs, and do the same actions in the same order.
```
scripts/run_session.sh A 210      # starts Setup A with every log captured; open http://localhost:5173, press Start, run ~3 minutes
scripts/run_session.sh C 210      # same for Setup B at http://localhost:5174 (also starts the LiveKit server and the agent)
python3 scripts/compare_report.py # writes metrics/comparison.md
python3 scripts/freeze_session.py A   # keep the last session as metrics/final/A.jsonl (C for Setup B)
cd tutor-livekit && uv run python ../scripts/bench_services.py   # optional: LLM / TTS floor from this machine
cd tutor-livekit && uv run python ../scripts/spoken_intents.py   # spoken-command test: TTS -> STT -> intent router
```
Each run writes `logs/<setup>-<timestamp>/` with `server.log` (Setup A) or `agent.log`, `livekit-server.log`, `web.log` (Setup B), `cpu.jsonl`, `env.txt`,
and a copy of the metrics. The metrics files hold every turn (transcript, intent, timings), gesture event and error from the browser or agent.
The report uses the last session found in each metrics file, so reload the Setup A page before the run so it records a `session_start`.
