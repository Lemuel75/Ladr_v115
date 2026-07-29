// Minimal service worker — exists primarily to satisfy Chrome's PWA
// installability requirement (a registered SW with a fetch handler).
// Deliberately does NOT cache /api/* responses: this is a live trading app,
// and serving stale bot state, prices, or positions from a cache would be
// actively harmful, not just inconvenient. Only the static app shell
// (this HTML page, icons, manifest) is cached, and even that is
// network-first so a live connection always wins over the cache.

const CACHE_NAME = "ladr-shell-v1";
const SHELL_ASSETS = ["/", "/manifest.json", "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // Never touch API calls — always go straight to the network, live data only.
  if (url.pathname.startsWith("/api/")) return;

  // Network-first for the app shell: try live first, fall back to the
  // cached shell only if the network is genuinely unavailable.
  if (event.request.method === "GET" && SHELL_ASSETS.includes(url.pathname)) {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          return res;
        })
        .catch(() => caches.match(event.request))
    );
  }
});
