// ---------------------------------------------------------------------------
// marketFeed.js — Binance reference feed + price-difference logger.
//
// Two jobs, deliberately kept in one place because they share the same data:
//
// 1. FILL DETECTION QUALITY. Mudrex's finest kline is 1 MINUTE. That coarse
//    granularity is what forced the conservative rule in the grid engines:
//    within a single candle we know the price RANGE but not the PATH, so we
//    can't book an entry and its paired exit from the same candle without
//    inventing a price sequence. Binance publishes 1-SECOND klines, so a
//    60-second window becomes 60 ordered observations instead of one blur —
//    and round trips that genuinely happened inside a minute become provable.
//
// 2. MEASUREMENT BEFORE SPECULATION. Before building anything that trades on
//    a Mudrex-vs-Binance lag, we measure whether an executable gap actually
//    exists. The logger records timestamped pairs so the question is settled
//    by data rather than by impression. A perceived lag is very often just a
//    polling/caching artifact, not a tradeable difference.
//
// NOTE ON BASIS RISK: Binance and Mudrex are different venues. Using Binance
// candles to detect fills that execute on Mudrex assumes the two track each
// other closely. That assumption is exactly what the logger quantifies, which
// is why the feed is opt-in rather than default.
//
// Deployment: api.binance.com must be reachable. On the VPS this means adding
// it to any egress allowlist (see DEPLOYMENT.md).
// ---------------------------------------------------------------------------

const fs = require("node:fs");
const path = require("node:path");

const BINANCE_BASE = process.env.BINANCE_BASE || "https://api.binance.com";

class FeedError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

// Mudrex symbols are already in Binance's format (ETHUSDT), so no mapping is
// needed today — but this stays explicit so a divergence is easy to handle.
function toBinanceSymbol(symbol) { return String(symbol).toUpperCase(); }

async function binanceFetch(pathname, params) {
  const qs = new URLSearchParams(params).toString();
  const url = `${BINANCE_BASE}${pathname}?${qs}`;
  const res = await fetch(url, { headers: { accept: "application/json" } });
  const text = await res.text();
  if (!res.ok) throw new FeedError(`Binance ${res.status}: ${text.slice(0, 200)}`, "HTTP");
  try { return JSON.parse(text); }
  catch { throw new FeedError(`Binance returned non-JSON: ${text.slice(0, 120)}`, "PARSE"); }
}

async function getBinancePrice(symbol) {
  const j = await binanceFetch("/api/v3/ticker/price", { symbol: toBinanceSymbol(symbol) });
  const p = Number(j.price);
  if (!isFinite(p)) throw new FeedError("Binance price unparseable", "PARSE");
  return p;
}

// Returns ORDERED 1s candles newer than `afterTs` (seconds), plus the range
// across them. The ordering is the whole point — it's what lets the grid
// engines treat a within-the-minute round trip as proven rather than assumed.
async function getBinanceCandles(symbol, sinceSec = 120, afterTs = 0, interval = "1s") {
  const limit = Math.min(1000, Math.max(2, Math.ceil(sinceSec) + 5));
  const raw = await binanceFetch("/api/v3/klines", { symbol: toBinanceSymbol(symbol), interval, limit });
  if (!Array.isArray(raw) || !raw.length) throw new FeedError("No Binance candles", "NO_DATA");
  // [openTime(ms), open, high, low, close, volume, closeTime, ...]
  const all = raw.map((k) => ({
    ts: Math.floor(Number(k[0]) / 1000),
    open: Number(k[1]), high: Number(k[2]), low: Number(k[3]), close: Number(k[4]),
  })).filter((c) => isFinite(c.close));
  const fresh = all.filter((c) => c.ts > afterTs);
  const close = all[all.length - 1].close;
  if (!fresh.length) {
    return { price: close, high: close, low: close, lastTs: afterTs, hasNew: false, candles: [], source: "binance" };
  }
  let high = -Infinity, low = Infinity;
  for (const c of fresh) { high = Math.max(high, c.high); low = Math.min(low, c.low); }
  return {
    price: close,
    high: Math.max(high, close),
    low: Math.min(low, close),
    lastTs: fresh[fresh.length - 1].ts,
    hasNew: true,
    candles: fresh,          // ordered, 1s resolution
    source: "binance",
  };
}

// ---------------------------------------------------------------------------
// Top-N-by-market-cap watchlist + full OHLCV series for the AI Scalper's
// parallel scan mode.
//
// CoinGecko's fully keyless public API has a strict 5-15 calls/min limit —
// verified directly against their current docs rather than assumed, since
// this kind of policy detail changes over time. That's far too tight for
// anything polled every tick, but rankings don't move tick-to-tick either:
// caching the top-50 snapshot for ~45 minutes means at most 1-2 calls/hour,
// comfortably inside even the unregistered limit. An optional
// COINGECKO_API_KEY env var (sent as x-cg-demo-api-key) upgrades to the
// registered 30/min tier if ever needed, but isn't required.
// ---------------------------------------------------------------------------
const COINGECKO_BASE = "https://api.coingecko.com/api/v3";
const TOP_SYMBOLS_TTL_MS = 45 * 60 * 1000;
let _topSymbolsCache = { at: 0, symbols: [] };

// Binance's own ticker list, used to filter out CoinGecko coins that simply
// aren't tradable pairs (stablecoins, coins without a USDT perp/spot pair,
// wrapped/staked variants, symbol collisions). Cached for a full day — the
// set of listed pairs changes rarely.
const VALID_SYMBOLS_TTL_MS = 24 * 60 * 60 * 1000;
let _validSymbolsCache = { at: 0, set: null };

async function getValidBinanceSymbols() {
  if (_validSymbolsCache.set && Date.now() - _validSymbolsCache.at < VALID_SYMBOLS_TTL_MS) return _validSymbolsCache.set;
  const rows = await binanceFetch("/api/v3/ticker/price", {});
  const set = new Set(rows.map((r) => r.symbol));
  _validSymbolsCache = { at: Date.now(), set };
  return set;
}

// A handful of tickers that collide with a DIFFERENT coin's symbol on
// Binance, or that are themselves stablecoins/wrapped assets that shouldn't
// be "scalped against USDT" at all. Small, explicit, and easy to extend —
// safer than a heuristic that might silently admit a bad pair.
const SYMBOL_EXCLUDE = new Set(["USDT", "USDC", "DAI", "TUSD", "FDUSD", "USDE", "PYUSD", "WBTC", "WETH", "WSTETH", "STETH"]);

async function getTopSymbols(limit = 50, force = false) {
  if (!force && _topSymbolsCache.symbols.length && Date.now() - _topSymbolsCache.at < TOP_SYMBOLS_TTL_MS) {
    return _topSymbolsCache.symbols;
  }
  try {
    const headers = { accept: "application/json" };
    if (process.env.COINGECKO_API_KEY) headers["x-cg-demo-api-key"] = process.env.COINGECKO_API_KEY;
    const url = `${COINGECKO_BASE}/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=${Math.min(250, limit * 2)}&page=1&sparkline=false`;
    const res = await fetch(url, { headers });
    if (!res.ok) throw new FeedError(`CoinGecko ${res.status}: ${(await res.text()).slice(0, 200)}`, "HTTP");
    const coins = await res.json();
    if (!Array.isArray(coins)) throw new FeedError("CoinGecko returned an unexpected shape", "PARSE");

    const validSet = await getValidBinanceSymbols().catch(() => null);
    const out = [];
    for (const c of coins) {
      if (out.length >= limit) break;
      const ticker = String(c.symbol || "").toUpperCase();
      if (!ticker || SYMBOL_EXCLUDE.has(ticker)) continue;
      const symbol = `${ticker}USDT`;
      if (validSet && !validSet.has(symbol)) continue; // not actually tradable — skip rather than guess
      out.push({ symbol, name: c.name, rank: c.market_cap_rank, marketCap: c.market_cap });
    }
    // A successful fetch that happens to filter down to nothing (e.g. a
    // transient CoinGecko response with an unexpected shape that still
    // passed the Array.isArray check) is treated the same as a failure:
    // fall through to the stale-cache branch below rather than handing back
    // an empty watchlist, which surfaced as "watchlist resolved to zero
    // symbols" and stalled a bot for that entire tick with nothing to do.
    if (!out.length && _topSymbolsCache.symbols.length) {
      return _topSymbolsCache.symbols;
    }
    _topSymbolsCache = { at: Date.now(), symbols: out };
    return out;
  } catch (e) {
    // Stale beats nothing — same principle already used for BTC trend
    // caching. A momentary CoinGecko/Binance hiccup shouldn't zero out an
    // otherwise-fine watchlist for that tick.
    if (_topSymbolsCache.symbols.length) return _topSymbolsCache.symbols;
    throw e;
  }
}

// Full OHLCV series at a NATIVE Binance interval — 1m/3m/5m are all directly
// supported, unlike Mudrex which only confirms 1m, so no local resampling
// is needed here the way it was for the Mudrex-fed grid engines.
async function getBinanceOhlcvSeries(symbol, interval, bars) {
  const raw = await binanceFetch("/api/v3/klines", { symbol: toBinanceSymbol(symbol), interval, limit: Math.min(1000, Math.max(2, bars)) });
  if (!Array.isArray(raw) || !raw.length) throw new FeedError(`No Binance candles for ${symbol}`, "NO_DATA");
  return raw.map((k) => ({ time: Math.floor(Number(k[0]) / 1000), open: Number(k[1]), high: Number(k[2]), low: Number(k[3]), close: Number(k[4]), volume: Number(k[5]) || 0 }));
}

// ---------------------------------------------------------------------------
// Price-difference logger
// ---------------------------------------------------------------------------
function dataDir() {
  for (const dir of [path.join(process.cwd(), "data"), "/tmp/ladr-feed"]) {
    try { fs.mkdirSync(dir, { recursive: true }); return dir; } catch { /* next */ }
  }
  return "/tmp";
}
const LOG_FILE = path.join(dataDir(), "price-diff.json");
const LOG_TMP = `${LOG_FILE}.tmp`;
const MAX_SAMPLES = Number(process.env.PRICE_DIFF_MAX || 20000);

let samples = null;
function loadSamples() {
  if (samples) return samples;
  try { samples = JSON.parse(fs.readFileSync(LOG_FILE, "utf8")); }
  catch { samples = []; }
  if (!Array.isArray(samples)) samples = [];
  return samples;
}
function persist() {
  try {
    fs.writeFileSync(LOG_TMP, JSON.stringify(samples));
    fs.renameSync(LOG_TMP, LOG_FILE);
  } catch (e) { console.error("price-diff persist failed:", e.message); }
}

// One paired observation. Both prices are read as close together in time as
// possible; `skewMs` records how far apart the two reads actually landed, so a
// gap can never be mistaken for signal when it's really measurement skew.
async function sampleOnce(symbol, getMudrexPrice) {
  const t0 = Date.now();
  const [bin, mud] = await Promise.all([
    getBinancePrice(symbol),
    getMudrexPrice(symbol),
  ]);
  const t1 = Date.now();
  const gapPct = ((bin - mud) / mud) * 100;
  const s = {
    ts: new Date().toISOString(),
    symbol,
    binance: bin,
    mudrex: mud,
    gapPct: +gapPct.toFixed(5),
    absGapPct: +Math.abs(gapPct).toFixed(5),
    skewMs: t1 - t0,
  };
  loadSamples().push(s);
  if (samples.length > MAX_SAMPLES) samples = samples.slice(-MAX_SAMPLES);
  persist();
  return s;
}

let loopTimer = null;
let loopMeta = { running: false, symbol: null, intervalMs: null, errors: 0, lastError: null };
function startLogger(symbol, intervalMs, getMudrexPrice) {
  stopLogger();
  const ms = Math.max(1000, Number(intervalMs) || 2000);
  loopMeta = { running: true, symbol, intervalMs: ms, errors: 0, lastError: null };
  const tick = () => sampleOnce(symbol, getMudrexPrice).catch((e) => {
    loopMeta.errors++; loopMeta.lastError = e.message;
  });
  tick();
  loopTimer = setInterval(tick, ms);
  return loopMeta;
}
function stopLogger() {
  if (loopTimer) clearInterval(loopTimer);
  loopTimer = null;
  loopMeta.running = false;
  return loopMeta;
}
function loggerStatus() { return { ...loopMeta, samples: loadSamples().length }; }

// The analysis that actually decides whether latency arbitrage is worth
// building. Every threshold is expressed against the round-trip fee, because
// that's the only bar that matters — a gap below it is not an opportunity.
function analyse(feePctPerSide = 0.05) {
  const rows = loadSamples();
  const roundTrip = feePctPerSide * 2;
  if (rows.length < 2) {
    return { samples: rows.length, roundTripFeePct: roundTrip, verdict: "Not enough data yet — let the logger run." };
  }
  const abs = rows.map((r) => r.absGapPct).sort((a, b) => a - b);
  const pct = (p) => abs[Math.min(abs.length - 1, Math.floor((p / 100) * abs.length))];
  const over = rows.filter((r) => r.absGapPct > roundTrip);
  const overCount = over.length;
  const mean = abs.reduce((a, b) => a + b, 0) / abs.length;
  const skews = rows.map((r) => r.skewMs).sort((a, b) => a - b);

  // How long does an above-fee gap persist? Consecutive samples above the
  // threshold form a run; a gap that closes inside one sample interval is not
  // capturable given our ~1s execution loop.
  let runs = [], cur = 0;
  for (const r of rows) {
    if (r.absGapPct > roundTrip) cur++;
    else { if (cur) runs.push(cur); cur = 0; }
  }
  if (cur) runs.push(cur);
  const intervalMs = loopMeta.intervalMs || 2000;
  const longestRunMs = runs.length ? Math.max(...runs) * intervalMs : 0;
  const medianRunMs = runs.length ? runs.sort((a, b) => a - b)[Math.floor(runs.length / 2)] * intervalMs : 0;

  let verdict;
  if (overCount === 0) {
    verdict = `No sample exceeded the ${roundTrip.toFixed(2)}% round-trip fee. On this evidence there is nothing to arbitrage — the gap is smaller than the cost of trading it.`;
  } else if (overCount / rows.length < 0.01) {
    verdict = `Only ${overCount} of ${rows.length} samples (${(overCount / rows.length * 100).toFixed(2)}%) exceeded the fee. Too rare to build a strategy on, and each would need capturing within ~1s.`;
  } else if (longestRunMs < 2000) {
    verdict = `Gaps above the fee occur (${(overCount / rows.length * 100).toFixed(1)}% of samples) but close within ~${longestRunMs}ms. Our execution loop is ~1s, so most would be gone before an order lands.`;
  } else {
    verdict = `Gaps above the fee occur in ${(overCount / rows.length * 100).toFixed(1)}% of samples and persist up to ${longestRunMs}ms (median ${medianRunMs}ms). This is worth investigating further — but confirm it survives real order execution before trusting it.`;
  }

  return {
    samples: rows.length,
    symbol: rows[rows.length - 1]?.symbol || null,
    roundTripFeePct: +roundTrip.toFixed(3),
    meanAbsGapPct: +mean.toFixed(5),
    medianAbsGapPct: +pct(50).toFixed(5),
    p90AbsGapPct: +pct(90).toFixed(5),
    p99AbsGapPct: +pct(99).toFixed(5),
    maxAbsGapPct: +abs[abs.length - 1].toFixed(5),
    samplesOverFee: overCount,
    shareOverFeePct: +(overCount / rows.length * 100).toFixed(2),
    longestRunMs, medianRunMs,
    medianSkewMs: skews[Math.floor(skews.length / 2)],
    // Skew matters: if the two price reads are far apart in time, part of any
    // observed "gap" is just us looking at the two venues at different moments.
    skewWarning: skews[Math.floor(skews.length / 2)] > 400
      ? "Median read skew is high — some of the measured gap is likely measurement artifact, not venue lag."
      : null,
    verdict,
  };
}
function resetSamples() { samples = []; persist(); return { samples: 0 }; }

module.exports = {
  FeedError,
  getBinancePrice,
  getBinanceCandles,
  getTopSymbols,
  getValidBinanceSymbols,
  getBinanceOhlcvSeries,
  getBinanceOhlcvSeries,
  getTopSymbols,
  getValidBinanceSymbols,
  sampleOnce,
  startLogger,
  stopLogger,
  loggerStatus,
  analyse,
  resetSamples,
};
