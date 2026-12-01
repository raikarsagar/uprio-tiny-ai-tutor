"""Streams the lesson-doubt answer from OpenRouter (same request as tutor-browser/server.js) and cuts it into sentences."""
import asyncio
import json
import os
import pathlib
import re

import aiohttp

ROOT = pathlib.Path(__file__).resolve().parents[2]
PROMPT = (ROOT / "shared" / "prompt.txt").read_text()
URL = "https://openrouter.ai/api/v1/chat/completions"


class SentenceSplitter:
    """Flush at sentence end, or after 12 words without punctuation, whichever comes first."""

    def __init__(self, emit):
        self.emit, self.buf = emit, ""

    def _flush(self, s: str):
        c = re.sub(r"\s+", " ", re.sub(r"[*_`#>~]", "", s)).strip()
        if c:
            self.emit(c)

    def push(self, text: str):
        self.buf += text
        while True:
            m = re.search(r"[.!?](?=\s)", self.buf)
            if m:
                self._flush(self.buf[: m.end()])
                self.buf = self.buf[m.end():].lstrip()
                continue
            if len(self.buf.split()) >= 12 and self.buf[-1:].isspace():
                self._flush(self.buf)
                self.buf = ""
            break

    def end(self):
        self._flush(self.buf)
        self.buf = ""


def build_body(req: dict, reasoning: dict) -> dict:
    system = PROMPT.replace("{context}", req["context"]).replace("{last_two_lines}", req.get("last_two") or "(nothing yet)")
    history = [{"role": h["role"], "content": h["text"]} for h in req.get("history", [])]
    return {
        "model": os.environ.get("LLM_MODEL", "google/gemini-2.5-flash-lite"), "stream": True, "temperature": 0.3, "max_tokens": 120,
        "reasoning": reasoning,
        "messages": [{"role": "system", "content": system}, *history, {"role": "user", "content": req["user"]}],
    }


def _reasoning() -> dict:
    """LLM_REASONING is JSON. A shell that sourced .env without quotes mangles it, so fall back instead of failing silently."""
    try:
        return json.loads(os.environ.get("LLM_REASONING", '{"enabled": false}'))
    except ValueError:
        return {"enabled": False}


async def stream_answer(req: dict, on_first_token, on_sentence, on_done, on_error, on_usage=None):
    headers = {"Authorization": f"Bearer {os.environ['OPENROUTER_API_KEY']}", "Content-Type": "application/json", "X-Title": "uprio-tiny-tutor"}
    try:
        reasoning = _reasoning()
        async with aiohttp.ClientSession() as http:
            for attempt in range(2):
                async with http.post(URL, json=build_body(req, reasoning), headers=headers) as resp:
                    if resp.status == 400 and attempt == 0:
                        txt = await resp.text()
                        if re.search("reasoning", txt, re.I):  # some models refuse reasoning:false
                            reasoning = {"effort": "minimal"}
                            continue
                    if resp.status != 200:
                        raise RuntimeError(f"llm {resp.status}: {(await resp.text())[:120]}")
                    split, first, full, usage = SentenceSplitter(on_sentence), True, "", None
                    async for raw in resp.content:
                        line = raw.decode().strip()
                        if not line.startswith("data: ") or line == "data: [DONE]":
                            continue
                        try:
                            chunk = json.loads(line[6:])
                        except ValueError:
                            continue
                        usage = chunk.get("usage") or usage
                        delta = ((chunk.get("choices") or [{}])[0].get("delta") or {}).get("content")
                        if delta:
                            if first:
                                first = False
                                on_first_token()
                            full += delta
                            split.push(delta)
                    split.end()
                    if on_usage and usage:
                        on_usage(usage)
                    on_done(full)
                    return
    except asyncio.CancelledError:
        raise
    except Exception as e:  # noqa: BLE001 - any failure falls back to the controller's spoken fallback line
        on_error(e)
