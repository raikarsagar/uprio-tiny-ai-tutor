# Tiny AI Tutor: notes

Two builds of one design, sharing the lesson, rules and state machine: **A** runs entirely in the browser (the one in the video), **B** is a LiveKit voice agent in Python. Pipeline in both: Deepgram nova-3 → Gemini 2.5 Flash-Lite (via OpenRouter, reasoning off) → Deepgram Aura-2. Numbers below are from one live session per build on a MacBook with laptop speakers, so samples are small.

## Challenges
- **The tutor hearing itself through the speakers.** Four layers: browser echo cancellation on the mic; an optional loopback so Chrome's canceller can see our WebAudio output; a text filter that drops anything whose longest unbroken run of words matches the tutor's current line (≥3 words, ≥70% of what was heard, digits normalised); and a 2-word minimum before a barge-in. "Speech started" alone never stops the tutor. No self-interruption and no echo drops in either session. **Echo test** (built in, `?echotest=1`): the tutor talks for 23 s through the MacBook speakers with the mic live and nobody speaking; Deepgram transcribed **0 words** (no finals, no interims) both without and with the loopback, so Chrome's echo cancellation alone is enough on this laptop and the loopback is not needed. One laptop, one room; a louder speaker or external mic may differ.
- **Barge-in versus echo.** A plain word-overlap filter dropped real questions that reuse the tutor's words ("why do we multiply by 25?"). Matching the longest *contiguous* run fixed it; both cases are unit tests.
- **Turn-taking.** A sentence ending in punctuation commits on Deepgram's 300 ms endpoint, an unpunctuated one waits 400 ms more. "Umm, wait, I think…" is held 2.5 s, then the tutor says "Take your time" and does not call the LLM. Silence timers pause only on real words, so noise cannot freeze the lesson.
- **Testing without a microphone.** The controller has no I/O of its own; 59 JS and 40 Python tests drive the 8 video moments with a fake clock. A scripted student (synthesised voice, same script for both builds) talks to the real running tutor in headless Chrome (A) and in a LiveKit room (B).
- **Spoken commands.** Every command phrase was synthesised in two voices, transcribed by Deepgram and routed: 93% → 96–97% correct after fixes. It caught "Um, wait, I think" transcribed as "No. Wait. I think", which would have ended the lesson at the last check-in, plus "say*ing* that again" and "*preview* slide". The remaining misses are single short words ("why", "pardon"); the tutor keeps waiting or gives the hint.
- **Bugs the scripted student found, all fixed:** an 850 ms silence inside LLM answers in A (the next sentence is now synthesised while the first plays); the tutor resuming over a quick "say that again" (the start of speech now holds the pause); "no, that's all" cutting into the final question going to the LLM (now counted as the answer); B's end-of-turn model not seeing the tutor's question. Also fixed: "go back to the first slide" and "take me to slide two" jump straight there, and "the last slide" after a go-back returns to where you came from.
- **Measuring honestly.** LiveKit's event time lags real end of speech (first numbers were ~1 s too good); the CPU sampler once missed a whole session. Both fixed.
- **Unsolved:** B synthesises every line (no cache) and speaks an answer sentence by sentence with no prefetch, so fixed replies are slower and answers have small gaps. Gaps between lines are ~0.45 s in both builds, mostly silence padding inside the speech clips. In one B run two transcripts arrived 3.5 s late; not reproduced, cause unknown.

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
Head pitch is the nose's drop below the eye line divided by face height, so camera distance does not matter. A nod is a dip of more than 0.022 below a slowly updated resting position that comes back within 0.011, the whole movement between 150 ms and 1.2 s, with sideways turn under 0.18 and the face visible in 80% of frames. It is acted on only while a yes/no question is pending; at all other times the detector still runs and every detection is counted as a false fire. **False fires: 0 in A's 199 s session** (1 real nod, 3 check-ins answered without one) and 2 in B's 298 s session. The first threshold (0.035) missed real nods and was lowered; a longer run is needed before trusting the false-fire rate.

## 1,000 students tomorrow
1. **Generate the fixed lesson audio once and serve it from a cache/CDN;** stream only LLM answers. About 80% less TTS cost, and fixed replies become instant.
2. **Keep vision and audio capture on the device, move orchestration to an autoscaled agent fleet** (B's design) so keys, prompts and logic stay server-side and one bad laptop cannot stall the lesson logic. Pin concurrency limits with Deepgram and the LLM provider, with a fallback LLM and TTS voice.
3. **Turn the per-turn metrics into live dashboards and alerts:** latency percentiles, self-interruptions, false nods and LLM timeouts per student, so regressions are seen in hours, not from complaints.

## Time spent
About 2 hours 30 minutes of active work with Claude Code on 1 December 2026 (two builds, tests, diagnostics), plus recording. Open items for more time: the ones marked **unsolved** above, the echo test on other laptops and external speakers, trimming silence from the speech clips, and a full CPU comparison of A against B.
