// Deepgram live STT (nova-3). Emits interim/final results, SpeechStarted and UtteranceEnd. Reconnects forever: the mic never closes.
const URL = "wss://api.deepgram.com/v1/listen?model=nova-3&language=en-US&encoding=linear16&sample_rate=16000&channels=1" +
  "&interim_results=true&endpointing=300&utterance_end_ms=1000&vad_events=true&smart_format=true&punctuate=true";

export class Stt {
  constructor({ getToken, on, log = () => {} }) { Object.assign(this, { getToken, on, log }); this.ws = null; this.t0 = null; this.running = false; this.seconds = 0; this.openedAt = null; }

  async start() { this.running = true; await this._open(); }

  async _open() {
    try {
      const ws = new WebSocket(URL, ["bearer", await this.getToken()]); ws.binaryType = "arraybuffer";
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("stt websocket failed")); });
      ws.onmessage = (e) => this._onMsg(e);
      ws.onclose = () => { this._closeAccounting(); if (this.ws === ws) this.ws = null; if (this.running) setTimeout(() => this._open(), 500); this.log("stt_closed"); };
      this.ws = ws; this.t0 = null; this.openedAt = performance.now(); this.log("stt_open");
    } catch (e) { this.log("stt_open_failed", { error: String(e) }); if (this.running) setTimeout(() => this._open(), 1500); }
  }

  _closeAccounting() { if (this.openedAt) { this.seconds += (performance.now() - this.openedAt) / 1000; this.openedAt = null; } }
  billedSeconds() { return this.seconds + (this.openedAt ? (performance.now() - this.openedAt) / 1000 : 0); }

  send(buf) {
    if (this.ws?.readyState !== WebSocket.OPEN) return; // dropped while reconnecting
    if (this.t0 === null) this.t0 = performance.now(); // Deepgram word times are seconds since the first audio sent
    this.ws.send(buf);
  }

  perfTime(sec) { return this.t0 + sec * 1000; }

  _onMsg(e) {
    if (typeof e.data !== "string") return;
    const m = JSON.parse(e.data);
    if (m.type === "Results") {
      const alt = m.channel?.alternatives?.[0] ?? {};
      this.on.results({ text: (alt.transcript || "").trim(), words: alt.words || [], isFinal: !!m.is_final, speechFinal: !!m.speech_final });
    } else if (m.type === "SpeechStarted") this.on.speechStarted?.();
    else if (m.type === "UtteranceEnd") this.on.utteranceEnd?.(m.last_word_end);
  }
}
