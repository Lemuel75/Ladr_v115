// End-to-end test for the Manual Signal Executor routes.
//
// Boots the real server in-process with every OUTBOUND call stubbed (Groq,
// the FX rate source, and Mudrex itself), so both /api/signal/parse and
// /api/signal/execute are exercised through their real code paths — prompt
// build, JSON extraction, normalisation, symbol resolution, leverage,
// quantity rounding and order payload — without touching a live account.
//
// Run: node tests/signal-module.test.js
"use strict";

const realFetch = global.fetch;
const calls = [];

process.env.PORT = process.env.TEST_PORT || "3117";
process.env.MUDREX_API_SECRET = "test-secret";
delete process.env.GROQ_API_KEY;
delete process.env.GEMINI_API_KEY;

// The canned "LLM" answer: deliberately messy (code fence, "$" decorations,
// string numbers, reversed entry bounds, a junk target) to prove the
// normaliser cleans it up rather than trusting the model.
let aiReply; // mutable so individual cases can change what the "LLM" returns
const AI_REPLY = '```json\n{"coin":"#doge","symbol":"doge/usdt","direction":"Long","entryLow":"0.10$","entryHigh":"0.09$","targets":["0.12$",0.15,"0.18 USDT","n/a"],"stopLoss":"0.07$","confidence":120,"notes":"Cross margin mentioned."}\n```';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

global.fetch = async (url, opts = {}) => {
  const u = String(url);
  // Requests the test itself makes to the local server must go through.
  if (u.includes("127.0.0.1") || u.includes("localhost")) return realFetch(url, opts);
  calls.push({ url: u, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });

  if (u.includes("api.groq.com")) {
    return jsonResponse({ choices: [{ message: { content: aiReply } }] });
  }
  if (u.includes("frankfurter")) return jsonResponse({ rates: { INR: 88.5 } });
  if (u.includes("/price/kline")) {
    const now = Math.floor(Date.now() / 1000);
    return jsonResponse({ success: true, data: { asset_ticks: { "doge/usdt": [[now - 60, 0.1, 0.105, 0.095, 0.101, 10]] } } });
  }
  if (u.includes("/futures/DOGEUSDT/leverage")) {
    if ((opts.method || "GET") === "GET") return jsonResponse({ success: true, data: { leverage: 5 } });
    return jsonResponse({ success: true, data: { leverage: 20 } });
  }
  if (u.includes("/futures/DOGEUSDT/order")) {
    return jsonResponse({ success: true, data: { id: "ord_test_1", status: "OPEN" } });
  }
  if (u.includes("/futures/DOGEUSDT?")) {
    return jsonResponse({
      success: true,
      data: { price: 0.101, quantity_step: 1, min_contract: 1, min_notional_value: 5, min_leverage: 1, max_leverage: 75 },
    });
  }
  // Any other Mudrex asset lookup (contract-multiplier variants) 404s.
  return jsonResponse({ success: false, errors: [{ text: "asset not found" }] }, 404);
};

aiReply = AI_REPLY;
require("../server");

const BASE = `http://127.0.0.1:${process.env.PORT}`;
let failures = 0;
function check(label, cond, detail) {
  if (cond) return console.log(`  ok   ${label}`);
  failures++;
  console.log(`  FAIL ${label}${detail !== undefined ? ` -> ${JSON.stringify(detail)}` : ""}`);
}
async function post(path, body) {
  const r = await realFetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() };
}

(async () => {
  await new Promise((r) => setTimeout(r, 400)); // let the server bind

  console.log("\n/api/signal/parse");
  let res = await post("/api/signal/parse", { text: "" });
  check("empty text -> 400", res.status === 400, res.json);

  res = await post("/api/signal/parse", { text: "Buy DOGE 0.09$" });
  check("no API key -> 400", res.status === 400 && /API key/i.test(res.json.error), res.json);

  const signalText = `#SIGNAL #CROSS #ALTCOINS\n\nBuy Between 0.09$ - 0.10$\n\nTargets:\n0.12$\n0.15$\n0.18$\n\nStop Loss:\n0.07$`;
  res = await post("/api/signal/parse", { text: signalText, groqKey: "gsk_test" });
  const s = res.json.signal || {};
  check("parse -> 200", res.status === 200, res.json);
  check("provider is groq", res.json.provider === "groq", res.json.provider);
  check("coin normalised to DOGE", s.coin === "DOGE", s.coin);
  check("symbol normalised to DOGEUSDT", s.symbol === "DOGEUSDT", s.symbol);
  check("direction Long -> BUY", s.direction === "BUY", s.direction);
  check("entry bounds ordered low<high", s.entryLow === 0.09 && s.entryHigh === 0.1, [s.entryLow, s.entryHigh]);
  check("targets cleaned to 3 numbers", JSON.stringify(s.targets) === JSON.stringify([0.12, 0.15, 0.18]), s.targets);
  check("stopLoss parsed from '0.07$'", s.stopLoss === 0.07, s.stopLoss);
  check("confidence clamped to 100", s.confidence === 100, s.confidence);
  check("entryMid computed", Math.abs(res.json.entryMid - 0.095) < 1e-9, res.json.entryMid);
  check("live price enriched from klines", res.json.livePrice === 0.101, res.json.livePrice);
  check("inEntryZone false (0.101 > 0.10)", res.json.inEntryZone === false, res.json.inEntryZone);
  check("fx rate returned", res.json.fxRate === 88.5, res.json.fxRate);
  const groqCall = calls.find((c) => c.url.includes("groq"));
  check("Groq called in JSON mode", groqCall?.body?.response_format?.type === "json_object", groqCall?.body?.response_format);
  check("prompt carries the raw signal", groqCall?.body?.messages?.[1]?.content.includes("Buy Between 0.09$"), null);

  console.log("\n/api/signal/parse — other layouts and bad AI output");
  aiReply = '{"coin":"BTC","symbol":"BTCUSDT","direction":"SHORT","entryLow":68000,"entryHigh":null,"targets":[66000,64000],"stopLoss":69500,"confidence":80,"notes":null}';
  res = await post("/api/signal/parse", { text: "$BTC SHORT setup\nEntry: 68000\nTP: 66000 / 64000\nSL 69500", groqKey: "gsk_test" });
  check("short signal -> SELL", res.json.signal?.direction === "SELL", res.json.signal);
  check("single entry mirrors to both bounds", res.json.signal?.entryLow === 68000 && res.json.signal?.entryHigh === 68000, res.json.signal);

  aiReply = "Sorry, I can't help with that.";
  res = await post("/api/signal/parse", { text: "hello how are you", groqKey: "gsk_test" });
  check("non-JSON AI reply -> 502", res.status === 502 && /JSON/i.test(res.json.error), res.json);

  aiReply = '{"coin":null,"symbol":null,"direction":null,"entryLow":null,"entryHigh":null,"targets":[],"stopLoss":null,"confidence":10,"notes":"not a signal"}';
  res = await post("/api/signal/parse", { text: "good morning everyone", groqKey: "gsk_test" });
  check("empty extraction -> 422", res.status === 422 && /trading signal/i.test(res.json.error), res.json);

  aiReply = AI_REPLY;

  console.log("\n/api/signal/execute — validation");
  res = await post("/api/signal/execute", { direction: "BUY", leverage: 10, amount: 1000 });
  check("missing symbol -> 400", res.status === 400 && /symbol/i.test(res.json.error), res.json);
  res = await post("/api/signal/execute", { symbol: "DOGEUSDT", leverage: 10, amount: 1000 });
  check("missing direction -> 400", res.status === 400 && /direction/i.test(res.json.error), res.json);
  res = await post("/api/signal/execute", { symbol: "DOGEUSDT", direction: "BUY", leverage: 0, amount: 1000 });
  check("bad leverage -> 400", res.status === 400 && /leverage/i.test(res.json.error), res.json);
  res = await post("/api/signal/execute", { symbol: "DOGEUSDT", direction: "BUY", leverage: 10 });
  check("no size -> 400", res.status === 400 && /quantity|amount/i.test(res.json.error), res.json);

  console.log("\n/api/signal/execute — INR order value sizing");
  calls.length = 0;
  res = await post("/api/signal/execute", {
    symbol: "doge/usdt", direction: "BUY", leverage: 20, tradeCurrency: "INR",
    sizeMode: "NOTIONAL", amount: 1000, entryPrice: 0.095,
  });
  check("execute -> 200", res.status === 200, res.json);
  let r = res.json;
  // ₹1000 / 88.5 = $11.2994 order value; / 0.101 = 111.87 DOGE -> step 1 -> 112
  check("symbol resolved to DOGEUSDT", r.symbol === "DOGEUSDT", r.symbol);
  check("order type LONG", r.orderType === "LONG", r.orderType);
  check("quantity rounded to the lot step (111.87 -> 112)", r.quantity === 112, r.quantity);
  check("price from getAsset", r.price === 0.101, r.price);
  check("fx rate applied", r.fxRate === 88.5, r.fxRate);
  check("leverage clamped/kept at 20", r.leverage === 20, r.leverage);
  check("leverage was set (5 -> 20)", /Leverage set to 20x/.test(r.leverageNote), r.leverageNote);
  check("entry deviation vs signal", r.entryDeviationPct === 6.32, r.entryDeviationPct);
  check("order id surfaced", r.orderId === "ord_test_1", r.orderId);
  const levPost = calls.find((c) => c.url.includes("/leverage") && c.method === "POST");
  check("setLeverage POSTed ISOLATED/20", levPost?.body?.leverage === "20" && levPost?.body?.margin_type === "ISOLATED", levPost?.body);
  const orderCall = calls.find((c) => c.url.includes("/order"));
  check("order payload trigger_type MARKET", orderCall?.body?.trigger_type === "MARKET", orderCall?.body);
  check("order payload order_type LONG", orderCall?.body?.order_type === "LONG", orderCall?.body?.order_type);
  check("order payload quantity is a string", orderCall?.body?.quantity === "112", orderCall?.body?.quantity);
  check("order payload order_price present", orderCall?.body?.order_price === "0.101", orderCall?.body?.order_price);
  check("order payload trade_currency INR", orderCall?.body?.trade_currency === "INR", orderCall?.body?.trade_currency);

  console.log("\n/api/signal/execute — margin sizing, SELL, USDT");
  calls.length = 0;
  res = await post("/api/signal/execute", {
    symbol: "DOGEUSDT", direction: "SELL", leverage: 10, tradeCurrency: "USDT",
    sizeMode: "MARGIN", amount: 20,
  });
  r = res.json;
  check("execute -> 200", res.status === 200, res.json);
  // $20 margin x 10 = $200 notional / 0.101 = 1980.19 -> step 1 -> 1980
  check("margin mode multiplies by leverage", r.quantity === 1980, r.quantity);
  check("order type SHORT", r.orderType === "SHORT", r.orderType);
  check("no FX applied for USDT", r.fxRate === 1, r.fxRate);
  check("margin reported ~20", Math.abs(r.margin - 20) < 0.05, r.margin);

  console.log("\n/api/signal/execute — explicit quantity + min-notional bump");
  calls.length = 0;
  res = await post("/api/signal/execute", {
    symbol: "DOGEUSDT", direction: "BUY", leverage: 10, tradeCurrency: "USDT",
    sizeMode: "QUANTITY", quantity: 3,
  });
  r = res.json;
  // 3 DOGE x 0.101 = $0.303, below the $5 min notional -> bumped above it
  check("execute -> 200", res.status === 200, res.json);
  check("min-notional enforced", r.quantity * r.price >= 5, [r.quantity, r.quantity * r.price]);
  check("sizeMode echoed as QUANTITY", r.sizeMode === "QUANTITY", r.sizeMode);

  console.log("\nunknown symbol");
  res = await post("/api/signal/execute", { symbol: "NOSUCHCOIN", direction: "BUY", leverage: 10, amount: 500 });
  check("unlisted symbol -> 502 with a clear message", res.status === 502 && /doesn't list/i.test(res.json.error), res.json);

  console.log("\nexisting routes still respond");
  const health = await realFetch(`${BASE}/health`);
  check("GET /health 200", health.status === 200, health.status);
  const bots = await realFetch(`${BASE}/api/bots`);
  check("GET /api/bots 200", bots.status === 200, bots.status);
  const notFound = await realFetch(`${BASE}/api/nope`);
  check("GET /api/nope still 404", notFound.status === 404, notFound.status);

  console.log(failures ? `\n${failures} check(s) FAILED\n` : "\nAll checks passed\n");
  process.exit(failures ? 1 : 0);
})();
