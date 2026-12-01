// Lesson state machine (plan/00-overview.md section 5). Pure: no DOM, sockets, AudioContext or real timers.
// Every side effect goes through the injected `io`:
//   io.now(), io.setTimer(name, ms, fn), io.clearTimer(name)
//   io.speak(text, {cacheKey, onStart({tTtsFirstAudio,tPlaybackStart}), onEnd(interrupted)}) -> {stop()}
//   io.stopAudio()
//   io.llmAnswer({context, lastTwo, history, user}, {onFirstToken, onSentence, onDone(full), onError}) -> {abort()}
//   io.deck.show(i, opts), io.deck.reveal(id)
//   io.nod.arm(), io.nod.disarm()
//   io.log(event, data), io.metric(record)
import { normalize } from "./intents.js";
import { isEcho } from "./echo.js";

const FILLER_WORD = /^(um+|uh+|hmm+|erm+|ah+|wait|so|like|well|i|think)$/;
const TIMER_NAMES = ["silence", "pause_guard", "trail", "llm_timeout"];

export class TutorController {
  constructor({ lesson, router, io, cfg }) {
    Object.assign(this, { lesson, router, io, cfg });
    this.state = "IDLE";
    this.cursor = { slide: 0, step: 0 };
    this.slideCursor = {}; // where each slide was left, so it resumes there after "go back" + yes
    this.revealed = lesson.slides.map(() => new Set());
    this.lastSpoken = null; // {text, parts[]}: the last COMPLETE thing the tutor said
    this.spokenLog = []; // last lines, for LLM context
    this.history = []; // last turns for the LLM
    this.tok = 0; // speech token; a stale callback (from a stopped speech) is ignored
    this.handle = null; this.speaking = false;
    this.curText = ""; this.prevText = ""; this.speakEndedAt = -Infinity;
    this.handRaised = false; this.graceResume = false; this.trailing = false; this.pendingText = "";
    this.hintGiven = false;
    this.llm = null; this.answerQueue = []; this.answerParts = []; this.llmDone = false; this.answerSpeaking = false;
    this.openTurn = null; this.turnN = 0; this.stats = { nodUnarmed: 0, echoDropped: 0, bargeIns: 0 };
    this.lastBarge = false; this.revisit = false; this.returnTo = null; // furthest slide left by a go-back this.deckSlide = 0; this._pendingUser = "";
  }

  // ---------- helpers ----------
  get slide() { return this.lesson.slides[this.cursor.slide]; }
  get step() { return this.slide.steps[this.cursor.step]; }
  _clearTimers() { TIMER_NAMES.forEach((n) => this.io.clearTimer(n)); }
  _log(e, d = {}) { this.io.log(e, { state: this.state, ...d }); }

  _reveal(id) {
    if (!id) return;
    this.revealed[this.cursor.slide].add(id);
    this.io.deck.reveal(id);
  }

  _closeTurn(t) {
    const rec = this.openTurn;
    if (!rec) return;
    this.openTurn = null;
    rec.t_tts_first_audio = t?.tTtsFirstAudio ?? this.io.now();
    rec.t_playback_start = t?.tPlaybackStart ?? this.io.now();
    rec.latency_ms = Math.round(rec.t_playback_start - rec.t_speech_end);
    this.io.metric(rec);
  }

  _openTurn(kind, transcript, meta = {}) {
    const now = this.io.now();
    this.openTurn = {
      turn: ++this.turnN, kind, transcript,
      t_speech_end: meta.t_speech_end ?? now, speech_end_src: meta.src ?? "controller",
      t_turn_committed: now, t_llm_first_token: null, barge_in: this.lastBarge, echo_dropped: this.stats.echoDropped, llm_timeout: false, ...(meta.extra || {}),
    };
    this.lastBarge = false;
  }

  // Speak one utterance. `track` = remember it as lastSpoken when it completes.
  _speak(text, { reveal = null, cacheKey = text, track = true, onEnd = null } = {}) {
    const tok = ++this.tok;
    this.curText = text; this.speaking = true;
    this.handle = this.io.speak(text, {
      cacheKey,
      onStart: (t) => { if (tok !== this.tok) return; this._reveal(reveal); this._closeTurn(t); },
      onEnd: () => {
        if (tok !== this.tok) return;
        this.handle = null; this.speaking = false; this.speakEndedAt = this.io.now(); this.prevText = text;
        this.spokenLog = [...this.spokenLog, text].slice(-2);
        if (track) this.lastSpoken = { text, parts: [text] };
        onEnd?.();
      },
    });
  }

  _speakParts(parts, onEnd) {
    const next = (i) => (i >= parts.length ? onEnd?.() : this._speak(parts[i], { track: false, onEnd: () => next(i + 1) }));
    next(0);
  }

  _stopEverything() {
    this.tok++; // invalidate pending speech callbacks
    this.handle?.stop(); this.handle = null;
    if (this.speaking) this.io.stopAudio();
    this.speaking = false;
    this.llm?.abort(); this.llm = null; this.answerQueue = []; this.answerParts = []; this.llmDone = false; this.answerSpeaking = false;
    this._clearTimers(); this.trailing = false; this.pendingText = "";
    this.io.nod.disarm();
  }

  // ---------- lesson flow ----------
  start() {
    this.state = "PRESENTING";
    this.io.deck.show(0, {});
    this._runStep();
  }

  _runStep() {
    const st = this.step;
    if (!st) return this._advanceSlide();
    this.state = "PRESENTING"; this.graceResume = false; this.handRaised = false;
    this._speak(st.say, {
      reveal: st.reveal,
      onEnd: () => {
        if (st.type === "line") { this.cursor.step++; this._runStep(); }
        else if (st.type === "question") { this.state = "AWAITING_ANSWER"; this.hintGiven = false; this._armSilence(); }
        else { this.state = "AWAITING_YESNO"; this.io.nod.arm(); this._log("nod_armed"); this._armSilence(); }
      },
    });
  }

  _armSilence() {
    if (this.trailing) return;
    const io = this.io; const st = this.step; const c = this.cfg;
    io.clearTimer("silence");
    if (this.state === "AWAITING_YESNO") io.setTimer("silence", this.revisit ? Math.max(st.silenceMs, c.CHECKIN_REVISIT_MS) : st.silenceMs, () => this._resolveCheckin("onSilence", "silence"));
    else if (this.state === "AWAITING_ANSWER") {
      if (this.hintGiven) io.setTimer("silence", c.SILENCE_AFTER_HINT_MS, () => this._resolveAnswer("giveup", "silence"));
      else io.setTimer("silence", st.silenceMs, () => this._giveHint());
    } else if (this.state === "LISTENING") {
      if (this.graceResume) io.setTimer("silence", c.RESUME_DELAY_MS, () => this._resume());
      else io.setTimer("silence", c.LISTEN_TIMEOUT_MS, () => { this._speak(c.FIXED.noWorries, { track: false, onEnd: () => this._resume() }); });
    }
  }

  _pauseSilence() {
    this.io.clearTimer("silence"); this.io.clearTimer("pause_guard");
    this.io.setTimer("pause_guard", this.cfg.PAUSE_GUARD_MS, () => this._armSilence());
  }

  // Re-enter the lesson at the cursor: the interrupted line is re-spoken, an asked question/check-in is re-asked.
  _resume() {
    this._clearTimers();
    if (this.cursor.slide !== this.deckSlide) this._showSlide();
    this._log("resume", { slide: this.cursor.slide, step: this.cursor.step });
    this._runStep();
  }

  _showSlide() {
    this.deckSlide = this.cursor.slide;
    this.io.deck.show(this.cursor.slide, { reveal: [...this.revealed[this.cursor.slide]] });
  }

  _graceThenResume() {
    this.state = "LISTENING"; this.graceResume = true; this.handRaised = false;
    this._armSilence();
  }

  _advanceSlide() {
    const next = this.cursor.slide + 1;
    if (next >= this.lesson.slides.length) return this._end();
    // walking forward after jumping back several slides: recap the slides already taught instead of re-teaching them
    if (this.returnTo !== null && next < this.returnTo) return this._recapSlide(next);
    if (this.returnTo !== null && next >= this.returnTo) this.returnTo = null;
    this.cursor.slide = next;
    this.cursor.step = this.slideCursor[next] ?? 0;
    this._showSlide();
    this._runStep();
  }

  // Show slide i fully revealed, say its recap, then ask its check-in.
  _recapSlide(i) {
    const c = this.cursor; c.slide = i; c.step = this.slide.steps.length - 1;
    this.slide.steps.forEach((s) => { if (s.reveal) this.revealed[i].add(s.reveal); if (s.revealAfter) this.revealed[i].add(s.revealAfter); });
    this.deckSlide = i;
    this.io.deck.show(i, { revealAll: true });
    this.state = "PRESENTING";
    this._speak(this.slide.recap, { onEnd: () => this._runStep() });
  }

  _end() {
    this._clearTimers(); this.io.nod.disarm(); this.state = "ENDED"; this._log("lesson_end");
  }

  _applyThen(then) {
    if (then === "next") this._advanceSlide();
    else if (then === "end") this._end();
    else { this.state = "LISTENING"; this.graceResume = false; this.handRaised = false; this._armSilence(); } // "listen"
  }

  _resolveCheckin(which, by) {
    if (this.state !== "AWAITING_YESNO") return;
    const out = this.step[which]; this._clearTimers(); this.io.nod.disarm(); this.revisit = false;
    this._log("nod_window", { fired: by === "nod", resolved_by: by });
    this.state = "PRESENTING";
    this._speak(out.say, { onEnd: () => this._applyThen(out.then) });
  }

  _giveHint() {
    this.hintGiven = true;
    this._speak(this.step.hint, { onEnd: () => this._armSilence() });
  }

  _resolveAnswer(kind, by) {
    if (this.state !== "AWAITING_ANSWER") return;
    const st = this.step; this._clearTimers();
    const say = kind === "correct" ? st.onCorrect : kind === "wrong" ? st.onWrong : st.onGiveUp;
    this._log("answer", { kind, by });
    this.state = "PRESENTING";
    this._speak(say, { reveal: st.revealAfter, onEnd: () => { this.cursor.step++; this._runStep(); } });
  }

  // ---------- inputs ----------
  // Interim STT text. Barge-in only on real, non-echo words; SpeechStarted alone never gets here.
  onInterim(text) {
    if (["IDLE", "ENDED", "PAUSED"].includes(this.state)) return;
    const words = normalize(text).split(" ").filter(Boolean);
    if (this._tutorAudible()) {
      const e = isEcho(text, [this.curText, this.prevText], this.cfg);
      if (e.echo) { this.stats.echoDropped++; this._log("echo_dropped", { text, run: e.run, ratio: +e.ratio.toFixed(2) }); return; }
      if (this.speaking && words.length >= this.cfg.BARGE_MIN_WORDS) this._bargeIn(text);
    }
    if (words.some((w) => !FILLER_WORD.test(w))) this._pauseSilence();
  }

  // Deepgram's SpeechStarted. Never a barge-in (it fires on the tutor's own voice too), but during the short pause after
  // an answer, when the tutor is silent, it holds the resume so a quick "say that again" is not talked over.
  onSpeechStarted() {
    const quiet = !this.speaking && this.io.now() - this.speakEndedAt > this.cfg.SPEECH_START_ECHO_MS;
    if (this.state === "LISTENING" && this.graceResume && quiet) { this._log("resume_held"); this._pauseSilence(); }
  }

  _tutorAudible() { return this.speaking || this.io.now() - this.speakEndedAt < this.cfg.ECHO_WINDOW_MS; }

  _bargeIn(text) {
    this.stats.bargeIns++; this.lastBarge = true;
    // cut into the check-in or quiz line itself: the reply is an answer to it, not a new question
    this.bargedAsk = this.state === "PRESENTING" && this.speaking && ["checkin", "question"].includes(this.step?.type) && this.curText === this.step.say ? this.step.type : null;
    this._log("barge_in", { text });
    const wasThinking = this.state === "THINKING" || this.state === "ANSWERING";
    this._stopEverything();
    if (wasThinking) this._log("llm_cancelled");
    this.state = "LISTENING"; this.handRaised = false; this.graceResume = false;
    this._armSilence();
  }

  // A committed utterance (speech_final / UtteranceEnd). meta: {t_speech_end, src}
  onFinalTurn(text, meta = {}) {
    if (["IDLE", "ENDED", "PAUSED"].includes(this.state)) return;
    if (this._tutorAudible() && isEcho(text, [this.curText, this.prevText], this.cfg).echo) {
      this.stats.echoDropped++; this._log("echo_dropped", { text, final: true }); return;
    }
    this._clearTimers();
    this.io.clearTimer("trail");
    const full = this.pendingText ? `${this.pendingText} ${text}` : text;
    this.trailing = false; this.pendingText = "";
    if (this.speaking && normalize(full).split(" ").length >= this.cfg.BARGE_MIN_WORDS) this._bargeIn(full);

    let routeState = this.state;
    if (this.state === "LISTENING" && this.bargedAsk) routeState = this.bargedAsk === "checkin" ? "AWAITING_YESNO" : "AWAITING_ANSWER";
    this.bargedAsk = null;
    const r = this.router.route(full, routeState, this.step);
    if (routeState !== this.state && ["yes", "no", "answer_correct", "answer_wrong", "answer_giveup"].includes(r.intent)) this.state = routeState;
    this._log("turn", { text: full, intent: r.intent });

    switch (r.intent) {
      case "filler_only": case "empty": case "unknown": return this._armSilence();
      case "trailing": return this._trailOff(full);
      case "repeat": this._openTurn("repeat", full, meta); return this._doRepeat();
      case "go_back": this._openTurn("go_back", full, meta); return this._doGoBack(full);
      case "next": this._openTurn("yesno", full, meta); return this._doNext();
      case "yes": this._openTurn("yesno", full, meta); return this._resolveCheckin("onYes", "voice");
      case "no": this._openTurn("yesno", full, meta); return this._resolveCheckin("onNo", "voice");
      case "answer_correct": this._openTurn("answer", full, meta); return this._resolveAnswer("correct", "voice");
      case "answer_wrong": this._openTurn("answer", full, meta); return this._resolveAnswer("wrong", "voice");
      case "answer_giveup": this._openTurn("answer", full, meta); return this._resolveAnswer("giveup", "voice");
      default: this._openTurn("ask", full, meta); return this._doAsk(full);
    }
  }

  // "umm, wait, I think..." : do not commit. Wait for more, then prompt gently. Never call the LLM.
  _trailOff(text) {
    this.trailing = true; this.pendingText = text;
    this.io.setTimer("trail", this.cfg.TRAIL_GRACE_MS, () => {
      this.trailing = false; this.pendingText = "";
      this.state = "LISTENING"; this.graceResume = false;
      this._speak(this.cfg.FIXED.takeYourTime, { track: false, onEnd: () => this._armSilence() });
    });
  }

  onGesture(type, meta = {}) {
    if (this.state === "PAUSED") return;
    if (type === "nod" || type === "nod_unarmed") {
      if (type === "nod" && this.state === "AWAITING_YESNO") {
        this._openTurn("yesno", "[nod]", { t_speech_end: meta.t, src: "gesture" });
        return this._resolveCheckin("onYes", "nod");
      }
      this.stats.nodUnarmed++; this._log("nod_unarmed", { count: this.stats.nodUnarmed });
      return;
    }
    if (type !== "hand_raise") return;
    if (["IDLE", "ENDED", "THINKING"].includes(this.state)) return;
    if (this.state === "LISTENING" && this.handRaised) return; // the student already has the turn
    this._log("hand_raise");
    this._openTurn("hand", "[hand]", { t_speech_end: meta.t, src: "gesture" });
    this._stopEverything();
    this.state = "LISTENING"; this.handRaised = true; this.graceResume = false;
    this._speak(this.cfg.FIXED.yesGoAhead, { track: false, onEnd: () => this._armSilence() });
  }

  // Student-pressed pause: silence the tutor and ignore speech and gestures until resumed. The cursor is kept,
  // so resuming re-speaks the line (or re-asks the question) that was interrupted.
  pause() {
    if (["IDLE", "ENDED", "PAUSED"].includes(this.state)) return;
    this._log("pause");
    this._stopEverything(); this.openTurn = null; this.state = "PAUSED";
  }

  unpause() {
    if (this.state !== "PAUSED") return;
    this._log("unpause");
    this._resume();
  }

  // ---------- intents ----------
  _doRepeat() {
    const ls = this.lastSpoken;
    if (!ls) return this._graceThenResume();
    const fromAwait = this.state === "AWAITING_YESNO" || this.state === "AWAITING_ANSWER";
    const stayAwait = fromAwait && ls.text === this.step.say;
    this._speakParts(ls.parts, () => (stayAwait ? this._armSilence() : this._graceThenResume()));
  }

  // "go back", "go back to the first slide", "slide two", "the last slide".
  // "The last slide" right after a go-back means the slide the student came from, not the one before this.
  _doGoBack(text = "") {
    this._stopEverything();
    const here = this.cursor.slide, t = this.router.slideTarget ? this.router.slideTarget(text) : { previous: true };
    let to = here - 1;
    if (t.to !== undefined) to = Math.min(t.to, this.lesson.slides.length - 1);
    else if (t.last && this.returnTo !== null && this.returnTo > here) to = this.returnTo;
    if (to < 0 || to === here) {
      const line = here === 0 && to <= 0 ? this.cfg.FIXED.firstSlide : this.cfg.FIXED.sameSlide;
      return this._speak(line, { track: false, onEnd: () => this._resume() });
    }
    this.slideCursor[here] = this.cursor.step;
    if (to > here) { // back to where they were: resume there at the saved line
      if (this.returnTo !== null && to >= this.returnTo) this.returnTo = null;
      this.revisit = false;
      this.cursor.slide = to; this.cursor.step = this.slideCursor[to] ?? 0;
      this._showSlide();
      return this._runStep();
    }
    this.returnTo = Math.max(this.returnTo ?? -1, here); this.revisit = true;
    this._recapSlide(to);
  }

  // "next slide" / "move on": jump to the check-in and treat it as a yes
  _doNext() {
    this._stopEverything();
    this.cursor.step = this.slide.steps.length - 1;
    this.state = "AWAITING_YESNO";
    this._resolveCheckin("onYes", "voice");
  }

  _doAsk(text) {
    this.state = "THINKING"; this._pendingUser = text;
    this.answerQueue = []; this.answerParts = []; this.llmDone = false; this.answerSpeaking = false;
    this.io.setTimer("llm_timeout", this.cfg.LLM_TIMEOUT_MS, () => {
      this._log("llm_timeout"); if (this.openTurn) this.openTurn.llm_timeout = true;
      this.llm?.abort(); this.llm = null; this.state = "ANSWERING";
      this._speak(this.cfg.FIXED.llmFail, { track: false, onEnd: () => this._graceThenResume() });
    });
    this.llm = this.io.llmAnswer(
      { context: this.slide.context, lastTwo: this.spokenLog.join(" "), history: this.history.slice(-6), user: text },
      {
        onFirstToken: () => { this.io.clearTimer("llm_timeout"); if (this.openTurn) this.openTurn.t_llm_first_token = this.io.now(); },
        onSentence: (s) => { this.answerQueue.push(s); if (!this.answerSpeaking) this._pumpAnswer(); },
        onDone: () => { this.llmDone = true; if (!this.answerSpeaking && !this.answerQueue.length) this._finishAnswer(text); },
        onError: () => { this.io.clearTimer("llm_timeout"); this._log("llm_error"); this.state = "ANSWERING"; this._speak(this.cfg.FIXED.llmFail, { track: false, onEnd: () => this._graceThenResume() }); },
      },
    );
  }

  _pumpAnswer() {
    if (!this.answerQueue.length) return;
    this.state = "ANSWERING"; this.answerSpeaking = true;
    const s = this.answerQueue.shift();
    this._speak(s, {
      track: false,
      onEnd: () => {
        this.answerParts.push(s); this.answerSpeaking = false;
        if (this.answerQueue.length) this._pumpAnswer();
        else if (this.llmDone) this._finishAnswer(this._pendingUser);
      },
    });
  }

  _finishAnswer(user) {
    const parts = this.answerParts; this.llm = null;
    if (!parts.length) return this._graceThenResume();
    const text = parts.join(" ");
    this.lastSpoken = { text, parts: [...parts] };
    this.history.push({ role: "user", text: user }, { role: "assistant", text });
    this._graceThenResume();
  }
}
