// Mudrex API client + DCA/Grid bot engine. Pure Node.js, zero dependencies.
//
// Per https://docs.trade.mudrex.com/docs/authentication-rate-limits.md,
// Mudrex uses ONE header: `X-Authentication: <api_secret>`. There is no
// separate API key + secret pair.

const { randomUUID } = require("node:crypto");
const { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } = require("node:fs");
const { join } = require("node:path");
const { runSmartFilter, DEFAULT_THRESHOLDS: SMART_FILTER_THRESHOLDS, getRegimeVerdict } = require("./strategyEngine");
const marketFeed = require("./marketFeed");

const BASE = "https://trade.mudrex.com/fapi/v1";

class MudrexError extends Error {
  constructor(message, code, status, raw) {
    super(message);
    this.name = "MudrexError";
    this.code = code;
    this.status = status;
    this.raw = raw; // full parsed response body, for diagnostics
  }
}

class MudrexClient {
  constructor(apiSecret) {
    this.apiSecret = apiSecret || "";
  }

  setSecret(secret) {
    this.apiSecret = secret;
  }

  async _request(method, path, { query, body, auth = true } = {}) {
    let url = `${BASE}${path}`;
    if (query && Object.keys(query).length) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== false) qs.set(k, v === true ? "" : String(v));
      }
      const str = qs.toString();
      if (str) url += `?${str}`;
    }
    const headers = {};
    if (auth) {
      if (!this.apiSecret) throw new MudrexError("MUDREX_API_SECRET is not configured", "NO_AUTH", 0);
      headers["X-Authentication"] = this.apiSecret;
    }
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let res;
    try {
      res = await fetch(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    } catch (e) {
      throw new MudrexError(`Network error: ${e.message}`, "NETWORK", 0);
    }
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new MudrexError(`Non-JSON response (${res.status}): ${text.slice(0, 200)}`, "PARSE", res.status);
    }
    if (!res.ok || json.success === false) {
      const err = (json.errors && json.errors[0]) || {};
      throw new MudrexError(err.text || json.message || `HTTP ${res.status}`, err.code || res.status, res.status, json);
    }
    return json.data;
  }

  // Wallet
  getSpotFunds(currency = "INR") {
    return this._request("GET", "/wallet/funds", { query: { currency } });
  }
  getFuturesFunds(tradeCurrency = "INR") {
    return this._request("GET", "/futures/funds", { query: { trade_currency: tradeCurrency } });
  }

  // Assets / market
  listFutures(query = {}) {
    return this._request("GET", "/futures", { query });
  }
  getAsset(symbol, tradeCurrency = "INR") {
    return this._request("GET", `/futures/${encodeURIComponent(symbol)}`, {
      query: { is_symbol: true, trade_currency: tradeCurrency },
    });
  }

  // Leverage is stored server-side per (asset, currency) — it is NOT simply
  // whatever number is passed in an order's `leverage` field. An order "uses
  // the (asset, currency) leverage" per Mudrex's own docs, so if it was never
  // explicitly set for this symbol+currency (a fresh pair defaults low, e.g.
  // 1x), margin gets computed against that stored value regardless of what
  // the order requests — producing "insufficient balance" on an order that
  // should easily be affordable. The Mudrex app itself calls this when you
  // move its leverage slider before placing a manual order.
  getLeverage(symbol, tradeCurrency = "INR") {
    return this._request("GET", `/futures/${encodeURIComponent(symbol)}/leverage`, {
      query: { is_symbol: true, trade_currency: tradeCurrency },
    });
  }
  setLeverage(symbol, leverage, tradeCurrency = "INR") {
    return this._request("POST", `/futures/${encodeURIComponent(symbol)}/leverage`, {
      query: { is_symbol: true },
      body: { margin_type: "ISOLATED", leverage: String(leverage), trade_currency: tradeCurrency },
    });
  }

  // Public market data — historical + latest klines. No auth required.
  // `assets` is a comma-separated list in <BASE>/<QUOTE> form, e.g. "BTC/USDT".
  getKlines(assets, aggregation = "1m", startTime, endTime) {
    return this._request("GET", "/price/kline", {
      auth: false,
      query: { assets, aggregation, start_time: startTime, end_time: endTime },
    });
  }

  // Orders
  createOrder(symbol, payload) {
    return this._request("POST", `/futures/${encodeURIComponent(symbol)}/order`, {
      query: { is_symbol: true },
      body: payload,
    });
  }
  getOpenOrders(tradeCurrency = "INR", limit = 100) {
    return this._request("GET", "/futures/orders", { query: { limit, trade_currency: tradeCurrency } });
  }
  cancelOrder(orderId) {
    return this._request("DELETE", `/futures/orders/${orderId}`);
  }
  getOrderHistory(tradeCurrency = "INR", limit = 50) {
    return this._request("GET", "/futures/orders/history", { query: { limit, trade_currency: tradeCurrency } });
  }

  // Positions
  getOpenPositions(tradeCurrency = "INR") {
    return this._request("GET", "/futures/positions", { query: { trade_currency: tradeCurrency } });
  }
  closePosition(positionId) {
    return this._request("POST", `/futures/positions/${positionId}/close`);
  }
  getPositionHistory(tradeCurrency = "INR", limit = 50) {
    return this._request("GET", "/futures/positions/history", { query: { limit, trade_currency: tradeCurrency } });
  }
}

// Shared server-side singleton. Reads MUDREX_API_SECRET lazily.
let _client = null;
function getMudrex() {
  if (!_client) _client = new MudrexClient(process.env.MUDREX_API_SECRET || "");
  else if (!_client.apiSecret) _client.apiSecret = process.env.MUDREX_API_SECRET || "";
  return _client;
}

// ---------------------------------------------------------------------------
// Bot engine — persists bot configs + logs to ./data/bots.json (or
// /tmp/mudrex-bots/bots.json if ./data isn't writable, e.g. some serverless
// previews). Tick loop is driven externally by either POST /api/public/tick
// or the standalone worker.js script.
//
// Persistence is made robust against the classic "bots flicker every 30s"
// symptom: that happens when one request reads bots.json while another is
// mid-write (worker.js ticks on a timer, the UI can tick manually, and two
// ticks can overlap on a slow network) — a half-written file fails to parse
// and briefly looks like "no bots". Two things fix it:
//   1. Writes are atomic: we write to a temp file and rename() over the
//      real one. rename() is a single atomic filesystem operation, so a
//      concurrent read either sees the whole old file or the whole new
//      file — never a half-written one.
//   2. All read-modify-write bot operations are serialized through an
//      in-process queue, so two ticks (or a tick + a UI action) can never
//      interleave and clobber each other's changes.
// ---------------------------------------------------------------------------

// Mudrex contracts are always USDT-quoted, even when trading with INR margin
// (confirmed in the docs: "Order price, entry price... are in USDT"). Every
// amount the person configures (base order, safety order, amount per grid)
// is entered in their trade currency, so it must be converted to USDT before
// dividing by a USDT price — dividing an INR amount directly by a USDT price
// silently treated ₹1000 as if it were $1000, an ~88x oversizing that was
// the deepest cause behind the recurring "insufficient balance" errors.
// Mudrex's API doesn't expose a live FX rate endpoint, so we use a free,
// no-key public rate source and cache it; if that ever fails, fall back to
// a conservative fixed estimate rather than breaking bot ticks entirely.
let _fxCache = { rate: 88, ts: 0 };
async function getUsdInrRate() {
  const FRESH_MS = 10 * 60 * 1000;
  if (Date.now() - _fxCache.ts < FRESH_MS) return _fxCache.rate;
  try {
    const res = await fetch("https://api.frankfurter.app/latest?from=USD&to=INR");
    const json = await res.json();
    const rate = Number(json?.rates?.INR);
    if (rate > 0) _fxCache = { rate, ts: Date.now() };
  } catch { /* keep the last known (or fallback) rate rather than failing the tick */ }
  return _fxCache.rate;
}
function toUsdtAmount(amount, tradeCurrency, fxRate) {
  return tradeCurrency === "INR" ? amount / fxRate : amount;
}
function fromUsdtAmount(amountUsdt, tradeCurrency, fxRate) {
  return tradeCurrency === "INR" ? amountUsdt * fxRate : amountUsdt;
}

const MAX_LOGS = 300;
const MAX_FILLS = 100;

function dataDir() {
  for (const dir of [join(process.cwd(), "data"), "/tmp/mudrex-bots"]) {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, ".writable"), "1");
      return dir;
    } catch {
      /* try next */
    }
  }
  return "/tmp";
}
const STATE_FILE = join(dataDir(), "bots.json");
const TMP_FILE = `${STATE_FILE}.tmp`;

// In-memory fallback of the last successfully parsed state. If a read ever
// fails (corrupt/missing file), we serve this instead of silently returning
// an empty list — that's what made the UI look like bots were vanishing.
let lastGood = null;

function readAll() {
  if (!existsSync(STATE_FILE)) return lastGood ?? [];
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    lastGood = parsed;
    return parsed;
  } catch {
    return lastGood ?? [];
  }
}
function writeAll(bots) {
  // Atomic write: write to a temp file, then rename() over the target.
  writeFileSync(TMP_FILE, JSON.stringify(bots, null, 2));
  renameSync(TMP_FILE, STATE_FILE);
  lastGood = bots;
}

// Simple async mutex so concurrent ticks/UI actions never interleave.
let _queue = Promise.resolve();
function withLock(fn) {
  const run = _queue.then(fn, fn);
  _queue = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------------------
// Demo Account wallet — a real, persistent virtual balance per currency, so
// paper-mode bots have actual consequences (margin gets locked when a
// position opens, and returned +/- realized P&L when it closes) instead of
// simulating trades against infinite fake money. Same atomic-write + mutex
// pattern as the bot state above, in its own file so it survives restarts
// independently of any single bot.
// ---------------------------------------------------------------------------
const DEMO_WALLET_FILE = join(dataDir(), "demo-wallet.json");
const DEMO_WALLET_TMP = `${DEMO_WALLET_FILE}.tmp`;
const DEFAULT_DEMO_BALANCE = {
  INR: Number(process.env.DEMO_BALANCE_INR) || 100000,
  USDT: Number(process.env.DEMO_BALANCE_USDT) || 1000,
};
let lastGoodWallet = null;
function readDemoWallet() {
  if (!existsSync(DEMO_WALLET_FILE)) return lastGoodWallet ?? { ...DEFAULT_DEMO_BALANCE };
  try {
    const parsed = JSON.parse(readFileSync(DEMO_WALLET_FILE, "utf8"));
    lastGoodWallet = parsed;
    return parsed;
  } catch {
    return lastGoodWallet ?? { ...DEFAULT_DEMO_BALANCE };
  }
}
function writeDemoWallet(wallet) {
  writeFileSync(DEMO_WALLET_TMP, JSON.stringify(wallet, null, 2));
  renameSync(DEMO_WALLET_TMP, DEMO_WALLET_FILE);
  lastGoodWallet = wallet;
}
let _walletQueue = Promise.resolve();
function withWalletLock(fn) {
  const run = _walletQueue.then(fn, fn);
  _walletQueue = run.catch(() => {});
  return run;
}
function getDemoWallet(currency) {
  const wallet = readDemoWallet();
  return { currency, balance: wallet[currency] ?? DEFAULT_DEMO_BALANCE[currency] ?? 0 };
}
// Atomically attempts to debit `amount` (must be positive) from the demo
// wallet — used to reserve margin when a paper position opens or adds to
// itself. Returns the new balance if there was enough to cover it, or
// `null` if not (the caller should then skip the trade, exactly like a
// real exchange would reject an under-margined order — this is the actual
// sanity check paper trading was missing).
function reserveDemoMargin(currency, amount) {
  return withWalletLock(() => {
    const wallet = readDemoWallet();
    const current = wallet[currency] ?? DEFAULT_DEMO_BALANCE[currency] ?? 0;
    if (current < amount) return null;
    wallet[currency] = current - amount;
    writeDemoWallet(wallet);
    return wallet[currency];
  });
}
// Returns margin (plus/minus realized P&L, which can be negative) to the
// demo wallet when a paper position closes.
function releaseDemoMargin(currency, amount) {
  return withWalletLock(() => {
    const wallet = readDemoWallet();
    const current = wallet[currency] ?? DEFAULT_DEMO_BALANCE[currency] ?? 0;
    wallet[currency] = current + amount;
    writeDemoWallet(wallet);
    return wallet[currency];
  });
}
function resetDemoWallet(currency) {
  return withWalletLock(() => {
    const wallet = readDemoWallet();
    wallet[currency] = DEFAULT_DEMO_BALANCE[currency] ?? 0;
    writeDemoWallet(wallet);
    return wallet[currency];
  });
}

function log(bot, level, message) {
  bot.logs.push({ ts: new Date().toISOString(), level, message });
  if (bot.logs.length > MAX_LOGS) bot.logs.splice(0, bot.logs.length - MAX_LOGS);
}
function fill(bot, entry) {
  bot.fills = bot.fills || [];
  bot.fills.push({ ts: new Date().toISOString(), ...entry });
  if (bot.fills.length > MAX_FILLS) bot.fills.splice(0, bot.fills.length - MAX_FILLS);
}

function listBots() {
  return readAll();
}

function defaultOptions(input) {
  const o = input.options || {};
  const num = (v) => (v != null && v !== "" ? Number(v) : null);
  return {
    stopLossPct: num(o.stopLossPct), // per-cycle stop loss (Customize parameters)
    cooldownSec: Number(o.cooldownSec) || 0,
    maxActiveCycles: Number(o.maxActiveCycles) || 1,
    totalTakeProfitPct: num(o.totalTakeProfitPct), // bot-level "Total Take Profit" — stops the whole bot
    totalStopLossPct: num(o.totalStopLossPct), // bot-level "Total Stop Loss" — stops the whole bot

    // --- Trailing Take Profit (new, entirely opt-in, DCA only) ---
    // Defaults to false: every existing bot's take-profit behavior is
    // unchanged — it still closes the instant price hits takeProfitPct.
    // When enabled, hitting takeProfitPct no longer closes immediately;
    // instead the bot tracks the best unrealized PnL% seen since then, and
    // only closes once price pulls back trailingTakeProfitDeviationPct from
    // that peak — locking in more of a strong move instead of capping it at
    // a fixed target. This is the same mechanic as Binance/3Commas trailing
    // take-profit. See tickDca's take-profit branch.
    trailingTakeProfitEnabled: !!o.trailingTakeProfitEnabled,
    trailingTakeProfitDeviationPct: num(o.trailingTakeProfitDeviationPct) ?? 0.3,
    feePct: num(o.feePct) ?? DEFAULT_FEE_PCT, // per-side fee %, defaults to Mudrex's 0.05%
    // Regime supervisor: when enabled, the bot stops OPENING new positions
    // while the market is classified as trending, and resumes in chop. It
    // never force-closes existing inventory — that would just realise the
    // drawdown a grid is designed to hold through.
    regimeSupervisorEnabled: !!o.regimeSupervisorEnabled,
    // Use Binance 1s klines for fill detection instead of Mudrex 1m. Opt-in
    // because it introduces basis risk: Binance is a different venue, so its
    // price path is a PROXY for Mudrex's. The price-diff logger exists to
    // quantify how good a proxy it is before you rely on it.
    useBinanceFeed: !!o.useBinanceFeed,

    // --- Smart Trade Filter (new, entirely opt-in) ---
    // Defaults to false: every existing bot and every bot created without
    // explicitly setting this continues to behave exactly as before. When
    // true, a new pre-entry check (multi-timeframe TA + Groq + validation)
    // gates ONLY the opening of a new cycle/position — see tickDca/tickGrid.
    smartFilterEnabled: !!o.smartFilterEnabled,
    // If the analysis itself fails (Groq down, no key, network issue), the
    // default is to block the entry (fail-closed) rather than trade blind.
    // Set true to fail-open instead (skip the check, trade as before).
    smartFilterFailOpen: !!o.smartFilterFailOpen,
    // Optional per-bot override of the Groq model; falls back to a sane
    // default in strategyEngine.js if not set.
    groqModel: o.groqModel || null,
    // Optional per-bot Groq API key override. Ticks run autonomously
    // server-side (no browser session to read localStorage from), so by
    // default this reads process.env.GROQ_API_KEY — the same pattern
    // already used for MUDREX_API_SECRET. Setting a key here instead means
    // it is stored in bots.json in plain text alongside the rest of the bot
    // config; the env var is the more secure option and is recommended.
    groqApiKey: o.groqApiKey || null,
    // Per-bot override of the validation thresholds (confidence, etc). Any
    // field left unset falls back to the global defaults in strategyEngine.js
    // (themselves configurable via env vars).
    smartFilterThresholds: o.smartFilterThresholds && typeof o.smartFilterThresholds === "object" ? o.smartFilterThresholds : null,
  };
}

// Shared numeric coercion — `num` inside defaultOptions() is local to that
// function and is NOT visible here. The scalper config block below
// originally called that wrong-scope `num`, and every SCALPER bot creation
// failed with "num is not defined" as a result.
function toNum(v, fallback = null) {
  if (v == null || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function createBot(input) {
  return withLock(() => {
    const bots = readAll();
    const bot = {
      id: randomUUID(),
      name: input.name || `${input.strategy || "DCA"} ${input.symbol || ""}`.trim(),
      createdAt: new Date().toISOString(),
      status: "STOPPED",
      mode: input.mode === "LIVE" ? "LIVE" : "PAPER",
      strategy: ["GRID", "SCALPER"].includes(input.strategy) ? input.strategy : "DCA",
      symbol: (input.symbol || "").toUpperCase(),
      side: input.side || "LONG",
      tradeCurrency: input.tradeCurrency || "INR",
      leverage: Number(input.leverage) || 1,
      dca: input.dca,
      grid: input.grid,
      scalper: input.scalper ? {
        timeframe: ["1m", "3m", "5m"].includes(input.scalper.timeframe) ? input.scalper.timeframe : "1m",
        amountPerTrade: toNum(input.scalper.amountPerTrade, 1000),
        emaFast: toNum(input.scalper.emaFast, 20),
        emaSlow: toNum(input.scalper.emaSlow, 50),
        atrPeriod: toNum(input.scalper.atrPeriod, 14),
        rsiPeriod: toNum(input.scalper.rsiPeriod, 14),
        volLookback: toNum(input.scalper.volLookback, 20),
        volSpikeRatio: toNum(input.scalper.volSpikeRatio, 1.2),
        pullbackTolerancePct: toNum(input.scalper.pullbackTolerancePct, 0.25),
        minAtrPct: toNum(input.scalper.minAtrPct, 0.15),
        maxAtrPct: toNum(input.scalper.maxAtrPct, 3.0),
        minConfidence: toNum(input.scalper.minConfidence, 85),
        takeProfitPct: toNum(input.scalper.takeProfitPct, 1.0),
        atrTrailMult: toNum(input.scalper.atrTrailMult, 1.5),
        maxHoldMinutes: toNum(input.scalper.maxHoldMinutes, 10),
        hardStopPct: toNum(input.scalper.hardStopPct, null), // off by default — see scalper.js DEFAULTS comment
        allowLong: input.scalper.allowLong !== false,
        allowShort: input.scalper.allowShort !== false,
        // "top50" auto-scans CoinGecko's top-50-by-market-cap (filtered to
        // symbols actually listed on Binance), an array is an explicit
        // custom list, and anything else (including absent) is the
        // original single-symbol mode using bot.symbol — fully backward
        // compatible with every scalper bot created before this existed.
        watchlist: input.scalper.watchlist === "top50" ? "top50"
          : Array.isArray(input.scalper.watchlist) && input.scalper.watchlist.length
            ? input.scalper.watchlist.map((s) => String(s).toUpperCase())
            : null,
      } : null,
      options: defaultOptions(input),
      state: {
        filledSafetyOrders: 0,
        entryPrice: null,
        quantity: 0,
        orderIds: [],
        gridLevels: null,
        cooldownUntil: null,
        cyclesCompleted: 0,
        leverageConfirmed: false,
        realizedPnl: 0,
        realizedPnlAbs: 0,
        lastPrice: null,
        peakPnlPct: null, // tracks the best unrealized PnL% seen once trailing take-profit engages
        lockedMargin: 0, // PAPER only: margin currently reserved from the demo wallet for this bot's open cycle
        cycleOpenedAt: null, // when the current position first opened — used for trade duration
        lastCandleTs: 0, // newest candle already used for fill detection — prevents double-processing
        feesPaid: 0, // cumulative trading fees, in trade currency
        regimePaused: false,
        regimeNote: null,
        activeSide: null,      // SCALPER only — null when flat, LONG/SHORT when in a position
        activeSymbol: null,    // SCALPER only — the specific symbol currently traded (watchlist mode can differ from bot.symbol)
        peakPrice: null,       // SCALPER only — best price since entry, drives the ATR trail
        lastNoSetupLog: null,  // SCALPER only — throttles the "no setup" log line
        lastAiNote: null,      // SCALPER only — last AI confirmation result, shown on the bot card
        lastAiThinking: null,  // SCALPER only — the model's full reasoning trail, for genuine visibility into why
        scanStatus: null,      // SCALPER watchlist mode — per-symbol pass/fail from the most recent scan
        lastScanAt: null,      // SCALPER watchlist mode — when the scan above was taken
        scanBtcTrend: null,    // SCALPER watchlist mode — BTC trend context passed to AI confirmation
        scanSentiment: null,   // SCALPER watchlist mode — Fear & Greed context passed to AI confirmation
        leverageConfirmedSymbols: null, // SCALPER watchlist mode — per-symbol leverage-set tracking (see ensureLeverage)
        untradableSymbols: null, // SCALPER watchlist mode — symbols that passed the Binance scan but failed on Mudrex, permanently excluded from future scans
        activeExecSymbol: null, // SCALPER — the exact symbol string Mudrex validated for the active position (may differ from activeSymbol, e.g. contract-multiplier names)
        resolvedSymbol: null, // SCALPER legacy (non-watchlist) mode — the configured symbol resolved once against Mudrex naming conventions, cached
      },
      logs: [],
      fills: [],
      pnlHistory: [], // real snapshots recorded on every cycle close — see recordPnlSnapshot
      trades: [], // completed open→close round-trips — see recordTrade
    };
    log(bot, "info", `Bot created (${bot.mode} mode)`);
    bots.push(bot);
    writeAll(bots);
    return bot;
  });
}

function deleteBot(id) {
  return withLock(() => {
    writeAll(readAll().filter((b) => b.id !== id));
    return { ok: true };
  });
}

function setStatus(id, status, message) {
  return withLock(() => {
    const bots = readAll();
    const bot = bots.find((b) => b.id === id);
    if (!bot) throw new Error("Bot not found");
    bot.status = status;
    if (message) log(bot, status === "ERROR" ? "error" : "info", message);
    writeAll(bots);
    return bot;
  });
}

// Records a real data point every time a cycle actually closes — the only
// honest way to chart bot performance over time, since this app doesn't
// poll and store balance snapshots on some fixed interval. Capped so it
// can't grow unbounded on a long-running, high-frequency bot (e.g. a
// reversal grid closing many small cycles).
function recordPnlSnapshot(bot) {
  if (!bot.pnlHistory) bot.pnlHistory = [];
  bot.pnlHistory.push({ ts: new Date().toISOString(), realizedPnl: bot.state.realizedPnl, realizedPnlAbs: bot.state.realizedPnlAbs });
  if (bot.pnlHistory.length > 1000) bot.pnlHistory = bot.pnlHistory.slice(-1000);
}

// Records a completed round-trip with everything a trade-detail view needs.
// Kept separate from `fills` (which logs every individual order, open or
// close) because a "trade" here means a matched open→close pair with a
// realized result — that's what a per-trade detail screen is actually
// showing. Every field is captured at close time from real engine state,
// never reconstructed or estimated after the fact.
function recordTrade(bot, { side, qty, openPrice, closePrice, openedAt, pnlAbs, pnlPct, closedBy, takeProfitPrice, margin, symbol }) {
  if (!bot.trades) bot.trades = [];
  bot.trades.push({
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    symbol: symbol || bot.symbol,
    side,
    qty,
    openPrice,
    closePrice,
    openedAt: openedAt || null,
    closedAt: new Date().toISOString(),
    pnlAbs,
    pnlPct,
    closedBy,
    takeProfitPrice: takeProfitPrice ?? null,
    margin: margin ?? null,
    mode: bot.mode,
    tradeCurrency: bot.tradeCurrency,
    leverage: bot.leverage,
    botName: bot.name,
  });
  if (bot.trades.length > 500) bot.trades = bot.trades.slice(-500);
}

function resetCycle(bot) {
  bot.state.filledSafetyOrders = 0;
  bot.state.entryPrice = null;
  bot.state.quantity = 0;
  bot.state.orderIds = [];
  bot.state.peakPnlPct = null;
  bot.state.cycleOpenedAt = null;
  bot.state.cooldownUntil = bot.options.cooldownSec
    ? Date.now() + bot.options.cooldownSec * 1000
    : null;
}

// ---------------------------------------------------------------------------
// Smart Trade Filter gate — entirely new, entirely opt-in (see
// options.smartFilterEnabled in defaultOptions above). This is called from
// exactly two places: the moment a DCA bot is about to place its BASE order
// for a brand-new cycle, and the moment a GRID bot is about to fill its
// very first level. It is deliberately NOT applied to every subsequent
// safety order or grid level fill — those are core to how DCA/Grid already
// average into a position, and gating each one would change the existing
// averaging behavior rather than just adding a smarter entry decision. If a
// different behavior is wanted (e.g. gating every safety order too), that's
// a bigger, riskier change to the existing strategy mechanics and should be
// a deliberate follow-up, not bundled in silently here.
// ---------------------------------------------------------------------------
async function checkSmartFilter(bot, client) {
  const apiKey = bot.options.groqApiKey || process.env.GROQ_API_KEY;
  const thresholds = bot.options.smartFilterThresholds
    ? { ...SMART_FILTER_THRESHOLDS, ...bot.options.smartFilterThresholds }
    : SMART_FILTER_THRESHOLDS;
  try {
    const result = await runSmartFilter({
      client, symbol: bot.symbol, side: bot.side, strategy: bot.strategy,
      apiKey, model: bot.options.groqModel, thresholds,
    });
    return result.validation.approved
      ? { approved: true, reasons: [], signal: result.signal }
      : { approved: false, reasons: result.validation.reasons, signal: result.signal };
  } catch (e) {
    // Analysis itself failed (no key, Groq down, network issue, etc). Default
    // is fail-closed — skip this entry rather than trade blind — but a bot
    // can opt into fail-open if it would rather trade as if the filter were
    // off whenever the check itself is unavailable.
    if (bot.options.smartFilterFailOpen) {
      return { approved: true, reasons: [`smart filter unavailable (${e.message}) — failing open`], signal: null };
    }
    return { approved: false, reasons: [`smart filter error: ${e.message}`], signal: null };
  }
}

async function placeOrder(client, bot, side, qty, price, symbolOverride) {
  const symbol = symbolOverride || bot.symbol;
  if (bot.mode === "LIVE") {
    // Confirmed against Mudrex's own "Create new order" docs:
    //   - order_price IS required, even for a MARKET trigger_type — it's
    //     validated against the asset's permissible LONG/SHORT price range.
    //     This was missing entirely before, which would have failed right
    //     after the trigger_type fix with a new "order_price required" error.
    //   - order_type is direction (LONG/SHORT); trigger_type is execution
    //     style (MARKET here, since bots always want immediate execution).
    const order = await client.createOrder(symbol, {
      leverage: String(bot.leverage),
      quantity: String(qty.toFixed(6)),
      order_price: String(price),
      order_type: side,
      trigger_type: "MARKET",
      trade_currency: bot.tradeCurrency,
    });
    const orderId = order.id || order.order_id;
    bot.state.orderIds.push(orderId);
    fill(bot, { side, qty, price, mode: "LIVE", orderId, symbol });
    return orderId;
  }
  fill(bot, { side, qty, price, mode: "PAPER", orderId: null, symbol });
  return null;
}

// Paper-mode bots should never need a connected Mudrex account just to see
// a price — that was the actual cause of "not even 1 order is placed": every
// tick called the authenticated `getAsset`, which throws NO_AUTH until the
// user pastes a secret, silently killing every paper-mode tick. Live-mode
// bots still use the authenticated price (it's already required to place
// the real order), but paper bots now read the public, no-auth kline feed.
// Returns the recent price RANGE, not just a single point. This matters
// enormously for limit-order fill detection: a resting order at price P
// fills the moment price touches P, even if price bounces straight back
// before the next poll. Sampling only the close means a 100 → 98 → 100
// round trip inside one interval looks like "no movement at all", so every
// level touched in between is silently missed. On a tight grid that's the
// overwhelming majority of fills. We already fetch 1m candles here (which
// carry open/high/low/close/volume) — we were just discarding the high and
// low. `sinceSec` bounds the window to roughly the elapsed tick interval so
// we don't re-fill against stale candles we already processed.
// Full OHLCV series for indicator computation (ema/atr/rsi/vwap all need the
// whole array, not just a range). Always requests Mudrex's confirmed "1m"
// aggregation — "3m"/"5m" are NOT assumed to be supported server-side; they
// are built locally by resampling 1m candles, which is safer than guessing
// at an aggregation string the API might reject.
async function fetchOhlcv1m(client, symbol, bars) {
  const asset = symbol.endsWith("USDT") ? `${symbol.slice(0, -4)}/USDT` : symbol;
  const end = Math.floor(Date.now() / 1000);
  const start = end - bars * 60 - 60;
  const data = await client.getKlines(asset, "1m", start, end);
  const raw = (data.asset_ticks && data.asset_ticks[asset.toLowerCase()]) || [];
  return raw.map(([t, o, h, l, c, v]) => ({ time: t, open: Number(o), high: Number(h), low: Number(l), close: Number(c), volume: Number(v) || 0 }));
}
function resampleCandles(candles1m, bucketMinutes) {
  if (bucketMinutes <= 1) return candles1m;
  const bucketSec = bucketMinutes * 60;
  const out = [];
  let cur = null;
  for (const c of candles1m) {
    const bucketStart = Math.floor(c.time / bucketSec) * bucketSec;
    if (!cur || cur.time !== bucketStart) {
      if (cur) out.push(cur);
      cur = { time: bucketStart, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume };
    } else {
      cur.high = Math.max(cur.high, c.high);
      cur.low = Math.min(cur.low, c.low);
      cur.close = c.close;
      cur.volume += c.volume;
    }
  }
  if (cur) out.push(cur);
  return out;
}

async function getPublicMarket(client, symbol, sinceSec = 120, afterTs = 0) {
  const asset = symbol.endsWith("USDT") ? `${symbol.slice(0, -4)}/USDT` : symbol;
  const end = Math.floor(Date.now() / 1000);
  const start = end - Math.max(600, sinceSec + 120); // always pull enough history to be safe
  const data = await client.getKlines(asset, "1m", start, end);
  const candles = (data.asset_ticks && data.asset_ticks[asset.toLowerCase()]) || [];
  if (!candles.length) throw new MudrexError(`No public price data for ${symbol}`, "NO_PRICE", 404);
  // Mudrex kline tuple: [ts, open, high, low, close, volume]
  const close = Number(candles[candles.length - 1][4]);
  // Only candles we have NOT already processed. Without this, consecutive
  // ticks re-examine the same candle (lookback windows overlap heavily —
  // especially at a fast tick interval), which defeats the same-interval
  // safety rule: an entry would fill on one tick and its paired exit would
  // fill on the next tick from that very same candle, crediting profit on a
  // price path the data never proved. Processing each candle exactly once
  // makes "a later interval" mean a genuinely later candle.
  const fresh = candles.filter((c) => Number(c[0]) > afterTs);
  if (!fresh.length) {
    // Nothing new since last tick — report the current price with a zero-width
    // range so no resting order can fill off already-processed data.
    return { price: close, high: close, low: close, lastTs: afterTs, hasNew: false };
  }
  let high = -Infinity, low = Infinity;
  for (const c of fresh) {
    high = Math.max(high, Number(c[2]));
    low = Math.min(low, Number(c[3]));
  }
  const lastTs = Math.max(...fresh.map((c) => Number(c[0])));
  return { price: close, high: Math.max(high, close), low: Math.min(low, close), lastTs, hasNew: true };
}
// Back-compat: some callers only need the last price.
async function getPublicPrice(client, symbol) {
  return (await getPublicMarket(client, symbol)).price;
}
// LIVE orders must land on an exact multiple of the asset's `quantity_step`
// (its lot size) and clear `min_contract` / `min_notional_value`, or Mudrex
// rejects the order with "quantity not a multiple of the quantity step" —
// exactly what happened. `getAsset` (already called for the LIVE price)
// returns all three, so we fetch it once per tick and reuse it for both.
//
// It also returns `min_leverage`/`max_leverage` for that specific asset
// (confirmed: BTCUSDT tops out at 100x — a bot configured for 150x will have
// its leverage rejected by Mudrex every single tick with "leverage out of
// permissible range," which then also fails the order itself since it's
// still requesting the same too-high leverage). We now clamp to the asset's
// real range before ever calling Set Leverage, so a bot never gets stuck
// retrying an impossible leverage forever.
async function ensureLeverage(bot, client, asset, symbolOverride) {
  const symbol = symbolOverride || bot.symbol;
  // A watchlist scalper trades many different symbols over its lifetime,
  // and leverage is set PER SYMBOL on the exchange — the single boolean
  // bot.state.leverageConfirmed (correct for every OTHER strategy, which
  // only ever trades one fixed symbol) would incorrectly skip setting
  // leverage on every symbol after the first one this bot ever traded.
  // Only bots given an explicit symbolOverride use the per-symbol map;
  // every existing strategy keeps the original boolean, untouched.
  if (symbolOverride) {
    if (bot.mode !== "LIVE") return;
    if (!bot.state.leverageConfirmedSymbols) bot.state.leverageConfirmedSymbols = {};
    if (bot.state.leverageConfirmedSymbols[symbol]) return;
    const minLev = Number(asset.min_leverage) || 1;
    const maxLev = Number(asset.max_leverage) || 100;
    const clamped = Math.min(Math.max(bot.leverage, minLev), maxLev);
    await client.setLeverage(symbol, clamped, bot.tradeCurrency);
    bot.state.leverageConfirmedSymbols[symbol] = true;
    log(bot, "info", `Leverage set to ${clamped}x for ${symbol} (${bot.tradeCurrency})`);
    return;
  }
  if (bot.mode !== "LIVE" || bot.state.leverageConfirmed) return;
  const minLev = Number(asset.min_leverage) || 1;
  const maxLev = Number(asset.max_leverage) || 100;
  const clamped = Math.min(Math.max(bot.leverage, minLev), maxLev);
  if (clamped !== bot.leverage) {
    log(bot, "info", `Requested leverage ${bot.leverage}x is outside ${bot.symbol}'s allowed range (${minLev}x–${maxLev}x) — using ${clamped}x instead`);
    bot.leverage = clamped;
  }
  await client.setLeverage(bot.symbol, bot.leverage, bot.tradeCurrency);
  bot.state.leverageConfirmed = true;
  log(bot, "info", `Leverage set to ${bot.leverage}x for ${bot.symbol} (${bot.tradeCurrency})`);
}
// Some exchanges quote extremely low-unit-price, high-supply tokens (meme
// coins especially) under a contract-multiplier symbol rather than the
// plain ticker — Binance uses "1000SHIBUSDT", Mudrex's own site confirms the
// same PREFIX convention for at least PEPE and X ("1000PEPEUSDT",
// "1000XUSDT"). This is a deterministic fact about how a specific exchange
// names a specific contract — NOT a judgment call, and specifically NOT
// something to hand to an LLM: a hallucinated-but-plausible symbol string
// used for a real order is a far worse failure than a correctly-declined
// trade. So this never guesses — it tries known naming conventions in order
// and uses the exchange's OWN response to confirm which one (if any) is
// real, before that string ever reaches an order.
function candidateSymbolVariants(baseSymbol) {
  const ticker = baseSymbol.replace(/USDT$/, "");
  return [
    baseSymbol,                // plain, e.g. SHIBUSDT
    `1000${ticker}USDT`,       // confirmed Mudrex/Binance convention, e.g. 1000SHIBUSDT
    `${ticker}1000USDT`,       // seen on some other venues, tried defensively
    `1000000${ticker}USDT`,    // a small number of assets use a 1M multiplier instead
  ];
}
// Tries each variant against Mudrex directly (via getMarketInfo, which is
// what actually validates a symbol exists) and returns the first that
// resolves, or null if none do. The scan/signal itself already ran against
// the real underlying asset's price action on Binance — this only resolves
// which exact string Mudrex wants for EXECUTING that same asset.
async function resolveMudrexSymbol(bot, client, baseSymbol) {
  for (const variant of candidateSymbolVariants(baseSymbol)) {
    try {
      const market = await getMarketInfo(bot, client, variant);
      if (variant !== baseSymbol) log(bot, "info", `Scalper: ${baseSymbol} trades on Mudrex as ${variant} (contract multiplier) — resolved automatically, not guessed.`);
      return { symbol: variant, market };
    } catch { /* try next convention */ }
  }
  return null;
}

async function getMarketInfo(bot, client, symbolOverride) {
  const symbol = symbolOverride || bot.symbol;
  const fxRate = bot.tradeCurrency === "INR" ? await getUsdInrRate() : 1;
  // How long since this bot last ticked — the window a resting order could
  // have been touched in. Clamped so a long outage doesn't replay hours of
  // candles as if every level filled just now.
  const lastTickMs = bot.state?.lastTick ? Date.now() - new Date(bot.state.lastTick).getTime() : 120_000;
  const sinceSec = Math.min(600, Math.max(60, Math.round(lastTickMs / 1000) + 30));
  if (bot.mode === "LIVE") {
    const asset = await client.getAsset(symbol, bot.tradeCurrency);
    await ensureLeverage(bot, client, asset, symbolOverride);
    const price = Number(asset.price);
    // getAsset gives an authoritative spot price but no range, so pull the
    // range from public klines too. Same fill semantics as PAPER — the two
    // modes must agree, or paper results won't predict live ones.
    let high = price, low = price, lastTs = bot.state?.lastCandleTs || 0, hasNew = false;
    try {
      const pub = await getPublicMarket(client, symbol, sinceSec, bot.state?.lastCandleTs || 0);
      if (pub.hasNew) { high = Math.max(pub.high, price); low = Math.min(pub.low, price); }
      lastTs = pub.lastTs; hasNew = pub.hasNew;
    } catch { /* fall back to the point price if klines are unavailable */ }
    return {
      price, high, low, lastTs, hasNew,
      quantityStep: Number(asset.quantity_step) || null,
      minContract: Number(asset.min_contract) || null,
      minNotional: Number(asset.min_notional_value) || null,
      fxRate,
    };
  }
  // Binance 1s candles give an ORDERED path through the interval rather than
  // one aggregate range, which is what lets the grid engines prove a within-
  // the-minute round trip instead of conservatively discarding it.
  if (bot.options?.useBinanceFeed) {
    try {
      const b = await marketFeed.getBinanceCandles(symbol, sinceSec, bot.state?.lastCandleTs || 0);
      return { price: b.price, high: b.high, low: b.low, lastTs: b.lastTs, hasNew: b.hasNew, candles: b.candles, feedSource: "binance", quantityStep: null, minContract: null, minNotional: null, fxRate };
    } catch (e) {
      log(bot, "info", `Binance feed unavailable (${e.message}) — falling back to Mudrex 1m candles`);
    }
  }
  const pub = await getPublicMarket(client, symbol, sinceSec, bot.state?.lastCandleTs || 0);
  return { price: pub.price, high: pub.high, low: pub.low, lastTs: pub.lastTs, hasNew: pub.hasNew, feedSource: "mudrex", quantityStep: null, minContract: null, minNotional: null, fxRate };
}
function roundToStep(qty, step) {
  if (!step || step <= 0) return qty;
  const decimals = (String(step).split(".")[1] || "").length;
  return Number((Math.round(qty / step) * step).toFixed(decimals));
}
function ceilToStep(qty, step) {
  if (!step || step <= 0) return qty;
  const decimals = (String(step).split(".")[1] || "").length;
  return Number((Math.ceil(qty / step) * step).toFixed(decimals));
}
// Adjusts a theoretical (amount / price) quantity to something Mudrex will
// actually accept: rounded to the lot size, bumped up to the exchange
// minimum contract size, and bumped up again if it falls below the minimum
// notional value. Paper-mode bots have no exchange metadata to check against
// (and don't need any, since nothing is actually submitted) so this is a
// no-op there.
//
// The min-notional bump MUST round up, never to nearest: rounding to
// nearest can land just *under* the minimum (confirmed live: 4.4 XRP at
// 1.1354 = 4.99576 USDT notional, a hair under the $5 minimum, rejected
// with "order value less than minimum required value" even though the
// naive rounding looked "close enough"). A small extra safety margin
// beyond the exact minimum also guards against the price ticking between
// our snapshot and Mudrex's own validation.
function adjustQuantity(qty, price, market) {
  if (!market.quantityStep) return qty;
  let q = roundToStep(qty, market.quantityStep);
  if (market.minContract && q < market.minContract) q = ceilToStep(market.minContract, market.quantityStep);
  if (market.minNotional && q * price < market.minNotional) {
    q = ceilToStep(market.minNotional / price, market.quantityStep);
    while (q * price < market.minNotional * 1.002) q = roundToStep(q + market.quantityStep, market.quantityStep);
    if (market.minContract && q < market.minContract) q = market.minContract;
  }
  return q;
}

// ---------------------------------------------------------------------------
// Trading fees. Mudrex Futures charges 0.05% per side (confirmed), so a
// round trip costs 0.10% of notional. This is NOT a rounding detail — it is
// decisive. A grid whose step is smaller than the round-trip fee loses money
// on every single fill no matter how well the engine works. The simulator
// previously modelled no fees at all, which made guaranteed-loss configs
// look profitable in demo. Everything below exists to stop that.
// ---------------------------------------------------------------------------
const DEFAULT_FEE_PCT = Number(process.env.FEE_RATE_PCT ?? 0.05); // per side, percent
function feeRateFor(bot) {
  const v = Number(bot?.options?.feePct);
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_FEE_PCT;
}
// Total fee for a full round trip, expressed in the bot's trade currency.
function computeRoundTripFee(bot, qty, openPrice, closePrice, fxRate) {
  const rate = feeRateFor(bot) / 100;
  const notionalUsdt = qty * openPrice + qty * closePrice;
  return fromUsdtAmount(notionalUsdt * rate, bot.tradeCurrency, fxRate);
}
// Minimum price move (as a % of price) needed just to break even on fees.
function breakEvenMovePct(bot) { return feeRateFor(bot) * 2; }

function computeMarginTradeCurrency(qty, price, leverage, tradeCurrency, fxRate) {
  const notionalUsdt = qty * price;
  const marginUsdt = notionalUsdt / (leverage || 1);
  return fromUsdtAmount(marginUsdt, tradeCurrency, fxRate);
}

// Returns true if the supervisor says this bot should hold off on NEW entries.
async function regimeBlocksEntry(bot, client) {
  if (!bot.options.regimeSupervisorEnabled) return false;
  try {
    const v = await getRegimeVerdict(client, bot.symbol, {
      groqKey: bot.options.groqApiKey || process.env.GROQ_API_KEY,
      geminiKey: bot.options.geminiApiKey || process.env.GEMINI_API_KEY,
    });
    const block = v.gridAdvice === "pause";
    bot.state.regimePaused = block;
    bot.state.regimeNote = `${v.regime}${v.confidence != null ? ` (${v.confidence}%)` : ""} — ${v.reasoning || ""}`.slice(0, 300);
    if (block && !v.cached) log(bot, "info", `Regime supervisor: ${v.regime} — holding off new entries. ${v.reasoning || ""}`);
    return block;
  } catch (e) {
    // Fail OPEN: a supervisor outage must not silently halt trading.
    bot.state.regimeNote = `supervisor unavailable: ${e.message}`;
    return false;
  }
}

async function tickDca(bot) {
  if (!bot.dca) return;
  const client = getMudrex();
  const market = await getMarketInfo(bot, client);
  const price = market.price;
  const high = market.high ?? price, low = market.low ?? price;
  if (market.lastTs) bot.state.lastCandleTs = market.lastTs; // each candle is processed exactly once
  // Ordered sub-windows for fill detection. With Binance 1s candles this is a
  // real price PATH; with Mudrex 1m data it degrades to a single aggregate
  // range, which is exactly the ambiguity the conservative rule guards against.
  const windows = (market.candles && market.candles.length)
    ? market.candles.map((k) => ({ low: k.low, high: k.high }))
    : [{ low, high }];
  bot.state.lastTick = new Date().toISOString();
  bot.state.lastPrice = price;

  if (bot.state.cooldownUntil && Date.now() < bot.state.cooldownUntil) {
    log(bot, "info", `Cooling down (${Math.ceil((bot.state.cooldownUntil - Date.now()) / 1000)}s left)`);
    return;
  }

  if (bot.state.entryPrice === null) {
    if (await regimeBlocksEntry(bot, client)) return;
    if (bot.options.smartFilterEnabled) {
      const filter = await checkSmartFilter(bot, client);
      if (!filter.approved) {
        log(bot, "info", `Smart filter blocked entry: ${filter.reasons.join("; ")}`);
        return; // skip this tick only — existing retry/cadence is unchanged, tries again next tick
      }
      log(bot, "info", `Smart filter approved entry${filter.signal ? ` (confidence ${filter.signal.confidence}, probability ${filter.signal.probability}): ${filter.signal.reasoning || ""}` : ""}`);
    }
    const amountUsdt = toUsdtAmount(bot.dca.baseOrderAmount, bot.tradeCurrency, market.fxRate);
    const qty = adjustQuantity(amountUsdt / price, price, market);
    if (bot.mode === "PAPER") {
      const margin = computeMarginTradeCurrency(qty, price, bot.leverage, bot.tradeCurrency, market.fxRate);
      const newBalance = await reserveDemoMargin(bot.tradeCurrency, margin);
      if (newBalance == null) {
        log(bot, "error", `Insufficient demo balance for base order (needs ~${margin.toFixed(2)} ${bot.tradeCurrency} margin) — skipping until balance is available`);
        return;
      }
      bot.state.lockedMargin += margin;
    }
    const orderId = await placeOrder(client, bot, bot.side, qty, price);
    bot.state.entryPrice = price;
    bot.state.cycleOpenedAt = new Date().toISOString();
    bot.state.quantity = qty;
    log(bot, "info", `${bot.mode} BASE ${bot.side} ${qty.toFixed(6)} @ ${price} (${bot.tradeCurrency})${orderId ? ` order ${orderId}` : ""}`);
    return;
  }

  const deviation = ((price - bot.state.entryPrice) / bot.state.entryPrice) * 100 * (bot.side === "LONG" ? -1 : 1);

  // Stop loss: force-close the whole cycle on an adverse move past the threshold.
  if (bot.options.stopLossPct && deviation <= -bot.options.stopLossPct) {
    const closeSide = bot.side === "LONG" ? "SHORT" : "LONG";
    await placeOrder(client, bot, closeSide, bot.state.quantity, price);
    const pnlPct = ((price - bot.state.entryPrice) / bot.state.entryPrice) * 100 * (bot.side === "LONG" ? 1 : -1);
    const pnlAbsUsdt = bot.state.quantity * (price - bot.state.entryPrice) * (bot.side === "LONG" ? 1 : -1);
    let pnlAbs = fromUsdtAmount(pnlAbsUsdt, bot.tradeCurrency, market.fxRate);
    const feeAbs = computeRoundTripFee(bot, bot.state.quantity, bot.state.entryPrice, price, market.fxRate);
    pnlAbs -= feeAbs;
    bot.state.feesPaid = (bot.state.feesPaid || 0) + feeAbs;
    bot.state.cyclesCompleted++;
    bot.state.realizedPnl += pnlPct;
    bot.state.realizedPnlAbs += pnlAbs;
    recordPnlSnapshot(bot);
    recordTrade(bot, { side: bot.side, qty: bot.state.quantity, openPrice: bot.state.entryPrice, closePrice: price, openedAt: bot.state.cycleOpenedAt, pnlAbs, pnlPct, closedBy: "Stop Loss", margin: bot.state.lockedMargin || null });
    if (bot.mode === "PAPER") { await releaseDemoMargin(bot.tradeCurrency, bot.state.lockedMargin + pnlAbs); bot.state.lockedMargin = 0; }
    log(bot, "error", `${bot.mode} STOP LOSS hit ${pnlPct.toFixed(2)}% (${pnlAbs >= 0 ? "+" : ""}${pnlAbs.toFixed(2)} ${bot.tradeCurrency}) — cycle closed`);
    resetCycle(bot);
    return;
  }

  const nextSo = bot.state.filledSafetyOrders + 1;
  if (nextSo <= bot.dca.maxSafetyOrders) {
    const trigger = bot.dca.priceDeviationPct * Math.pow(bot.dca.stepScale, nextSo - 1) * nextSo;
    if (deviation >= trigger) {
      const amount = bot.dca.safetyOrderAmount * Math.pow(bot.dca.volumeScale, nextSo - 1);
      const amountUsdt = toUsdtAmount(amount, bot.tradeCurrency, market.fxRate);
      const qty = adjustQuantity(amountUsdt / price, price, market);
      if (bot.mode === "PAPER") {
        const margin = computeMarginTradeCurrency(qty, price, bot.leverage, bot.tradeCurrency, market.fxRate);
        const newBalance = await reserveDemoMargin(bot.tradeCurrency, margin);
        if (newBalance == null) {
          log(bot, "error", `Insufficient demo balance for safety order #${nextSo} (needs ~${margin.toFixed(2)} ${bot.tradeCurrency} margin) — skipping this one`);
          return;
        }
        bot.state.lockedMargin += margin;
      }
      const orderId = await placeOrder(client, bot, bot.side, qty, price);
      const newTotal = bot.state.quantity + qty;
      bot.state.entryPrice = (bot.state.entryPrice * bot.state.quantity + price * qty) / newTotal;
      bot.state.quantity = newTotal;
      bot.state.filledSafetyOrders = nextSo;
      log(bot, "info", `${bot.mode} SO#${nextSo} ${qty.toFixed(6)} @ ${price} avg=${bot.state.entryPrice.toFixed(4)}${orderId ? ` order ${orderId}` : ""}`);
    }
  }

  const pnlPct = ((price - bot.state.entryPrice) / bot.state.entryPrice) * 100 * (bot.side === "LONG" ? 1 : -1);
  const closeCycle = async (reasonPrefix) => {
    const closeSide = bot.side === "LONG" ? "SHORT" : "LONG";
    await placeOrder(client, bot, closeSide, bot.state.quantity, price);
    const pnlAbsUsdt = bot.state.quantity * (price - bot.state.entryPrice) * (bot.side === "LONG" ? 1 : -1);
    let pnlAbs = fromUsdtAmount(pnlAbsUsdt, bot.tradeCurrency, market.fxRate);
    const feeAbs = computeRoundTripFee(bot, bot.state.quantity, bot.state.entryPrice, price, market.fxRate);
    pnlAbs -= feeAbs;
    bot.state.feesPaid = (bot.state.feesPaid || 0) + feeAbs;
    bot.state.cyclesCompleted++;
    bot.state.realizedPnl += pnlPct;
    bot.state.realizedPnlAbs += pnlAbs;
    recordPnlSnapshot(bot);
    recordTrade(bot, { side: bot.side, qty: bot.state.quantity, openPrice: bot.state.entryPrice, closePrice: price, openedAt: bot.state.cycleOpenedAt, pnlAbs, pnlPct, closedBy: reasonPrefix.includes("TRAILING") ? "Trailing Take Profit" : "Take Profit", takeProfitPrice: bot.state.entryPrice * (1 + (bot.dca.takeProfitPct / 100) * (bot.side === "LONG" ? 1 : -1)), margin: bot.state.lockedMargin || null });
    if (bot.mode === "PAPER") { await releaseDemoMargin(bot.tradeCurrency, bot.state.lockedMargin + pnlAbs); bot.state.lockedMargin = 0; }
    log(bot, "info", `${bot.mode} ${reasonPrefix} +${pnlPct.toFixed(2)}% (+${pnlAbs.toFixed(2)} ${bot.tradeCurrency}) — cycle reset`);
    resetCycle(bot);
  };

  if (bot.options.trailingTakeProfitEnabled) {
    // Once price first reaches the take-profit threshold, don't close
    // immediately — track the best PnL% seen since, and only close once
    // price pulls back trailingTakeProfitDeviationPct from that peak. This
    // never resets on a dip once engaged (that dip is exactly what we're
    // watching for), only when the cycle actually closes.
    if (bot.state.peakPnlPct == null) {
      if (pnlPct >= bot.dca.takeProfitPct) bot.state.peakPnlPct = pnlPct;
    } else {
      bot.state.peakPnlPct = Math.max(bot.state.peakPnlPct, pnlPct);
      const pullback = bot.state.peakPnlPct - pnlPct;
      if (pullback >= bot.options.trailingTakeProfitDeviationPct && bot.state.quantity > 0) {
        await closeCycle("TRAILING TAKE PROFIT");
      }
    }
  } else if (pnlPct >= bot.dca.takeProfitPct && bot.state.quantity > 0) {
    await closeCycle("TAKE PROFIT hit");
  }
}

function buildGridLevels(grid) {
  const { lowerPrice, upperPrice, gridCount } = grid;
  const step = (upperPrice - lowerPrice) / gridCount;
  const levels = [];
  for (let i = 0; i <= gridCount; i++) {
    levels.push({ price: lowerPrice + step * i, filled: false });
  }
  return levels;
}

async function tickGrid(bot) {
  // "Reversal" mode (new, opt-in via bot.grid.mode) is a genuinely different
  // mechanic — see tickGridReversal below — so it gets its own function
  // entirely rather than branching deep inside this one. Every existing bot
  // (and every bot created without explicitly setting grid.mode) has no
  // `mode` field at all, so this check is always false for them and they
  // fall straight through to the exact same directional logic as before —
  // byte-for-byte unchanged.
  if (bot.grid && bot.grid.mode === "reversal") return tickGridReversal(bot);
  if (!bot.grid) return;
  const client = getMudrex();
  const market = await getMarketInfo(bot, client);
  const price = market.price;
  const high = market.high ?? price, low = market.low ?? price;
  if (market.lastTs) bot.state.lastCandleTs = market.lastTs; // each candle is processed exactly once
  // Ordered sub-windows for fill detection. With Binance 1s candles this is a
  // real price PATH; with Mudrex 1m data it degrades to a single aggregate
  // range, which is exactly the ambiguity the conservative rule guards against.
  const windows = (market.candles && market.candles.length)
    ? market.candles.map((k) => ({ low: k.low, high: k.high }))
    : [{ low, high }];
  // Captured BEFORE we overwrite lastPrice below — this is the reference
  // point for detecting a genuine crossing (see the fill loop). It's `null`
  // on this bot's very first tick ever, and deliberately nulled out again
  // whenever the grid is rebuilt (below), so a fresh/reset grid never
  // mistakes "price currently sits below several unfilled levels" for
  // "price just swept through all of them" — see the fill-loop comment.
  const prevPrice = bot.state.lastPrice;
  bot.state.lastTick = new Date().toISOString();
  bot.state.lastPrice = price;

  if (!bot.state.gridLevels) {
    bot.state.gridLevels = buildGridLevels(bot.grid);
    log(bot, "info", `Grid initialized: ${bot.state.gridLevels.length} levels between ${bot.grid.lowerPrice} and ${bot.grid.upperPrice}`);
  }

  if (price < bot.grid.lowerPrice || price > bot.grid.upperPrice) {
    log(bot, "info", `Price ${price} outside grid range — waiting`);
    return;
  }

  // Per-cycle stop loss: force-close the whole grid position on an adverse move.
  if (bot.options.stopLossPct && bot.state.entryPrice) {
    const deviation = ((price - bot.state.entryPrice) / bot.state.entryPrice) * 100 * (bot.side === "LONG" ? -1 : 1);
    if (deviation >= bot.options.stopLossPct) {
      const closeSide = bot.side === "LONG" ? "SHORT" : "LONG";
      await placeOrder(client, bot, closeSide, bot.state.quantity, price);
      const pnlPct = ((price - bot.state.entryPrice) / bot.state.entryPrice) * 100 * (bot.side === "LONG" ? 1 : -1);
      const pnlAbsUsdt = bot.state.quantity * (price - bot.state.entryPrice) * (bot.side === "LONG" ? 1 : -1);
      let pnlAbs = fromUsdtAmount(pnlAbsUsdt, bot.tradeCurrency, market.fxRate);
    const feeAbs = computeRoundTripFee(bot, bot.state.quantity, bot.state.entryPrice, price, market.fxRate);
    pnlAbs -= feeAbs;
    bot.state.feesPaid = (bot.state.feesPaid || 0) + feeAbs;
      bot.state.cyclesCompleted++;
      bot.state.realizedPnl += pnlPct;
      bot.state.realizedPnlAbs += pnlAbs;
    recordPnlSnapshot(bot);
      recordTrade(bot, { side: bot.side, qty: bot.state.quantity, openPrice: bot.state.entryPrice, closePrice: price, openedAt: bot.state.cycleOpenedAt, pnlAbs, pnlPct, closedBy: "Stop Loss", margin: bot.state.lockedMargin || null });
      if (bot.mode === "PAPER") { await releaseDemoMargin(bot.tradeCurrency, bot.state.lockedMargin + pnlAbs); bot.state.lockedMargin = 0; }
      log(bot, "error", `${bot.mode} GRID STOP LOSS hit ${pnlPct.toFixed(2)}% (${pnlAbs >= 0 ? "+" : ""}${pnlAbs.toFixed(2)} ${bot.tradeCurrency}) — grid reset`);
      bot.state.gridLevels = buildGridLevels(bot.grid);
      bot.state.quantity = 0;
      bot.state.entryPrice = null;
      bot.state.orderIds = [];
      bot.state.lastPrice = null; // force a fresh reference before any level can fill again
      return;
    }
  }

  // Smart filter gates only the FIRST fill of a fresh grid (quantity still
  // 0 — no position open yet). Once a position exists, subsequent level
  // fills proceed exactly as before: gating every level would change how
  // the grid strategy itself works, not just add a smarter entry decision.
  if (bot.state.quantity === 0 && await regimeBlocksEntry(bot, client)) return;
  if (bot.options.smartFilterEnabled && bot.state.quantity === 0) {
    const filter = await checkSmartFilter(bot, client);
    if (!filter.approved) {
      log(bot, "info", `Smart filter blocked grid entry: ${filter.reasons.join("; ")}`);
      return;
    }
    log(bot, "info", `Smart filter approved grid entry${filter.signal ? ` (confidence ${filter.signal.confidence}, probability ${filter.signal.probability}): ${filter.signal.reasoning || ""}` : ""}`);
  }

  // A level fills when a resting limit order at that price would have been
  // TOUCHED during the interval — i.e. the level lies inside the [low, high]
  // range the market actually covered since the last tick. This replaced an
  // earlier close-to-close crossing test which, while it correctly fixed the
  // original phantom pile-up bug (where every unfilled level above current
  // price fired at once on a fresh grid), still missed any level that was
  // touched and left within a single polling interval — the majority of
  // fills on a tight grid.
  //
  // The `prevPrice == null` guard is what preserves the pile-up fix: on the
  // first tick after creation or reset, nothing fills, because those orders
  // weren't actually resting during that historical window.
  let filledThisTick = 0;
  if (prevPrice != null) {
   for (const w of windows) {
    const touched = (p) => p >= w.low && p <= w.high;
    for (const level of bot.state.gridLevels) {
      if (level.filled) continue;
      if (!touched(level.price)) continue;
      const amountUsdt = toUsdtAmount(bot.grid.amountPerGrid, bot.tradeCurrency, market.fxRate);
      const qtyPerLevel = adjustQuantity(amountUsdt / level.price, level.price, market);
      if (bot.mode === "PAPER") {
        const margin = computeMarginTradeCurrency(qtyPerLevel, level.price, bot.leverage, bot.tradeCurrency, market.fxRate);
        const newBalance = await reserveDemoMargin(bot.tradeCurrency, margin);
        if (newBalance == null) {
          log(bot, "error", `Insufficient demo balance for grid level @ ${level.price.toFixed(4)} (needs ~${margin.toFixed(2)} ${bot.tradeCurrency} margin) — skipping this level`);
          continue;
        }
        bot.state.lockedMargin += margin;
      }
      const orderId = await placeOrder(client, bot, bot.side, qtyPerLevel, level.price);
      level.filled = true;
      const newTotal = bot.state.quantity + qtyPerLevel;
      if (bot.state.entryPrice === null) bot.state.cycleOpenedAt = new Date().toISOString();
      bot.state.entryPrice = bot.state.entryPrice === null
        ? level.price
        : (bot.state.entryPrice * bot.state.quantity + level.price * qtyPerLevel) / newTotal;
      bot.state.quantity = newTotal;
      bot.state.orderIds.push(orderId);
      filledThisTick++;
      log(bot, "info", `${bot.mode} GRID fill @ ${level.price.toFixed(4)} qty ${qtyPerLevel.toFixed(6)}${orderId ? ` order ${orderId}` : ""}`);
    }
   }
  }
  if (!filledThisTick) log(bot, "info", `GRID scan price=${price} range=${bot.grid.lowerPrice}-${bot.grid.upperPrice}${prevPrice == null ? " (establishing price reference — no fills yet this tick)" : ""}`);

  const allFilled = bot.state.gridLevels.every((l) => l.filled);
  const takeProfitHit = bot.side === "LONG" ? price >= bot.grid.upperPrice : price <= bot.grid.lowerPrice;
  if (allFilled && takeProfitHit && bot.state.quantity > 0) {
    const closeSide = bot.side === "LONG" ? "SHORT" : "LONG";
    await placeOrder(client, bot, closeSide, bot.state.quantity, price);
    const pnlPct = ((price - bot.state.entryPrice) / bot.state.entryPrice) * 100 * (bot.side === "LONG" ? 1 : -1);
    const pnlAbsUsdt = bot.state.quantity * (price - bot.state.entryPrice) * (bot.side === "LONG" ? 1 : -1);
    let pnlAbs = fromUsdtAmount(pnlAbsUsdt, bot.tradeCurrency, market.fxRate);
    const feeAbs = computeRoundTripFee(bot, bot.state.quantity, bot.state.entryPrice, price, market.fxRate);
    pnlAbs -= feeAbs;
    bot.state.feesPaid = (bot.state.feesPaid || 0) + feeAbs;
    bot.state.cyclesCompleted++;
    bot.state.realizedPnl += pnlPct;
    bot.state.realizedPnlAbs += pnlAbs;
    recordPnlSnapshot(bot);
    recordTrade(bot, { side: bot.side, qty: bot.state.quantity, openPrice: bot.state.entryPrice, closePrice: price, openedAt: bot.state.cycleOpenedAt, pnlAbs, pnlPct, closedBy: "Take Profit", takeProfitPrice: bot.side === "LONG" ? bot.grid.upperPrice : bot.grid.lowerPrice, margin: bot.state.lockedMargin || null });
    if (bot.mode === "PAPER") { await releaseDemoMargin(bot.tradeCurrency, bot.state.lockedMargin + pnlAbs); bot.state.lockedMargin = 0; }
    log(bot, "info", `${bot.mode} GRID cycle closed +${pnlPct.toFixed(2)}% (+${pnlAbs.toFixed(2)} ${bot.tradeCurrency}) — resetting levels`);
    bot.state.gridLevels = buildGridLevels(bot.grid);
    bot.state.quantity = 0;
    bot.state.entryPrice = null;
    bot.state.orderIds = [];
    bot.state.lastPrice = null; // force a fresh reference before any level can fill again
  }
}

// ---------------------------------------------------------------------------
// Reversal Grid — a genuinely different mechanic from the directional grid
// above, entirely new and opt-in (bot.grid.mode === "reversal").
//
// The directional grid accumulates a position across every level and only
// realizes profit once, at the very end, when the whole range fills and
// price returns to the far boundary. A reversal grid instead splits into
// two independent halves at setup time:
//   - Cells entirely at/below the price it was created at are "buy cells":
//     they buy at their lower bound as price drops onto them, and sell to
//     close at their upper bound as price rises back through it — realizing
//     a small profit on every individual up-down oscillation through that
//     cell, any number of times, not just once.
//   - Cells above that price are "sell cells": the mirror image — short at
//     the upper bound as price rises onto them, buy back to close at the
//     lower bound as price falls back through it.
// Each cell holds at most one unit of inventory, so total possible exposure
// is bounded exactly the same way the directional grid's is (every level
// filled at once) — this is not a lower-risk strategy, just a different,
// continuously-realizing one. It fully reuses the same genuine-crossing
// detection (previous tick's price vs this tick's, not a static snapshot)
// that fixed the directional grid's pile-up bug, and the same demo-wallet
// margin reserve/release used everywhere else in paper mode.
// ---------------------------------------------------------------------------
function buildGridCells(grid, currentPrice) {
  const step = (grid.upperPrice - grid.lowerPrice) / grid.gridCount;
  const cells = [];
  for (let i = 0; i < grid.gridCount; i++) {
    const lower = grid.lowerPrice + step * i;
    const upper = grid.lowerPrice + step * (i + 1);
    // Fixed at creation time, not decided dynamically per tick — a cell
    // entirely below the setup price is a buy (long) cell for its whole
    // life; one above is a sell (short) cell. This avoids any ambiguity
    // about which direction a cell "should" trade if price approaches it
    // from an unexpected side later.
    const kind = upper <= currentPrice ? "buy" : "sell";
    cells.push({ lower, upper, kind, state: "empty", qty: 0, entryPrice: null });
  }
  return cells;
}

async function tickGridReversal(bot) {
  if (!bot.grid) return;
  const client = getMudrex();
  const market = await getMarketInfo(bot, client);
  const price = market.price;
  const high = market.high ?? price, low = market.low ?? price;
  if (market.lastTs) bot.state.lastCandleTs = market.lastTs; // each candle is processed exactly once
  // Ordered sub-windows for fill detection. With Binance 1s candles this is a
  // real price PATH; with Mudrex 1m data it degrades to a single aggregate
  // range, which is exactly the ambiguity the conservative rule guards against.
  const windows = (market.candles && market.candles.length)
    ? market.candles.map((k) => ({ low: k.low, high: k.high }))
    : [{ low, high }];
  const prevPrice = bot.state.lastPrice;
  bot.state.lastTick = new Date().toISOString();
  bot.state.lastPrice = price;

  if (!bot.state.gridCells) {
    bot.state.gridCells = buildGridCells(bot.grid, price);
    const buyCells = bot.state.gridCells.filter((c) => c.kind === "buy").length;
    log(bot, "info", `Reversal grid initialized: ${buyCells} buy cell(s) below ${price.toFixed(4)}, ${bot.state.gridCells.length - buyCells} sell cell(s) above`);
  }

  if (price < bot.grid.lowerPrice || price > bot.grid.upperPrice) {
    log(bot, "info", `Price ${price} outside grid range — waiting`);
    return;
  }

  // Smart filter gates only the very first fill of a fresh reversal grid
  // (nothing open in any cell yet) — same rule as the directional grid.
  if (bot.state.gridCells.every((c) => c.state === "empty") && await regimeBlocksEntry(bot, client)) return;
  if (bot.options.smartFilterEnabled && bot.state.gridCells.every((c) => c.state === "empty")) {
    const filter = await checkSmartFilter(bot, client);
    if (!filter.approved) {
      log(bot, "info", `Smart filter blocked reversal grid entry: ${filter.reasons.join("; ")}`);
      return;
    }
    log(bot, "info", `Smart filter approved reversal grid entry${filter.signal ? ` (confidence ${filter.signal.confidence}, probability ${filter.signal.probability}): ${filter.signal.reasoning || ""}` : ""}`);
  }

  async function openCell(cell, atPrice, side) {
    const amountUsdt = toUsdtAmount(bot.grid.amountPerGrid, bot.tradeCurrency, market.fxRate);
    const qty = adjustQuantity(amountUsdt / atPrice, atPrice, market);
    if (bot.mode === "PAPER") {
      const margin = computeMarginTradeCurrency(qty, atPrice, bot.leverage, bot.tradeCurrency, market.fxRate);
      const newBalance = await reserveDemoMargin(bot.tradeCurrency, margin);
      if (newBalance == null) {
        log(bot, "error", `Insufficient demo balance for reversal cell @ ${atPrice.toFixed(4)} (needs ~${margin.toFixed(2)} ${bot.tradeCurrency}) — skipping`);
        return false;
      }
      bot.state.lockedMargin += margin;
    }
    const orderId = await placeOrder(client, bot, side, qty, atPrice);
    cell.state = side === "LONG" ? "long" : "short";
    cell.qty = qty;
    cell.entryPrice = atPrice;
    cell.openedAt = new Date().toISOString();
    log(bot, "info", `${bot.mode} REVERSAL ${side === "LONG" ? "BUY" : "SHORT"} @ ${atPrice.toFixed(4)} qty ${qty.toFixed(6)}${orderId ? ` order ${orderId}` : ""}`);
    return true;
  }
  async function closeCell(cell, atPrice) {
    const closeSide = cell.state === "long" ? "SHORT" : "LONG";
    await placeOrder(client, bot, closeSide, cell.qty, atPrice);
    const dir = cell.state === "long" ? 1 : -1;
    const pnlUsdt = cell.qty * (atPrice - cell.entryPrice) * dir;
    let pnlAbs = fromUsdtAmount(pnlUsdt, bot.tradeCurrency, market.fxRate);
    const feeAbs = computeRoundTripFee(bot, cell.qty, cell.entryPrice, atPrice, market.fxRate);
    pnlAbs -= feeAbs;
    bot.state.feesPaid = (bot.state.feesPaid || 0) + feeAbs;
    const pnlPct = ((atPrice - cell.entryPrice) / cell.entryPrice) * 100 * dir;
    bot.state.cyclesCompleted++;
    bot.state.realizedPnl += pnlPct;
    bot.state.realizedPnlAbs += pnlAbs;
    recordPnlSnapshot(bot);
    const cellMargin = computeMarginTradeCurrency(cell.qty, cell.entryPrice, bot.leverage, bot.tradeCurrency, market.fxRate);
    recordTrade(bot, {
      side: cell.state === "long" ? "LONG" : "SHORT",
      qty: cell.qty,
      openPrice: cell.entryPrice,
      closePrice: atPrice,
      openedAt: cell.openedAt || null,
      pnlAbs, pnlPct,
      // A reversal cell's take-profit is simply its far boundary — the same
      // level it was always going to close at, which is why these show up
      // as clean "Take Profit" closes rather than discretionary exits.
      closedBy: (cell.state === "long" ? atPrice >= cell.upper : atPrice <= cell.lower) ? "Take Profit" : "Stop Loss",
      takeProfitPrice: cell.state === "long" ? cell.upper : cell.lower,
      margin: cellMargin,
    });
    if (bot.mode === "PAPER") {
      const margin = computeMarginTradeCurrency(cell.qty, cell.entryPrice, bot.leverage, bot.tradeCurrency, market.fxRate);
      await releaseDemoMargin(bot.tradeCurrency, margin + pnlAbs);
      bot.state.lockedMargin -= margin;
    }
    log(bot, "info", `${bot.mode} REVERSAL ${cell.state === "long" ? "SELL" : "COVER"} @ ${atPrice.toFixed(4)} qty ${cell.qty.toFixed(6)} ${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(2)}% (${pnlAbs >= 0 ? "+" : ""}${pnlAbs.toFixed(2)} ${bot.tradeCurrency})`);
    cell.state = "empty"; cell.qty = 0; cell.entryPrice = null; cell.openedAt = null;
  }

  // ---- Resting-limit-order fill model ----
  // Each cell conceptually has two resting limit orders: an entry at one
  // boundary and, once filled, a paired exit at the other. A resting order
  // fills the instant price TOUCHES its level — so the correct test is
  // "was this price inside the range the market covered since the last
  // tick", not "did the closing price move past it". The old close-to-close
  // test missed every level that was touched and left inside one interval,
  // which on a tight grid is nearly all of them.
  //
  // Entry and its paired exit are checked independently (not else-if), so a
  // sweep down through a level and back up in the same window fills both and
  // banks the round trip — precisely what two resting orders on a real book
  // would have done.
  //
  // The `prevPrice == null` guard is retained from the crossing fix: on the
  // very first tick after creation or reset, the orders hadn't actually been
  // resting during that historical window, so we only establish a baseline
  // and fill nothing. This is what prevents the phantom pile-up.
  let actedThisTick = 0;
  if (prevPrice != null) {
   // Walk each sub-window IN ORDER. With 1s Binance candles this means a dip
   // that filled a buy at second 12 and a recovery that filled its paired
   // sell at second 47 are two separate, provably-ordered windows — so the
   // round trip books legitimately. On coarse 1m Mudrex data there is only
   // one window, so the conservative same-window rule still applies and
   // nothing is over-credited. Same code, correctness scales with data quality.
   for (const w of windows) {
    const touched = (p) => p >= w.low && p <= w.high;
    for (const cell of bot.state.gridCells) {
      // Stop-loss is evaluated on the CLOSE, not the wick low/high, so a
      // thin spike can't stop out a cell that the market immediately
      // recovered from. Deliberately more conservative than the fill test.
      if (bot.options.stopLossPct && cell.state !== "empty") {
        const dir = cell.state === "long" ? 1 : -1;
        const deviation = ((price - cell.entryPrice) / cell.entryPrice) * 100 * -dir;
        if (deviation >= bot.options.stopLossPct) {
          await closeCell(cell, price);
          actedThisTick++;
          continue;
        }
      }
      // A candle's [low, high] proves each price was TOUCHED, but not in
      // what ORDER. So if a cell's entry fills from this interval, we must
      // NOT also fill its paired exit from the same interval — price may
      // have hit the exit level on the way *down to* the entry and never
      // returned. Booking both would credit profit on a path the data
      // doesn't prove, which flatters the demo and misleads about live
      // results. The exit becomes eligible from the next interval onward,
      // once its ordering relative to the entry is unambiguous.
      const openedNow = cell.state === "empty";
      if (cell.kind === "buy") {
        if (cell.state === "empty" && touched(cell.lower)) {
          if (await openCell(cell, cell.lower, "LONG")) actedThisTick++;
        } else if (cell.state === "long" && !openedNow && touched(cell.upper)) {
          await closeCell(cell, cell.upper);
          actedThisTick++;
        }
      } else {
        if (cell.state === "empty" && touched(cell.upper)) {
          if (await openCell(cell, cell.upper, "SHORT")) actedThisTick++;
        } else if (cell.state === "short" && !openedNow && touched(cell.lower)) {
          await closeCell(cell, cell.lower);
          actedThisTick++;
        }
      }
     }
    }
  }
  if (!actedThisTick) log(bot, "info", `REVERSAL scan price=${price} range=${bot.grid.lowerPrice}-${bot.grid.upperPrice}${prevPrice == null ? " (establishing price reference — no fills yet this tick)" : ""}`);

  // Aggregate quantity/entryPrice across every currently-open cell, purely so
  // the rest of the app (dashboard PnL cards, bot-card "avg entry" line, the
  // Preview/Analysis screen) can keep reading bot.state.quantity/entryPrice
  // exactly like every other strategy, without needing special-case code.
  const openCells = bot.state.gridCells.filter((c) => c.state !== "empty");
  if (openCells.length) {
    let totalQty = 0, totalNotional = 0;
    for (const c of openCells) { totalQty += c.qty; totalNotional += c.qty * c.entryPrice; }
    bot.state.quantity = totalQty;
    bot.state.entryPrice = totalNotional / totalQty;
  } else {
    bot.state.quantity = 0;
    bot.state.entryPrice = null;
  }
}

// ---------------------------------------------------------------------------
// AI Trend + Pullback Scalper. All entry/exit RULES live in scalper.js
// (pure, independently tested); this function only handles what lib.js
// already owns for every strategy — fetching data, moving money, and
// recording the outcome. Direction is NOT fixed at bot creation: each time
// the bot is flat, it checks technicals for LONG and SHORT independently and
// only proceeds with whichever the market (and then the AI) actually
// supports — matching the spec's "AI decides market trend" framing rather
// than pre-committing to one side.
// ---------------------------------------------------------------------------
const scalperEngine = require("./scalper");
// Pure — given a candle series, checks both directions (or only the allowed
// ones) and returns whichever passes, or null if neither does. Extracted so
// both single-symbol and watchlist scanning share the exact same gate logic
// rather than two copies that could quietly drift apart.
function findEntrySignal(candles, cfg) {
  const wantLong = cfg.allowLong !== false;
  const wantShort = cfg.allowShort !== false;
  const longEval = wantLong ? scalperEngine.evaluateEntry(candles, cfg, "LONG") : { pass: false, reasons: ["LONG disabled"] };
  const shortEval = wantShort ? scalperEngine.evaluateEntry(candles, cfg, "SHORT") : { pass: false, reasons: ["SHORT disabled"] };
  if (longEval.pass) return { side: "LONG", checks: longEval.checks, snapshot: longEval.snapshot, longReasons: [], shortReasons: shortEval.reasons };
  if (shortEval.pass) return { side: "SHORT", checks: shortEval.checks, snapshot: shortEval.snapshot, longReasons: longEval.reasons, shortReasons: [] };
  return { side: null, longReasons: longEval.reasons, shortReasons: shortEval.reasons };
}

// Runs AI confirmation and, if approved, opens the position. `logicalSymbol`
// is what the scan ran on (e.g. SHIBUSDT — used for AI context and will keep
// being used for Binance indicator data during the trade); `execSymbol` is
// whatever string Mudrex actually validated for execution (e.g.
// 1000SHIBUSDT if that's the contract multiplier convention) — these can
// legitimately differ, and conflating them is exactly what caused orders
// to fail outright for assets Mudrex quotes under a multiplied contract.
async function openScalpPosition(bot, client, cfg, logicalSymbol, execSymbol, signal, market) {
  const price = market.price;
  const se = require("./strategyEngine");
  log(bot, "info", `Scalper: technicals passed for ${signal.side} on ${logicalSymbol} — requesting AI confirmation`);
  const ai = await scalperEngine.aiConfirm({
    symbol: logicalSymbol, side: signal.side, snapshot: signal.snapshot, checks: signal.checks,
    callDualProvider: se.callDualProvider, callGroqChat: se.callGroqChat, callGeminiChat: se.callGeminiChat,
    groqKey: bot.options.groqApiKey || process.env.GROQ_API_KEY,
    geminiKey: bot.options.geminiApiKey || process.env.GEMINI_API_KEY,
    minConfidence: cfg.minConfidence,
    btcTrend: bot.state.scanBtcTrend || null,
    sentiment: bot.state.scanSentiment || null,
  });
  bot.state.lastAiNote = `${ai.approved ? "Approved" : "Rejected"} ${logicalSymbol} (${ai.confidence ?? "n/a"}%, ${ai.trend || "?"}) — ${ai.reasoning || ""}`.slice(0, 400);
  // Stored separately (not just crammed into the compact note above) because
  // this is exactly the "show me the thinking" visibility that was asked
  // for — a 400-char truncated one-liner isn't enough to actually see how
  // the model weighed the evidence.
  bot.state.lastAiThinking = ai.thinking ? { symbol: logicalSymbol, side: signal.side, at: new Date().toISOString(), text: ai.thinking.slice(0, 1500) } : null;
  if (!ai.approved) {
    log(bot, "info", `Scalper: AI declined ${logicalSymbol} — ${ai.reasoning || "confidence below threshold"}`);
    return false;
  }
  const amountUsdt = toUsdtAmount(cfg.amountPerTrade, bot.tradeCurrency, market.fxRate);
  const qty = adjustQuantity(amountUsdt / price, price, market);
  if (bot.mode === "PAPER") {
    const margin = computeMarginTradeCurrency(qty, price, bot.leverage, bot.tradeCurrency, market.fxRate);
    const newBalance = await reserveDemoMargin(bot.tradeCurrency, margin);
    if (newBalance == null) {
      log(bot, "error", `Scalper: insufficient demo balance for ${signal.side} entry on ${logicalSymbol} (needs ~${margin.toFixed(2)} ${bot.tradeCurrency})`);
      return false;
    }
    bot.state.lockedMargin += margin;
  }
  const orderId = await placeOrder(client, bot, signal.side, qty, price, execSymbol);
  bot.state.activeSide = signal.side;
  bot.state.activeSymbol = logicalSymbol;
  bot.state.activeExecSymbol = execSymbol;
  bot.state.entryPrice = price;
  bot.state.quantity = qty;
  bot.state.peakPrice = price;
  bot.state.cycleOpenedAt = new Date().toISOString();
  log(bot, "info", `${bot.mode} SCALP ${signal.side} ${logicalSymbol}${execSymbol !== logicalSymbol ? ` (${execSymbol})` : ""} @ ${price.toFixed(4)} qty ${qty.toFixed(6)} — AI ${ai.confidence}% (${ai.trend})${orderId ? ` order ${orderId}` : ""}`);
  return true;
}

// Closes the current position — symbol/execSymbol split for the same reason
// as openScalpPosition above.
async function closeScalpPosition(bot, client, cfg, logicalSymbol, execSymbol, price, market, reason) {
  const side = bot.state.activeSide;
  const closeSide = side === "LONG" ? "SHORT" : "LONG";
  await placeOrder(client, bot, closeSide, bot.state.quantity, price, execSymbol);
  const dir = side === "LONG" ? 1 : -1;
  const pnlUsdt = bot.state.quantity * (price - bot.state.entryPrice) * dir;
  let pnlAbs = fromUsdtAmount(pnlUsdt, bot.tradeCurrency, market.fxRate);
  const feeAbs = computeRoundTripFee(bot, bot.state.quantity, bot.state.entryPrice, price, market.fxRate);
  pnlAbs -= feeAbs;
  bot.state.feesPaid = (bot.state.feesPaid || 0) + feeAbs;
  const pnlPct = ((price - bot.state.entryPrice) / bot.state.entryPrice) * 100 * dir;
  bot.state.cyclesCompleted = (bot.state.cyclesCompleted || 0) + 1;
  bot.state.realizedPnl += pnlPct;
  bot.state.realizedPnlAbs += pnlAbs;
  recordPnlSnapshot(bot);
  recordTrade(bot, {
    side, qty: bot.state.quantity, openPrice: bot.state.entryPrice, closePrice: price,
    openedAt: bot.state.cycleOpenedAt, pnlAbs, pnlPct, closedBy: reason,
    takeProfitPrice: side === "LONG" ? bot.state.entryPrice * (1 + (cfg.takeProfitPct / 100)) : bot.state.entryPrice * (1 - (cfg.takeProfitPct / 100)),
    margin: bot.state.lockedMargin || null,
    symbol: logicalSymbol,
  });
  if (bot.mode === "PAPER") {
    await releaseDemoMargin(bot.tradeCurrency, bot.state.lockedMargin + pnlAbs);
    bot.state.lockedMargin = 0;
  }
  log(bot, reason === "Stop Loss" ? "error" : "info",
    `${bot.mode} SCALP ${reason} ${logicalSymbol} @ ${price.toFixed(4)} ${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(3)}% (${pnlAbs >= 0 ? "+" : ""}${pnlAbs.toFixed(2)} ${bot.tradeCurrency})`);
  bot.state.activeSide = null;
  bot.state.activeSymbol = null;
  bot.state.activeExecSymbol = null;
  bot.state.entryPrice = null;
  bot.state.quantity = 0;
  bot.state.peakPrice = null;
  bot.state.cycleOpenedAt = null;
}

// Resolves BTC's own trend, for the "is this altcoin fighting the broader
// market" context passed into AI confirmation. Cheap and cached (60s) since
// many watchlist symbols share the same check within one scan.
let _btcTrendCache = { at: 0, trend: null };
async function getBtcTrendCached() {
  if (Date.now() - _btcTrendCache.at < 60_000) return _btcTrendCache.trend;
  try {
    const candles = await marketFeed.getBinanceOhlcvSeries("BTCUSDT", "5m", 60);
    const closes = candles.map((c) => c.close);
    const e20 = require("./indicators").ema(closes, 20);
    const e50 = require("./indicators").ema(closes, 50);
    const last20 = e20[e20.length - 1], last50 = e50[e50.length - 1];
    const trend = last20 == null || last50 == null ? null : last20 > last50 ? "bullish" : "bearish";
    _btcTrendCache = { at: Date.now(), trend };
    return trend;
  } catch { return _btcTrendCache.trend; } // stale-but-cached beats nothing
}

// Scans an entire watchlist in PARALLEL over Binance (not Mudrex — this is
// the whole point: 50 symbols hitting Mudrex's rate-limited API every tick
// would be a real problem, while Binance's public klines endpoint has no
// such constraint at this volume). Mudrex is only ever touched for the ONE
// symbol actually traded, at execution time, via getMarketInfo as normal.
async function scanWatchlistForEntry(bot, client, cfg) {
  const watchlist = await resolveWatchlist(cfg, bot.state.untradableSymbols);
  if (!watchlist.length) { log(bot, "error", "Scalper: watchlist resolved to zero symbols"); return; }

  const bucketMinutes = { "1m": 1, "3m": 3, "5m": 5 }[cfg.timeframe] || 1;
  const barsNeeded = Math.max(cfg.emaSlow || 50, cfg.volLookback || 20) + 20;
  const [btcTrend, sentiment] = await Promise.all([
    getBtcTrendCached(),
    require("./strategyEngine").getMarketSentiment().catch(() => null),
  ]);
  bot.state.scanBtcTrend = btcTrend;
  bot.state.scanSentiment = sentiment;

  const results = await Promise.allSettled(watchlist.map(async (w) => {
    const candles = await marketFeed.getBinanceOhlcvSeries(w.symbol, cfg.timeframe, barsNeeded);
    const signal = findEntrySignal(candles, cfg);
    return { ...w, candles, signal, price: candles[candles.length - 1]?.close ?? null };
  }));

  // Scan status for the UI — one row per symbol, in watchlist (rank) order,
  // regardless of which settled first. This is real diagnostic data, not
  // decoration: it's what lets you see WHY nothing traded.
  const scanStatus = results.map((r, i) => {
    if (r.status !== "fulfilled") return { symbol: watchlist[i].symbol, rank: watchlist[i].rank, error: r.reason?.message || "fetch failed" };
    const { symbol, rank, price, signal } = r.value;
    return {
      symbol, rank, price,
      pass: !!signal.side, side: signal.side,
      longFailReason: signal.longReasons?.[0] || null,
      shortFailReason: signal.shortReasons?.[0] || null,
    };
  });
  bot.state.scanStatus = scanStatus;
  bot.state.lastScanAt = new Date().toISOString();

  // First passing symbol in rank order — "whichever meets the condition
  // first" resolved deterministically (a real network race between 50
  // parallel calls would be nondeterministic and impossible to reason
  // about, let alone test), so "first" means highest-ranked among those
  // that passed in this scan, not whichever HTTP response happened to
  // land first.
  const passers = results.filter((r) => r.status === "fulfilled" && r.value.signal.side);
  if (!passers.length) {
    const last = bot.state.lastNoSetupLog ? new Date(bot.state.lastNoSetupLog).getTime() : 0;
    if (Date.now() - last > 5 * 60 * 1000) {
      log(bot, "info", `Scalper: scanned ${watchlist.length} symbols, no setup passed`);
      bot.state.lastNoSetupLog = new Date().toISOString();
    }
    return;
  }

  // Try candidates in rank order until one actually executes on Mudrex. A
  // symbol can be perfectly valid on Binance (where the scan runs) but not
  // listed on Mudrex at all — this is exactly what happened with PEPEUSDT:
  // it won the scan, then getMarketInfo threw "No public price data" when
  // actually trying to trade it. That exception used to propagate all the
  // way to tickAllRunning's catch block uncaught, and because bot.state
  // .activeSide was never set, the NEXT tick's scan would very likely pick
  // the exact same symbol again — a permanent failure loop, once per tick,
  // forever. Any symbol that fails at execution is now permanently excluded
  // from future scans instead, and the bot moves on to try the next-best
  // candidate from the SAME scan rather than aborting the whole tick.
  if (!bot.state.untradableSymbols) bot.state.untradableSymbols = {};
  for (const candidate of passers) {
    const { symbol, signal } = candidate.value;
    const resolved = await resolveMudrexSymbol(bot, client, symbol);
    if (!resolved) {
      bot.state.untradableSymbols[symbol] = { at: new Date().toISOString(), reason: "no known contract naming convention matched on Mudrex" };
      log(bot, "error", `Scalper: ${symbol} passed the scan but no known naming convention resolves it on Mudrex — excluding it from future scans, trying the next candidate.`);
      continue;
    }
    try {
      // If openScalpPosition returns false, that's a legitimate AI decline
      // or an insufficient-margin case — not a symbol problem — so this tick
      // is done either way; only an actual execution exception (a real
      // symbol/exchange issue) falls through to try the next candidate.
      await openScalpPosition(bot, client, cfg, symbol, resolved.symbol, signal, resolved.market);
      return;
    } catch (e) {
      bot.state.untradableSymbols[symbol] = { at: new Date().toISOString(), reason: e.message };
      log(bot, "error", `Scalper: ${symbol} (resolved to ${resolved.symbol}) failed to execute on Mudrex (${e.message}) — excluding it from future scans, trying the next candidate.`);
    }
  }
  log(bot, "info", `Scalper: all ${passers.length} passing candidate(s) this tick were untradable on Mudrex.`);
}

async function resolveWatchlist(cfg, excludeSet) {
  const list = Array.isArray(cfg.watchlist) ? cfg.watchlist.map((symbol, i) => ({ symbol, rank: i + 1 }))
    : cfg.watchlist === "top50" ? await marketFeed.getTopSymbols(50)
    : [];
  if (!excludeSet) return list;
  return list.filter((w) => !excludeSet[w.symbol]);
}

async function tickScalper(bot) {
  if (!bot.scalper) return;
  const client = getMudrex();
  const cfg = bot.scalper;
  const isWatchlist = !!cfg.watchlist;
  // Set once, up front, covering every branch below. The watchlist-scan path
  // returns early after delegating to scanWatchlistForEntry, before ever
  // reaching the lastTick assignment further down in the legacy path — which
  // meant a watchlist bot that was actively scanning every cycle still showed
  // "no bot ticks yet" on the dashboard, because nothing had ever marked it
  // as having ticked. This single line makes that impossible for any current
  // or future branch to miss.
  bot.state.lastTick = new Date().toISOString();

  // ---- Flat: look for a fresh entry ----
  if (!bot.state.activeSide) {
    if (isWatchlist) {
      await scanWatchlistForEntry(bot, client, cfg);
      return;
    }
    // Legacy single-symbol path — unchanged behavior for any scalper bot
    // that doesn't set a watchlist, including every one already running.
    // Resolved once and cached: everything here (candle data AND execution)
    // goes through Mudrex directly, so a naming mismatch surfaces on EVERY
    // tick before a signal can even be evaluated — worse than the watchlist
    // case, where it only surfaces if that symbol happens to win a scan.
    if (!bot.state.resolvedSymbol) {
      const resolved = await resolveMudrexSymbol(bot, client, bot.symbol);
      if (!resolved) {
        log(bot, "error", `Scalper: ${bot.symbol} — no known contract naming convention resolves on Mudrex. Stop this bot and pick a symbol Mudrex actually lists.`);
        return;
      }
      bot.state.resolvedSymbol = resolved.symbol;
    }
    const tradSymbol = bot.state.resolvedSymbol;
    const bucketMinutes = { "1m": 1, "3m": 3, "5m": 5 }[cfg.timeframe] || 1;
    const barsNeeded = Math.max(cfg.emaSlow || 50, cfg.volLookback || 20) + 20;
    const market = await getMarketInfo(bot, client, tradSymbol);
    const oneMin = await fetchOhlcv1m(client, tradSymbol, barsNeeded * bucketMinutes + bucketMinutes);
    const candles = resampleCandles(oneMin, bucketMinutes);
    if (!candles.length) return;
    candles[candles.length - 1] = { ...candles[candles.length - 1], close: market.price };
    bot.state.lastTick = new Date().toISOString();
    bot.state.lastPrice = market.price;

    const signal = findEntrySignal(candles, cfg);
    if (!signal.side) {
      const last = bot.state.lastNoSetupLog ? new Date(bot.state.lastNoSetupLog).getTime() : 0;
      if (Date.now() - last > 5 * 60 * 1000) {
        log(bot, "info", `Scalper: no setup (long: ${signal.longReasons?.[0] || "ok"}; short: ${signal.shortReasons?.[0] || "ok"})`);
        bot.state.lastNoSetupLog = new Date().toISOString();
      }
      return;
    }
    await openScalpPosition(bot, client, cfg, bot.symbol, tradSymbol, signal, market);
    return;
  }

  // ---- In a position: manage the exit ----
  // execSymbol is what Mudrex actually validated (e.g. 1000SHIBUSDT) — every
  // Mudrex-facing call must use it, never the logical/display symbol.
  // logicalSymbol is what Binance's indicator data is fetched under in
  // watchlist mode; in legacy mode there's no separate Binance dependency,
  // so execSymbol covers candles too.
  const execSymbol = bot.state.activeExecSymbol || bot.state.resolvedSymbol || bot.symbol;
  const logicalSymbol = bot.state.activeSymbol || bot.symbol;
  const market = await getMarketInfo(bot, client, execSymbol);
  const bucketMinutes = { "1m": 1, "3m": 3, "5m": 5 }[cfg.timeframe] || 1;
  const barsNeeded = (cfg.atrPeriod || 14) + 5;
  const candles = isWatchlist
    ? await marketFeed.getBinanceOhlcvSeries(logicalSymbol, cfg.timeframe, barsNeeded)
    : resampleCandles(await fetchOhlcv1m(client, execSymbol, barsNeeded * bucketMinutes + bucketMinutes), bucketMinutes);
  if (!candles.length) return;
  const price = market.price;
  bot.state.lastTick = new Date().toISOString();
  bot.state.lastPrice = price;

  const side = bot.state.activeSide;
  const atrArr = require("./indicators").atr(candles.map((c) => c.high), candles.map((c) => c.low), candles.map((c) => c.close), cfg.atrPeriod || 14);
  const curAtr = atrArr[atrArr.length - 1];
  bot.state.peakPrice = side === "LONG" ? Math.max(bot.state.peakPrice ?? price, price) : Math.min(bot.state.peakPrice ?? price, price);
  const exitCheck = scalperEngine.evaluateExit(
    { entryPrice: bot.state.entryPrice, peakPrice: bot.state.peakPrice, openedAt: bot.state.cycleOpenedAt },
    { price, atr: curAtr ?? 0 },
    cfg, side,
  );
  if (!exitCheck.exit) return;
  await closeScalpPosition(bot, client, cfg, logicalSymbol, execSymbol, price, market, exitCheck.reason);
}

async function tickAllRunning() {
  return withLock(async () => {
    const bots = readAll();
    let ticked = 0;
    let errors = 0;
    for (const bot of bots) {
      if (bot.status !== "RUNNING") continue;
      bot.options = bot.options || defaultOptions({});
      try {
        if (bot.strategy === "DCA") await tickDca(bot);
        else if (bot.strategy === "GRID") await tickGrid(bot);
        else if (bot.strategy === "SCALPER") await tickScalper(bot);
        else throw new Error(`Unknown strategy "${bot.strategy}"`);
        bot.state.lastError = null;
        ticked++;

        // Bot-level "Total Take Profit" / "Total Stop Loss" — distinct from
        // the per-cycle take-profit/stop-loss above: these stop the bot
        // entirely once cumulative realized PnL crosses the threshold.
        if (bot.options.totalTakeProfitPct && bot.state.realizedPnl >= bot.options.totalTakeProfitPct) {
          bot.status = "STOPPED";
          log(bot, "info", `Total take profit reached (+${bot.state.realizedPnl.toFixed(2)}%) — bot stopped`);
        } else if (bot.options.totalStopLossPct && bot.state.realizedPnl <= -bot.options.totalStopLossPct) {
          bot.status = "STOPPED";
          log(bot, "error", `Total stop loss reached (${bot.state.realizedPnl.toFixed(2)}%) — bot stopped`);
        }
      } catch (e) {
        errors++;
        bot.state.lastError = e.message;
        log(bot, "error", `tick failed: ${e instanceof MudrexError ? `${e.code} ${e.message}` : e.message}`);
      }
    }
    writeAll(bots);
    return { ticked, errors, at: new Date().toISOString() };
  });
}

module.exports = {
  MudrexError,
  MudrexClient,
  getMudrex,
  listBots,
  createBot,
  deleteBot,
  setStatus,
  tickAllRunning,
  adjustQuantity,
  roundToStep,
  getUsdInrRate,
  toUsdtAmount,
  fromUsdtAmount,
  checkSmartFilter,
  getDemoWallet,
  resetDemoWallet,
  DEFAULT_FEE_PCT,
  breakEvenMovePct,
  feeRateFor,
  getPublicPrice,
};
