// Pure technical-analysis math. Every function takes plain numeric arrays
// (aligned 1:1 with input candles) and returns arrays or values aligned the
// same way — no side effects, no network, no knowledge of bots or Mudrex.
// This module is entirely new and does not modify or replace anything in
// the existing bot engine.

function sma(values, period) {
  const out = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    let sum = 0;
    for (let k = i - period + 1; k <= i; k++) sum += values[k];
    out[i] = sum / period;
  }
  return out;
}

function ema(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

// Wilder's RSI (the standard definition — smoothed average gain/loss).
function rsi(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length < period + 1) return out;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gains += d; else losses -= d;
  }
  let avgGain = gains / period, avgLoss = losses / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const gain = d > 0 ? d : 0, loss = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function macd(closes, fast = 12, slow = 26, signalPeriod = 9) {
  const emaFast = ema(closes, fast);
  const emaSlow = ema(closes, slow);
  const macdLine = closes.map((_, i) => (emaFast[i] != null && emaSlow[i] != null ? emaFast[i] - emaSlow[i] : null));
  const validStart = macdLine.findIndex((v) => v != null);
  const signalLine = new Array(closes.length).fill(null);
  if (validStart !== -1) {
    const validMacd = macdLine.slice(validStart);
    const signalValid = ema(validMacd, signalPeriod);
    for (let i = 0; i < signalValid.length; i++) signalLine[validStart + i] = signalValid[i];
  }
  const histogram = closes.map((_, i) => (macdLine[i] != null && signalLine[i] != null ? macdLine[i] - signalLine[i] : null));
  return { macdLine, signalLine, histogram };
}

// Wilder's ATR (average true range).
function atr(highs, lows, closes, period = 14) {
  const n = highs.length;
  const tr = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    tr[i] = i === 0 ? highs[i] - lows[i] : Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
  }
  const out = new Array(n).fill(null);
  if (n < period) return out;
  let prev = tr.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < n; i++) {
    prev = (prev * (period - 1) + tr[i]) / period;
    out[i] = prev;
  }
  return out;
}

function bollingerBands(closes, period = 20, mult = 2) {
  const n = closes.length;
  const middle = new Array(n).fill(null), upper = new Array(n).fill(null), lower = new Array(n).fill(null);
  const bandwidthPct = new Array(n).fill(null), percentB = new Array(n).fill(null);
  for (let i = period - 1; i < n; i++) {
    const win = closes.slice(i - period + 1, i + 1);
    const mean = win.reduce((a, b) => a + b, 0) / period;
    const variance = win.reduce((a, b) => a + (b - mean) ** 2, 0) / period;
    const sd = Math.sqrt(variance);
    const u = mean + mult * sd, l = mean - mult * sd;
    middle[i] = mean; upper[i] = u; lower[i] = l;
    bandwidthPct[i] = mean !== 0 ? ((u - l) / mean) * 100 : null;
    percentB[i] = u - l !== 0 ? (closes[i] - l) / (u - l) : null;
  }
  return { middle, upper, lower, bandwidthPct, percentB };
}

// Wilder's ADX / +DI / -DI.
function adx(highs, lows, closes, period = 14) {
  const n = highs.length;
  const plusDM = new Array(n).fill(0), minusDM = new Array(n).fill(0), tr = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const upMove = highs[i] - highs[i - 1];
    const downMove = lows[i - 1] - lows[i];
    plusDM[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDM[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    tr[i] = Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
  }
  const wilderSmooth = (arr) => {
    const out = new Array(n).fill(null);
    if (n <= period) return out;
    let sum = arr.slice(1, period + 1).reduce((a, b) => a + b, 0);
    out[period] = sum;
    for (let i = period + 1; i < n; i++) {
      sum = sum - sum / period + arr[i];
      out[i] = sum;
    }
    return out;
  };
  const trS = wilderSmooth(tr), plusDMS = wilderSmooth(plusDM), minusDMS = wilderSmooth(minusDM);
  const plusDI = new Array(n).fill(null), minusDI = new Array(n).fill(null), dx = new Array(n).fill(null);
  for (let i = period; i < n; i++) {
    if (trS[i]) {
      plusDI[i] = (100 * plusDMS[i]) / trS[i];
      minusDI[i] = (100 * minusDMS[i]) / trS[i];
      const sum = plusDI[i] + minusDI[i];
      dx[i] = sum ? (100 * Math.abs(plusDI[i] - minusDI[i])) / sum : 0;
    }
  }
  const adxOut = new Array(n).fill(null);
  const firstDxIdx = dx.findIndex((v) => v != null);
  if (firstDxIdx !== -1 && n - firstDxIdx >= period) {
    let prev = dx.slice(firstDxIdx, firstDxIdx + period).reduce((a, b) => a + b, 0) / period;
    let placed = firstDxIdx + period - 1;
    adxOut[placed] = prev;
    for (let i = placed + 1; i < n; i++) {
      if (dx[i] == null) continue;
      prev = (prev * (period - 1) + dx[i]) / period;
      adxOut[i] = prev;
    }
  }
  return { plusDI, minusDI, adx: adxOut };
}

function volumeAnalysis(volumes, period = 20) {
  const n = volumes.length;
  if (n < period + 1) return { current: volumes[n - 1] ?? null, average: null, ratio: null, classification: "unknown" };
  const avg = volumes.slice(n - period - 1, n - 1).reduce((a, b) => a + b, 0) / period;
  const current = volumes[n - 1];
  const ratio = avg ? current / avg : null;
  let classification = "normal";
  if (ratio != null) {
    if (ratio < 0.7) classification = "weak";
    else if (ratio > 1.5) classification = "high";
  }
  return { current, average: avg, ratio, classification };
}

// Swing-based support/resistance: a bar is a swing high/low if it's the
// extreme point within `span` bars on either side.
function supportResistance(highs, lows, closes, lookback = 100, span = 3) {
  const n = highs.length;
  const start = Math.max(0, n - lookback);
  const swingHighs = [], swingLows = [];
  for (let i = start + span; i < n - span; i++) {
    let isHigh = true, isLow = true;
    for (let k = 1; k <= span; k++) {
      if (highs[i] <= highs[i - k] || highs[i] <= highs[i + k]) isHigh = false;
      if (lows[i] >= lows[i - k] || lows[i] >= lows[i + k]) isLow = false;
    }
    if (isHigh) swingHighs.push(highs[i]);
    if (isLow) swingLows.push(lows[i]);
  }
  const currentPrice = closes[n - 1];
  const resistances = swingHighs.filter((h) => h > currentPrice).sort((a, b) => a - b);
  const supports = swingLows.filter((l) => l < currentPrice).sort((a, b) => b - a);
  return {
    nearestResistance: resistances[0] ?? null,
    nearestSupport: supports[0] ?? null,
    resistanceLevels: resistances.slice(0, 3),
    supportLevels: supports.slice(0, 3),
  };
}

function trendDetection(closes) {
  const e9 = ema(closes, 9), e21 = ema(closes, 21), e50 = ema(closes, 50);
  const n = closes.length - 1;
  if (e50[n] == null) return { trend: "unknown", strengthPct: null, ema9: e9[n] ?? null, ema21: e21[n] ?? null, ema50: null };
  const price = closes[n];
  let trend;
  if (e9[n] > e21[n] && e21[n] > e50[n] && price > e9[n]) trend = "uptrend";
  else if (e9[n] < e21[n] && e21[n] < e50[n] && price < e9[n]) trend = "downtrend";
  else trend = "sideways";
  const strengthPct = +(Math.abs((e9[n] - e50[n]) / e50[n]) * 100).toFixed(3);
  return { trend, strengthPct, ema9: e9[n], ema21: e21[n], ema50: e50[n] };
}

// Combines trend strength (ADX) with volatility contraction/expansion
// (Bollinger bandwidth) into one human-readable market regime label.
function regimeDetection(adxValue, bbBandwidthPct) {
  if (adxValue == null) return "unknown";
  if (adxValue >= 25) return bbBandwidthPct != null && bbBandwidthPct > 8 ? "strong-trend-volatile" : "strong-trend";
  if (adxValue <= 15) return bbBandwidthPct != null && bbBandwidthPct < 3 ? "quiet-range" : "choppy-range";
  return "transitional";
}

function volatilityDetection(atrValue, price) {
  if (atrValue == null || !price) return { level: "unknown", atrPct: null };
  const atrPct = (atrValue / price) * 100;
  let level = "medium";
  if (atrPct < 0.5) level = "low";
  else if (atrPct > 2) level = "high";
  return { level, atrPct: +atrPct.toFixed(3) };
}

module.exports = {
  sma, ema, rsi, macd, atr, bollingerBands, adx,
  volumeAnalysis, supportResistance, trendDetection, regimeDetection, volatilityDetection,
};
