"""Fake io with a virtual clock. Speech lasts 50 ms per character. Mirrors tutor-browser/test/helpers.js."""
import json
import pathlib

from agent.config import CFG
from agent.controller import TutorController
from agent.intents import Router

ROOT = pathlib.Path(__file__).resolve().parents[2]


def read_json(rel):
    return json.loads((ROOT / rel).read_text())


LESSON = read_json("web/deck/lesson.json")
ROUTER = Router(read_json("shared/intents.json"))


class Handle:
    def __init__(self, stop=None, abort=None):
        self._stop, self._abort = stop, abort

    def stop(self):
        self._stop()

    def abort(self):
        self._abort()


class Harness:
    def __init__(self, llm_answer=("Because four times twenty-five is one hundred.", "So we do the same to the top.")):
        self.now_ms, self.timers, self.seq = 0.0, {}, 0
        self.events, self.spoken, self.stopped = [], [], 0
        self.llm_calls, self.revealed, self.shows, self.metrics = [], [], [], []
        self.nod_armed, self.active = False, None
        self.llm_answer_text = list(llm_answer)
        self.ctl = TutorController(LESSON, ROUTER, self, CFG)

    # ---- io ----
    def now(self):
        return self.now_ms

    def set_timer(self, name, ms, fn):
        self.seq += 1
        self.timers[name] = (self.now_ms + ms, self.seq, fn)

    def clear_timer(self, name):
        self.timers.pop(name, None)

    def speak(self, text, cache_key=None, on_start=None, on_end=None):
        rec = {"text": text, "t": self.now_ms}
        self.spoken.append(rec)
        key = f"speech:{self.seq}"
        self.seq += 1
        if on_start:
            on_start({"t_tts_first_audio": self.now_ms, "t_playback_start": self.now_ms})

        def finish():
            self.active = None
            on_end()

        self.timers[key] = (self.now_ms + len(text) * 50, self.seq, finish)
        self.active = {"rec": rec, "key": key}

        def stop():
            self.timers.pop(key, None)
            self.active = None
        return Handle(stop=stop)

    def stop_audio(self):
        self.stopped += 1

    def llm_answer(self, req, on_first_token=None, on_sentence=None, on_done=None, on_error=None):
        self.llm_calls.append(req)
        keys = []

        def at(ms, fn):
            self.seq += 1
            k = f"llm:{self.seq}"
            keys.append(k)
            self.timers[k] = (self.now_ms + ms, self.seq, fn)

        at(300, lambda: on_first_token())
        for i, s in enumerate(self.llm_answer_text):
            at(400 + i * 100, lambda s=s: on_sentence(s))
        at(400 + len(self.llm_answer_text) * 100, lambda: on_done(" ".join(self.llm_answer_text)))
        return Handle(abort=lambda: [self.timers.pop(k, None) for k in keys])

    def deck_show(self, i, reveal_all=False, reveal=()):
        self.shows.append({"i": i, "reveal_all": reveal_all, "reveal": list(reveal)})

    def deck_reveal(self, el_id):
        self.revealed.append(el_id)

    def nod_arm(self):
        self.nod_armed = True

    def nod_disarm(self):
        self.nod_armed = False

    def log(self, event, **d):
        self.events.append({"e": event, **d})

    def metric(self, rec):
        self.metrics.append(rec)

    # ---- test helpers ----
    def advance(self, ms):
        end = self.now_ms + ms
        while True:
            due = [(t[0], t[1], k) for k, t in self.timers.items() if t[0] <= end]
            if not due:
                break
            at, _, k = min(due)
            _, _, fn = self.timers.pop(k)
            self.now_ms = max(self.now_ms, at)
            fn()
        self.now_ms = end

    def run_until(self, pred, max_ms=600000, step=50):
        t = 0
        while t < max_ms:
            if pred():
                return True
            self.advance(step)
            t += step
        return pred()

    def speaking_now(self):
        return self.active["rec"]["text"] if self.active else None

    def count(self, event):
        return sum(1 for e in self.events if e["e"] == event)

    def texts(self):
        return [s["text"] for s in self.spoken]

    def play_to(self, text):
        for _ in range(20000):
            if self.speaking_now() == text:
                return True
            if self.ctl.state == "AWAITING_YESNO":
                self.ctl.on_final_turn("yes")
            elif self.ctl.state == "AWAITING_ANSWER":
                self.ctl.on_final_turn("forty")
            self.advance(50)
        return False
