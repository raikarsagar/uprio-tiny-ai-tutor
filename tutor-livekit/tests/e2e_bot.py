"""Scripted student for Setup B: joins a LiveKit room and talks to the running agent. No microphone needed.

Follows shared/student_script.json, the same script tutor-browser/test/e2e_student.mjs runs against Setup A, and takes the
same measurements at the student's side:
    response = student's audio ends -> tutor's first sound (decoded WebRTC audio, before playout)
    stop     = student starts talking over the tutor -> tutor silent
    gaps     = silences between tutor lines with no student speech in between
Needs `livekit-server --dev`, the agent (`uv run python -m agent.agent dev`) and `uv run python server.py`.
Usage: uv run python tests/e2e_bot.py      -> metrics/student-B.json (also metrics/e2e-bot-timeline.json)

There are no speakers here, so this does not test acoustic echo.
"""
import asyncio
import json
import os
import pathlib
import time

import aiohttp
import numpy as np
from dotenv import load_dotenv
from livekit import rtc

ROOT = pathlib.Path(__file__).resolve().parents[2]
load_dotenv(ROOT / ".env")
SCRIPT = json.loads((ROOT / "shared/student_script.json").read_text())["steps"]
T0 = time.monotonic()
ev: list[tuple[float, str, str]] = []


def ms() -> float:
    return (time.monotonic() - T0) * 1000


def note(kind, detail=""):
    ev.append((ms() / 1000, kind, detail))
    print(f"{ev[-1][0]:7.2f}s  {kind:14s} {detail}", flush=True)


async def synth(text: str, rate: int = 24000) -> np.ndarray:
    url = f"https://api.deepgram.com/v1/speak?model=aura-2-luna-en&encoding=linear16&sample_rate={rate}&container=none"
    async with aiohttp.ClientSession() as http:
        async with http.post(url, json={"text": text}, headers={"Authorization": f"Token {os.environ['DEEPGRAM_API_KEY']}"}) as r:
            r.raise_for_status()
            return np.frombuffer(await r.read(), dtype=np.int16)


class Student:
    RATE = 24000

    def __init__(self):
        self.room = rtc.Room()
        self.source = rtc.AudioSource(self.RATE, 1, queue_size_ms=100)  # small queue: capture_frame paces to real time
        self.queue: asyncio.Queue = asyncio.Queue()
        self.speech_done = asyncio.Event()
        self._last_chunk = False
        self.reveals: dict[str, float] = {}
        # tutor sound, segmented with a 250 ms silence rule (same as the A harness)
        self.segs: list[dict] = []
        self.speaking, self.seg_start, self.last_loud = False, 0.0, 0.0

    async def pump_mic(self):
        """Feed 10 ms frames forever: speech when queued, silence otherwise."""
        n = self.RATE // 100
        silence = np.zeros(n, dtype=np.int16)
        pending = np.zeros(0, dtype=np.int16)
        while True:
            if len(pending) < n:
                try:
                    pending = np.concatenate([pending, self.queue.get_nowait()])
                except asyncio.QueueEmpty:
                    pass
            if len(pending) >= n:
                chunk, pending = pending[:n], pending[n:]
                if len(pending) < n and self.queue.empty():
                    self._last_chunk = True
            else:
                chunk = silence
            frame = rtc.AudioFrame.create(self.RATE, 1, n)
            np.frombuffer(frame.data, dtype=np.int16)[:] = chunk
            await self.source.capture_frame(frame)
            if self._last_chunk:
                self._last_chunk = False
                self.speech_done.set()

    async def say(self, audio: np.ndarray, text: str) -> tuple[float, float]:
        self.speech_done.clear()
        start = ms()
        await self.queue.put(audio)
        await self.speech_done.wait()
        note("student_said", text)
        return start, ms()

    async def watch_tutor(self, track):
        async for e in rtc.AudioStream(track):
            x = np.frombuffer(e.frame.data, dtype=np.int16).astype(np.float32) / 32768
            rms = float(np.sqrt(np.mean(x * x))) if len(x) else 0.0
            now = ms()
            if rms > 0.01:
                self.last_loud = now
                if not self.speaking:
                    self.speaking, self.seg_start = True, now
            elif self.speaking and now - self.last_loud > 250:
                self.speaking = False
                self.segs.append({"start": self.seg_start, "end": self.last_loud})


async def main():
    s = Student()
    audio = {}
    for st in SCRIPT:
        if st["say"] not in audio:
            audio[st["say"]] = await synth(st["say"], s.RATE)
    note("synthesised", f"{len(audio)} utterances")
    async with aiohttp.ClientSession() as http:
        cfg = await (await http.get("http://localhost:5174/token")).json()

    def rpc(name, fn):
        async def handler(data: rtc.RpcInvocationData):
            fn(json.loads(data.payload or "{}"))
            return "ok"
        s.room.local_participant.register_rpc_method(name, handler)

    @s.room.on("track_subscribed")
    def _(track, pub, part):
        if track.kind == rtc.TrackKind.KIND_AUDIO:
            asyncio.ensure_future(s.watch_tutor(track))

    await s.room.connect(cfg["url"], cfg["token"])
    rpc("deck.show", lambda p: note("deck.show", f"slide {p['i'] + 1}"))
    rpc("deck.reveal", lambda p: s.reveals.setdefault(p["id"], ms()))
    rpc("ui.caption", lambda p: None)
    rpc("ui.log", lambda p: note("agent_log", p["line"][:100]) if any(k in p["line"] for k in ("turn", "latency", "barge")) else None)
    rpc("ui.debug", lambda p: None)
    lp = s.room.local_participant
    track = rtc.LocalAudioTrack.create_audio_track("mic", s.source)
    await lp.publish_track(track, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE))
    mic = asyncio.ensure_future(s.pump_mic())
    for _ in range(300):
        if s.room.remote_participants:
            break
        await asyncio.sleep(0.1)
    agent = next(iter(s.room.remote_participants.values()))
    await asyncio.sleep(2)
    await lp.perform_rpc(destination_identity=agent.identity, method="ready", payload="", response_timeout=15)
    note("lesson_started")

    results, last_say_end = [], 0.0
    for step in SCRIPT:
        w, t_wait, ok = step["wait"], time.monotonic(), False
        while time.monotonic() - t_wait < 90:
            if "reveal" in w and w["reveal"] in s.reveals:
                await asyncio.sleep(w.get("delay_ms", 0) / 1000)
                ok = True
                break
            if "tutor_silent_ms" in w:
                spoke_since = any(g["start"] > last_say_end for g in s.segs) or (s.speaking and s.seg_start > last_say_end)
                if spoke_since and not s.speaking and ms() - s.last_loud >= w["tutor_silent_ms"]:
                    ok = True
                    break
            await asyncio.sleep(0.05)
        if not ok:
            note("TIMEOUT", step["label"])
            results.append({**step, "timed_out": True})
            continue
        speaking_at_start = s.speaking
        start, end = await s.say(audio[step["say"]], step["say"])
        last_say_end = end
        await asyncio.sleep(6)
        results.append({**step, "say_start": start, "say_end": end, "tutor_speaking_at_start": speaking_at_start})
    await asyncio.sleep(5)
    mic.cancel()
    await s.room.disconnect()

    segs = s.segs + ([{"start": s.seg_start, "end": s.last_loud}] if s.speaking else [])
    for r in results:
        if r.get("timed_out"):
            continue
        r["talked_over"] = any(g["start"] < r["say_end"] < g["end"] for g in segs)  # tutor still (or again) talking when the student finished
        nxt = next((g for g in segs if g["start"] > r["say_end"]), None)
        r["response_ms"] = round(nxt["start"] - r["say_end"]) if nxt and not r["talked_over"] else None
        if r["tutor_speaking_at_start"]:
            cut = next((g for g in segs if g["start"] < r["say_start"] <= g["end"]), None)
            r["stop_ms"] = round(cut["end"] - r["say_start"]) if cut else None
    says = [r for r in results if not r.get("timed_out")]
    gaps = []
    for a, b in zip(segs, segs[1:]):
        if b["start"] - a["end"] < 3000 and not any(r["say_start"] < b["start"] and r["say_end"] > a["end"] for r in says):
            gaps.append(round(b["start"] - a["end"]))
    out = {"setup": "B", "when": time.strftime("%Y-%m-%dT%H:%M:%S"), "steps": results, "gaps_ms": gaps, "tutor_segments": len(segs), "segments": [[round(g["start"]), round(g["end"])] for g in segs]}
    (ROOT / "metrics" / "student-B.json").write_text(json.dumps(out, indent=1))
    (ROOT / "metrics" / "e2e-bot-timeline.json").write_text(json.dumps(ev, indent=1))
    for r in results:
        extra = f", tutor stopped {r['stop_ms']} ms after the student started" if r.get("stop_ms") is not None else ""
        status = "TIMED OUT" if r.get("timed_out") else "tutor was still talking when the student finished" if r.get("talked_over") else f"response {r['response_ms']} ms{extra}"
        print(f"{r['label']:34s} {status}")
    g = sorted(gaps)
    print(f"gaps between tutor lines: n={len(g)}, median {g[len(g) // 2] if g else None} ms")


if __name__ == "__main__":
    asyncio.run(main())
