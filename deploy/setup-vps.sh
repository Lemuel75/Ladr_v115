#!/usr/bin/env bash
# One-shot bootstrap for a fresh Ubuntu VPS (tested against Ubuntu 22.04/24.04
# conventions; adjust package names if your AIC Cloud image differs).
#
# What this does, in order:
#   1. System packages + Node.js (via NodeSource) + PM2 + Nginx
#   2. A dedicated, unprivileged `ladr` system user to run the app (never root)
#   3. UFW firewall allowing only SSH/HTTP/HTTPS
#   4. .env from .env.example (you still fill in the real secrets)
#   5. PM2 process list started from ecosystem.config.js, saved, and
#      registered to start automatically on reboot
#   6. Nginx site enabled, pointing at the Node app
#
# Run from the project root as a user with sudo:
#   chmod +x deploy/setup-vps.sh
#   ./deploy/setup-vps.sh
#
# Safe to re-run — every step is idempotent (checks before it acts).

set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_USER="ladr"
NODE_MAJOR="20"

echo "==> ladr VPS setup starting in ${APP_DIR}"

# ---------------------------------------------------------------------------
# 1. System packages + Node.js + PM2 + Nginx
# ---------------------------------------------------------------------------
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed 's/^v//' | cut -d. -f1)" -lt "${NODE_MAJOR}" ]]; then
  echo "==> Installing Node.js ${NODE_MAJOR}.x via NodeSource"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | sudo -E bash -
  sudo apt-get install -y nodejs
else
  echo "==> Node.js already installed: $(node -v)"
fi

if ! command -v pm2 >/dev/null 2>&1; then
  echo "==> Installing PM2 globally"
  sudo npm install -g pm2
else
  echo "==> PM2 already installed: $(pm2 --version)"
fi

if ! command -v nginx >/dev/null 2>&1; then
  echo "==> Installing Nginx"
  sudo apt-get update
  sudo apt-get install -y nginx
else
  echo "==> Nginx already installed"
fi

if ! command -v ufw >/dev/null 2>&1; then
  sudo apt-get install -y ufw
fi

# ---------------------------------------------------------------------------
# 2. Dedicated non-root user (secure process management — never run Node as root)
# ---------------------------------------------------------------------------
if ! id -u "${APP_USER}" >/dev/null 2>&1; then
  echo "==> Creating system user '${APP_USER}'"
  sudo useradd --system --create-home --shell /bin/bash "${APP_USER}"
else
  echo "==> User '${APP_USER}' already exists"
fi

sudo mkdir -p "${APP_DIR}/data" "${APP_DIR}/logs"
sudo chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}"

# ---------------------------------------------------------------------------
# 3. Firewall — only SSH, HTTP, HTTPS reach this box; Node's own port (3000)
#    is only ever reached via Nginx on localhost, never exposed directly.
# ---------------------------------------------------------------------------
echo "==> Configuring UFW firewall"
sudo ufw allow OpenSSH >/dev/null
sudo ufw allow "Nginx Full" >/dev/null
sudo ufw --force enable

# ---------------------------------------------------------------------------
# 4. .env
# ---------------------------------------------------------------------------
if [[ ! -f "${APP_DIR}/.env" ]]; then
  echo "==> Creating .env from .env.example — YOU MUST EDIT THIS before bots will work"
  cp "${APP_DIR}/.env.example" "${APP_DIR}/.env"
  chmod 600 "${APP_DIR}/.env"
  # Auto-generate a TICK_SECRET so the two services can talk to each other
  # out of the box; MUDREX_API_SECRET and GROQ_API_KEY still need a human.
  GENERATED_SECRET="$(openssl rand -hex 32)"
  sed -i "s|^TICK_SECRET=.*|TICK_SECRET=${GENERATED_SECRET}|" "${APP_DIR}/.env"
  sudo chown "${APP_USER}:${APP_USER}" "${APP_DIR}/.env"
  echo "    Generated a random TICK_SECRET automatically."
  echo "    !! Edit ${APP_DIR}/.env now and set MUDREX_API_SECRET (and optionally GROQ_API_KEY) before starting bots in LIVE mode."
else
  echo "==> .env already exists, leaving it untouched"
fi

# ---------------------------------------------------------------------------
# 5. Start both services under PM2, as the ladr user, with .env loaded
# ---------------------------------------------------------------------------
echo "==> Starting ladr-web and ladr-worker under PM2"
sudo -u "${APP_USER}" bash -c "
  set -a
  source '${APP_DIR}/.env'
  set +a
  cd '${APP_DIR}'
  pm2 delete ecosystem.config.js 2>/dev/null || true
  pm2 start ecosystem.config.js --env production
  pm2 save
"

# Register PM2 to resurrect the process list on reboot. `pm2 startup` prints
# a systemd command that must run as root — running it here directly.
echo "==> Registering PM2 to start on system boot"
STARTUP_CMD="$(sudo -u "${APP_USER}" pm2 startup systemd -u "${APP_USER}" --hp "/home/${APP_USER}" | tail -n 1)"
if [[ "${STARTUP_CMD}" == sudo* ]]; then
  eval "${STARTUP_CMD}"
else
  echo "    Could not auto-detect the pm2 startup command — run this manually:"
  echo "    sudo -u ${APP_USER} pm2 startup systemd -u ${APP_USER} --hp /home/${APP_USER}"
fi

# ---------------------------------------------------------------------------
# 6. Nginx site
# ---------------------------------------------------------------------------
echo "==> Installing Nginx site config"
sudo cp "${APP_DIR}/deploy/nginx-ladr.conf" /etc/nginx/sites-available/ladr
sudo ln -sf /etc/nginx/sites-available/ladr /etc/nginx/sites-enabled/ladr
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
sudo systemctl enable nginx

echo ""
echo "==> Done."
echo "    1. Edit ${APP_DIR}/.env and set MUDREX_API_SECRET (required for live trading; paper bots work without it)."
echo "    2. Edit deploy/nginx-ladr.conf's server_name to your real domain, then: sudo nginx -t && sudo systemctl reload nginx"
echo "    3. Optional HTTPS: sudo apt install -y certbot python3-certbot-nginx && sudo certbot --nginx -d your-domain.example.com"
echo "    4. After editing .env, restart both services to pick it up: sudo -u ${APP_USER} bash -c \"cd ${APP_DIR} && set -a && source .env && set +a && pm2 restart ecosystem.config.js --update-env\""
echo "    5. Check status any time: sudo -u ${APP_USER} pm2 list   /   sudo -u ${APP_USER} pm2 logs"
