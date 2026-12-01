#!/usr/bin/env python3
"""Extracts the LAST session of a setup from its raw metrics into metrics/final/<setup>.jsonl.
The raw files in metrics/ are left untouched. compare_report.py prefers metrics/final/ when it exists.
Usage: python3 scripts/freeze_session.py A|C
"""
import glob
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
k = sys.argv[1].upper()
rows = []
for f in sorted(glob.glob(str(ROOT / f"metrics/{k}-*.jsonl"))):
    for line in open(f, errors="replace"):
        try:
            rows.append(json.loads(line))
        except ValueError:
            pass
starts = [r["wall_ms"] for r in rows if r.get("event") == "session_start" and r.get("wall_ms")]
if not starts:
    sys.exit(f"no session_start found for {k}")
t0 = starts[-1]
ends = [r["wall_ms"] for r in rows if r.get("event") == "session_end" and r.get("wall_ms", 0) > t0]
t1 = ends[0] if ends else max(r.get("wall_ms", 0) for r in rows)
keep = [r for r in rows if t0 <= r.get("wall_ms", 0) <= t1 + 500]
out = ROOT / "metrics" / "final"
out.mkdir(exist_ok=True)
(out / f"{k}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in keep))
print(f"{k}: kept {len(keep)} of {len(rows)} records, the last session only ({(t1 - t0) / 1000:.0f} s) -> {out / (k + '.jsonl')}")
