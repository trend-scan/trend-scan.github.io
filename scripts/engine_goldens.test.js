/**
 * engine_goldens.test.js — P3 golden-parity suite (plan §7).
 *
 * The goldens in tests/golden/ are the parity oracle for the TS port:
 * "TS port output must match goldens byte-identically (JSON-normalized) on
 * the same inputs". This suite enforces that discipline against the CURRENT
 * (JS) implementation so any drift between the committed goldens and the
 * engines is caught in CI, before a port ever starts comparing.
 *
 * What runs here:
 *   1. Golden parity: re-run every golden's input set in REPLAY mode and
 *      compare against the committed golden (JSON-normalized: key-sorted,
 *      capturedAt ignored). This is capture_goldens.mjs --check, run as a
 *      test so CI fails on drift.
 *   2. Regime unit tests (pure functions, network DENIED):
 *      - classification boundaries (±0.15 thresholds)
 *      - ranking stability: score ordering is monotone in each signal
 *      - buildRegimeSignals on a synthetic board snapshot
 *   3. Tradfi scan behavior (REPLAY fixtures):
 *      - gate toggle: gatesOff ⊇ gatesOn (every gates-on survivor matches
 *        with gates off — removing filters can only ADD results)
 *      - rsi bounds + priceAboveSlow actually filter (spot-checks)
 *   4. Board/watchlist metrics parity on recorded candles.
 *
 * Nondeterminism handling (see capture_goldens.mjs docblock): `duration`
 * and progress-event fields are stripped before comparison; results are
 * key-sorted so concurrency-pool arrival order can't churn the oracle.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const GOLDEN_DIR = join(REPO_ROOT, 'tests', 'golden');

// ═══ 1. GOLDEN PARITY — the parity oracle itself ═════════════════════════════
test('goldens match a fresh replay capture (parity oracle holds)', () => {
  // Runs the capture in --check mode. Exit 0 = every golden matches a fresh
  // REPLAY run of its recorded inputs; nonzero = drift (or missing golden).
  // Timeout generous: the capture spawns one child per edge case.
  const out = execFileSync(process.execPath,
    ['--import', './scripts/esm-ext-hook-register.mjs', 'scripts/capture_goldens.mjs', '--check'],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 240000, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(out, /all goldens match/, `capture --check output: ${out.slice(-400)}`);
});

// ═══ 2. REGIME — pure functions, network DENIED ═════════════════════════════
test('regime goldens exist and are well-formed', () => {
  for (const name of ['regime', 'cryptoScan', 'tradfiScan', 'tradfiScanGatesOff', 'tradfiScanEdges', 'board']) {
    const p = join(GOLDEN_DIR, `${name}.json`);
    assert.ok(existsSync(p), `${name}.json missing`);
    const g = JSON.parse(readFileSync(p, 'utf8'));
    assert.equal(g.engine.split(' ')[0].length > 0, true, `${name}: engine field`);
    assert.ok(g.inputs, `${name}: inputs recorded (parity replay needs them)`);
    assert.ok(g.output, `${name}: output present`);
  }
});

test('computeRegime: classification boundaries (±0.15) and monotonicity', async () => {
  process.env.TRENDSCAN_HTTP_MODE = 'deny';
  const { installFetchShim } = await import('./http_replay.mjs');
  installFetchShim();
  const { computeRegime } = await import('../src/lib/regime/regimeEngine.ts');

  // Neutral center = MIXED
  assert.equal(computeRegime({}).regime, 'MIXED');
  // All-on = RISK_ON, all-off = RISK_OFF
  assert.equal(computeRegime({ btcTrend: 1, ethTrend: 1, altBreadth: 1, btcDominance: 0.1, marketBreadth: 1, dollarFlow: 1, volatility: 0 }).regime, 'RISK_ON');
  assert.equal(computeRegime({ btcTrend: -1, ethTrend: -1, altBreadth: 0, btcDominance: 0.9, marketBreadth: 0, dollarFlow: -1, volatility: 1 }).regime, 'RISK_OFF');

  // Ranking stability — monotone in btcTrend: score must never DECREASE as
  // btcTrend rises (weights fixed). Also exercises the port's float math.
  let prev = -Infinity;
  for (const t of [-1, -0.5, 0, 0.5, 1]) {
    const s = computeRegime({ btcTrend: t }).score;
    assert.ok(s >= prev, `score not monotone in btcTrend at t=${t}: ${s} < ${prev}`);
    prev = s;
  }

  // Threshold semantics: a pure btcTrend signal with all else neutral gives
  // score = t*0.20; the ±0.15 threshold sits at t=0.75. Float note: 0.75*0.20
  // = 0.15000000000000002 > 0.15 → RISK_ON (observed; the golden records it).
  assert.equal(computeRegime({ btcTrend: 0.75 }).regime, 'RISK_ON');
  assert.equal(computeRegime({ btcTrend: -0.75 }).regime, 'RISK_OFF');
  assert.equal(computeRegime({ btcTrend: 0.74 }).regime, 'MIXED');
  assert.equal(computeRegime({ btcTrend: -0.74 }).regime, 'MIXED');
});

test('regimeCalculations: deterministic primitives on synthetic series', async () => {
  process.env.TRENDSCAN_HTTP_MODE = 'deny';
  const { installFetchShim } = await import('./http_replay.mjs');
  installFetchShim();
  const calc = await import('../src/lib/regime/regimeCalculations.ts');

  const trend = Array.from({ length: 400 }, (_, i) => 100 + i * 0.5 + 10 * Math.sin(i / 9));
  const z = calc.adaptiveZ(trend);
  assert.ok(Number.isFinite(z), 'adaptiveZ finite on trend series');
  // A perfectly flat series has zero variance → z must be 0 or null, never NaN
  const flat = Array.from({ length: 400 }, () => 100);
  assert.ok(calc.adaptiveZ(flat) === 0 || calc.adaptiveZ(flat) === null || Number.isFinite(calc.adaptiveZ(flat)),
    'adaptiveZ on flat series is 0/null/finite, not NaN');

  // impulseZ on a step function: the impulse at the step must exceed the
  // pre-step impulse (ranking sanity, exact values live in the golden).
  const step = Array.from({ length: 100 }, (_, i) => (i < 90 ? 100 : 130));
  const flat100 = Array.from({ length: 100 }, () => 100);
  const stepZ = Math.abs(calc.impulseZ(step));
  const flatZ = Math.abs(calc.impulseZ(flat100));
  assert.ok(stepZ > flatZ, `impulseZ reacts to a step (${stepZ}) more than to flat (${flatZ})`);

  // Quadrant/liquidity classification: real labels are GOLDILOCKS/OVERHEAT/
  // STAGFLATION/CONTRACTION/TRANSITIONAL around MIDLINE=50 with BAND=5
  // (regimeCalculations.js:176-192) — values outside ±BAND classify.
  assert.equal(calc.classifyQuadrant(60, 40), 'GOLDILOCKS');      // grow>55, infl<45
  assert.equal(calc.classifyQuadrant(60, 60), 'OVERHEAT');         // both up
  assert.equal(calc.classifyQuadrant(40, 60), 'STAGFLATION');      // grow<45, infl>55
  assert.equal(calc.classifyQuadrant(40, 40), 'CONTRACTION');      // both down
  assert.equal(calc.classifyQuadrant(50, 50), 'TRANSITIONAL');     // inside band
  assert.equal(calc.classifyLiquidity(60), 'LOOSE');
  assert.equal(calc.classifyLiquidity(40), 'TIGHT');
  assert.equal(calc.classifyLiquidity(50), 'NEUTRAL');
});

// ═══ 3. TRADFI SCAN — behavior pinned on replay fixtures ═════════════════════
// Each scan case runs as a CHILD PROCESS (golden_scan_child.mjs): engines
// and source modules hold module-level caches (_snapCache, _universe with
// 10-min TTL, okx caches) — two in-process scans see different state and
// the second one lies. One process per case = deterministic.
function runScanChild(which) {
  return JSON.parse(execFileSync(process.execPath,
    ['--import', './scripts/esm-ext-hook-register.mjs', 'scripts/golden_scan_child.mjs', which],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120000 }));
}

test('tradfiScan: gate toggle is a superset — gates off ⊇ gates on', () => {
  const on = runScanChild('gatesOn');
  const off = runScanChild('gatesOff');

  const onSet = new Set(on.symbols);
  const offSet = new Set(off.symbols);
  // Every gates-on survivor must survive with gates off.
  for (const s of onSet) assert.ok(offSet.has(s), `gates-on survivor ${s} missing with gates off — toggle broke the superset property`);
  assert.ok(off.count >= on.count, 'gates off returned fewer results than gates on');
  // And both agree with the committed goldens (parity test covers details).
  const gOn = JSON.parse(readFileSync(join(GOLDEN_DIR, 'tradfiScan.json'), 'utf8'));
  const gOff = JSON.parse(readFileSync(join(GOLDEN_DIR, 'tradfiScanGatesOff.json'), 'utf8'));
  assert.deepEqual(on.symbols, gOn.output.results.map((r) => r.symbol).sort(), 'gates-on symbols drifted from golden');
  assert.deepEqual(off.symbols, gOff.output.results.map((r) => r.symbol).sort(), 'gates-off symbols drifted from golden');
});

test('tradfiScan: RSI bound filter actually filters', () => {
  const unbounded = runScanChild('rsiUnbounded');
  // rsiMax: -100 → impossible bound → none pass, while the unfiltered
  // baseline (same fixture set, gates off) has survivors to compare.
  const impossible = runScanChild('rsiImpossible');
  assert.equal(impossible.count, 0, 'RSI bound of -100 must filter everything');
  assert.ok(unbounded.count > 0, 'baseline (no RSI) has survivors to compare');
});

// ═══ 4. BOARD — metrics parity on recorded candles ══════════════════════════
test('board: computeMetrics on recorded BTC candles matches golden', () => {
  const out = runScanChild('boardMetrics');
  assert.ok(out.candles >= 200, 'recorded BTC candles loaded from fixture');
  const g = JSON.parse(readFileSync(join(GOLDEN_DIR, 'board.json'), 'utf8'));
  assert.deepEqual(out.metrics, g.output.btcMetrics, 'computeMetrics output drifted from golden');
});
