// PM2 ecosystem config — defines the two independent services described in
// the deployment brief: a web service and a background worker, both
// running continuously on one VPS, each independently restartable.
//
// IMPORTANT — do not change `instances`/`exec_mode` on ladr-web:
// lib.js persists bot state to ./data/bots.json using an in-process async
// mutex (withLock) to serialize concurrent read-modify-write operations.
// That mutex only works within a single Node process. Running ladr-web in
// PM2 "cluster" mode (or with instances > 1) would spin up multiple
// processes each with their OWN mutex and OWN in-memory cache, so two
// instances could race on the same file and corrupt bot state — exactly
// the "bots flicker" class of bug that was already hunted down and fixed
// once for a single-process deployment. Keep both apps at instances: 1,
// exec_mode: "fork".
//
// Usage:
//   pm2 start ecosystem.config.js --env production
//   pm2 save                        # persist the process list
//   pm2 startup                     # print the systemd command to run once,
//                                    # so PM2 (and these apps) start on reboot

const path = require("path");

module.exports = {
  apps: [
    {
      name: "ladr-web",
      script: "server.js",
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork", // see note above — never "cluster" for this app
      autorestart: true,
      max_restarts: 20, // give up escalating restarts after 20 crashes in a row...
      min_uptime: "15s", // ...but only count a restart as a "crash" if it died within 15s
      restart_delay: 2000, // wait 2s before the first restart attempt
      exp_backoff_restart_delay: 100, // then back off exponentially on repeated crashes
      max_memory_restart: "400M", // safety net against a memory leak; adjust for your VPS size
      watch: false, // never watch/reload on file change in production
      kill_timeout: 12000, // give server.js's own graceful-shutdown handler room to finish
      wait_ready: false,
      env: {
        NODE_ENV: "production",
      },
      env_production: {
        NODE_ENV: "production",
      },
      out_file: path.join(__dirname, "logs", "web-out.log"),
      error_file: path.join(__dirname, "logs", "web-error.log"),
      merge_logs: true,
      log_date_format: "YYYY-MM-DD HH:mm:ss Z",
      time: true,
    },
    {
      name: "ladr-worker",
      script: "worker.js",
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork", // a second copy would just double-tick — harmless but pointless; keep at 1
      autorestart: true,
      max_restarts: 20,
      min_uptime: "15s",
      restart_delay: 2000,
      exp_backoff_restart_delay: 100,
      max_memory_restart: "150M",
      watch: false,
      kill_timeout: 8000,
      env: {
        NODE_ENV: "production",
      },
      env_production: {
        NODE_ENV: "production",
      },
      out_file: path.join(__dirname, "logs", "worker-out.log"),
      error_file: path.join(__dirname, "logs", "worker-error.log"),
      merge_logs: true,
      log_date_format: "YYYY-MM-DD HH:mm:ss Z",
      time: true,
    },
  ],
};
