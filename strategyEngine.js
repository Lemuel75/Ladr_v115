// Smart strategy layer — entirely new, entirely additive. Nothing here is
// called unless a bot explicitly opts in via `options.smartFilterEnabled`.
//
// Pipeline: fetch multi-timeframe candles (public Mudrex kline data, no
// auth) -> compute indicators per timeframe with indicators.js -> build a
// structured (not raw) summary -> ask Groq for a decision against that
// summary -> run the decision through a configurable Trade Validation layer
// -> return an approve/reject verdict with full reasoning, never placing
// any order itself. The caller (lib.js) decides what to do with the verdict.

const {
  rsi, macd, atr, bollingerBands, adx,
  volumeAnalysis, supportResistance, trendDetection, regimeDetection, volatilityDetection,
} = require("./indicators");

// Three timeframes gives a genuine multi-timeframe read: 1h for near-term
// entry timing, 4h for the medium-term swing, 1d for the macro bias.
const TIMEFRAMES = [
  { key: "short", aggregation: "1h", bars: 200 },
  { key: "medium", aggregation: "4h", bars: 150 },
  { key: "long", aggregation: "1d", bars: 120 },
];

// All thresholds are configurable via env vars, with sane defaults, per the
// requirement that nothing here be hardcoded/opaque.
const DEFAULT_THRESHOLDS = {
  minConfidence: Number(process.env.SMART_MIN_CONFIDENCE) || 60,
  minProbability: Number(process.env.SMART_MIN_PROBABILITY) || 55,
  minVolumeRatio: Number(process.env.SMART_MIN_VOLUME_RATIO) || 0.7,
  maxChoppyAdx: Number(process.env.SMART_MAX_CHOPPY_ADX) || 15,
  requireTrendAlignment: (process.env.SMART_REQUIRE_TREND_ALIGNMENT ?? "true") !== "false",
};

async function fetchCandles(client, symbol, aggregation, bars) {
  const asset = symbol.endsWith("USDT") ? `${symbol.slice(0, -4)}/USDT` : symbol;
  const barSeconds = { "1h": 3600, "4h": 14400, "1d": 86400 }[aggregation] || 3600;
  const end = Math.floor(Date.now() / 1000);
  const start = end - bars * barSeconds;
  const data = await client.getKlines(asset, aggregation, start, end);
  const candles = (data.asset_ticks && data.asset_ticks[asset.toLowerCase()]) || [];
  return candles.map(([t, o, h, l, c, v]) => ({ time: t, open: o, high: h, low: l, close: c, volume: v }));
}

function analyzeTimeframe(candles) {
  const closes = candles.map((c) => c.close);
  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);
  const volumes = candles.map((c) => c.volume);
  const n = closes.length - 1;

  const rsiArr = rsi(closes, 14);
  const macdRes = macd(closes);
  const atrArr = atr(highs, lows, closes, 14);
  const bb = bollingerBands(closes, 20, 2);
  const adxRes = adx(highs, lows, closes, 14);
  const vol = volumeAnalysis(volumes, 20);
  const sr = supportResistance(highs, lows, closes, Math.min(100, candles.length));
  const trend = trendDetection(closes);
  const volDet = volatilityDetection(atrArr[n], closes[n]);
  const regime = regimeDetection(adxRes.adx[n], bb.bandwidthPct[n]);

  return {
    price: closes[n],
    rsi: rsiArr[n] != null ? +rsiArr[n].toFixed(2) : null,
    macd: {
      line: macdRes.macdLine[n] != null ? +macdRes.macdLine[n].toFixed(4) : null,
      signal: macdRes.signalLine[n] != null ? +macdRes.signalLine[n].toFixed(4) : null,
      histogram: macdRes.histogram[n] != null ? +macdRes.histogram[n].toFixed(4) : null,
    },
    atr: atrArr[n] != null ? +atrArr[n].toFixed(6) : null,
    bollinger: {
      middle: bb.middle[n], upper: bb.upper[n], lower: bb.lower[n],
      bandwidthPct: bb.bandwidthPct[n] != null ? +bb.bandwidthPct[n].toFixed(2) : null,
      percentB: bb.percentB[n] != null ? +bb.percentB[n].toFixed(3) : null,
    },
    adx: adxRes.adx[n] != null ? +adxRes.adx[n].toFixed(2) : null,
    plusDI: adxRes.plusDI[n] != null ? +adxRes.plusDI[n].toFixed(2) : null,
    minusDI: adxRes.minusDI[n] != null ? +adxRes.minusDI[n].toFixed(2) : null,
    volume: vol,
    supportResistance: sr,
    trend,
    volatility: volDet,
    regime,
  };
}

async function buildMultiTimeframeSummary(client, symbol) {
  const timeframes = {};
  for (const tf of TIMEFRAMES) {
    try {
      const candles = await fetchCandles(client, symbol, tf.aggregation, tf.bars);
      timeframes[tf.key] = candles.length >= 60
        ? { aggregation: tf.aggregation, ...analyzeTimeframe(candles) }
        : { aggregation: tf.aggregation, error: "insufficient candle history" };
    } catch (e) {
      timeframes[tf.key] = { aggregation: tf.aggregation, error: e.message };
    }
  }
  return { symbol, timeframes, generatedAt: new Date().toISOString() };
}

// Tallies how many timeframes agree on direction across trend/RSI/MACD/DI —
// a simple, transparent confluence score rather than a black-box number.
function computeConfluence(summary) {
  let bullish = 0, bearish = 0, total = 0;
  for (const key of Object.keys(summary.timeframes)) {
    const tf = summary.timeframes[key];
    if (tf.error) continue;
    total++;
    let score = 0;
    if (tf.trend.trend === "uptrend") score++; else if (tf.trend.trend === "downtrend") score--;
    if (tf.rsi != null) { if (tf.rsi > 55) score++; else if (tf.rsi < 45) score--; }
    if (tf.macd.histogram != null) score += tf.macd.histogram > 0 ? 1 : -1;
    if (tf.plusDI != null && tf.minusDI != null) score += tf.plusDI > tf.minusDI ? 1 : -1;
    if (score > 0) bullish++; else if (score < 0) bearish++;
  }
  return { bullishTimeframes: bullish, bearishTimeframes: bearish, totalTimeframes: total };
}

function buildPrompt(summary, confluence, botContext, sentiment) {
  return `You are a professional crypto futures trading analyst. All technical indicators below were already computed by the application (EMA, RSI, MACD, ATR, Bollinger Bands, ADX, volume, support/resistance, trend, market regime, volatility) — do not recompute them, only interpret them.

Symbol: ${summary.symbol}
Bot side under consideration: ${botContext.side}
Bot strategy: ${botContext.strategy}
${sentiment?.value != null ? `Overall crypto market sentiment (Fear & Greed Index): ${sentiment.value}/100 (${sentiment.classification})` : ""}

MULTI-TIMEFRAME TECHNICAL SUMMARY:
${JSON.stringify(summary.timeframes, null, 2)}

INDICATOR CONFLUENCE ACROSS TIMEFRAMES:
${JSON.stringify(confluence)}

Analyze and weigh:
- Trend strength and whether timeframes agree or conflict
- Market context (trending / ranging / choppy / quiet regime)
- Indicator confluence (do RSI, MACD, ADX/DI, trend, and volume agree?)
- Risk (volatility level, distance to nearest support/resistance, ATR)
- Overall market sentiment and whether it supports or contradicts this setup
- Probability of success for a ${botContext.side} entry specifically
- Entry quality right now versus waiting for a better setup

Respond with STRICT JSON only — no markdown fences, no commentary outside the JSON — matching exactly this shape:
{"action":"BUY"|"SELL"|"HOLD","confidence":number (0-100),"probability":number (0-100),"reasoning":string,"suggestedStopLossPct":number,"suggestedTakeProfitPct":number,"suggestedHoldingTimeHours":number}`;
}

async function getGroqSignal(prompt, apiKey, model) {
  if (!apiKey) throw new Error("Groq API key required for smart trade filter");
  const mdl = model || "llama-3.3-70b-versatile";
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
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
  const json = await res.json();
  if (!res.ok) throw new Error(json.error?.message || `Groq HTTP ${res.status}`);
  const text = json.choices?.[0]?.message?.content || "";
  const cleaned = text.replace(/```json|```/gi, "").trim();
  return JSON.parse(cleaned);
}

// ---------------------------------------------------------------------------
// Trade Validation layer. Runs independently of Groq's own confidence score
// — even a confident AI signal can still be rejected here on hard rules
// (conflicting indicators, choppy market requiring a trend, weak volume,
// side mismatch). This never modifies the existing DCA/Grid decision logic;
// it only decides whether THIS tick's entry is allowed to proceed.
// ---------------------------------------------------------------------------
function validateSignal(signal, summary, botSide, thresholds = DEFAULT_THRESHOLDS) {
  const reasons = [];
  if (!signal || !["BUY", "SELL", "HOLD"].includes(signal.action)) {
    return { approved: false, reasons: ["Invalid or missing AI signal"] };
  }
  if (signal.action === "HOLD") reasons.push("AI recommends holding — no clear edge right now");

  const wantSide = botSide === "LONG" ? "BUY" : "SELL";
  if (signal.action !== "HOLD" && signal.action !== wantSide) {
    reasons.push(`AI suggests ${signal.action}, which conflicts with this bot's ${botSide} side`);
  }
  if (typeof signal.confidence === "number" && signal.confidence < thresholds.minConfidence) {
    reasons.push(`Confidence ${signal.confidence} is below the minimum ${thresholds.minConfidence}`);
  }
  if (typeof signal.probability === "number" && signal.probability < thresholds.minProbability) {
    reasons.push(`Probability ${signal.probability} is below the minimum ${thresholds.minProbability}`);
  }

  const primary = summary.timeframes.short;
  if (primary && !primary.error) {
    if (primary.rsi != null && primary.macd.histogram != null) {
      const rsiBullish = primary.rsi > 55, rsiBearish = primary.rsi < 45;
      const macdBullish = primary.macd.histogram > 0, macdBearish = primary.macd.histogram < 0;
      if ((rsiBullish && macdBearish) || (rsiBearish && macdBullish)) {
        reasons.push("RSI and MACD conflict on the primary (1h) timeframe");
      }
    }
    if (thresholds.requireTrendAlignment) {
      if (primary.regime === "choppy-range") reasons.push("Primary timeframe is in a choppy/ranging regime — a trend-following entry is being skipped");
      else if (primary.adx != null && primary.adx < thresholds.maxChoppyAdx) reasons.push(`ADX ${primary.adx} indicates a weak/absent trend (below ${thresholds.maxChoppyAdx})`);
    }
    if (primary.volume?.ratio != null && primary.volume.ratio < thresholds.minVolumeRatio) {
      reasons.push(`Volume is weak (${Math.round(primary.volume.ratio * 100)}% of average, below ${Math.round(thresholds.minVolumeRatio * 100)}%)`);
    }
  }

  return { approved: reasons.length === 0, reasons };
}

// Full pipeline in one call: analyze -> ask Groq -> validate. Never places
// an order — returns a verdict for the caller to act on.
async function runSmartFilter({ client, symbol, side, strategy, apiKey, model, thresholds }) {
  const summary = await buildMultiTimeframeSummary(client, symbol);
  const confluence = computeConfluence(summary);
  const sentiment = await getMarketSentiment().catch(() => null);
  const prompt = buildPrompt(summary, confluence, { side, strategy }, sentiment);
  const signal = await getGroqSignal(prompt, apiKey, model);
  const validation = validateSignal(signal, summary, side, thresholds || DEFAULT_THRESHOLDS);
  return { summary, confluence, signal, validation, sentiment };
}

// Market-wide sentiment via the Fear & Greed Index (alternative.me) — a
// well-known, free, no-key crypto sentiment gauge. Purely additive context:
// it's surfaced to the user and passed to Groq as one more input, never
// used on its own to override the technical validation layer.
let _sentimentCache = { value: null, classification: null, ts: 0 };
async function getMarketSentiment() {
  const FRESH_MS = 15 * 60 * 1000;
  if (Date.now() - _sentimentCache.ts < FRESH_MS && _sentimentCache.value != null) return _sentimentCache;
  try {
    const res = await fetch("https://api.alternative.me/fng/?limit=1");
    const json = await res.json();
    const entry = json?.data?.[0];
    if (entry) {
      _sentimentCache = { value: Number(entry.value), classification: entry.value_classification, ts: Date.now() };
    }
  } catch { /* keep last known value rather than failing the caller */ }
  return _sentimentCache;
}

// "Expert Pick" — since Mudrex's own Trade Ideas feature isn't exposed via
// their public API (confirmed earlier), this computes an equivalent using
// the same indicator engine already built here: scans a fixed watchlist,
// scores each by timeframe confluence, and surfaces the strongest setup.
// This is explicitly OUR OWN computed pick, not Mudrex's research desk —
// labeled as such everywhere it's shown.
const EXPERT_PICK_WATCHLIST = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT"];
async function scanExpertPicks(client, symbols = EXPERT_PICK_WATCHLIST) {
  const results = [];
  for (const symbol of symbols) {
    try {
      const summary = await buildMultiTimeframeSummary(client, symbol);
      const confluence = computeConfluence(summary);
      const primary = summary.timeframes.short;
      const score = confluence.totalTimeframes ? (confluence.bullishTimeframes - confluence.bearishTimeframes) / confluence.totalTimeframes : 0;
      results.push({
        symbol,
        score: +score.toFixed(2),
        direction: score > 0.2 ? "BUY" : score < -0.2 ? "SELL" : "NEUTRAL",
        confluence,
        price: primary?.price ?? null,
        regime: primary?.regime ?? "unknown",
        trend: primary?.trend?.trend ?? "unknown",
        rsi: primary?.rsi ?? null,
        adx: primary?.adx ?? null,
      });
    } catch (e) {
      results.push({ symbol, error: e.message });
    }
  }
  const ranked = results.filter((r) => !r.error).sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
  return { picks: ranked, errors: results.filter((r) => r.error), generatedAt: new Date().toISOString() };
}

module.exports = {
  DEFAULT_THRESHOLDS,
  buildMultiTimeframeSummary,
  computeConfluence,
  buildPrompt,
  getGroqSignal,
  validateSignal,
  runSmartFilter,
  getMarketSentiment,
  scanExpertPicks,
  EXPERT_PICK_WATCHLIST,
};

// ===========================================================================
// AI Regime Supervisor
// ---------------------------------------------------------------------------
// Grid bots have one structural weakness: they bleed in sustained trends,
// because the losing side accumulates inventory that never gets to round-trip.
// This supervisor answers exactly one question on a slow cadence — "is this
// market ranging or trending?" — and lets grid bots pause new entries when a
// trend establishes, resuming in chop.
//
// Deliberately LOW frequency (default 20 min, cached): latency and
// non-determinism don't matter at this cadence, cost is negligible (~70
// calls/day), and it plays to what an LLM can actually do — synthesise a
// dozen indicator readings into a judgement. It is NOT a price predictor and
// must never be used as one.
// ===========================================================================
const REGIME_MODELS = {
  groq: process.env.REGIME_GROQ_MODEL || "openai/gpt-oss-120b",
  gemini: process.env.REGIME_GEMINI_MODEL || "gemini-3.1-flash-lite",
};
const REGIME_TTL_MS = Number(process.env.REGIME_TTL_MS || 20 * 60 * 1000);
const _regimeCache = new Map(); // symbol -> { verdict, ts }

async function callGroqChat(messages, apiKey, model, jsonMode = false) {
  if (!apiKey) throw new Error("No Groq API key");
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: model || REGIME_MODELS.groq,
      messages,
      temperature: 0.3,
      ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
    }),
  });
  if (!res.ok) throw new Error(`Groq ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  return json.choices?.[0]?.message?.content || "";
}

async function callGeminiChat(messages, apiKey, model) {
  if (!apiKey) throw new Error("No Gemini API key");
  const sys = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const contents = messages.filter((m) => m.role !== "system").map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model || REGIME_MODELS.gemini}:generateContent?key=${apiKey}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contents,
      ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}),
      generationConfig: { temperature: 0.3 },
    }),
  });
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  return json.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "";
}

// Tries Groq first (fast, cheap), falls back to Gemini. Returns { text, provider }.
async function callDualProvider(messages, { groqKey, geminiKey, groqModel, geminiModel, jsonMode } = {}) {
  const errors = [];
  if (groqKey) {
    try { return { text: await callGroqChat(messages, groqKey, groqModel, jsonMode), provider: "groq" }; }
    catch (e) { errors.push(`groq: ${e.message}`); }
  }
  if (geminiKey) {
    try { return { text: await callGeminiChat(messages, geminiKey, geminiModel), provider: "gemini" }; }
    catch (e) { errors.push(`gemini: ${e.message}`); }
  }
  throw new Error(errors.length ? errors.join(" | ") : "No AI provider key configured");
}

function stripJsonFences(text) {
  return String(text).replace(/```json/gi, "").replace(/```/g, "").trim();
}

async function getRegimeVerdict(client, symbol, { groqKey, geminiKey, force = false } = {}) {
  const cached = _regimeCache.get(symbol);
  if (!force && cached && Date.now() - cached.ts < REGIME_TTL_MS) return { ...cached.verdict, cached: true };

  const summary = await buildMultiTimeframeSummary(client, symbol);
  const confluence = computeConfluence(summary);
  const sentiment = await getMarketSentiment().catch(() => null);

  // Deterministic pre-computation. If no AI key is available we still return
  // a usable verdict from ADX/Bollinger/trend alignment alone — the AI adds
  // judgement on top, it is not a hard dependency.
  const tf = summary.timeframes || {};
  const adxVals = Object.values(tf).map((t) => t?.adx?.adx).filter((v) => Number.isFinite(v));
  const avgAdx = adxVals.length ? adxVals.reduce((a, b) => a + b, 0) / adxVals.length : null;
  const aligned = confluence.bullishTimeframes === confluence.totalTimeframes || confluence.bearishTimeframes === confluence.totalTimeframes;
  const heuristic = avgAdx == null ? "unknown" : (avgAdx >= 25 && aligned) ? "trending" : avgAdx < 18 ? "ranging" : "transitional";

  let verdict = {
    regime: heuristic, confidence: null, reasoning: "Computed from ADX and timeframe alignment (no AI key configured).",
    gridAdvice: heuristic === "trending" ? "pause" : "run",
    source: "heuristic", avgAdx: avgAdx == null ? null : +avgAdx.toFixed(1),
    sentiment: sentiment?.value ?? null, at: new Date().toISOString(),
  };

  if (groqKey || geminiKey) {
    const messages = [
      { role: "system", content: "You are a quantitative market-regime classifier. You do NOT predict price direction — you only classify the current market state. Reply with STRICT JSON only, no prose, no code fences." },
      { role: "user", content: `Classify the current market regime for ${symbol}.

Indicators were already computed by the application across 1h/4h/1d — interpret, do not recompute:
${JSON.stringify(tf, null, 2)}

Timeframe confluence: ${JSON.stringify(confluence)}
Average ADX across timeframes: ${avgAdx == null ? "n/a" : avgAdx.toFixed(1)}
${sentiment?.value != null ? `Fear & Greed: ${sentiment.value}/100 (${sentiment.classification})` : ""}

A GRID bot profits from oscillation and loses money in a sustained one-way trend, because the losing side accumulates inventory that never round-trips.

Respond exactly:
{"regime":"ranging"|"transitional"|"trending","confidence":0-100,"gridAdvice":"run"|"caution"|"pause","reasoning":"one or two sentences"}` },
    ];
    try {
      const { text, provider } = await callDualProvider(messages, { groqKey, geminiKey, jsonMode: true });
      const parsed = JSON.parse(stripJsonFences(text));
      if (parsed && parsed.regime) {
        verdict = {
          regime: parsed.regime, confidence: parsed.confidence ?? null,
          reasoning: parsed.reasoning || "", gridAdvice: parsed.gridAdvice || verdict.gridAdvice,
          source: provider, avgAdx: verdict.avgAdx, sentiment: verdict.sentiment, at: new Date().toISOString(),
        };
      }
    } catch (e) {
      verdict.reasoning = `AI unavailable (${e.message}); fell back to ADX/alignment heuristic.`;
    }
  }
  _regimeCache.set(symbol, { verdict, ts: Date.now() });
  return { ...verdict, cached: false };
}

// ===========================================================================
// Expert trading chat
// ---------------------------------------------------------------------------
// Groq gpt-oss-120b primary, Gemini flash-lite fallback. The system prompt
// carries the hard-won specifics of THIS app (real Mudrex fee, the fee-vs-
// grid-step arithmetic, what each strategy actually does) so answers are
// grounded in the user's real setup rather than generic crypto commentary.
// ===========================================================================
const EXPERT_SYSTEM_PROMPT = `You are a senior crypto derivatives trader with a decade of desk experience, embedded as the in-app analyst for "ladr" — a Mudrex Futures bot console.

HARD FACTS about this environment. Use them; never contradict them:
- Mudrex Futures fee is 0.05% PER SIDE, so a round trip costs 0.10% of notional.
- Therefore any grid whose step is below ~0.10% loses money on EVERY fill, regardless of win rate or execution quality. This is arithmetic, not opinion.
- A scalper needs its target to clear 0.10%. At a 0.2% target with a symmetric stop, break-even win rate is 75%. At 1%, it's 55%. Good discretionary traders run 55-60%. Be blunt about this when asked about scalping.
- Available strategies: DCA (averages down, single take-profit), Directional Grid (accumulates across levels, closes once at the far boundary), Reversal Grid (two-sided; each cell round-trips independently and realises profit continuously).
- Grids profit from oscillation and bleed in sustained trends, where the losing side accumulates inventory that cannot round-trip.
- Contracts are USDT-quoted even when the trade currency is INR.

HOW TO ANSWER:
- Lead with the direct answer. Show the arithmetic when money is involved.
- Quantify. "Too tight" is useless; "0.09% step vs 0.10% round-trip cost, so -0.01% per fill" is useful.
- Distinguish what is arithmetic (certain) from what is a market bet (uncertain). Never present a directional forecast as fact.
- If a plan cannot work, say so plainly and explain the binding constraint.
- No hype, no emoji, no financial-advice disclaimers on every message. Be concise and concrete.
- If you don't know something specific to the user's account, say so and ask.`;

async function expertChat(history, { groqKey, geminiKey, groqModel, geminiModel, context } = {}) {
  const messages = [{ role: "system", content: EXPERT_SYSTEM_PROMPT }];
  if (context) messages.push({ role: "system", content: `LIVE CONTEXT (the user's actual current state):\n${context}` });
  for (const m of history.slice(-16)) {
    if (m && (m.role === "user" || m.role === "assistant") && m.content) {
      messages.push({ role: m.role, content: String(m.content).slice(0, 4000) });
    }
  }
  const { text, provider } = await callDualProvider(messages, { groqKey, geminiKey, groqModel, geminiModel });
  return { text, provider };
}

module.exports.getRegimeVerdict = getRegimeVerdict;
module.exports.expertChat = expertChat;
module.exports.callDualProvider = callDualProvider;
module.exports.callGroqChat = callGroqChat;
module.exports.callGeminiChat = callGeminiChat;
module.exports.REGIME_MODELS = REGIME_MODELS;
