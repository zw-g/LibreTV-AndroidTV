#!/usr/bin/env bash
# Stop the LibreTV server started by ./start.sh
set -u
cd "$(dirname "$0")" || exit 1
PIDF=libretv.pid

if [ ! -f "$PIDF" ]; then
  echo "LibreTV is not running (no $PIDF)"
  exit 0
fi
PID=$(cat "$PIDF")
if kill -0 "$PID" 2>/dev/null; then
  kill "$PID" # the launcher passes SIGTERM on to the Next.js server
  for _ in $(seq 1 30); do
    kill -0 "$PID" 2>/dev/null || break
    sleep 0.5
  done
  if kill -0 "$PID" 2>/dev/null; then
    pkill -9 -P "$PID" 2>/dev/null
    kill -9 "$PID" 2>/dev/null
  fi
fi
rm -f "$PIDF"
echo "LibreTV stopped"
exit 0
