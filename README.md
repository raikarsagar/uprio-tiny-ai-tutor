# Tiny AI Tutor

Voice tutor that teaches three slides on fraction to percentage, listens, and reacts to a raised hand and a nod.
Pipeline: Deepgram STT, then an LLM (Gemini through OpenRouter), then Deepgram TTS. No speech-to-speech model.

Two implementations share one deck (`web/deck`) and one lesson script (`web/deck/lesson.json`):
- `tutor-browser/`: everything in the browser plus a small Node key server (Setup A)
- `tutor-livekit/`: a LiveKit Agents voice agent in Python (Setup C)

## Setup
1. Copy `.env.example` to `.env` and fill in `DEEPGRAM_API_KEY` (Member role or higher) and `OPENROUTER_API_KEY`.
2. `scripts/download_models.sh` downloads the MediaPipe models into `models/`.

## Setup A: browser tutor
```
cd tutor-browser
npm start                      # node --env-file=../.env server.js  ->  http://localhost:5173
npm test                       # 38 offline tests: intents, echo filter, gestures, the 8 video moments
```
Open http://localhost:5173, click **Start lesson**, and allow the microphone and camera.
Use laptop speakers (not headphones); that is part of the test.

Useful URL flags: `?loopback=1` routes the tutor's voice through a local WebRTC loop so Chrome's echo canceller can see it,
`?lite=1` lowers the vision load, `?vision=0` turns the camera models off, `?debug=1&mic=0&autostart=0` is an audio-only check page.

Metrics are appended to `metrics/A-<date>.jsonl`; summarise them with `python3 scripts/latency_report.py metrics/A-*.jsonl` (not written yet).

## Setup C: LiveKit agent
Needs LiveKit server 1.13 or newer (`brew upgrade livekit`; older servers lack RPC) and `uv`. Do not `source .env` in the shell:
the agent and token server read it themselves, and a plain `source` strips the quotes from `LLM_REASONING`.
```
livekit-server --dev                                   # ws://localhost:7880, keys devkey / secret
cd tutor-livekit
uv sync
uv run python -m agent.agent download-files            # once: VAD and turn-detector weights
uv run python -m agent.agent dev                       # the tutor
uv run python server.py                                # token + page at http://localhost:5174
uv run pytest                                          # 29 offline tests (same shared cases as Setup A)
uv run python tests/e2e_bot.py 120                     # scripted student, no microphone needed
```
Open http://localhost:5174, press Start, allow the microphone and camera. Set `LITE=1` before starting the agent for a lighter vision load.
Metrics go to `metrics/C-<date>.jsonl`.

## Diagnostics: comparing A and C
Close other Chrome tabs first (the CPU sampler cannot tell tabs apart), use the same speakers and lighting for both runs, and do the same actions in the same order.
```
scripts/run_session.sh A 210      # starts Setup A with every log captured; open http://localhost:5173, press Start, run ~3 minutes
scripts/run_session.sh C 210      # same for Setup C at http://localhost:5174 (also starts the LiveKit server and the agent)
python3 scripts/compare_report.py # writes metrics/comparison.md
cd tutor-livekit && uv run python ../scripts/bench_services.py   # optional: LLM / TTS floor from this machine
```
Each run writes `logs/<setup>-<timestamp>/` with `server.log` (Setup A) or `agent.log`, `livekit-server.log`, `web.log` (Setup C), `cpu.jsonl`, `env.txt`,
and a copy of the metrics. The metrics files hold every turn (transcript, intent, timings), gesture event and error from the browser or agent.
The report uses the last session found in each metrics file, so reload the Setup A page before the run so it records a `session_start`.
