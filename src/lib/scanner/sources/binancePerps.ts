/**
 * Binance USDⓈ-M Futures (perps) — free, no API key, CORS-enabled
 * Strong crypto perps source with deep liquidity. 600+ USDT-quoted perpetuals.
 *
 * Also covers TRADIFI_PERPETUAL contracts — Binance's tokenized stock perps
 * (150+ tickers as of Aug 2026: SPY, QQQ, NVDA, TSLA, AAPL, GOOGL, AMZN, META,
 * MSFT, COIN, MSTR, HOOD, PLTR, GME, AMD, INTC, NFLX, DIS, JPM, GS, V, MA, WMT,
 * COST, HD, PYPL, ADBE, CRM, ORCL, IBM, CSCO, QCOM, AVGO, TXN, MU, AMAT, LRCX,
 * MRVL, AAOI, CIEN, LITE, plus ETFs IWM/USO/XLE/XBI, commodities XAU/XAG/XPT/XPD,
 * leveraged ETFs TQQQ/SQQQ/SOXL/SOXS/UVXY, Asian stocks TENCENT/SAMSUNG/HK0700,
 * and private companies OPENAI/MINIMAX/ZHIPU — ANTHROPIC's Binance perp was
 * delisted after its Nov 19 2026 Nasdaq IPO as ANT; the equity itself is now
 * tracked via the Yahoo snapshot path).
 * These are used by the TradFi scanner mode.
 *
 * Docs: https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data
 * Endpoint: https://fapi.binance.com/fapi/v1/klines
 *
 * IMPORTANT — Binance "1000X" prefix convention:
 *   Low-priced tokens are listed on Binance perps with a '1000' or
 *   '1000000' prefix to avoid sub-cent price ticks. Examples:
 *     'XEC' (eCash) is listed as '1000XEC'
 *     'MOG' (Mog Coin) is listed as '1000000MOG'
 *     'SHIB' is listed as '1000SHIB'
 *     'PEPE' is listed as '1000PEPE'
 *
 *   This source maintains a universe cache that maps bare symbols (e.g. 'XEC')
 *   to actual Binance baseAssets (e.g. '1000XEC'). Callers always pass the
 *   bare symbol; the source handles the translation transparently.
 *
 *   Price adjustment: Binance returns the BASKET price for 1000x/1000000x
 *   symbols (e.g. $0.10 for 1000000MOG, not $0.0000001 per token). We
 *   divide OHLC by the multiplier to get per-token prices that match
 *   other exchanges. Volume is multiplied by the multiplier to get
 *   actual token count.
 *
 * NOTE: Geo-restricted in some regions. The UI marks this with "⚠ VPN".
 * NOTE: TRADIFI perps use contractType='TRADIFI_PERPETUAL' (not 'PERPETUAL').
 *       Both types are included in the universe cache so this source can
 *       fetch candles for both crypto and tradfi symbols.
 */

import { fetchWithTimeout } from '../fetchWithTimeout';
import { markGloballyBlocked } from '../sourceHealth';

const SOURCE_ID = 'binance_perps';
const BASE = 'https://fapi.binance.com/fapi/v1';

const TIMEFRAME_INTERVAL = {
  '15m': '15m',
  '30m': '30m',
  '1H': '1h',
  '4H': '4h',
  '12H': '12h',
  '1D': '1d',
  '1w': '1w',
  '1W': '1w',
};

// Cache of universe: bare symbol -> actual Binance baseAsset
// (e.g. 'XEC' -> '1000XEC', 'BTC' -> 'BTC')
let _universe = null;
let _tradfiSet = null;  // Set of bare symbols that are TRADIFI_PERPETUAL
let _universeTime = 0;
let _universePromise = null;  // deduplicates concurrent loadUniverse() calls
const UNIVERSE_TTL_MS = 10 * 60 * 1000;  // refresh every 10 min

async function loadUniverse() {
  const now = Date.now();
  if (_universe && now - _universeTime < UNIVERSE_TTL_MS) return _universe;
  // If a fetch is already in progress, wait for it instead of starting another
  if (_universePromise) return _universePromise;

  _universePromise = (async () => {
    try {
      const res = await fetchWithTimeout(`${BASE}/exchangeInfo`);
      if (!res.ok) {
        // Only 451 triggers global block (definitive geo-block signal).
        if (res.status === 451) markGloballyBlocked(SOURCE_ID);
        return _universe || null;
      }
      const d = await res.json();
      _universe = {};  // bare -> actual
      _tradfiSet = new Set();
      for (const inst of d.symbols || []) {
        // Include both crypto PERPETUAL and tradfi TRADIFI_PERPETUAL contracts
        const isTradfi = inst.contractType === 'TRADIFI_PERPETUAL';
        if (inst.contractType !== 'PERPETUAL' && !isTradfi) continue;
        if (inst.quoteAsset !== 'USDT') continue;
        const baseAsset = inst.baseAsset;
        if (!baseAsset) continue;
        _universe[baseAsset] = baseAsset;
        if (isTradfi) _tradfiSet.add(baseAsset);
        if (baseAsset.startsWith('1000000')) {
          const bare = baseAsset.slice(7);
          _universe[bare] = baseAsset;
          if (isTradfi) _tradfiSet.add(bare);
        } else if (baseAsset.startsWith('1000')) {
          const bare = baseAsset.slice(4);
          _universe[bare] = baseAsset;
          if (isTradfi) _tradfiSet.add(bare);
        }
      }
      _universeTime = Date.now();
      return _universe;
    } catch (e) {
      console.warn(`[binance_perps] universe fetch failed: ${e.message}`);
      return _universe || null;
    } finally {
      _universePromise = null;
    }
  })();

  return _universePromise;
}

/**
 * Fetch OHLC candles for a symbol from Binance USDⓈ-M futures.
 *
 * @param {string} symbol - bare symbol (e.g. 'BTC', 'ETH', 'XEC').
 *                          The source automatically maps 'XEC' → '1000XEC'
 *                          based on the Binance exchangeInfo listing.
 * @param {string} [timeframe='4H']
 * @param {number} [limit=300]
 * @returns {Promise<Array<{ts,open,high,low,close,vol}>|null>}
 */
export async function fetchCandles(symbol, timeframe = '4H', limit = 300) {
  const interval = TIMEFRAME_INTERVAL[timeframe] || '4h';

  // Resolve actual Binance baseAsset (handles 1000x prefix)
  const universe = await loadUniverse();
  const symUpper = symbol.toUpperCase();
  const actualBase = universe?.[symUpper] || symUpper;  // fallback: try as-is
  const binanceSymbol = `${actualBase}USDT`;

  // Determine the price multiplier for 1000x/1000000x-prefixed symbols.
  // Binance returns the BASKET price (e.g. $0.10 for 1000000MOG), NOT the
  // per-token price ($0.0000001). We must divide by the multiplier to get
  // the true per-token price that matches other exchanges (Hyperliquid, Yahoo).
  let priceMultiplier = 1;
  if (actualBase.startsWith('1000000')) {
    priceMultiplier = 1000000;
  } else if (actualBase.startsWith('1000')) {
    priceMultiplier = 1000;
  }

  // Paged fetch by endTime (R5, 2026-12-24). Binance caps klines at
  // 1500/request, so a 15m 30-day window (2880 bars) needs 2 pages.
  // Walk backwards: page 1 (no endTime) → end = oldestOpenTime - 1 → ...
  // until `limit` bars or a short/empty page (end of history). `endTime`
  // is inclusive on openTime (verified live 2026-12-24: rows land at or
  // before the requested ts), so step back one bar to avoid re-serving.
  const PAGE_CAP = 1500;
  const MAX_PAGES = 8;    // 8 × 1500 = 12000 bars ≈ 125 days of 15m — plenty
  const byTs = new Map();
  let endTime = null;
  try {
    for (let page = 0; page < MAX_PAGES && byTs.size < limit; page++) {
      let url = `${BASE}/klines?symbol=${encodeURIComponent(binanceSymbol)}&interval=${interval}&limit=${Math.min(limit - byTs.size, PAGE_CAP)}`;
      if (endTime != null) url += `&endTime=${endTime}`;
      const res = await fetchWithTimeout(url);
      if (!res.ok) {
        // 400 = invalid symbol; 429 = rate limit; 451 = geo-blocked.
        // Only 451 triggers global block.
        if (res.status === 451) markGloballyBlocked(SOURCE_ID);
        return byTs.size ? [...byTs.values()] : null;
      }
      const arr = await res.json();
      if (!Array.isArray(arr) || arr.length === 0) break;   // end of history
      for (const c of arr) byTs.set(parseInt(c[0]), c);
      const oldest = Math.min(...arr.map(c => parseInt(c[0])));
      if (arr.length < Math.min(limit - byTs.size + arr.length, PAGE_CAP)) break;  // short page
      endTime = oldest - 1;   // next page: strictly older
    }
  } catch (e) {
    console.warn(`[binance_perps] ${symbol} failed: ${e.message}`);
    return byTs.size ? [...byTs.values()] : null;
  }
  if (byTs.size === 0) return null;

  // Binance kline format: [openTime, open, high, low, close, volume, closeTime,
  //                       quoteAssetVolume, trades, takerBuyBase, takerBuyQuote, ignore]
  // For 1000x/1000000x symbols, divide OHLC by the multiplier to get
  // per-token prices. Volume is already in basket units, so multiply
  // by the multiplier to get actual token count.
  return [...byTs.entries()].sort((a, b) => a[0] - b[0]).slice(-limit).map(([, c]) => ({
    ts: parseInt(c[0]),
    open: parseFloat(c[1]) / priceMultiplier,
    high: parseFloat(c[2]) / priceMultiplier,
    low: parseFloat(c[3]) / priceMultiplier,
    close: parseFloat(c[4]) / priceMultiplier,
    vol: parseFloat(c[5]) * priceMultiplier,
  }));
}

/**
 * Check if a symbol is supported by Binance perps.
 * @param {string} symbol - bare symbol (e.g. 'BTC', 'XEC')
 * @returns {Promise<boolean>}
 */
export async function isSupported(symbol) {
  const universe = await loadUniverse();
  if (!universe) return true;  // don't block if universe fetch failed
  return symbol.toUpperCase() in universe;
}

/**
 * Get all Binance TRADIFI_PERPETUAL symbols (bare, no 1000x prefix).
 * Used by the TradFi scanner mode to know which symbols can use intraday
 * timeframes via Binance perps (vs. daily-only from snapshot).
 *
 * Audit F-14-e-10 (2026-08-26): sibling `isTradfiPerp` removed — zero callers
 * (the canonical entry is this `getTradfiPerpSymbols` + `supports`).
 *
 * @returns {Promise<string[]>}
 */
export async function getTradfiPerpSymbols(symbol?: string) {
  await loadUniverse();
  if (!_tradfiSet) return [];
  return Array.from(_tradfiSet);
}

export const sourceMeta = {
  id: 'binance_perps',
  type: 'crypto',
  supportsTimeframes: ['15m', '30m', '1H', '4H', '12H', '1D', '1w', '1W'],
  rateLimitPerMin: 1200,  // Binance default weight limit is 2400/min
  requiresApiKey: false,
  maxCandlesPerCall: 1500,
  notes: 'Geo-restricted in some regions (US, UK, etc.). UI marks with ⚠ VPN.',
};
