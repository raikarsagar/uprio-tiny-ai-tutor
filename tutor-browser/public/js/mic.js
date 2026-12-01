// Always-on microphone: browser echo cancellation on, 16 kHz Int16 frames out, plus a tiny local energy VAD (secondary speech-end source).
export class Mic {
  constructor({ onFrame, onVad }) { Object.assign(this, { onFrame, onVad }); this.floor = 0.01; this.speaking = false; this.lastLoud = 0; }

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    this.settings = this.stream.getAudioTracks()[0].getSettings();
    this.ctx = new AudioContext({ sampleRate: 16000 }); // Chrome honours this; the worklet resamples anyway if it does not
    await this.ctx.audioWorklet.addModule(new URL("./pcm-worklet.js", import.meta.url));
    const src = this.ctx.createMediaStreamSource(this.stream), node = new AudioWorkletNode(this.ctx, "pcm-worklet");
    node.port.onmessage = ({ data }) => { this._vad(data.rms); this.onFrame(data.pcm); };
    src.connect(node); await this.ctx.resume();
  }

  _vad(rms) {
    const now = performance.now();
    if (!this.speaking) this.floor = this.floor * 0.98 + rms * 0.02;
    const loud = rms > Math.max(0.015, this.floor * 3);
    if (loud) { this.lastLoud = now; if (!this.speaking) { this.speaking = true; this.onVad?.("start", now); } }
    else if (this.speaking && now - this.lastLoud > 200) { this.speaking = false; this.onVad?.("end", this.lastLoud); }
  }
}
