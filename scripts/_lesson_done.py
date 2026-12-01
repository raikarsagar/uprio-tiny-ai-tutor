"""Exit 0 once a lesson has ended (or the student left) after the given start time. Used by run_session.sh to stop the CPU sampler."""
import glob
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
start, setup = int(sys.argv[1]), sys.argv[2]
# A closed tab (session_end) only counts once the student has taken a turn: reloading the page, or the echo test, must not
# stop the sampler before the real lesson starts.
turned = False
for f in glob.glob(str(ROOT / f"metrics/{setup}-*.jsonl")):
    for line in open(f, errors="replace"):
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if r.get("wall_ms", 0) < start:
            continue
        turned = turned or r.get("event") == "turn"
        if r.get("event") in ("lesson_end", "student_left") or (r.get("event") == "session_end" and turned):
            sys.exit(0)
sys.exit(1)
