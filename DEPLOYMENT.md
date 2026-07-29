# Deploying ladr on an Ubuntu VPS (AIC Cloud or any other provider)

This replaces the old Render/Railway deployment. The app itself is
unchanged — same `server.js`, same `lib.js`, same trading logic, same API
routes, same frontend. Only the *hosting* moved: from two managed PaaS
services to two PM2-managed processes on one Ubuntu VPS you control.

## Architecture

```
┌─────────────────────────── Ubuntu VPS ───────────────────────────┐
│                                                                    │
│   Nginx (80/443) ──proxy──> ladr-web  (server.js, PM2, port 3000) │
│                                  │                                 │
│                                  │ POST /api/public/tick          │
│                                  │ (x-tick-secret header)         │
│                                  │                                 │
│                              ladr-worker (worker.js, PM2)          │
│                              — ticks every 30s, independently —   │
│                                                                    │
│   Both processes: PM2-managed, autorestart, survive reboot        │
│   Bot state: ./data/bots.json (same file-based store as before)   │
└────────────────────────────────────────────────────────────────────┘
```

`ladr-web` and `ladr-worker` are two independent PM2 processes. Restarting
or redeploying one never affects the other — this is the actual requirement
this migration was built around, and it's been verified directly: restarting
`ladr-web` leaves `ladr-worker`'s uptime and tick cadence completely
untouched.

**Do not run `ladr-web` in PM2 cluster mode / with more than 1 instance.**
`lib.js` persists bot state to `./data/bots.json` using an in-process mutex
to serialize concurrent writes. That mutex only protects against races
*within one process* — running multiple instances would give each one its
own mutex and its own in-memory cache, and two instances writing to the same
file at once would silently corrupt bot state. `ecosystem.config.js` is
already set to `instances: 1, exec_mode: "fork"` for both apps; leave it
that way.

## One-time setup

```bash
git clone <your-repo-url> ladr && cd ladr
# or: rsync/scp the project directory to the VPS if you're not using git

chmod +x deploy/*.sh
./deploy/setup-vps.sh
```

`setup-vps.sh` is idempotent (safe to re-run) and does the following:

1. Installs Node.js 20.x (via NodeSource), PM2, and Nginx if not already present
2. Creates a dedicated, unprivileged `ladr` system user — the app never runs as root
3. Configures UFW to allow only SSH, HTTP, and HTTPS
4. Copies `.env.example` → `.env`, generates a random `TICK_SECRET` automatically,
   and locks the file to `chmod 600`
5. Starts both PM2 processes from `ecosystem.config.js` and registers them
   to auto-start on reboot (`pm2 startup` + `pm2 save`)
6. Installs and enables the Nginx reverse-proxy site

**After it finishes, you still need to:**

1. Edit `.env` and set `MUDREX_API_SECRET` (required for live trading —
   paper-mode bots work without it) and optionally `GROQ_API_KEY` for the
   Smart Trade Filter / AI presets.
2. Edit `deploy/nginx-ladr.conf`'s `server_name` to your real domain (or
   leave as the VPS's IP if you don't have one yet), then:
   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```
3. Restart both services to pick up the `.env` changes:
   ```bash
   sudo -u ladr bash -c "cd $(pwd) && set -a && source .env && set +a && pm2 restart ecosystem.config.js --update-env"
   ```
4. (Recommended) Get a real TLS certificate:
   ```bash
   sudo apt install -y certbot python3-certbot-nginx
   sudo certbot --nginx -d your-domain.example.com
   ```

## Day-to-day operations

```bash
pm2 list                    # status of both services
pm2 logs                    # tail both services' logs live
pm2 logs ladr-web           # just the web service
pm2 logs ladr-worker        # just the worker
pm2 restart ladr-web        # restart web only — worker keeps running
pm2 restart ladr-worker     # restart worker only — web keeps running
pm2 monit                   # live CPU/memory dashboard
```

Logs are written to `./logs/{web,worker}-{out,error}.log` (configured in
`ecosystem.config.js`), not PM2's default `~/.pm2/logs`, so they live
alongside the app and are easy to find. Install log rotation so they don't
grow unbounded:

```bash
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 20M
pm2 set pm2-logrotate:retain 14
```

## Redeploying new code

```bash
./deploy/deploy.sh
```

Pulls the latest code (if it's a git checkout), syntax-checks every file
*before* touching the running processes, then `pm2 reload`s `ladr-web`
(zero-downtime — PM2 starts the new process and waits for it before killing
the old one) and restarts `ladr-worker` (a single missed tick is harmless).

## Health checks

- `GET /health` on the web service (already built into `server.js`) —
  what Nginx and any uptime monitor should hit.
- `deploy/healthcheck.sh` checks *both* services in one shot: the web
  `/health` endpoint, and the worker's heartbeat file
  (`./data/worker-heartbeat.json`, updated every tick) — this catches the
  case where the worker process is technically "running" per PM2 but has
  been failing every tick (e.g. wrong `TICK_SECRET`). Wire it into cron:
  ```bash
  crontab -e
  # add:
  */5 * * * * /path/to/ladr/deploy/healthcheck.sh || echo "ladr unhealthy" | mail -s "ladr alert" you@example.com
  ```

## Automatic restart after crashes / after reboot

- **Crashes:** PM2's `autorestart: true` (set in `ecosystem.config.js` for
  both apps) restarts a crashed process automatically, with exponential
  backoff after repeated failures so a persistent crash-loop doesn't hammer
  the box.
- **Reboot:** `pm2 startup` (run once by `setup-vps.sh`) installs a systemd
  unit that runs `pm2 resurrect` on boot, restoring exactly the process list
  saved by `pm2 save`. If you ever add/remove a PM2 process, run `pm2 save`
  again afterward so the saved list stays current.

## Graceful shutdown

Both `server.js` and `worker.js` handle `SIGTERM`/`SIGINT` directly: they
stop accepting new work, let anything in-flight finish, and exit cleanly
rather than being killed mid-request or mid-tick. PM2 sends these signals on
`pm2 stop`/`pm2 restart`/`pm2 reload`, and `kill_timeout` in
`ecosystem.config.js` (12s for web, 8s for worker) gives that shutdown
handler room to finish before PM2 force-kills the process.

## What changed vs. the Render/Railway setup

| Then (Render/Railway) | Now (VPS) |
|---|---|
| `render.yaml` / `railway.json` | removed — no longer applicable |
| Two managed services, billed separately | Two PM2 processes, one VPS |
| Render Disk / Railway Volume for `./data` | a local directory on the VPS |
| `TICK_URL` = public HTTPS URL | `TICK_URL` = `http://127.0.0.1:3000/...` (same box) |
| Platform-managed TLS | Nginx + Certbot |
| Platform-managed restarts | PM2 `autorestart` + `pm2 startup` |
| Platform health checks | `GET /health` + `deploy/healthcheck.sh` |

Nothing about the bot engine, the Mudrex API client, the Smart Trade Filter,
the API routes, or the frontend changed. `Dockerfile` is left in place and
still works if you'd rather containerize instead of using PM2 directly —
it's not required for this deployment path, just kept as an option.
