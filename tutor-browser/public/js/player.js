// WebAudio playback of streamed PCM16 (24 kHz mono). One Utterance per spoken line.
const concat = (a, b) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };

export class Player {
  constructor({ loopback = false, sampleRate = 24000 } = {}) { this.loopback = loopback; this.sampleRate = sampleRate; this.playhead = 0; this.active = new Set(); }

  async init() {
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    this.out = this.ctx.createGain();
    if (this.loopback) await this._loopback(); else this.out.connect(this.ctx.destination);
    await this.ctx.resume();
  }

  // Route our TTS through a local WebRTC loop so the browser's echo canceller treats it as "remote" audio.
  // `out` goes ONLY to the stream destination here (not also ctx.destination), or it would play twice.
  async _loopback() {
    const dest = this.ctx.createMediaStreamDestination(); this.out.connect(dest);
    const pc1 = new RTCPeerConnection(), pc2 = new RTCPeerConnection();
    pc1.onicecandidate = (e) => e.candidate && pc2.addIceCandidate(e.candidate);
    pc2.onicecandidate = (e) => e.candidate && pc1.addIceCandidate(e.candidate);
    this.el = new Audio(); this.el.autoplay = true;
    pc2.ontrack = (e) => { this.el.srcObject = e.streams[0]; this.el.play().catch(() => {}); };
    dest.stream.getAudioTracks().forEach((t) => pc1.addTrack(t, dest.stream));
    await pc1.setLocalDescription(await pc1.createOffer()); await pc2.setRemoteDescription(pc1.localDescription);
    await pc2.setLocalDescription(await pc2.createAnswer()); await pc1.setRemoteDescription(pc2.localDescription);
    this.pcs = [pc1, pc2];
  }

  get isPlaying() { return this.active.size > 0; }
  newUtterance(cb) { return new Utterance(this, cb); }
  stopAll() { [...this.active].forEach((u) => u.stop()); }
}

export class Utterance {
  constructor(player, { onStart, onEnd }) {
    Object.assign(this, { p: player, onStart, onEnd, leftover: null, started: false, stopped: false, finished: false, sources: [], tFirstData: null, timers: [] });
    player.active.add(this);
  }

  push(bytes) {
    if (this.stopped) return;
    const p = this.p, ctx = p.ctx;
    this.tFirstData ??= performance.now();
    let b = this.leftover ? concat(this.leftover, bytes) : bytes; this.leftover = null;
    if (b.length % 2) { this.leftover = b.slice(-1); b = b.slice(0, -1); } // a WebSocket frame can split a sample
    if (!b.length) return;
    const n = b.length / 2, f32 = new Float32Array(n), dv = new DataView(b.buffer, b.byteOffset, b.length);
    for (let i = 0; i < n; i++) f32[i] = dv.getInt16(i * 2, true) / 32768;
    const buf = ctx.createBuffer(1, n, p.sampleRate); buf.copyToChannel(f32, 0);
    const src = ctx.createBufferSource(); src.buffer = buf; src.connect(p.out);
    const startAt = Math.max(ctx.currentTime + 0.03, p.playhead);
    src.start(startAt); p.playhead = startAt + buf.duration; this.sources.push(src);
    if (!this.started) {
      this.started = true;
      const tPlay = performance.now() + (startAt - ctx.currentTime) * 1000;
      this.timers.push(setTimeout(() => !this.stopped && this.onStart?.(tPlay), Math.max(0, tPlay - performance.now())));
    }
  }

  // No more data will arrive; finish when the scheduled audio has played out.
  end() {
    if (this.stopped || this.finished) return;
    const remaining = this.started ? Math.max(0, (this.p.playhead - this.p.ctx.currentTime) * 1000) : 0;
    this.timers.push(setTimeout(() => this._finish(), remaining + 30));
  }

  _finish() {
    if (this.stopped || this.finished) return;
    this.finished = true; this.p.active.delete(this); this.onEnd?.(false);
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true; this.timers.forEach(clearTimeout);
    this.sources.forEach((s) => { try { s.stop(); } catch { /* already ended */ } });
    this.p.active.delete(this); this.p.playhead = this.p.ctx.currentTime;
  }
}
