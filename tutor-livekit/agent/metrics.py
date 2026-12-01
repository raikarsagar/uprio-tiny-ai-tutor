"""Per-turn latency records and session events -> metrics/C-<date>.jsonl (same schema as Setup A)."""
import datetime
import json
import pathlib
import time

ROOT = pathlib.Path(__file__).resolve().parents[2]


class Metrics:
    def __init__(self, extra: dict | None = None):
        self.extra = {"setup": "C", **(extra or {})}
        self.turns: list[dict] = []
        self.counts: dict[str, int] = {}
        d = ROOT / "metrics"
        d.mkdir(exist_ok=True)
        self.path = d / f"C-{datetime.date.today().isoformat()}.jsonl"

    def post(self, obj: dict):
        with self.path.open("a") as f:
            f.write(json.dumps({**self.extra, "wall_ms": round(time.time() * 1000), **obj}, default=str) + "\n")

    def turn(self, rec: dict):
        self.turns.append(rec)
        self.post(rec)

    def event(self, name: str, **data):
        self.counts[name] = self.counts.get(name, 0) + 1
        self.post({"event": name, **data})

    def median_latency(self):
        lat = sorted(t["latency_ms"] for t in self.turns if isinstance(t.get("latency_ms"), (int, float)))
        return lat[len(lat) // 2] if lat else None
