/**
 * Regime Data Sources - Free API Integration
 * Sources: CoinGecko, Binance, Kraken, FRED, Alternative.me
 */

/**
 * Regime Data Sources - Multi-Source with Auto-Fallback
 *
 * Architecture (post-refactor):
 *   - Macro data (FRED series):     routed through macroResolver
 *                                    (fredProxy → alphavantage → treasuryGov)
 *   - Crypto OHLC:                  routed through sourceResolver
 *                                    (coingecko → hyperliquid → bybit → gate → kucoin)
 *   - Free APIs (Binance, Kraken, CoinGecko global): kept inline (already CORS-friendly)
 *
 * Removed: direct FRED calls (CORS-blocked in browser)
 * Removed: Massive/Polygon direct calls (broken free-tier key, replaced by free sources)
 * Removed: hardcoded FRED API key (moved to GitHub Actions secret, baked into snapshot.json)
 */

import { fetchAllMacro, computeNetLiquidity } from './macroResolver.ts';
// Audit F-14-d-17 (2026-08-26): `fetchCandles as resolverFetchCandles` import
// removed — was only used by the now-deleted fetchMassiveCryptoOHLC +
// fetchMassiveForexOHLC shims. Crypto OHLC for the regime engine is fetched
// inline via Binance/Kraken below.

// ─── Fetch Helpers ─────────────────────────────────────────────────────────────

async function safeFetch(url, options = {}) {
  const res = await fetch(url, options);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${url}`);
  }
  return res.json();
}

// ─── CoinGecko ─────────────────────────────────────────────────────────────────

export async function fetchCoinGeckoGlobal() {
  const data = await safeFetch('https://api.coingecko.com/api/v3/global');
  const d = data.data;
  return {
    btcDominance: d.market_cap_percentage.btc,
    ethDominance: d.market_cap_percentage.eth,
    usdtDominance: d.market_cap_percentage.usdt,
    totalMarketCap: d.total_market_cap.usd,
    totalVolume: d.total_volume.usd,
    marketCapChange24h: d.market_cap_change_percentage_24h_usd,
    activeCryptocurrencies: d.active_cryptocurrencies,
  };
}

export async function fetchCoinGeckoMarketCapChart(days = 365) {
  const data = await safeFetch(
    `https://api.coingecko.com/api/v3/global/market_cap_chart?vs_currency=usd&days=${days}`
  );
  // Returns { market_cap: [[ts, value], ...], volume: [[ts, value], ...] }
  return {
    marketCap: data.market_cap_by_currency?.usd ?? [],
    volume: data.total_volumes ?? [],
  };
}

export async function fetchCoinMarketChart(coinId, days = 365) {
  const data = await safeFetch(
    `https://api.coingecko.com/api/v3/coins/${coinId}/market_chart?vs_currency=usd&days=${days}&interval=daily`
  );
  return {
    prices: data.prices ?? [],
    marketCaps: data.market_caps ?? [],
    volumes: data.total_volumes ?? [],
  };
}

// ─── Binance Klines ───────────────────────────────────────────────────────────
// Uses Binance USDⓈ-M futures (fapi) endpoint instead of spot (api.binance.com).
// fapi.binance.com returns 'Access-Control-Allow-Origin: *' so it works from
// the browser; api.binance.com is CORS-blocked for US users (HTTP 451).
// The kline response shape is identical between spot and futures endpoints.

export async function fetchBinanceKlines(symbol, interval = '1d', limit = 365) {
  const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
  const raw = await safeFetch(url);

  return raw.map(k => ({
    time: k[0],
    open: parseFloat(k[1]),
    high: parseFloat(k[2]),
    low: parseFloat(k[3]),
    close: parseFloat(k[4]),
    volume: parseFloat(k[5]),
    closeTime: k[6],
  }));
}

// ─── Kraken OHLCV ─────────────────────────────────────────────────────────────

export async function fetchKrakenOHLC(pair, interval = 1440, since = null) {
  const now = Math.floor(Date.now() / 1000);
  const period = interval * 60; // interval in minutes
  const from = since ?? (now - 365 * 24 * 60 * 60);

  const url = `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${interval}&since=${from}`;
  const json = await safeFetch(url);

  if (json.error?.length) {
    throw new Error(json.error.join(', '));
  }

  const key = Object.keys(json.result).find(k => k !== 'last');
  if (!key) throw new Error('No data for pair: ' + pair);

  const raw = json.result[key];
  return raw.map(k => ({
    time: k[0] * 1000,
    open: parseFloat(k[1]),
    high: parseFloat(k[2]),
    low: parseFloat(k[3]),
    close: parseFloat(k[4]),
    volume: parseFloat(k[6]),
    tr: parseFloat(k[7]), // true range for ATR
  }));
}

// ─── Fear & Greed ─────────────────────────────────────────────────────────────

export async function fetchFearGreed(limit = 90) {
  const data = await safeFetch(`https://api.alternative.me/fng/?limit=${limit}`);
  return (data.data || []).map(d => ({
    time: parseInt(d.timestamp) * 1000,
    value: parseInt(d.value),
    classification: d.value_classification,
  }));
}

// ─── FRED (via macroResolver) ────────────────────────────────────────────────
//
// FRED's API does not send CORS headers, so direct browser calls fail.
// macroResolver routes through:
//   1. fredProxy (reads pre-baked snapshot.json from /public — populated by GitHub Actions)
//   2. alphaVantage (live fallback for CPI, M2, ICSA)
//   3. treasuryGov (live fallback for TGA, RRP)
//
// Series only available via FRED proxy (HY spread, breakevens, 5Y5Y, NFCI, Fed Assets,
// Fed Reserves) will return [] if the snapshot hasn't been built yet — the regime
// engine has graceful degradation for missing series.

export async function fetchFredSeries(seriesId, limit = 104) {
  const { series } = await fetchAllMacro();
  return series[seriesId] || [];
}

// FRED series to fetch
const FRED_SERIES = {
  // Liquidity
  M2SL: { id: 'M2SL', name: 'M2 Money Supply', limit: 104 },
  WALCL: { id: 'WALCL', name: 'Fed Assets', limit: 104 },
  WTREGEN: { id: 'WTREGEN', name: 'Treasury General', limit: 104 },
  RRPONTSYD: { id: 'RRPONTSYD', name: 'Reverse Repos', limit: 104 },
  NFCI: { id: 'NFCI', name: 'Fin Conditions', limit: 104 },
  WRESBAL: { id: 'WRESBAL', name: 'Fed Reserves', limit: 104 },

  // Growth
  ICSA: { id: 'ICSA', name: 'Jobless Claims', limit: 52 },
  BAMLH0A0HYM2: { id: 'BAMLH0A0HYM2', name: 'HY Spread', limit: 365 },

  // Inflation
  T10YIE: { id: 'T10YIE', name: '10Y Breakeven', limit: 365 },
  T5YIFR: { id: 'T5YIFR', name: '5Y5Y Fwd Inflation', limit: 365 },
  CPIAUCSL: { id: 'CPIAUCSL', name: 'CPI YoY', limit: 60 },
};

export async function fetchAllFredData() {
  // Delegate to macroResolver — it handles all the fallback logic.
  const { series, available } = await fetchAllMacro();

  // Compute derived FED_NET_LIQ series
  if (series.WALCL?.length && series.WTREGEN?.length && series.RRPONTSYD?.length) {
    series.FED_NET_LIQ = computeNetLiquidity(series);
  }

  return { series, fredAvailable: available };
}

// ─── Massive API (REPLACED) ────────────────────────────────────────────────────
//
// The original Massive/Polygon direct fetchers are replaced with sourceResolver calls.
// They still work (kept for backward compat with any external callers) but now route
// through CoinGecko/Hyperliquid/Bybit/etc. — no API key needed.
//
// Audit F-14-d-17 (2026-08-26): fetchMassiveCryptoOHLC + fetchMassiveForexOHLC
// removed — zero callers across src/. They were backward-compat shims for the
// pre-CoinGecko era; resolver.fetchCandles is now the canonical fetch path.

// ─── Main Data Fetcher ─────────────────────────────────────────────────────────

export async function fetchAllRegimeData() {
  try {
    const errors = {};

    // Fetch all sources in parallel with safe fallbacks
    const [
    binanceBTC,
    binanceETH,
    binanceETHBTC,
    binanceSOL,
    binanceBNB,
    binanceLINK,
    binanceDOGE,
    fearGreed,
    krakenGold,
    krakenBTC,
    krakenETH,
    coingeckoGlobal,
    coingeckoBTC,
    coingeckoETH,
    fredData,
  ] = await Promise.allSettled([
    // Binance OHLCV
    fetchBinanceKlines('BTCUSDT', '1d', 365),
    fetchBinanceKlines('ETHUSDT', '1d', 365),
    fetchBinanceKlines('ETHBTC', '1d', 365),
    fetchBinanceKlines('SOLUSDT', '1d', 365),
    fetchBinanceKlines('BNBUSDT', '1d', 365),
    fetchBinanceKlines('LINKUSDT', '1d', 365),
    fetchBinanceKlines('DOGEUSDT', '1d', 365),

    // Fear & Greed
    fetchFearGreed(90),

    // Kraken Gold
    fetchKrakenOHLC('XAUUSD', 1440),

    // Kraken BTC/ETH (backup)
    fetchKrakenOHLC('XXBTZUSD', 1440),
    fetchKrakenOHLC('XETHZUSD', 1440),

    // CoinGecko Global
    fetchCoinGeckoGlobal(),

    // CoinGecko BTC/ETH market charts
    fetchCoinMarketChart('bitcoin', 365),
    fetchCoinMarketChart('ethereum', 365),

    // FRED
    fetchAllFredData(),
  ]);

  // Process results
  const btcPrices = binanceBTC.status === 'fulfilled' ? binanceBTC.value : [];
  const ethPrices = binanceETH.status === 'fulfilled' ? binanceETH.value : [];
  const ethBtcPrices = binanceETHBTC.status === 'fulfilled' ? binanceETHBTC.value : [];
  const solPrices = binanceSOL.status === 'fulfilled' ? binanceSOL.value : [];
  const bnbPrices = binanceBNB.status === 'fulfilled' ? binanceBNB.value : [];
  const linkPrices = binanceLINK.status === 'fulfilled' ? binanceLINK.value : [];
  const dogePrices = binanceDOGE.status === 'fulfilled' ? binanceDOGE.value : [];
  const fgData = fearGreed.status === 'fulfilled' ? fearGreed.value : [];
  const goldPrices = krakenGold.status === 'fulfilled' ? krakenGold.value : [];
  const krakenBTCPrices = krakenBTC.status === 'fulfilled' ? krakenBTC.value : [];
  const krakenETHPrices = krakenETH.status === 'fulfilled' ? krakenETH.value : [];
  // CoinGecko chart shape: { prices: [ts, value][], marketCaps: [ts, value][] }
  type CgChart = { prices?: [number, number][]; marketCaps?: [number, number][] };
  const cgGlobal = coingeckoGlobal.status === 'fulfilled' ? coingeckoGlobal.value : {} as Record<string, number>;
  const cgBTC = coingeckoBTC.status === 'fulfilled' ? coingeckoBTC.value : {} as CgChart;
  const cgETH = coingeckoETH.status === 'fulfilled' ? coingeckoETH.value : {} as CgChart;
  const fred = fredData.status === 'fulfilled' ? fredData.value : { series: {}, fredAvailable: false };

  // Track data availability
  const sources = {
    btc: btcPrices.length > 0 ? 'BINANCE' : (krakenBTCPrices.length > 0 ? 'KRAKEN' : 'OFFLINE'),
    eth: ethPrices.length > 0 ? 'BINANCE' : (krakenETHPrices.length > 0 ? 'KRAKEN' : 'OFFLINE'),
    gold: goldPrices.length > 0 ? 'KRAKEN' : 'OFFLINE',
    fearGreed: fgData.length > 0 ? 'ALTERNATIVE' : 'OFFLINE',
    fred: fred.fredAvailable ? 'FRED' : 'OFFLINE',
  };

  // Extract price series (arrays of numbers)
  const extractPrices = (arr) => arr.map(c => c.close);
  const extractVolumes = (arr) => arr.map(c => c.volume);
  const extractTimes = (arr) => arr.map(c => c.time);

  // Use Binance BTC if available, else Kraken
  const btcPriceSeries = extractPrices(btcPrices.length > 0 ? btcPrices : krakenBTCPrices);
  const btcTimeSeries = extractTimes(btcPrices.length > 0 ? btcPrices : krakenBTCPrices);
  const btcVolumeSeries = extractVolumes(btcPrices.length > 0 ? btcPrices : krakenBTCPrices);

  const ethPriceSeries = extractPrices(ethPrices.length > 0 ? ethPrices : krakenETHPrices);
  const ethTimeSeries = extractTimes(ethPrices.length > 0 ? ethPrices : krakenETHPrices);

  const goldPriceSeries = extractPrices(goldPrices);
  const goldTimeSeries = extractTimes(goldPrices);

  // ETH/BTC ratio from Binance
  const ethBtcRatioSeries = ethBtcPrices.length > 0
    ? ethBtcPrices.map(c => c.close)
    : [];

  // CoinGecko derived data
  const btcDomSeries = [];
  const ethDomSeries = [];
  const usdtDomSeries = [];

  if (cgGlobal.btcDominance && cgBTC.prices?.length) {
    // Audit F-14-d-7 + F-14-d-15 (2026-08-26):
    //
    // Previous code: `totalCap = btcCap + ethCap + totalCapSeries[i] * 0.1`
    // where `totalCapSeries` was actually cgBTC.marketCaps (BTC's own cap,
    // NOT the total market cap — the variable name was misleading). The
    // `* 0.1` term double-counted 10% of BTC's own cap as "all other alts",
    // inflating the denominator and producing BTC.D ~70% vs actual ~50%.
    //
    // Now: total cap is just BTC + ETH. We don't have a historical total
    // market cap series from CoinGecko (only the current value via
    // cgGlobal.totalMarketCap), so the historical dominance series will
    // overestimate BTC.D by ~5-15% vs CoinGecko's published dominance
    // (because alts aren't in the denominator). This is documented as a
    // known limitation; the current value (btcDominanceCurrent) is
    // accurate.
    //
    // Hardcoded supply magic numbers (19.5M BTC, 120M ETH) are extracted
    // as named constants — they will diverge 5-10% from actual over
    // several years as new coins are mined / issued. TODO: replace with
    // CoinGecko circulating_supply from cgBTC/cgETH market data.
    const BTC_CIRCULATING_SUPPLY_FALLBACK = 19_500_000;   // ~Aug 2026 supply
    const ETH_CIRCULATING_SUPPLY_FALLBACK = 120_000_000;  // ~Aug 2026 supply

    const btcPricesArr = cgBTC.prices.map(p => p[1]);
    const btcMarketCapSeries = cgBTC.marketCaps?.map(m => m[1]) ?? [];
    const ethPricesArr = cgETH.prices?.map(p => p[1]) ?? [];

    // Approximate dominance over time (simplified)
    for (let i = 0; i < btcPricesArr.length; i++) {
      const btcCap = btcMarketCapSeries[i] ?? btcPricesArr[i] * BTC_CIRCULATING_SUPPLY_FALLBACK;
      const ethCap = ethPricesArr[i]
        ? (cgETH.marketCaps?.[i]?.[1] ?? ethPricesArr[i] * ETH_CIRCULATING_SUPPLY_FALLBACK)
        : 0;
      // Total cap = BTC + ETH only (alts omitted — see note above).
      const totalCap = btcCap + ethCap;

      const btcDom = (btcCap / totalCap) * 100;
      const ethDom = (ethCap / totalCap) * 100;
      const usdtDom = Math.max(0, 100 - btcDom - ethDom);

      btcDomSeries.push(btcDom);
      ethDomSeries.push(ethDom);
      usdtDomSeries.push(usdtDom);
    }
  }

  // Fear & Greed series
  const fearGreedSeries = fgData.map(d => d.value);
  const fearGreedTimes = fgData.map(d => d.time);

  return {
    // Price series
    btcPrice: btcPriceSeries,
    btcTime: btcTimeSeries,
    btcVolume: btcVolumeSeries,
    ethPrice: ethPriceSeries,
    ethTime: ethTimeSeries,
    ethBtcRatio: ethBtcRatioSeries,
    solPrice: extractPrices(solPrices),
    bnbPrice: extractPrices(bnbPrices),
    linkPrice: extractPrices(linkPrices),
    dogePrice: extractPrices(dogePrices),
    goldPrice: goldPriceSeries,
    goldTime: goldTimeSeries,

    // Dominance
    btcDominance: btcDomSeries,
    ethDominance: ethDomSeries,
    usdtDominance: usdtDomSeries,

    // Global data
    btcDominanceCurrent: cgGlobal.btcDominance,
    ethDominanceCurrent: cgGlobal.ethDominance,
    usdtDominanceCurrent: cgGlobal.usdtDominance,
    totalMarketCap: cgGlobal.totalMarketCap,
    totalVolume: cgGlobal.totalVolume,

    // Fear & Greed
    fearGreed: fearGreedSeries,
    fearGreedTime: fearGreedTimes,

    // FRED data
    fred: fred.series,
    fredAvailable: fred.fredAvailable,

    // Source tracking
    sources,

    // Timestamps
    lastUpdated: new Date().toISOString(),
  };
  } catch (err) {
    console.error('fetchAllRegimeData error:', err);
    // Return empty data on error so page doesn't crash
    return {
      btcPrice: [],
      btcTime: [],
      btcVolume: [],
      ethPrice: [],
      ethTime: [],
      ethBtcRatio: [],
      solPrice: [],
      bnbPrice: [],
      linkPrice: [],
      dogePrice: [],
      goldPrice: [],
      goldTime: [],
      btcDominance: [],
      ethDominance: [],
      usdtDominance: [],
      btcDominanceCurrent: 0,
      ethDominanceCurrent: 0,
      usdtDominanceCurrent: 0,
      totalMarketCap: 0,
      totalVolume: 0,
      fearGreed: [],
      fearGreedTime: [],
      fred: {},
      fredAvailable: false,
      sources: {
        btc: 'OFFLINE',
        eth: 'OFFLINE',
        gold: 'OFFLINE',
        fearGreed: 'OFFLINE',
        fred: 'OFFLINE',
      },
      lastUpdated: new Date().toISOString(),
    };
  }
}
