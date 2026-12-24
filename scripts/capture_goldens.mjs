/**
 * capture_goldens.mjs — P3 golden captures (plan §7): run each engine on
 * fixed recorded inputs, commit the JSON outputs. These become the parity
 * oracle for the TS port (port criterion: byte-identical after
 * JSON-normalization on the same inputs).
 *
 * Usage:
 *   TRENDSCAN_HTTP_MODE=replay node scripts/capture_goldens.mjs   # write goldens
 *   node scripts/capture_goldens.mjs --check                      # verify only
 *
 * What's captured and what's deliberately NOT:
 *   1. regime goldens (pure functions — TRENDSCAN_HTTP_MODE=deny):
 *      - computeRegime on synthetic signal vectors (all-off, all-on,
 *        boundary scores ±0.15, mixed)
 *      - regimeCalculations primitives (adaptiveZ, impulseZ, yoyROC,
 *        classifyQuadrant, classifyLiquidity, weightedComposite,
 *        computeNowcast) on synthetic series with exact expected values
 *      - buildRegimeSignals on a synthetic board snapshot (benchmarks+themes)
 *   2. tradfiScan goldens (REPLAY fixtures):
 *      - full runTradFiScan on the recorded fixture set, results sorted
 *        canonically (symbol), volatile fields stripped (see VOLATILE)
 *      - gate-toggle variant: same inputs, gates off → superset of matches
 *      - synthetic edges: empty snapshot section, single-row candle sets,
 *        missing symbol, zero-volume candle set (starved engine paths)
 *   3. watchlist goldens (REPLAY fixtures):
 *      - computeMetrics (boardEngine) on the recorded BTC candles
 *      - resolveWatchlistTradfi on recorded tradfi snapshot entries
 *
 * VOLATILE fields (stripped from goldens, never parity-checked):
 *   - tradfiScan: `duration` (wall clock), progress `updatedAt` (clock),
 *     RSI/EMA are NOT volatile (deterministic on same candles).
 *   - The concurrency pool makes `results` arrive unordered; the golden
 *     sorts by symbol so run order can't churn the oracle.
 *   - watchlist cache timestamps — the engine's _candleCache (60s TTL)
 *     is bypassed by a fresh import each capture (module-level cache).
 *
 * Golden layout: tests/golden/<engine>.json = { engine, capturedAt,
 *   mode, inputs: {...what was fed}, output: {...} } — inputs inline so
 *   the parity test can replay EXACTLY what this capture saw.
 */

process.env.TRENDSCAN_HTTP_MODE = 'replay';
const { installFetchShim } = await import('./http_replay.mjs');
installFetchShim();

const { writeFileSync, existsSync, readFileSync, mkdirSync } = await import('node:fs');
const { join } = await import('node:path');
const ROOT = new URL('..', import.meta.url).pathname;
const GOLDEN_DIR = join(ROOT, 'tests', 'golden');
mkdirSync(GOLDEN_DIR, { recursive: true });

// Hermetic input (2026-12-23): the parity goldens read
// public/snapshot.tradfi.json directly — gitignored on main since P4/P9,
// so every fresh checkout failed the goldens test before CI could even
// start (engine_goldens.test.js, fresh-clone reproduced 2026-12-23).
// Single source of truth: the committed replay fixture that the engines
// themselves replay for '/snapshot.tradfi.json' in replay mode — same
// bytes, so goldens are hermetic by construction.
const SHARD_FIXTURE_PATH = join(ROOT, 'tests', 'fixtures', 'http', 'misc', 'dc0f44cd28c96c4de5fc39b07b0bd2246eca51a5.json');
const SHARD_BYTES = JSON.parse(readFileSync(SHARD_FIXTURE_PATH, 'utf8')).body;

const CHECK_ONLY = process.argv.includes('--check');
let mismatches = 0;

function putGolden(name, payload) {
  payload.capturedAt = new Date().toISOString();
  payload.mode = process.env.TRENDSCAN_HTTP_MODE;
  const path = join(GOLDEN_DIR, `${name}.json`);
  const canon = (o) => JSON.stringify(sortKeys(o), null, 1) + '\n';
  if (CHECK_ONLY) {
    if (!existsSync(path)) { console.error(`✗ ${name}: golden missing`); mismatches++; return; }
    const cur = JSON.parse(readFileSync(path, 'utf8'));
    // compare canonically, ignoring capturedAt (timestamps churn by design)
    const a = { ...cur, capturedAt: null };
    const b = { ...payload, capturedAt: null };
    if (canon(a) !== canon(b)) {
      console.error(`✗ ${name}: DRIFT — capture differs from committed golden`);
      mismatches++;
    } else {
      console.log(`✓ ${name}: matches committed golden`);
    }
  } else {
    writeFileSync(path, canon(payload));
    console.log(`✓ wrote tests/golden/${name}.json`);
  }
}

function sortKeys(o) {
  if (Array.isArray(o)) return o.map(sortKeys);
  if (o && typeof o === 'object') {
    const r = {};
    for (const k of Object.keys(o).sort()) r[k] = sortKeys(o[k]);
    return r;
  }
  return o;
}

// ═══ 1. REGIME GOLDENS (pure; deny network to prove it) ══════════════════════
{
  const prev = process.env.TRENDSCAN_HTTP_MODE;
  process.env.TRENDSCAN_HTTP_MODE = 'deny';
  const { computeRegime, buildRegimeSignals, scoreToGauge, REGIME_LABELS } =
    await import('../src/lib/regime/regimeEngine.ts');
  const calc = await import('../src/lib/regime/regimeCalculations.ts');
  process.env.TRENDSCAN_HTTP_MODE = prev;

  const signalVectors = {
    allOff:  { btcTrend: -1, ethTrend: -1, altBreadth: 0, btcDominance: 0.9, marketBreadth: 0, dollarFlow: -1, volatility: 1 },
    allOn:   { btcTrend: 1, ethTrend: 1, altBreadth: 1, btcDominance: 0.1, marketBreadth: 1, dollarFlow: 1, volatility: 0 },
    neutral: { btcTrend: 0, ethTrend: 0, altBreadth: 0.5, btcDominance: 0.5, marketBreadth: 0.5, dollarFlow: 0, volatility: 0.5 },
    boundaryPos: { btcTrend: 0.75, ethTrend: 0.5, altBreadth: 0.5, btcDominance: 0.5, marketBreadth: 0.5, dollarFlow: 0, volatility: 0.5 },
    mixedBull: { btcTrend: 0.9, ethTrend: 0.2, altBreadth: 0.35, btcDominance: 0.62, marketBreadth: 0.55, dollarFlow: 0.4, volatility: 0.3 },
    mixedBear: { btcTrend: -0.4, ethTrend: -0.6, altBreadth: 0.28, btcDominance: 0.71, marketBreadth: 0.32, dollarFlow: -0.5, volatility: 0.72 },
  };
  const regimeOut = {};
  for (const [k, v] of Object.entries(signalVectors)) regimeOut[k] = computeRegime(v);

  // Deterministic synthetic series for calculation primitives:
  // a gentle trend + a sine wiggle — no randomness anywhere.
  const trend = Array.from({ length: 400 }, (_, i) => 100 + i * 0.5 + 10 * Math.sin(i / 9));
  const flat = Array.from({ length: 400 }, () => 100);
  const calcOut = {
    adaptiveZTrend: calc.adaptiveZ(trend),
    adaptiveZFlat: calc.adaptiveZ(flat),
    impulseZTrend: calc.impulseZ(trend),
    yoyRocTrend: calc.yoyROC(trend),
    pctRocTrend: calc.pctROC(trend),
    currentEmaTrend: calc.currentEMA(trend, 50),
    smaTrend: calc.sma(trend, 20),
    weightedComposite: calc.weightedComposite([{ score: 0.8, weight: 2 }, { score: -0.3, weight: 1 }, { score: 0.1, weight: 0 }]),
    computeNowcast: calc.computeNowcast(Array.from({ length: 60 }, (_, i) => Math.sin(i / 6) + (i > 40 ? 0.5 : 0))),
    // classifyQuadrant/Liquidity live on a 0-100 scale around MIDLINE=50
    // with BAND=5 (regimeCalculations.js) — inputs must span all branches.
    classifyQuadrant: [calc.classifyQuadrant(60, 40), calc.classifyQuadrant(60, 60), calc.classifyQuadrant(40, 60), calc.classifyQuadrant(40, 40), calc.classifyQuadrant(50, 50)],
    classifyLiquidity: [calc.classifyLiquidity(60), calc.classifyLiquidity(50), calc.classifyLiquidity(40)],
    scoreToGauge: [scoreToGauge(0.9), scoreToGauge(-0.9), scoreToGauge(0.05)],
  };

  // buildRegimeSignals on a synthetic board snapshot (benchmarks + themes).
  const board = {
    benchmarks: [
      { symbol: 'BTC', sparkline: trend.slice(-90), change24h: 1.2 },
      { symbol: 'ETH', sparkline: trend.slice(-90).map((v) => v * 0.8), change24h: -0.4 },
      { symbol: 'DXY', sparkline: flat.slice(-90), change24h: 0.01 },
    ],
    themes: [{ id: 'ai', assets: [{ symbol: 'FET', sparkline: trend.slice(-60), change24h: 2 }] }],
  };
  const regimeSignalsOut = buildRegimeSignals(board);

  putGolden('regime', {
    engine: 'regime/regimeEngine + regime/regimeCalculations',
    inputs: { signalVectors, seriesShape: '100 + i*0.5 + 10*sin(i/9), i<400 (deterministic)' },
    output: { computeRegime: regimeOut, calculations: calcOut, buildRegimeSignals: regimeSignalsOut },
  });
}

// ═══ 1z. CRYPTO SCANNER GOLDEN (analyzeAsset on replay candles) ══════════════
// Review finding 3 (2026-12-23): the TS port's goldens covered the tradfi
// scanner and the board engines but NOT the main crypto scanner's
// analyzeAsset — the most-executed engine on the site ran untested
// through the port. Pin it on the committed BTC replay candles: the full
// technical chain (EMA warmup math at the 600 depth, VWAP, RSI, sparkline,
// gates) on fixed inputs. Universe/OI plumbing stays out — those are data
// plumbing with their own fixtures, not port-risk math.
{
  const { analyzeAsset } = await import('../src/lib/scanner/scanEngine.ts');
  const okx = await import('../src/lib/scanner/sources/okxTradfi.ts');
  const candles = await okx.fetchCandles('BTC', '1D', 300);
  const asset = { symbol: 'BTC', name: 'Bitcoin', tags: [], rank: 1 };
  // Gates OFF: the golden pins the MATH (EMA warmup at 600-bar depth, VWAP,
  // RSI, sparkline, change24h, rVol), not the market's direction — the
  // replay fixture is a real bearish tape (BTC 45.0k < EMA200 68.9k), so
  // gates-on would pin null and test nothing. The gate semantics themselves
  // are pinned by golden_scan_child.mjs's tradfi cases (gatesOn/gatesOff/
  // rsiImpossible) and scan_depth.test.js.
  // rsiMin/rsiMax stay null on purpose: this exact shape (RSI enabled,
  // bounds unset — the UI default) used to reject every asset via
  // `rsi <= null` (fixed 2026-12-23); the golden now pins the null-bounds
  // semantics too.
  const settings = {
    fastType: 'ema', emaFast: 21,
    midType: 'ema', emaMid: 100,
    slowType: 'ema', emaSlow: 200,
    exchange: 'okx_perps', timeframe: '1D',
    priceAboveSlowEnabled: false, fastAboveMidEnabled: false,
    minVolumeEnabled: false, minVolume: 0, minMarketCapEnabled: false, minMarketCap: 0,
    rsiEnabled: true, rsiPeriod: 14, rsiTimeframe: null, rsiMin: null, rsiMax: null,
    chainFilter: null, sectorFilter: null, maxSupplyFilter: 0,
  };
  const out = await analyzeAsset(asset, settings, null, null);
  putGolden('cryptoScan', {
    engine: 'scanner/scanEngine.analyzeAsset (BTC 1D replay candles, full technical chain)',
    inputs: { asset, settings, candlesFrom: 'tests/fixtures/http/okx BTC-USDT-SWAP 1D×300 (live-captured)' },
    output: out && typeof out === 'object'
      ? { ...out, sparkline: `<${out.sparkline?.length ?? 0} values>` }  // sparkline is derivable; keep golden lean
      : out,
  });
}

// ═══ 1z-2. CRYPTO SCANNER DEPTH GOLDEN (1H + 30m default settings) ═══════════
// Review R1 (2026-12-24): the cryptoScan golden passed while 1H and 30m
// returned NOTHING with default settings — the 30-day VWAP needs 720/1440
// bars and the fetcher asked for 600. Coverage gap: no golden ran a
// default-settings case on a timeframe whose `required` exceeds the fetch
// depth. These two cases pin exactly that, on every replay:
//   - the engine asks for >= required (a too-shallow ask hits the
//     `required` gate and returns null → golden catches the regression);
//   - the full math (30d VWAP on 720/1440 bars, EMAs, sparkline) runs.
//
// Deterministic synthetic fixtures (same discipline as the binance_perps
// synth set): a monotonic rise, 200 + 0.01/bar toward the newest, saved
// with provenance "synthesized". The URL set is the exact paging sequence
// the okx_perps fetcher produces (page 1 no cursor, after=<oldest ts>
// pages at 300/req on /market/candles, then /market/history-candles at
// 100/req once market runs dry) — so any depth regression that changes
// WHAT the engine asks either misses a fixture (REPLAY MISS, fail-closed)
// or changes the served history and moves the golden.
{
  const { saveFixture } = await import('./http_replay.mjs');
  const { analyzeAsset: analyzeAsset2 } = await import('../src/lib/scanner/scanEngine.ts');
  const { _resetCandleCacheForTests } = await import('../src/lib/scanner/candleCache.ts');

  const CASES = [
    { name: '1H', bar: '1H', stepMs: 3600 * 1000, bars: 720 },       // 30d VWAP = 720
    { name: '30m', bar: '30m', stepMs: 30 * 60 * 1000, bars: 1440 }, // 30d VWAP = 1440
  ];
  const OUT = {};
  for (const c of CASES) {
    // Synthesize `bars` candles ending at a FIXED anchor ts — no Date.now:
    // the URL set must be stable forever or fixtures stop matching.
    const ANCHOR = 1734000000000;
    const STEP = c.stepMs;
    const oldest = ANCHOR - (c.bars - 1) * STEP;
    const rowsAll = [];
    for (let i = 0; i < c.bars; i++) {
      const ts = oldest + i * STEP;
      const close = 200 + i * 0.01;
      rowsAll.push([String(ts), '199', String(close + 1), String(close - 1), String(close), '1000', '1000', '100000', '1']);
    }
    const mkBody = (rows) => JSON.stringify({ code: '0', data: rows.slice().reverse() }); // newest-first
    // ETH, not BTC: the instrument/ticker fixture URLs are symbol-level and
    // must not collide with the BTC fixtures the other goldens replay.
    const inst = 'ETH-USDT-SWAP';
    // Deterministic bodies mean a rewrite only churns recordedAt. In --check
    // mode the fixtures are already committed — skip writing so the check
    // never dirties the worktree (a dirty tree after `npm test` broke a
    // rebase once; never again).
    const saveFx = (fx) => { if (!CHECK_ONLY) saveFixture(fx); };

    // Serve rows in pages exactly as the real endpoints would, writing one
    // fixture per URL the fetcher will request.
    let served = 0;
    let after = null;
    while (served < c.bars) {
      const take = Math.min(300, c.bars - served);
      const pageRows = rowsAll.slice(served, served + take);
      let url = `https://www.okx.com/api/v5/market/candles?instId=${inst}&bar=${c.bar}&limit=300`;
      if (after) url += `&after=${after}`;
      saveFx({ method: 'GET', url, body: null, status: 200, respBody: mkBody(pageRows), provenance: 'synthesized', meta: { label: `R1 depth golden ${c.name} market page`, bars: take } });
      served += take;
      after = pageRows[0][0];
      if (take < 300) break;
      if (served >= 1440) break;   // the market endpoint's row wall → fetcher falls to history
    }
    if (served < c.bars) {
      let hAfter = after;
      while (served < c.bars) {
        const take = Math.min(100, c.bars - served);
        const pageRows = rowsAll.slice(served, served + take);
        const url = `https://www.okx.com/api/v5/market/history-candles?instId=${inst}&bar=${c.bar}&limit=100&after=${hAfter}`;
        saveFx({ method: 'GET', url, body: null, status: 200, respBody: mkBody(pageRows), provenance: 'synthesized', meta: { label: `R1 depth golden ${c.name} history page`, bars: take } });
        served += take;
        hAfter = pageRows[0][0];
        if (take < 100) break;
      }
    }
    // instruments + ticker fixtures for the okx_perps path. The instruments
    // fixture EXTENDS the committed one (same URL — process-global key:
    // loadOKXPerpsInstruments caches per module) rather than replacing it,
    // so the other goldens' tradfi entries keep replaying unchanged.
    {
      const committed = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/http/okx/333e2f48ee88a1aa5763be07732158c3dc6f2566.json'), 'utf8'));
      const committedIds = JSON.parse(committed.body).data;
      const merged = committedIds.some(i => i.instId === inst)
        ? committedIds
        : [...committedIds, { instId: inst, settleCcy: 'USDT', state: 'live' }];
      saveFx({ method: 'GET', url: 'https://www.okx.com/api/v5/public/instruments?instType=SWAP', body: null, status: 200, respBody: JSON.stringify({ code: '0', data: merged }), provenance: 'synthesized', meta: { label: 'R1 depth golden instruments (committed set + ETH)', source: 'extends committed fixture 333e2f48' } });
    }
    saveFx({ method: 'GET', url: `https://www.okx.com/api/v5/market/ticker?instId=${inst}`, body: null, status: 200, respBody: JSON.stringify({ code: '0', data: [{ last: '207.19', open24h: '200' }] }), provenance: 'synthesized', meta: { label: 'R1 depth golden ticker' } });

    // Run the engine in replay mode over exactly these fixtures.
    const prevMode = process.env.TRENDSCAN_HTTP_MODE;
    process.env.TRENDSCAN_HTTP_MODE = 'replay';
    _resetCandleCacheForTests();
    const settings = {
      fastType: 'ema', emaFast: 21,
      midType: 'ema', emaMid: 100,
      slowType: 'vwap', vwapDays: 30,       // DEFAULT slow line — the R1 killer
      exchange: 'okx_perps', timeframe: c.name,
      priceAboveSlowEnabled: true, fastAboveMidEnabled: true,
      minVolumeEnabled: false, minVolume: 0, minMarketCapEnabled: false, minMarketCap: 0,
      rsiEnabled: false, rsiPeriod: 14, rsiTimeframe: '1D', rsiMin: 0, rsiMax: 100,
      chainFilter: 'All', sectorFilter: 'All', maxSupplyFilter: 0,
    };
    const asset = { symbol: 'ETH', name: 'Ethereum', tags: [], rank: 2 };
    const out = await analyzeAsset2(asset, settings, null, null);
    process.env.TRENDSCAN_HTTP_MODE = prevMode;
    OUT[c.name] = out && typeof out === 'object'
      ? { ...out, sparkline: `<${out.sparkline?.length ?? 0} values>`, candlesServed: c.bars }
      : out;
  }
  putGolden('cryptoScanDepth', {
    engine: 'scanner/scanEngine.analyzeAsset (ETH 1H×720 + 30m×1440 synthetic paged fixtures, DEFAULT settings incl. 30d VWAP)',
    inputs: {
      settings: 'DEFAULT_SETTINGS (Scanner.jsx) — slow line 30d VWAP, gates ON, okx_perps',
      candlesFrom: 'tests/fixtures/http/okx (synthesized, deterministic paging: market 300/req → history 100/req)',
    },
    output: OUT,
  });
}

// ═══ 2. TRADFI SCAN GOLDENS (replay fixtures) ════════════════════════════════
{
  const { runTradFiScan } = await import('../src/lib/scanner/tradfiScanEngine.ts');

  const BASE_SETTINGS = {
    timeframe: '1D',
    exchange: 'binance_perps',   // exercises the synthesized fapi route
    fastType: 'ema', emaFast: 21,
    midType: 'ema', emaMid: 50,
    slowType: 'ema', emaSlow: 200,
    priceAboveSlowEnabled: true,
    fastAboveMidEnabled: true,
    minVolumeEnabled: false, minVolume: 0,
    rsiEnabled: true, rsiPeriod: 14, rsiTimeframe: null, rsiMin: null, rsiMax: null,
    concurrency: 10,
  };

  const VOLATILE = new Set(['duration']);  // wall-clock; updatedAt only in progress events
  const canonResults = (rs) => sortKeys(rs.map((r) => {
    const c = { ...r };
    for (const v of VOLATILE) delete c[v];
    return c;
  }));

  // 2a. Full scan on recorded fixtures.
  const full = await runTradFiScan({ ...BASE_SETTINGS }, () => {});
  putGolden('tradfiScan', {
    engine: 'scanner/tradfiScanEngine.runTradFiScan',
    inputs: { settings: BASE_SETTINGS, fixtures: 'tests/fixtures/http (okx live + binance_perps synth + snapshot)' },
    output: { results: canonResults(full.results), meta: { returned: full.results.length } },
  });

  // 2b. Gate toggle: same inputs, gates OFF → every asset with enough
  //     candles must match (superset of 2a's survivors).
  const gatesOff = await runTradFiScan({
    ...BASE_SETTINGS, priceAboveSlowEnabled: false, fastAboveMidEnabled: false, rsiEnabled: false,
  }, () => {});
  putGolden('tradfiScanGatesOff', {
    engine: 'scanner/tradfiScanEngine.runTradFiScan (gates disabled)',
    inputs: { settings: { ...BASE_SETTINGS, priceAboveSlowEnabled: false, fastAboveMidEnabled: false, rsiEnabled: false } },
    output: { results: canonResults(gatesOff.results), meta: { returned: gatesOff.results.length } },
  });
}

// ═══ 2c. SYNTHETIC EDGES — fresh process per edge ════════════════════════════
// The engine's snapshot loader module-caches (_snapCache), and tradfiScan's
// universe fetch caches too. The only clean way to feed each edge its own
// bytes is a fresh node process. This parent process therefore:
//   1. writes each edge snapshot to tests/fixtures/http/edge-snapshots/,
//   2. spawns `node scripts/golden_edge_child.mjs <edgeName>` per edge
//      (child sets TRENDSCAN_EDGE_SNAPSHOT=<name> BEFORE importing the
//      engine — the child's fetch shim prefers an edge snapshot when that
//      env is set),
//   3. collects each child's JSON from stdout.
// Children run in snapshot exchange mode so no perp API is touched.
if (!process.env.TRENDSCAN_EDGE_CHILD) {
  const { spawnSync } = await import('node:child_process');
  const snapFxBody = JSON.parse(SHARD_BYTES);
  const edgeSnapshots = {
    emptySection: { tradfi_ohlcv: {} },
    singleRow: { tradfi_ohlcv: { SPX: snapFxBody.tradfi_ohlcv.SPX.slice(-1) } },
    missingSeries: { tradfi_ohlcv: { NOT_PRESENT: snapFxBody.tradfi_ohlcv.SPX.slice(-30) } },
    zeroVolume: { tradfi_ohlcv: { SPX: snapFxBody.tradfi_ohlcv.SPX.map((c) => ({ ...c, v: 0 })) } },
  };
  const edgeDir = join(ROOT, 'tests', 'fixtures', 'http', 'edge-snapshots');
  mkdirSync(edgeDir, { recursive: true });
  const edgeOut = {};
  for (const [name, snap] of Object.entries(edgeSnapshots)) {
    writeFileSync(join(edgeDir, `${name}.json`), JSON.stringify(snap));
    const child = spawnSync(process.execPath,
      ['--import', './scripts/esm-ext-hook-register.mjs', 'scripts/golden_edge_child.mjs', name],
      { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    if (child.status !== 0) {
      console.error(`✗ edge ${name}: child exited ${child.status}: ${(child.stderr || '').slice(-400)}`);
      process.exit(1);
    }
    edgeOut[name] = JSON.parse(child.stdout);
  }
  putGolden('tradfiScanEdges', {
    engine: 'scanner/tradfiScanEngine.runTradFiScan (synthetic edges, snapshot mode, one fresh process per edge)',
    inputs: { edgeShapes: Object.keys(edgeSnapshots) },
    output: edgeOut,
  });
}

// ═══ 3. WATCHLIST / BOARD GOLDENS (replay fixtures) ══════════════════════════
{
  const { computeMetrics } = await import('../src/lib/board/boardEngine.ts');
  const { resolveWatchlistTradfi } = await import('../src/lib/board/watchlistEngine.ts');

  // 3a. computeMetrics on recorded BTC candles (okx fixture, newest-last).
  const okx = await import('../src/lib/scanner/sources/okxTradfi.ts');
  const btcCandles = await okx.fetchCandles('BTC', '1D', 300);
  const metricsOut = computeMetrics(btcCandles);

  // 3b. resolveWatchlistTradfi on recorded snapshot entries.
  const tradData = JSON.parse(SHARD_BYTES);
  const tradOut = resolveWatchlistTradfi(['SPX', 'NET', 'MISSING'], tradData.tradfi_ohlcv);

  putGolden('board', {
    engine: 'board/boardEngine.computeMetrics + board/watchlistEngine.resolveWatchlistTradfi',
    inputs: {
      btcCandlesFrom: 'tests/fixtures/http/okx BTC-USDT-SWAP 1D×300 (live)',
      tradfiSymbols: ['SPX', 'NET', 'MISSING'],
    },
    output: { btcMetrics: metricsOut, tradfiRows: sortKeys(tradOut) },
  });
}

console.log(CHECK_ONLY
  ? (mismatches ? `\n${mismatches} GOLDEN DRIFT(S) — investigate before shipping` : '\nall goldens match')
  : '\ndone — commit tests/golden/ + tests/fixtures/http/');
process.exit(CHECK_ONLY ? (mismatches ? 1 : 0) : 0);
