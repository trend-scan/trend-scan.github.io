// Market Board computation engine
// Uses the same exchange candle data as the Trend Strength Screener

import { fetchCandles, preloadExchange } from '../scanner/exchanges';
import { fetchAllTickers as fetchHyperliquidTickers } from '../scanner/sources/hyperliquid';
import { fetchWithTimeout } from '../scanner/fetchWithTimeout';
import { CRYPTO_UNIVERSE, BENCHMARKS, ROTATION_PAIRS } from './cryptoUniverse';
import { annualizeFunding8h, toPer8h } from './funding';

const TIMEFRAME = '1D';

// ── MA Calculations ──────────────────────────────────────────────────────────

function sma(arr, period) {
  if (!arr || arr.length < period) return null;
  const slice = arr.slice(-period);
  return slice.reduce((s, v) => s + v, 0) / period;
}

// Exported (2026-09-29) for watchlistEngine.js — the Watchlist tab computes
// the same per-asset metrics from live candles so its columns are identical
// in meaning to the Crypto tab's all-assets table.
export function computeMetrics(candles) {
  if (!candles || candles.length < 5) return null;

  // Sanitize: filter out candles with null/zero/NaN prices that would cause
  // division-by-zero or Infinity in return calculations. Yahoo Finance
  // sometimes returns close=0 for illiquid crypto symbols on holidays.
  const cleanCandles = candles.filter(c =>
    c.close != null && c.close > 0 && !isNaN(c.close) &&
    c.high != null && c.high > 0 &&
    c.low != null && c.low > 0
  );
  if (cleanCandles.length < 5) return null;

  // Detect price-scale discontinuities (e.g. mixed basket vs per-token prices
  // from Binance 1000x/1000000x prefix mismatches). A real crypto price move
  // can be extreme (meme coins pump 100x, rug pulls drop 99%), so we only
  // reject truly impossible ratios: >10000x gain or >99.99% drop in one day.
  // This still catches the 1000x/1000000x prefix bugs (ratio = 1000 or 1000000)
  // while allowing real crypto volatility.
  const closes = cleanCandles.map(c => c.close);
  for (let i = 1; i < closes.length; i++) {
    if (closes[i-1] > 0 && closes[i] > 0) {
      const ratio = closes[i] / closes[i-1];
      if (ratio > 10000 || ratio < 0.0001) {
        console.warn(`[boardEngine] Price-scale discontinuity detected: close[${i-1}]=${closes[i-1]} → close[${i}]=${closes[i]} (ratio=${ratio.toFixed(2)}x). Rejecting candle set.`);
        return null;
      }
    }
  }

  const highs   = cleanCandles.map(c => c.high);
  const lows    = cleanCandles.map(c => c.low);
  const vols    = cleanCandles.map(c => c.vol);
  const n = closes.length;

  const price = closes[n - 1];

  const ma20  = sma(closes, 20);
  const ma50  = sma(closes, 50);
  const ma200 = sma(closes, 200);

  const ret1d  = n >= 2  ? (closes[n-1] / closes[n-2]  - 1) : null;
  const ret5d  = n >= 6  ? (closes[n-1] / closes[n-6]  - 1) : null;
  const ret20d = n >= 21 ? (closes[n-1] / closes[n-21] - 1) : null;
  const ret60d = n >= 61 ? (closes[n-1] / closes[n-61] - 1) : null;

  const above20  = ma20  != null ? (price > ma20  ? 1 : 0) : null;
  const above50  = ma50  != null ? (price > ma50  ? 1 : 0) : null;
  const above200 = ma200 != null ? (price > ma200 ? 1 : 0) : null;

  // 14-period ATR (Wilder)
  const trueRanges = [];
  for (let i = 1; i < candles.length; i++) {
    const tr = Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i-1]),
      Math.abs(lows[i]  - closes[i-1])
    );
    trueRanges.push(tr);
  }
  let atr14 = null;
  if (trueRanges.length >= 14) {
    atr14 = trueRanges.slice(0, 14).reduce((s, v) => s + v, 0) / 14;
    const alpha = 1 / 14;
    for (let i = 14; i < trueRanges.length; i++) {
      atr14 = trueRanges[i] * alpha + atr14 * (1 - alpha);
    }
  }

  const atrExt50ma = (ma50 != null && atr14 != null && atr14 > 0) ? (price - ma50) / atr14 : null;

  // Average Daily Range % — multi-window (5, 14, 20 days) + ADR used today
  // Distinct from atr14 above: this is unsmoothed and gap-agnostic (pure high/low),
  // which is what makes it comparable across assets the way a raw ATR value isn't.
  const dailyRangePct = candles.map(c => c.low > 0 ? (c.high / c.low - 1) * 100 : 0);
  const dailyRangeAbs = candles.map(c => c.high - c.low);

  const adrPct5  = dailyRangePct.length >= 5  ? dailyRangePct.slice(-5).reduce((a,b)=>a+b,0) / Math.min(5, dailyRangePct.length) : null;
  const adrPct14 = dailyRangePct.length >= 14 ? dailyRangePct.slice(-14).reduce((a,b)=>a+b,0) / Math.min(14, dailyRangePct.length) : null;
  const adrPct20 = dailyRangePct.length >= 10 ? dailyRangePct.slice(-20).reduce((a,b)=>a+b,0) / Math.min(20, dailyRangePct.length) : null;
  const adrPct = adrPct20; // backward compat alias

  // ADR used today: today's range / trailing 20D ADR$ (using yesterday's ADR)
  // Crypto trades 24/7 — "today" = last 24h candle. 150% = stretched, 30% = room left.
  let adrUsedPct = null;
  if (n >= 21 && dailyRangeAbs.length >= 21) {
    const priorAdrAbs20 = dailyRangeAbs.slice(0, -1).slice(-20).reduce((a,b)=>a+b,0) / 20;
    if (priorAdrAbs20 > 0) {
      adrUsedPct = (dailyRangeAbs[n - 1] / priorAdrAbs20) * 100;
    }
  }

  // Trend Tenure — consecutive days closing above the 50MA, counting back from today.
  // Needs a real rolling 50MA at every prior day, not just today's — built with a
  // sliding-window sum so it stays O(n) rather than recomputing each day's average from scratch.
  let trendTenure = null;
  if (closes.length >= 51) {
    const ma50Series = [];
    let sum = closes.slice(0, 50).reduce((a, b) => a + b, 0);
    ma50Series[49] = sum / 50;
    for (let i = 50; i < closes.length; i++) {
      sum += closes[i] - closes[i - 50];
      ma50Series[i] = sum / 50;
    }
    trendTenure = 0;
    for (let i = closes.length - 1; i >= 49; i--) {
      if (closes[i] > ma50Series[i]) trendTenure++;
      else break;
    }
  }

  const volMa20 = sma(vols, 20);
  const volRatio = (volMa20 && volMa20 > 0) ? vols[n-1] / volMa20 : null;

  // Rolling 20-day high
  const high20d = Math.max(...highs.slice(-20));
  const newHigh20d = highs[n-1] >= high20d ? 1 : 0;

  // 52-week new high
  const high52w = Math.max(...highs.slice(-252));
  const newHigh52w = highs[n-1] >= high52w ? 1 : 0;

  // Absolute momentum
  const momData = {
    abs1w:  closes.length >= 5   ? (closes[n-1] / Math.min(...closes.slice(-5))   - 1) * 100 : null,
    abs1m:  closes.length >= 21  ? (closes[n-1] / Math.min(...closes.slice(-21))  - 1) * 100 : null,
    abs3m:  closes.length >= 63  ? (closes[n-1] / Math.min(...closes.slice(-63))  - 1) * 100 : null,
    abs6m:  closes.length >= 126 ? (closes[n-1] / Math.min(...closes.slice(-126)) - 1) * 100 : null,
    rel1w:  closes.length >= 5   ? (closes[n-1] / (closes.slice(-5).reduce((a,b)=>a+b,0)/5)   - 1) * 100 : null,
    rel1m:  closes.length >= 21  ? (closes[n-1] / (closes.slice(-21).reduce((a,b)=>a+b,0)/21)  - 1) * 100 : null,
    rel3m:  closes.length >= 63  ? (closes[n-1] / (closes.slice(-63).reduce((a,b)=>a+b,0)/63)  - 1) * 100 : null,
    rel6m:  closes.length >= 126 ? (closes[n-1] / (closes.slice(-126).reduce((a,b)=>a+b,0)/126) - 1) * 100 : null,
  };

  // Average dollar volume
  const dollarVols = candles.slice(-20).map(c => c.close * c.vol);
  const avgDollarVol20d = dollarVols.reduce((a,b)=>a+b,0) / dollarVols.length;

  // RSI(14) — Wilder's smoothing method
  let rsi14 = null;
  if (closes.length >= 15) {
    let gains = 0, losses = 0;
    for (let i = 1; i <= 14; i++) {
      const diff = closes[i] - closes[i - 1];
      if (diff >= 0) gains += diff; else losses -= diff;
    }
    let avgGain = gains / 14;
    let avgLoss = losses / 14;
    for (let i = 15; i < closes.length; i++) {
      const diff = closes[i] - closes[i - 1];
      const gain = diff >= 0 ? diff : 0;
      const loss = diff < 0 ? -diff : 0;
      avgGain = (avgGain * 13 + gain) / 14;
      avgLoss = (avgLoss * 13 + loss) / 14;
    }
    rsi14 = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
  }

  const distMa20  = ma20  != null ? (price / ma20  - 1) * 100 : null;
  const distMa50  = ma50  != null ? (price / ma50  - 1) * 100 : null;
  const distMa200 = ma200 != null ? (price / ma200 - 1) * 100 : null;

  const sparkline = closes.slice(-30);

  return {
    price, ma20, ma50, ma200,
    ret1d, ret5d, ret20d, ret60d,
    above20, above50, above200,
    atr14, atrExt50ma, volRatio,
    rsi14,
    adrPct, adrPct5, adrPct14, adrPct20, adrUsedPct,
    trendTenure,
    newHigh20d, newHigh52w, distMa20, distMa50, distMa200,
    sparkline,
    ...momData,
    avgDollarVol20d,
  };
}

// ── Theme Scoring ────────────────────────────────────────────────────────────

function scaleTo100(v, low, high) {
  return Math.max(0, Math.min(100, ((v - low) / (high - low)) * 100));
}

function scoreTheme(metrics, themeName) {
  const valid = metrics.filter(m => m != null && m.above20 != null && m.above50 != null);
  if (valid.length < 2) return null;

  const pctAbove20    = valid.reduce((s, m) => s + (m.above20   ?? 0), 0) / valid.length * 100;
  const pctAbove50    = valid.reduce((s, m) => s + (m.above50   ?? 0), 0) / valid.length * 100;
  const pctAbove200   = valid.reduce((s, m) => s + (m.above200  ?? 0), 0) / valid.length * 100;
  const pctNewHigh20  = valid.reduce((s, m) => s + (m.newHigh20d ?? 0), 0) / valid.length * 100;
  const pctNewHigh52  = valid.reduce((s, m) => s + (m.newHigh52w ?? 0), 0) / valid.length * 100;
  const avgRet20      = valid.reduce((s, m) => s + (m.ret20d    ?? 0), 0) / valid.length;
  const avgRet5       = valid.reduce((s, m) => s + (m.ret5d     ?? 0), 0) / valid.length;
  const avgAtrExt     = valid.reduce((s, m) => s + (m.atrExt50ma ?? 0), 0) / valid.length;

  const avg_rs_btc_20d = valid
    .filter(m => m.rs_btc_20d != null)
    .reduce((s, m) => s + m.rs_btc_20d, 0) / Math.max(valid.filter(m => m.rs_btc_20d != null).length, 1);

  // Crypto-specific momentum scale: wider than tradfi [-20%, +30%] vs [-10%, +15%]
  // Crypto moves 2-3x more than equities, so the scale must accommodate.
  const breadth    = (pctAbove20 + pctAbove50) / 2;
  const leadership = pctNewHigh20 * 0.6 + pctAbove200 * 0.4;
  const momentum   = scaleTo100(avgRet20, -0.20, 0.30);
  const rsComponent = Math.max(0, Math.min(100, 50 + avg_rs_btc_20d * 500));

  const score = Math.max(0, Math.min(100,
    0.30 * breadth + 0.25 * leadership + 0.30 * momentum + 0.15 * rsComponent
  ));

  return {
    score, pctAbove20, pctAbove50, pctAbove200,
    pctNewHigh: pctNewHigh20, pctNewHigh52w: pctNewHigh52,
    avgRet20, avgRet5d: avgRet5, avgAtrExt, memberCount: valid.length,
    avg_rs_btc_20d, breadth, leadership, momentum
  };
}

function themeStatus(score, delta, avgAtrExt) {
  if (score >= 75 && avgAtrExt > 6)           return 'STRONG / HOT';
  if (score >= 75)                             return 'DOMINANT';
  if (score >= 60 && delta > 2)               return 'EMERGING';
  if (score >= 60)                             return 'STRONG';
  if (score <= 35 && delta < -2)              return 'FADING';
  if (score <= 35)                            return 'WEAK';
  if (delta > 3)                              return 'IMPROVING';
  if (delta < -3)                             return 'DETERIORATING';
  return 'NEUTRAL';
}

// ── Compute Theme Score at Offset ─────────────────────────────────────────────

function computeThemeScoreAtOffset(rawResults, offset) {
  const snapshot = {};
  const btcResult = rawResults.find(r => r.asset.symbol === 'BTC');
  const btcRet20dPrior = btcResult?.candles
    ? (() => {
        const c = btcResult.candles.slice(0, -offset);
        const n = c.length;
        return n >= 21 ? (c[n-1].close / c[n-21].close - 1) : 0;
      })()
    : 0;

  for (const r of rawResults) {
    if (!r.candles || r.candles.length <= offset + 20) continue;
    const c = r.candles.slice(0, -offset);
    const closes = c.map(x => x.close);
    const n = closes.length;
    const ma20 = closes.slice(-20).reduce((a,b)=>a+b,0)/20;
    const ma50 = closes.length >= 50 ? closes.slice(-50).reduce((a,b)=>a+b,0)/50 : null;
    // Audit F-14-f-1 (2026-08-26): compute ma200 so we can build the
    // `leadership` component (pctAbove200 + pctNewHigh20) that the main
    // scoreTheme uses — previously the offset score omitted leadership
    // entirely, making scoreDelta apples-to-oranges.
    const ma200 = closes.length >= 200 ? closes.slice(-200).reduce((a,b)=>a+b,0)/200 : null;
    const price = closes[n-1];
    const ret20d = n >= 21 ? (closes[n-1]/closes[n-21] - 1) : null;
    // New 20-day high? (price equals the max of the trailing 20 closes)
    const last20 = closes.slice(-20);
    const max20 = last20.length > 0 ? Math.max(...last20) : null;
    const newHigh20d = (max20 != null && price >= max20) ? 1 : 0;
    snapshot[r.asset.symbol] = {
      theme: r.asset.theme,
      above_ma20: price > ma20 ? 1 : 0,
      above_ma50: ma50 != null ? (price > ma50 ? 1 : 0) : null,
      above_ma200: ma200 != null ? (price > ma200 ? 1 : 0) : null,
      new_high_20d: newHigh20d,
      ret20d,
      rs_btc_20d: ret20d != null ? ret20d - btcRet20dPrior : null,
    };
  }

  const themeGroups: Record<string, any[]> = {};
  for (const [sym, m] of Object.entries(snapshot) as [string, any][]) {
    if (!themeGroups[m.theme]) themeGroups[m.theme] = [];
    themeGroups[m.theme].push(m);
  }

  const scores = {};
  for (const [theme, members] of Object.entries(themeGroups)) {
    const valid = members.filter(m => m.above_ma20 != null);
    if (valid.length < 2) continue;
    const pctAbove20 = valid.reduce((s,m)=>s+(m.above_ma20??0),0)/valid.length*100;
    const pctAbove50 = valid.filter(m=>m.above_ma50!=null).reduce((s,m)=>s+(m.above_ma50??0),0)/Math.max(valid.filter(m=>m.above_ma50!=null).length,1)*100;
    // Audit F-14-f-1: leadership = newHigh20 (60%) + above200 (40%), same
    // formula as scoreTheme (line 224).
    const valid200 = valid.filter(m=>m.above_ma200!=null);
    const pctAbove200 = valid200.length > 0
      ? valid200.reduce((s,m)=>s+(m.above_ma200??0),0)/valid200.length*100
      : 0;
    const pctNewHigh20 = valid.reduce((s,m)=>s+(m.new_high_20d??0),0)/valid.length*100;
    const breadth = (pctAbove20 + pctAbove50) / 2;
    const leadership = pctNewHigh20 * 0.6 + pctAbove200 * 0.4;
    const avgRet20 = valid.reduce((s,m)=>s+(m.ret20d??0),0)/valid.length;
    // Audit F-14-f-2: use crypto momentum scale [-0.20, 0.30] to match
    // scoreTheme (line 225). Previously hardcoded tradfi scale [-0.10, 0.15]
    // which saturated crypto +25% moves to 100 in offset but ~78 in current
    // score — produced artificially-negative scoreDelta for big winners.
    const momentum = scaleTo100(avgRet20, -0.20, 0.30);
    const avgRsBtc = valid.reduce((s,m)=>s+(m.rs_btc_20d??0),0)/valid.length;
    const rsComponent = Math.max(0, Math.min(100, 50 + avgRsBtc * 500));
    // Audit F-14-f-1: 4-component weights now match scoreTheme (line 228-230):
    // 0.30*breadth + 0.25*leadership + 0.30*momentum + 0.15*rsComponent.
    // Previously 0.30*breadth + 0.20*momentum + 0.50*rsComponent (no
    // leadership, different weights, rs overweighted).
    const score = Math.max(0, Math.min(100,
      0.30 * breadth + 0.25 * leadership + 0.30 * momentum + 0.15 * rsComponent
    ));
    scores[theme] = Math.round(score * 10) / 10;
  }
  return scores;
}

// ── Build Theme Rotation ──────────────────────────────────────────────────────

function buildThemeRotation(rawResults, themes) {
  const lookback = 5;
  const priorScores = computeThemeScoreAtOffset(rawResults, lookback);

  const rows = themes
    .filter(t => priorScores[t.name] != null)
    .map(t => ({
      theme: t.name,
      scoreThen: priorScores[t.name],
      scoreNow: t.score,
      scoreDelta: t.score - priorScores[t.name],
      status: t.status,
    }))
    .filter(r => Math.abs(r.scoreDelta) > 0.3);

  const climbers = [...rows].sort((a,b) => b.scoreDelta - a.scoreDelta).slice(0, 5);
  const fallers  = [...rows].sort((a,b) => a.scoreDelta - b.scoreDelta).slice(0, 5);

  return { climbers, fallers, lookbackDays: lookback };
}

// ── Build Starting to Move ────────────────────────────────────────────────────

function computeAssetRsAtOffset(rawResults, offset) {
  const btcResult = rawResults.find(r => r.asset.symbol === 'BTC');
  const btcRet20dPrior = btcResult?.candles
    ? (() => {
        const c = btcResult.candles.slice(0, -offset);
        const n = c.length;
        return n >= 21 ? (c[n-1].close / c[n-21].close - 1) : 0;
      })()
    : 0;

  const snapshot = {};
  for (const r of rawResults) {
    if (!r.candles || r.candles.length <= offset + 20) continue;
    const c = r.candles.slice(0, -offset);
    const closes = c.map(x => x.close);
    const n = closes.length;
    const ret20d = n >= 21 ? (closes[n-1] / closes[n-21] - 1) : null;
    snapshot[r.asset.symbol] = ret20d != null ? ret20d - btcRet20dPrior : null;
  }
  return snapshot;
}

function buildStartingToMove(rawResults) {
  const priorRs = computeAssetRsAtOffset(rawResults, 20); // ~1 month back

  return rawResults
    .filter(r => r.metrics?.rs_btc_20d != null && priorRs[r.asset.symbol] != null)
    .map(r => ({
      symbol: r.asset.symbol,
      name: r.asset.name,
      theme: r.asset.theme,
      rsNow: r.metrics.rs_btc_20d,
      rsDelta: r.metrics.rs_btc_20d - priorRs[r.asset.symbol],
      distMa50: r.metrics.distMa50,
      ret20d: r.metrics.ret20d,
      volRatio: r.metrics.volRatio,
      adrPct: r.metrics.adrPct,
      trendTenure: r.metrics.trendTenure,
      price: r.metrics.price,
    }))
    // above the 50MA but not already stretched far past it — "inflecting, not extended"
    .filter(t => t.distMa50 != null && t.distMa50 > 0 && t.distMa50 < 15)
    .sort((a, b) => b.rsDelta - a.rsDelta)
    .slice(0, 20);
}

// ── Build Momentum Scan ──────────────────────────────────────────────────────

function buildMomentumScan(rawResults) {
  const eligible = rawResults.filter(r => r.metrics != null && r.metrics.avgDollarVol20d != null);

  function rankWindow(key, minCandles) {
    return eligible
      .filter(r => r.metrics[key] != null && r.candles?.length >= minCandles)
      .sort((a,b) => (b.metrics[key]??-999) - (a.metrics[key]??-999))
      .slice(0, 25)
      .map((r, i) => ({
        rank: i + 1,
        symbol: r.asset.symbol,
        name: r.asset.name,
        theme: r.asset.theme,
        subtheme: r.asset.subtheme,
        tier: r.asset.tier,
        price: r.metrics.price,
        avgDollarVol20d: r.metrics.avgDollarVol20d,
        abs1w: r.metrics.abs1w,
        abs1m: r.metrics.abs1m,
        abs3m: r.metrics.abs3m,
        abs6m: r.metrics.abs6m,
        rel1w: r.metrics.rel1w,
        rel1m: r.metrics.rel1m,
        rel3m: r.metrics.rel3m,
        rel6m: r.metrics.rel6m,
        ret1d: r.metrics.ret1d,
        distMa50: r.metrics.distMa50,
        atrExt50ma: r.metrics.atrExt50ma,
        volRatio: r.metrics.volRatio,
        above20: r.metrics.above20,
        above50: r.metrics.above50,
      }));
  }

  return {
    '1W': rankWindow('abs1w', 5),
    '1M': rankWindow('abs1m', 21),
    '3M': rankWindow('abs3m', 63),
    '6M': rankWindow('abs6m', 126),
  };
}

// ── Build Style Rotation ──────────────────────────────────────────────────────

function buildStyleRotation(rawResults) {
  const metricsMap = {};
  for (const r of rawResults) {
    if (r.metrics) metricsMap[r.asset.symbol] = r.metrics;
  }

  return ROTATION_PAIRS.map(p => {
    const am = metricsMap[p.a];
    const bm = metricsMap[p.b];
    const diff = (a, b) => (a != null && b != null) ? a - b : null;
    return {
      label: p.label,
      desc: p.desc,
      ret1d:  diff(am?.ret1d,  bm?.ret1d),
      ret5d:  diff(am?.ret5d,  bm?.ret5d),
      ret20d: diff(am?.ret20d, bm?.ret20d),
    };
  });
}

// ── Build Risk Pulse ─────────────────────────────────────────────────────────

function buildRiskPulse(rawResults) {
  const metricsMap = {};
  for (const r of rawResults) {
    if (r.metrics) metricsMap[r.asset.symbol] = r.metrics;
  }

  const pulse = [
    { label: 'ETH / BTC',  context: 'alt vs defensive',   a: 'ETH',  b: 'BTC'  },
    { label: 'DOGE / BTC', context: 'speculation signal',  a: 'DOGE', b: 'BTC'  },
    { label: 'BTC',        context: 'market anchor',       a: 'BTC',  b: null   },
    { label: 'SOL',        context: 'high-beta L1',        a: 'SOL',  b: null   },
    { label: 'LINK',       context: 'defensive infra',     a: 'LINK', b: null   },
  ];

  return pulse.map(p => {
    const am = metricsMap[p.a];
    const bm = p.b ? metricsMap[p.b] : null;
    const diff = (a, b) => (a != null && b != null) ? a - b : a ?? null;
    return {
      label: p.label,
      context: p.context,
      ret1d:  bm ? diff(am?.ret1d,  bm?.ret1d)  : am?.ret1d  ?? null,
      ret5d:  bm ? diff(am?.ret5d,  bm?.ret5d)  : am?.ret5d  ?? null,
      ret20d: bm ? diff(am?.ret20d, bm?.ret20d) : am?.ret20d ?? null,
      distMa50: am?.distMa50 ?? null,
    };
  });
}

// ── Build Theme Sector Rotation ───────────────────────────────────────────────

function buildThemeSectorRotation(themes) {
  return [...themes]
    .filter(t => t.avg_rs_btc_20d != null)
    .sort((a, b) => (b.avg_rs_btc_20d ?? -99) - (a.avg_rs_btc_20d ?? -99))
    .map(t => ({
      theme: t.name,
      rs_btc_20d: t.avg_rs_btc_20d,
      ret5d: t.avgRet5d,
      ret20d: t.avgRet20,
      score: t.score,
      status: t.status,
    }));
}

// ── Build Breadth Series ─────────────────────────────────────────────────────

function buildBreadthSeries(rawResults) {
  const themeMap = {};
  for (const r of rawResults) {
    if (!r.metrics) continue;
    const t = r.asset.theme;
    if (!themeMap[t]) themeMap[t] = { above20: 0, above50: 0, above200: 0, total: 0 };
    themeMap[t].total++;
    if (r.metrics.above20  === 1) themeMap[t].above20++;
    if (r.metrics.above50  === 1) themeMap[t].above50++;
    if (r.metrics.above200 === 1) themeMap[t].above200++;
  }

  const themeBreadth = (Object.entries(themeMap) as [string, { total: number; above20: number; above50: number; above200: number }][]).map(([name, d]) => ({
    name,
    pctAbove20:  d.total ? Math.round(d.above20  / d.total * 100) : 0,
    pctAbove50:  d.total ? Math.round(d.above50  / d.total * 100) : 0,
    pctAbove200: d.total ? Math.round(d.above200 / d.total * 100) : 0,
    total: d.total,
  }));

  const btcResult = rawResults.find(r => r.asset.symbol === 'BTC');
  const dates = btcResult?.candles
    ?.slice(-30)
    .map(c => {
      const d = new Date(c.ts);
      return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    }) ?? [];

  const btcResult2 = rawResults.find(r => r.asset.symbol === 'BTC');
  const days = btcResult2?.metrics?.sparkline?.length ?? 30;

  const dailySeries = [];
  for (let i = 0; i < days; i++) {
    let advancers = 0, decliners = 0, total = 0;
    for (const r of rawResults) {
      if (!r.metrics?.sparkline || r.metrics.sparkline.length < days) continue;
      total++;
      const sl = r.metrics.sparkline;
      const todayClose = sl[i];
      const prevClose  = i > 0 ? sl[i-1] : null;
      if (prevClose != null) {
        if (todayClose > prevClose) advancers++;
        else if (todayClose < prevClose) decliners++;
      }
    }
    dailySeries.push({ day: i - days + 1, advancers, decliners, adDiff: advancers - decliners, total });
  }

  const newHigh20dSeries = [];
  for (let i = 0; i < days; i++) {
    let nhCount = 0;
    for (const r of rawResults) {
      if (!r.metrics?.sparkline || r.metrics.sparkline.length < days) continue;
      const sl = r.metrics.sparkline;
      const window = sl.slice(Math.max(0, i - 19), i + 1);
      if (sl[i] >= Math.max(...window)) nhCount++;
    }
    newHigh20dSeries.push(nhCount);
  }

  return { themeBreadth, dailySeries, dates, newHigh20dSeries };
}

// ── Build Regime Label ────────────────────────────────────────────────────────

function buildRegimeLabel(regime) {
  const pct50  = regime.pctAbove50  ?? 0;
  const pct200 = regime.pctAbove200 ?? 0;

  if (pct50 >= 60 && pct200 >= 55) return { label: 'RISK-ON',        color: 'green'  };
  if (pct50 >= 50)                  return { label: 'RISK-ON/NARROW', color: 'blue'   };
  if (pct50 <= 35)                  return { label: 'RISK-OFF',       color: 'red'    };
  return                                   { label: 'MIXED',          color: 'neutral' };
}

// ── Main Engine ──────────────────────────────────────────────────────────────

async function fetchWithPool(tasks, concurrency = 8) {
  const results = new Array(tasks.length);
  let idx = 0;
  async function worker() {
    while (idx < tasks.length) {
      const i = idx++;
      try {
        results[i] = await tasks[i]();
      } catch (e) {
        // Catch any error so the worker stays alive. The task itself
        // has its own try/catch and should always return an object,
        // but this is a safety net for unexpected errors.
        results[i] = { asset: { symbol: 'UNKNOWN' }, metrics: null, candles: null };
        console.warn('[fetchWithPool] task threw:', e.message);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

// ── Traditional Market Analysis ──────────────────────────────────────────────
// Fetch and compute metrics for traditional market assets (ETFs, stocks via xStocks)

function computeTradMetrics(candles) {
  if (!candles || candles.length < 20) return null;
  const closes = candles.map(c => c.close);
  const highs  = candles.map(c => c.high);
  const lows   = candles.map(c => c.low);
  const vols   = candles.map(c => c.vol);
  const n = closes.length;

  const price = closes[n - 1];
  const ma20  = sma(closes, 20);
  const ma50  = sma(closes, 50);
  const ma200 = sma(closes, 200);

  const ret1d  = n >= 2  ? (closes[n-1] / closes[n-2]  - 1) : null;
  const ret5d  = n >= 6  ? (closes[n-1] / closes[n-6]  - 1) : null;
  const ret20d = n >= 21 ? (closes[n-1] / closes[n-21] - 1) : null;
  const ret60d = n >= 61 ? (closes[n-1] / closes[n-61] - 1) : null;

  const above20  = ma20  != null ? (price > ma20  ? 1 : 0) : null;
  const above50  = ma50  != null ? (price > ma50  ? 1 : 0) : null;
  const above200 = ma200 != null ? (price > ma200 ? 1 : 0) : null;

  // ATR
  const trueRanges = [];
  for (let i = 1; i < candles.length; i++) {
    const tr = Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i-1]), Math.abs(lows[i] - closes[i-1]));
    trueRanges.push(tr);
  }
  let atr14 = null;
  if (trueRanges.length >= 14) {
    atr14 = trueRanges.slice(0, 14).reduce((s, v) => s + v, 0) / 14;
    const alpha = 1 / 14;
    for (let i = 14; i < trueRanges.length; i++) {
      atr14 = trueRanges[i] * alpha + atr14 * (1 - alpha);
    }
  }

  const atrExt50ma = (ma50 != null && atr14 != null && atr14 > 0) ? (price - ma50) / atr14 : null;

  const volMa20 = sma(vols, 20);
  const volRatio = (volMa20 && volMa20 > 0) ? vols[n-1] / volMa20 : null;

  const distMa20  = ma20  != null ? (price / ma20  - 1) * 100 : null;
  const distMa50  = ma50  != null ? (price / ma50  - 1) * 100 : null;
  const distMa200 = ma200 != null ? (price / ma200 - 1) * 100 : null;

  const sparkline = closes.slice(-30);

  return {
    price, ma20, ma50, ma200,
    ret1d, ret5d, ret20d, ret60d,
    above20, above50, above200,
    atr14, atrExt50ma, volRatio,
    distMa20, distMa50, distMa200,
    sparkline,
  };
}

// ── Quick View: 5 market summary metrics ─────────────────────────────────────

function buildQuickView(rawResults, hlTickers) {
  const valid = rawResults.filter(r => r.metrics != null && r.candles);

  // 1. STRONGEST RIGHT NOW: composite score of ret20d, rs_btc_20d, trend alignment
  //    Score = ret20d (40%) + rs_btc_20d*100 (30%) + trend score (30%)
  //    Trend score: above20(1) + above50(2) + above200(3) + newHigh20d(2) = 0-8
  const strongest = valid.map(r => {
    const m = r.metrics;
    const trendScore = (m.above20 === 1 ? 1 : 0) + (m.above50 === 1 ? 2 : 0) +
                       (m.above200 === 1 ? 3 : 0) + (m.newHigh20d === 1 ? 2 : 0);
    const composite = (m.ret20d ?? 0) * 0.4 + (m.rs_btc_20d ?? 0) * 100 * 0.3 + trendScore * 5 * 0.3;
    return {
      symbol: r.asset.symbol, name: r.asset.name, theme: r.asset.theme,
      ret20d: m.ret20d, rs_btc_20d: m.rs_btc_20d, trendScore,
      composite, price: m.price, distMa50: m.distMa50,
    };
  }).sort((a, b) => b.composite - a.composite).slice(0, 5);

  // 2. PICKING UP SPEED: ret1w > ret20d/4 (recent acceleration vs month)
  //    Filter: ret1w > 0 and ret1w > ret20d * 0.25 (doing better recently)
  //    Sort by: ret1w - (ret20d / 4) = acceleration magnitude
  const pickingUp = valid.map(r => {
    const m = r.metrics;
    const ret1w = m.ret5d ?? 0;  // 5D as proxy for 1W
    const ret20d = m.ret20d ?? 0;
    const acceleration = ret1w - (ret20d / 4);
    return {
      symbol: r.asset.symbol, name: r.asset.name, theme: r.asset.theme,
      ret1w, ret20d, acceleration, price: m.price,
    };
  }).filter(t => t.ret1w > 0 && t.acceleration > 0)
    .sort((a, b) => b.acceleration - a.acceleration).slice(0, 5);

  // 3. CROWDED LONGS: high funding rate + rising OI + price climbing
  //    Uses Hyperliquid funding + OI data when available
  const hlMap = hlTickers instanceof Map ? hlTickers : null;
  const crowded = valid.map(r => {
    const m = r.metrics;
    const hl = hlMap?.get(r.asset.symbol);
    const funding = hl?.fundingRate ?? null;
    const oi = hl?.openInterestUsd ?? null;
    // Crowding score: high funding (annualized) + price above MAs + positive ret5d
    // Funding rates are stored PER 8H (normalized at ingestion — issue #15;
    // Hyperliquid's hourly rate is converted ×8 in sources/hyperliquid.js);
    // annualize per-8h: *3*365.
    const fundingAnn = annualizeFunding8h(funding);
    const crowding = (fundingAnn != null ? fundingAnn : 0) +
                     (m.above20 === 1 ? 5 : 0) + (m.above50 === 1 ? 5 : 0) +
                     ((m.ret5d ?? 0) > 0 ? 5 : 0);
    return {
      symbol: r.asset.symbol, name: r.asset.name, theme: r.asset.theme,
      funding, fundingAnn, openInterest: oi,
      ret5d: m.ret5d, price: m.price, crowding,
    };
  }).filter(t => t.funding != null && t.funding > 0.00005 && t.crowding > 10)
    .sort((a, b) => b.crowding - a.crowding).slice(0, 5);

  // 4. WASHED OUT: worst 60D returns — the rebound zone
  const washedOut = valid.map(r => {
    const m = r.metrics;
    return {
      symbol: r.asset.symbol, name: r.asset.name, theme: r.asset.theme,
      ret60d: m.ret60d, ret20d: m.ret20d, price: m.price,
      distMa50: m.distMa50, distMa200: m.distMa200,
    };
  }).filter(t => t.ret60d != null && t.ret60d < -0.15)  // down >15% in 2 months
    .sort((a, b) => a.ret60d - b.ret60d).slice(0, 5);

  // 5. YESTERDAY'S BIG MOVES: largest |ret1d| — drift candidates
  const bigMoves = valid.map(r => {
    const m = r.metrics;
    return {
      symbol: r.asset.symbol, name: r.asset.name, theme: r.asset.theme,
      ret1d: m.ret1d, price: m.price, volRatio: m.volRatio,
      direction: m.ret1d > 0 ? 'up' : 'down',
    };
  }).filter(t => t.ret1d != null && Math.abs(t.ret1d) > 0.03)  // >3% move
    .sort((a, b) => Math.abs(b.ret1d) - Math.abs(a.ret1d)).slice(0, 5);

  return { strongest, pickingUp, crowded, washedOut, bigMoves };
}

function buildExtremeOI(rawResults, hlTickers, snapshotMarketCaps) {
  // EXTREME OI: assets with highest OI/MC ratio — crowded positioning relative
  // to market cap. Uses Hyperliquid OI (USD) divided by market cap from snapshot.
  //
  // Always returns top 5 by oiRatio (even if some have null OI — they sort to
  // bottom with ratio=0). This ensures the card always has 5 entries.
  const hlMap = hlTickers instanceof Map ? hlTickers : null;
  const mcMap = snapshotMarketCaps || {};
  const items = rawResults.filter(r => r.metrics != null).map(r => {
    const hl = hlMap?.get(r.asset.symbol);
    const oiUsd = hl?.openInterestUsd ?? null;
    const oiCoin = hl?.openInterest ?? null;
    const mcap = mcMap[r.asset.symbol] ?? null;
    const funding = hl?.fundingRate ?? null;
    const fundingAnn = annualizeFunding8h(funding);  // rate is per-8h (issue #15)
    const oiRatio = (oiUsd != null && oiUsd > 0 && mcap != null && mcap > 0)
      ? oiUsd / mcap
      : null;
    return {
      symbol: r.asset.symbol, name: r.asset.name, theme: r.asset.theme,
      oiUsd, oiCoin, marketCap: mcap, oiRatio,
      funding, fundingAnn, price: r.metrics.price, ret5d: r.metrics.ret5d,
    };
  })
  // Sort by oiRatio descending (nulls sort to bottom)
  .sort((a, b) => (b.oiRatio ?? -1) - (a.oiRatio ?? -1))
  .slice(0, 5);
  return items;
}

export async function runBoardAnalysis(exchange, onProgress, existingData, snapshotMarketCaps) {
  onProgress({ phase: 'preloading', message: 'Loading exchange instruments…' });
  await preloadExchange(exchange);

  const allAssets = CRYPTO_UNIVERSE;
  onProgress({ phase: 'fetching', message: `Fetching candles for ${allAssets.length} assets…`, done: 0, total: allAssets.length });

  // ── Seed rawResults with existing data ────────────────────────────────────
  // Same pattern as tradfi: pre-populate with existing metrics so assets
  // not yet refreshed retain their previous values instead of disappearing.
  const existingMap = new Map();
  if (existingData?.constituents) {
    // constituents is a map of theme → array of assets with metrics
    for (const assets of Object.values(existingData.constituents)) {
      if (Array.isArray(assets)) {
        for (const a of assets) {
          if (a.symbol) {
            existingMap.set(a.symbol, {
              asset: { symbol: a.symbol, name: a.name, theme: a.theme, tier: a.tier, subtheme: a.subtheme },
              metrics: a.metrics || null,
              candles: null,  // don't preserve full candle arrays (too large)
            });
          }
        }
      }
    }
  }
  // Also check the raw benchmark/theme data
  if (existingData?.benchmarks) {
    for (const b of existingData.benchmarks) {
      if (b.symbol && b.metrics) {
        existingMap.set(b.symbol, {
          asset: { symbol: b.symbol, name: b.name, theme: b.subtheme, tier: 'Core', subtheme: b.subtheme },
          metrics: b.metrics,
          candles: null,
        });
      }
    }
  }

  // Pre-populate rawResults for ALL assets
  const rawResults = [];
  const resultIndexBySymbol = new Map();
  for (const asset of allAssets) {
    const existing = existingMap.get(asset.symbol);
    resultIndexBySymbol.set(asset.symbol, rawResults.length);
    if (existing && existing.metrics) {
      rawResults.push(existing);
    } else {
      rawResults.push({ asset, metrics: null, candles: null });
    }
  }

  // Sort: assets WITHOUT existing data first (fill gaps), then the rest
  const sortedAssets = [...allAssets].sort((a, b) => {
    const aExisting = existingMap.has(a.symbol) && existingMap.get(a.symbol).metrics != null;
    const bExisting = existingMap.has(b.symbol) && existingMap.get(b.symbol).metrics != null;
    if (!aExisting && bExisting) return -1;
    if (aExisting && !bExisting) return 1;
    return 0;
  });

  let done = 0;
  const failedAssets = [];
  const tasks = sortedAssets.map(asset => async () => {
    try {
      let candles = await fetchCandles(asset.symbol, exchange, TIMEFRAME);
      if ((!candles || candles.length < 5) && exchange !== 'auto') {
        candles = await fetchCandles(asset.symbol, 'auto', TIMEFRAME);
      }
      done++;
      onProgress({ phase: 'fetching', done, total: allAssets.length, message: `${done}/${allAssets.length} fetched…` });

      // Update in-place — preserve existing metrics if live fetch failed
      const idx = resultIndexBySymbol.get(asset.symbol);
      if (idx != null) {
        if (!candles || candles.length < 5) {
          // Keep existing metrics if we have them
          if (rawResults[idx].metrics == null) {
            failedAssets.push(asset);
          }
          // else: keep existing metrics, don't push to failedAssets
        } else {
          const metrics = computeMetrics(candles);
          rawResults[idx] = { asset, metrics, candles };
        }
      }
    } catch (e) {
      done++;
      onProgress({ phase: 'fetching', done, total: allAssets.length, message: `${done}/${allAssets.length} fetched…` });
      console.warn(`[boardEngine] ${asset.symbol} threw:`, e.message);
      // Keep existing metrics on error
      const idx = resultIndexBySymbol.get(asset.symbol);
      if (idx != null && rawResults[idx].metrics == null) {
        failedAssets.push(asset);
      }
    }
  });

  await fetchWithPool(tasks, 12);

  // Fetch Hyperliquid bulk tickers for funding rate + OI data (used by Quick View)
  let hlTickers = null;
  try {
    hlTickers = await fetchHyperliquidTickers();
  } catch (e) {
    console.warn('[boardEngine] Hyperliquid ticker fetch failed:', e.message);
  }
  if (!(hlTickers instanceof Map)) hlTickers = new Map();

  // ── Fetch OKX OI (batch, ~421 SWAP instruments) ───────────────────────
  // Store separately so we can SUM with HL + Bybit for aggregated OI.
  const okxOIMap = new Map();
  try {
    const okxRes = await fetchWithTimeout('https://www.okx.com/api/v5/public/open-interest?instType=SWAP');
    if (okxRes.ok) {
      const okxData = await okxRes.json();
      if (okxData?.code === '0' && Array.isArray(okxData.data)) {
        for (const item of okxData.data) {
          const parts = item.instId?.split('-');
          if (!parts || parts.length < 2) continue;
          const symbol = parts[0];
          const oiUsd = parseFloat(item.oiUsd || '0');
          const oiCoin = parseFloat(item.oiCcy || '0');
          okxOIMap.set(symbol, { oiUsd, oiCoin });
          // Also add to hlTickers if not already there
          if (!hlTickers.has(symbol)) {
            hlTickers.set(symbol, { openInterest: oiCoin, openInterestUsd: oiUsd, fundingRate: null, price: null });
          }
        }
        console.info(`[boardEngine] OKX OI: ${okxOIMap.size} assets`);
      }
    }
  } catch (e) {
    console.warn('[boardEngine] OKX OI fetch failed:', e.message);
  }

  // ── Fetch Bybit tickers (batch, ~679 USDT perps, includes OI + funding) ──
  // Store separately so we can SUM with HL + OKX for aggregated OI.
  // Bybit's ticker endpoint doesn't include the funding interval, and ~60% of
  // linear perps pay every 4h (not 8h) — verified live 2026-11-29 via
  // /v5/market/instruments-info: {480: 492, 240: 409, 60: 6}. Funding stored
  // PER 8H (issue #15) using the per-symbol interval from instruments-info.
  const bybitOIMap = new Map();
  try {
    const [bybitRes, bybitInstrRes] = await Promise.all([
      fetchWithTimeout('https://api.bybit.com/v5/market/tickers?category=linear'),
      fetchWithTimeout('https://api.bybit.com/v5/market/instruments-info?category=linear&limit=1000'),
    ]);
    if (bybitRes.ok) {
      const bybitData = await bybitRes.json();
      if (bybitData?.retCode === 0) {
        // fundingInterval is in MINUTES (480 = 8h, 240 = 4h, 60 = 1h)
        const intervalHrs = new Map();
        if (bybitInstrRes?.ok) {
          const instr = await bybitInstrRes.json();
          if (instr?.result?.list) {
            for (const i of instr.result.list) {
              const mins = parseInt(i.fundingInterval || '0');
              if (mins > 0) intervalHrs.set(i.symbol, mins / 60);
            }
          }
        }
        const items = bybitData?.result?.list || [];
        for (const item of items) {
          const sym = item.symbol || '';
          if (!sym.endsWith('USDT')) continue;
          const symbol = sym.replace('USDT', '');
          const oiUsd = parseFloat(item.openInterestValue || '0');
          const oiCoin = parseFloat(item.openInterest || '0');
          const ih = intervalHrs.get(sym) ?? 8;
          const funding = toPer8h(parseFloat(item.fundingRate || '0'), ih);
          bybitOIMap.set(symbol, { oiUsd, oiCoin, funding, fundingIntervalHours: ih });
          // Also add to hlTickers if not already there
          if (!hlTickers.has(symbol)) {
            hlTickers.set(symbol, { openInterest: oiCoin, openInterestUsd: oiUsd, fundingRate: funding, fundingIntervalHours: ih, price: parseFloat(item.lastPrice || '0') });
          }
        }
        console.info(`[boardEngine] Bybit OI: ${bybitOIMap.size} assets`);
      }
    }
  } catch (e) {
    console.warn('[boardEngine] Bybit OI fetch failed:', e.message);
  }

  // ── Build aggregated OI map (SUM across all 3 exchanges) ──────────────
  // For each symbol, sum OI(USD) from Hyperliquid + OKX + Bybit.
  // This gives a 3-exchange aggregated OI that's much closer to the true
  // total OI than any single exchange. Coinglass reports ~$48B BTC OI total
  // across all exchanges; our 3-exchange sum should capture ~$16B (33%)
  // which is still much better than Hyperliquid alone ($2.1B = 4%).
  const aggregatedOI = new Map();
  for (const [symbol, hl] of hlTickers) {
    const hlOi = hl?.openInterestUsd ?? 0;
    const okxOi = okxOIMap.get(symbol)?.oiUsd ?? 0;
    const bybitOi = bybitOIMap.get(symbol)?.oiUsd ?? 0;
    const totalOi = hlOi + okxOi + bybitOi;
    if (totalOi > 0) {
      const hlOiCoin = hl?.openInterest ?? 0;
      const okxOiCoin = okxOIMap.get(symbol)?.oiCoin ?? 0;
      const bybitOiCoin = bybitOIMap.get(symbol)?.oiCoin ?? 0;
      aggregatedOI.set(symbol, {
        oiUsd: totalOi,
        oiCoin: hlOiCoin + okxOiCoin + bybitOiCoin,
        // Use funding from whichever exchange has it (priority: HL > Bybit > OKX)
        fundingRate: hl?.fundingRate ?? bybitOIMap.get(symbol)?.funding ?? null,
        sources: (hlOi > 0 ? 1 : 0) + (okxOi > 0 ? 1 : 0) + (bybitOi > 0 ? 1 : 0),
      });
    }
  }
  console.info(`[boardEngine] Aggregated OI (HL+OKX+Bybit): ${aggregatedOI.size} assets`);

  // ── Fetch Bitget tickers (batch, ~733 USDT perps, includes holdingAmount=OI) ──
  // Bitget's ticker endpoint omits the funding interval; /current-fund-rate
  // carries fundingRateInterval (hours) per symbol — ~40% pay every 4h and a
  // few hourly (verified live 2026-11-29: {8: 532, 4: 382, 1: 5}). Both are
  // fetched in parallel; funding stored PER 8H (issue #15).
  const bitgetOIMap = new Map();
  try {
    const [bgRes, bgFundRes] = await Promise.all([
      fetchWithTimeout('https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES'),
      fetchWithTimeout('https://api.bitget.com/api/v2/mix/market/current-fund-rate?productType=USDT-FUTURES'),
    ]);
    if (bgRes.ok) {
      const bgData = await bgRes.json();
      if (bgData?.code === '00000') {
        const intervalHrs = new Map();
        if (bgFundRes?.ok) {
          const fd = await bgFundRes.json();
          if (fd?.code === '00000' && Array.isArray(fd.data)) {
            for (const f of fd.data) intervalHrs.set(f.symbol, parseFloat(f.fundingRateInterval) || 8);
          }
        }
        for (const item of (bgData.data || [])) {
          const sym = item.symbol || '';
          if (!sym.endsWith('USDT')) continue;
          const symbol = sym.replace('USDT', '');
          const oiCoin = parseFloat(item.holdingAmount || '0');
          const price = parseFloat(item.lastPr || '0');
          const oiUsd = oiCoin * price;
          const ih = intervalHrs.get(sym) ?? 8;
          const funding = toPer8h(parseFloat(item.fundingRate || '0'), ih);
          if (oiUsd > 0) bitgetOIMap.set(symbol, { oiUsd, oiCoin, funding, fundingIntervalHours: ih });
        }
        console.info(`[boardEngine] Bitget OI: ${bitgetOIMap.size} assets`);
      }
    }
  } catch (e) {
    console.warn('[boardEngine] Bitget OI fetch failed:', e.message);
  }

  // ── Fetch Gate.io contracts (batch, ~857 USDT perps, includes position_size=OI) ──
  // funding_interval is in SECONDS (28800 = 8h, 14400 = 4h, 3600 = 1h); ~43%
  // of contracts pay every 4h (verified live 2026-11-29: {28800: 667, 14400:
  // 369, 3600: 6}). Funding stored PER 8H (issue #15).
  const gateOIMap = new Map();
  try {
    const gateRes = await fetchWithTimeout('https://api.gateio.ws/api/v4/futures/usdt/contracts');
    if (gateRes.ok) {
      const gateData = await gateRes.json();
      if (Array.isArray(gateData)) {
        for (const c of gateData) {
          const name = c.name || '';
          if (!name.endsWith('_USDT')) continue;
          const symbol = name.replace('_USDT', '');
          const positionSize = parseFloat(c.position_size || '0');
          const quantoMultiplier = parseFloat(c.quanto_multiplier || '1');
          const markPrice = parseFloat(c.mark_price || '0');
          const oiUsd = positionSize * quantoMultiplier * markPrice;
          const oiCoin = positionSize * quantoMultiplier;
          const ih = parseFloat(c.funding_interval || '0') > 0
            ? parseFloat(c.funding_interval) / 3600 : 8;
          const funding = toPer8h(parseFloat(c.funding_rate || '0'), ih);
          if (oiUsd > 0) gateOIMap.set(symbol, { oiUsd, oiCoin, funding, fundingIntervalHours: ih });
        }
        console.info(`[boardEngine] Gate.io OI: ${gateOIMap.size} assets`);
      }
    }
  } catch (e) {
    console.warn('[boardEngine] Gate.io OI fetch failed:', e.message);
  }

  // ── Rebuild aggregated OI with ALL 6 sources (HL + OKX + Bybit + Bitget + Gate + Binance snapshot) ──
  // Binance OI comes from the server-side snapshot (binance_oi key), refreshed 4× daily.
  // The other 5 are fetched live client-side. Summing all 6 gives us the broadest
  // exchange coverage possible without a Coinglass API key.
  const binanceOIMap = snapshotMarketCaps?._binanceOI || {};
  // Remove the _binanceOI key from snapshotMarketCaps so it doesn't pollute the mcMap
  if (snapshotMarketCaps) delete snapshotMarketCaps._binanceOI;

  aggregatedOI.clear();
  const allOISymbols = new Set([
    ...hlTickers.keys(),
    ...okxOIMap.keys(),
    ...bybitOIMap.keys(),
    ...bitgetOIMap.keys(),
    ...gateOIMap.keys(),
    ...Object.keys(binanceOIMap),
  ]);
  for (const symbol of allOISymbols) {
    const hlOi = hlTickers.get(symbol)?.openInterestUsd ?? 0;
    const okxOi = okxOIMap.get(symbol)?.oiUsd ?? 0;
    const bybitOi = bybitOIMap.get(symbol)?.oiUsd ?? 0;
    const bitgetOi = bitgetOIMap.get(symbol)?.oiUsd ?? 0;
    const gateOi = gateOIMap.get(symbol)?.oiUsd ?? 0;
    const binanceOi = binanceOIMap[symbol]?.oiUsd ?? 0;
    const totalOi = hlOi + okxOi + bybitOi + bitgetOi + gateOi + binanceOi;
    if (totalOi > 0) {
      const hlOiCoin = hlTickers.get(symbol)?.openInterest ?? 0;
      const okxOiCoin = okxOIMap.get(symbol)?.oiCoin ?? 0;
      const bybitOiCoin = bybitOIMap.get(symbol)?.oiCoin ?? 0;
      const bitgetOiCoin = bitgetOIMap.get(symbol)?.oiCoin ?? 0;
      const gateOiCoin = gateOIMap.get(symbol)?.oiCoin ?? 0;
      const binanceOiCoin = binanceOIMap[symbol]?.oiCoin ?? 0;
      // Funding priority: HL > Bybit > Bitget > Gate > Binance > OKX(null)
      const funding = hlTickers.get(symbol)?.fundingRate
        ?? bybitOIMap.get(symbol)?.funding
        ?? bitgetOIMap.get(symbol)?.funding
        ?? gateOIMap.get(symbol)?.funding
        ?? binanceOIMap[symbol]?.fundingRate
        ?? null;
      aggregatedOI.set(symbol, {
        oiUsd: totalOi,
        oiCoin: hlOiCoin + okxOiCoin + bybitOiCoin + bitgetOiCoin + gateOiCoin + binanceOiCoin,
        fundingRate: funding,
        sources: (hlOi > 0 ? 1 : 0) + (okxOi > 0 ? 1 : 0) + (bybitOi > 0 ? 1 : 0) + (bitgetOi > 0 ? 1 : 0) + (gateOi > 0 ? 1 : 0) + (binanceOi > 0 ? 1 : 0),
      });
    }
  }
  console.info(`[boardEngine] Aggregated OI (6-exchange): ${aggregatedOI.size} assets`);

  // Retry pass for failed assets
  if (failedAssets.length > 0) {
    onProgress({ phase: 'fetching', done: allAssets.length, total: allAssets.length, message: `Retrying ${failedAssets.length} failed assets…` });
    const retryTasks = failedAssets.map(asset => async () => {
      try {
        const candles = await fetchCandles(asset.symbol, 'auto', TIMEFRAME);
        if (!candles || candles.length < 5) return { asset, metrics: null, candles: null };
        const metrics = computeMetrics(candles);
        return { asset, metrics, candles };
      } catch (e) {
        return { asset, metrics: null, candles: null };
      }
    });
    const retryResults = await fetchWithPool(retryTasks, 3);
    // Merge retry results back into rawResults
    for (const rr of retryResults) {
      if (rr.metrics) {
        const idx = rawResults.findIndex(r => r.asset.symbol === rr.asset.symbol);
        if (idx >= 0) rawResults[idx] = rr;
      }
    }
  }

  onProgress({ phase: 'computing', message: 'Computing metrics & scores…' });

  // Compute RS vs BTC for each asset
  const btcRet20d = rawResults.find(r => r.asset.symbol === 'BTC')?.metrics?.ret20d ?? 0;
  for (const r of rawResults) {
    if (r.metrics) {
      r.metrics.rs_btc_20d = r.metrics.ret20d != null
        ? r.metrics.ret20d - btcRet20d
        : null;
    }
  }

  // Regime / Breadth
  const allMetrics = rawResults.filter(r => r.metrics != null);
  const total = allMetrics.length;

  const universeAbove20    = allMetrics.filter(r => r.metrics.above20  === 1).length;
  const universeAbove50    = allMetrics.filter(r => r.metrics.above50  === 1).length;
  const universeAbove200   = allMetrics.filter(r => r.metrics.above200 === 1).length;
  const universeNewHigh    = allMetrics.filter(r => r.metrics.newHigh20d === 1).length;
  const universeNewHigh52w  = allMetrics.filter(r => r.metrics.newHigh52w === 1).length;
  const upBig   = allMetrics.filter(r => r.metrics.ret1d != null && r.metrics.ret1d > 0.04).length;
  const downBig = allMetrics.filter(r => r.metrics.ret1d != null && r.metrics.ret1d < -0.04).length;

  const regime = {
    total,
    pctAbove20:  total ? Math.round(universeAbove20  / total * 100) : 0,
    pctAbove50:  total ? Math.round(universeAbove50  / total * 100) : 0,
    pctAbove200: total ? Math.round(universeAbove200 / total * 100) : 0,
    newHigh20d:  universeNewHigh,
    newHigh52w:  universeNewHigh52w,
    upBig, downBig,
  };

  const regimeLabel = buildRegimeLabel(regime);

  // Benchmark snapshot
  const benchmarks = BENCHMARKS.map(b => {
    const found = rawResults.find(r => r.asset.symbol === b.symbol);
    return { ...b, metrics: found?.metrics ?? null };
  });

  // Theme Scores
  const themeMap = {};
  for (const r of rawResults) {
    const theme = r.asset.theme;
    if (!themeMap[theme]) themeMap[theme] = [];
    themeMap[theme].push({ ...r.metrics, rs_btc_20d: r.metrics?.rs_btc_20d });
  }

  const themes = Object.entries(themeMap).map(([name, metrics]) => {
    const scored = scoreTheme(metrics, name);
    if (!scored) return null;
    const delta = (scored.pctAbove20 - 50) / 10;
    const status = themeStatus(scored.score, delta, scored.avgAtrExt);
    return { name, ...scored, delta, status };
  }).filter(Boolean).sort((a, b) => b.score - a.score);

  // Theme constituents
  const constituents = {};
  for (const r of rawResults) {
    const theme = r.asset.theme;
    if (!constituents[theme]) constituents[theme] = [];
    if (r.metrics) {
      constituents[theme].push({
        ...r.asset,
        ...r.metrics,
        rs_btc_20d: r.metrics.rs_btc_20d,
        newHigh20d: r.metrics.newHigh20d,
        newHigh52w: r.metrics.newHigh52w,
      });
    }
  }

  // Theme Rotation
  const themeRotation = buildThemeRotation(rawResults, themes);

  // Starting to Move
  const startingToMove = buildStartingToMove(rawResults);

  // Style Rotation
  const styleRotation = buildStyleRotation(rawResults);

  // Risk Pulse
  const riskPulse = buildRiskPulse(rawResults);

  // Theme Sector Rotation
  const themeSectorRotation = buildThemeSectorRotation(themes);

  // Extension Lists — crypto-specific thresholds (wider than tradfi)
  // too_hot: ≥12 ATR above 50DMA (crypto is 2-3x more volatile than equities)
  // clean_momentum: ATR ext [1, 8] (wider range than tradfi's [1, 5])
  // fading: lost 20DMA + 5D return < -5% (crypto threshold, -3% for tradfi)
  const coreTier = rawResults.filter(r => r.metrics && (r.asset.tier === 'Core' || r.asset.tier === 'Active'));

  const tooHot = coreTier
    .filter(r => r.metrics.atrExt50ma != null && r.metrics.atrExt50ma >= 12)
    .sort((a, b) => b.metrics.atrExt50ma - a.metrics.atrExt50ma)
    .slice(0, 20)
    .map(r => ({ ...r.asset, ...r.metrics }));

  // Clean Momentum - sorted by rs_btc_20d
  const cleanMomentum = coreTier
    .filter(r => {
      const m = r.metrics;
      return m.above20 === 1 && m.above50 === 1 &&
             m.ret5d > 0 &&
             m.atrExt50ma != null && m.atrExt50ma >= 1 && m.atrExt50ma <= 8 &&
             m.volRatio != null && m.volRatio > 1;
    })
    .sort((a, b) => (b.metrics.rs_btc_20d ?? 0) - (a.metrics.rs_btc_20d ?? 0))
    .slice(0, 25)
    .map(r => ({ ...r.asset, ...r.metrics }));

  const fading = coreTier
    .filter(r => {
      const m = r.metrics;
      return m.above20 === 0 && m.ret5d != null && m.ret5d < -0.05;
    })
    .sort((a, b) => (a.metrics.ret5d ?? 0) - (b.metrics.ret5d ?? 0))
    .slice(0, 20)
    .map(r => ({ ...r.asset, ...r.metrics }));

  // Momentum Scan
  const momentumScan = buildMomentumScan(rawResults);

  // Breadth Series
  const breadthSeries = buildBreadthSeries(rawResults);

  // Quick View (5 market summary metrics)
  const quickView = buildQuickView(rawResults, hlTickers);

  onProgress({ phase: 'complete', message: 'Done' });

  // Build crypto assets array for the Daily tab all-assets table
  // Uses AGGREGATED OI (sum of Hyperliquid + OKX + Bybit) for the OI/MC ratio
  const mcMap = snapshotMarketCaps || {};
  const cryptoAssets = rawResults
    .filter(r => r.metrics != null)
    .map(r => {
      const agg = aggregatedOI.get(r.asset.symbol);
      const oiUsd = agg?.oiUsd ?? null;
      const oiCoin = agg?.oiCoin ?? null;
      const mcap = mcMap[r.asset.symbol] ?? null;
      const oiRatio = (oiUsd != null && oiUsd > 0 && mcap != null && mcap > 0) ? oiUsd / mcap : null;
      const funding = agg?.fundingRate ?? null;
      const fundingAnn = annualizeFunding8h(funding);  // rate is per-8h (issue #15)
      const oiSources = agg?.sources ?? 0;
      return {
        symbol: r.asset.symbol,
        name: r.asset.name,
        theme: r.asset.theme,
        price: r.metrics.price,
        sparkline: r.metrics.sparkline,
        ret1d: r.metrics.ret1d,
        ret5d: r.metrics.ret5d,
        ret20d: r.metrics.ret20d,
        ret60d: r.metrics.ret60d,
        distMa20: r.metrics.distMa20,
        distMa50: r.metrics.distMa50,
        atrExt50ma: r.metrics.atrExt50ma,
        volRatio: r.metrics.volRatio,
        rsi14: r.metrics.rsi14,
        rs_btc_20d: r.metrics.rs_btc_20d ?? null,
        // ADR (Average Daily Range) — two flavors:
        //   adrPct = trailing 20D avg (high/low - 1) * 100 — typical daily range size
        //   adrUsedPct = today's range / trailing 20D ADR$ * 100 — exhaustion read
        //                (150%+ = stretched, 50%- = room left). Used by CryptoTab's
        //                ADR% column. Was missing from this mapping — bug fix.
        adrPct: r.metrics.adrPct ?? null,
        adrUsedPct: r.metrics.adrUsedPct ?? null,
        oiRatio,
        fundingAnn,
      };
    })
    .sort((a, b) => (b.ret20d ?? -999) - (a.ret20d ?? -999));

  return {
    regime,
    regimeLabel,
    benchmarks,
    themes,
    constituents,
    themeRotation,
    startingToMove,
    styleRotation,
    riskPulse,
    themeSectorRotation,
    tooHot,
    cleanMomentum,
    fading,
    momentumScan,
    breadthSeries,
    quickView,
    cryptoAssets,
    updatedAt: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
    assetCount: total,
  };
}