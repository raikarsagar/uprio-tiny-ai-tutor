import json
import math

import pytest

from agent.config import CFG
from agent.echo import is_echo, to_words
from agent.gesture_logic import HandRaiseDetector, NodDetector
from .helpers import ROUTER, read_json

LINE = "What do we multiply four by to get one hundred? Twenty-five, because four times twenty-five is one hundred."


# ---------- intents: the same shared cases the JS tests use ----------
CASES = read_json("shared/intent_cases.json")


def test_intent_cases_shared_with_js():
    assert len(CASES) >= 40
    fails = []
    for c in CASES:
        step = {"accept": c["accept"], "acceptFlags": c.get("acceptFlags")} if c.get("accept") else None
        got = ROUTER.route(c["text"], c["state"], step)["intent"]
        if got != c["expect"]:
            fails.append(f'"{c["text"]}" [{c["state"]}] expected {c["expect"]}, got {got}')
    assert fails == []


def test_no_not_yet_is_no():
    assert ROUTER.route("No, not yet.", "AWAITING_YESNO")["intent"] == "no"


def test_yes_only_while_pending():
    assert ROUTER.route("yes", "PRESENTING")["intent"] != "yes"


# ---------- echo ----------
def test_digits_to_words():
    assert to_words("75%") == ["seventy", "five", "percent"]
    assert to_words("37.5") == ["thirty", "seven", "point", "five"]
    assert to_words("Twenty-five") == ["twenty", "five"]


def test_must_not_drop_real_question():
    assert is_echo("Wait, why do we multiply by 25?", [LINE, ""])["echo"] is False
    assert is_echo("wait why do we", [LINE])["echo"] is False


def test_must_drop_tutor_fragment():
    assert is_echo("four times 25 is one hundred", [LINE])["echo"] is True
    assert is_echo("shall we move on", ["Got it? Shall we move on to the next trick?"])["echo"] is True


# ---------- gestures (same sequences as gesture-logic.test.js) ----------
DT = 1000 / 12


def run_nod(det, frames):
    ev = []
    for i, f in enumerate(frames):
        r = det.push(i * DT, f[0], f[1])
        if r:
            ev.append(r)
    return ev


def still(n, pitch=0.1, yaw=0.0):
    return [(pitch, yaw)] * n


def nod_frames(amp=0.06, ms=500):
    return [(0.1 + amp * math.sin(math.pi * i * DT / ms), 0.0) for i in range(round(ms / DT) + 1)]


def armed_detector(base=0.1):
    d = NodDetector()
    run_nod(d, still(30, base))
    d.arm()
    return d


def test_clean_nod_fires_when_armed():
    assert run_nod(armed_detector(), nod_frames() + still(6)) == ["nod"]


def test_unarmed_nod_is_counted():
    d = NodDetector()
    assert run_nod(d, still(30) + nod_frames() + still(6)) == ["nod_unarmed"]
    assert d.unarmed_count == 1


def test_slow_lookdown_does_not_fire():
    assert run_nod(armed_detector(), nod_frames(0.06, 2000) + still(8)) == []


def test_head_turn_does_not_fire():
    turn = [(p, 0.3 * i / len(nod_frames())) for i, (p, _) in enumerate(nod_frames())]
    assert run_nod(armed_detector(), turn + still(6)) == []


def test_tiny_and_gentle_amplitudes():
    assert run_nod(armed_detector(), nod_frames(0.012) + still(6)) == []
    assert run_nod(armed_detector(), nod_frames(0.03, 700) + still(6)) == ["nod"]
    assert run_nod(armed_detector(), nod_frames(0.035, 1100) + still(6)) == ["nod"]


def test_refractory_and_distance_offset():
    assert len(run_nod(armed_detector(), nod_frames() + nod_frames() + still(6))) == 1
    far = [(p + 0.15, y) for p, y in nod_frames(0.06)]
    assert run_nod(armed_detector(0.25), far + still(6, 0.25)) == ["nod"]


@pytest.mark.parametrize("fps", [12, 5])
def test_jitter_alone_never_fires(fps):
    seed = 7

    def rnd():
        nonlocal seed
        seed = (seed * 16807) % 2147483647
        return (seed / 2147483647 - 0.5) * 0.016

    d = NodDetector()
    d.arm()
    fired = sum(1 for i in range(fps * 20) if d.push(i * 1000 / fps, 0.1 + rnd(), rnd()))
    assert fired == 0


def hand(up, n):
    return [{"nose": {"y": 0.5}, "wrists": [{"y": 0.3 if up else 0.9, "visibility": 0.9}]} for _ in range(n)]


def run_hand(frames):
    d, ev = HandRaiseDetector(), []
    for i, f in enumerate(frames):
        r = d.push(i * DT, f["wrists"], f["nose"])
        if r:
            ev.append(r)
    return ev


def test_hand_raise_rules():
    assert run_hand(hand(False, 12) + hand(True, 8) + hand(False, 6)) == ["hand_raise"]
    assert run_hand(hand(False, 12) + hand(True, 2) + hand(False, 12)) == []
    assert len(run_hand(hand(False, 12) + hand(True, 60))) == 1  # held up for 5 s fires once
    assert len(run_hand(hand(True, 12) + hand(False, 15) + hand(True, 12))) == 2
    low = [{"nose": {"y": 0.5}, "wrists": [{"y": 0.3, "visibility": 0.2}]}] * 20
    assert run_hand(low) == []


def test_onset_to_detect():
    d, ev, i = NodDetector(), [], 0
    for p, y in still(30) + nod_frames() + still(6):
        if i == 30:
            d.arm()
        if d.push(i * DT, p, y):
            ev.append(i * DT)
        i += 1
    assert 150 < ev[0] - d.last_onset < 700
    h, fired, j = HandRaiseDetector(), None, 0
    for f in hand(False, 12) + hand(True, 20):
        if h.push(j * DT, f["wrists"], f["nose"]):
            fired = j * DT
        j += 1
    assert abs(h.last_onset - 12 * DT) < 1e-6, h.last_onset
    assert 330 <= fired - h.last_onset <= 700, fired - h.last_onset


def test_slide_targets_shared_cases():
    for c in read_json("shared/slide_target_cases.json"):
        assert ROUTER.slide_target(c["text"]) == c["expect"], c["text"]


def _gate_rate(in_fps, target):
    from agent.gesture_logic import FrameGate
    g, n = FrameGate(target), 0
    for i in range(in_fps * 10):
        if g.ready(i * 1000 / in_fps):
            n += 1
    return n / 10


def test_frame_gate_rates():
    assert 11 <= _gate_rate(15, 12) <= 12.5  # the gap rule gave 7.5 here
    assert 11.5 <= _gate_rate(30, 12) <= 12.5
    assert _gate_rate(8, 12) <= 8.01
