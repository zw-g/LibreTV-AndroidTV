#!/usr/bin/env bash
# Start LibreTV in the background (macOS / Linux). Log: libretv.log, pid: libretv.pid.
# Settings: .env (PASSWORD, optional PORT). Catalog: sources.txt.
# Foreground, Windows or a service manager: node scripts/home-server.mjs
set -u
cd "$(dirname "$0")" || exit 1
PIDF=libretv.pid
LOG=libretv.log

if [ -f "$PIDF" ] && kill -0 "$(cat "$PIDF")" 2>/dev/null; then
  echo "LibreTV is already running (pid $(cat "$PIDF")). Restart with: ./stop.sh && ./start.sh"
  exit 0
fi
command -v node >/dev/null 2>&1 || { echo "node not found: install Node.js 22 or newer"; exit 1; }

nohup node scripts/home-server.mjs >"$LOG" 2>&1 </dev/null &
echo $! >"$PIDF"

for _ in $(seq 1 180); do
  if grep -q '^\[libretv\] ready' "$LOG" 2>/dev/null; then
    grep '^\[libretv\]' "$LOG"
    exit 0
  fi
  if ! kill -0 "$(cat "$PIDF")" 2>/dev/null; then
    echo "LibreTV exited during start-up. Last lines of $LOG:"
    tail -n 20 "$LOG"
    rm -f "$PIDF"
    exit 1
  fi
  sleep 1
done
echo "LibreTV is running but did not report ready within 180 s; see $LOG"
exit 1
