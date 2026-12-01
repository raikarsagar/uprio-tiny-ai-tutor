// Streams /api/llm and splits the text into sentences for TTS.
let PROMPT = null;
async function prompt() { return (PROMPT ??= await (await fetch("/shared/prompt.txt")).text()); }

// Flush at sentence end, or after 12 words without punctuation, whichever comes first.
export function createSplitter(emit) {
  let buf = "";
  const clean = (s) => s.replace(/[*_`#>~]/g, "").replace(/\s+/g, " ").trim();
  const flush = (s) => { const c = clean(s); if (c) emit(c); };
  return {
    push(text) {
      buf += text;
      for (;;) {
        const m = /[.!?](?=\s)/.exec(buf);
        if (m) { flush(buf.slice(0, m.index + 1)); buf = buf.slice(m.index + 1).replace(/^\s+/, ""); continue; }
        const words = buf.trim().split(/\s+/);
        if (words.length >= 12 && /\s$/.test(buf)) { flush(buf); buf = ""; }
        break;
      }
    },
    end() { flush(buf); buf = ""; },
  };
}

export function llmAnswer(req, { onFirstToken, onSentence, onDone, onError }) {
  const abort = new AbortController(); let finished = false;
  (async () => {
    const system = (await prompt()).replace("{context}", req.context).replace("{last_two_lines}", req.lastTwo || "(nothing yet)");
    const r = await fetch("/api/llm", { method: "POST", signal: abort.signal, body: JSON.stringify({ system, history: req.history, user: req.user }) });
    if (!r.ok || !r.body) throw new Error(`llm ${r.status}`);
    const split = createSplitter((s) => !abort.signal.aborted && onSentence(s));
    const reader = r.body.getReader(), dec = new TextDecoder(); let first = true, full = "";
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      const t = dec.decode(value, { stream: true }); if (!t) continue;
      if (first) { first = false; onFirstToken?.(); }
      full += t; split.push(t);
    }
    split.end(); finished = true;
    if (!abort.signal.aborted) onDone(full);
  })().catch((e) => { if (e.name !== "AbortError" && !abort.signal.aborted) onError?.(e); });
  return { abort: () => { if (!finished) abort.abort(); } };
}
