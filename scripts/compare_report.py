#!/usr/bin/env python3
"""Compares Setup A (browser) and Setup C (LiveKit) from the logs of one session each.

Reads metrics/A-*.jsonl, metrics/C-*.jsonl (the LAST session in each, found by its session_start event), the CPU samples in
metrics/cpu-A.jsonl and metrics/cpu-C.jsonl, metrics/bench.json, and the service logs under logs/. Writes metrics/comparison.md.
Usage: python3 scripts/compare_report.py
"""
import glob
import json
import pathlib
import re
import statistics

ROOT = pathlib.Path(__file__).resolve().parents[1]
OUT = []


def jl(pattern):
    rows = []
    for f in sorted(glob.glob(str(ROOT / pattern))):
        for line in open(f, errors="replace"):
            try:
                rows.append(json.loads(line))
            except ValueError:
                pass
    return rows


def pct(xs, q):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(len(xs) * q))] if xs else None


def fmt(v, unit=""):
    return "n/a" if v is None else (f"{v:.0f}{unit}" if isinstance(v, (int, float)) and abs(v) >= 100 else f"{v:.1f}{unit}" if isinstance(v, float) else f"{v}{unit}")


def med(xs):
    xs = [x for x in xs if isinstance(x, (int, float))]
    return statistics.median(xs) if xs else None


def last_session(rows):
    starts = [r for r in rows if r.get("event") == "session_start" and r.get("wall_ms")]
    if not starts:
        return [], None, None
    t0 = starts[-1]["wall_ms"]
    # the measured window ends when the lesson ends (the page may stay open, idle, for a long time afterwards)
    ends = [r["wall_ms"] for r in rows if r.get("event") == "lesson_end" and r.get("wall_ms", 0) > t0] or \
           [r["wall_ms"] for r in rows if r.get("event") == "session_end" and r.get("wall_ms", 0) > t0]
    after = [r for r in rows if r.get("wall_ms", 0) >= t0]
    t1 = ends[0] if ends else max(r["wall_ms"] for r in after)
    return [r for r in after if r["wall_ms"] <= t1 + 500], t0, t1


def table(headers, rows):
    OUT.append("| " + " | ".join(headers) + " |")
    OUT.append("|" + "|".join("---" for _ in headers) + "|")
    for r in rows:
        OUT.append("| " + " | ".join(str(c) for c in r) + " |")
    OUT.append("")


S = {}
for k in ("A", "C"):
    final = ROOT / "metrics" / "final" / f"{k}.jsonl"  # frozen last session, if freeze_session.py was run
    rows, t0, t1 = last_session(jl(f"metrics/final/{k}.jsonl" if final.exists() else f"metrics/{k}-*.jsonl"))
    S[k] = {"rows": rows, "t0": t0, "t1": t1, "turns": [r for r in rows if r.get("turn") and "latency_ms" in r], "ev": lambda n, rows=rows: [r for r in rows if r.get("event") == n]}

OUT.append("# Setup A (browser) vs Setup C (LiveKit)\n")
env = {k: next(iter(sorted(glob.glob(str(ROOT / f"logs/{k}-*/env.txt")))[-1:]), None) for k in ("A", "C")}
for k, f in env.items():
    if f:
        OUT.append(f"**{k} machine:** " + " | ".join(l.strip() for l in open(f).read().splitlines()[1:4] if l.strip()) + "\n")

# ---- session summary ----
OUT.append("## Sessions measured\n")
table(["", "A: browser", "C: LiveKit"], [
    ["lesson length (start to lesson end)", *[fmt((S[k]["t1"] - S[k]["t0"]) / 1000, " s") if S[k]["t0"] else "no session_start found" for k in "AC"]],
    ["turns with a response time", *[len(S[k]["turns"]) for k in "AC"]],
    ["barge-ins", *[len(S[k]["ev"]("barge_in")) for k in "AC"]],
    ["echo transcripts dropped", *[len(S[k]["ev"]("echo_dropped")) for k in "AC"]],
    ["LLM timeouts / errors", *[f"{len(S[k]['ev']('llm_timeout'))} / {len(S[k]['ev']('llm_error'))}" for k in "AC"]],
    ["browser errors", *[len(S[k]["ev"]("client_error")) if k == "A" else "n/a" for k in "AC"]],
])

# ---- response time ----
OUT.append("## Response time: student stops speaking (or gestures) to the tutor's first sound\n")
kinds = [("ask (LLM answer)", lambda t: t["kind"] == "ask"), ("repeat (\"say that again\")", lambda t: t["kind"] == "repeat"), ("go back", lambda t: t["kind"] == "go_back"),
         ("yes/no by voice", lambda t: t["kind"] == "yesno" and t["transcript"] != "[nod]"), ("quiz answer", lambda t: t["kind"] == "answer"),
         ("nod (after detection)", lambda t: t["transcript"] == "[nod]"), ("hand raise (after detection)", lambda t: t["kind"] == "hand")]
rows = []
for name, f in kinds:
    cells = [name]
    for k in "AC":
        xs = [t["latency_ms"] for t in S[k]["turns"] if f(t)]
        cells.append(f"n={len(xs)}, median {fmt(med(xs), ' ms')}, p90 {fmt(pct(xs, .9), ' ms')}, max {fmt(max(xs) if xs else None, ' ms')}" if xs else "no samples")
    rows.append(cells)
table(["response", "A: browser", "C: LiveKit"], rows)

OUT.append("### Where the time goes (medians, voice turns that reached the LLM)\n")
rows = []
for label, fn in [("end of speech to turn committed", lambda t: t["t_turn_committed"] - t["t_speech_end"]),
                  ("turn committed to LLM first token", lambda t: t["t_llm_first_token"] - t["t_turn_committed"] if t.get("t_llm_first_token") else None),
                  ("LLM first token to first sound", lambda t: t["t_playback_start"] - t["t_llm_first_token"] if t.get("t_llm_first_token") else None),
                  ("TOTAL", lambda t: t["latency_ms"])]:
    cells = [label]
    for k in "AC":
        xs = [fn(t) for t in S[k]["turns"] if t["kind"] == "ask"]
        cells.append(fmt(med(xs), " ms") + f" (n={len([x for x in xs if x is not None])})")
    rows.append(cells)
table(["stage", "A", "C"], rows)
OUT.append("For turns that do not call the LLM (repeat, yes/no) only the first row and the total apply. "
           "A pre-synthesises its 40 fixed lines and replays LLM answers from memory, so those turns have no TTS wait; C synthesises every line.\n")

OUT.append("### Measurement method (read before comparing)\n")
OUT.append("- **A** takes the end of speech from Deepgram's last word end time. **C** takes it from LiveKit's backdated `speech_timestamp`. "
           "Both ignore microphone, network and playout delay, so real perceived latency is a few hundred ms higher.\n"
           "- In an earlier scripted-student run on C, the agent-side figure was 0.4 to 0.6 s lower than the time measured at the student's end.\n")

# ---- gestures ----
OUT.append("## Gesture recognition speed\n")
rows = []
for label, ev_name in [("hand raise", "hand_fired"), ("nod", "nod_fired")]:
    cells = [f"{label}: gesture started to recognised"]
    for k in "AC":
        xs = [e.get("onset_to_detect_ms") for e in S[k]["ev"](ev_name)]
        xs = [x for x in xs if x is not None]
        cells.append(f"n={len(xs)}, median {fmt(med(xs), ' ms')}, min {fmt(min(xs) if xs else None, ' ms')}, max {fmt(max(xs) if xs else None, ' ms')}" if xs else "no samples")
    rows.append(cells)
for label, f in [("hand raise: recognised to tutor sound", lambda t: t["kind"] == "hand"), ("nod: recognised to tutor sound", lambda t: t["transcript"] == "[nod]")]:
    cells = [label]
    for k in "AC":
        xs = [t["latency_ms"] for t in S[k]["turns"] if f(t)]
        cells.append(f"n={len(xs)}, median {fmt(med(xs), ' ms')}" if xs else "no samples")
    rows.append(cells)
for label, key in [("per-frame inference (Face + Pose)", "ms"), ("frames per second reached", "fps")]:
    cells = [label]
    for k in "AC":
        xs = [e.get(key) for e in S[k]["ev"]("vision_stats") if isinstance(e.get(key), (int, float)) and e.get(key) > 0]
        cells.append(f"median {fmt(med(xs), ' ms' if key == 'ms' else '')}, range {fmt(min(xs) if xs else None)}-{fmt(max(xs) if xs else None)}" if xs else "no samples")
    rows.append(cells)
cells = ["frames dropped because the worker was busy"]
for k in "AC":
    last = next(iter([e for e in S[k]["ev"]("vision_stats") if "frames_seen" in e][-1:]), None)
    cells.append(f"{last['dropped_busy']} of {last['frames_seen']} seen" if last else ("n/a (A does not count them)" if k == "A" else "n/a"))
rows.append(cells)
rows.append(["false nod fires (nod_unarmed)", *[len(S[k]["ev"]("nod_unarmed")) for k in "AC"]])
rows.append(["check-ins with a nod / without a nod", *[f"{sum(1 for e in S[k]['ev']('nod_window') if e.get('fired'))} / {sum(1 for e in S[k]['ev']('nod_window') if not e.get('fired'))}" for k in "AC"]])
table(["measure", "A: browser (on the laptop)", "C: LiveKit (on the agent)"], rows)
OUT.append("**What the numbers mean.** A hand raise is recognised after the hand has been up for about 0.4 to 0.5 s by design (it must be held), so "
           "that is the floor. A nod is recognised when the head comes back up, so the delay is about the length of the nod. "
           "C adds the time for the camera frame to reach the agent, which is not measured separately here.\n")

# ---- CPU ----
OUT.append("## CPU and memory\n")
OUT.append("CPU is percent of one core (150 means one and a half cores): mean and 95th percentile of the one-second samples during the session, with the idle baseline in brackets (after the first 10 s of warm-up, before you pressed Start). Chrome rows cover ALL Chrome processes, including other tabs; the busiest-renderer rows are the best proxy for the tutor tab.\n")
groups = ["chrome_renderer", "chrome_gpu", "chrome_utility", "chrome_main", "node_server", "agent_python", "livekit_server", "token_server"]
cpu = {}
for k in "AC":
    allrows = jl(f"metrics/cpu-{k}.jsonl")
    samples = [r for r in allrows if not r.get("meta")]
    start = next((r["start_wall_ms"] for r in allrows if r.get("meta")), 0)
    t0, t1 = S[k]["t0"], S[k]["t1"]
    cpu[k] = {"during": [r for r in samples if t0 and t0 + 5000 <= r["wall_ms"] <= t1], "idle": [r for r in samples if t0 and start + 10000 <= r["wall_ms"] < t0 - 1000]}


def gstat(rows_, g, key="cpu"):
    xs = [r["groups"].get(g, {}).get(key, 0) for r in rows_]
    return xs


rows = []
for g in groups:
    cells = [g.replace("_", " ")]
    present = False
    for k in "AC":
        d, i = gstat(cpu[k]["during"], g), gstat(cpu[k]["idle"], g)
        if d and any(d):
            present = True
            cells.append(f"{fmt(statistics.mean(d), '%')} / p95 {fmt(pct(d, .95), '%')} ({fmt(statistics.mean(i) if i else None, '%')})")
        else:
            cells.append("-")
    if present:
        rows.append(cells)
tot = ["TOTAL of all tutor processes"]
for k in "AC":
    d, i = [r["total_cpu"] for r in cpu[k]["during"]], [r["total_cpu"] for r in cpu[k]["idle"]]
    tot.append(f"**{fmt(statistics.mean(d), '%')}** / p95 {fmt(pct(d, .95), '%')} ({fmt(statistics.mean(i) if i else None, '%')})" if d else "no CPU samples")
rows.append(tot)
top = ["busiest Chrome renderer (the tutor tab)"]
for k in "AC":
    d = [r["top_renderer"] for r in cpu[k]["during"]]
    top.append(f"{fmt(statistics.mean(d), '%')} / p95 {fmt(pct(d, .95), '%')}" if d else "-")
rows.append(top)
toprss = ["busiest Chrome renderer memory (peak)"]
for k in "AC":
    d = [r.get("top_renderer_rss_mb", 0) for r in cpu[k]["during"]]
    toprss.append(fmt(max(d), " MB") if d else "-")
rows.append(toprss)
sysrow = ["whole-machine CPU"]
for k in "AC":
    d = [r["system_cpu"] for r in cpu[k]["during"]]
    sysrow.append(fmt(statistics.mean(d), "%") if d else "-")
rows.append(sysrow)
table(["process group", "A: browser", "C: LiveKit"], rows)
rows = []
for g in groups:
    cells = [g.replace("_", " ") + " memory (peak)"]
    present = False
    for k in "AC":
        d = gstat(cpu[k]["during"], g, "rss_mb")
        if d and any(d):
            present = True
            cells.append(fmt(max(d), " MB"))
        else:
            cells.append("-")
    if present:
        rows.append(cells)
if rows:
    table(["memory", "A", "C"], rows)
OUT.append("Chrome renderers cannot be matched to a tab, so close other tabs for the sessions. In C the camera frames are encoded in the browser and decoded by the agent, "
           "so some work moves from the laptop's Chrome to the agent and the LiveKit server (both on this same machine in this test, so the machine total is the fair comparison).\n")

# ---- service floor ----
bench = ROOT / "metrics" / "bench.json"
if bench.exists():
    b = json.loads(bench.read_text())
    OUT.append("## Service floor (same calls, from this machine, warm connections)\n")
    table(["call", "median", "min", "p90"], [
        ["LLM first token (OpenRouter, " + str(b.get("model")) + ")", *[fmt(b["llm_first_token"][k], " ms") for k in ("median_ms", "min_ms", "p90_ms")]],
        ["Deepgram TTS first audio over WebSocket (short line)", *[fmt(b["tts_ws_first_audio_short"][k], " ms") for k in ("median_ms", "min_ms", "p90_ms")]],
        ["Deepgram TTS first audio over WebSocket (long line)", *[fmt(b["tts_ws_first_audio_long"][k], " ms") for k in ("median_ms", "min_ms", "p90_ms")]],
        ["Deepgram TTS first byte over REST (short line)", *[fmt(b["tts_rest_first_byte_short"][k], " ms") for k in ("median_ms", "min_ms", "p90_ms")]],
        ["Deepgram TTS WebSocket connect (one time)", fmt(b["tts_ws_connect_ms"], " ms"), "", ""],
    ])

# ---- processing logs ----
OUT.append("## Service logs (health)\n")
rows = []
for k in "AC":
    folders = sorted(glob.glob(str(ROOT / f"logs/{k}-*")))
    if not folders:
        rows.append([k, "no logs/ folder yet", "", ""])
        continue
    for f in sorted(glob.glob(folders[-1] + "/*.log")):
        txt = open(f, errors="replace").read()
        lines = txt.splitlines()
        errs = [l for l in lines if re.search(r"\b(ERROR|Traceback|Exception)\b|\berror\b", l) and "InsecureKeyLength" not in l and "DEBUG" not in l]
        warns = [l for l in lines if re.search(r"\bWARNING\b|WARN", l) and "InsecureKeyLength" not in l]
        rows.append([k, pathlib.Path(f).relative_to(ROOT), f"{len(lines)} lines", f"{len(errs)} error / {len(warns)} warning lines" + (f"; first: `{errs[0].strip()[:110]}`" if errs else "")])
table(["setup", "log file", "size", "problems"], rows)
llm = [r for r in jl("metrics/A-*.jsonl") if r.get("usage") == "llm" and r.get("wall_ms", 0) >= (S["A"]["t0"] or 1e18)]
if llm:
    OUT.append(f"A's server logged {len(llm)} LLM calls; median first token {fmt(med([r.get('first_token_ms') for r in llm]), ' ms')}, total cost ${sum(r.get('cost') or 0 for r in llm):.5f}.\n")

# ---- identical scripted student ----
SA, SB = (json.loads((ROOT / "metrics" / f"student-{k}.json").read_text()) if (ROOT / "metrics" / f"student-{k}.json").exists() else None for k in "AB")


def recompute(d):
    """Re-derive the student-side measures from the saved tutor-audio segments. When the tutor is still talking as the
    student finishes (a short interruption), the response is measured to the first tutor sound AFTER that overlap ends."""
    if not d or "segments" not in d:
        return
    segs = [tuple(g) for g in d["segments"]]
    for st in d["steps"]:
        if st.get("timed_out"):
            continue
        cover = [g for g in segs if g[0] < st["say_end"] < g[1]]
        after = cover[0][1] if cover else st["say_end"]
        nxt = [g for g in segs if g[0] > after]
        st["overrun_ms"] = round(cover[0][1] - st["say_end"]) if cover else 0
        st["response_ms"] = round(nxt[0][0] - st["say_end"]) if nxt else None
        if st.get("tutor_speaking_at_start"):
            cut = [g for g in segs if g[0] < st["say_start"] <= g[1]]
            st["stop_ms"] = round(cut[0][1] - st["say_start"]) if cut else None


recompute(SA)
recompute(SB)
if SA or SB:
    OUT.append("## Identical scripted student (same voice, same script, measured at the student's side)\n")
    OUT.append("Both setups heard the same synthesised student following `shared/student_script.json`. Response is the student's audio ending to the tutor's first sound; "
               "stop is the student starting to talk over the tutor until the tutor is silent; gaps are silences between consecutive tutor lines. "
               "There are no speakers in these runs, so they say nothing about echo.\n")
    rows = []
    for kind, label in [("yesno", "yes / no"), ("ask", "LLM answer"), ("repeat", "say that again"), ("go_back", "go back"), ("answer", "quiz answer")]:
        cells = [label]
        for d in (SA, SB):
            xs = [st["response_ms"] for st in (d or {}).get("steps", []) if st.get("kind") == kind and st.get("response_ms") is not None]
            cells.append(f"median {fmt(med(xs), ' ms')} (n={len(xs)}, {fmt(min(xs) if xs else None)} to {fmt(max(xs) if xs else None)} ms)" if xs else "no samples")
        rows.append(cells)
    cells = ["tutor stops after being interrupted"]
    for d in (SA, SB):
        xs = [st["stop_ms"] for st in (d or {}).get("steps", []) if st.get("stop_ms") is not None]
        cells.append(f"median {fmt(med(xs), ' ms')} (n={len(xs)})" if xs else "no samples")
    rows.append(cells)
    cells = ["gaps between tutor lines"]
    for d in (SA, SB):
        g = (d or {}).get("gaps_ms", [])
        cells.append(f"median {fmt(med(g), ' ms')}, p90 {fmt(pct(g, .9), ' ms')}, {sum(1 for x in g if x > 300)} of {len(g)} over 300 ms" if g else "no samples")
    rows.append(cells)
    rows.append(["tutor still talking when the student finished", *[(lambda o: f"{len(o)} times, median overlap {fmt(med(o), ' ms')}" if o else "0")([st["overrun_ms"] for st in (d or {}).get("steps", []) if st.get("overrun_ms")]) if d else "not run" for d in (SA, SB)]])
    rows.append(["steps that timed out", *[sum(1 for st in (d or {}).get("steps", []) if st.get("timed_out")) if d else "not run" for d in (SA, SB)]])
    table(["measure", "A: browser", "B: LiveKit"], rows)

# ---- echo test ----
echo = [r for r in jl("metrics/A-*.jsonl") if r.get("event") == "echo_test"]
if echo:
    OUT.append("## Echo test (A, laptop speakers, student silent)\n")
    latest = {}
    for r in echo:
        latest[bool(r.get("loopback"))] = r
    table(["mode", "words heard from the tutor's own voice", "seconds", "what was heard"],
          [["loopback ON" if k else "loopback off", v.get("words_heard"), v.get("seconds"), (v.get("heard") or "")[:120]] for k, v in sorted(latest.items())])

text = "\n".join(OUT)
(ROOT / "metrics" / "comparison.md").write_text(text)
print(text)
print(f"\n(saved to {ROOT / 'metrics' / 'comparison.md'})")
