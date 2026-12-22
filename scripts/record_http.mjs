/**
 * record_http.mjs — build the record-replay fixture set (P3, plan §8).
 *
 * Usage:
 *   node scripts/record_http.mjs [--force]
 *
 * Strategy per upstream (decided by reachability probe, 2026-12-22):
 *   - OKX www API: LIVE capture (works from this sandbox; recorded bytes
 *     are real). Covers okxTradfi candles + ticker used by the tradfi
 *     scanner's OKX-perp route and fetch24hChange.
 *   - Binance fapi: this sandbox's IP is BANNED (HTTP 418, shared egress)
 *     — live capture impossible. FIXTURES ARE SYNTHESIZED from the repo's
 *     own snapshot.tradfi.json daily OHLCV, in Binance's exact wire format
 *     (kline row = [openTime,o,h,l,c,v,closeTime,quoteVol,trades,tb,tq,i],
 *     exchangeInfo = TRADIFI_PERPETUAL contracts). Every synthesized
 *     fixture is marked provenance:"synthesized" with the source file +
 *     mapping documented in `meta` — plan §8 says fixtures are "never
 *     edited by hand"; these are machine-generated, regenerable, and
 *     re-recordable live once from an unbanned host (quarterly refresh).
 *   - snapshot.tradfi.json (the site-relative fetch engines make): also
 *     stored as a fixture so REPLAY mode serves it from the same store —
 *     keyed by the exact relative URL the engines call ('/snapshot.tradfi.json').
 *
 * Re-run quarterly or on upstream format change (plan §8). --force
 * overwrites existing fixtures; default skips (idempotent).
 */

process.env.TRENDSCAN_HTTP_MODE = 'live'; // before the shim import
const { saveFixture, fixtureKey, sourceForUrl } = await import('./http_replay.mjs');
const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
const { join } = await import('node:path');

const FORCE = process.argv.includes('--force');
const ROOT = new URL('..', import.meta.url).pathname;
const SNAPSHOT_TRADFI = join(ROOT, 'public', 'snapshot.tradfi.json');

const okxFixtures = [];
const synthFixtures = [];

function have(url, body = null) {
  const key = fixtureKey('GET', url, body);
  return existsSync(join(ROOT, 'tests', 'fixtures', 'http', sourceForUrl(url), `${key}.json`));
}

async function recordLive(url, label) {
  if (!FORCE && have(url)) { okxFixtures.push(`(cached) ${label}`); return true; }
  const res = await fetch(url, { headers: { 'User-Agent': 'TrendScan-fixture-recorder/1.0' } });
  const body = await res.text();
  if (!res.ok) { console.warn(`  ✗ LIVE ${label}: HTTP ${res.status} — skipped`); return false; }
  // NOTE: request body is null (GET) — `body` here is the RESPONSE text.
  // Do not pass it as the request body: fixtureKey(method|url|reqBody) must
  // match what replay-time lookups compute, or every replay misses.
  saveFixture({ method: 'GET', url, body: null, status: res.status, respBody: body, provenance: 'live', meta: { label } });
  okxFixtures.push(`LIVE ${label} (${body.length}B)`);
  return true;
}

function recordSynth(url, respBody, label, meta) {
  if (!FORCE && have(url)) { synthFixtures.push(`(cached) ${label}`); return; }
  saveFixture({ method: 'GET', url, body: null, status: 200, respBody: JSON.stringify(respBody), provenance: 'synthesized', meta: { label, ...meta } });
  synthFixtures.push(`SYNTH ${label}`);
}

// ── 1. snapshot.tradfi.json as a replayable fixture ─────────────────────────
{
  const url = '/snapshot.tradfi.json';
  if (FORCE || !have(url)) {
    const raw = readFileSync(SNAPSHOT_TRADFI, 'utf8');
    saveFixture({ method: 'GET', url, body: null, status: 200, respBody: raw, provenance: 'repo-snapshot', meta: { label: 'site snapshot.tradfi.json (verbatim repo file)' } });
    console.log('✓ snapshot.tradfi.json fixture (repo bytes, verbatim)');
  } else {
    console.log('(cached) snapshot.tradfi.json fixture');
  }
}

// ── 2. OKX live capture ──────────────────────────────────────────────────────
// The tradfi scanner's OKX route (okxTradfi.js) + fetch24hChange('okx_perps').
// Symbols = the 7 OKX tradfi tickers the engine actually supports.
console.log('── OKX live capture ──');
for (const sym of ['SPY', 'QQQ', 'NVDA', 'TSLA', 'AAPL', 'XAU', 'XAG']) {
  const instId = `${sym}-USDT-SWAP`;
  await recordLive(
    `https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=1D&limit=300`,
    `okx candles ${instId} 1D×300`,
  );
  await recordLive(
    `https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(instId)}`,
    `okx ticker ${instId}`,
  );
}
// One crypto perp too — exercises the okxCrypto path shapes identically.
await recordLive(
  'https://www.okx.com/api/v5/market/candles?instId=BTC-USDT-SWAP&bar=1D&limit=300',
  'okx candles BTC-USDT-SWAP 1D×300',
);

// ── 3. Binance fapi synthesized from snapshot.tradfi.json ────────────────────
// Wire format per Binance docs: klines rows are ARRAYS of strings/numbers:
// [openTime, open, high, low, close, volume, closeTime, quoteVol, trades,
//  takerBuyBase, takerBuyQuote, ignore]. Prices as strings (Binance sends
// strings; engines parseFloat every field — format-faithful).
console.log('── Binance fapi synthesis (from snapshot.tradfi.json) ──');
const snap = JSON.parse(readFileSync(SNAPSHOT_TRADFI, 'utf8'));
const tradfiOhlcv = snap.tradfi_ohlcv || {};

// 3a. exchangeInfo: declare exactly the snapshot's symbols as
//     TRADIFI_PERPETUAL (USDT-quoted) + BTC/ETH as PERPETUAL (the engine
//     calls getTradfiPerpSymbols() before every scan; its universe fetch
//     must succeed or every asset falls back to snapshot mode — which
//     would silently shrink the golden's coverage).
const symbols = Object.keys(tradfiOhlcv).map((s) => ({
  symbol: `${s}USDT`,
  status: 'TRADING',
  contractType: 'TRADIFI_PERPETUAL',
  baseAsset: s,
  quoteAsset: 'USDT',
}));
for (const s of ['BTC', 'ETH']) {
  symbols.push({ symbol: `${s}USDT`, status: 'TRADING', contractType: 'PERPETUAL', baseAsset: s, quoteAsset: 'USDT' });
}
recordSynth(
  'https://fapi.binance.com/fapi/v1/exchangeInfo',
  { symbols },
  'binance exchangeInfo (TRADIFI_PERPETUAL from snapshot symbols + BTC/ETH)',
  { source: 'public/snapshot.tradfi.json tradfi_ohlcv keys' },
);

// 3b. klines per snapshot symbol, 1d interval — recorded at the LIMIT THE
//     ENGINE ACTUALLY REQUESTS. analyzeTradFiAsset fetches
//     fetchCandles(symbol, source, timeframe, required, required) where
//     required = max(emaFast||21, emaMid||50, emaSlow||200, 7·candlesPerDay)
//     (tradfiScanEngine.js:105-127) — for the golden settings
//     (ema 21/50/200, 1D) that is 200. binancePerps clamps to its 1500 API
//     max, and the URL carries the clamped number, so we MUST record with
//     the same clamp or the replay key misses (observed: recorded at 250,
//     engine asked 200 → tradfiScan golden captured 0 results).
const KLINES_LIMIT = 200;  // = golden settings' `required`; keep in sync
for (const [sym, candles] of Object.entries(tradfiOhlcv)) {
  const klines = candles.map((c) => [
    c.t, String(c.o), String(c.h), String(c.l), String(c.c), String(c.v),
    c.t + 86399999, String((c.v || 0) * c.c), 1000, String((c.v || 0) / 2), String(((c.v || 0) / 2) * c.c), 0,
  ]);
  recordSynth(
    `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(`${sym}USDT`)}&interval=1d&limit=${KLINES_LIMIT}`,
    klines,
    `binance klines ${sym}USDT 1d×${candles.length}`,
    { source: `snapshot.tradfi.json tradfi_ohlcv.${sym}` },
  );
}
// BTC/ETH PERPETUAL klines for the crypto-path fixtures.
for (const sym of ['BTC', 'ETH']) {
  const src = tradfiOhlcv[sym] || tradfiOhlcv['SPX'];
  const klines = src.map((c) => [
    c.t, String(c.o), String(c.h), String(c.l), String(c.c), String(c.v),
    c.t + 86399999, String((c.v || 0) * c.c), 1000, String((c.v || 0) / 2), String(((c.v || 0) / 2) * c.c), 0,
  ]);
  recordSynth(
    `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(`${sym}USDT`)}&interval=1d&limit=${KLINES_LIMIT}`,
    klines,
    `binance klines ${sym}USDT 1d×${src.length} (PERPETUAL)`,
    { source: sym in tradfiOhlcv ? `snapshot.tradfi.json tradfi_ohlcv.${sym}` : 'snapshot.tradfi.json tradfi_ohlcv.SPX (stand-in)' },
  );
}

// ── Summary ──────────────────────────────────────────────────────────────────
console.log(`\n${okxFixtures.length} OKX fixtures:`);
for (const l of okxFixtures) console.log(`  ${l}`);
console.log(`${synthFixtures.length} Binance synthesized fixtures:`);
for (const l of synthFixtures) console.log(`  ${l}`);
writeFileSync(join(ROOT, 'tests', 'fixtures', 'http', 'MANIFEST.json'), JSON.stringify({
  recordedAt: new Date().toISOString(),
  livePolicy: 'OKX live-captured from this sandbox; Binance fapi IP-banned here (HTTP 418, ban lifts ~2027) — synthesized from public/snapshot.tradfi.json in exact wire format; re-record live from an unbanned host quarterly (plan §8).',
  okx: okxFixtures.length,
  binanceSynth: synthFixtures.length,
}, null, 2) + '\n');
console.log('✓ MANIFEST.json written');
