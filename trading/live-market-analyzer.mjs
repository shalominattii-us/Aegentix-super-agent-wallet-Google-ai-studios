/**
 * Real Live Market Trend Analyzer & Fee-Aware Trade Decision Engine
 * Zero-dependency ESM (Node.js + Cloudflare Workers compatible).
 * Pulls live public Coinbase Exchange candles, ticker, and product precision increments.
 * Computes EMA(9/21), RSI(14), ATR(14), and net expected edge after round-trip fees.
 */

export const DEFAULT_PAIRS = ["BTC-USD", "ETH-USD", "SOL-USD", "XRP-USD"];
export const ROUND_TRIP_FEE_PCT = 1.2; // 0.6% taker x 2 (or lower for maker)

export function computeEma(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

export function computeEmaSeries(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const series = [Number(values[0].toFixed(4))];
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    series.push(Number(ema.toFixed(4)));
  }
  return series;
}

export function computeBollingerBands(closes, period = 20, mult = 2) {
  const out = [];
  for (let i = period - 1; i < closes.length; i++) {
    const slice = closes.slice(i - period + 1, i + 1);
    const mean = slice.reduce((a, b) => a + b, 0) / period;
    const variance = slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period;
    const sd = Math.sqrt(variance);
    const upper = mean + mult * sd;
    const lower = mean - mult * sd;
    out.push({ idx: i, mid: mean, upper, lower, width: mean > 0 ? (upper - lower) / mean : 0 });
  }
  return out;
}

export function computeVwap(candles, period = 48) {
  const slice = candles.slice(-period);
  let pv = 0;
  let v = 0;
  for (const c of slice) {
    const tp = (c.high + c.low + c.close) / 3;
    pv += tp * c.volume;
    v += c.volume;
  }
  return v > 0 ? pv / v : null;
}

export function evaluateBtcRegimeFromCandles(candles) {
  if (!Array.isArray(candles) || candles.length < 25) {
    return { state: "CHOP", crashGuardTripped: false, retPct: 0, passed: true };
  }
  const closes = candles.map((c) => c.close);
  const n = closes.length - 1;
  const ema9 = computeEma(closes.slice(-30), 9);
  const ema21 = computeEma(closes.slice(-45), 21);
  const lookback = Math.min(4, n);
  const retPct = closes[n - lookback] > 0 ? (closes[n] / closes[n - lookback] - 1) * 100 : 0;
  const crashGuardTripped = retPct <= -3.5;
  const bull = closes[n] > ema21 && ema9 > ema21;
  let state = "RISK_OFF";
  if (!crashGuardTripped && bull) state = "RISK_ON";
  else if (!crashGuardTripped && closes[n] >= ema21 * 0.995) state = "CHOP";
  return {
    state,
    crashGuardTripped,
    retPct: Number(retPct.toFixed(2)),
    passed: state !== "RISK_OFF",
  };
}

export async function computeVes1SignalHash(payload) {
  const canonical = JSON.stringify(payload);
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`VES1|${canonical}`));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function computeSupportResistance(candles) {
  if (!Array.isArray(candles) || !candles.length) {
    return { support: 0, resistance: 0 };
  }
  const recent = candles.slice(-40);
  const lastClose = recent[recent.length - 1].close;
  const swingLows = [];
  const swingHighs = [];
  for (let i = 1; i < recent.length - 1; i++) {
    if (recent[i].low <= recent[i - 1].low && recent[i].low <= recent[i + 1].low) {
      swingLows.push(recent[i].low);
    }
    if (recent[i].high >= recent[i - 1].high && recent[i].high >= recent[i + 1].high) {
      swingHighs.push(recent[i].high);
    }
  }
  const belowLows = swingLows.filter((v) => v <= lastClose);
  const aboveHighs = swingHighs.filter((v) => v >= lastClose);
  const support = belowLows.length
    ? Math.max(...belowLows.slice(-3))
    : Math.min(...recent.map((c) => c.low));
  const resistance = aboveHighs.length
    ? Math.min(...aboveHighs.slice(-3))
    : Math.max(...recent.map((c) => c.high));
  return {
    support: Number(support.toFixed(4)),
    resistance: Number(resistance.toFixed(4)),
  };
}

export function computeRsi(closes, period = 14) {
  if (closes.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = (gains / period) / (losses / period);
  return 100 - 100 / (1 + rs);
}

export function computeAtr(candles, period = 14) {
  // candles: [{ low, high, open, close }] oldest -> newest
  if (candles.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const prevClose = candles[i - 1].close;
    const tr = Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
    trs.push(tr);
  }
  const slice = trs.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

export function roundToIncrement(value, incrementStr) {
  const inc = Number(incrementStr);
  if (!Number.isFinite(inc) || inc <= 0) return String(value);
  const decimals = (String(incrementStr).split(".")[1] || "").length;
  const rounded = Math.floor(value / inc) * inc;
  return rounded.toFixed(decimals);
}

export function evaluateTrendAndDecision({
  pair,
  candles,
  trancheUsd = 50,
  feePct = ROUND_TRIP_FEE_PCT,
  baseIncrement = "0.00000001",
  quoteIncrement = "0.01",
  btcRegime = null,
}) {
  if (!Array.isArray(candles) || candles.length < 25) {
    return { pair, decision: "HOLD", reason: "insufficient_candles", strategiesTriggered: [], btcRegime: btcRegime || { state: "CHOP", passed: true } };
  }
  const closes = candles.map((c) => c.close);
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  const price = last.close;
  const ema9 = computeEma(closes.slice(-30), 9);
  const ema21 = computeEma(closes.slice(-45), 21);
  const rsi14 = computeRsi(closes, 14);
  const rsiPrev = computeRsi(closes.slice(0, -1), 14);
  const rsiPrev2 = computeRsi(closes.slice(0, -2), 14);
  const atr14 = computeAtr(candles, 14);
  const atrPct = price > 0 ? (atr14 / price) * 100 : 0;

  const regime = btcRegime || evaluateBtcRegimeFromCandles(candles);
  const trend = ema9 > ema21 ? "BULLISH" : ema9 < ema21 ? "BEARISH" : "FLAT";
  const grossTargetPct = Math.max(2.5, Math.min(12.0, atrPct * 3.5));
  const stopLossPct = Math.max(1.2, Math.min(4.5, atrPct * 1.5));
  const netEdgePct = grossTargetPct - feePct;

  // Sovereign 3-Strategy Engine: BTC_REGIME_FILTER, SQUEEZE_BREAKOUT, MTF_PULLBACK
  const strategiesTriggered = [];
  if (regime.passed) strategiesTriggered.push("BTC_REGIME_FILTER");

  const bb = computeBollingerBands(closes, 20, 2);
  const bbNow = bb[bb.length - 1];
  const widths = bb.map((b) => b.width).sort((a, b) => a - b);
  const p30 = widths[Math.floor(widths.length * 0.3)] || 0;
  const recentWidths = bb.slice(-5, -1).map((b) => b.width);
  const squeezed = recentWidths.length > 0 && Math.min(...recentWidths) <= p30;
  const donchianHigh20 = Math.max(...candles.slice(-21, -1).map((c) => c.high));
  const volAvg20 = candles.slice(-21, -1).reduce((a, c) => a + c.volume, 0) / Math.max(1, candles.slice(-21, -1).length);
  const rvol = volAvg20 > 0 ? last.volume / volAvg20 : 0;
  const barRange = last.high - last.low;
  const closePos = barRange > 0 ? (last.close - last.low) / barRange : 0.5;
  const barRangePct = last.close > 0 ? barRange / last.close : 0;

  const rvolReq = regime.state === "CHOP" ? 2.2 : 1.8;
  const isSqueezeBreakout =
    regime.passed &&
    squeezed &&
    last.close > donchianHigh20 &&
    Boolean(bbNow && last.close > bbNow.upper) &&
    rvol >= rvolReq &&
    closePos >= 0.65 &&
    barRangePct <= 0.045;
  if (isSqueezeBreakout) strategiesTriggered.push("SQUEEZE_BREAKOUT");

  const vwap = computeVwap(candles, 48);
  const hadDip =
    (rsiPrev <= 38 || rsiPrev2 <= 38) &&
    vwap !== null &&
    (prev.low <= vwap * 1.002 || last.low <= vwap * 1.002);
  const body = Math.abs(last.close - last.open);
  const lowerWick = Math.min(last.open, last.close) - last.low;
  const bullishReversal =
    last.close > last.open &&
    (last.close > prev.high || (lowerWick >= 1.5 * body && closePos >= 0.6));
  const isMtfPullback =
    regime.state === "RISK_ON" &&
    hadDip &&
    bullishReversal &&
    rsi14 > rsiPrev &&
    rvol >= 1.1;
  if (isMtfPullback) strategiesTriggered.push("MTF_PULLBACK");

  const reasons = [];
  if (!regime.passed) reasons.push(`btc_regime=${regime.state}`);
  if (trend !== "BULLISH") reasons.push(`trend=${trend}`);
  if (rsi14 < 40 || rsi14 > 68) reasons.push(`rsi14=${rsi14.toFixed(1)}_out_of_band(40-68)`);
  if (netEdgePct < 1.5) reasons.push(`net_edge=${netEdgePct.toFixed(2)}%_below_1.5%`);

  const strategyBuy = (isSqueezeBreakout || isMtfPullback) && netEdgePct >= 1.5;
  const decision = reasons.length === 0 || strategyBuy ? "BUY" : "HOLD";
  const limitPrice = roundToIncrement(price * 0.999, quoteIncrement);
  const baseSize = roundToIncrement(trancheUsd / Number(limitPrice || price), baseIncrement);
  const takeProfit = roundToIncrement(price * (1 + grossTargetPct / 100), quoteIncrement);
  const stopLoss = roundToIncrement(price * (1 - stopLossPct / 100), quoteIncrement);

  return {
    pair,
    price,
    trend,
    ema9: Number(ema9.toFixed(4)),
    ema21: Number(ema21.toFixed(4)),
    rsi14: Number(rsi14.toFixed(2)),
    atr14: Number(atr14.toFixed(4)),
    atrPct: Number(atrPct.toFixed(2)),
    rvol: Number(rvol.toFixed(2)),
    squeezed,
    btcRegime: regime,
    strategiesTriggered,
    grossTargetPct: Number(grossTargetPct.toFixed(2)),
    netEdgeAfterFeesPct: Number(netEdgePct.toFixed(2)),
    decision,
    reasons: reasons.length ? reasons : ["bullish_ema_cross", "healthy_rsi", "clears_fee_hurdle"],
    orderPlan: {
      side: decision === "BUY" ? "BUY" : "NONE",
      type: "LIMIT_POST_ONLY",
      trancheUsd,
      limitPrice,
      baseSize,
      takeProfit,
      stopLoss,
      baseIncrement,
      quoteIncrement,
    },
  };
}

export async function analyzeLivePair(pair, { trancheUsd = 50, granularity = 900, fetchImpl = (...a) => globalThis.fetch(...a) } = {}) {
  const headers = { "User-Agent": "aegentix-market-analyzer/1.0", Accept: "application/json" };
  const [candlesRes, productRes] = await Promise.all([
    fetchImpl(`https://api.exchange.coinbase.com/products/${encodeURIComponent(pair)}/candles?granularity=${granularity}`, { headers }),
    fetchImpl(`https://api.exchange.coinbase.com/products/${encodeURIComponent(pair)}`, { headers }),
  ]);

  if (!candlesRes.ok) {
    return { pair, decision: "HOLD", error: `coinbase_candles_http_${candlesRes.status}` };
  }
  const raw = await candlesRes.json();
  // Coinbase returns [time, low, high, open, close, volume] newest-first -> reverse to oldest-first
  const candles = (Array.isArray(raw) ? raw : [])
    .slice(0, 60)
    .reverse()
    .map((r) => ({ time: r[0], low: Number(r[1]), high: Number(r[2]), open: Number(r[3]), close: Number(r[4]), volume: Number(r[5]) }));

  let baseIncrement = "0.00000001";
  let quoteIncrement = "0.01";
  if (productRes.ok) {
    const prod = await productRes.json();
    if (prod.base_increment) baseIncrement = prod.base_increment;
    if (prod.quote_increment) quoteIncrement = prod.quote_increment;
  }

  const analysis = evaluateTrendAndDecision({ pair, candles, trancheUsd, baseIncrement, quoteIncrement });
  analysis.ves1SignalHash = await computeVes1SignalHash({
    pair: analysis.pair,
    price: analysis.price,
    trend: analysis.trend,
    decision: analysis.decision,
    btcRegime: analysis.btcRegime?.state,
    strategiesTriggered: analysis.strategiesTriggered,
    orderPlan: analysis.orderPlan,
  });
  return analysis;
}

export async function analyzeChartData(
  pair,
  { granularity = 900, trancheUsd = 50, fetchImpl = (...a) => globalThis.fetch(...a) } = {}
) {
  const headers = { "User-Agent": "aegentix-market-analyzer/1.0", Accept: "application/json" };
  const [candlesRes, productRes] = await Promise.all([
    fetchImpl(
      `https://api.exchange.coinbase.com/products/${encodeURIComponent(pair)}/candles?granularity=${granularity}`,
      { headers }
    ),
    fetchImpl(`https://api.exchange.coinbase.com/products/${encodeURIComponent(pair)}`, { headers }),
  ]);

  if (!candlesRes.ok) {
    return { ok: false, pair, granularity, error: `coinbase_candles_http_${candlesRes.status}` };
  }
  const raw = await candlesRes.json();
  // Coinbase returns [time, low, high, open, close, volume] newest-first -> reverse to oldest-first
  const candles = (Array.isArray(raw) ? raw : [])
    .slice(0, 80)
    .reverse()
    .map((r) => ({
      time: r[0],
      low: Number(r[1]),
      high: Number(r[2]),
      open: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
    }));

  let baseIncrement = "0.00000001";
  let quoteIncrement = "0.01";
  if (productRes.ok) {
    const prod = await productRes.json();
    if (prod.base_increment) baseIncrement = prod.base_increment;
    if (prod.quote_increment) quoteIncrement = prod.quote_increment;
  }

  const closes = candles.map((c) => c.close);
  const ema9Series = computeEmaSeries(closes, 9);
  const ema21Series = computeEmaSeries(closes, 21);
  const { support, resistance } = computeSupportResistance(candles);
  const analysis = evaluateTrendAndDecision({ pair, candles, trancheUsd, baseIncrement, quoteIncrement });
  analysis.ves1SignalHash = await computeVes1SignalHash({
    pair: analysis.pair,
    price: analysis.price,
    trend: analysis.trend,
    decision: analysis.decision,
    btcRegime: analysis.btcRegime?.state,
    strategiesTriggered: analysis.strategiesTriggered,
    orderPlan: analysis.orderPlan,
  });

  return {
    ok: true,
    pair,
    granularity,
    candles,
    ema9Series,
    ema21Series,
    support,
    resistance,
    analysis,
  };
}
