// Standalone tick worker. Pings the web service's /api/public/tick every
// 30s so bots keep advancing independently of the web process — this is
// the "Background Worker" in the two-service VPS architecture: it runs as
// its own PM2-managed process, so restarting/redeploying the web service
// never interrupts it. Zero dependencies, unchanged core logic from the
// Render deployment — only graceful shutdown and a heartbeat file are new,
// both purely for production process management, not trading behavior.
//
// Env vars:
//   TICK_URL    e.g. http://127.0.0.1:3000/api/public/tick (same host, since
//               both services now run on one VPS — see .env.example)
//   TICK_SECRET must match the web service's TICK_SECRET
//   INTERVAL_MS optional, default 30000

const fs = require("node:fs");
const path = require("node:path");

const TICK_URL = process.env.TICK_URL;
const TICK_SECRET = process.env.TICK_SECRET;
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 30_000);

if (!TICK_URL || !TICK_SECRET) {
  console.error("worker.js: TICK_URL and TICK_SECRET env vars are required");
  process.exit(1);
}

// Heartbeat file: lets a health-check script (see deploy/healthcheck.sh) or
// `pm2 describe ladr-worker` confirm the worker is actually ticking, not
// just that the process happens to be alive. Written to the same ./data
// directory the bot engine already uses, with the same writable-dir
// fallback logic so it works in any deployment environment.
function heartbeatDir() {
  for (const dir of [path.join(process.cwd(), "data"), "/tmp/ladr-worker"]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch { /* try next */ }
  }
  return "/tmp";
}
const HEARTBEAT_FILE = path.join(heartbeatDir(), "worker-heartbeat.json");
function writeHeartbeat(status, detail) {
  try {
    fs.writeFileSync(HEARTBEAT_FILE, JSON.stringify({ status, detail, at: new Date().toISOString(), pid: process.pid }, null, 2));
  } catch (e) {
    console.error(`Failed to write heartbeat: ${e.message}`);
  }
}

async function tick() {
  try {
    const res = await fetch(TICK_URL, { method: "POST", headers: { "x-tick-secret": TICK_SECRET } });
    const body = await res.text();
    console.log(`[${new Date().toISOString()}] ${res.status} ${body}`);
    writeHeartbeat(res.ok ? "ok" : "error", `HTTP ${res.status}: ${body.slice(0, 200)}`);
  } catch (e) {
    console.error(`[${new Date().toISOString()}] tick failed: ${e.message}`);
    writeHeartbeat("error", e.message);
  }
}

const timer = setInterval(tick, INTERVAL_MS);
tick();

// Graceful shutdown — PM2 sends SIGINT by default (configurable), and
// systemd/PM2-on-reboot sends SIGTERM on service stop. Either way, stop
// the timer and exit cleanly instead of being killed mid-tick.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received — worker shutting down gracefully`);
  clearInterval(timer);
  writeHeartbeat("stopped", `received ${signal}`);
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// Same defensive stance as server.js: never let an unexpected error kill
// the whole worker process — log it and keep ticking.
process.on("uncaughtException", (e) => console.error("uncaughtException:", e));
process.on("unhandledRejection", (e) => console.error("unhandledRejection:", e));
