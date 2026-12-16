// Local dry-run test for the issue #17 hardening in scripts/build_snapshot.js:
//   1. fetchTradfiSnapshot's circuit breaker (4 consecutive all-fail batches → abort)
//   2. The caller-side stale-fallback merge (prev shard fills gaps, fresh wins)
//
// We can't import build_snapshot.js (it runs main() at module load), so we
// extract the exact loop body under test by reading the source and eval'ing
// the fetchTradfiSnapshot function with fetchYahooOHLCV stubbed. This keeps
// the test honest: it executes the real shipped code, not a copy.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const src = fs.readFileSync(path.join(ROOT, 'scripts', 'build_snapshot.js'), 'utf8');

// ── Extract the function source (without executing main()) ─────────────────
const fnMatch = src.match(/async function fetchTradfiSnapshot\(\) \{[\s\S]*?\n\}/);
if (!fnMatch) { console.error('✗ could not locate fetchTradfiSnapshot in source'); process.exit(1); }

// ── Helpers ────────────────────────────────────────────────────────────────
let calls = 0;
let symbols = Array.from({ length: 100 }, (_, i) => `SYM${i}`);
// The real function reads symbols via readTradUniverseSymbols + PRIVATE_TICKERS.
// Pass the real values in as parameters of the eval'd factory (string
// interpolation would stringify them into broken syntax).
const makeFn = async (fetchImpl, symList) => {
  const logs = [];
  // eval the bare async arrow (NOT an IIFE — that would yield a Promise).
  // The eval returns the function itself; awaiting its call yields the
  // inner fetchTradfiSnapshot function.
  const factory = eval(`(async (fetchYahooOHLCV, readTradUniverseSymbols, PRIVATE_TICKERS, console) => {
    ${fnMatch[0]}
    return fetchTradfiSnapshot;
  })`);
  const fn = await factory(fetchImpl, () => symList, new Set(), { log: (...a) => logs.push(a.join(' ')) });
  fn.logs = logs;
  return fn;
};

// ── Case 1: Yahoo totally dead → breaker trips after 4 batches (20 tickers) ──
const deadYahoo = async () => { calls++; return null; };
const deadFn = await makeFn(deadYahoo, symbols);
const t0 = Date.now();
const deadOut = await deadFn();
const elapsed = Date.now() - t0;
const durations = deadFn.logs;
console.log('── Case 1: total Yahoo outage ──');
console.log(`fetch calls made: ${calls} (expect 20 = 4 batches × 5 before breaker)`);
console.log(`returned tickers: ${Object.keys(deadOut).length} (expect 0)`);
console.log(`elapsed: ${elapsed}ms (must be well under a full run)`);
const tripLine = durations.find(d => d.includes('circuit breaker tripped'));
console.log(`breaker log present: ${Boolean(tripLine)} -> ${tripLine || 'MISSING'}`);
if (calls !== 20 || Object.keys(deadOut).length !== 0 || !tripLine) { console.error('✗ Case 1 FAILED'); process.exit(1); }
console.log('✓ Case 1 passed\n');

// ── Case 2: 6 scattered permanent failures (the known no-data tickers) ──────
// Must NOT trip the breaker — healthy-run baseline is 474 ok / 6 fail.
calls = 0;
symbols = Array.from({ length: 480 }, (_, i) => `SYM${i}`);
const badSet = new Set(['SYM5', 'SYM77', 'SYM150', 'SYM230', 'SYM310', 'SYM400']);
const flakyYahoo = async (sym) => { calls++; return badSet.has(sym) ? null : [{ t: 1, o: 1, h: 1, l: 1, c: 1, v: 1 }]; };
const flakyFn = await makeFn(flakyYahoo, symbols);
const flakyOut = await flakyFn();
const flakyLogs = flakyFn.logs;
console.log('── Case 2: 6 scattered bad tickers among 480 ──');
console.log(`fetch calls: ${calls} (expect 480 — breaker must NOT trip)`);
console.log(`ok tickers: ${Object.keys(flakyOut).length} (expect 474)`);
const trip2 = flakyLogs.find(d => d.includes('circuit breaker tripped'));
if (calls !== 480 || Object.keys(flakyOut).length !== 474 || trip2) { console.error('✗ Case 2 FAILED'); process.exit(1); }
console.log('✓ Case 2 passed\n');

// ── Case 3: fallback merge semantics (fresh wins over prev) ─────────────────
// Replays the caller-side merge expression exactly as written in the source.
const mergeSrc = src.match(/tradfiOHLCV = \{ \.\.\.prevOhlcv, \.\.\.\(tradfiOHLCV \|\| \{\}\) \};/);
if (!mergeSrc) { console.error('✗ merge expression not found in source — did the fallback get edited?'); process.exit(1); }
let tradfiOHLCV = { AAPL: [{ t: 2, c: 999 }], MSFT: [{ t: 2, c: 999 }] };   // fresh: 2 recovered mid-run
const prevOhlcv = { AAPL: [{ t: 1, c: 111 }], TSLA: [{ t: 1, c: 222 }], NVDA: [{ t: 1, c: 333 }] };
tradfiOHLCV = { ...prevOhlcv, ...(tradfiOHLCV || {}) };
const mergedKeys = Object.keys(tradfiOHLCV).sort().join(',');
console.log('── Case 3: merge { ...prevOhlcv, ...fresh } ──');
console.log(`merged keys: ${mergedKeys} (expect AAPL,MSFT,NVDA,TSLA)`);
console.log(`AAPL close: ${tradfiOHLCV.AAPL[0].c} (expect 999 — fresh must win)`);
if (mergedKeys !== 'AAPL,MSFT,NVDA,TSLA' || tradfiOHLCV.AAPL[0].c !== 999) { console.error('✗ Case 3 FAILED'); process.exit(1); }
console.log('✓ Case 3 passed\n');

console.log('ALL CASES PASSED');
