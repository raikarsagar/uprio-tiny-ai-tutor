# Setup A (browser) vs Setup C (LiveKit)

**A machine:** ProductName:		macOS | ProductVersion:		26.7.1 | BuildVersion:		25G241

**C machine:** ProductName:		macOS | ProductVersion:		26.7.1 | BuildVersion:		25G241

## Sessions measured

|  | A: browser | C: LiveKit |
|---|---|---|
| lesson length (start to lesson end) | 199 s | 298 s |
| turns with a response time | 11 | 21 |
| barge-ins | 1 | 7 |
| echo transcripts dropped | 0 | 0 |
| LLM timeouts / errors | 0 / 0 | 0 / 0 |
| browser errors | 0 | n/a |

## Response time: student stops speaking (or gestures) to the tutor's first sound

| response | A: browser | C: LiveKit |
|---|---|---|
| ask (LLM answer) | n=3, median 2207 ms, p90 2679 ms, max 2679 ms | n=5, median 1883 ms, p90 2696 ms, max 2696 ms |
| repeat ("say that again") | no samples | no samples |
| go back | n=1, median 846 ms, p90 846 ms, max 846 ms | n=6, median 992 ms, p90 1748 ms, max 1748 ms |
| yes/no by voice | n=2, median 704 ms, p90 739 ms, max 739 ms | n=6, median 1150 ms, p90 2145 ms, max 2145 ms |
| quiz answer | n=1, median 990 ms, p90 990 ms, max 990 ms | n=1, median 1245 ms, p90 1245 ms, max 1245 ms |
| nod (after detection) | n=1, median 32 ms, p90 32 ms, max 32 ms | n=1, median 329 ms, p90 329 ms, max 329 ms |
| hand raise (after detection) | n=3, median 31 ms, p90 31 ms, max 31 ms | n=2, median 754 ms, p90 1195 ms, max 1195 ms |

### Where the time goes (medians, voice turns that reached the LLM)

| stage | A | C |
|---|---|---|
| end of speech to turn committed | 885 ms (n=3) | 781 ms (n=5) |
| turn committed to LLM first token | 933 ms (n=3) | 865 ms (n=5) |
| LLM first token to first sound | 388 ms (n=3) | 342 ms (n=5) |
| TOTAL | 2207 ms (n=3) | 1883 ms (n=5) |

For turns that do not call the LLM (repeat, yes/no) only the first row and the total apply. A pre-synthesises its 40 fixed lines and replays LLM answers from memory, so those turns have no TTS wait; C synthesises every line.

### Measurement method (read before comparing)

- **A** takes the end of speech from Deepgram's last word end time. **C** takes it from LiveKit's backdated `speech_timestamp`. Both ignore microphone, network and playout delay, so real perceived latency is a few hundred ms higher.
- In an earlier scripted-student run on C, the agent-side figure was 0.4 to 0.6 s lower than the time measured at the student's end.

## Gesture recognition speed

| measure | A: browser (on the laptop) | C: LiveKit (on the agent) |
|---|---|---|
| hand raise: gesture started to recognised | n=3, median 534 ms, min 269 ms, max 541 ms | n=2, median 508 ms, min 346 ms, max 670 ms |
| nod: gesture started to recognised | n=1, median 1141 ms, min 1141 ms, max 1141 ms | n=1, median 536 ms, min 536 ms, max 536 ms |
| hand raise: recognised to tutor sound | n=3, median 31 ms | n=2, median 754 ms |
| nod: recognised to tutor sound | n=1, median 32 ms | n=1, median 329 ms |
| per-frame inference (Face + Pose) | median 42 ms, range 40-45 | median 25.0 ms, range 24-26 |
| frames per second reached | median 8, range 7-10 | median 8.0, range 8-8 |
| frames dropped because the worker was busy | n/a (A does not count them) | 5 of 4409 seen |
| false nod fires (nod_unarmed) | 0 | 2 |
| check-ins with a nod / without a nod | 1 / 3 | 1 / 6 |

**What the numbers mean.** A hand raise is recognised after the hand has been up for about 0.4 to 0.5 s by design (it must be held), so that is the floor. A nod is recognised when the head comes back up, so the delay is about the length of the nod. C adds the time for the camera frame to reach the agent, which is not measured separately here.

## CPU and memory

CPU is percent of one core (150 means one and a half cores): mean and 95th percentile of the one-second samples during the session, with the idle baseline in brackets (after the first 10 s of warm-up, before you pressed Start). Chrome rows cover ALL Chrome processes, including other tabs; the busiest-renderer rows are the best proxy for the tutor tab.

| process group | A: browser | C: LiveKit |
|---|---|---|
| chrome renderer | - | 14.6% / p95 16.1% (0.6%) |
| chrome gpu | - | 3.7% / p95 5.1% (0.1%) |
| chrome utility | - | 34.2% / p95 36.6% (0.4%) |
| chrome main | - | 0.9% / p95 2.4% (1.0%) |
| agent python | - | 33.6% / p95 41.2% (1.4%) |
| livekit server | - | 2.8% / p95 3.5% (0.4%) |
| TOTAL of all tutor processes | no CPU samples | **89.9%** / p95 98.6% (4.0%) |
| busiest Chrome renderer (the tutor tab) | - | 14.3% / p95 15.9% |
| busiest Chrome renderer memory (peak) | - | 236 MB |
| whole-machine CPU | - | 23.5% |

| memory | A | C |
|---|---|---|
| chrome renderer memory (peak) | - | 2383 MB |
| chrome gpu memory (peak) | - | 172 MB |
| chrome utility memory (peak) | - | 464 MB |
| chrome main memory (peak) | - | 612 MB |
| agent python memory (peak) | - | 1476 MB |
| livekit server memory (peak) | - | 112 MB |
| token server memory (peak) | - | 46.2 MB |

Chrome renderers cannot be matched to a tab, so close other tabs for the sessions. In C the camera frames are encoded in the browser and decoded by the agent, so some work moves from the laptop's Chrome to the agent and the LiveKit server (both on this same machine in this test, so the machine total is the fair comparison).

## Service floor (same calls, from this machine, warm connections)

| call | median | min | p90 |
|---|---|---|---|
| LLM first token (OpenRouter, google/gemini-2.5-flash-lite) | 711 ms | 623 ms | 813 ms |
| Deepgram TTS first audio over WebSocket (short line) | 286 ms | 280 ms | 299 ms |
| Deepgram TTS first audio over WebSocket (long line) | 287 ms | 282 ms | 405 ms |
| Deepgram TTS first byte over REST (short line) | 782 ms | 757 ms | 815 ms |
| Deepgram TTS WebSocket connect (one time) | 695 ms |  |  |

## Service logs (health)

| setup | log file | size | problems |
|---|---|---|---|
| A | logs/A-20261201-100844/server.log | 132 lines | 0 error / 0 warning lines |
| C | logs/C-20261201-102255/agent.log | 335 lines | 0 error / 39 warning lines |
| C | logs/C-20261201-102255/livekit-server.log | 6134 lines | 1 error / 0 warning lines; first: `2026-12-01T10:35:01.709+0530	INFO	livekit.agents	agent/worker.go:606	job ended	{"workerID": "AW_YCueNGbAJp2a",` |
| C | logs/C-20261201-102255/web.log | 4 lines | 0 error / 0 warning lines |

A's server logged 11 LLM calls; median first token 931 ms, total cost $0.00054.

## Identical scripted student (same voice, same script, measured at the student's side)

Both setups heard the same synthesised student following `shared/student_script.json`. Response is the student's audio ending to the tutor's first sound; stop is the student starting to talk over the tutor until the tutor is silent; gaps are silences between consecutive tutor lines. There are no speakers in these runs, so they say nothing about echo.

| measure | A: browser | B: LiveKit |
|---|---|---|
| yes / no | median 854 ms (n=4, 788 to 1053 ms) | median 1502 ms (n=4, 1293 to 1573 ms) |
| LLM answer | median 2397 ms (n=2, 1904 to 2890 ms) | median 2862 ms (n=2, 2182 to 3543 ms) |
| say that again | median 994 ms (n=1, 994 to 994 ms) | median 1273 ms (n=1, 1273 to 1273 ms) |
| go back | median 2039 ms (n=1, 2039 to 2039 ms) | median 1313 ms (n=1, 1313 to 1313 ms) |
| quiz answer | median 647 ms (n=1, 647 to 647 ms) | median 1393 ms (n=1, 1393 to 1393 ms) |
| tutor stops after being interrupted | median 1546 ms (n=2) | median 1134 ms (n=2) |
| gaps between tutor lines | median 441 ms, p90 643 ms, 48 of 51 over 300 ms | median 504 ms, p90 850 ms, 51 of 54 over 300 ms |
| tutor still talking when the student finished | 1 times, median overlap 284 ms | 0 |
| steps that timed out | 0 | 0 |
