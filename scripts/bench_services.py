"""Component floor: time to first LLM token and first TTS audio from this machine, with the exact calls both setups make.

Run with: cd tutor-livekit && uv run python ../scripts/bench_services.py [N]
Writes metrics/bench.json. These numbers do not depend on the tutor setup, so they show how much of each response is just the services.
"""
import asyncio
import json
import os
import pathlib
import statistics
import sys
import time

import aiohttp
from dotenv import load_dotenv

ROOT = pathlib.Path(__file__).resolve().parents[1]
load_dotenv(ROOT / ".env")
N = int(sys.argv[1]) if len(sys.argv) > 1 else 8
SHORT, LONG = "Let's try it with three quarters.", "What do we multiply four by to get one hundred? Twenty-five, because four times twenty-five is one hundred."


def stats(xs):
    xs = sorted(xs)
    return {"n": len(xs), "median_ms": round(statistics.median(xs)), "min_ms": round(xs[0]), "p90_ms": round(xs[min(len(xs) - 1, int(len(xs) * 0.9))]), "max_ms": round(xs[-1])} if xs else {"n": 0}


async def llm(http):
    reasoning = json.loads(os.environ.get("LLM_REASONING", '{"enabled": false}'))
    body = {"model": os.environ.get("LLM_MODEL", "google/gemini-2.5-flash-lite"), "stream": True, "temperature": 0.3, "max_tokens": 120, "reasoning": reasoning,
            "messages": [{"role": "system", "content": "You are a tutor for a 12-year-old. Answer in at most 2 short spoken sentences. Slide: make the bottom 100; 4 x 25 = 100."},
                         {"role": "user", "content": "Wait, why do we multiply by 25?"}]}
    t0 = time.monotonic()
    async with http.post("https://openrouter.ai/api/v1/chat/completions", json=body, headers={"Authorization": f"Bearer {os.environ['OPENROUTER_API_KEY']}"}) as r:
        async for raw in r.content:
            line = raw.decode().strip()
            if line.startswith("data: ") and line != "data: [DONE]":
                c = json.loads(line[6:])
                if ((c.get("choices") or [{}])[0].get("delta") or {}).get("content"):
                    return (time.monotonic() - t0) * 1000
    return None


async def tts_rest(http, text):
    t0 = time.monotonic()
    async with http.post("https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=24000", json={"text": text},
                         headers={"Authorization": f"Token {os.environ['DEEPGRAM_API_KEY']}"}) as r:
        async for _ in r.content.iter_chunked(1024):
            return (time.monotonic() - t0) * 1000


async def tts_ws(ws, text):
    t0 = time.monotonic()
    await ws.send_str(json.dumps({"type": "Speak", "text": text}))
    await ws.send_str(json.dumps({"type": "Flush"}))
    first = None
    async for m in ws:
        if m.type == aiohttp.WSMsgType.BINARY and first is None:
            first = (time.monotonic() - t0) * 1000
        elif m.type == aiohttp.WSMsgType.TEXT and json.loads(m.data).get("type") == "Flushed":
            return first
    return first


async def main():
    out = {"wall_ms": round(time.time() * 1000), "n": N, "model": os.environ.get("LLM_MODEL")}
    async with aiohttp.ClientSession() as http:
        await llm(http)  # warm the connection, as a running tutor would be
        out["llm_first_token"] = stats([x for x in [await llm(http) for _ in range(N)] if x])
        await tts_rest(http, SHORT)
        out["tts_rest_first_byte_short"] = stats([await tts_rest(http, SHORT) for _ in range(N)])
        out["tts_rest_first_byte_long"] = stats([await tts_rest(http, LONG) for _ in range(N)])
        t0 = time.monotonic()
        ws = await http.ws_connect("wss://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=24000", headers={"Authorization": f"Token {os.environ['DEEPGRAM_API_KEY']}"})
        out["tts_ws_connect_ms"] = round((time.monotonic() - t0) * 1000)
        await tts_ws(ws, SHORT)
        out["tts_ws_first_audio_short"] = stats([await tts_ws(ws, SHORT) for _ in range(N)])
        out["tts_ws_first_audio_long"] = stats([await tts_ws(ws, LONG) for _ in range(N)])
        await ws.close()
    (ROOT / "metrics").mkdir(exist_ok=True)
    (ROOT / "metrics" / "bench.json").write_text(json.dumps(out, indent=1))
    print(json.dumps(out, indent=1))


asyncio.run(main())
