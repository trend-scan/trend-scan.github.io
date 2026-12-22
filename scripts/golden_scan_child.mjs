/**
 * golden_scan_child.mjs — one-off child for engine-touching TEST cases
 * (spawned by engine_goldens.test.js). Same isolation rationale as
 * golden_edge_child.mjs: the engines and their source modules hold
 * module-level caches (tradfiScanEngine._snapCache, binancePerps._universe
 * with a 10-min TTL, okx module caches) that make two in-process scans see
 * different state. One fresh node process per scan case = deterministic.
 *
 * argv[2] = case name. Prints one JSON line to stdout.
 *   gatesOn       → runTradFiScan golden settings, gates on  → { symbols }
 *   gatesOff      → same, gates + RSI off                    → { symbols }
 *   rsiUnbounded  → gates off, rsi off                       → { symbols }
 *   rsiImpossible → gates off, rsiMax -100                   → { symbols }
 *   boardMetrics  → computeMetrics on recorded okx BTC candles → { metrics }
 */

process.env.TRENDSCAN_HTTP_MODE = 'replay';
const which = process.argv[2];
if (!which) { console.error('usage: golden_scan_child.mjs <case>'); process.exit(2); }

const { installFetchShim } = await import('./http_replay.mjs');
installFetchShim();

const BASE = {
  timeframe: '1D', exchange: 'binance_perps',
  fastType: 'ema', emaFast: 21, midType: 'ema', emaMid: 50, slowType: 'ema', emaSlow: 200,
  priceAboveSlowEnabled: true, fastAboveMidEnabled: true,
  minVolumeEnabled: false, minVolume: 0,
  rsiEnabled: true, rsiPeriod: 14, rsiTimeframe: null, rsiMin: null, rsiMax: null,
  concurrency: 10,
};

if (which === 'boardMetrics') {
  const { computeMetrics } = await import('../src/lib/board/boardEngine.js');
  const okx = await import('../src/lib/scanner/sources/okxTradfi.js');
  const btc = await okx.fetchCandles('BTC', '1D', 300);
  const metrics = computeMetrics(btc);
  process.stdout.write(JSON.stringify({ candles: btc ? btc.length : 0, metrics }));
} else {
  const { runTradFiScan } = await import('../src/lib/scanner/tradfiScanEngine.js');
  let settings;
  switch (which) {
    case 'gatesOn': settings = { ...BASE }; break;
    case 'gatesOff': settings = { ...BASE, priceAboveSlowEnabled: false, fastAboveMidEnabled: false, rsiEnabled: false }; break;
    case 'rsiUnbounded': settings = { ...BASE, priceAboveSlowEnabled: false, fastAboveMidEnabled: false, rsiEnabled: false }; break;
    case 'rsiImpossible': settings = { ...BASE, priceAboveSlowEnabled: false, fastAboveMidEnabled: false, rsiEnabled: true, rsiMax: -100 }; break;
    default: console.error('unknown case ' + which); process.exit(2);
  }
  const { results } = await runTradFiScan(settings, () => {});
  process.stdout.write(JSON.stringify({
    count: results.length,
    symbols: results.map((r) => r.symbol).sort(),
  }));
}
