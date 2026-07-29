#!/usr/bin/env bash
# Redeploy script — run this after pulling new code to the VPS.
#
#   ./deploy/deploy.sh
#
# ladr-web uses `pm2 reload` (not `restart`): PM2 starts the new process and
# waits for it to be ready before killing the old one, so in-flight HTTP
# requests aren't dropped. ladr-worker just restarts — a single missed tick
# is harmless (the next one runs 30s later, and the bot engine tolerates
# ticks arriving late or overlapping already).
#
# Zero dependencies to install (package.json has none), so there is
# deliberately no `npm install` step — if that ever changes, add it back in
# before the pm2 reload line.

set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${APP_DIR}"

echo "==> Pulling latest code"
if [[ -d .git ]]; then
  git pull --ff-only
else
  echo "    (not a git checkout — skipping pull; copy new files in yourself first)"
fi

echo "==> Verifying syntax before touching the running processes"
node -c server.js
node -c lib.js
node -c worker.js
node -c strategyEngine.js
node -c indicators.js
node -c ecosystem.config.js
echo "    Syntax OK."

echo "==> Reloading ladr-web (zero-downtime) and restarting ladr-worker"
set -a
source .env
set +a
pm2 reload ladr-web --update-env
pm2 restart ladr-worker --update-env
pm2 save

echo "==> Done. Current status:"
pm2 list
