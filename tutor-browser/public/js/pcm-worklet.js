// Captures mic audio, resamples to 16 kHz mono (linear interpolation) and posts 20 ms Int16 frames (320 samples) plus their RMS.
// Chrome honours AudioContext({sampleRate: 16000}), in which case ratio is 1 and this is a passthrough.
class PcmWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000; this.n = 0; this.nextOut = 0; this.last = 0;
    this.out = new Int16Array(320); this.k = 0; this.sumSq = 0;
  }
  process(inputs) {
    const ch = inputs[0][0]; if (!ch) return true;
    for (let i = 0; i < ch.length; i++, this.n++) {
      const x = ch[i];
      while (this.nextOut <= this.n) {
        const t = this.nextOut - (this.n - 1); // position between the previous sample and this one
        const v = Math.max(-1, Math.min(1, this.last + (x - this.last) * t));
        this.out[this.k++] = v < 0 ? v * 0x8000 : v * 0x7fff; this.sumSq += v * v; this.nextOut += this.ratio;
        if (this.k === 320) {
          const buf = this.out.buffer; this.port.postMessage({ pcm: buf, rms: Math.sqrt(this.sumSq / 320) }, [buf]);
          this.out = new Int16Array(320); this.k = 0; this.sumSq = 0;
        }
      }
      this.last = x;
    }
    return true;
  }
}
registerProcessor("pcm-worklet", PcmWorklet);
