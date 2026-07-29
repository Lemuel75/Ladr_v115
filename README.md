# ladr

A Mudrex Futures trading console with DCA/Grid bots, live INR/USDT trading,
positions, orders, P&L history, AI-assisted presets, and a multi-timeframe
Smart Trade Filter.

**Stack: plain Node.js + one HTML file. Zero npm dependencies, no build
step, no framework.** The core app is 6 files:

```
server.js         Node http server + JSON API (no Express, no framework)
lib.js            Mudrex API client + bot engine
strategyEngine.js Multi-timeframe analysis + Groq decision + validation
indicators.js     Pure technical-indicator math (EMA/RSI/MACD/ATR/etc.)
public/index.html Entire frontend — HTML, CSS, JS in one file
worker.js         Background tick worker — runs as its own PM2 process, see DEPLOYMENT.md
package.json      Metadata only — dependencies: {}
Dockerfile        Optional — this app is deployed via PM2 on a VPS by
                  default now (see DEPLOYMENT.md); Docker still works if
                  you'd rather containerize it instead.
```

This used to be a React + TanStack Start + Vite + Tailwind + Radix/shadcn
app with 100+ files and a Cloudflare-Workers-flavored build pipeline. None
of that was doing anything a plain server + one HTML page couldn't: the UI
is a handful of polling tables, a form, and a couple of buttons. Dropping
the framework means:

- `npm install` is instant (there's nothing to install)
- no build step — edit `public/index.html` and refresh
- no CSS ever fails to load, because there's no separate CSS file to 404 —
  it's inlined in the page
- runs identically everywhere: a VPS, a Raspberry Pi, `node server.js`
  on your laptop

## Run locally

```
node server.js
```

Opens on `http://localhost:3000`. Set `MUDREX_API_SECRET` as an env var, or
paste it into the "Connect to Mudrex" box in the UI (runtime-only, not
persisted — the env var is the source of truth across restarts). Bots run
in paper mode with zero setup; live trading needs the Mudrex secret.

## Deploying

**Full guide: [DEPLOYMENT.md](./DEPLOYMENT.md).** Short version: this runs
as two independent [PM2](https://pm2.keymetrics.io/)-managed processes on a
single Ubuntu VPS —

- **`ladr-web`** (`server.js`) — the dashboard, the REST API, and the
  `/api/public/tick` endpoint the worker calls.
- **`ladr-worker`** (`worker.js`) — pings the tick endpoint every 30s so
  bots keep advancing independently of the web process; restarting one
  never affects the other.

```
./deploy/setup-vps.sh     # one-time: installs Node/PM2/Nginx, starts both services
./deploy/deploy.sh        # redeploy after pulling new code
```

`ecosystem.config.js` defines both processes (autorestart, crash backoff,
production logging to `./logs/`); `deploy/nginx-ladr.conf` reverse-proxies
Nginx to the Node app; `deploy/healthcheck.sh` checks both services for
cron/uptime-monitor use. See DEPLOYMENT.md for the complete walkthrough,
including TLS via Certbot and PM2's reboot-persistence setup.

## Bot state

On this VPS setup, **`ladr-worker` is the intended, always-on ticker** —
it's a real independent process (not just an in-process timer), so
restarting `ladr-web` for a deploy never interrupts bot ticking. The web
service can *also* self-tick every 30s as a fallback (`SELF_TICK_MS`,
default `0` in `.env.example` for this deployment since the dedicated
worker already covers it) — both can safely run at once if you want the
redundancy; `tickAllRunning()` is safe to call concurrently.

Bots and their logs persist to `./data/bots.json` (falls back to
`/tmp/mudrex-bots/bots.json` if `./data` isn't writable — this internal
path string is unchanged from before the migration). On the VPS this is
just a local directory — no external volume needed, but back it up if you
care about bot history surviving a lost disk.

## API

All under `/api`:

| Route | Method | Notes |
|---|---|---|
| `/status` | GET | connection status |
| `/connect` | POST | `{ secret }` runtime override |
| `/wallet?currency=` | GET | spot + futures balances |
| `/assets?currency=&limit=` | GET | market list |
| `/positions?currency=` | GET | open positions |
| `/positions/:id/close` | POST | close a position |
| `/positions/history?currency=` | GET | closed positions |
| `/orders/open?currency=` | GET | open orders |
| `/orders/:id/cancel` | POST | `{ currency }` |
| `/orders/history?currency=` | GET | order history |
| `/bots` | GET / POST | list / create |
| `/bots/:id` | DELETE | delete |
| `/bots/:id/start` `/bots/:id/stop` | POST | |
| `/tick` | POST | manual tick from the UI |
| `/public/tick` | POST | header `x-tick-secret`, called by `worker.js` |
