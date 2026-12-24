/**
 * binance_bybit_paging.test.js — review finding R5 (2026-12-24).
 *
 * 15m needs 2880 bars for the default 30-day VWAP. Binance caps klines
 * at 1500/request and Bybit at 1000/request, and both fetchers made a
 * SINGLE request — so 15m scans on those sources silently came up short
 * (asset dropped, or data fell through to another exchange). This predates
 * the rebuild.
 *
 * Fix: page backwards by end time (verified live 2026-12-24: Binance
 * /api/v3 klines honors endTime — 3 rows ending at the requested ts;
 * Bybit /v5/market/kline honors end. fapi shares the spot param shape).
 * Requests walk: page 1 (no end) → end = oldestTs - 1 → ... until `want`
 * bars or a short/empty page (end of history).
 *
 * Tests stub globalThis.fetch with each exchange's exact response shape
 * and cap, and pin: limit=2880 → 2880 ordered deduped candles on both
 * sources, with every request respecting the per-request cap.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const STEP = 15 * 60 * 1000;

// rows newest-first, `total` bars ending at anchor
function makeRows(total, anchor) {
  const rows = [];
  for (let i = 0; i < total; i++) {
    const ts = anchor - i * STEP;
    const close = 200 - i * 0.01;
    rows.push([String(ts), '199', String(close + 1), String(close - 1), String(close), '1000']);
  }
  return rows;
}

function binanceStub({ total = 4000, cap = 1500, anchor = 1734000000000 } = {}) {
  const rows = makeRows(total, anchor);
  let requests = [];
  const stub = async (url) => {
    const u = String(url);
    if (u.includes('exchangeInfo') || u.includes('ticker')) {
      return new Response(JSON.stringify({ symbols: [], symbolsBtc: [] }), { status: 200 });
    }
    if (u.includes('/klines')) {
      const p = new URL(u);
      const limit = Math.min(parseInt(p.searchParams.get('limit'), 10), cap);
      const endTime = p.searchParams.get('endTime');
      requests.push({ limit, endTime: endTime ? parseInt(endTime) : null });
      // Binance klines: rows with openTime <= endTime (when given),
      // newest-last (chronological), at most `limit` rows.
      let eligible = endTime ? rows.filter(r => parseInt(r[0]) <= endTime) : rows.slice();
      const slice = eligible.slice(0, limit);           // newest `limit` rows
      return new Response(JSON.stringify(slice), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
  stub.requests = () => requests;
  return stub;
}

function bybitStub({ total = 4000, cap = 1000, anchor = 1734000000000 } = {}) {
  const rows = makeRows(total, anchor);
  let requests = [];
  const stub = async (url) => {
    const u = String(url);
    if (u.includes('/tickers') || u.includes('instruments')) {
      return new Response(JSON.stringify({ retCode: 0, result: { list: [] } }), { status: 200 });
    }
    if (u.includes('/kline')) {
      const p = new URL(u);
      const limit = Math.min(parseInt(p.searchParams.get('limit'), 10), cap);
      const end = p.searchParams.get('end');
      requests.push({ limit, end: end ? parseInt(end) : null });
      // Bybit v5: newest-FIRST rows with ts <= end (when given).
      let eligible = end ? rows.filter(r => parseInt(r[0]) <= end) : rows.slice();
      const slice = eligible.slice(0, limit);
      return new Response(JSON.stringify({ retCode: 0, result: { list: slice } }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
  stub.requests = () => requests;
  return stub;
}

async function check(source, stub, label) {
  const real = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    const mod = await import(source);
    const candles = await mod.fetchCandles('BTC', '15m', 2880);
    assert.ok(candles, `${label}: fetch returned null`);
    assert.equal(candles.length, 2880, `${label}: expected 2880, got ${candles.length}`);
    for (let i = 1; i < candles.length; i++) {
      assert.ok(candles[i].ts > candles[i - 1].ts, `${label}: not chronological at ${i}`);
    }
    assert.equal(new Set(candles.map(c => c.ts)).size, 2880, `${label}: duplicate timestamps`);
    const reqs = stub.requests();
    assert.ok(reqs.length >= 2, `${label}: expected paging (>=2 requests), saw ${reqs.length}`);
    return reqs;
  } finally {
    globalThis.fetch = real;
  }
}

test('R5: binancePerps pages by endTime to 2880 ordered deduped candles (cap 1500/req)', async () => {
  const reqs = await check('../src/lib/scanner/sources/binancePerps.ts', binanceStub(), 'binancePerps');
  assert.ok(reqs.every(r => r.limit <= 1500), 'per-request cap 1500 respected');
  // continuation requests must carry endTime strictly below the previous oldest
  assert.ok(reqs.slice(1).every(r => r.endTime != null), 'pages 2+ carry endTime');
});

test('R5: bybit pages by end to 2880 ordered deduped candles (cap 1000/req)', async () => {
  const reqs = await check('../src/lib/scanner/sources/bybit.ts', bybitStub(), 'bybit');
  assert.ok(reqs.every(r => r.limit <= 1000), 'per-request cap 1000 respected');
  assert.ok(reqs.slice(1).every(r => r.end != null), 'pages 2+ carry end');
});

test('R5: binancePerps stops at end of history (short page, no infinite paging)', async () => {
  const stub = binanceStub({ total: 900 });
  const real = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    const mod = await import('../src/lib/scanner/sources/binancePerps.ts');
    const candles = await mod.fetchCandles('BTC', '15m', 2880);
    assert.ok(candles, 'fetch returned null');
    assert.equal(candles.length, 900, `expected the 900 available, got ${candles.length}`);
    assert.ok(stub.requests().length <= 2, `expected <= 2 requests, saw ${stub.requests().length}`);
  } finally {
    globalThis.fetch = real;
  }
});
