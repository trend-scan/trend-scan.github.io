/**
 * candleCache.test.js — P7 unit tests (rebuild plan §9).
 *
 * The cache is the whole P7-1 fix: "EMA-length change refetches
 * everything" must die. These tests pin the semantics the plan states:
 *   - keyed (exchange, symbol, timeframe, limit) with 60–120s TTL
 *   - a settings-only change (different EMA length → same limit) reuses
 *     cached candles, no refetch
 *   - TTL expiry refetches (fake clock — no real sleeps)
 *   - LRU cap evicts oldest
 *   - failed fetches (null/[]) are never pinned
 *
 * The fetcher is injected, so tests count calls; no network, no exchange
 * modules — this file never imports exchanges.js (that's the point of
 * wrapping at the call layer).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  fetchCandlesCached,
  getCandleCacheStats,
  _resetCandleCacheForTests,
} from '../src/lib/scanner/candleCache.js';

// Fake clock: _now() returns a mutable value the test walks forward.
let clock = 1_000_000;
const tick = (ms) => { clock += ms; };

function makeFetcher() {
  const calls = [];
  const fetcher = async (symbol, exchange, timeframe, limit, minCandles) => {
    calls.push([symbol, exchange, timeframe, limit, minCandles]);
    // Distinct payload per (symbol, tf, limit) so cached-vs-fresh is
    // observable by value, not just by call count.
    return [{ close: 1 }, { close: 2 }, { close: 3 }].map((c, i) => ({
      ...c, tag: `${symbol}-${timeframe}-${limit}-${calls.length}`,
    }));
  };
  return { fetcher, calls };
}

function setup({ ttlMs, maxEntries } = {}) {
  _resetCandleCacheForTests({ now: () => clock, ttlMs, maxEntries });
}

test('cache: second identical fetch is a HIT — no refetch', async () => {
  setup();
  const { fetcher, calls } = makeFetcher();
  const a = await fetchCandlesCached(fetcher, 'BTC', 'okx', '4H', 300, 300);
  const b = await fetchCandlesCached(fetcher, 'BTC', 'okx', '4H', 300, 300);
  assert.equal(calls.length, 1, 'fetcher called once');
  assert.deepEqual(a, b, 'hit returns the SAME candles (by value)');
  const s = getCandleCacheStats();
  assert.equal(s.hits, 1); assert.equal(s.misses, 1); assert.equal(s.entries, 1);
  assert.equal(s.totalFetches, 2);
  assert.ok(Math.abs(s.hitRate - 0.5) < 1e-12);
});

test('cache: settings-only change (different EMA length, SAME limit) reuses candles', async () => {
  // The §9 scenario: user scans with emaFast 21 (required = 200 from emaSlow),
  // then flips a gate toggle / EMA length that does NOT change `required`.
  // required is computed from max(ema*, vwap*, sparkline) — a gate toggle
  // never changes it; changing emaFast 21→50 leaves required at 200.
  setup();
  const { fetcher, calls } = makeFetcher();
  await fetchCandlesCached(fetcher, 'BTC', 'okx', '4H', 200, 200);
  await fetchCandlesCached(fetcher, 'BTC', 'okx', '4H', 200, 200);  // "rescan"
  assert.equal(calls.length, 1, 'rescan with unchanged fetch shape refetches nothing');
});

test('cache: TTL expiry refetches (fake clock, 90s window per plan §9)', async () => {
  setup({ ttlMs: 90_000 });
  const { fetcher, calls } = makeFetcher();
  await fetchCandlesCached(fetcher, 'ETH', 'okx', '1H', 300, 300);
  tick(60_000);   // 60s — inside the 60–120s plan window, still fresh
  await fetchCandlesCached(fetcher, 'ETH', 'okx', '1H', 300, 300);
  assert.equal(calls.length, 1, '60s: still cached');
  tick(45_000);   // 105s total — past 90s TTL → expired
  await fetchCandlesCached(fetcher, 'ETH', 'okx', '1H', 300, 300);
  assert.equal(calls.length, 2, '90s TTL elapsed → refetch');
  const s = getCandleCacheStats();
  assert.equal(s.hits, 1); assert.equal(s.misses, 2);
});

test('cache: key discrimination — exchange, timeframe, limit, symbol all separate entries', async () => {
  setup();
  const { fetcher, calls } = makeFetcher();
  await fetchCandlesCached(fetcher, 'BTC', 'okx',      '4H', 300, 300);
  await fetchCandlesCached(fetcher, 'BTC', 'bybit',    '4H', 300, 300);   // different exchange
  await fetchCandlesCached(fetcher, 'BTC', 'okx',      '1H', 300, 300);   // different timeframe
  await fetchCandlesCached(fetcher, 'BTC', 'okx',      '4H', 2190, 2190); // deep VWAP limit
  await fetchCandlesCached(fetcher, 'ETH', 'okx',      '4H', 300, 300);   // different symbol
  assert.equal(calls.length, 5, 'every distinct key is a real fetch');
  // And the shallow 300-limit entry must NOT serve the 2190 request:
  const deep = await fetchCandlesCached(fetcher, 'BTC', 'okx', '4H', 2190, 2190);
  assert.ok(deep[0].tag.includes('2190'), 'deep request served by the deep entry');
  assert.equal(calls.length, 5, 'repeat deep fetch hits its own entry');
  assert.equal(getCandleCacheStats().entries, 5);
});

test('cache: null / empty fetch results are never pinned (failed fetch retries next scan)', async () => {
  setup();
  let n = 0;
  const fetcher = async () => {
    n++;
    return n === 1 ? null : n === 2 ? [] : [{ close: 1 }];
  };
  assert.equal(await fetchCandlesCached(fetcher, 'X', 'okx', '4H', 300, 300), null);
  assert.deepEqual(await fetchCandlesCached(fetcher, 'X', 'okx', '4H', 300, 300), [], 'null not cached → next call fetches (returns [])');
  const ok = await fetchCandlesCached(fetcher, 'X', 'okx', '4H', 300, 300);
  assert.deepEqual(ok, [{ close: 1 }], 'real result finally cached');
  const again = await fetchCandlesCached(fetcher, 'X', 'okx', '4H', 300, 300);
  assert.deepEqual(again, [{ close: 1 }], 'success is pinned and served');
  assert.equal(n, 3, 'null and [] each cost one fetch, the success a third; the 4th call is a hit');
  assert.equal(getCandleCacheStats().entries, 1, 'only the success is cached');
});

test('cache: LRU cap evicts the OLDEST entry; a hit refreshes recency', async () => {
  setup({ maxEntries: 3 });
  const { fetcher } = makeFetcher();
  await fetchCandlesCached(fetcher, 'A', 'okx', '4H', 300, 300);   // oldest
  await fetchCandlesCached(fetcher, 'B', 'okx', '4H', 300, 300);
  await fetchCandlesCached(fetcher, 'C', 'okx', '4H', 300, 300);
  // Touch A → A becomes most-recent; B is now the eviction candidate.
  await fetchCandlesCached(fetcher, 'A', 'okx', '4H', 300, 300);
  await fetchCandlesCached(fetcher, 'D', 'okx', '4H', 300, 300);   // evicts B
  const s = getCandleCacheStats();
  assert.equal(s.entries, 3, 'cap enforced');
  assert.equal(s.evictions, 1, 'one eviction');
  // B was evicted (A survived via LRU touch); prove by refetching B:
  const { fetcher: f2, calls: calls2 } = makeFetcher();
  // Re-fetch B under a fresh fetcher — but the cache still holds A/C/D, so
  // B must MISS (it was evicted, not A).
  const callsRef = { count: 0 };
  const f3 = async (...args) => { callsRef.count++; return [{ close: 9 }]; };
  await fetchCandlesCached(f3, 'B', 'okx', '4H', 300, 300);
  assert.equal(callsRef.count, 1, 'B was the evicted one — refetched');
  await fetchCandlesCached(f3, 'A', 'okx', '4H', 300, 300);
  assert.equal(callsRef.count, 1, 'A survived the eviction (LRU touch worked)');
});

test('cache: concurrent identical fetches (same scan wave) dedupe to one call', async () => {
  // analyzeAsset runs under a concurrency pool — two workers can request
  // the same (symbol, tf) simultaneously (e.g. main + RSI timeframes).
  // The in-flight promise is shared, so both get the same candles and the
  // fetcher runs ONCE. (Without this, two misses double-fetch.)
  setup();
  const { fetcher, calls } = makeFetcher();
  const p1 = fetchCandlesCached(fetcher, 'BTC', 'okx', '4H', 300, 300);
  const p2 = fetchCandlesCached(fetcher, 'BTC', 'okx', '4H', 300, 300);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls.length, 1, 'in-flight dedupe: one fetch for two waiters');
  assert.deepEqual(r1, r2);
});
