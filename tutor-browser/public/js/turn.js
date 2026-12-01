// Turns STT results into committed utterances.
// Deepgram's speech_final fires after 300 ms of silence. A sentence that ends in punctuation commits at once; one that does not
// (the student paused mid-thought) waits SOFT_COMMIT_MS more for the speaker to continue, with UtteranceEnd (1 s) as the backstop.
const SOFT_COMMIT_MS = 400;

export class TurnAssembler {
  constructor({ stt, onInterim, onTurn }) { Object.assign(this, { stt, onInterim, onTurn }); this.segs = []; this.lastEnd = null; this.soft = null; }

  onResults({ text, words, isFinal, speechFinal }) {
    if (text) clearTimeout(this.soft); // speech is still going: cancel any pending soft commit
    if (!text) { if (speechFinal) this._maybeCommit(); return; }
    if (!isFinal) { this.onInterim([...this.segs, text].join(" ")); return; }
    this.segs.push(text);
    if (words.length) this.lastEnd = this.stt.perfTime(words.at(-1).end);
    this.onInterim(this.segs.join(" "));
    if (speechFinal) this._maybeCommit();
  }

  onUtteranceEnd(lastWordEnd) { if (lastWordEnd !== -1 && this.segs.length) this._commit("dg_utterance_end"); }

  _maybeCommit() {
    if (!this.segs.length) return;
    if (/[.?!]["')]?$/.test(this.segs.join(" "))) this._commit("dg_speech_final");
    else { clearTimeout(this.soft); this.soft = setTimeout(() => this._commit("dg_soft"), SOFT_COMMIT_MS); }
  }

  _commit(how) {
    clearTimeout(this.soft);
    const text = this.segs.join(" ").trim(), t = this.lastEnd; this.segs = []; this.lastEnd = null;
    if (text) this.onTurn(text, { t_speech_end: t ?? performance.now(), src: "dg_last_word_end", extra: { commit: how } });
  }
}
