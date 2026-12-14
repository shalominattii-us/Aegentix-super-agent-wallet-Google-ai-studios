import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateTrendAndDecision, roundToIncrement } from "../live-market-analyzer.mjs";

describe("LiveMarketAnalyzer", () => {
  it("rounds prices and sizes to exact Coinbase increments", () => {
    assert.equal(roundToIncrement(61.8199, "0.01"), "61.81");
    assert.equal(roundToIncrement(0.06218999, "0.0001"), "0.0621");
  });

  it("signals BUY on bullish trend with healthy RSI and sufficient volatility to clear fees", () => {
    const candles = [];
    let p = 100;
    for (let i = 0; i < 40; i++) {
      // steady uptrend with small pullbacks so RSI stays in 55-65 and ATR clears fee hurdle
      p += i % 3 === 0 ? -0.6 : 1.1;
      candles.push({ open: p - 0.5, high: p + 2.0, low: p - 1.5, close: p });
    }
    const res = evaluateTrendAndDecision({ pair: "SOL-USD", candles, trancheUsd: 50, baseIncrement: "0.001", quoteIncrement: "0.01" });
    assert.equal(res.trend, "BULLISH");
    assert.equal(res.decision, "BUY");
    assert.ok(res.netEdgeAfterFeesPct >= 1.5);
    assert.equal(res.orderPlan.side, "BUY");
  });

  it("signals HOLD on bearish downtrend", () => {
    const candles = [];
    let p = 200;
    for (let i = 0; i < 40; i++) {
      p -= 1.2;
      candles.push({ open: p + 0.5, high: p + 1.0, low: p - 1.0, close: p });
    }
    const res = evaluateTrendAndDecision({ pair: "ETH-USD", candles });
    assert.equal(res.trend, "BEARISH");
    assert.equal(res.decision, "HOLD");
  });
});
