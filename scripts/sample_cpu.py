"""Samples CPU and memory of every process that belongs to the tutor, once a second.

Run with: uv run --with psutil python scripts/sample_cpu.py --label A --seconds 210 --out logs/A-.../cpu.jsonl
CPU is in percent of ONE core (so 150 means one and a half cores). Chrome renderers cannot be matched to a tab, so close other tabs
for a clean reading; `top_renderer` is the busiest renderer in each sample, usually the tutor tab.
"""
import argparse
import json
import os
import platform
import time

import psutil


def classify(name: str, cmd: str):
    if "Google Chrome" in name or "Google Chrome" in cmd[:200]:
        if "--type=renderer" in cmd:
            return "chrome_renderer"
        if "--type=gpu-process" in cmd:
            return "chrome_gpu"
        if "--type=utility" in cmd:
            return "chrome_utility"
        return "chrome_main"
    if "node" in name.lower() and "server.js" in cmd:
        return "node_server"
    if "livekit-server" in name or "livekit-server" in cmd[:80]:
        return "livekit_server"
    if "python" in name.lower() and "server.py" in cmd:
        return "token_server"
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", required=True)
    ap.add_argument("--seconds", type=float, default=210)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    me = os.getpid()
    cache: dict[int, psutil.Process] = {}
    group_of: dict[int, str] = {}

    def refresh():
        agent_roots = set()
        for p in psutil.process_iter(["pid", "name", "cmdline"]):
            try:
                cmd = " ".join(p.info["cmdline"] or [])
                if p.pid == me:
                    continue
                if "agent.agent" in cmd and "python" in (p.info["name"] or "").lower():
                    agent_roots.add(p.pid)
                g = classify(p.info["name"] or "", cmd)
                if g and p.pid not in cache:
                    cache[p.pid] = p
                    group_of[p.pid] = g
                    p.cpu_percent(None)
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                pass
        for rid in agent_roots:  # the agent spawns job and inference processes: count the whole tree
            try:
                for q in [psutil.Process(rid), *psutil.Process(rid).children(recursive=True)]:
                    if q.pid not in cache:
                        cache[q.pid] = q
                        group_of[q.pid] = "agent_python"
                        q.cpu_percent(None)
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                pass

    with open(a.out, "w") as f:
        f.write(json.dumps({"meta": True, "label": a.label, "cpu_count": psutil.cpu_count(), "machine": platform.platform(), "start_wall_ms": round(time.time() * 1000)}) + "\n")
        psutil.cpu_percent(None)
        end, tick = time.time() + a.seconds, 0
        while time.time() < end:
            time.sleep(1)
            tick += 1
            if tick % 5 == 1:
                refresh()
            groups: dict[str, dict] = {}
            renderers, renderer_rss = [], []
            for pid, p in list(cache.items()):
                try:
                    cpu = p.cpu_percent(None)
                    rss = p.memory_info().rss / 1e6
                except (psutil.NoSuchProcess, psutil.AccessDenied):
                    cache.pop(pid, None)
                    continue
                g = group_of[pid]
                d = groups.setdefault(g, {"cpu": 0.0, "rss_mb": 0.0, "n": 0})
                d["cpu"] += cpu
                d["rss_mb"] += rss
                d["n"] += 1
                if g == "chrome_renderer":
                    renderers.append(cpu)
                    renderer_rss.append(rss)
            total = sum(g["cpu"] for g in groups.values())
            f.write(json.dumps({"wall_ms": round(time.time() * 1000), "system_cpu": psutil.cpu_percent(None), "total_cpu": round(total, 1),
                                "top_renderer": round(max(renderers), 1) if renderers else 0.0, "top_renderer_rss_mb": round(max(renderer_rss), 1) if renderer_rss else 0.0,
                                "groups": {k: {"cpu": round(v["cpu"], 1), "rss_mb": round(v["rss_mb"], 1), "n": v["n"]} for k, v in groups.items()}}) + "\n")
            f.flush()


if __name__ == "__main__":
    main()
