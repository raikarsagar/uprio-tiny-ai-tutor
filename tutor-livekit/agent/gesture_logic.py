"""Pure gesture detectors (plan/00-overview.md section 9). Port of gesture-logic.js: numbers in, events out."""
from statistics import median

from .config import CFG


class FrameGate:
    """Decides which camera frames to process to hold a target rate. Schedules by due time, not by the gap since the
    last frame: a gap rule with a 15 fps camera and a 12 fps target keeps only every second frame (7.5 fps)."""

    def __init__(self, fps: float):
        self.set_fps(fps)
        self.due = float("-inf")

    def set_fps(self, fps: float):
        self.period = 1000 / fps

    def ready(self, now: float) -> bool:
        if now < self.due - 1:
            return False
        self.due = now + self.period if now - self.due > self.period else self.due + self.period  # restart after a stall
        return True


class HandRaiseDetector:
    def __init__(self, cfg=CFG):
        self.cfg, self.buf, self.armed = cfg, [], True
        self.run_start, self.last_onset = None, None

    def push(self, t: float, wrists: list[dict], nose: dict | None):
        c = self.cfg
        raised = nose is not None and any(w.get("visibility", 1) >= 0.5 and w["y"] < nose["y"] - c.HAND_Y_MARGIN for w in wrists)
        self.buf.append((t, raised))
        if not raised:
            self.run_start = None
        elif self.run_start is None:
            self.run_start = t  # when the current raised stretch began
        keep = max(c.HAND_HOLD_MS, c.HAND_DOWN_MS) + 200
        while self.buf and t - self.buf[0][0] > keep:
            self.buf.pop(0)

        def win(ms):
            return [f for f in self.buf if t - f[0] <= ms]

        def span_ok(w, ms):
            return len(w) >= 3 and t - w[0][0] >= ms * 0.8

        if self.armed:
            w = win(c.HAND_HOLD_MS)
            if span_ok(w, c.HAND_HOLD_MS) and sum(1 for f in w if f[1]) / len(w) >= 0.7:
                self.armed = False  # rising edge only: a hand that stays up fires once
                self.last_onset = self.run_start
                return "hand_raise"
        else:
            w = win(c.HAND_DOWN_MS)
            if span_ok(w, c.HAND_DOWN_MS) and sum(1 for f in w if not f[1]) / len(w) >= 0.7:
                self.armed = True
        return None


class NodDetector:
    def __init__(self, cfg=CFG):
        self.cfg = cfg
        self.ring, self.recent, self.baseline = [], [], None
        self.armed, self.last_fire, self.unarmed_count, self.last_delta = False, float("-inf"), 0, 0.0
        self.last_onset = self._onset = None

    def arm(self):
        if self.recent:
            self.baseline = median(p for _, p in self.recent)
        self.armed = True

    def disarm(self):
        self.armed = False

    def push(self, t: float, pitch: float, yaw: float, face_present: bool = True):
        """Returns "nod" (armed), "nod_unarmed" (detected while not armed; counted) or None."""
        c = self.cfg
        self.recent.append((t, pitch))
        while self.recent and t - self.recent[0][0] > c.NOD_BASELINE_MS:
            self.recent.pop(0)
        if self.baseline is None:
            self.baseline = pitch
        delta = pitch - self.baseline if face_present else self.last_delta
        # the baseline follows slow drift only; during a quick move it must stay put or the nod would cancel itself
        if face_present and abs(delta) < c.NOD_DOWN * 0.5:
            self.baseline += c.NOD_BASELINE_ALPHA * (pitch - self.baseline)
        self.last_delta = delta
        self.ring.append({"t": t, "d": delta, "yaw": yaw, "present": face_present})
        while self.ring and t - self.ring[0]["t"] > c.NOD_WINDOW_MS:
            self.ring.pop(0)
        if t - self.last_fire < c.NOD_REFRACTORY_MS or not self._detect():
            return None
        self.last_fire, self.ring = t, []
        self.last_onset = self._onset
        if self.armed:
            return "nod"
        self.unarmed_count += 1
        return "nod_unarmed"

    def _detect(self) -> bool:
        c, r = self.cfg, self.ring
        lo = c.NOD_DOWN * c.NOD_RETURN_RATIO
        if len(r) < 4 or sum(1 for f in r if f["present"]) / len(r) < 0.8:
            return False
        peak = 0
        for i in range(1, len(r)):
            if r[i]["d"] > r[peak]["d"]:
                peak = i
        if r[peak]["d"] < c.NOD_DOWN or peak == len(r) - 1:
            return False
        start = peak
        while start > 0 and r[start - 1]["d"] >= lo:
            start -= 1
        if start == 0 and r[0]["d"] >= lo:
            return False  # the window began mid-motion: not a clean down-and-back
        end = peak + 1
        while end < len(r) and r[end]["d"] > lo:
            end += 1
        if end >= len(r):
            return False  # has not returned yet
        dur = r[end]["t"] - r[start]["t"]
        if dur < c.NOD_MIN_MS or dur > c.NOD_MAX_MS:
            return False
        if not all(abs(r[i]["yaw"] - r[start]["yaw"]) < c.NOD_MAX_YAW for i in range(start, end + 1)):
            return False
        self._onset = r[start]["t"]  # when the head started down: onset-to-detect is the recognition delay
        return True
