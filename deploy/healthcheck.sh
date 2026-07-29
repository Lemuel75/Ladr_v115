#!/usr/bin/env bash
# Health check for both ladr services. Exits 0 if healthy, 1 if not, and
# prints a one-line summary either way — designed to be run from cron or an
# external uptime monitor (e.g. `*/5 * * * * /path/to/healthcheck.sh || mail -s "ladr down" you@example.com`).
#
# Checks:
#   1. ladr-web:    GET /health returns HTTP 200
#   2. ladr-worker: its heartbeat file (written every tick) is recent and
#                   its last tick succeeded — a process can be "alive" per
#                   PM2 while still failing every tick, so PM2's own status
#                   isn't enough on its own.

set -uo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-3000}"
HEARTBEAT_FILE="${APP_DIR}/data/worker-heartbeat.json"
MAX_HEARTBEAT_AGE_SEC=90  # worker ticks every 30s by default — 90s = missed 2+ ticks

ok=true

# 1. Web health endpoint
if curl -fsS --max-time 5 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
  echo "[OK]   ladr-web:    /health responded"
else
  echo "[FAIL] ladr-web:    /health did not respond on port ${PORT}"
  ok=false
fi

# 2. Worker heartbeat freshness + last status
if [[ -f "${HEARTBEAT_FILE}" ]]; then
  hb_at=$(node -pe "JSON.parse(require('fs').readFileSync('${HEARTBEAT_FILE}','utf8')).at" 2>/dev/null || echo "")
  hb_status=$(node -pe "JSON.parse(require('fs').readFileSync('${HEARTBEAT_FILE}','utf8')).status" 2>/dev/null || echo "")
  if [[ -n "${hb_at}" ]]; then
    age=$(node -pe "Math.floor((Date.now() - new Date('${hb_at}').getTime())/1000)" 2>/dev/null || echo "999999")
    if [[ "${age}" -le "${MAX_HEARTBEAT_AGE_SEC}" && "${hb_status}" == "ok" ]]; then
      echo "[OK]   ladr-worker: last tick ${age}s ago, status=${hb_status}"
    else
      echo "[FAIL] ladr-worker: last tick ${age}s ago, status=${hb_status} (stale or erroring)"
      ok=false
    fi
  else
    echo "[FAIL] ladr-worker: heartbeat file unreadable"
    ok=false
  fi
else
  echo "[FAIL] ladr-worker: no heartbeat file yet at ${HEARTBEAT_FILE}"
  ok=false
fi

if [[ "${ok}" == true ]]; then
  exit 0
else
  exit 1
fi
