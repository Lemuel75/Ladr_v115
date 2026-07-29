// ---------------------------------------------------------------------------
// scalper.js — AI Trend + Pullback Scalper (strategy logic only).
//
// Deliberately contains NO order placement, wallet, or fee handling. Those
// live in lib.js and are shared by every strategy; this module answers two
// pure questions — "is this a valid entry right now?" and "should we be out?"
// — so it can be reasoned about and tested in isolation.
//
// FEE CONTEXT (why this design is sound where the grid was not):
// Mudrex charges 0.05%/side, so a round trip costs 0.10%. A 1% target leaves
// 0.90% net, needing only a 40-55% win rate depending on stop distance. The
// grid failed because its 0.093% step was BELOW the fee — no win rate could
// save it. This one clears the bar comfortably.
//
// COST DISCIPLINE: the AI is the LAST gate, not the first. All five technical
// conditions must pass before a single token is spent. A poller that asked an
// LLM every tick would burn ~2,900 calls/day per bot; this asks only when a
// genuine setup has already formed.
// ---------------------------------------------------------------------------

const { ema, rsi, atr } = require("./indicators");

const DEFAULTS = {
  emaFast: 20,
  emaSlow: 50,
  atrPeriod: 14,
  rsiPeriod: 14,
  volLookback: 20,
  volSpikeRatio: 1.2,     // current volume vs its recent average
  pullbackTolerancePct: 0.25, // how close to EMA20 counts as "a pullback to it"
  minAtrPct: 0.15,        // volatility floor — below this, 1% is unreachable in 10m
  maxAtrPct: 3.0,         // volatility ceiling — above this, stops get run
  minConfidence: 85,      // AI gate, per spec
  takeProfitPct: 1.0,
  atrTrailMult: 1.5,      // trailing stop distance in ATRs
  maxHoldMinutes: 10,
  rsiMax: 78,             // confirmation only: refuse blow-off tops
  rsiMin: 22,
  // NOT in the original spec, off by default. The trailing stop only arms
  // after price has moved favorably, so a trade that goes straight against
  // entry has ZERO downside protection until the 10-minute timeout forces an
  // exit at whatever price then prevails. This is a real gap worth knowing
  // about even if you choose to run the spec exactly as written.
  hardStopPct: null,
};
// Session-anchored VWAP. Crypto trades continuously, so there's no exchange
// open to anchor to — we anchor to UTC midnight, which is the convention most
// desks use for 24/7 markets. Falls back to a rolling window if the session
// is too young to be meaningful.
function computeVwap(candles, anchorHoursUtc = 0, minBars = 20) {
  if (!candles || !candles.length) return null;
  const last = candles[candles.length - 1];
  const lastDate = new Date((last.time || last.ts) * 1000);
  const anchor = Date.UTC(lastDate.getUTCFullYear(), lastDate.getUTCMonth(), lastDate.getUTCDate(), anchorHoursUtc) / 1000;
  let session = candles.filter((c) => (c.time || c.ts) >= anchor);
  if (session.length < minBars) session = candles.slice(-Math.max(minBars, 60)); // rolling fallback
  let pv = 0, vol = 0;
  for (const c of session) {
    const typical = (c.high + c.low + c.close) / 3;
    const v = Number(c.volume) || 0;
    pv += typical * v;
    vol += v;
  }
  // Zero reported volume happens on some feeds; fall back to an unweighted
  // mean rather than returning NaN and silently disabling the VWAP gate.
  if (vol <= 0) return session.reduce((s, c) => s + (c.high + c.low + c.close) / 3, 0) / session.length;
  return pv / vol;
}

// Builds every number the entry rules need, in one pass.
function buildSnapshot(candles, cfg = {}) {
  const c = { ...DEFAULTS, ...cfg };
  if (!candles || candles.length < Math.max(c.emaSlow, c.volLookback) + 5) return null;
  const closes = candles.map((k) => k.close);
  const highs = candles.map((k) => k.high);
  const lows = candles.map((k) => k.low);
  const vols = candles.map((k) => Number(k.volume) || 0);
  const price = closes[closes.length - 1];

  // ema/rsi/atr each return an array — one value per candle, null during
  // warm-up — not a single number. Only the LAST entry is "now". Comparing
  // the arrays themselves (which an earlier draft of this function did)
  // silently produces nonsense: arrays are always non-null and compare via
  // string coercion, so every gate would misfire without ever throwing.
  const last = (arr) => (arr && arr.length ? arr[arr.length - 1] : null);
  const e20 = last(ema(closes, c.emaFast));
  const e50 = last(ema(closes, c.emaSlow));
  const atrVal = last(atr(highs, lows, closes, c.atrPeriod));
  const rsiVal = last(rsi(closes, c.rsiPeriod));
  const vwap = computeVwap(candles);

  const recentVols = vols.slice(-c.volLookback - 1, -1);
  const avgVol = recentVols.length ? recentVols.reduce((a, b) => a + b, 0) / recentVols.length : 0;
  const curVol = vols[vols.length - 1];
  const volRatio = avgVol > 0 ? curVol / avgVol : 0;

  const atrPct = price && atrVal != null ? (atrVal / price) * 100 : 0;
  const distToEma20Pct = e20 ? Math.abs(price - e20) / e20 * 100 : Infinity;
  const lowToEma20Pct = e20 ? Math.abs(lows[lows.length - 1] - e20) / e20 * 100 : Infinity;

  return { price, ema20: e20, ema50: e50, vwap, atr: atrVal, atrPct, rsi: rsiVal, volRatio, avgVol, curVol, distToEma20Pct, lowToEma20Pct };
}

// The five technical gates from the spec, evaluated independently so a
// rejection can say exactly which one failed rather than just "no setup".
function evaluateEntry(candles, cfg = {}, side = "LONG") {
  const c = { ...DEFAULTS, ...cfg };
  const s = buildSnapshot(candles, c);
  if (!s) return { pass: false, reasons: ["Not enough candle history yet"], snapshot: null };

  const long = side === "LONG";
  const checks = [];

  // 1. Trend side of VWAP
  const aboveVwap = s.vwap != null && s.price > s.vwap;
  checks.push({
    name: "VWAP",
    ok: s.vwap != null && (long ? aboveVwap : !aboveVwap),
    detail: s.vwap == null ? "VWAP unavailable" : `price ${s.price.toFixed(4)} is actually ${aboveVwap ? "above" : "below"} VWAP ${s.vwap.toFixed(4)} (need ${long ? "above" : "below"} for ${side})`,
  });

  // 2. EMA alignment
  const bullAligned = s.ema20 != null && s.ema50 != null && s.ema20 > s.ema50;
  checks.push({
    name: "EMA trend",
    ok: s.ema20 != null && s.ema50 != null && (long ? bullAligned : !bullAligned),
    detail: `EMA20 ${s.ema20?.toFixed(4)} is actually ${bullAligned ? "above" : "below"} EMA50 ${s.ema50?.toFixed(4)} (need ${long ? "above" : "below"} for ${side})`,
  });

  // 3. Pullback: price has come back to touch EMA20 rather than chasing an
  //    extended move. Uses the candle LOW (for longs) because a wick into the
  //    EMA is a genuine touch even if the close recovered away from it.
  const pullbackDist = long ? Math.min(s.distToEma20Pct, s.lowToEma20Pct) : s.distToEma20Pct;
  checks.push({
    name: "Pullback to EMA20",
    ok: pullbackDist <= c.pullbackTolerancePct,
    detail: `${pullbackDist.toFixed(3)}% from EMA20 (need ≤ ${c.pullbackTolerancePct}%)`,
  });

  // 4. Volume expansion
  checks.push({
    name: "Volume",
    ok: s.volRatio >= c.volSpikeRatio,
    detail: `${s.volRatio.toFixed(2)}x recent average (need ≥ ${c.volSpikeRatio}x)`,
  });

  // 5. Volatility band. Below the floor a 1% target simply isn't reachable
  //    inside the 10-minute hold; above the ceiling stops get run by noise.
  checks.push({
    name: "Volatility",
    ok: s.atrPct >= c.minAtrPct && s.atrPct <= c.maxAtrPct,
    detail: `ATR ${s.atrPct.toFixed(3)}% (band ${c.minAtrPct}-${c.maxAtrPct}%)`,
  });

  // RSI is confirmation only, per spec — it can veto an extreme, not trigger.
  checks.push({
    name: "RSI sanity",
    ok: s.rsi == null || (s.rsi < c.rsiMax && s.rsi > c.rsiMin),
    detail: `RSI ${s.rsi?.toFixed(1) ?? "n/a"}`,
  });

  const failed = checks.filter((x) => !x.ok);
  return {
    pass: failed.length === 0,
    checks,
    reasons: failed.map((f) => `${f.name}: ${f.detail}`),
    snapshot: s,
  };
}

// Exit logic. Checked in priority order — a target hit beats a trail, and a
// trail beats the time stop, so an exit reason is never ambiguous.
function evaluateExit(state, snapshot, cfg = {}, side = "LONG") {
  const c = { ...DEFAULTS, ...cfg };
  const dir = side === "LONG" ? 1 : -1;
  const price = snapshot.price;
  const pnlPct = ((price - state.entryPrice) / state.entryPrice) * 100 * dir;

  if (pnlPct >= c.takeProfitPct) {
    return { exit: true, reason: "Take Profit", pnlPct };
  }

  // Optional hard stop, evaluated before the trail so it can fire even while
  // the trail is unarmed (see the DEFAULTS comment on hardStopPct).
  if (c.hardStopPct != null && pnlPct <= -Math.abs(c.hardStopPct)) {
    return { exit: true, reason: "Stop Loss", pnlPct };
  }

  // ATR trailing stop, measured from the best price reached since entry.
  const peak = side === "LONG" ? Math.max(state.peakPrice ?? state.entryPrice, price)
                               : Math.min(state.peakPrice ?? state.entryPrice, price);
  const trailDist = (snapshot.atr || 0) * c.atrTrailMult;
  const stopLevel = side === "LONG" ? peak - trailDist : peak + trailDist;
  const trailHit = side === "LONG" ? price <= stopLevel : price >= stopLevel;
  // Only arm the trail once the move has actually gone our way — otherwise a
  // position entered into noise stops out instantly on its own entry bar.
  const armed = (side === "LONG" ? peak > state.entryPrice : peak < state.entryPrice);
  if (armed && trailHit) {
    return { exit: true, reason: "ATR Trailing Stop", pnlPct, peak, stopLevel };
  }

  if (state.openedAt) {
    const heldMin = (Date.now() - new Date(state.openedAt).getTime()) / 60000;
    if (heldMin >= c.maxHoldMinutes) {
      return { exit: true, reason: "Max Hold", pnlPct, heldMin };
    }
  }
  return { exit: false, pnlPct, peak, stopLevel: armed ? stopLevel : null };
}

// The AI gate. Called ONLY after all technical checks pass.
// Returns { approved, confidence, trend, reasoning }.
// Builds the shared assessment prompt. Kept separate from the calling logic
// so the exact same question is put to every provider in ensemble mode —
// each model must independently judge the identical evidence, not slightly
// different phrasings of it.
function buildAssessmentPrompt({ symbol, side, snapshot, checks, btcTrend, sentiment, takeProfitPct, maxHoldMinutes, feeRoundTripPct }) {
  const atrPctStr = Number.isFinite(snapshot?.atrPct) ? snapshot.atrPct.toFixed(3) : "n/a";
  const volRatioStr = Number.isFinite(snapshot?.volRatio) ? snapshot.volRatio.toFixed(2) : "n/a";
  const marketLines = [];
  if (btcTrend) marketLines.push(`BTC (broad market) trend right now: ${btcTrend}. Altcoin setups fighting BTC's own direction are less reliable — weigh this.`);
  if (sentiment?.value != null) {
    // The previous framing ("extreme readings often precede sharp reversals")
    // was undirected — it gave the model no basis for weighing which way a
    // reversal would run, so it was observed declining BOTH longs and shorts
    // across many symbols citing the identical low reading as the reason for
    // each, regardless of direction. That defeats the gate: if nothing can
    // pass while sentiment sits at an extreme, the AI check stops being a
    // quality filter and becomes a blanket pause switch instead.
    const extreme = sentiment.value <= 25 || sentiment.value >= 75;
    const direction = sentiment.value <= 25
      ? "Extreme fear has historically been more associated with capitulation LOWS than with further declines — if anything this is a mild tailwind for LONG setups and a reason for extra caution on SHORTs, not the reverse."
      : sentiment.value >= 75
        ? "Extreme greed has historically been more associated with euphoric TOPS than with further rallies — if anything this is a mild tailwind for SHORT setups and a reason for extra caution on LONGs, not the reverse."
        : "This is a middling reading with no strong directional implication either way.";
    marketLines.push(`Fear & Greed Index: ${sentiment.value}/100 (${sentiment.classification || ""}). ${direction} Treat this as a MINOR secondary modifier only — a few points of confidence at most. It must never by itself be the deciding factor against a setup whose technicals and BTC-trend alignment are otherwise clean; if you find yourself declining an otherwise-solid setup primarily because of this one reading, that is miscalibrated.`);
  }
  const tp = takeProfitPct ?? DEFAULTS.takeProfitPct;
  const hold = maxHoldMinutes ?? DEFAULTS.maxHoldMinutes;
  const feeRt = feeRoundTripPct ?? 0.10;
  return `Assess this ${side} pullback-scalp setup on ${symbol}.

All technical preconditions have ALREADY passed:
${(checks || []).map((c) => `- ${c.name}: ${c.detail}`).join("\n")}

Current readings:
${JSON.stringify({
  price: snapshot?.price ?? null, vwap: snapshot?.vwap ?? null, ema20: snapshot?.ema20 ?? null, ema50: snapshot?.ema50 ?? null,
  atrPct: atrPctStr, rsi: snapshot?.rsi ?? null, volumeRatio: volRatioStr,
}, null, 2)}
${marketLines.length ? `\nBroader market context:\n${marketLines.join("\n")}\n` : ""}
Plan: target +${tp}%, ATR trailing stop, hard exit after ${hold} minutes.
Round-trip fee is ${feeRt}%, so the net target is ~${(tp - feeRt).toFixed(2)}%.

The five technical checks above are not soft opinions — they are hard quantitative gates (trend alignment, a measured pullback distance, an actual volume ratio, a bounded ATR) that this setup has ALREADY cleared. Your job is not to re-decide whether those checks are real; they are. Your job is the judgment layer on top: does this look like genuine continuation, or is there something SPECIFIC and nameable wrong with it beyond the numbers already checked?

Think it through briefly first — what's genuinely strong here, what (if anything) is a real, specific concern, how the broader context should shift your confidence — then give your verdict.
Respond exactly:
{"thinking":"2-3 sentences of genuine reasoning, weighing the evidence the way an experienced trader would","trend":"bull"|"bear"|"sideways","confidence":0-100,"approve":true|false,"reasoning":"one sentence summary for the log"}`;
}

function parseVerdict(text) {
  const parsed = JSON.parse(String(text).replace(/```json/gi, "").replace(/```/g, "").trim());
  const conf = Number(parsed.confidence);
  return { trend: parsed.trend || null, confidence: isFinite(conf) ? conf : null, approve: parsed.approve === true, reasoning: parsed.reasoning || "", thinking: parsed.thinking || null };
}

// Single-provider path — used when only one key is configured. Same
// behavior as before the ensemble change, kept as a real fallback rather
// than degrading silently to technicals-only.
async function aiConfirmSingle({ symbol, side, snapshot, checks, btcTrend, sentiment, callDualProvider, groqKey, geminiKey, min, takeProfitPct, maxHoldMinutes, feeRoundTripPct }) {
  const prompt = buildAssessmentPrompt({ symbol, side, snapshot, checks, btcTrend, sentiment, takeProfitPct, maxHoldMinutes, feeRoundTripPct });
  const messages = [
    { role: "system", content: "You are a senior discretionary crypto futures trader with years of live intraday scalping experience, reviewing ONE specific setup that has already cleared real quantitative filters before reaching you. You do not predict prices — you judge whether THIS setup, given the evidence, is one a good trader would actually take. Be decisive, not timid: when the hard evidence is clean and nothing SPECIFIC contradicts it, approve it — that is the correct call, not the cautious one. Be disciplined, not reckless: still decline setups with a real, nameable flaw (weak follow-through, a genuinely conflicting signal, an extreme reading, thin liquidity). Soft context (sentiment, broad mood) should move your confidence by a few points at most — it must never, on its own, be the deciding factor against otherwise-clean evidence. If you notice yourself declining most setups for vague or non-specific reasons, that is a sign you are being too conservative, not appropriately careful — recalibrate toward action. Reply with STRICT JSON only, no prose or code fences outside the JSON object." },
    { role: "user", content: prompt },
  ];
  const { text, provider } = await callDualProvider(messages, { groqKey, geminiKey, jsonMode: true });
  const v = parseVerdict(text);
  const approved = v.approve && v.confidence != null && v.confidence >= min && (side === "LONG" ? v.trend !== "bear" : v.trend !== "bull");
  return { approved, confidence: v.confidence, trend: v.trend, reasoning: v.reasoning, thinking: v.thinking, source: provider };
}

// Ensemble path — used when BOTH keys are configured. The two models are
// called INDEPENDENTLY and IN PARALLEL on the identical evidence (not one
// falling back to the other on failure, which is what callDualProvider
// does elsewhere in this app). Both must approve and both must individually
// clear the confidence bar; the reported confidence is the MINIMUM of the
// two, not an average — the point of requiring agreement is that a single
// model's overconfidence can't carry the decision alone, so the weaker of
// the two opinions is what should govern.
async function aiConfirmEnsemble({ symbol, side, snapshot, checks, btcTrend, sentiment, callGroqChat, callGeminiChat, groqKey, geminiKey, groqModel, geminiModel, min, takeProfitPct, maxHoldMinutes, feeRoundTripPct }) {
  const prompt = buildAssessmentPrompt({ symbol, side, snapshot, checks, btcTrend, sentiment, takeProfitPct, maxHoldMinutes, feeRoundTripPct });
  const messages = [
    { role: "system", content: "You are a senior discretionary crypto futures trader with years of live intraday scalping experience, reviewing ONE specific setup that has already cleared real quantitative filters before reaching you. You do not predict prices — you judge whether THIS setup, given the evidence, is one a good trader would actually take. Be decisive, not timid: when the hard evidence is clean and nothing SPECIFIC contradicts it, approve it — that is the correct call, not the cautious one. Be disciplined, not reckless: still decline setups with a real, nameable flaw (weak follow-through, a genuinely conflicting signal, an extreme reading, thin liquidity). Soft context (sentiment, broad mood) should move your confidence by a few points at most — it must never, on its own, be the deciding factor against otherwise-clean evidence. If you notice yourself declining most setups for vague or non-specific reasons, that is a sign you are being too conservative, not appropriately careful — recalibrate toward action. Reply with STRICT JSON only, no prose or code fences outside the JSON object." },
    { role: "user", content: prompt },
  ];
  const [groqResult, geminiResult] = await Promise.allSettled([
    callGroqChat(messages, groqKey, groqModel, true),
    callGeminiChat(messages, geminiKey, geminiModel),
  ]);
  if (groqResult.status !== "fulfilled" || geminiResult.status !== "fulfilled") {
    // Fail closed — if the ensemble was configured, a partial answer from
    // only one model is not the check that was asked for. Reverting to
    // single-provider silently would be a quieter, different guarantee than
    // "two independent models agree", which is the whole point of enabling it.
    const failedWhich = groqResult.status !== "fulfilled" ? "Groq" : "Gemini";
    const err = groqResult.status !== "fulfilled" ? groqResult.reason : geminiResult.reason;
    return { approved: false, confidence: null, reasoning: `Ensemble incomplete — ${failedWhich} unavailable (${err?.message || err}).`, source: "ensemble-error" };
  }
  const groqV = parseVerdict(groqResult.value);
  const geminiV = parseVerdict(geminiResult.value);
  const groqOk = groqV.approve && groqV.confidence != null && groqV.confidence >= min && (side === "LONG" ? groqV.trend !== "bear" : groqV.trend !== "bull");
  const geminiOk = geminiV.approve && geminiV.confidence != null && geminiV.confidence >= min && (side === "LONG" ? geminiV.trend !== "bear" : geminiV.trend !== "bull");
  const approved = groqOk && geminiOk;
  const confidence = [groqV.confidence, geminiV.confidence].every((c) => c != null) ? Math.min(groqV.confidence, geminiV.confidence) : null;
  const agree = groqV.trend === geminiV.trend;
  return {
    approved,
    confidence,
    trend: agree ? groqV.trend : `groq:${groqV.trend}/gemini:${geminiV.trend}`,
    reasoning: approved
      ? `Both models agree (${confidence}% min confidence). Groq: ${groqV.reasoning} Gemini: ${geminiV.reasoning}`
      : !agree
        ? `Models disagree on trend — Groq says ${groqV.trend} (${groqV.confidence}%), Gemini says ${geminiV.trend} (${geminiV.confidence}%). Declining rather than picking a side.`
        : `Agreed on trend but one or both below the confidence bar or against direction — Groq: ${groqV.reasoning} Gemini: ${geminiV.reasoning}`,
    thinking: `Groq's reasoning: ${groqV.thinking || groqV.reasoning || "(none given)"}\n\nGemini's reasoning: ${geminiV.thinking || geminiV.reasoning || "(none given)"}`,
    source: "ensemble",
    groq: groqV, gemini: geminiV,
  };
}

async function aiConfirm({ symbol, side, snapshot, checks, callDualProvider, callGroqChat, callGeminiChat, groqKey, geminiKey, groqModel, geminiModel, minConfidence, btcTrend, sentiment, ensemble, takeProfitPct, maxHoldMinutes, feeRoundTripPct }) {
  const min = minConfidence ?? DEFAULTS.minConfidence;
  if (!groqKey && !geminiKey) {
    // Fail CLOSED. The spec makes AI confirmation a required condition, so
    // without a key we must not trade — silently degrading to technicals-only
    // would be a different (and riskier) strategy than the one configured.
    return { approved: false, confidence: null, reasoning: "No AI key configured — confirmation gate cannot run.", source: "none" };
  }
  const canEnsemble = ensemble !== false && groqKey && geminiKey && callGroqChat && callGeminiChat;
  try {
    if (canEnsemble) {
      return await aiConfirmEnsemble({ symbol, side, snapshot, checks, btcTrend, sentiment, callGroqChat, callGeminiChat, groqKey, geminiKey, groqModel, geminiModel, min, takeProfitPct, maxHoldMinutes, feeRoundTripPct });
    }
    return await aiConfirmSingle({ symbol, side, snapshot, checks, btcTrend, sentiment, callDualProvider, groqKey, geminiKey, min, takeProfitPct, maxHoldMinutes, feeRoundTripPct });
  } catch (e) {
    // Fail closed on error too — an unreachable gate is not an open one.
    return { approved: false, confidence: null, reasoning: `AI gate unavailable: ${e.message}`, source: "error" };
  }
}

module.exports = { DEFAULTS, computeVwap, buildSnapshot, evaluateEntry, evaluateExit, aiConfirm };
