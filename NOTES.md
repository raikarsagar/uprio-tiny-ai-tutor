# Tiny AI Tutor: notes

Two builds of one design, sharing the lesson, rules and state machine: **Setup A** runs entirely in the browser (the one in the video), **Setup B** is a LiveKit voice agent in Python. Numbers below are from one live session per build on a MacBook with laptop speakers, plus a scripted student run against both, so samples are small.

## Tech stack
Both setups use the same pipeline (speech to text → LLM → text to speech, no speech-to-speech) and share one lesson file, controller, intent rules, echo filter and gesture detectors.

| Stage | Service | Used for |
|---|---|---|
| Speech to text | Deepgram nova-3, streaming | everything the student says |
| LLM | Gemini 2.5 Flash-Lite via OpenRouter (streamed, temperature 0.3, max 120 tokens, reasoning off) | student doubts only; lesson lines are fixed |
| Text to speech | Deepgram Aura-2, voice `aura-2-thalia-en` | every tutor line |
| Gestures | MediaPipe Face Landmarker + Pose Landmarker (lite), 320 px frames | nod and raised hand |

**Shared thresholds** (one config per setup, identical values: `tutor-browser/public/js/config.js`, `tutor-livekit/agent/config.py`)

| Area | Setting |
|---|---|
| Interrupting the tutor | at least 2 words that are not echo |
| Echo filter | drop if the longest run of words matching the tutor's line is ≥ 3 words and ≥ 70% of what was heard, within 1.5 s of the tutor stopping; ignore "speech started" within 400 ms of the tutor stopping |
| Hesitation ("umm, wait…") | held 2.5 s for more speech |
| Waits | check-ins 8 / 10 / 10 s per slide, 15 s when re-asked after "go back"; quiz 10 s, hint, then 8 s; 1.5 s pause after an answer before resuming; LLM timeout 6 s |
| Hand raise | wrist above the nose by 5% of frame height, held 500 ms; hand down 1 s before it can fire again |
| Nod | dip > 0.022 of face height, back within 0.011, lasting 150 ms–1.2 s, sideways turn < 0.18, face visible in 80% of frames, 1.5 s between nods |
| Vision budget | 12 fps target, cut when it costs more than 40% of one core (down to 35%), never below 5 fps |

### Setup A: browser-native
Everything runs in the Chrome tab: mic, speech sockets, controller, vision and slides. A small Node server (port 5173, no dependencies) only holds the API keys and proxies the LLM.

**Deepgram speech to text** (WebSocket from the browser, 30-second token minted via `/v1/auth/grant`)

| Parameter | Value | Why |
|---|---|---|
| `model` / `language` | `nova-3` / `en-US` | |
| `encoding` / `sample_rate` / `channels` | `linear16` / 16000 / 1 | raw PCM from an audio worklet |
| `interim_results` | true | partial words drive interruptions |
| `endpointing` | 300 ms | silence that makes a transcript final |
| `utterance_end_ms` | 1000 | backstop "stopped talking" event |
| `vad_events` | true | `SpeechStarted`, used only to hold the post-answer pause |
| `smart_format` / `punctuate` | true / true | final punctuation decides when a turn commits |

**Deepgram text to speech**

| Parameter | Value | Why |
|---|---|---|
| `model` | `aura-2-thalia-en` | |
| `encoding` / `sample_rate` | `linear16` / 24000 | played through WebAudio |
| Fixed lines | 40 lines via HTTP `/v1/speak` at start, played from memory | no TTS wait in the lesson |
| LLM answers | WebSocket `Speak` + `Flush`, `Clear` to cut off; later sentences prefetched; HTTP fallback | streaming first sentence |

**Turn-taking, interruptions and sensitivity**

| Setting | Value |
|---|---|
| Turn commit | at once if the final transcript ends in punctuation; otherwise 400 ms more; `UtteranceEnd` (1 s) as backstop |
| Interrupt the tutor | 2 words in the live transcript that are not echo → audio cut and `Clear` sent |
| Local voice detector | loud = RMS above max(0.015, 3 × noise floor), quiet after 200 ms; only holds the post-answer pause, never stops the tutor |
| Mic | `echoCancellation`, `noiseSuppression`, `autoGainControl` on; optional loopback `?loopback=1` |
| Vision | MediaPipe tasks-vision 1.2.3 in the tab, GPU |

### Setup B: LiveKit agent
The browser is a thin client that publishes mic and camera over WebRTC and draws the slides. The tutor runs in a Python agent (LiveKit Agents 1.9, Python 3.12) that joins each room.

**Deepgram (LiveKit plugins)**

| Plugin | Parameter | Value |
|---|---|---|
| STT | `model` / `language` | `nova-3` / `en-US` |
| STT | `interim_results` / `punctuate` / `smart_format` | true / true / true |
| STT | `endpointing_ms` | 300 |
| STT | `sample_rate` / `vad_events` / `filler_words` / `no_delay` | 16000 / true / true / true (plugin defaults) |
| STT | utterance-end event | not used |
| TTS | `model` | `aura-2-thalia-en` |
| TTS | `encoding` / `sample_rate` | `linear16` / 24000 (plugin defaults) |
| TTS | cache | none: every line synthesised when spoken |

**LiveKit agent session**

| Component | Setting | Value |
|---|---|---|
| Silero VAD | `activation_threshold` | 0.5 |
| Silero VAD | `min_speech_duration` / `min_silence_duration` | 0.05 s / 0.55 s |
| Silero VAD | `prefix_padding_duration` / sample rate | 0.5 s / 16 kHz |
| Turn detection | model | `MultilingualModel` (LiveKit end-of-turn model) |
| Endpointing | mode / `min_delay` / `max_delay` | `fixed` / 0.5 s / 3.0 s |
| Interruption | `interruption.enabled` | false: the shared controller decides |
| Preemptive generation | `preemptive_generation.enabled` | false |
| Framework replies | `on_user_turn_completed` | raises `StopResponse`; tutor speaks only via `session.say` |
| Interrupt the tutor | rule | same 2 non-echo words on interim transcripts → `SpeechHandle.interrupt(force=True)` |
| Silero "speaking" state | use | only holds the post-answer pause, like A's local detector |

**LiveKit infrastructure**

| Piece | Setting |
|---|---|
| Server | `livekit-server --dev` 1.13, local, dev key and secret |
| Rooms | token server (port 5174) creates a fresh room per session; agent dispatched automatically |
| Browser | `livekit-client` 2.24, WebRTC echo cancellation, camera 320 × 240 at 15 fps |
| Slides | agent calls the page by RPC: `deck.show`, `deck.reveal`, captions |
| LLM | our own streaming OpenRouter client, same prompt and settings as A |
| Vision | MediaPipe 1.2.3 for Python, one worker thread, CPU |

## Challenges
1. **Echo cancellation: the tutor hearing itself through the laptop speakers.**
   - Four layers, in the order the sound travels: Chrome's echo cancellation on the mic; an optional loopback that lets Chrome's canceller hear our WebAudio output; a text filter that drops anything whose longest unbroken run of words matches the tutor's current line (≥3 words, ≥70% of what was heard); a 2-word minimum before the student can interrupt the tutor.
   - "Speech started" alone never stops the tutor, since it also fires on the tutor's own voice.
   - **Measured:** a built-in echo test (`?echotest=1`) plays 23 s of tutor speech with the mic live and nobody talking. Deepgram heard **0 words**, with and without the loopback, so Chrome's own canceller is enough on this laptop. No self-interruptions in any session.
2. **Interruptions vs echo.**
   - A plain word-overlap filter also dropped real questions that reuse the tutor's words ("why do we multiply by 25?").
   - Matching the longest *contiguous* run of words fixed it; both cases are unit tests.
3. **Turn-taking.**
   - A sentence ending in punctuation commits on Deepgram's 300 ms endpoint; an unpunctuated one waits 400 ms more.
   - "Umm, wait, I think…" is held for 2.5 s; if nothing follows, the tutor says "Take your time" without calling the LLM.
   - Silence timers pause only on real words, so background noise cannot freeze the lesson.
4. **Spoken commands misheard by speech-to-text.**
   - Every command phrase was synthesised in two voices, transcribed by Deepgram and routed: 93% correct at first, 96–97% after fixes.
   - It caught "Um, wait, I think" transcribed as "No. Wait. I think", which would have ended the lesson at the last check-in, plus "say*ing* that again" and "*preview* slide".
   - Remaining misses are single short words ("why", "pardon"); the tutor then keeps waiting or gives the hint.
5. **Testing without a microphone.**
   - The controller has no I/O of its own, so 59 JS and 40 Python tests run it with fakes, including a replay of the 8 video moments on a virtual clock.
   - A scripted student (synthesised voice, same script for both builds) talks to the real running tutor in headless Chrome (A) and in a LiveKit room (B). It found and fixed an 850 ms silence inside LLM answers in A, and the tutor resuming over a quick "say that again".
6. **Measuring honestly.** LiveKit's event time lags the real end of speech (first B numbers were ~1 s too good), and the CPU sampler twice missed a session. Both fixed.
7. **Unsolved.**
   - B has no audio cache and no sentence prefetch, so its fixed replies are slower and its answers have small gaps.
   - Gaps between lines are ~0.45 s in both builds, mostly silence padding inside the speech clips.
   - In one B run two transcripts arrived 3.5–3.8 s late; not reproduced, cause unknown.

## Latency (A)
**Median 990 ms** from the end of speech to the first sound, over 7 voice turns. LLM answers: **2.2 s** median (2.06–2.68 s); fixed replies (yes/no, go back, quiz) 0.67–0.99 s.
- **How measured:** end of speech is Deepgram's last-word end time mapped onto the browser clock; first sound is the scheduled start of the first audio sample in WebAudio. Both are logged per turn. It excludes mic capture and speaker output delay, so perceived latency is a little higher.
- **Where it goes (LLM answer, medians):** end of speech → turn committed 885 ms (Deepgram endpointing + commit rule) · → LLM first token 933 ms · → first sound 388 ms (sentence split + Aura-2 first audio, 286 ms on its own). Fixed replies skip the last two because all 40 fixed lines are pre-generated.
- **A against B, same scripted student** (measured at the student's end, student audio stops → tutor audio starts; 1–4 samples each): yes/no 854 vs 1502 ms · LLM answer 2.4 vs 2.9 s · "say that again" 994 vs 1273 ms · quiz answer 647 vs 1393 ms · go back 2039 vs 1313 ms · tutor goes quiet after an interruption 1.55 vs 1.13 s · gaps between lines (median/p90) 441/643 vs 504/850 ms. A wins wherever its audio cache applies; B stops faster when interrupted.

## Cost for 10 minutes (paid list prices, December 2026)
| Service | Basis | Cost |
|---|---|---|
| Deepgram nova-3 streaming STT | mic open all 10 min at $0.0077/min | $0.077 |
| Deepgram Aura-2 TTS | ~880 characters per lesson minute measured → ~8,800 chars at $0.030/1k | $0.26 |
| Gemini 2.5 Flash-Lite via OpenRouter | ~450 input + 30 output tokens per doubt, ~15 doubts | $0.001 |
| **Total** | | **≈ $0.34** |

TTS dominates. Generating the fixed lines once and sharing them across students drops it to roughly $0.05, so about $0.13 per 10 minutes. B adds hosting for the LiveKit server and agent, not priced here.

## Nods
**Models** (Google MediaPipe, same `.task` files in both setups; tasks-vision 1.2.3 in the browser for A, `mediapipe` 1.2.3 for Python in B)

| Model | Size | Output used | Used for |
|---|---|---|---|
| Face Landmarker (face detector + face mesh) | 3.8 MB | 478 face landmarks; we read 5: nose tip, forehead, chin, outer eye corners | nod |
| Pose Landmarker lite (BlazePose) | 5.8 MB | 33 body landmarks with visibility; we read nose and both wrists | raised hand |

Both run in `VIDEO` mode (tracking between frames, one face and one person) on a 320 px copy of the camera frame, at up to 12 frames per second. A runs them on the GPU in the tab (CPU fallback); B runs them on the CPU in one worker thread of the agent.

**Mechanism, per frame**
1. **Head pitch** = (nose tip y − midpoint of the eye corners y) ÷ face height (forehead to chin). Looking down makes the nose drop relative to the eyes, so pitch rises. Dividing by face height makes it independent of distance from the camera.
2. **Sideways turn (yaw)** = (nose x − eye midpoint x) ÷ eye width, used to reject head turns.
3. **Resting position:** a baseline that follows slow drift only (2% per frame, and only while the head is near rest), so posture changes do not count, but a quick dip is not absorbed. When a yes/no question starts, the baseline resets to the median pitch of the last 2 s.
4. **Detect a nod** in the last 1.5 s of frames:
   - the head dips more than **0.022** of face height below rest,
   - then comes back to within **0.011** (half the dip),
   - the whole down-and-up takes **150 ms to 1.2 s**,
   - yaw changes by less than **0.18** during it (not a shake or turn),
   - the face was found in at least **80%** of those frames.
   After a nod, the next one is ignored for 1.5 s.
5. **Act on it only when it means yes.** The detector runs all the time, but a nod is *armed* only from the moment the tutor finishes a check-in question until it is answered. An armed nod is treated exactly like saying "yes". A nod at any other time does nothing and is logged as a false fire, so false fires are measured without ever disturbing the lesson.

The nod is recognised when the head comes back up, so the delay from starting the nod to recognising it is about the length of the nod: 249 ms in the latest A run, 1.14 s for a slow nod in the first A run, 536 ms in B. From recognition to the tutor speaking took 31 ms in A (the reply is cached) and 329 ms in B.

**Tuning and false fires.** The first threshold (0.035) missed real nods live and was lowered to 0.022. False fires (nods detected outside a check-in): **0 in A's 199 s session and 2 in a later 233 s A session**, **2 in B's 298 s session**. None can affect the lesson because they are not armed. Samples are small; a longer run with people who talk and gesture a lot is needed before trusting the rate.

## Path to production
What has to change to run 1,000 live students tomorrow. The top three answer the assignment question; the rest are needed before going live.

### Top 3 changes
1. **Put an AI gateway in front of every model call, with latency-aware routing.**
   One proxy (self-hosted LiteLLM, Portkey or similar) between the agents and all LLM, STT and TTS providers, instead of each session calling vendors directly.
   - **Routing on live latency:** the gateway keeps a rolling p50/p95 time-to-first-token per provider, model and region from real traffic, and sends each request to the fastest healthy route. With OpenRouter this starts as provider sorting by latency; a gateway generalises it across vendors.
   - **Hedged requests:** if no first token arrives within the route's p90 (about 600–800 ms today), send the same request to the next-best route, keep whichever answers first and cancel the other. This costs roughly 5–10% extra LLM calls and removes most of the slow tail, which is what students notice.
   - **Routing by task:** our intent router already keeps about three quarters of turns away from the LLM (8 of 11 in A's session, 16 of 21 in B's) (yes/no, repeat, go back, quiz). The remaining doubts can be split again: short on-topic clarifications to the fastest small model, off-script or multi-step questions to a stronger one.
   - **Hard budgets and fallbacks:** each doubt has a 2.5 s budget; on timeout or error the tutor says a short holding line and continues the lesson, instead of today's 6 s wait. Circuit breakers take a failing provider out of rotation within seconds; the same applies to a second TTS voice/vendor and a second STT region.
   - **One place for keys, quotas, per-student rate limits, cost caps and logs.**
2. **Prove capacity before launch: provider quotas, regions, and a 1,000-student load test.**
   - 1,000 students means about 1,000 concurrent streaming STT sessions, hundreds of concurrent TTS streams and bursts of LLM calls at the same moments in the lesson (every check-in fires at once). Default vendor concurrency limits are far below this: negotiate them in writing, or self-host Deepgram for the speech path.
   - Run the agents, the gateway and the speech endpoints in the region closest to the students; each cross-continent round trip can add 100–250 ms to every turn.
   - The scripted student from this project already talks to the real tutor and measures response times; run 1,000 of them in parallel against staging, ramp up, and set launch criteria (e.g. p95 response under 1.5 s, zero self-interruptions, zero lost lines).
3. **Generate the fixed lesson audio once and serve it from a CDN.** Only LLM answers are synthesised live: about 80% less TTS cost (≈ $0.34 → $0.13 per 10 minutes), and every fixed reply is instant.

### Also needed before going live
- **The lesson must never stall.** A degradation ladder: slow LLM → holding line and carry on; STT down → on-screen Yes / No / Repeat buttons; camera or vision too slow → nods off, hand-raise button on. Every failure has a scripted next step.
- **Sessions survive dropped connections.** Keep the controller state (slide, line, pending question) server-side, e.g. in Redis, so a student who reconnects resumes at the same line. For B on school networks that block UDP, provide TURN over TCP/443; A's WebSockets already use 443.
- **Privacy for minors.** Never store audio or video (only per-turn metrics), redact names and personal details from transcripts in logs, and get guardian consent for camera and mic.
- **Observability with alerts.** Per-turn traces across STT → controller → gateway → TTS, dashboards for p50/p95 response time, interruptions, echo drops, false nods and timeouts, and alerts on SLOs, so a regression is seen within minutes.
- **Split the work between device and server.** Capture and MediaPipe stay on the laptop (no video upload, no server CPU for vision); the controller, prompts and keys run in autoscaled agents, one per room.
- **Safe rollout.** Feature flags and canary releases for prompt, model and threshold changes, and an answer-quality test set that a new model must pass before the gateway routes traffic to it.

## Bandwidth: A against B
Per student, while a lesson runs. A's figures are from its settings; B's are LiveKit's defaults (Opus `music` preset 48 kbps; its video presets around 320 × 240 are 125–330 kbps).

| Direction | Setup A | Setup B |
|---|---|---|
| Up: audio | 256 kbps, raw 16 kHz PCM to Deepgram | ~48 kbps Opus to LiveKit |
| Up: video | **none**: gestures are computed on the laptop | ~150 kbps (320 × 240 at 15 fps) |
| Down: tutor voice | fixed lines once at start (~2,700 characters ≈ 7 MB of PCM, measured 2.7 KB per character); LLM answers 384 kbps PCM while streaming | ~48 kbps Opus whenever the tutor speaks |
| Server media load | none: the server never sees audio or video | the agent receives, decodes and analyses every student's audio and video |

- **Where A wins:** no video ever leaves the laptop (better for privacy and for weak upload links), the server handles no media at all, and once the fixed lines are downloaded the lesson survives a flaky network. During testing, connections to Deepgram were slow and dropping for several minutes; with the fixed lines cached and an HTTP fallback for the speech socket, the next full lesson lost no lines.
- **Where A is not yet lighter:** its audio is uncompressed, so today its upstream (256 kbps) is about the same as B's audio + video (~200 kbps).
- **Easy fix:** send Opus to Deepgram instead of PCM (~32 kbps up) and cache the fixed lines as MP3/Opus (~0.6 MB instead of 7 MB). A then uses roughly a fifth of B's bandwidth.

## Packaging A as a desktop app (Mac, Windows, Linux)
A is already a web page plus a small Node server, which is exactly the shape of an Electron app.
- **Structure:** Electron's main process runs `server.js` (or replaces it with IPC); one `BrowserWindow` loads the tutor page. Chromium inside Electron gives the same echo cancellation, WebAudio and WebGL GPU path as Chrome, so the tutor behaves identically on every OS.
- **Ship everything offline:** bundle the MediaPipe wasm files (today fetched from a CDN) and the two `.task` models (9.6 MB) inside the app.
- **Permissions:** grant mic and camera with `session.setPermissionRequestHandler`; on macOS add `NSMicrophoneUsageDescription` and `NSCameraUsageDescription` and the camera/audio-input entitlements for the hardened runtime.
- **Keys stay off the laptop:** an installer can be unpacked, so it must not contain API keys. The app calls a small hosted token service that mints the 30-second Deepgram tokens and proxies the LLM (the same job `server.js` does today), with per-student rate limits.
- **Build and ship:** `electron-builder` produces `.dmg` (Apple Silicon + Intel), `.exe` (NSIS) and `.AppImage`/`.deb`; sign and notarise on macOS, sign on Windows; `electron-updater` for updates.
- **Low-end laptops:** start in lite mode (lower vision frame rate, CPU fallback if WebGL is missing), which the adaptive frame-rate logic already supports.

## What I would improve next: latency and quality
**Text to speech**
- **Warm everything at start:** open the speech sockets and send a tiny warm-up request to the LLM and the TTS while the slides load, so the first doubt does not pay DNS, TLS and cold-start time. A already keeps its TTS socket warm.
- **Benchmark faster TTS:** Aura-2's first audio was 286 ms over the socket and 782 ms over HTTP. Providers built for lower first-audio latency are worth measuring with the existing `scripts/bench_services.py` before switching.
- **Start speaking on the first clause, not the first sentence,** and trim the silence padding from clips (most of the ~0.45 s gaps between lines).
- **Pre-generate answers to common doubts** ("why multiply by 100?") so they play instantly like fixed lines; add the cache and prefetch to B.

**LLM**
- **Start early:** begin the LLM call on a stable interim transcript, before the turn is committed, and cancel it if the student keeps talking. Committing the turn takes 885 ms of the 2.2 s today.
- **Cut the route:** pin the fastest OpenRouter provider or call Gemini directly (one hop less), keep a fallback model, and keep the system prompt and lesson context identical across calls so providers can cache it. The measured first-token floor was 711 ms.
- **Smarter end of turn in A:** use a semantic end-of-turn model, as B does, instead of waiting 400 ms more on every unpunctuated sentence.
- **Answer quality:** a fixed set of test doubts with expected answers, run on every prompt or model change, so a faster model is only adopted if it still answers correctly.

## Time spent
About 2 hours 40 minutes of active work with Claude Code on 1 December 2026 (two builds, tests, diagnostics), plus recording. Open items for more time: the ones marked **unsolved** above, the echo test on other laptops and external speakers, trimming silence from the speech clips, and a full CPU comparison of A against B.

## Future directions
Beyond running at scale, two directions matter most for a tutor that teaches children.

### 1. Guardrails: age-appropriate answers and proctoring
The students are children, so every word the tutor says and every answer it accepts has to be controlled, not just fast.

**What is in place today**
- 40 of the tutor's lines are fixed, written in advance and reviewed; only answers to doubts come from the LLM.
- The LLM prompt fixes the audience (a 12-year-old), limits answers to the current slide's content, two short spoken sentences, and steers off-topic questions back to the lesson in one sentence.
- Answers are capped at 120 tokens, and a failed or slow LLM call falls back to a fixed line.

**What production needs: layered guardrails on every LLM answer, before it reaches TTS**

| Layer | Where | What it does |
|---|---|---|
| Input check | gateway, before the LLM | classifies the student's words: off-topic, unsafe (self-harm, violence, sexual content, personal data), prompt injection ("ignore your instructions"); unsafe input gets a fixed, kind redirect and is flagged for a human |
| Constrained prompt | LLM | grade level and topic fixed, answer only from the lesson, never ask for personal details, never role-play |
| Output check | gateway, after the LLM, before TTS | a fast moderation model plus rules (blocked-word list, reading level, length, on-topic check against the slide); anything failing is replaced by a fixed safe line, never spoken |
| Speech check | before TTS | TTS only speaks text that passed the output check, with a size limit; the voice speaks nothing the student typed or said back verbatim |
| Human review | dashboard | flagged conversations go to a review queue; samples of normal ones are audited weekly |

Because answers are streamed sentence by sentence, each sentence is checked before it is spoken; this adds tens of milliseconds per sentence with a small classifier, which is worth it.

**Proctoring: making sure the student does the thinking**
Quizzes and check-ins only teach if the answer is the student's own. Signals the setup can already capture:
- **Camera (MediaPipe, already running):** a second face in frame, the face missing for long stretches, or the head turned away (the yaw already computed for nods) during a quiz.
- **Audio:** a second voice or whispering prompts before an answer (speaker change in the transcript), or answers read out word-for-word too fast.
- **Screen and behaviour:** tab switches or the window losing focus during a quiz (browser visibility events, or the Electron app), and answers arriving implausibly fast after the question.

These signals are logged per quiz and shown to the teacher or parent as a short report, not used to accuse a child automatically. Use them to adapt instead: ask a follow-up "how did you get that?" when a quiz answer is flagged. Proctoring needs guardian consent, a clear on-screen indicator, and storage of events only (no recordings).

### 2. Personalised learning: the Readiness Index
Today every student gets the same three slides at the same pace. The tutor already logs, per turn, almost everything needed to adapt the lesson to the student: how fast they answer, what they get wrong, when they hesitate, interrupt, ask to repeat or go back, and whether they are looking at the screen. The next step is to turn those signals into a per-student profile and let it drive what the tutor teaches next.

**Readiness Index: a spider chart per student, six axes scored 0–100**

| Axis | What it measures | Signals already logged |
|---|---|---|
| Pace | how fast the student moves through material | time per step, check-in response time, how often "yes, go ahead" comes at once |
| Comprehension | whether the idea landed | quiz correct on first try, hints needed, answers to "how did you get that?" |
| Retention | whether it stays | "say that again" and "go back" requests, recap needed after a jump |
| Confidence | how sure the student is | hesitations ("umm, wait…") and how long they last, "no" at check-ins, answer delay |
| Curiosity | how actively they engage | doubts asked, on-topic vs off-topic questions, hand raises |
| Focus and independence | attention and own work | face present and facing the screen, tab switches, proctoring flags |

Each axis is updated after every lesson with a simple, explainable model (a running estimate per skill, such as Elo or Bayesian knowledge tracing for comprehension and retention; rolling percentiles against students of the same grade for pace and confidence). The chart gives a teacher or parent a holistic view at a glance: for example, high curiosity and pace but low retention reads as "moves fast, needs spaced recaps".

**An intelligence layer for content composition**
- **Lessons become building blocks, not a fixed script.** Each concept is stored as tagged pieces: explanation (short or detailed), worked examples (easy to hard), check-ins, quiz questions at several levels, hints and recaps. The three slides here are one path through such a set.
- **A composer picks the next piece from the student's index.** Low pace or comprehension: shorter lines, an extra worked example, a check-in after each step, slower TTS. High comprehension: skip recaps, harder quiz, a stretch question. Low confidence: easier first question and specific praise. Low retention: a recap at the start of the next lesson.
- **The LLM generates within that plan,** not freely: it phrases an extra example or a simpler explanation for the chosen piece, and all generated content passes the same guardrails as answers.
- **Close the loop:** every adaptation is logged with its outcome (did the next quiz improve?), so the composition rules can be tuned per grade and topic, and later learned from data.
- **Guardrails for the index itself:** it is a guide for teaching, never a label shown to the child; teachers can see why each score moved; it is reset or re-weighted if a signal is unreliable (for example, a weak camera lowers the weight of focus).
