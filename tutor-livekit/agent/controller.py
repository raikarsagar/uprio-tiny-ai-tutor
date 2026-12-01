"""Lesson state machine (plan/00-overview.md section 5). Port of tutor-browser/public/js/controller.js.

Pure: no sockets, audio, or real timers. Every side effect goes through the injected `io`:
    io.now() -> ms                     io.set_timer(name, ms, fn)         io.clear_timer(name)
    io.speak(text, cache_key=, on_start=fn(dict), on_end=fn()) -> handle with .stop()
    io.stop_audio()
    io.llm_answer(req, on_first_token=, on_sentence=, on_done=, on_error=) -> handle with .abort()
    io.deck_show(i, reveal_all=False, reveal=()) / io.deck_reveal(id)
    io.nod_arm() / io.nod_disarm()
    io.log(event, **data) / io.metric(record)
"""
import re

from .echo import is_echo
from .intents import normalize

FILLER_WORD = re.compile(r"^(um+|uh+|hmm+|erm+|ah+|wait|so|like|well|i|think)$")
TIMER_NAMES = ("silence", "pause_guard", "trail", "llm_timeout")


class TutorController:
    def __init__(self, lesson: dict, router, io, cfg):
        self.lesson, self.router, self.io, self.cfg = lesson, router, io, cfg
        self.state = "IDLE"
        self.slide_i, self.step_i = 0, 0  # the cursor
        self.slide_cursor: dict[int, int] = {}  # where each slide was left, so it resumes there after "go back" + yes
        self.revealed = [set() for _ in lesson["slides"]]
        self.last_spoken: dict | None = None  # {"text", "parts"}: the last COMPLETE thing the tutor said
        self.spoken_log: list[str] = []
        self.history: list[dict] = []
        self.tok = 0  # speech token: a stale callback (from a stopped speech) is ignored
        self.handle = None
        self.speaking = False
        self.cur_text, self.prev_text, self.speak_ended_at = "", "", float("-inf")
        self.hand_raised = self.grace_resume = self.trailing = self.revisit = self.hint_given = False
        self.pending_text = ""
        self.llm = None
        self.answer_queue: list[str] = []
        self.answer_parts: list[str] = []
        self.llm_done = self.answer_speaking = False
        self.open_turn: dict | None = None
        self.turn_n = 0
        self.stats = {"nodUnarmed": 0, "echoDropped": 0, "bargeIns": 0}
        self.last_barge = False
        self.deck_slide = 0
        self.return_to: int | None = None  # furthest slide left by a go-back
        self.pending_user = ""

    # ---------- helpers ----------
    @property
    def slide(self) -> dict:
        return self.lesson["slides"][self.slide_i]

    @property
    def step(self) -> dict | None:
        steps = self.slide["steps"]
        return steps[self.step_i] if self.step_i < len(steps) else None

    def _clear_timers(self):
        for n in TIMER_NAMES:
            self.io.clear_timer(n)

    def _log(self, event: str, **d):
        self.io.log(event, state=self.state, **d)

    def _reveal(self, el_id):
        if not el_id:
            return
        self.revealed[self.slide_i].add(el_id)
        self.io.deck_reveal(el_id)

    def _close_turn(self, t):
        rec = self.open_turn
        if not rec:
            return
        self.open_turn = None
        now = self.io.now()
        rec["t_tts_first_audio"] = (t or {}).get("t_tts_first_audio", now)
        rec["t_playback_start"] = (t or {}).get("t_playback_start", now)
        rec["latency_ms"] = round(rec["t_playback_start"] - rec["t_speech_end"])
        self.io.metric(rec)

    def _open_turn(self, kind: str, transcript: str, meta: dict | None = None):
        meta, now = meta or {}, self.io.now()
        self.turn_n += 1
        self.open_turn = {
            "turn": self.turn_n, "kind": kind, "transcript": transcript,
            "t_speech_end": meta.get("t_speech_end", now), "speech_end_src": meta.get("src", "controller"),
            "t_turn_committed": now, "t_llm_first_token": None, "barge_in": self.last_barge,
            "echo_dropped": self.stats["echoDropped"], "llm_timeout": False, **(meta.get("extra") or {}),
        }
        self.last_barge = False

    def _speak(self, text: str, reveal=None, cache_key=None, track: bool = True, on_end=None):
        self.tok += 1
        tok = self.tok
        self.cur_text, self.speaking = text, True

        def started(t=None):
            if tok != self.tok:
                return
            self._reveal(reveal)
            self._close_turn(t)

        def ended():
            if tok != self.tok:
                return
            self.handle, self.speaking = None, False
            self.speak_ended_at, self.prev_text = self.io.now(), text
            self.spoken_log = (self.spoken_log + [text])[-2:]
            if track:
                self.last_spoken = {"text": text, "parts": [text]}
            if on_end:
                on_end()

        self.handle = self.io.speak(text, cache_key=cache_key or text, on_start=started, on_end=ended)

    def _speak_parts(self, parts: list[str], on_end):
        def nxt(i):
            if i >= len(parts):
                on_end()
            else:
                self._speak(parts[i], track=False, on_end=lambda: nxt(i + 1))
        nxt(0)

    def _stop_everything(self):
        self.tok += 1  # invalidate pending speech callbacks
        if self.handle:
            self.handle.stop()
        self.handle = None
        if self.speaking:
            self.io.stop_audio()
        self.speaking = False
        if self.llm:
            self.llm.abort()
        self.llm = None
        self.answer_queue, self.answer_parts, self.llm_done, self.answer_speaking = [], [], False, False
        self._clear_timers()
        self.trailing, self.pending_text = False, ""
        self.io.nod_disarm()

    # ---------- lesson flow ----------
    def start(self):
        self.state = "PRESENTING"
        self.io.deck_show(0)
        self._run_step()

    def _run_step(self):
        st = self.step
        if not st:
            return self._advance_slide()
        self.state, self.grace_resume, self.hand_raised = "PRESENTING", False, False

        def after():
            if st["type"] == "line":
                self.step_i += 1
                self._run_step()
            elif st["type"] == "question":
                self.state, self.hint_given = "AWAITING_ANSWER", False
                self._arm_silence()
            else:
                self.state = "AWAITING_YESNO"
                self.io.nod_arm()
                self._log("nod_armed")
                self._arm_silence()

        self._speak(st["say"], reveal=st.get("reveal"), on_end=after)

    def _arm_silence(self):
        if self.trailing:
            return
        io, st, c = self.io, self.step, self.cfg
        io.clear_timer("silence")
        if self.state == "AWAITING_YESNO":
            ms = max(st["silenceMs"], c.CHECKIN_REVISIT_MS) if self.revisit else st["silenceMs"]
            io.set_timer("silence", ms, lambda: self._resolve_checkin("onSilence", "silence"))
        elif self.state == "AWAITING_ANSWER":
            if self.hint_given:
                io.set_timer("silence", c.SILENCE_AFTER_HINT_MS, lambda: self._resolve_answer("giveup", "silence"))
            else:
                io.set_timer("silence", st["silenceMs"], self._give_hint)
        elif self.state == "LISTENING":
            if self.grace_resume:
                io.set_timer("silence", c.RESUME_DELAY_MS, self._resume)
            else:
                io.set_timer("silence", c.LISTEN_TIMEOUT_MS,
                             lambda: self._speak(c.FIXED["noWorries"], track=False, on_end=self._resume))

    def _pause_silence(self):
        self.io.clear_timer("silence")
        self.io.clear_timer("pause_guard")
        self.io.set_timer("pause_guard", self.cfg.PAUSE_GUARD_MS, self._arm_silence)

    def _resume(self):
        """Re-enter the lesson at the cursor: the interrupted line is re-spoken, an asked question is re-asked."""
        self._clear_timers()
        if self.slide_i != self.deck_slide:
            self._show_slide()
        self._log("resume", slide=self.slide_i, step=self.step_i)
        self._run_step()

    def _show_slide(self):
        self.deck_slide = self.slide_i
        self.io.deck_show(self.slide_i, reveal=sorted(self.revealed[self.slide_i]))

    def _grace_then_resume(self):
        self.state, self.grace_resume, self.hand_raised = "LISTENING", True, False
        self._arm_silence()

    def _advance_slide(self):
        nxt = self.slide_i + 1
        if nxt >= len(self.lesson["slides"]):
            return self._end()
        # walking forward after jumping back several slides: recap the slides already taught instead of re-teaching them
        if self.return_to is not None and nxt < self.return_to:
            return self._recap_slide(nxt)
        if self.return_to is not None and nxt >= self.return_to:
            self.return_to = None
        self.slide_i = nxt
        self.step_i = self.slide_cursor.get(nxt, 0)
        self._show_slide()
        self._run_step()

    def _recap_slide(self, i: int):
        """Show slide i fully revealed, say its recap, then ask its check-in."""
        self.slide_i = i
        self.step_i = len(self.slide["steps"]) - 1
        for s in self.slide["steps"]:
            if s.get("reveal"):
                self.revealed[i].add(s["reveal"])
            if s.get("revealAfter"):
                self.revealed[i].add(s["revealAfter"])
        self.deck_slide = i
        self.io.deck_show(i, reveal_all=True)
        self.state = "PRESENTING"
        self._speak(self.slide["recap"], on_end=self._run_step)

    def _end(self):
        self._clear_timers()
        self.io.nod_disarm()
        self.state = "ENDED"
        self._log("lesson_end")

    def _apply_then(self, then: str):
        if then == "next":
            self._advance_slide()
        elif then == "end":
            self._end()
        else:  # "listen"
            self.state, self.grace_resume, self.hand_raised = "LISTENING", False, False
            self._arm_silence()

    def _resolve_checkin(self, which: str, by: str):
        if self.state != "AWAITING_YESNO":
            return
        out = self.step[which]
        self._clear_timers()
        self.io.nod_disarm()
        self.revisit = False
        self._log("nod_window", fired=(by == "nod"), resolved_by=by)
        self.state = "PRESENTING"
        self._speak(out["say"], on_end=lambda: self._apply_then(out["then"]))

    def _give_hint(self):
        self.hint_given = True
        self._speak(self.step["hint"], on_end=self._arm_silence)

    def _resolve_answer(self, kind: str, by: str):
        if self.state != "AWAITING_ANSWER":
            return
        st = self.step
        self._clear_timers()
        say = {"correct": st["onCorrect"], "wrong": st["onWrong"]}.get(kind, st["onGiveUp"])
        self._log("answer", kind=kind, by=by)
        self.state = "PRESENTING"

        def after():
            self.step_i += 1
            self._run_step()

        self._speak(say, reveal=st.get("revealAfter"), on_end=after)

    # ---------- inputs ----------
    def on_interim(self, text: str):
        """Interim STT text. Barge-in only on real, non-echo words; SpeechStarted alone never gets here."""
        if self.state in ("IDLE", "ENDED", "PAUSED"):
            return
        words = [w for w in normalize(text).split(" ") if w]
        if self._tutor_audible():
            e = is_echo(text, [self.cur_text, self.prev_text], self.cfg)
            if e["echo"]:
                self.stats["echoDropped"] += 1
                self._log("echo_dropped", text=text, run=e["run"], ratio=round(e["ratio"], 2))
                return
            if self.speaking and len(words) >= self.cfg.BARGE_MIN_WORDS:
                self._barge_in(text)
        if any(not FILLER_WORD.match(w) for w in words):
            self._pause_silence()

    def on_speech_started(self):
        """VAD says the student started talking. Never a barge-in (it fires on the tutor's own voice too), but during the
        short pause after an answer, when the tutor is silent, it holds the resume so a quick "say that again" lands."""
        quiet = not self.speaking and self.io.now() - self.speak_ended_at > self.cfg.SPEECH_START_ECHO_MS
        if self.state == "LISTENING" and self.grace_resume and quiet:
            self._log("resume_held")
            self._pause_silence()

    def _tutor_audible(self) -> bool:
        return self.speaking or self.io.now() - self.speak_ended_at < self.cfg.ECHO_WINDOW_MS

    def _barge_in(self, text: str):
        self.stats["bargeIns"] += 1
        self.last_barge = True
        # cut into the check-in or quiz line itself: the reply is an answer to it, not a new question
        st = self.step
        self.barged_ask = st["type"] if (self.state == "PRESENTING" and self.speaking and st and st["type"] in ("checkin", "question") and self.cur_text == st["say"]) else None
        self._log("barge_in", text=text)
        was_thinking = self.state in ("THINKING", "ANSWERING")
        self._stop_everything()
        if was_thinking:
            self._log("llm_cancelled")
        self.state, self.hand_raised, self.grace_resume = "LISTENING", False, False
        self._arm_silence()

    def on_final_turn(self, text: str, meta: dict | None = None):
        """A committed utterance. meta: {t_speech_end, src}."""
        meta = meta or {}
        if self.state in ("IDLE", "ENDED", "PAUSED"):
            return
        if self._tutor_audible() and is_echo(text, [self.cur_text, self.prev_text], self.cfg)["echo"]:
            self.stats["echoDropped"] += 1
            self._log("echo_dropped", text=text, final=True)
            return
        self._clear_timers()
        full = f"{self.pending_text} {text}" if self.pending_text else text
        self.trailing, self.pending_text = False, ""
        if self.speaking and len(normalize(full).split(" ")) >= self.cfg.BARGE_MIN_WORDS:
            self._barge_in(full)

        route_state = self.state
        if self.state == "LISTENING" and getattr(self, "barged_ask", None):
            route_state = "AWAITING_YESNO" if self.barged_ask == "checkin" else "AWAITING_ANSWER"
        self.barged_ask = None
        intent = self.router.route(full, route_state, self.step)["intent"]
        if route_state != self.state and intent in ("yes", "no", "answer_correct", "answer_wrong", "answer_giveup"):
            self.state = route_state
        self._log("turn", text=full, intent=intent)
        if intent in ("filler_only", "empty", "unknown"):
            return self._arm_silence()
        if intent == "trailing":
            return self._trail_off(full)
        kinds = {"repeat": "repeat", "go_back": "go_back", "next": "yesno", "yes": "yesno", "no": "yesno",
                 "answer_correct": "answer", "answer_wrong": "answer", "answer_giveup": "answer"}
        self._open_turn(kinds.get(intent, "ask"), full, meta)
        if intent == "repeat":
            return self._do_repeat()
        if intent == "go_back":
            return self._do_go_back(full)
        if intent == "next":
            return self._do_next()
        if intent == "yes":
            return self._resolve_checkin("onYes", "voice")
        if intent == "no":
            return self._resolve_checkin("onNo", "voice")
        if intent == "answer_correct":
            return self._resolve_answer("correct", "voice")
        if intent == "answer_wrong":
            return self._resolve_answer("wrong", "voice")
        if intent == "answer_giveup":
            return self._resolve_answer("giveup", "voice")
        return self._do_ask(full)

    def _trail_off(self, text: str):
        """'umm, wait, I think...': do not commit. Wait for more, then prompt gently. Never call the LLM."""
        self.trailing, self.pending_text = True, text

        def expire():
            self.trailing, self.pending_text = False, ""
            self.state, self.grace_resume = "LISTENING", False
            self._speak(self.cfg.FIXED["takeYourTime"], track=False, on_end=self._arm_silence)

        self.io.set_timer("trail", self.cfg.TRAIL_GRACE_MS, expire)

    def on_gesture(self, kind: str, meta: dict | None = None):
        meta = meta or {}
        if self.state == "PAUSED":
            return
        if kind in ("nod", "nod_unarmed"):
            if kind == "nod" and self.state == "AWAITING_YESNO":
                self._open_turn("yesno", "[nod]", {"t_speech_end": meta.get("t"), "src": "gesture"} if meta.get("t") is not None else {"src": "gesture"})
                return self._resolve_checkin("onYes", "nod")
            self.stats["nodUnarmed"] += 1
            self._log("nod_unarmed", count=self.stats["nodUnarmed"])
            return
        if kind != "hand_raise":
            return
        if self.state in ("IDLE", "ENDED", "THINKING"):
            return
        if self.state == "LISTENING" and self.hand_raised:
            return  # the student already has the turn
        self._log("hand_raise")
        self._open_turn("hand", "[hand]", {"t_speech_end": meta.get("t"), "src": "gesture"} if meta.get("t") is not None else {"src": "gesture"})
        self._stop_everything()
        self.state, self.hand_raised, self.grace_resume = "LISTENING", True, False
        self._speak(self.cfg.FIXED["yesGoAhead"], track=False, on_end=self._arm_silence)

    def pause(self):
        """Student-pressed pause: silence the tutor and ignore speech and gestures until resumed."""
        if self.state in ("IDLE", "ENDED", "PAUSED"):
            return
        self._log("pause")
        self._stop_everything()
        self.open_turn = None
        self.state = "PAUSED"

    def unpause(self):
        if self.state != "PAUSED":
            return
        self._log("unpause")
        self._resume()

    # ---------- intents ----------
    def _do_repeat(self):
        ls = self.last_spoken
        if not ls:
            return self._grace_then_resume()
        from_await = self.state in ("AWAITING_YESNO", "AWAITING_ANSWER")
        stay_await = from_await and ls["text"] == self.step["say"]
        self._speak_parts(ls["parts"], lambda: self._arm_silence() if stay_await else self._grace_then_resume())

    def _do_go_back(self, text: str = ""):
        """'go back', 'go back to the first slide', 'slide two', 'the last slide'.
        'The last slide' right after a go-back means the slide the student came from, not the one before this."""
        self._stop_everything()
        here = self.slide_i
        t = self.router.slide_target(text) if hasattr(self.router, "slide_target") else {"previous": True}
        to = here - 1
        if "to" in t:
            to = min(t["to"], len(self.lesson["slides"]) - 1)
        elif t.get("last") and self.return_to is not None and self.return_to > here:
            to = self.return_to
        if to < 0 or to == here:
            line = self.cfg.FIXED["firstSlide"] if here == 0 and to <= 0 else self.cfg.FIXED["sameSlide"]
            return self._speak(line, track=False, on_end=self._resume)
        self.slide_cursor[here] = self.step_i
        if to > here:  # back to where they were: resume there at the saved line
            if self.return_to is not None and to >= self.return_to:
                self.return_to = None
            self.revisit = False
            self.slide_i, self.step_i = to, self.slide_cursor.get(to, 0)
            self._show_slide()
            return self._run_step()
        self.return_to = max(self.return_to if self.return_to is not None else -1, here)
        self.revisit = True
        self._recap_slide(to)

    def _do_next(self):
        """'next slide' / 'move on': jump to the check-in and treat it as a yes."""
        self._stop_everything()
        self.step_i = len(self.slide["steps"]) - 1
        self.state = "AWAITING_YESNO"
        self._resolve_checkin("onYes", "voice")

    def _do_ask(self, text: str):
        self.state, self.pending_user = "THINKING", text
        self.answer_queue, self.answer_parts, self.llm_done, self.answer_speaking = [], [], False, False

        def timeout():
            self._log("llm_timeout")
            if self.open_turn:
                self.open_turn["llm_timeout"] = True
            if self.llm:
                self.llm.abort()
            self.llm, self.state = None, "ANSWERING"
            self._speak(self.cfg.FIXED["llmFail"], track=False, on_end=self._grace_then_resume)

        self.io.set_timer("llm_timeout", self.cfg.LLM_TIMEOUT_MS, timeout)

        def first_token():
            self.io.clear_timer("llm_timeout")
            if self.open_turn:
                self.open_turn["t_llm_first_token"] = self.io.now()

        def sentence(s):
            self.answer_queue.append(s)
            if not self.answer_speaking:
                self._pump_answer()

        def done(_full=None):
            self.llm_done = True
            if not self.answer_speaking and not self.answer_queue:
                self._finish_answer(text)

        def error(*_):
            self.io.clear_timer("llm_timeout")
            self._log("llm_error")
            self.state = "ANSWERING"
            self._speak(self.cfg.FIXED["llmFail"], track=False, on_end=self._grace_then_resume)

        self.llm = self.io.llm_answer(
            {"context": self.slide["context"], "last_two": " ".join(self.spoken_log), "history": self.history[-6:], "user": text},
            on_first_token=first_token, on_sentence=sentence, on_done=done, on_error=error)

    def _pump_answer(self):
        if not self.answer_queue:
            return
        self.state, self.answer_speaking = "ANSWERING", True
        s = self.answer_queue.pop(0)

        def after():
            self.answer_parts.append(s)
            self.answer_speaking = False
            if self.answer_queue:
                self._pump_answer()
            elif self.llm_done:
                self._finish_answer(self.pending_user)

        self._speak(s, track=False, on_end=after)

    def _finish_answer(self, user: str):
        parts, self.llm = self.answer_parts, None
        if not parts:
            return self._grace_then_resume()
        text = " ".join(parts)
        self.last_spoken = {"text": text, "parts": list(parts)}
        self.history += [{"role": "user", "text": user}, {"role": "assistant", "text": text}]
        self._grace_then_resume()
