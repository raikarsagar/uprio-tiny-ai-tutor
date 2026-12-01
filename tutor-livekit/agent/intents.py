"""Rule-based intent routing (plan/00-overview.md section 4). Port of tutor-browser/public/js/intents.js."""
import re


def normalize(t: str) -> str:
    t = re.sub(r"[^a-z0-9'\s]", " ", str(t).lower())
    return re.sub(r"\s+", " ", t).strip()


class Router:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        r = lambda k: re.compile(cfg[k], re.I)
        self.filler, self.repeat, self.go_back, self.next = r("filler_only"), r("repeat"), r("go_back"), r("next")
        self.yes, self.no, self.giveup = r("yes"), r("no"), r("giveup")
        self.trail_end, self.trail_raw, self.qword, self.number = r("trailing_end"), r("trailing_raw"), r("question_words"), r("number")
        self.slide_first, self.slide_number, self.slide_last = r("slide_first"), r("slide_number"), r("slide_last")

    def _in_state(self, key: str, state: str) -> bool:
        return state in self.cfg["states"][key]

    def is_trailing(self, raw: str) -> bool:
        return bool(self.trail_raw.search(raw) or self.trail_end.search(normalize(raw)))

    NUM = {"one": 1, "two": 2, "three": 3, "1": 1, "2": 2, "3": 3}

    def slide_target(self, raw: str) -> dict:
        """Which slide a go-back asks for: {"to": index} | {"last": True} (ambiguous) | {"previous": True}."""
        n = normalize(raw)
        if self.slide_first.search(n):
            return {"to": 0}
        m = self.slide_number.search(n)
        if m:
            return {"to": self.NUM[m[1]] - 1}
        if self.slide_last.search(n):
            return {"last": True}
        return {"previous": True}

    def route(self, raw: str, state: str, step: dict | None = None) -> dict:
        n = normalize(raw)
        if not n:
            return {"intent": "empty"}
        if self.filler.search(n):
            return {"intent": "filler_only"}
        if self.repeat.search(n):
            return {"intent": "repeat"}
        if self.go_back.search(n):
            return {"intent": "go_back"}
        if self._in_state("next", state) and self.next.search(n):
            return {"intent": "next"}
        if state == "AWAITING_YESNO":
            # "No. Wait. I think..." trails off: a hesitation, not an answer, unless the yes/no phrase ends it ("I think so")
            def ends_with(rx):
                ms = list(rx.finditer(n))
                return bool(ms) and ms[-1].end() == len(n)

            if self.is_trailing(raw) and not ends_with(self.yes) and not ends_with(self.no):
                return {"intent": "trailing"}
            if self.no.search(n):  # "no, not yet" must not read as yes
                return {"intent": "no"}
            if self.yes.search(n):
                return {"intent": "yes"}
        if state == "AWAITING_ANSWER":
            acc = re.compile(step["accept"], re.I) if step and step.get("accept") else None
            if acc and acc.search(n):
                return {"intent": "answer_correct"}
            if self.giveup.search(n):
                return {"intent": "answer_giveup"}
        if self.is_trailing(raw):
            return {"intent": "trailing"}
        if state == "AWAITING_ANSWER" and self.number.search(n):
            return {"intent": "answer_wrong"}
        if len(n.split(" ")) >= 2 or self.qword.search(n):
            return {"intent": "ask"}
        return {"intent": "unknown"}
