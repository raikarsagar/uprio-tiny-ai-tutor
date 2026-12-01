"""Spoken-command robustness: every shared intent case is spoken (Deepgram Aura-2, two voices), transcribed (Deepgram nova-3,
same smart_format/punctuate settings as the tutor) and routed through the same intent rules. Reports phrases that are misheard
or routed to the wrong intent. Uses the pre-recorded STT endpoint, so it checks wording, not streaming endpointing.

Run with: cd tutor-livekit && uv run python ../scripts/spoken_intents.py
Writes metrics/spoken_intents.json. Cost: about 3,500 TTS characters and 2 minutes of STT per run (a few cents).
"""
import asyncio
import json
import os
import pathlib
import sys

import aiohttp
from dotenv import load_dotenv

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tutor-livekit"))
load_dotenv(ROOT / ".env")
from agent.intents import Router, normalize  # noqa: E402

VOICES = ["aura-2-luna-en", "aura-2-apollo-en"]
KEY = os.environ["DEEPGRAM_API_KEY"]
H = {"Authorization": f"Token {KEY}"}


async def tts(http, text, voice):
    async with http.post(f"https://api.deepgram.com/v1/speak?model={voice}&encoding=linear16&sample_rate=16000&container=wav", json={"text": text}, headers=H) as r:
        r.raise_for_status()
        return await r.read()


async def stt(http, wav):
    url = "https://api.deepgram.com/v1/listen?model=nova-3&language=en-US&smart_format=true&punctuate=true"
    async with http.post(url, data=wav, headers={**H, "Content-Type": "audio/wav"}) as r:
        r.raise_for_status()
        j = await r.json()
        return j["results"]["channels"][0]["alternatives"][0]["transcript"]


async def main():
    router = Router(json.loads((ROOT / "shared/intents.json").read_text()))
    cases = json.loads((ROOT / "shared/intent_cases.json").read_text())
    sem = asyncio.Semaphore(6)
    out = []

    async def one(http, c, voice):
        async with sem:
            try:
                heard = await stt(http, await tts(http, c["text"], voice))
            except aiohttp.ClientResponseError as e:
                return {"text": c["text"], "voice": voice, "error": f"{e.status}"}
        step = {"accept": c["accept"], "acceptFlags": c.get("acceptFlags")} if c.get("accept") else None
        got = router.route(heard, c["state"], step)["intent"]
        ignored = {"filler_only", "empty", "unknown"}  # the controller treats all three the same way: keep listening
        return {"text": c["text"], "state": c["state"], "voice": voice, "heard": heard, "expect": c["expect"], "got": got,
                "ok": got == c["expect"] or (c["expect"] in ignored and got in ignored), "same_words": normalize(heard) == normalize(c["text"])}

    async with aiohttp.ClientSession() as http:
        out = await asyncio.gather(*[one(http, c, v) for c in cases for v in VOICES])
    errs = [r for r in out if "error" in r]
    done = [r for r in out if "error" not in r]
    bad = [r for r in done if not r["ok"]]
    print(f"{len(done)} spoken phrases ({len(cases)} cases x {len(VOICES)} voices), {len(errs)} synthesis/transcription errors")
    print(f"routed correctly: {len(done) - len(bad)}/{len(done)} ({100 * (len(done) - len(bad)) / max(1, len(done)):.0f}%); "
          f"transcribed word for word: {sum(r['same_words'] for r in done)}/{len(done)}")
    if bad:
        print("\nMISROUTED (said -> heard -> got, expected):")
        for r in bad:
            print(f"  [{r['voice'].split('-')[2]}] {r['text']!r} -> {r['heard']!r} -> {r['got']} (expected {r['expect']}, state {r['state']})")
    changed = [r for r in done if r["ok"] and not r["same_words"]]
    if changed:
        print("\nHEARD DIFFERENTLY BUT STILL ROUTED RIGHT:")
        for r in changed[:25]:
            print(f"  {r['text']!r} -> {r['heard']!r}")
    for e in errs[:5]:
        print("error:", e)
    (ROOT / "metrics").mkdir(exist_ok=True)
    (ROOT / "metrics" / "spoken_intents.json").write_text(json.dumps(out, indent=1))


asyncio.run(main())
