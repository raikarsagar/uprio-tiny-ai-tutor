#!/usr/bin/env bash
# Starts one setup with every service log captured, samples CPU, and archives the metrics when the window ends.
#   scripts/run_session.sh A [seconds]     # browser-only tutor        -> http://localhost:5173
#   scripts/run_session.sh C [seconds]     # LiveKit agent tutor       -> http://localhost:5174
# Logs land in logs/<setup>-<timestamp>/ : server logs, cpu.jsonl, env.txt, and a copy of the metrics files.
set -uo pipefail
SETUP=${1:?usage: run_session.sh A|C [max_seconds]}; SECS=${2:-1800}  # upper bound; sampling stops by itself when the lesson ends
cd "$(dirname "$0")/.."
ROOT=$(pwd); STAMP=$(date +%Y%m%d-%H%M%S); DIR=$ROOT/logs/$SETUP-$STAMP; mkdir -p "$DIR"

pkill -f "node --env-file=../.env server.js" 2>/dev/null; pkill -f "agent.agent dev" 2>/dev/null
pkill -f "python3 server.py" 2>/dev/null; pkill -f "livekit-server --dev" 2>/dev/null; sleep 1.5

{ echo "setup=$SETUP  started=$(date -Iseconds)"; sw_vers 2>/dev/null; echo "cpu=$(sysctl -n machdep.cpu.brand_string 2>/dev/null)  cores=$(sysctl -n hw.ncpu 2>/dev/null)  mem_gb=$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1073741824 ))"
  echo "node=$(node --version)  python=$(python3 --version 2>&1)  livekit-server=$(livekit-server --version 2>&1 | head -1)"
  /Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --version 2>/dev/null; echo "llm_model=$(grep -E '^LLM_MODEL=' .env | cut -d= -f2)"; } > "$DIR/env.txt"

wait_for() { for _ in $(seq 1 60); do eval "$1" >/dev/null 2>&1 && return 0; sleep 1; done; echo "WARNING: timed out waiting for: $2"; return 1; }

if [ "$SETUP" = A ]; then
  (cd tutor-browser && nohup node --env-file=../.env server.js > "$DIR/server.log" 2>&1 &)
  wait_for "curl -sf localhost:5173/" "node server"; URL=http://localhost:5173
else
  (nohup livekit-server --dev > "$DIR/livekit-server.log" 2>&1 &); sleep 2
  (cd tutor-livekit && nohup env -u LLM_REASONING uv run python -m agent.agent dev > "$DIR/agent.log" 2>&1 &)
  (cd tutor-livekit && nohup uv run python server.py > "$DIR/web.log" 2>&1 &)
  wait_for "curl -sf localhost:5174/" "token server"; wait_for "grep -q 'registered worker' '$DIR/agent.log'" "agent registration"; URL=http://localhost:5174
fi

sleep $([ "$SETUP" = C ] && echo 10 || echo 3)  # let start-up work (model loading) finish before the idle baseline begins
echo
echo "Setup $SETUP is up. Logs: $DIR"
echo ">>> Open $URL now, press Start, and run your session. CPU sampling follows it and stops a few seconds after the lesson ends (max ${SECS}s)."
echo ">>> (The seconds before you press Start are recorded as the idle baseline; the first 10 s of sampling are ignored as warm-up.)"
echo
START_MS=$(python3 -c "import time;print(int(time.time()*1000))")
( cd tutor-livekit && uv run --with psutil python ../scripts/sample_cpu.py --label "$SETUP" --seconds "$SECS" --out "$DIR/cpu.jsonl" ) &
SPID=$!
while kill -0 $SPID 2>/dev/null; do
  if python3 scripts/_lesson_done.py "$START_MS" "$SETUP"; then sleep 6; pkill -f "sample_cpu.py --label $SETUP" 2>/dev/null; break; fi
  sleep 3
done
wait $SPID 2>/dev/null

mkdir -p "$DIR/metrics"; cp metrics/*.jsonl "$DIR/metrics/" 2>/dev/null
cp "$DIR/cpu.jsonl" "metrics/cpu-$SETUP.jsonl"
echo "Done. Archived to $DIR   (services are still running; stop them with: pkill -f 'agent.agent dev'; pkill -f server.js; pkill livekit-server)"
echo "Next: python3 scripts/compare_report.py"
