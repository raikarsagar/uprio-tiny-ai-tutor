// Deepgram streaming TTS over WebSocket (Speak + Flush; Clear on barge-in) plus a REST pre-cache for the fixed lesson lines.
const URL = "wss://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=24000";
const concat = (chunks) => { const o = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0)); let i = 0; for (const c of chunks) { o.set(c, i); i += c.length; } return o; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Deepgram REST returns a WAV container by default: walk to the `data` chunk instead of assuming 44 bytes.
export function stripWav(buf) {
  const u = new Uint8Array(buf), dv = new DataView(buf);
  if (String.fromCharCode(...u.slice(0, 4)) !== "RIFF") return u;
  let i = 12;
  while (i + 8 <= u.length) {
    const id = String.fromCharCode(...u.slice(i, i + 4)), size = dv.getUint32(i + 4, true);
    if (id === "data") return u.slice(i + 8, size ? i + 8 + size : undefined);
    i += 8 + size + (size % 2);
  }
  return u;
}

export class Tts {
  constructor({ getToken, log = () => {} }) { Object.assign(this, { getToken, log }); this.cache = new Map(); this.inflight = new Map(); this.ws = null; this.cur = null; this.clearing = null; this.chars = 0; }

  async connect() {
    if (this.ws?.readyState === WebSocket.OPEN) return;
    if (this._connecting) return this._connecting;
    this._connecting = (async () => {
      const ws = new WebSocket(URL, ["bearer", await this.getToken()]); ws.binaryType = "arraybuffer";
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("tts websocket failed")); });
      ws.onmessage = (e) => this._onMsg(e);
      ws.onclose = () => { if (this.ws === ws) this.ws = null; };
      this.ws = ws;
    })().finally(() => { this._connecting = null; });
    return this._connecting;
  }

  keepWarm() { this._warm = setInterval(() => this.connect().catch(() => {}), 5000); }

  _onMsg(e) {
    if (typeof e.data !== "string") {
      if (this.cur && !this.clearing) { const c = new Uint8Array(e.data); this.cur.chunks.push(c); this.cur.utt.push(c); }
      return;
    }
    const m = JSON.parse(e.data);
    if (m.type === "Flushed" && this.cur) {
      const { text, utt, chunks } = this.cur; this.cur = null;
      if (chunks.length) this.cache.set(text, concat(chunks)); // lets "say that again" replay an LLM answer instantly
      utt.end();
    } else if (m.type === "Cleared") { this._clearedRes?.(); this.clearing = null; }
    else if (m.type === "Warning" || m.type === "Error") this.log("tts_warning", m);
  }

  async stream(text, utt) {
    try { await this.connect(); } catch (e) { this.log("tts_ws_fallback", { error: String(e) }); return this._rest(text, utt); }
    if (this.clearing) await Promise.race([this.clearing, sleep(500)]);
    this.cur = { text, utt, chunks: [] }; this.chars += text.length;
    this.ws.send(JSON.stringify({ type: "Speak", text })); this.ws.send(JSON.stringify({ type: "Flush" }));
  }

  cancel() {
    if (!this.cur) return;
    this.cur = null;
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.clearing = new Promise((res) => { this._clearedRes = res; });
    this.ws.send(JSON.stringify({ type: "Clear" }));
  }

  // Socket would not open (flaky network): fetch the whole line over HTTP instead, so the line is late rather than lost.
  async _rest(text, utt) {
    const b = await this._fetch(text);
    this.cache.set(text, b); this.chars += text.length;
    if (!utt.stopped) { utt.push(b); utt.end(); }
  }

  async _fetch(text, tries = 3) {
    for (let i = 1; ; i++) {
      try {
        const r = await fetch("/api/tts", { method: "POST", body: JSON.stringify({ text }) });
        if (!r.ok) throw new Error(`tts ${r.status}`);
        return stripWav(await r.arrayBuffer());
      } catch (e) { if (i >= tries) throw e; await sleep(400 * i); }
    }
  }

  // Fetch a later sentence of an LLM answer while the current one plays, so the answer has no gap between sentences.
  prefetch(text) {
    if (this.cache.has(text) || this.inflight.has(text)) return;
    const p = this._fetch(text)
      .then((b) => { this.cache.set(text, b); this.chars += text.length; })
      .catch((e) => this.log("tts_prefetch_failed", { error: String(e) }))
      .finally(() => this.inflight.delete(text));
    this.inflight.set(text, p);
  }

  // Pre-synthesise the fixed lesson lines so they play with no TTS latency. 4 requests in flight.
  async precache(texts, onProgress) {
    const todo = [...new Set(texts)].filter((t) => !this.cache.has(t)); const total = todo.length; let done = 0;
    const worker = async () => {
      while (todo.length) {
        const t = todo.shift();
        this.cache.set(t, await this._fetch(t)); this.chars += t.length; onProgress?.(++done, total);
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
  }
}
