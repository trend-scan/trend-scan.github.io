/**
 * golden_edge_child.mjs — child process for ONE synthetic-edge tradfi scan
 * (spawned by capture_goldens.mjs; P3 plan §7 "synthetic edge cases").
 *
 * Env contract:
 *   TRENDSCAN_HTTP_MODE=replay      — set by this file
 *   TRENDSCAN_EDGE_SNAPSHOT=<name>  — edge name; the fetch shim serves
 *                                      tests/fixtures/http/edge-snapshots/<name>.json
 *                                      for /snapshot.tradfi.json INSTEAD of the
 *                                      normal snapshot fixture.
 *
 * Prints one JSON object to stdout: { returned, symbols, skipped } — the
 * parent folds it into the tradfiScanEdges golden. A full-results dump is
 * unnecessary: the edge cases assert BEHAVIOR (how many survive, which
 * symbols, graceful degradation), and exact per-field values for survivors
 * are covered by the main tradfiScan golden on the real fixture set.
 */

process.env.TRENDSCAN_HTTP_MODE = 'replay';
const edge = process.argv[2];
if (!edge) { console.error('usage: golden_edge_child.mjs <edgeName>'); process.exit(2); }
process.env.TRENDSCAN_EDGE_SNAPSHOT = edge;

const { installFetchShim } = await import('./http_replay.mjs');
installFetchShim();

const { runTradFiScan } = await import('../src/lib/scanner/tradfiScanEngine.js');

const settings = {
  // Snapshot mode: engine must not touch any perp API — deterministic and
  // exercises exactly the snapshot path the edge cases target.
  timeframe: '1D',
  exchange: 'snapshot',
  fastType: 'ema', emaFast: 21,
  midType: 'ema', emaMid: 50,
  slowType: 'ema', emaSlow: 200,
  priceAboveSlowEnabled: true,
  fastAboveMidEnabled: true,
  minVolumeEnabled: false, minVolume: 0,
  rsiEnabled: true, rsiPeriod: 14, rsiTimeframe: null, rsiMin: null, rsiMax: null,
  concurrency: 5,
};

let completed = null;
const { results } = await runTradFiScan(settings, (p) => { if (p.phase === 'complete') completed = p; });

process.stdout.write(JSON.stringify({
  edge,
  returned: results.length,
  symbols: results.map((r) => r.symbol).sort(),
  completePhaseEmitted: completed != null,
  tradfiMeta: completed ? completed.tradfiMeta : null,
}));
