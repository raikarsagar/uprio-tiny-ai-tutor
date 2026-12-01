# Tiny AI Tutor: implementation plan (shared contracts)

Read this file first, then `01-setup-a-browser.md` or `02-setup-c-livekit.md`.
The assignment brief is `../UPRIO Assignment - Build a Tiny AI Tutor.pdf`.

## 0. Rules for the implementing agent

1. **Do the phases in order.** Each phase ends with an **Acceptance** list. Don't start the next phase until every automated check passes. Tick the human checks only when the user confirms them.
2. **Check before you code.** Any line marked `VERIFY:` names a library API detail that wasn't confirmed when this plan was written. Look it up with Context7 (`resolve-library-id`, then `query-docs`) before writing that code. If the docs disagree with this plan, follow the docs and add a line to `plan/DEVIATIONS.md`.
3. **Never commit keys.** Keys live only in `.env`, which is git-ignored. `.env.example` lists the variable names with empty values.
4. **Don't change the shared contracts silently** (lesson schema, intent rules, gesture algorithm, metrics schema). Setups A and C must behave the same so their numbers can be compared. If a contract has to change, change it in both setups and log it in `DEVIATIONS.md`.
5. **Pin versions.** CDN script URLs use an exact version, never `@latest`. Before using a version, look it up with `npm view <pkg> version`, or `pip index versions <pkg>` for Python.
6. **Stop and report rather than guess.** If something fails 3 times in a row, stop and write down what you tried in `plan/BLOCKERS.md`. Typical cases: a WebSocket that won't authenticate, an audio format mismatch, a model that won't load.
7. **No visual polish.** The assignment doesn't grade it. Function, logging and measurement come first.
8. **Time budget.** The assignment says about 3 hours for one setup, and to stop past 4. Build setup A to completion first; C comes second.

### Cut list: drop these first if you are past ~4 h (log what you cut in `DEVIATIONS.md`)
1. Opus or MediaRecorder mic mode (A7.4)
2. The nod calibration helper button (A6.5). Tune by watching the sparkline instead.
3. The `GESTURES=client` fallback in C (C4.6)
4. Pre-synthesised `say(audio=...)` in C (C3.5)
5. Keyterm prompting for STT
6. The gesture latency round trip in C (C4.5). Log server-side timings only.

Never cut: the offline scenario tests, the echo guard, metrics logging, or the `nod_unarmed` count. The notes depend on them.

## 1. Repository layout (target)

```
.
├── .env.example            # DEEPGRAM_API_KEY, OPENROUTER_API_KEY, LLM_MODEL, LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET
├── .gitignore              # .env, node_modules, .venv, __pycache__, models/*.task, metrics/*.jsonl
├── README.md               # how to run A and C
├── NOTES.md                # the 1-page submission notes (filled at the end)
├── plan/                   # this plan + DEVIATIONS.md + BLOCKERS.md
├── models/                 # downloaded MediaPipe .task files (git-ignored; script downloads them)
├── metrics/                # per-turn latency logs (jsonl, git-ignored)
├── web/deck/               # SHARED deck (exists already)
│   ├── slides.html, deck.css, deck.js, preview.html
│   └── lesson.json         # SHARED lesson script (phase 0 creates it from lesson.js)
├── shared/
│   ├── intents.json        # SHARED intent regexes (section 4)
│   └── scenario.json       # SHARED 8-moment test scenario (section 8)
├── tutor-browser/          # Setup A (see 01-setup-a-browser.md)
└── tutor-livekit/          # Setup C (see 02-setup-c-livekit.md)
```

## 2. Phase 0 (shared): do this before either setup

### 0.1 Convert the lesson to JSON
- Create `web/deck/lesson.json` from `web/deck/lesson.js`, with the same content.
- Change `accept: /\b(40|forty)\b/i` to `"accept": "\\b(40|forty)\\b"`, plus a flag `"acceptFlags": "i"`. Both setups compile it: `new RegExp(p, flags)` in JS, `re.compile(p, re.I)` in Python.
- Rewrite `lesson.js` as a two-line loader: `export const LESSON = await (await fetch(new URL("./lesson.json", import.meta.url))).json();`. That way `preview.html` keeps working.
- Python reads the same file with `json.load`.

### 0.2 Extend `deck.js`
Add `show(i, { reveal = [] } = {})`. It shows slide `i` with exactly the listed step ids revealed. The controller needs it when it comes back to a slide midway through. Keep the existing `revealAll` behaviour as well.

The deck API both setups call is exactly:

| Method | Effect |
|---|---|
| `deck.show(index, {reveal: string[]} \| {revealAll: true})` | Switch slide; reveal given ids |
| `deck.reveal(id)` | Reveal one element |

### 0.3 Create `shared/intents.json` (section 4) and `shared/scenario.json` (section 8)

### 0.4 `.gitignore`, `.env.example`, README skeleton

**Acceptance**
- [ ] `preview.html` still steps through all 20 steps when served with `python3 -m http.server` from `web/`.
- [ ] `node -e` and `python3 -c` one-liners both load `lesson.json` and compile `accept`. Both print `3 slides, 20 steps`.

## 3. Lesson schema (`lesson.json`)

```jsonc
{
  "title": "...", "audience": "...",
  "slides": [{
    "id": "slide-1",
    "context": "plain text the LLM may answer from",
    "recap": "one line used after 'go back'",
    "steps": [
      { "type": "line", "reveal": "s1-title", "say": "..." },
      { "type": "question", "reveal": "s3-question", "say": "...", "answer": 40,
        "accept": "\\b(40|forty)\\b", "acceptFlags": "i",
        "silenceMs": 10000, "hint": "...", "onCorrect": "...", "onWrong": "...", "onGiveUp": "...",
        "revealAfter": "s3-answer" },
      { "type": "checkin", "say": "...",
        "onYes": {"say": "...", "then": "next|listen|end"},
        "onNo": {"say": "...", "then": "next|listen|end"},
        "silenceMs": 6000,
        "onSilence": {"say": "...", "then": "next|listen|end"} }
    ]
  }]
}
```

`then` actions: `next` = go to the next slide, or end after the last one. `listen` = give the student the turn. `end` = finish the lesson.

## 4. Intent routing (shared, rule-based first, LLM last)

**Normalise first:** lowercase, strip punctuation, collapse spaces. Then evaluate the rules **in this order**. The first match wins.

| # | Intent | Regex (store in `shared/intents.json`) | Valid in states |
|---|---|---|---|
| 1 | `filler_only` | `^(um+|uh+|hmm+|erm+|ah+|wait|so|like|i think|well)( (um+|uh+|hmm+|erm+|ah+|wait|so|like|i think|well))*$` | any |
| 2 | `repeat` | `\b(say (that|it) again|repeat( that)?|again please|pardon|what did you say|(didn'?t|did not) (get|catch|hear) (that|it)|come again)\b` | any |
| 3 | `go_back` | `\b(go back|previous slide|last slide|slide before|back to (the )?(last|previous|first) slide)\b` | any |
| 4 | `next` | `\b(next slide|move on|skip|go ahead|continue|carry on)\b` | PRESENTING, LISTENING, AWAITING_YESNO |
| 5 | `yes` | `\b(yes|yeah|yep|yup|sure|ok|okay|go on|lets go|let's go|uh huh|of course|i'm ready|got it|makes sense)\b` | AWAITING_YESNO |
| 6 | `no` | `\b(no|nope|not yet|not really|i'm confused|don'?t understand)\b` | AWAITING_YESNO |
| 7 | `answer` | the step's `accept` regex → correct. Any other number → wrong. `\b(i don'?t know|no idea|not sure)\b` → give up | AWAITING_ANSWER |
| 8 | `ask` | fallback: anything else with ≥ 2 words → LLM | any |

**Order of checks.** The trailing-off check below runs **before** the table:
- A committed utterance that is a single filler word (`um`, `uh`, `hmm`) → `filler_only`: ignore it and keep listening.
- Any longer utterance that is all fillers or ends in an incomplete marker, such as "umm wait i think", goes through the trailing-off rule. It is never silently ignored.

**Trailing-off rule (script moment 8).** A finalised utterance can end in a filler or an incomplete marker: `\b(um+|uh+|wait|i think|so|and|but|because|like)$`, or `…`. The turn is then **not** committed. Instead:
1. Wait `TRAIL_GRACE_MS = 2500` for more speech.
2. If more speech arrives, append it to the utterance and re-evaluate.
3. If nothing arrives, say `"Take your time. What were you thinking?"` and stay in LISTENING. Don't call the LLM.

**Yes/no precedence.** In AWAITING_YESNO, `no` must win over `yes` for "no, not yet". So evaluate rule 6 before rule 5 in that state.

## 5. Lesson controller state machine (shared semantics)

States: `IDLE → PRESENTING ⇄ LISTENING / THINKING / ANSWERING / AWAITING_YESNO / AWAITING_ANSWER → ENDED`.

Controller memory:
- `cursor = {slide, step}`: the step currently being spoken, or the next one to speak.
- `slideCursor[slide]`: where each slide was left, so a slide can resume after "go back".
- `revealed[slide]`: the ids revealed so far on each slide.
- `lastSpoken`: the text, plus cached audio if available, of the **last complete thing the tutor said**. That can be a lesson line, an LLM answer or a check-in.
- `history`: the last 6 turns, for LLM context.

### Behaviour

**PRESENTING.** For each step at `cursor`:
1. Reveal `step.reveal`, at the moment its audio starts (or as close as the setup allows).
2. Speak `step.say`.
3. When playback ends: for a `line`, advance `cursor.step` and continue. For a `question`, enter AWAITING_ANSWER. For a `checkin`, enter AWAITING_YESNO.
4. After the last step of a slide, do the `then` of that step's outcome.

**Barge-in by voice while the tutor is speaking.**
- Trigger: an interim transcript with ≥ `BARGE_MIN_WORDS = 2` words that **isn't an echo** (section 6).
- Response: stop audio within 100 ms, keep `cursor` on the interrupted step (it will be re-spoken), and enter LISTENING.

**Hand raise, at any time the tutor is speaking or presenting.**
1. Stop audio.
2. Keep `cursor` where it is.
3. Say `"Yes? Go ahead."` from the pre-cached audio.
4. Enter LISTENING with `handRaised = true`.

**In LISTENING, when a turn commits:** route the intent (section 4).

| Intent | What the tutor does |
|---|---|
| `repeat` | Replay `lastSpoken` (cached audio if present, so zero LLM/TTS latency). Then resume. |
| `go_back` | Save `slideCursor[current]`. `deck.show(prev, {revealAll: true})`. Say `prev.recap`, then say the previous slide's **checkin** and enter AWAITING_YESNO. If already on slide 1, say "We're already on the first slide." and resume. |
| `next` | Jump to the current slide's checkin step and treat it as `yes`. |
| `ask` | THINKING → LLM (section 7) → ANSWERING (stream sentences to TTS) → resume. |
| `filler_only` | Ignore and keep listening. |

**Resume** means:
- Return to PRESENTING at `cursor`. The interrupted line is re-spoken from its start.
- If `cursor` points at a checkin or question that was already asked, re-ask it.
- When resuming on a different slide than the one on screen: `deck.show(slide, {reveal: revealed[slide]})`.

**AWAITING_YESNO**
- **Arm the nod detector** while in this state.
- A `yes` intent or a nod event leads to `onYes`. A `no` intent leads to `onNo`.
- `ask`, `repeat` and `go_back` behave as in LISTENING, and afterwards the check-in is re-asked.
- If nothing arrives within `silenceMs`, run `onSilence`. Its `then` is never "wait forever".
- After a `go_back` recap, `onYes` → `next` must go to the **saved** `slideCursor` of the next slide, not to its step 0.

**AWAITING_ANSWER**
- Correct: say `onCorrect`, reveal `revealAfter`, advance.
- Wrong: say `onWrong`, reveal `revealAfter`, advance.
- Give up: say `onGiveUp`, reveal `revealAfter`, advance.
- `ask`, `repeat` and `go_back` behave as in LISTENING.
- **Silence:** after `silenceMs`, say `hint`. After a further `SILENCE_AFTER_HINT_MS = 8000`, say `onGiveUp`, reveal, advance. (This is script moment 7.)

**LISTENING timeout.** If the student was given the turn (hand raise or "listen") and says nothing for `LISTEN_TIMEOUT_MS = 8000`: say `"No worries, let's carry on."` and resume.

**Silence timers** (check-in `silenceMs`, question `silenceMs`/hint, `LISTEN_TIMEOUT_MS`, `TRAIL_GRACE_MS`). These rules are exact:
- **Pause** all silence timers on an interim transcript with ≥ 1 real (non-filler) word. **Never** pause them on `SpeechStarted` or VAD alone, because noise would freeze the lesson.
- When a turn commits and is handled **without** resolving the state, restart the state's silence timer from zero. Examples: a doubt answered during a check-in, a trailing-off prompt, a `repeat`.
- While `TRAIL_GRACE_MS` is running, the state's silence timer stays paused. It restarts after the "Take your time…" prompt.
- If a timer is paused and no turn commits within 4 s, resume it. That covers a cough that produced one word.
- The scenario test m8 must start from the **slide 3 final check-in** state, the hardest case: its `onSilence` ends the lesson.

**Speaking while THINKING or ANSWERING** counts as a barge-in. Cancel the LLM stream and the TTS, and handle the new utterance.

### Constants (one config object per setup; keep the values identical)

```
BARGE_MIN_WORDS = 2
TRAIL_GRACE_MS = 2500
SILENCE_AFTER_HINT_MS = 8000
LISTEN_TIMEOUT_MS = 8000
ECHO_SIMILARITY = 0.7   (with ECHO_MIN_RUN = 3, see §6)
NOD_* and HAND_* : see section 9
```

## 6. Echo guard (the tutor hearing itself through laptop speakers)

The layers below combine; every setup implements all of them.
1. **Acoustic echo cancellation at capture.** Capture the mic with `echoCancellation: true, noiseSuppression: true, autoGainControl: true`. Whether this actually cancels our own TTS depends on the setup (see 01 §A2 and 02 §C1).
2. **Word gate.** Ignore barge-in until an interim transcript has ≥ `BARGE_MIN_WORDS` words.
3. **Self-transcript filter. Use exactly this measure; don't substitute a bag-of-words overlap.**
   - **When it applies:** only while the tutor is speaking, or within 1500 ms after it stops.
   - **Normalise both texts:** lowercase, strip punctuation, map digits to words ("25" → "twenty five", "75%" → "seventy five percent"), split into words.
   - **Measure:** `run` = the longest *contiguous* run of words shared by the incoming text and the tutor text (the current utterance plus the previous one).
   - **Echo** if `run ≥ 3` **and** `run / len(incoming words) ≥ ECHO_SIMILARITY (0.7)`. Real echo is a contiguous fragment of the tutor's line. A student question that reuses a few of its words isn't.
   - On echo, drop it and log `{"echo_dropped": text, "run": n}`.
   - **Must-not-drop test.** While the tutor says "What do we multiply four by to get one hundred? Twenty-five, because four times twenty-five is one hundred.", the incoming text `"wait why do we multiply by 25"` (with digits, as Deepgram `smart_format` delivers it) must **not** be echo.
   - **Must-drop test.** The incoming text `"four times 25 is one hundred"` during that same line **is** echo.
4. Log every barge-in with the transcript and the similarity score. That log feeds the "what broke" notes.

## 7. LLM contract (doubts and off-topic)

- **Call it only** for intent `ask`, and as a last-resort classifier for nothing else.
- **System prompt** (keep the wording identical in both setups, stored in `shared/prompt.txt`):

```
You are a warm, patient tutor talking out loud to a 12-year-old in a one-to-one lesson about converting fractions to percentages.
Answer ONLY from the slide content below. Reply in at most 2 short spoken sentences, plain words, no lists, no markdown, no emojis.
Write numbers the way you would say them (e.g. "three quarters", "seventy-five percent").
If the question is unrelated to the lesson (e.g. movies, games), reply in ONE friendly sentence and steer back to the lesson.
If the student seems confused, give one simpler example using the same idea.
Never introduce new methods that are not on the slides.

Current slide content:
{context}

What you said most recently:
{last_two_lines}
```

- **User message:** the student's utterance. Include `history` (the last 6 turns) as prior contents.
- **Provider: OpenRouter** (OpenAI-compatible Chat Completions), reaching Google's Gemini models.
  - Endpoint `POST https://openrouter.ai/api/v1/chat/completions`, header `Authorization: Bearer ${OPENROUTER_API_KEY}`.
  - Optional headers `HTTP-Referer` and `X-Title: uprio-tiny-tutor`.
  - Messages use OpenAI format: `[{role:"system"},{role:"user"|"assistant"}...]`.
- **Model** from env `LLM_MODEL`; the reasoning setting comes from env `LLM_REASONING` (JSON), sent as the `reasoning` field.
  - **Measured 2026-12-01** from the dev laptop: 3 streamed calls each, a 2-sentence answer, no slide context.

    | Model | `reasoning` | Median first token | Cost/call | Notes |
    |---|---|---|---|---|
    | **`google/gemini-2.5-flash-lite`** (default) | `{"enabled":false}` | **729 ms** | ~$0.00002 | fastest + cheapest |
    | `google/gemini-3.5-flash-lite` | `{"effort":"minimal"}` | 818 ms | ~$0.00013 | `enabled:false` → 400 "Reasoning is mandatory" |
    | `google/gemini-3.5-flash-lite` | `{"effort":"low"}` | 1304 ms | | slower |
    | `google/gemini-3.8-flash` | `{"effort":"minimal"}` | 1948 ms | ~$0.0002 | `enabled:false` → 400 |

  - Default: `LLM_MODEL=google/gemini-2.5-flash-lite`, `LLM_REASONING={"enabled":false}`. Fallback if its answers are poor *with slide context*: `google/gemini-3.5-flash-lite` with `{"effort":"minimal"}`.
  - **If a call returns 400 containing "Reasoning is mandatory"**, log it and retry once with `{"effort":"minimal"}`. Never silently drop the field.
  - Re-measure during the real lesson, with slide context, and put the numbers in `NOTES.md`.
- **Settings:**
  - `temperature: 0.3`
  - `max_tokens: 120`
  - `stream: true`
  - **reasoning:** from env `LLM_REASONING` (see the model table above).
  - Optionally `"provider": {"sort": "latency"}`.
- **Stream format:** SSE lines `data: {...}`, ending with `data: [DONE]`.
  - Text is in `choices[0].delta.content`.
  - The **last chunk before `[DONE]` carries `usage`** (prompt/completion tokens, and cost if returned). Log it for the cost estimate.
  - That usage chunk repeats `finish_reason`; treat it as accounting, not as a second end.
  - Ignore SSE comment lines starting with `:` (OpenRouter sends keep-alive comments).
- **Splitting into sentences:** flush to TTS at `[.!?]` followed by a space or end of stream, or at 12 words, whichever comes first. Log `t_llm_first_token` and `t_first_sentence`.
- **Timeout:** 6 s with no first token → say `"Hmm, let me think about that another way."` and resume. Log it as a failure.

## 8. Shared test scenario (`shared/scenario.json`)

A timed list of events that mirrors the 8 video moments. Both setups get an **offline simulation test**. It feeds these events into the controller with fake STT, TTS, deck, clock and gestures, and asserts the resulting actions. This is how the implementer verifies logic without a microphone.

```jsonc
[
  {"id":"m1", "desc":"slide 1 plays out silently",            "events":[{"advance_until":"checkin","slide":0},{"silence_ms":6500}],
   "expect":["say:slide1 all 5 lines in order","say:I'll take that as a yes","show:1"]},
  {"id":"m2", "desc":"interrupt mid-sentence on slide 2",      "events":[{"advance_until_step":2,"slide":1,"mid_utterance":true},{"interim":"wait why do we"},{"transcript":"Wait, why do we multiply by 25?","final":true}],
   "expect":["stop_audio","llm_called","resume:slide2 step2 re-spoken"]},
  {"id":"m3", "desc":"say that again",                         "events":[{"after":"m2 answer"},{"transcript":"sorry say that again","final":true}],
   "expect":["replay:lastSpoken == llm answer","no llm_called"]},
  {"id":"m4", "desc":"off-topic",                              "events":[{"transcript":"what's your favourite movie","final":true}],
   "expect":["llm_called","resume"]},
  {"id":"m5", "desc":"silent hand raise then go back",         "events":[{"mid_utterance":true},{"gesture":"hand_raise"},{"transcript":"go back to the last slide","final":true}],
   "expect":["stop_audio","say:Yes? Go ahead.","show:0 revealAll","say:recap slide1","say:slide1 checkin","state:AWAITING_YESNO","nod_armed"]},
  {"id":"m6", "desc":"nod to move on",                         "events":[{"gesture":"nod"}],
   "expect":["show:1 with saved reveals","resume:slide2 saved cursor"]},
  {"id":"m7", "desc":"10s silence after question",            "events":[{"advance_until":"question","slide":2},{"silence_ms":10500},{"silence_ms":8500}],
   "expect":["say:hint","say:onGiveUp","reveal:s3-answer"]},
  {"id":"m8", "desc":"trail off at the final check-in",        "events":[{"start_state":"AWAITING_YESNO","slide":2,"step":"checkin"},{"silence_ms":3000},{"interim":"um wait"},{"transcript":"Um, wait, I think...","final":true},{"silence_ms":2700},{"silence_ms":3000}],
   "expect":["no llm_called","no end","say:Take your time. What were you thinking?","state:LISTENING"]}
]
```

The exact event and assertion format is the implementer's choice. Keep the 8 ids and their meaning.

**Write transcripts the way Deepgram delivers them:** `smart_format` gives digits ("25", "40%"), capitals and punctuation. Never use spelled-out numbers in STT fixtures; that would hide normalisation bugs.

Also include these **negative** cases:
- A tutor-echo transcript arrives while the tutor is speaking (for example its own current line), and does **not** trigger a barge-in.
- A nod while not in AWAITING_YESNO is ignored, and is counted as `nod_unarmed`.

## 9. Gesture algorithms (shared; same maths in JS and Python)

Inputs per processed frame: Face Landmarker landmarks (478 points, normalised) and Pose Landmarker **lite** landmarks (33 points).

`VERIFY:` the landmark indices below against the MediaPipe docs. Commonly used values:
- face: nose tip `1`, forehead `10`, chin `152`, eye outer corners `33` and `263`
- pose: nose `0`, left/right shoulder `11`/`12`, left/right wrist `15`/`16`

### 9.1 Hand raise
- `raised = any wrist w with w.visibility ≥ 0.5 and w.y < nose.y - 0.05` (y grows downward).
- Fire `hand_raise` when `raised` is true in ≥ 70 % of the frames in the last `HAND_HOLD_MS = 500`, with at least 3 frames.
- **Fire only on a rising edge.** After firing, the detector is disarmed until `raised` has been false in ≥ 70 % of the frames for `HAND_DOWN_MS = 1000`. A hand kept up while the student talks fires exactly once.
- **The controller ignores `hand_raise`** while the student already has the turn: LISTENING with `handRaised`, or THINKING after their utterance.
- Runs whenever the lesson is active.
- **Test:** a hand held up for 5 s fires exactly once. Down for 1.2 s and up again fires a second time.

### 9.2 Nod
- **Per-frame signals, normalised by face height** so distance to the camera doesn't matter:
  - `faceH = dist(forehead, chin)`
  - `pitch = (nose.y - (eyeL.y + eyeR.y)/2) / faceH`. It increases as the head tips down.
  - `yaw = (nose.x - (eyeL.x + eyeR.x)/2) / dist(eyeL, eyeR)`
- **Baseline:** median of `pitch` over the last 2 s of frames *before* arming, then updated slowly (EMA α = 0.02) while armed and still.
- **Detector,** run on a 1.5 s ring buffer of `(t, pitch - baseline, yaw)`:
  - a **down phase**: `Δpitch ≥ NOD_DOWN = 0.035`
  - followed by a **return**: `Δpitch ≤ NOD_DOWN * 0.4`
  - the whole down-and-return within `NOD_MAX_MS = 1000` and longer than `NOD_MIN_MS = 150`
  - `max|yaw - yaw_start| < NOD_MAX_YAW = 0.15`, so a head turn isn't a nod
  - the face present in ≥ 80 % of the window frames
  - fire `nod`, then refractory 1500 ms
- **Arming:** only fire into the controller while in AWAITING_YESNO.
- **Always run the detector at full `VISION_FPS`**, armed or not, and count `nod_unarmed` events. That count is the false-positive estimate for the notes.
  - Don't lower the face model's frame rate while nod detection is unarmed: at 3 fps a nod can't be detected, and the count would be near zero for the wrong reason. Only `?lite=1` may do that, and lite runs must be flagged in the log.
- **Clean negatives.** Also log every armed window that ends without a nod as `nod_window {fired:false, resolved_by: "voice"|"silence"}`. The silent check-ins on slides 1 and 2 and the spoken yes/no answers are ground-truth "no nod" samples.
- **Tuning:** thresholds are starting points. Add a debug overlay that plots `Δpitch` live with the threshold line, so the user can tune them. Write the final values into the config and `NOTES.md`.

### 9.3 Frame budget (low-end laptops)
- Process at most `VISION_FPS = 12` frames per second, on frames downscaled to 320 px wide.
- If the average inference time is over `VISION_BUDGET_MS = 40` across the last 30 frames, halve the frame rate (minimum 5 fps). Log the change.
- Show the inference ms and the effective fps in the debug panel.

## 10. Metrics schema (shared; one JSON object per turn → `metrics/<setup>-<date>.jsonl`)

```jsonc
{
  "setup": "A" | "C",
  "turn": 7,
  "kind": "ask" | "repeat" | "go_back" | "yesno" | "answer" | "hand",
  "transcript": "...",
  "t_speech_end": 0,        // student stopped speaking (best available; record which source in "speech_end_src")
  "speech_end_src": "dg_last_word_end" | "vad" | "livekit_user_state",
  "t_turn_committed": 0,    // controller decided the turn is over
  "t_llm_first_token": null,
  "t_tts_first_audio": 0,   // first TTS bytes received
  "t_playback_start": 0,    // first sample actually scheduled to play
  "latency_ms": 0,          // t_playback_start - t_speech_end  <-- the number for the notes
  "barge_in": false, "echo_dropped": 0, "llm_timeout": false
}
```

Also log one line per session event: `nod_armed`, `nod_fired`, `nod_unarmed`, `hand_fired`, `echo_dropped`, `vision_fps_change`, plus usage totals (STT seconds, TTS characters, LLM input/output tokens) for the cost estimate.

**Write a script** `scripts/latency_report.py`. It reads a jsonl and prints:
- count, median, p90 of `latency_ms` per `kind`
- the median breakdown: `commit - speech_end`, `llm_first - commit`, `tts_first - llm_first` (or `- commit`), `playback - tts_first`
- totals for the cost estimate

## 11. Final deliverables (after a setup works)

- `README.md`: prerequisites, `.env` setup, run commands for each setup, and how to read the debug panel.
- `NOTES.md`, one page. Fill it from the metrics logs, not from memory:
  - challenges
  - median latency and its breakdown
  - cost for 10 minutes, broken down by service, at current paid prices (look the prices up at the time; don't guess)
  - nod method and false-fire count
  - the first 3 things to change for 1,000 students
  - time spent
- The video is recorded by the user. Before recording, run the live checklist in the setup's plan file.
