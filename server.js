// Mudrex Trading Console — server. Plain Node.js `http`, zero npm
// dependencies, no build step. Run with: node server.js
//
// Serves:
//   GET  /health                     -> liveness check, always 200 (no deps, no auth)
//   GET  /                          -> public/index.html (the whole UI)
//   GET  /api/status                -> connection status
//   POST /api/connect               -> { secret } runtime override
//   GET  /api/wallet?currency=
//   GET  /api/assets?currency=&limit=
//   GET  /api/klines?symbol=&aggregation=&bars=  -> candles for the live chart
//   GET  /api/positions?currency=
//   GET  /api/orders/open?currency=
//   GET  /api/orders/history?currency=
//   GET  /api/positions/history?currency=
//   POST /api/positions/:id/close
//   POST /api/orders/:id/cancel     -> { currency }
//   GET  /api/bots
//   POST /api/bots                  -> create
//   DELETE /api/bots/:id
//   POST /api/bots/:id/start
//   POST /api/bots/:id/stop
//   POST /api/tick                  -> manual tick (from the UI)
//   POST /api/public/tick           -> external cron tick, header x-tick-secret

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const {
  MudrexError,
  getMudrex,
  listBots,
  createBot,
  deleteBot,
  setStatus,
  tickAllRunning,
  adjustQuantity,
  getUsdInrRate,
  toUsdtAmount,
  fromUsdtAmount,
  getDemoWallet,
  resetDemoWallet,
  DEFAULT_FEE_PCT,
  breakEvenMovePct,
  getPublicPrice,
} = require("./lib");
const marketFeed = require("./marketFeed");
const { runSmartFilter, getMarketSentiment, scanExpertPicks, getRegimeVerdict, expertChat, callDualProvider, REGIME_MODELS } = require("./strategyEngine");

const PORT = Number(process.env.PORT || 3000);
const INDEX_HTML = fs.readFileSync(path.join(__dirname, "public", "index.html"));

// Static PWA assets — an explicit allowlist (not a general static-file
// server) so there's no path-traversal surface. Loaded once at startup,
// same pattern as INDEX_HTML above.
const STATIC_ASSETS = {
  "/manifest.json": { file: "manifest.json", type: "application/manifest+json" },
  "/sw.js": { file: "sw.js", type: "application/javascript" },
  "/icons/icon-192.png": { file: "icons/icon-192.png", type: "image/png" },
  "/icons/icon-512.png": { file: "icons/icon-512.png", type: "image/png" },
  "/icons/icon-maskable-512.png": { file: "icons/icon-maskable-512.png", type: "image/png" },
  "/icons/apple-touch-icon.png": { file: "icons/apple-touch-icon.png", type: "image/png" },
};
const STATIC_CACHE = {};
for (const [route, meta] of Object.entries(STATIC_ASSETS)) {
  try {
    STATIC_CACHE[route] = { data: fs.readFileSync(path.join(__dirname, "public", meta.file)), type: meta.type };
  } catch (e) {
    console.error(`Failed to load static asset ${meta.file}:`, e.message);
  }
}

function mask(secret) {
  if (!secret) return null;
  if (secret.length <= 8) return "••••••••";
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== "string" && !Buffer.isBuffer(body);
  const payload = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, {
    "content-type": isJson ? "application/json" : "text/html; charset=utf-8",
    // Standard production hardening headers. None of these change any
    // existing response body or status code — purely defensive metadata.
    "x-content-type-options": "nosniff",
    "x-frame-options": "SAMEORIGIN",
    "referrer-policy": "strict-origin-when-cross-origin",
    ...headers,
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) req.destroy(); // 1MB guard
    });
    req.on("end", () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

// Validates a bot-creation payload before it ever reaches the engine. This
// is deliberately permissive: it only rejects shapes that would otherwise
// fail deep inside the tick engine with a much less clear error (or, worse,
// silently produce NaN/undefined behavior). Every field the existing UI
// already sends passes through unchanged — this adds a clearer 400 for
// malformed input, it does not narrow what already works.
function validateBotPayload(body) {
  if (!body || typeof body !== "object") return "Request body must be a JSON object";
  if (!body.symbol || typeof body.symbol !== "string") return "symbol is required";
  if (!["DCA", "GRID", "SCALPER"].includes(body.strategy)) return "strategy must be 'DCA', 'GRID', or 'SCALPER'";
  if (body.side && !["LONG", "SHORT"].includes(body.side)) return "side must be 'LONG' or 'SHORT'";
  if (body.mode && !["PAPER", "LIVE"].includes(body.mode)) return "mode must be 'PAPER' or 'LIVE'";
  if (body.leverage != null && (!Number.isFinite(Number(body.leverage)) || Number(body.leverage) <= 0)) return "leverage must be a positive number";
  if (body.strategy === "DCA") {
    const d = body.dca;
    if (!d || typeof d !== "object") return "dca parameters are required for a DCA bot";
    const nums = ["baseOrderAmount", "safetyOrderAmount", "maxSafetyOrders", "priceDeviationPct", "takeProfitPct"];
    for (const key of nums) {
      if (d[key] == null || !Number.isFinite(Number(d[key]))) return `dca.${key} must be a number`;
    }
    if (Number(d.baseOrderAmount) <= 0) return "dca.baseOrderAmount must be greater than 0";
  }
  if (body.strategy === "GRID") {
    const g = body.grid;
    if (!g || typeof g !== "object") return "grid parameters are required for a GRID bot";
    const nums = ["lowerPrice", "upperPrice", "gridCount", "amountPerGrid"];
    for (const key of nums) {
      if (g[key] == null || !Number.isFinite(Number(g[key]))) return `grid.${key} must be a number`;
    }
    if (Number(g.lowerPrice) >= Number(g.upperPrice)) return "grid.lowerPrice must be less than grid.upperPrice";
    if (Number(g.gridCount) < 2) return "grid.gridCount must be at least 2";
    if (Number(g.amountPerGrid) <= 0) return "grid.amountPerGrid must be greater than 0";
    if (g.mode && !["directional", "reversal"].includes(g.mode)) return "grid.mode must be 'directional' or 'reversal'";
  }
  if (body.strategy === "SCALPER") {
    const s = body.scalper;
    if (!s || typeof s !== "object") return "scalper parameters are required for a SCALPER bot";
    if (s.timeframe && !["1m", "3m", "5m"].includes(s.timeframe)) return "scalper.timeframe must be '1m', '3m', or '5m'";
    if (s.amountPerTrade == null || !Number.isFinite(Number(s.amountPerTrade)) || Number(s.amountPerTrade) <= 0) return "scalper.amountPerTrade must be a positive number";
    if (s.minConfidence != null && (Number(s.minConfidence) < 0 || Number(s.minConfidence) > 100)) return "scalper.minConfidence must be between 0 and 100";
    if (s.takeProfitPct != null && Number(s.takeProfitPct) <= 0) return "scalper.takeProfitPct must be greater than 0";
    if (s.allowLong === false && s.allowShort === false) return "scalper must allow at least one of LONG or SHORT";
    if (s.watchlist != null && s.watchlist !== "top50" && !Array.isArray(s.watchlist)) return "scalper.watchlist must be 'top50' or an array of symbols";
    if (Array.isArray(s.watchlist) && s.watchlist.length > 100) return "scalper.watchlist is limited to 100 symbols";
  }
  return null;
}

// ===========================================================================
// Manual Signal Executor — helpers
// ---------------------------------------------------------------------------
// Everything below serves ONLY the two /api/signal/* routes. It is completely
// self-contained: no bot state, no tick engine, no existing route touches any
// of it. Execution itself deliberately reuses the same lib.js primitives the
// bot engine already uses (getAsset -> setLeverage -> adjustQuantity ->
// createOrder), so a manual signal order goes through exactly the same,
// already-proven path as a bot order rather than a second implementation.
// ===========================================================================

// Signals are written by humans, so numbers arrive as "0.09$", "$0.09",
// "0,09", "1 200.5", "0.09 USDT". Anything that isn't a finite number after
// stripping decoration becomes null — never a silent 0, which would size an
// order wrongly.
function signalNum(v) {
  if (v == null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const cleaned = String(v).replace(/,/g, "").replace(/[^0-9.eE+-]/g, "");
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

// "doge" / "DOGE/USDT" / "$DOGE" / "dogeusdt" -> "DOGEUSDT" (Mudrex form).
function normalizeSignalSymbol(raw) {
  let s = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!s) return null;
  s = s.replace(/PERP$/, "");           // "BTCUSDTPERP" -> "BTCUSDT"
  if (!s.endsWith("USDT")) s = s.replace(/USD$/, ""); // "BTCUSD" -> "BTC"
  if (!s) return null;
  return s.endsWith("USDT") ? s : `${s}USDT`;
}

// Some low-unit-price tokens are listed under a contract-multiplier symbol
// ("1000PEPEUSDT"). Rather than let an LLM guess which one Mudrex uses, we
// ask Mudrex itself: the first variant that resolves is the real one. Same
// convention list the scalper already uses in lib.js.
function signalSymbolVariants(symbol) {
  const ticker = symbol.replace(/USDT$/, "");
  return [symbol, `1000${ticker}USDT`, `${ticker}1000USDT`, `1000000${ticker}USDT`];
}

async function resolveSignalAsset(client, symbol, tradeCurrency) {
  let lastError = null;
  for (const variant of signalSymbolVariants(symbol)) {
    try {
      const asset = await client.getAsset(variant, tradeCurrency);
      if (asset) return { symbol: variant, asset, resolvedFrom: variant === symbol ? null : symbol };
    } catch (e) {
      lastError = e;
    }
  }
  return { symbol: null, asset: null, error: lastError };
}

// The LLM is allowed to be loose; this is what makes its answer safe to show
// and to size an order from. Unknown fields stay null instead of guessed.
function normalizeParsedSignal(raw) {
  const coinRaw = raw?.coin ?? raw?.asset ?? raw?.ticker ?? null;
  const coin = coinRaw ? String(coinRaw).toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/USDT$/, "") || null : null;
  const symbol = normalizeSignalSymbol(raw?.symbol || coin || "");
  const dirRaw = String(raw?.direction ?? raw?.side ?? "").toUpperCase();
  let direction = null;
  if (/SELL|SHORT/.test(dirRaw)) direction = "SELL";
  else if (/BUY|LONG/.test(dirRaw)) direction = "BUY";

  let entryLow = signalNum(raw?.entryLow);
  let entryHigh = signalNum(raw?.entryHigh);
  if (entryLow == null && entryHigh != null) entryLow = entryHigh;
  if (entryHigh == null && entryLow != null) entryHigh = entryLow;
  if (entryLow != null && entryHigh != null && entryLow > entryHigh) [entryLow, entryHigh] = [entryHigh, entryLow];

  const targets = (Array.isArray(raw?.targets) ? raw.targets : [])
    .map(signalNum)
    .filter((n) => n != null && n > 0);

  let confidence = signalNum(raw?.confidence);
  if (confidence != null) confidence = Math.max(0, Math.min(100, confidence));

  return {
    coin: coin || (symbol ? symbol.replace(/USDT$/, "") : null),
    symbol,
    direction,
    entryLow,
    entryHigh,
    targets,
    stopLoss: signalNum(raw?.stopLoss),
    confidence,
    notes: raw?.notes ? String(raw.notes).slice(0, 400) : null,
  };
}

const SIGNAL_PARSE_SYSTEM =
  "You extract structured trade instructions from free-form crypto trading signals posted in Telegram/Discord channels. " +
  "You never invent data: any field the signal does not state becomes null. " +
  "You reply with STRICT JSON only — no markdown fences, no commentary, no explanation outside the JSON.";

function buildSignalParsePrompt(text) {
  return `Parse the trading signal below into JSON.

Return EXACTLY this shape:
{"coin": string|null, "symbol": string|null, "direction": "BUY"|"SELL"|null, "entryLow": number|null, "entryHigh": number|null, "targets": [number], "stopLoss": number|null, "confidence": number, "notes": string|null}

Rules:
- "coin" is the bare ticker in UPPERCASE with no quote currency and no separators (e.g. "DOGE", "BTC", "PEPE"). Strip decoration: "#DOGE", "$DOGE", "DOGE/USDT", "Doge (DOGE)" all mean "DOGE".
- "symbol" is the Mudrex futures form: the ticker followed immediately by USDT, uppercase, no slash or dash (e.g. "DOGEUSDT", "BTCUSDT"). If the coin cannot be identified, set BOTH "coin" and "symbol" to null — do NOT guess a coin.
- "direction" is "BUY" for buy/long/bullish signals and "SELL" for sell/short/bearish signals. Words like "Buy Between", "Long Entry", "Accumulate" mean BUY; "Short", "Sell Zone" mean SELL. If genuinely unstated, use null.
- "entryLow"/"entryHigh" are the numeric bounds of the entry zone. "Buy Between 0.09$ - 0.10$" -> entryLow 0.09, entryHigh 0.10. A single entry price ("Entry: 0.095") means entryLow = entryHigh = 0.095. entryLow must be the smaller number.
- "targets" is an ordered array of plain numbers for every take-profit level (labelled "Targets", "TP1/TP2/TP3", "Take Profit", or just listed under the entry). Empty array if none.
- "stopLoss" is the numeric stop-loss / SL / invalidation price, or null.
- Numbers must be plain JSON numbers with no currency symbols, no quotes, no thousands separators. Strip "$", "USDT", "₹", "%" and any trailing/leading text: "0.09$" -> 0.09, "$1,250" -> 1250.
- Ignore noise: hashtags (#SIGNAL #CROSS #ALTCOINS), emojis, channel names, "cross/isolated", leverage mentions, risk disclaimers, links.
- "confidence" is YOUR confidence (0-100) that this extraction is correct and complete — lower it when the coin is missing, prices are ambiguous, or the layout is unclear.
- "notes" is one short sentence capturing anything a trader should know that does not fit the fields above (leverage/margin hints, missing coin, multiple conflicting prices), or null.

Signal text:
"""
${String(text).slice(0, 4000)}
"""`;
}

async function handleApi(req, res, url) {
  const client = getMudrex();
  const currency = url.searchParams.get("currency") === "USDT" ? "USDT" : "INR";
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]

  try {
    // ---- status / connect ----
    if (parts[1] === "status" && req.method === "GET") {
      if (!client.apiSecret) return send(res, 200, { connected: false, masked: null, error: "MUDREX_API_SECRET not set" });
      try {
        const funds = await client.getFuturesFunds("INR");
        return send(res, 200, {
          connected: true,
          masked: mask(client.apiSecret),
          inrBalance: Number(funds.available_balance ?? funds.balance ?? 0),
        });
      } catch (e) {
        return send(res, 200, { connected: false, masked: mask(client.apiSecret), error: e.message });
      }
    }

    if (parts[1] === "connect" && req.method === "POST") {
      const { secret } = await readJsonBody(req);
      if (!secret || secret.length < 10) return send(res, 400, { ok: false, error: "Secret looks too short" });
      client.setSecret(secret);
      try {
        await client.getFuturesFunds("INR");
        return send(res, 200, { ok: true, masked: mask(secret) });
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message });
      }
    }

    // ---- wallet / market ----
    if (parts[1] === "wallet" && req.method === "GET") {
      const [spot, futures] = await Promise.all([
        client.getSpotFunds(currency).catch((e) => ({ error: e.message })),
        client.getFuturesFunds(currency).catch((e) => ({ error: e.message })),
      ]);
      return send(res, 200, { spot, futures, currency });
    }

    // ---- Demo account wallet (new) — a real, persistent virtual balance
    // for paper-mode bots, independent of any Mudrex connection. ----
    if (parts[1] === "demo-wallet" && parts.length === 2 && req.method === "GET") {
      return send(res, 200, getDemoWallet(currency));
    }
    if (parts[1] === "demo-wallet" && parts[2] === "reset" && req.method === "POST") {
      const newBalance = await resetDemoWallet(currency);
      return send(res, 200, { currency, balance: newBalance });
    }

    // ---- AI Regime Supervisor: is the market ranging or trending? ----
    if (parts[1] === "strategy" && parts[2] === "regime" && req.method === "GET") {
      const symbol = (url.searchParams.get("symbol") || "BTCUSDT").toUpperCase();
      try {
        const v = await getRegimeVerdict(client, symbol, {
          groqKey: url.searchParams.get("groqKey") || process.env.GROQ_API_KEY,
          geminiKey: url.searchParams.get("geminiKey") || process.env.GEMINI_API_KEY,
          force: url.searchParams.get("force") === "1",
        });
        return send(res, 200, { symbol, ...v });
      } catch (e) { return send(res, 502, { error: e.message }); }
    }

    // ---- Expert trading chat (Groq gpt-oss-120b -> Gemini flash-lite) ----
    if (parts[1] === "chat" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.history)) return send(res, 400, { error: "history array is required" });
      // Ground the model in the user's real state so answers aren't generic.
      let context = `Trade currency: ${currency}. Mudrex fee: ${DEFAULT_FEE_PCT}% per side (${(DEFAULT_FEE_PCT * 2).toFixed(2)}% round trip).`;
      try {
        const bots = await listBots();
        if (bots.length) {
          context += "\n\nUser's bots:\n" + bots.map((b) => {
            const step = b.grid ? (b.grid.upperPrice - b.grid.lowerPrice) / b.grid.gridCount : null;
            const midPrice = b.grid ? (b.grid.upperPrice + b.grid.lowerPrice) / 2 : null;
            const stepPct = step && midPrice ? (step / midPrice * 100).toFixed(4) + "%" : "n/a";
            return `- ${b.name} | ${b.strategy}${b.grid?.mode === "reversal" ? " (reversal)" : ""} | ${b.symbol} | ${b.mode} | ${b.status} | ${b.leverage}x`
              + (b.grid ? ` | grid step ${stepPct} (break-even needs >${breakEvenMovePct(b).toFixed(2)}%)` : "")
              + ` | closed cycles ${b.state?.cyclesCompleted || 0} | net P/L ${(b.state?.realizedPnlAbs || 0).toFixed(2)} ${b.tradeCurrency} | fees paid ${(b.state?.feesPaid || 0).toFixed(2)}`;
          }).join("\n");
        } else context += "\n\nUser has no bots yet.";
      } catch { /* context is best-effort */ }
      try {
        const out = await expertChat(body.history, {
          groqKey: body.groqKey || process.env.GROQ_API_KEY,
          geminiKey: body.geminiKey || process.env.GEMINI_API_KEY,
          groqModel: body.groqModel, geminiModel: body.geminiModel,
          context,
        });
        return send(res, 200, { reply: out.text, provider: out.provider, models: REGIME_MODELS });
      } catch (e) { return send(res, 502, { error: e.message }); }
    }

    // ---- Price-difference logger (Binance vs Mudrex) ----
    // Measurement, not trading. Answers whether a Mudrex/Binance gap large
    // enough to beat the round-trip fee actually exists and persists long
    // enough to be capturable, before any latency strategy gets built.
    if (parts[1] === "pricediff" && req.method === "POST" && parts[2] === "start") {
      const body = await readJsonBody(req);
      const symbol = (body.symbol || "ETHUSDT").toUpperCase();
      const meta = marketFeed.startLogger(symbol, body.intervalMs || 2000, (sym) => getPublicPrice(client, sym));
      return send(res, 200, meta);
    }
    if (parts[1] === "pricediff" && req.method === "POST" && parts[2] === "stop") {
      return send(res, 200, marketFeed.stopLogger());
    }
    if (parts[1] === "pricediff" && req.method === "POST" && parts[2] === "reset") {
      return send(res, 200, marketFeed.resetSamples());
    }
    if (parts[1] === "pricediff" && req.method === "GET" && parts[2] === "status") {
      return send(res, 200, marketFeed.loggerStatus());
    }
    if (parts[1] === "pricediff" && req.method === "GET" && parts[2] === "analyse") {
      return send(res, 200, marketFeed.analyse(DEFAULT_FEE_PCT));
    }
    // One-off paired sample, for a quick look without starting the loop.
    if (parts[1] === "pricediff" && req.method === "GET" && parts[2] === "sample") {
      try {
        const symbol = (url.searchParams.get("symbol") || "ETHUSDT").toUpperCase();
        return send(res, 200, await marketFeed.sampleOnce(symbol, (sym) => getPublicPrice(client, sym)));
      } catch (e) { return send(res, 502, { error: e.message }); }
    }

    // ---- USD/INR rate (new) — used by the frontend's pre-launch Analysis
    // preview to convert its worst-case math into the selected currency. ----
    if (parts[1] === "fx-rate" && req.method === "GET") {
      return send(res, 200, { usdInr: await getUsdInrRate() });
    }

    if (parts[1] === "assets" && req.method === "GET") {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
      return send(res, 200, await client.listFutures({ sort: "popularity", order: "desc", limit, trade_currency: currency }));
    }

    // ---- klines (public, no auth, no trade_currency — always USDT-quoted) ----
    if (parts[1] === "klines" && req.method === "GET") {
      const symbol = (url.searchParams.get("symbol") || "BTCUSDT").toUpperCase();
      const aggregation = url.searchParams.get("aggregation") || "1m";
      const bars = Math.min(1440, Math.max(10, Number(url.searchParams.get("bars")) || 200));
      const barSeconds = { "1m": 60, "5t": 300, "15t": 900, "1h": 3600, "4h": 14400, "1d": 86400 }[aggregation] || 60;
      const endTime = Math.floor(Date.now() / 1000);
      const startTime = endTime - bars * barSeconds;
      // Convert BTCUSDT -> BTC/USDT for the kline endpoint's <base>/<quote> format.
      const asset = symbol.endsWith("USDT") ? `${symbol.slice(0, -4)}/USDT` : symbol;
      const data = await client.getKlines(asset, aggregation, startTime, endTime);
      const key = asset.toLowerCase();
      const candles = (data.asset_ticks && data.asset_ticks[key]) || [];
      return send(res, 200, {
        symbol,
        aggregation,
        candles: candles.map(([t, o, h, l, c, v]) => ({ time: t, open: o, high: h, low: l, close: c, volume: v })),
      });
    }

    // ---- positions / orders ----
    if (parts[1] === "positions" && parts[2] === "history" && req.method === "GET") {
      return send(res, 200, await client.getPositionHistory(currency));
    }
    if (parts[1] === "positions" && parts[3] === "close" && req.method === "POST") {
      return send(res, 200, await client.closePosition(parts[2]));
    }
    if (parts[1] === "positions" && req.method === "GET") {
      return send(res, 200, await client.getOpenPositions(currency));
    }

    if (parts[1] === "orders" && parts[2] === "open" && req.method === "GET") {
      return send(res, 200, await client.getOpenOrders(currency));
    }
    if (parts[1] === "orders" && parts[2] === "history" && req.method === "GET") {
      return send(res, 200, await client.getOrderHistory(currency));
    }
    if (parts[1] === "orders" && parts[3] === "cancel" && req.method === "POST") {
      return send(res, 200, await client.cancelOrder(parts[2]));
    }

    // ---- bots ----
    if (parts[1] === "bots" && parts.length === 2 && req.method === "GET") {
      return send(res, 200, listBots());
    }
    if (parts[1] === "bots" && parts.length === 2 && req.method === "POST") {
      const body = await readJsonBody(req);
      const validationError = validateBotPayload(body);
      if (validationError) return send(res, 400, { error: validationError });
      return send(res, 200, await createBot(body));
    }
    if (parts[1] === "bots" && parts.length === 3 && req.method === "DELETE") {
      await deleteBot(parts[2]);
      return send(res, 200, { ok: true });
    }
    if (parts[1] === "bots" && parts[3] === "start" && req.method === "POST") {
      return send(res, 200, await setStatus(parts[2], "RUNNING", "Started"));
    }
    if (parts[1] === "bots" && parts[3] === "stop" && req.method === "POST") {
      return send(res, 200, await setStatus(parts[2], "STOPPED", "Stopped"));
    }

    // ---- tick ----
    if (parts[1] === "tick" && req.method === "POST") {
      return send(res, 200, await tickAllRunning());
    }
    if (parts[1] === "public" && parts[2] === "tick" && req.method === "POST") {
      const expected = process.env.TICK_SECRET;
      if (!expected) return send(res, 500, "TICK_SECRET not set");
      if (req.headers["x-tick-secret"] !== expected) return send(res, 401, "unauthorized");
      const result = await tickAllRunning();
      return send(res, 200, { ok: true, ...result, at: new Date().toISOString() });
    }

    // =====================================================================
    // ---- Smart strategy suggestion: analyzes real market data + the
    // person's actual available capital, picks DCA vs GRID, and sizes
    // concrete parameters correctly (using the same currency-aware math the
    // bot engine itself uses). If their capital can't comfortably support a
    // sound setup, it says exactly how much more would be needed instead of
    // silently producing an undersized, doomed-to-fail configuration. ----
    if (parts[1] === "strategy" && parts[2] === "suggest" && req.method === "POST") {
      const body = await readJsonBody(req);
      const symbol = (body.symbol || "BTCUSDT").toUpperCase();
      const tradeCurrency = body.currency === "USDT" ? "USDT" : "INR";
      const asset = symbol.endsWith("USDT") ? `${symbol.slice(0, -4)}/USDT` : symbol;

      // 1. Available capital: explicit override, else the real futures
      // wallet (balance minus locked) if connected, else ask the frontend
      // to prompt for a manual figure.
      let availableCapital = body.availableCapital != null ? Number(body.availableCapital) : null;
      let capitalSource = "manual";
      if (availableCapital == null) {
        if (!client.apiSecret) {
          return send(res, 200, { needsCapitalInput: true, message: "Connect your Mudrex account, or enter an amount manually, so I can size this correctly." });
        }
        try {
          const funds = await client.getFuturesFunds(tradeCurrency);
          availableCapital = Number(funds.balance) - Number(funds.locked_amount || 0);
          capitalSource = "wallet";
        } catch (e) {
          return send(res, 200, { needsCapitalInput: true, message: `Couldn't read your futures wallet (${e.message}) — enter an amount manually.` });
        }
      }

      // 2. Market analysis from 7 days of public hourly candles — no auth needed.
      const end = Math.floor(Date.now() / 1000);
      const start = end - 168 * 3600;
      const kl = await client.getKlines(asset, "1h", start, end);
      const candles = (kl.asset_ticks && kl.asset_ticks[asset.toLowerCase()]) || [];
      if (candles.length < 12) return send(res, 400, { error: "Not enough market history for this symbol yet — try a more established pair." });
      const closes = candles.map((c) => c[4]);
      const highs = candles.map((c) => c[2]);
      const lows = candles.map((c) => c[3]);
      const currentPrice = closes[closes.length - 1];
      const rangePct = ((Math.max(...highs) - Math.min(...lows)) / currentPrice) * 100;
      const netChangePct = ((closes[closes.length - 1] - closes[0]) / closes[0]) * 100;
      let sumAbs = 0;
      for (let i = 1; i < closes.length; i++) sumAbs += Math.abs((closes[i] - closes[i - 1]) / closes[i - 1]) * 100;
      const avgHourlyMovePct = sumAbs / (closes.length - 1);
      // Choppiness: how much of the total range was "wasted" oscillating
      // rather than actually going anywhere. Low value = trending (good for
      // DCA); high value = range-bound chop (good for GRID).
      const choppiness = rangePct > 0 ? Math.min(1, Math.abs(netChangePct) / rangePct) : 0;
      const strategy = rangePct >= 3 && choppiness < 0.35 ? "GRID" : "DCA";
      const strategyReason = strategy === "GRID"
        ? `${symbol} has moved sideways in a ${rangePct.toFixed(1)}% range over the last 7 days without a strong net direction (net ${netChangePct >= 0 ? "+" : ""}${netChangePct.toFixed(1)}%) — good conditions for a Grid bot to profit from the back-and-forth.`
        : `${symbol} has ${Math.abs(netChangePct) >= rangePct * 0.5 ? "a clear directional move" : "modest, dip-and-recover price action"} over the last 7 days (net ${netChangePct >= 0 ? "+" : ""}${netChangePct.toFixed(1)}%, range ${rangePct.toFixed(1)}%) — a DCA bot suits averaging into dips better than a fixed grid here.`;

      // 3. Real exchange minimums if connected, else clearly-labeled fallbacks
      // (Mudrex's asset-limits endpoint requires auth).
      let quantityStep = 0.001, minContract = 0.001, minNotional = 5, maxLeverage = 100, limitsAreReal = false;
      if (client.apiSecret) {
        try {
          const a = await client.getAsset(symbol, tradeCurrency);
          quantityStep = Number(a.quantity_step) || quantityStep;
          minContract = Number(a.min_contract) || minContract;
          minNotional = Number(a.min_notional_value) || minNotional;
          maxLeverage = Number(a.max_leverage) || maxLeverage;
          limitsAreReal = true;
        } catch { /* keep documented-typical fallbacks, flagged below */ }
      }

      const fxRate = tradeCurrency === "INR" ? await getUsdInrRate() : 1;
      const leverage = Math.min(10, maxLeverage); // a deliberately conservative default, not the max allowed
      const safetyBuffer = 1.15; // headroom so the very first price tick doesn't immediately fail a minimum

      let gridCount, maxSafetyOrders, minViableUsdt;
      if (strategy === "GRID") {
        gridCount = Math.max(6, Math.min(14, Math.round(rangePct * 1.5)));
        minViableUsdt = gridCount * (minNotional / leverage) * safetyBuffer;
      } else {
        maxSafetyOrders = 4;
        minViableUsdt = (1 + maxSafetyOrders) * (minNotional / leverage) * safetyBuffer;
      }
      const minViableCurrency = fromUsdtAmount(minViableUsdt, tradeCurrency, fxRate);
      const capitalUsdt = toUsdtAmount(availableCapital, tradeCurrency, fxRate);
      const sufficient = capitalUsdt >= minViableUsdt;

      let suggestion;
      // 4. Market-wide sentiment (Fear & Greed Index) — additional context,
      // factored into the suggested side and shown transparently, never
      // silently overriding the technical read.
      const sentiment = await getMarketSentiment().catch(() => ({ value: null, classification: null }));
      let side = "LONG";
      let sentimentNote = "";
      if (sentiment.value != null) {
        if (sentiment.value <= 25 && netChangePct < 0) {
          sentimentNote = ` Market sentiment is "${sentiment.classification}" (${sentiment.value}/100) alongside recent weakness — some traders read extreme fear as a contrarian buy signal, but it can also mean further downside, so this leans cautious.`;
        } else if (sentiment.value >= 75 && netChangePct > 0) {
          sentimentNote = ` Market sentiment is "${sentiment.classification}" (${sentiment.value}/100) alongside recent strength — extreme greed often precedes a pullback, so consider tighter risk management here.`;
        } else {
          sentimentNote = ` Market sentiment is "${sentiment.classification}" (${sentiment.value}/100), broadly consistent with the price action above.`;
        }
      }

      if (strategy === "GRID") {
        const spend = sufficient ? capitalUsdt * 0.9 : minViableUsdt;
        const amountPerGridUsdt = spend / gridCount;
        suggestion = {
          strategy: "GRID",
          symbol, side, tradeCurrency, leverage,
          grid: {
            lowerPrice: +(currentPrice * (1 - rangePct / 200)).toFixed(6),
            upperPrice: +(currentPrice * (1 + rangePct / 200)).toFixed(6),
            gridCount,
            amountPerGrid: +fromUsdtAmount(amountPerGridUsdt, tradeCurrency, fxRate).toFixed(2),
          },
          options: { stopLossPct: null, cooldownSec: 0 },
        };
      } else {
        const spend = sufficient ? capitalUsdt * 0.9 : minViableUsdt;
        const perOrderUsdt = spend / (1 + maxSafetyOrders);
        suggestion = {
          strategy: "DCA",
          symbol, side, tradeCurrency, leverage,
          dca: {
            baseOrderAmount: +fromUsdtAmount(perOrderUsdt, tradeCurrency, fxRate).toFixed(2),
            safetyOrderAmount: +fromUsdtAmount(perOrderUsdt, tradeCurrency, fxRate).toFixed(2),
            maxSafetyOrders,
            priceDeviationPct: +Math.min(5, Math.max(0.5, avgHourlyMovePct * 4)).toFixed(2),
            stepScale: 1, volumeScale: 1,
            takeProfitPct: +Math.min(4, Math.max(0.5, avgHourlyMovePct * 3)).toFixed(2),
          },
          options: { stopLossPct: null, cooldownSec: 0 },
        };
      }

      return send(res, 200, {
        symbol, tradeCurrency, currentPrice, rangePct: +rangePct.toFixed(2), netChangePct: +netChangePct.toFixed(2), avgHourlyMovePct: +avgHourlyMovePct.toFixed(3),
        strategy, strategyReason: strategyReason + sentimentNote,
        sentiment,
        availableCapital, capitalSource,
        minViableCapital: +minViableCurrency.toFixed(2),
        sufficient,
        shortfall: sufficient ? 0 : +(minViableCurrency - availableCapital).toFixed(2),
        limitsAreReal,
        suggestion,
      });
    }

    // ---- Expert Pick (new, additive) — Mudrex's own "Trade Ideas" isn't
    // exposed via their public API (confirmed earlier), so this computes an
    // equivalent using the same indicator engine already built for the
    // smart filter: scans a fixed watchlist, ranks by timeframe confluence,
    // and returns the strongest setups. This is explicitly OUR OWN computed
    // pick — labeled as such in the UI, not attributed to Mudrex research. ----
    if (parts[1] === "strategy" && parts[2] === "expert-picks" && req.method === "GET") {
      try {
        const result = await scanExpertPicks(client);
        return send(res, 200, result);
      } catch (e) {
        return send(res, 502, { error: e.message });
      }
    }

    // ---- Market sentiment (new, additive) — Fear & Greed Index ----
    if (parts[1] === "strategy" && parts[2] === "sentiment" && req.method === "GET") {
      const sentiment = await getMarketSentiment();
      return send(res, 200, sentiment);
    }

    // ---- Smart Trade Filter preview (new, additive) — runs the full
    // multi-timeframe TA + Groq + validation pipeline on demand, for the UI
    // to show "what would the filter decide right now" before a bot is
    // created or a toggle is flipped. Never places an order. ----
    if (parts[1] === "strategy" && parts[2] === "analyze" && req.method === "POST") {
      const body = await readJsonBody(req);
      const symbol = (body.symbol || "BTCUSDT").toUpperCase();
      const side = body.side === "SHORT" ? "SHORT" : "LONG";
      const strategy = body.strategy === "GRID" ? "GRID" : "DCA";
      const apiKey = body.apiKey || process.env.GROQ_API_KEY;
      if (!apiKey) return send(res, 400, { error: "Groq API key required (pass one, or set GROQ_API_KEY on the server)" });
      try {
        const result = await runSmartFilter({ client, symbol, side, strategy, apiKey, model: body.model, thresholds: body.thresholds });
        return send(res, 200, result);
      } catch (e) {
        return send(res, 502, { error: e.message });
      }
    }

    // ---- AI preset (Gemini or Groq — the API key is supplied per-request
    // from the browser and is never stored server-side) ----
    if (parts[1] === "ai" && parts[2] === "preset" && req.method === "POST") {
      const body = await readJsonBody(req);
      const { provider, apiKey, model, strategy, symbol, side, risk } = body;
      if (!apiKey) return send(res, 400, { error: "Paste a Gemini or Groq API key first" });
      if (provider !== "gemini" && provider !== "groq") return send(res, 400, { error: "provider must be 'gemini' or 'groq'" });

      const sym = (symbol || "BTCUSDT").toUpperCase();
      const asset = sym.endsWith("USDT") ? `${sym.slice(0, -4)}/USDT` : sym;
      let stats = null;
      try {
        const end = Math.floor(Date.now() / 1000);
        const start = end - 48 * 3600;
        const kl = await client.getKlines(asset, "1h", start, end);
        const candles = (kl.asset_ticks && kl.asset_ticks[asset.toLowerCase()]) || [];
        if (candles.length > 2) {
          const closes = candles.map((c) => c[4]);
          const highs = candles.map((c) => c[2]);
          const lows = candles.map((c) => c[3]);
          const currentPrice = closes[closes.length - 1];
          const rangePct = ((Math.max(...highs) - Math.min(...lows)) / currentPrice) * 100;
          let sumAbs = 0;
          for (let i = 1; i < closes.length; i++) sumAbs += Math.abs((closes[i] - closes[i - 1]) / closes[i - 1]) * 100;
          stats = {
            currentPrice,
            rangePct: +rangePct.toFixed(2),
            avgHourlyMovePct: +(sumAbs / (closes.length - 1)).toFixed(3),
            candleCount: candles.length,
          };
        }
      } catch { /* proceed without stats — the LLM will use general conventions */ }

      const schema = strategy === "GRID"
        ? `{"lowerPrice": number, "upperPrice": number, "gridCount": integer, "amountPerGrid": number, "stopLossPct": number|null, "rationale": string}`
        : `{"baseOrderAmount": number, "safetyOrderAmount": number, "maxSafetyOrders": integer, "priceDeviationPct": number, "takeProfitPct": number, "stopLossPct": number|null, "rationale": string}`;
      const prompt = `You tune parameters for a Mudrex ${strategy} trading bot.
Symbol: ${sym}. Side: ${side || "LONG"}. Risk profile: ${risk || "optimal"}.
${stats ? `Recent market stats over the last ${stats.candleCount} hourly candles: current price ${stats.currentPrice}, 48h high-low range ${stats.rangePct}%, average hourly move ${stats.avgHourlyMovePct}%.` : "No recent market stats available — use general crypto-futures conventions for this symbol."}
Reply with STRICT JSON only (no markdown fences, no commentary before or after) matching exactly this shape:
${schema}
Make "conservative" meaningfully smaller/tighter, "aggressive" meaningfully larger/wider, and "optimal" balanced, relative to each other. Prices should be sensible absolute levels near the current price (for GRID). Amounts should be realistic order sizes (hundreds to low-thousands in the account's currency). "rationale" is one short sentence explaining the choice.`;

      try {
        let text;
        if (provider === "gemini") {
          const mdl = model || "gemini-2.0-flash";
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(mdl)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json" } }),
          });
          const j = await r.json();
          if (!r.ok) throw new Error(j.error?.message || `Gemini HTTP ${r.status}`);
          text = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
        } else {
          const mdl = model || "llama-3.3-70b-versatile";
          const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({
              model: mdl,
              messages: [
                { role: "system", content: "You output strict JSON only. No markdown fences, no commentary." },
                { role: "user", content: prompt },
              ],
              response_format: { type: "json_object" },
            }),
          });
          const j = await r.json();
          if (!r.ok) throw new Error(j.error?.message || `Groq HTTP ${r.status}`);
          text = j.choices?.[0]?.message?.content || "";
        }
        const cleaned = text.replace(/```json|```/gi, "").trim();
        const preset = JSON.parse(cleaned);
        return send(res, 200, { ok: true, preset, stats });
      } catch (e) {
        return send(res, 502, { error: `AI request failed: ${e.message}` });
      }
    }

    // =====================================================================
    // ---- Manual Signal Executor: POST /api/signal/parse ----
    // Turns a pasted, free-form signal ("Buy Between 0.09$ - 0.10$ …") into
    // strict JSON via the existing Groq-primary / Gemini-fallback provider.
    // Reads nothing, writes nothing, places no order. Keys are supplied
    // per-request by the browser exactly like every other AI route here.
    // =====================================================================
    if (parts[1] === "signal" && parts[2] === "parse" && req.method === "POST") {
      const body = await readJsonBody(req);
      const text = String(body.text || "").trim();
      if (!text) return send(res, 400, { error: "Paste a signal first" });
      if (text.length > 6000) return send(res, 400, { error: "Signal text is too long (6000 character limit)" });
      const groqKey = body.groqKey || process.env.GROQ_API_KEY;
      const geminiKey = body.geminiKey || process.env.GEMINI_API_KEY;
      if (!groqKey && !geminiKey) {
        return send(res, 400, { error: "Add a Groq or Gemini API key in Settings first — signal parsing needs one." });
      }

      const messages = [
        { role: "system", content: SIGNAL_PARSE_SYSTEM },
        { role: "user", content: buildSignalParsePrompt(text) },
      ];

      let raw, provider;
      try {
        const out = await callDualProvider(messages, { groqKey, geminiKey, jsonMode: true });
        raw = out.text;
        provider = out.provider;
      } catch (e) {
        return send(res, 502, { error: `AI request failed: ${e.message}` });
      }

      let parsedRaw;
      try {
        const cleaned = String(raw).replace(/```json/gi, "").replace(/```/g, "").trim();
        try {
          parsedRaw = JSON.parse(cleaned);
        } catch {
          // Some models still wrap the object in a sentence — take the first
          // balanced-looking object rather than failing the whole parse.
          const m = cleaned.match(/\{[\s\S]*\}/);
          if (!m) throw new Error("no JSON object in response");
          parsedRaw = JSON.parse(m[0]);
        }
      } catch (e) {
        return send(res, 502, { error: `Could not read the AI response as JSON (${e.message}). Try again.` });
      }

      const signal = normalizeParsedSignal(parsedRaw);
      if (!signal.direction && !signal.symbol && !signal.entryLow && !signal.targets.length) {
        return send(res, 422, { error: "That text doesn't look like a trading signal — nothing usable was found in it." });
      }

      // Best-effort enrichment so the preview can show how far the market is
      // from the signal's entry zone. Both calls are optional: a failure here
      // must never block a successful parse.
      let livePrice = null;
      if (signal.symbol) {
        try { livePrice = await getPublicPrice(client, signal.symbol); } catch { /* unlisted or feed down */ }
      }
      let fxRate = null;
      try { fxRate = await getUsdInrRate(); } catch { /* display-only */ }

      const entryMid = signal.entryLow != null && signal.entryHigh != null ? (signal.entryLow + signal.entryHigh) / 2 : null;
      return send(res, 200, {
        ok: true,
        provider,
        signal,
        livePrice,
        fxRate,
        entryMid,
        inEntryZone: livePrice != null && signal.entryLow != null && signal.entryHigh != null
          ? livePrice >= signal.entryLow && livePrice <= signal.entryHigh
          : null,
      });
    }

    // =====================================================================
    // ---- Manual Signal Executor: POST /api/signal/execute ----
    // Places ONE real Mudrex futures order from a reviewed signal. Uses the
    // same primitives as the bot engine: getAsset (lot size / minimums) ->
    // setLeverage (leverage is stored server-side per asset+currency) ->
    // adjustQuantity (step + min-contract + min-notional) -> createOrder.
    // Independent of bots: nothing is persisted, no bot is created or ticked.
    // =====================================================================
    if (parts[1] === "signal" && parts[2] === "execute" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!client.apiSecret) return send(res, 400, { error: "Connect your Mudrex account first (Settings → Mudrex connection)" });

      const requestedSymbol = normalizeSignalSymbol(body.symbol);
      if (!requestedSymbol) return send(res, 400, { error: "symbol is required" });

      const dir = String(body.direction || "").toUpperCase();
      const direction = /SELL|SHORT/.test(dir) ? "SELL" : /BUY|LONG/.test(dir) ? "BUY" : null;
      if (!direction) return send(res, 400, { error: "direction must be 'BUY' or 'SELL'" });

      const tradeCurrency = body.tradeCurrency === "USDT" ? "USDT" : "INR";
      const requestedLeverage = signalNum(body.leverage);
      if (!(requestedLeverage > 0)) return send(res, 400, { error: "leverage must be a positive number" });

      // Two ways to size, both explicit — a raw coin quantity, or an amount
      // in the trade currency (interpreted either as position value, like the
      // bot engine's amount fields, or as the margin to commit).
      const quantityInput = signalNum(body.quantity);
      const amountInput = signalNum(body.amount);
      const sizeMode = body.sizeMode === "MARGIN" ? "MARGIN" : body.sizeMode === "QUANTITY" ? "QUANTITY" : "NOTIONAL";
      if (!(quantityInput > 0) && !(amountInput > 0)) {
        return send(res, 400, { error: "Enter a quantity (coins) or an amount to trade" });
      }

      // 1. Resolve the symbol against Mudrex and read its trading rules.
      const resolved = await resolveSignalAsset(client, requestedSymbol, tradeCurrency);
      if (!resolved.asset) {
        const why = resolved.error ? ` (${resolved.error.message})` : "";
        return send(res, 502, { error: `Mudrex doesn't list ${requestedSymbol} for ${tradeCurrency} futures${why}` });
      }
      const symbol = resolved.symbol;
      const asset = resolved.asset;
      const market = {
        quantityStep: signalNum(asset.quantity_step) || null,
        minContract: signalNum(asset.min_contract) || null,
        minNotional: signalNum(asset.min_notional_value) || null,
      };

      // 2. Leverage is stored per (asset, currency) on Mudrex's side — an
      //    order uses THAT value, not whatever the order body says, so it has
      //    to be set before the order or margin is computed against a stale
      //    number. Clamp to the asset's real permissible range first.
      const minLev = signalNum(asset.min_leverage) || 1;
      const maxLev = signalNum(asset.max_leverage) || 100;
      const leverage = Math.max(minLev, Math.min(maxLev, Math.round(requestedLeverage)));
      let currentLeverage = null;
      try {
        const lv = await client.getLeverage(symbol, tradeCurrency);
        currentLeverage = signalNum(lv?.leverage ?? lv?.value ?? lv?.current_leverage);
      } catch { /* not fatal — we set it unconditionally below if unknown */ }
      let leverageNote;
      if (currentLeverage === leverage) {
        leverageNote = `Leverage already ${leverage}x on ${symbol} (${tradeCurrency})`;
      } else {
        await client.setLeverage(symbol, leverage, tradeCurrency);
        leverageNote = `Leverage set to ${leverage}x on ${symbol} (${tradeCurrency})`;
      }
      if (leverage !== Math.round(requestedLeverage)) {
        leverageNote += ` — clamped from ${Math.round(requestedLeverage)}x to this asset's ${minLev}x–${maxLev}x range`;
      }

      // 3. Price. The authenticated asset price is what the bot engine uses
      //    for LIVE orders; the public kline price is the cross-check and the
      //    fallback if the asset payload carries no price.
      const assetPrice = signalNum(asset.price);
      let livePrice = null;
      try { livePrice = await getPublicPrice(client, symbol); } catch { /* fall back to asset price */ }
      const price = assetPrice > 0 ? assetPrice : livePrice;
      if (!(price > 0)) return send(res, 502, { error: `Could not read a live price for ${symbol}` });

      // 4. INR sizing must go through the FX rate: ₹1000 is not $1000, and
      //    treating it as such is an ~88x oversize.
      const fxRate = tradeCurrency === "INR" ? await getUsdInrRate() : 1;

      let rawQty;
      if (quantityInput > 0 && (sizeMode === "QUANTITY" || !(amountInput > 0))) {
        rawQty = quantityInput;
      } else {
        const amountUsdt = toUsdtAmount(amountInput, tradeCurrency, fxRate);
        const notionalUsdt = sizeMode === "MARGIN" ? amountUsdt * leverage : amountUsdt;
        rawQty = notionalUsdt / price;
      }
      if (!(rawQty > 0)) return send(res, 400, { error: "The computed order quantity is zero — increase the amount" });

      // 5. Lot size / minimum enforcement, identical to the bot path.
      const quantity = adjustQuantity(rawQty, price, market);
      if (!(quantity > 0)) return send(res, 400, { error: `Quantity rounds to zero for ${symbol} — increase the amount` });

      const notionalUsdt = quantity * price;
      const marginUsdt = notionalUsdt / leverage;

      // 6. The order itself. order_price is required even for a MARKET
      //    trigger (Mudrex validates it against the permissible range);
      //    order_type carries direction, trigger_type the execution style.
      const order = await client.createOrder(symbol, {
        leverage: String(leverage),
        quantity: String(Number(quantity.toFixed(6))),
        order_price: String(price),
        order_type: direction === "BUY" ? "LONG" : "SHORT",
        trigger_type: "MARKET",
        trade_currency: tradeCurrency,
      });

      const entryLow = signalNum(body.entryLow);
      const entryHigh = signalNum(body.entryHigh);
      const signalEntry = signalNum(body.entryPrice);
      return send(res, 200, {
        ok: true,
        orderId: order?.id || order?.order_id || null,
        symbol,
        resolvedFrom: symbol === requestedSymbol ? null : requestedSymbol,
        direction,
        orderType: direction === "BUY" ? "LONG" : "SHORT",
        leverage,
        leverageNote,
        quantity: Number(quantity.toFixed(8)),
        requestedQuantity: Number(rawQty.toFixed(8)),
        price,
        publicPrice: livePrice,
        tradeCurrency,
        fxRate,
        notionalUsdt: Number(notionalUsdt.toFixed(4)),
        notional: Number(fromUsdtAmount(notionalUsdt, tradeCurrency, fxRate).toFixed(2)),
        margin: Number(fromUsdtAmount(marginUsdt, tradeCurrency, fxRate).toFixed(2)),
        sizeMode: quantityInput > 0 && (sizeMode === "QUANTITY" || !(amountInput > 0)) ? "QUANTITY" : sizeMode,
        signalEntry: signalEntry ?? (entryLow != null && entryHigh != null ? (entryLow + entryHigh) / 2 : null),
        entryDeviationPct: signalEntry > 0 ? Number((((price - signalEntry) / signalEntry) * 100).toFixed(2)) : null,
        market,
        order,
      });
    }

    return send(res, 404, { error: "not found" });
  } catch (e) {
    const status = e instanceof MudrexError ? 502 : 500;
    return send(res, status, { error: e.message });
  }
}

const server = http.createServer((req, res) => {
  // Every code path below is wrapped so that a single malformed request
  // (e.g. a health-checker or proxy that sends no/blank Host header, which
  // makes `new URL()` throw synchronously) can NEVER take down the whole
  // process. Previously this callback was `async` with no try/catch, so an
  // uncaught synchronous throw here became an unhandled promise rejection —
  // and on Node 15+ that crashes the entire process by default. That is the
  // exact failure mode behind "deploy succeeds, goes Live, but the app never
  // actually appears": the process starts, answers a request or two, then a
  // single odd request kills it, Render restarts the container, and the
  // visitor is stuck on the platform's "waking up" interstitial forever
  // because the process keeps dying moments after each restart.
  const startedAt = process.hrtime.bigint();
  const originalEnd = res.end.bind(res);
  res.end = (...args) => {
    // Structured, single-line request logs (method, path, status, timing) —
    // skips /health to avoid drowning real activity in liveness-probe noise.
    if (req.url !== "/health" && req.url !== "/healthz") {
      const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
      console.log(`${new Date().toISOString()} ${req.method} ${req.url} ${res.statusCode} ${ms.toFixed(1)}ms`);
    }
    return originalEnd(...args);
  };
  Promise.resolve()
    .then(async () => {
      if (req.url === "/health" || req.url === "/healthz") {
        return send(res, 200, { ok: true, uptime: process.uptime() });
      }
      const hostHeader = req.headers.host || "localhost";
      const url = new URL(req.url, `http://${hostHeader}`);
      if (url.pathname.startsWith("/api/")) return handleApi(req, res, url);
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return send(res, 200, INDEX_HTML, { "cache-control": "no-cache" });
      }
      if (STATIC_CACHE[url.pathname]) {
        const asset = STATIC_CACHE[url.pathname];
        // sw.js must never be aggressively cached, or browsers won't pick up
        // updates to it — everything else (icons, manifest) can cache longer.
        const cacheControl = url.pathname === "/sw.js" ? "no-cache" : "public, max-age=86400";
        return send(res, 200, asset.data, { "content-type": asset.type, "cache-control": cacheControl });
      }
      return send(res, 404, { error: "not found" });
    })
    .catch((e) => {
      console.error("Request handler error:", e);
      try {
        if (!res.headersSent) send(res, 400, { error: "bad request" });
        else res.end();
      } catch {
        /* socket may already be gone — nothing more we can do */
      }
    });
});

// Belt-and-braces: even with the try/catch above, never let an unexpected
// error anywhere in the process bring the whole server down. Log it and
// keep serving — a crashed process is what produces the endless Render
// "waking up" placeholder, so staying up is strictly better than dying.
process.on("uncaughtException", (e) => console.error("uncaughtException:", e));
process.on("unhandledRejection", (e) => console.error("unhandledRejection:", e));

const HOST = "0.0.0.0"; // Render's proxy connects over IPv4 — must bind all interfaces, not just localhost.
server.listen(PORT, HOST, () => {
  console.log(`Mudrex Trading Console listening on ${HOST}:${PORT}`);
});

// Self-ticking: don't rely solely on an external worker.js / cron pinging
// /api/public/tick. If that second service was never deployed, or its
// TICK_URL/TICK_SECRET don't match, bots simply never advance — which looks
// exactly like "the ticker isn't running automatically." Since this process
// itself stays alive continuously on a Render web service, it can just tick
// its own bots on a timer. Running the external worker too is harmless and
// still useful (e.g. if you scale to multiple instances) — tickAllRunning()
// is safe to call concurrently thanks to the write-serialization in lib.js.
const SELF_TICK_MS = Number(process.env.SELF_TICK_MS || 30_000);
let selfTickTimer = null;
if (SELF_TICK_MS > 0) {
  selfTickTimer = setInterval(() => {
    tickAllRunning().catch((e) => console.error("self-tick error:", e.message));
  }, SELF_TICK_MS);
  console.log(`Self-tick enabled: bots advance every ${SELF_TICK_MS / 1000}s with no external worker needed.`);
}

// Graceful shutdown: Render (and most platforms) send SIGTERM before killing
// a container on redeploy/restart/scale-down. Handling it cleanly — stop
// accepting new connections, let in-flight requests finish, clear the tick
// timer — avoids abrupt connection drops and matches standard production
// behavior. Purely additive: does not change any request/response behavior
// while the process is running normally.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received — shutting down gracefully`);
  if (selfTickTimer) clearInterval(selfTickTimer);
  server.close(() => {
    console.log("HTTP server closed");
    process.exit(0);
  });
  // Safety net: force-exit if some connection never closes.
  setTimeout(() => process.exit(0), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
