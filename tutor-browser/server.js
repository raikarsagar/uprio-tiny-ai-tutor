// Key-holding server for Setup A. The browser never sees the Deepgram or OpenRouter key.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT || 5173);
const { DEEPGRAM_API_KEY, OPENROUTER_API_KEY, LLM_MODEL = "google/gemini-2.5-flash-lite" } = process.env;
const LLM_REASONING = process.env.LLM_REASONING ? JSON.parse(process.env.LLM_REASONING) : { enabled: false };

const STATIC = [
  ["/deck/", path.join(ROOT, "web/deck")],
  ["/shared/", path.join(ROOT, "shared")],
  ["/models/", path.join(ROOT, "models")],
  ["/", path.join(ROOT, "tutor-browser/public")],
];
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".txt": "text/plain", ".task": "application/octet-stream", ".wasm": "application/wasm" };

const log = (...a) => console.log(new Date().toISOString(), ...a);
const readBody = (req) => new Promise((resolve, reject) => {
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => resolve(b)); req.on("error", reject);
});
const json = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
const metricsFile = () => path.join(ROOT, "metrics", `A-${new Date().toISOString().slice(0, 10)}.jsonl`);
const appendMetric = (obj) => { fs.mkdirSync(path.dirname(metricsFile()), { recursive: true }); fs.appendFileSync(metricsFile(), JSON.stringify(obj) + "\n"); };

async function dgToken(res) {
  const t0 = Date.now();
  const r = await fetch("https://api.deepgram.com/v1/auth/grant", {
    method: "POST",
    headers: { Authorization: `Token ${DEEPGRAM_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ttl_seconds: 30 }),
  });
  const body = await r.text();
  if (!r.ok) { console.error("[dg-token]", r.status, body); return json(res, 502, { error: "deepgram grant failed", status: r.status }); }
  log(`[dg-token] ok ${Date.now() - t0}ms`);
  json(res, 200, { access_token: JSON.parse(body).access_token });
}

async function llm(req, res) {
  const { system, history = [], user } = JSON.parse(await readBody(req));
  const abort = new AbortController();
  res.on("close", () => abort.abort()); // client aborted (barge-in): stop paying for tokens
  const t0 = Date.now();
  const send = (reasoning) => fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    signal: abort.signal,
    headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}`, "Content-Type": "application/json", "X-Title": "uprio-tiny-tutor" },
    body: JSON.stringify({
      model: LLM_MODEL, stream: true, temperature: 0.3, max_tokens: 120, reasoning,
      messages: [{ role: "system", content: system }, ...history.map((h) => ({ role: h.role, content: h.text })), { role: "user", content: user }],
    }),
  });
  let up = await send(LLM_REASONING);
  if (up.status === 400) {
    const text = await up.text();
    if (/reasoning/i.test(text)) { console.warn("[llm] reasoning rejected, retrying with minimal:", text.slice(0, 120)); up = await send({ effort: "minimal" }); }
    else { console.error("[llm] 400", text); return json(res, 502, { error: "llm 400" }); }
  }
  if (!up.ok) { console.error("[llm]", up.status, (await up.text()).slice(0, 300)); return json(res, 502, { error: "llm failed", status: up.status }); }

  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" });
  const dec = new TextDecoder(); let buf = ""; let firstAt = null; let usage = null;
  for await (const chunk of up.body) {
    buf += dec.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith("data: ")) continue; // skips ": keep-alive" comments
      const data = line.slice(6);
      if (data === "[DONE]") continue;
      let c; try { c = JSON.parse(data); } catch { continue; }
      if (c.usage) usage = c.usage;
      const delta = c.choices?.[0]?.delta?.content;
      if (delta) { firstAt ??= Date.now(); res.write(delta); }
    }
  }
  res.end();
  log(`[llm] model=${LLM_MODEL} first_token_ms=${firstAt ? firstAt - t0 : null} total_ms=${Date.now() - t0} prompt_tokens=${usage?.prompt_tokens} completion_tokens=${usage?.completion_tokens} cost=${usage?.cost} user=${JSON.stringify(user.slice(0, 80))}`);
  appendMetric({ usage: "llm", wall_ms: Date.now(), model: LLM_MODEL, first_token_ms: firstAt ? firstAt - t0 : null, total_ms: Date.now() - t0, ...usage });
}

async function tts(req, res) {
  const { text } = JSON.parse(await readBody(req));
  const t0 = Date.now();
  const r = await fetch("https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=24000", {
    method: "POST", headers: { Authorization: `Token ${DEEPGRAM_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ text }),
  });
  if (!r.ok) { console.error("[tts]", r.status, (await r.text()).slice(0, 200)); return json(res, 502, { error: "tts failed" }); }
  // Deepgram returns a WAV container by default; the client strips the header (walks to the `data` chunk).
  res.writeHead(200, { "Content-Type": "audio/wav", "X-Chars": String(text.length) });
  res.end(Buffer.from(await r.arrayBuffer()));
  log(`[tts] rest chars=${text.length} ms=${Date.now() - t0}`);
  appendMetric({ usage: "tts_rest", wall_ms: Date.now(), chars: text.length, ms: Date.now() - t0 });
}

function serveStatic(req, res) {
  const url = decodeURIComponent(new URL(req.url, "http://x").pathname);
  for (const [prefix, dir] of STATIC) {
    if (!url.startsWith(prefix)) continue;
    let rel = url.slice(prefix.length) || "index.html";
    if (rel.endsWith("/")) rel += "index.html";
    const file = path.resolve(dir, rel);
    if (!file.startsWith(dir + path.sep)) { res.writeHead(403); return res.end("forbidden"); }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    return fs.createReadStream(file).pipe(res);
  }
  res.writeHead(404); res.end("not found");
}

http.createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/api/dg-token") return await dgToken(res);
    if (req.method === "POST" && req.url === "/api/llm") return await llm(req, res);
    if (req.method === "POST" && req.url === "/api/tts") return await tts(req, res);
    if (req.method === "POST" && req.url === "/api/metrics") { appendMetric(JSON.parse(await readBody(req))); return json(res, 200, { ok: true }); }
    if (req.method === "GET") return serveStatic(req, res);
    res.writeHead(405); res.end();
  } catch (e) {
    if (e.name === "AbortError") return;
    log("[server] error", e); if (!res.headersSent) json(res, 500, { error: String(e.message || e) }); else res.end();
  }
}).listen(PORT, () => log(`tutor-browser on http://localhost:${PORT} model=${LLM_MODEL} reasoning=${JSON.stringify(LLM_REASONING)}`));
