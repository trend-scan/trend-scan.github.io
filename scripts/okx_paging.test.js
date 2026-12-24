/**
 * okx_paging.test.js — review finding R4 (2026-12-24).
 *
 * OKX paging existed ONLY on the explicit-exchange path
 * (exchanges.fetchOKXCandlesPaged, used by exchange='okx'/'okx_perps').
 * The AUTO resolver path — okxCrypto._fetchCandlesForInst — made ONE
 * request with limit=min(limit, 300): any depth above 300 came back short
 * and the resolver either fell through to another exchange (silently
 * different data) or the asset was dropped. With R1 the engine now asks
 * 720/1440/2880 bars on 1H/30m/15m — so the auto path MUST page.
 *
 * Same verified-live architecture as fetchOKXCandlesPaged (R1):
 *   /market/candles 300/req until it walls (~1440 rows),
 *   then /market/history-candles 100/req for the older range.
 *
 * Tests stub globalThis.fetch with OKX semantics (newest-first pages,
 * after=<oldest ts> strictly older, disjoint pages, history endpoint
 * 100/req) and pin: limit=600 → 600 ordered, de-duplicated candles
 * through okxCrypto.fetchCandles (the resolver's entry point).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

function makeStub({ total = 3000, startTs = 1734000000000, stepMs = 15 * 60 * 1000, histWall = 1440 } = {}) {
  const rowsAll = [];
  for (let i = 0; i < total; i++) {
    const ts = startTs - i * stepMs;                     // newest → oldest
    const close = 200 - i * 0.01;
    rowsAll.push([String(ts), '199', String(close + 1), String(close - 1), String(close), '1000', '1000', '100000', '1']);
  }
  let requests = [];
  const stub = async (url) => {
    const u = String(url);
    if (u.includes('/public/instruments')) {
      const instType = u.includes('SWAP') ? 'SWAP' : 'SPOT';
      return new Response(JSON.stringify({
        code: '0',
        data: [{ instId: instType === 'SWAP' ? 'BTC-USDT-SWAP' : 'BTC-USDT', settleCcy: 'USDT', quoteCcy: 'USDT', state: 'live' }],
      }), { status: 200 });
    }
    if (u.includes('/market/history-candles')) {
      const p = new URL(u);
      const limit = parseInt(p.searchParams.get('limit') || '100', 10);
      const after = parseInt(p.searchParams.get('after'), 10);
      requests.push({ ep: 'history', limit, after });
      // history serves rows OLDER than `after`, at 100/req
      const idx = rowsAll.findIndex(r => parseInt(r[0]) === after);
      const from = idx >= 0 ? idx + 1 : 0;
      const rows = rowsAll.slice(from, from + limit);
      return new Response(JSON.stringify({ code: '0', data: rows }), { status: 200 });
    }
    if (u.includes('/market/candles')) {
      const p = new URL(u);
      const limit = parseInt(p.searchParams.get('limit') || '100', 10);
      const after = p.searchParams.get('after');
      requests.push({ ep: 'market', limit, after: after ? parseInt(after) : null });
      // market serves rows strictly older than `after` (when present),
      // capped to the newest histWall rows overall (verified live: the
      // endpoint walls at ~1440 rows regardless of bar size; an `after`
      // older than the wall returns empty).
      let from = 0;
      if (after) {
        const idx = rowsAll.findIndex(r => parseInt(r[0]) === parseInt(after));
        from = idx >= 0 ? idx + 1 : rowsAll.length;   // strictly older
      }
      const wallFrom = Math.max(from, 0);
      const avail = Math.min(limit, histWall - wallFrom);
      const rows = avail > 0 ? rowsAll.slice(wallFrom, wallFrom + avail) : [];
      return new Response(JSON.stringify({ code: '0', data: rows }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
  stub.requests = () => requests;
  return stub;
}

async function runFetch(limit) {
  const okx = await import('../src/lib/scanner/sources/okxCrypto.ts');
  return okx.fetchCandles('BTC', '15m', limit);
}

test('R4: auto path (okxCrypto) pages /market/candles to 600 ordered deduped candles', async () => {
  const stub = makeStub();
  const real = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    const candles = await runFetch(600);
    assert.ok(candles, 'fetch returned null');
    assert.equal(candles.length, 600, `expected 600, got ${candles.length}`);
    // chronological (oldest → newest)
    for (let i = 1; i < candles.length; i++) {
      assert.ok(candles[i].ts > candles[i - 1].ts, `not chronological at ${i}`);
    }
    // deduped
    assert.equal(new Set(candles.map(c => c.ts)).size, 600);
    // and it actually PAGED (600 > 300 single-request cap)
    assert.ok(stub.requests().length >= 2, `expected >= 2 requests, saw ${stub.requests().length}`);
    assert.ok(stub.requests().every(r => r.limit <= 300), 'market requests must respect the 300/req page cap');
  } finally {
    globalThis.fetch = real;
  }
});

test('R4: auto path falls through to /market/history-candles past the 1440 wall (asks 2880)', async () => {
  const stub = makeStub();
  const real = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    const candles = await runFetch(2880);
    assert.ok(candles, 'fetch returned null');
    assert.equal(candles.length, 2880, `expected 2880, got ${candles.length}`);
    for (let i = 1; i < candles.length; i++) {
      assert.ok(candles[i].ts > candles[i - 1].ts, `not chronological at ${i}`);
    }
    assert.equal(new Set(candles.map(c => c.ts)).size, 2880);
    const eps = stub.requests().map(r => r.ep);
    assert.ok(eps.includes('history'), 'must fall through to history-candles past the market wall');
    assert.ok(stub.requests().filter(r => r.ep === 'history').every(r => r.limit <= 100), 'history requests must respect the 100/req page cap');
  } finally {
    globalThis.fetch = real;
  }
});

test('R4: auto path caps at a source-capped series (end of history = short page, no infinite paging)', async () => {
  // Only 400 bars exist; market serves them (under the wall); fetch asks
  // 600 but must STOP when a page comes back short — returning the 400.
  const stub = makeStub({ total: 400 });
  const real = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    const candles = await runFetch(600);
    assert.ok(candles, 'fetch returned null');
    assert.equal(candles.length, 400, `expected the 400 available, got ${candles.length}`);
    const pages = stub.requests().length;
    assert.ok(pages <= 3, `expected <= 3 requests for a 400-bar series, saw ${pages}`);
  } finally {
    globalThis.fetch = real;
  }
});
