#!/usr/bin/env node
/**
 * snapshot_guard.test.js — unit tests for the P0-2 carry-forward guard.
 *
 * Run: node --import ./scripts/esm-ext-hook-register.mjs --test scripts/snapshot_guard.test.js
 * (also wired into `npm test` via package.json)
 *
 * Covers the three behaviours P0-2 promised (plan §P0-2 exit criterion:
 * "No silent [] ever shipped again"):
 *   1. fresh data ships as-is with status ok
 *   2. failed fetch + usable previous data → carried, flagged stale-carried
 *   3. failed fetch + no usable previous → empty, flagged empty-upstream
 * plus the pre-P0 bug this guard fixes: carry caps must read the previous
 * snapshot's generated_at (the only real timestamp), never a non-existent
 * `timestamp`/`lastUpdated` field (docs/INCIDENTS.md I-2).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SCHEMA_VERSION,
  prevAgeHours,
  carryForward,
  carryDictPerKey,
  buildEnvelope,
  buildStatusFile,
  guardSnapshot,
  markSection,
  deriveAsOf,
  factorWatchCarryDecision,
  SECTION_SOURCES,
} from './snapshot_guard.js';
const guardModule = { deriveAsOf, SECTION_SOURCES };

// ── prevAgeHours ─────────────────────────────────────────────────────────────

test('prevAgeHours: computes age from generated_at', () => {
  const h = 3;
  const prev = { generated_at: new Date(Date.now() - h * 3.6e6).toISOString() };
  assert.ok(Math.abs(prevAgeHours(prev) - h) < 0.01);
});

test('prevAgeHours: missing or malformed generated_at -> Infinity (fail closed)', () => {
  assert.equal(prevAgeHours(null), Infinity);
  assert.equal(prevAgeHours({}), Infinity);
  assert.equal(prevAgeHours({ timestamp: new Date().toISOString() }), Infinity); // the dead field the old code read
  assert.equal(prevAgeHours({ generated_at: 'not-a-date' }), Infinity);
});

// ── carryForward (whole-value sections) ─────────────────────────────────────

const FRESH_SNAPSHOT = { generated_at: new Date().toISOString() };

test('carryForward: fresh data ships as ok, untouched', () => {
  const fresh = { price: 101, change: 1 };
  const out = carryForward({ label: 'vix_realtime', fresh, prev: { price: 99 }, prevSnapshot: FRESH_SNAPSHOT, maxAgeHours: 24 });
  assert.equal(out.status, 'ok');
  assert.equal(out.value, fresh);
});

test('carryForward: empty fresh + fresh-enough prev -> stale-carried', () => {
  const prev = { price: 99 };
  const out = carryForward({ label: 'vix_realtime', fresh: null, prev, prevSnapshot: FRESH_SNAPSHOT, maxAgeHours: 24 });
  assert.equal(out.status, 'stale-carried');
  assert.equal(out.value, prev);
  assert.match(out.detail, /stale-carried|carried from previous/);
  assert.match(out.detail, /cap 24h/);
});

test('carryForward: empty fresh + prev older than cap -> empty-upstream, ships empty', () => {
  const prevSnapshot = { generated_at: new Date(Date.now() - 30 * 3.6e6).toISOString() }; // 30h old
  const out = carryForward({ label: 'crypto_universe', fresh: {}, prev: { BTC: 1 }, prevSnapshot, maxAgeHours: 24 });
  assert.equal(out.status, 'empty-upstream');
  assert.deepEqual(out.value, {});
  assert.match(out.detail, /exceeds 24h carry cap/);
});

test('carryForward: empty fresh + empty prev -> empty-upstream with "no previous data" detail', () => {
  const out = carryForward({ label: 'fear_greed', fresh: [], prev: null, prevSnapshot: FRESH_SNAPSHOT, maxAgeHours: 24 });
  assert.equal(out.status, 'empty-upstream');
  assert.deepEqual(out.value, []);
  assert.match(out.detail, /no previous data/);
});

test('carryForward: cap uses generated_at, not the dead timestamp field (regression for I-2 bug)', () => {
  // Previous snapshot 40h old, with a bogus .timestamp that the pre-P0 code
  // would have read as the age source. The guard must refuse the carry.
  const prevSnapshot = {
    generated_at: new Date(Date.now() - 40 * 3.6e6).toISOString(),
    timestamp: new Date().toISOString(), // lie: claims to be fresh
    lastUpdated: new Date().toISOString(),
  };
  const out = carryForward({ label: 'ken_french', fresh: [], prev: [{ year: 2026 }], prevSnapshot, maxAgeHours: 24 });
  assert.equal(out.status, 'empty-upstream');
});

test('carryForward: non-empty fresh below health bar -> degraded, still ships', () => {
  const fresh = { BTC: 1 }; // e.g. 1 coin instead of 400+
  const out = carryForward({
    label: 'crypto_universe', fresh, prev: { BTC: 1, ETH: 2 },
    prevSnapshot: FRESH_SNAPSHOT, maxAgeHours: 24,
    degradedIf: v => Object.keys(v).length < 100,
  });
  assert.equal(out.status, 'degraded');
  assert.equal(out.value, fresh);
});

// ── carryDictPerKey (fred, etf_flows) ────────────────────────────────────────

test('carryDictPerKey: fresh keys win silently, only failures are flagged', () => {
  const fresh = { M2SL: [{ date: '2026-10-01', value: 1 }], WALCL: [] };
  const prev = { M2SL: [{ date: '2026-09-01', value: 0 }], WALCL: [{ date: '2026-12-17', value: 6.3 }] };
  const out = carryDictPerKey({ label: 'fred', fresh, prev, prevSnapshot: FRESH_SNAPSHOT, maxAgeHours: 24 });
  assert.equal(out.value.M2SL, fresh.M2SL);                 // fresh wins
  assert.equal(out.value.WALCL, prev.WALCL);               // carried
  assert.deepEqual(out.seriesStatus, { WALCL: 'stale-carried' }); // only failure listed
});

test('carryDictPerKey: per-key empty-upstream when prev also unusable', () => {
  const fresh = { A: [], B: [1] };
  const out = carryDictPerKey({ label: 'fred', fresh, prev: { A: [], B: [0] }, prevSnapshot: FRESH_SNAPSHOT, maxAgeHours: 24 });
  assert.deepEqual(out.value.A, []);
  assert.deepEqual(out.seriesStatus, { A: 'empty-upstream' });
});

test('carryDictPerKey: keyCarryable override (row-date carry, e.g. etf_flows <3d)', () => {
  const rowFresh = d => [{ date: d, total: 1 }];
  // now-relative dates: this test originally hardcoded 2026-12-2x and
  // decayed on 2026-12-23 when the rows fell outside the 3d window —
  // never again. ETH = yesterday (carriable), SOL = 30d ago (too old).
  const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 10);
  const fresh = { BTC: rowFresh(iso(0)), ETH: [] };
  const prev = { ETH: rowFresh(iso(1)), SOL: rowFresh(iso(30)) }; // SOL row too old to carry
  const out = carryDictPerKey({
    label: 'etf_flows', fresh, prev, prevSnapshot: FRESH_SNAPSHOT, maxAgeHours: 24,
    keyCarryable: rows => Array.isArray(rows) && rows.length > 0 &&
      (Date.now() - new Date(rows[rows.length - 1].date).getTime()) < 3 * 24 * 3.6e6,
  });
  assert.equal(out.value.ETH, prev.ETH);                    // 1-day-old row: carried
  assert.deepEqual(out.value.SOL, undefined);              // too-old row: not carried
  assert.equal(out.seriesStatus.ETH, 'stale-carried');
  assert.equal(out.seriesStatus.SOL, undefined);           // key absent from fresh -> not touched
});

test('carryDictPerKey: includePrevKeys rescues a keyless total failure', () => {
  // fetchFarsideETFFlows returns {} when every page 403s — the per-asset
  // merge below in main() only looks at fresh keys, so the guard must fill
  // from prev explicitly.
  const out = carryDictPerKey({
    label: 'etf_flows', fresh: {}, prev: { BTC: [1] }, prevSnapshot: FRESH_SNAPSHOT,
    maxAgeHours: 24, includePrevKeys: true,
  });
  assert.deepEqual(out.value, { BTC: [1] });
  assert.deepEqual(out.seriesStatus, { BTC: 'stale-carried' });
});

// ── buildEnvelope + buildStatusFile ──────────────────────────────────────────

test('buildEnvelope: additive-only, lists every section (R7 contract)', () => {
  // R7 (2026-12-24) changed the contract: ok sections are listed too
  // (with source/as_of) so every section has machine-readable vintage +
  // provenance. Flagged entries unchanged; absence still means 'ok' for
  // sections the guard doesn't manage.
  const env = buildEnvelope({
    fred: { status: 'ok', label: 'fred', source: 'fred' },
    vix_realtime: { status: 'stale-carried', detail: 'carried (2.0h old)' },
  });
  assert.equal(env.schema_version, SCHEMA_VERSION);
  assert.deepEqual(Object.keys(env.sections).sort(), ['fred', 'vix_realtime']);
  assert.equal(env.sections.vix_realtime.status, 'stale-carried');
});

test('buildStatusFile: aggregates flags + critical empties incl. dict keys', () => {
  const status = buildStatusFile({
    generatedAt: '2026-12-21T16:00:00Z',
    sectionStatus: {
      fred: { status: 'degraded', series_status: { WALCL: 'empty-upstream', M2SL: 'stale-carried' } },
      vix_realtime: { status: 'empty-upstream', detail: 'no data' },
      crypto_universe: { status: 'ok' },
    },
    critical: ['fred', 'vix_realtime', 'crypto_universe'],
    criticalKeys: { fred: ['WALCL', 'M2SL'] },
    prevAgeH: 2.04,
  });
  assert.equal(status.schema_version, SCHEMA_VERSION);
  assert.deepEqual(status.flagged_sections, ['fred', 'vix_realtime']);
  assert.deepEqual(status.critical_empty, ['fred.WALCL', 'vix_realtime']);
  assert.equal(status.prev_snapshot_age_hours, 2.0);
});

test('buildStatusFile: non-critical dict keys do not page', () => {
  // T5YIFR is NOT in FRED_CRITICAL — its empty must flag in sections.fred
  // (consumer-visible) but NOT page via critical_empty.
  const status = buildStatusFile({
    generatedAt: '2026-12-21T16:00:00Z',
    sectionStatus: {
      fred: { status: 'degraded', series_status: { T5YIFR: 'empty-upstream', WALCL: 'empty-upstream' } },
    },
    critical: ['fred'],
    criticalKeys: { fred: ['WALCL', 'M2SL', 'WTREGEN', 'RRPONTSYD', 'NFCI', 'BAMLH0A0HYM2', 'T10YIE'] },
  });
  assert.deepEqual(status.critical_empty, ['fred.WALCL']);
  assert.equal(status.sections.fred.series_status.T5YIFR, 'empty-upstream');
});

test('buildStatusFile: all-ok snapshot -> empty flags, tiny file', () => {
  const status = buildStatusFile({
    generatedAt: '2026-12-21T16:00:00Z',
    sectionStatus: { fred: { status: 'ok' }, vix_realtime: { status: 'ok' } },
    critical: ['fred', 'vix_realtime'],
  });
  assert.deepEqual(status.flagged_sections, []);
  assert.deepEqual(status.critical_empty, []);
});

// ── guardSnapshot (compose-level) ────────────────────────────────────────────

const NOW = () => ({ generated_at: new Date().toISOString() });

test('guardSnapshot: healthy fresh run — every section ok, values untouched', () => {
  const sections = {
    fred: { M2SL: [{ date: '2026-10-01', value: 1 }], WALCL: [{ date: '2026-12-17', value: 6.3 }] },
    crypto_universe: Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`C${i}`, { id: i }])),
    coingecko_top: { BTC: { price: 1 } },
    global_metrics: { btcDominance: 54 },
    binance_oi: Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`S${i}`, { oiUsd: 1 }])),
    vix_realtime: { price: 20 },
    fear_greed: [{ value: 14 }],
    ken_french: [{ year: 2026, month: 1 }],
    etf_flows: { BTC: [{ date: '2026-12-21', total: 1 }] },
  };
  const { values, sectionStatus } = guardSnapshot({ prevSnapshot: NOW(), sections });
  assert.equal(values.fred.M2SL, sections.fred.M2SL);
  assert.equal(values.crypto_universe, sections.crypto_universe);
  for (const name of Object.keys(sectionStatus)) {
    assert.equal(sectionStatus[name].status, 'ok', `${name} should be ok`);
  }
});

test('guardSnapshot: WALCL 502 specimen — per-series carry, derived FED_NET_LIQ untouched', () => {
  const prev = {
    generated_at: new Date(Date.now() - 2 * 3.6e6).toISOString(),
    fred: { WALCL: [{ date: '2026-12-17', value: 6.3 }], M2SL: [{ date: '2026-09-01', value: 0 }] },
    ...NOW(),
  };
  const sections = {
    fred: { M2SL: [{ date: '2026-10-01', value: 1 }], WALCL: [], FED_NET_LIQ: [{ date: '2026-12-17', value: 2 }] },
    crypto_universe: { C1: 1, C2: 2 }, // below bar on purpose; fresh wins, degraded
    coingecko_top: {}, global_metrics: null, binance_oi: {}, vix_realtime: null,
    fear_greed: [], ken_french: [], etf_flows: {},
  };
  const { values, sectionStatus } = guardSnapshot({ prevSnapshot: prev, sections });
  assert.deepEqual(values.fred.WALCL, prev.fred.WALCL);           // carried
  assert.equal(values.fred.M2SL, sections.fred.M2SL);              // fresh wins
  assert.equal(values.fred.FED_NET_LIQ, sections.fred.FED_NET_LIQ); // derived untouched
  assert.deepEqual(sectionStatus.fred.series_status, { WALCL: 'stale-carried' });
  assert.equal(sectionStatus.crypto_universe.status, 'degraded');  // fresh-but-thin
  assert.equal(sectionStatus.vix_realtime.status, 'empty-upstream');
});

test('guardSnapshot: chain-carry refuses via envelope as_of compounding', () => {
  // Run 1 carries vix with a 30h-old vintage recorded in the envelope; run 2
  // (2h later) must refuse: data vintage 32h > 24h cap even though the
  // snapshot itself is only 2h old.
  const run1Prev = { generated_at: new Date(Date.now() - 2 * 3.6e6).toISOString() };
  const run1 = guardSnapshot({ prevSnapshot: run1Prev, sections: { vix_realtime: null, fear_greed: [], ken_french: [], fred: {}, crypto_universe: {}, coingecko_top: {}, global_metrics: {}, binance_oi: {}, etf_flows: {} } });
  // Manufacture the shipped snapshot of run 1: envelope as_of = 30h ago
  const shipped1 = {
    ...NOW(),
    vix_realtime: { price: 20 },
    sections: { vix_realtime: { status: 'stale-carried', as_of: new Date(Date.now() - 30 * 3.6e6).toISOString() } },
  };
  const run2 = guardSnapshot({ prevSnapshot: shipped1, sections: { vix_realtime: null, fear_greed: [], ken_french: [], fred: {}, crypto_universe: {}, coingecko_top: {}, global_metrics: {}, binance_oi: {}, etf_flows: {} } });
  assert.equal(run2.sectionStatus.vix_realtime.status, 'empty-upstream');
  assert.equal(run2.values.vix_realtime, null);
});

test('guardSnapshot: preGuarded sections pass through with their status', () => {
  const { sectionStatus } = guardSnapshot({
    prevSnapshot: NOW(),
    sections: { fred: {}, crypto_universe: {}, coingecko_top: {}, global_metrics: {}, binance_oi: {}, vix_realtime: null, fear_greed: [], ken_french: [], etf_flows: {} },
    preGuarded: { tradfi_ohlcv: 'stale-carried', factor_watch: 'ok', signal_metrics: 'stale-carried' },
  });
  assert.equal(sectionStatus.tradfi_ohlcv.status, 'stale-carried');
  assert.equal(sectionStatus.factor_watch.status, 'ok');
  assert.equal(sectionStatus.signal_metrics.status, 'stale-carried');
});

test('guardSnapshot: envelope carries metadata only — never section values', () => {
  // Regression: the first P0-2 build leaked the carried crypto_universe
  // (~600 KB) into snapshot.sections.crypto_universe.value, nearly doubling
  // snapshot.json. The envelope must stay a few hundred bytes.
  const prev = {
    generated_at: new Date().toISOString(),
    crypto_universe: Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`C${i}`, { id: i, marketCap: i * 1000 }])),
    vix_realtime: { price: 20 },
  };
  const { sectionStatus } = guardSnapshot({
    prevSnapshot: prev,
    sections: { fred: {}, crypto_universe: {}, coingecko_top: {}, global_metrics: {}, binance_oi: {}, vix_realtime: null, fear_greed: [], ken_french: [], etf_flows: {} },
  });
  const env = buildEnvelope(sectionStatus);
  const envStr = JSON.stringify(env);
  for (const name of ['crypto_universe', 'vix_realtime']) {
    assert.equal(env.sections[name].value, undefined, `${name} envelope entry must not embed the section value`);
  }
  assert.ok(envStr.length < 2000, `envelope must stay tiny (got ${envStr.length} bytes)`);
});

// ═══ P5 sections_meta (plan §4): per-section as_of + source ═════════════════

test('deriveAsOf: per-section extractors on live-verified shapes', () => {
  const { deriveAsOf } = guardModule;
  // fred: rows carry {date, time, value}; max time across series
  const fred = {
    M2SL: [{ date: '2026-10-01', time: Date.parse('2026-10-01'), value: 1 }],
    WALCL: [{ date: '2026-12-17', time: Date.parse('2026-12-17'), value: 6.3 }],
  };
  assert.equal(deriveAsOf('fred', fred), Date.parse('2026-12-17'));
  // etf_flows: rows carry {date, total}
  const etf = { BTC: [{ date: '2026-12-21', total: -1 }], ETH: [{ date: '2026-12-20', total: 2 }] };
  assert.equal(deriveAsOf('etf_flows', etf), Date.parse('2026-12-21'));
  // fear_greed: rows carry {time, value}
  const fg = [{ time: 100 }, { time: 200 }, { time: 150 }];
  assert.equal(deriveAsOf('fear_greed', fg), 200);
  // ken_french: last row {year, month} (1-based month in the file)
  const kf = [{ year: 2026, month: 10 }, { year: 2026, month: 11 }];
  assert.equal(deriveAsOf('ken_french', kf), new Date(2026, 11, 0, 23, 59, 59).getTime());
  // factor_watch: self-reports {timestamp, as_of}
  const fw = { timestamp: '2026-12-22T05:38:52.775Z', as_of: '2026-12-21' };
  assert.equal(deriveAsOf('factor_watch', fw), Date.parse('2026-12-22T05:38:52.775Z'));
  // tradfi_ohlcv: last candle .t per symbol, max across
  const tf = { SPX: [{ t: 1000 }], NET: [{ t: 2000 }] };
  assert.equal(deriveAsOf('tradfi_ohlcv', tf), 2000);
  // Dateless sections: honestly null (inventing a stamp = fabrication)
  assert.equal(deriveAsOf('coingecko_top', { BTC: { price: 1 } }), null);
  assert.equal(deriveAsOf('binance_oi', { BTC: { oiUsd: 1 } }), null);
  assert.equal(deriveAsOf('vix_realtime', null), null);
  // Malformed input never throws (observability must not block shipping)
  assert.equal(deriveAsOf('fred', 'garbage-string'), null);
  assert.equal(deriveAsOf('tradfi_ohlcv', { SPX: 'not-candles' }), null);
});

test('P5: whole-section carry attaches source + derived as_of to non-ok entries', () => {
  // fear_greed empty fresh, prev carries rows with .time — entry must get
  // source + an as_of derived from the CARRIED rows' newest observation.
  const prev = {
    ...NOW(),
    fear_greed: [{ time: Date.now() - 2 * 3.6e6, value: 40 }],
  };
  const { sectionStatus } = guardSnapshot({
    prevSnapshot: prev,
    sections: { fred: {}, crypto_universe: {}, coingecko_top: {}, global_metrics: {}, binance_oi: {}, vix_realtime: null, fear_greed: [], ken_french: [], etf_flows: {} },
  });
  const st = sectionStatus.fear_greed;
  assert.equal(st.status, 'stale-carried');
  assert.equal(st.source, 'alternative.me');
  // carryForward's own vintage as_of (prev snapshot stamp) wins over
  // re-derivation when present — one as_of, never two.
  assert.equal(st.as_of, prev.generated_at);
});

test('P5: dict-section degraded entry carries source + as_of from shipped rows', () => {
  const fred = {
    M2SL: [{ date: '2026-12-20', time: Date.parse('2026-12-20'), value: 1 }],
    WALCL: [],  // one empty series → degraded, series_status lists WALCL
  };
  const { sectionStatus } = guardSnapshot({ prevSnapshot: NOW(), sections: {
    fred, crypto_universe: {}, coingecko_top: {}, global_metrics: {}, binance_oi: {}, vix_realtime: null, fear_greed: [], ken_french: [], etf_flows: {},
  } });
  const st = sectionStatus.fred;
  assert.equal(st.status, 'degraded');
  assert.equal(st.source, 'fred');
  assert.equal(st.as_of, new Date(Date.parse('2026-12-20')).toISOString());
  assert.equal(st.series_status.WALCL, 'empty-upstream');
});

test('P5: preGuarded tradfi gets a REAL as_of (candles), not the null placeholder', () => {
  // Regression target: the P0 code wrote `as_of: null` for stale-carried
  // tradfi even when the carried value's candle dates were derivable.
  const candles = { SPX: [{ t: 1795185000000, o: 1, h: 2, l: 0.5, c: 1.5, v: 100 }] };
  const { sectionStatus } = guardSnapshot({
    prevSnapshot: NOW(),
    sections: { fred: {}, crypto_universe: {}, coingecko_top: {}, global_metrics: {}, binance_oi: {}, vix_realtime: null, fear_greed: [], ken_french: [], etf_flows: {}, tradfi_ohlcv: candles },
    preGuarded: { tradfi_ohlcv: 'stale-carried' },
  });
  const st = sectionStatus.tradfi_ohlcv;
  assert.equal(st.status, 'stale-carried');
  assert.equal(st.source, 'yahoo-finance');
  assert.equal(st.as_of, new Date(1795185000000).toISOString());
  assert.notEqual(st.as_of, null);
});

test('P5→R7: all-ok snapshot has a FULL envelope with source/as_of (contract changed 2026-12-24)', () => {
  const { sectionStatus, values } = guardSnapshot({
    prevSnapshot: NOW(),
    sections: {
      fred: { M2SL: [{ date: '2026-12-20', time: Date.parse('2026-12-20'), value: 1 }] },
      crypto_universe: Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`C${i}`, { id: i }])),
      coingecko_top: { BTC: { price: 1 } },
      global_metrics: { btcDominance: 54 },
      binance_oi: Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`S${i}`, { oiUsd: 1 }])),
      vix_realtime: { price: 21 },
      fear_greed: [{ time: Date.now(), value: 50 }],
      ken_french: [{ year: 2026, month: 11 }],
      etf_flows: { BTC: [{ date: '2026-12-21', total: 1 }] },
    },
  });
  const env = buildEnvelope(sectionStatus);
  // R7: every guarded section appears, ok included, with source + as_of
  // where derivable. (The pre-R7 contract pinned the opposite — an empty
  // all-ok envelope — which left healthy sections with no vintage/
  // provenance anywhere; that was the review's finding.)
  for (const [name, st] of Object.entries(sectionStatus)) {
    if (st.status !== 'ok') continue;
    assert.ok(env.sections[name], `ok section ${name} must appear in the R7 envelope`);
    assert.equal(env.sections[name].status, 'ok');
    assert.ok(env.sections[name].source, `ok section ${name} carries its source`);
  }
  // Sections with derivable dates carry as_of (fred rows have .time);
  // dateless ones (coingecko_top etc.) honestly omit it.
  assert.ok(env.sections.fred.as_of, 'fred (rows carry .time) has as_of');
  assert.equal(env.sections.coingecko_top.as_of, undefined, 'dateless section omits as_of (no fabricated stamps)');
});

// ── N-4 (2026-12-23 review): factor_watch carry ages by VINTAGE, not scrape time ──
test('factorWatchCarryDecision: fresh as_of vintage carries even when the scrape timestamp is old', () => {
  const NOW = Date.parse('2026-12-23T06:00:00Z');
  // Late-evening scrape (timestamp 30h ago — e.g. a skipped run) of site
  // data dated yesterday 20:00 (as_of 10h ago): the OLD timestamp-based
  // carry would refuse this; the vintage says the data is current — carry.
  const prevFw = { as_of: '2026-12-22T20:00:00Z', timestamp: '2026-12-21T00:00:00Z' };
  const d = factorWatchCarryDecision(prevFw, NOW);
  assert.ok(d.carry, `as_of 10h old must carry (got vintageAgeH=${d.vintageAgeH.toFixed(1)})`);
});

test('factorWatchCarryDecision: stale as_of vintage is refused even when the scrape timestamp is fresh', () => {
  const NOW = Date.parse('2026-12-23T06:00:00Z');
  // A scrape 2h ago of data whose site date is 3 days old: timestamp-based
  // carry would accept it; vintage refuses. (Bare date = midnight UTC.)
  const prevFw = { as_of: '2026-12-20T00:00:00Z', timestamp: '2026-12-23T04:00:00Z' };
  const d = factorWatchCarryDecision(prevFw, NOW);
  assert.ok(!d.carry, `as_of 3d old must NOT carry (got vintageAgeH=${d.vintageAgeH})`);
});

test('factorWatchCarryDecision: pre-as_of snapshots fall back to timestamp; garbage refuses', () => {
  const NOW = Date.parse('2026-12-23T06:00:00Z');
  // Legacy payload without as_of: timestamp is the only vintage signal
  // (6h old — inside the cap).
  const legacy = { timestamp: '2026-12-23T00:00:00Z' };
  assert.ok(factorWatchCarryDecision(legacy, NOW).carry, 'legacy timestamp-only carry');
  // Neither field parseable → NaN age → refuse (fail-closed).
  const garbage = { as_of: 'not-a-date', timestamp: null };
  const d = factorWatchCarryDecision(garbage, NOW);
  assert.ok(!d.carry, 'undeterminable vintage must refuse');
  assert.ok(!Number.isFinite(d.vintageAgeH));
});


// ═══ R7 (2026-12-24): the envelope lists EVERY section, with as_of + source ═══
// The plan promised as_of/source for every section; the envelope listed
// only flagged ones, so healthy sections had no machine-readable vintage
// or provenance anywhere. New contract:
//   - sections.<name> exists for EVERY guarded section, including ok ones
//     ({status:'ok', label, source, as_of?}).
//   - Absence from sections STILL means 'ok' for old readers (a section
//     the guard doesn't know about — e.g. factor_watch_history — stays
//     absent; absence was never a guarantee of presence).
//   - Metadata-only rule unchanged; status.json's flagged_sections and
//     critical_empty still EXCLUDE ok sections (paging semantics frozen).
test('R7: buildEnvelope lists EVERY section, ok included, with source + as_of', () => {
  const env = buildEnvelope({
    fred: { status: 'ok', label: 'fred', source: 'fred', as_of: '2026-12-20T00:00:00.000Z' },
    vix_realtime: { status: 'stale-carried', label: 'vix_realtime', source: 'cboe', detail: 'carried (2.0h old)' },
    crypto_universe: { status: 'ok', label: 'crypto_universe', source: 'cmc' },
  });
  assert.equal(env.schema_version, SCHEMA_VERSION);
  // ALL THREE present now — ok entries no longer dropped
  assert.deepEqual(Object.keys(env.sections).sort(), ['crypto_universe', 'fred', 'vix_realtime']);
  assert.equal(env.sections.fred.status, 'ok');
  assert.equal(env.sections.fred.source, 'fred');
  assert.equal(env.sections.fred.as_of, '2026-12-20T00:00:00.000Z');
  assert.equal(env.sections.vix_realtime.status, 'stale-carried');
  assert.equal(env.sections.crypto_universe.source, 'cmc');
  // metadata-only still holds
  assert.equal(env.sections.fred.value, undefined);
});

test('R7: guardSnapshot ok sections carry status/label/source (+as_of where derivable)', () => {
  // A fresh, healthy section must come out of the guard with its
  // provenance attached — not silently dropped from sectionStatus.
  const fresh = {
    sections: {
      fear_greed: [{ time: Date.now() - 3.6e6, value: 40, classification: 'fear' }],
    },
    preGuarded: {},
  };
  const { sectionStatus } = guardSnapshot({ prevSnapshot: null, ...fresh });
  assert.equal(sectionStatus.fear_greed.status, 'ok');
  assert.equal(sectionStatus.fear_greed.label, 'fear_greed');
  assert.equal(sectionStatus.fear_greed.source, 'alternative.me');
  assert.ok(sectionStatus.fear_greed.as_of, 'as_of derivable from fear_greed rows (time field)');
});

test('R7: buildStatusFile flagged_sections still EXCLUDES ok sections under the new envelope', () => {
  const status = buildStatusFile({
    generatedAt: '2026-12-24T00:00:00Z',
    sectionStatus: {
      fred: { status: 'ok', label: 'fred', source: 'fred' },
      vix_realtime: { status: 'stale-carried', label: 'vix_realtime', source: 'cboe' },
    },
    critical: ['fred', 'vix_realtime'],
  });
  assert.deepEqual(status.flagged_sections, ['vix_realtime'], 'ok sections must never page or flag');
  assert.deepEqual(status.critical_empty, []);
});

test('R7: buildEnvelope ok-entry cost sanity (all-ok snapshot stays tiny)', () => {
  const n = 14;   // ~the real section count
  const sectionStatus = {};
  for (let i = 0; i < n; i++) {
    sectionStatus[`s_${i}`] = { status: 'ok', label: `s_${i}`, source: 'src', as_of: '2026-12-24T00:00:00.000Z' };
  }
  const envStr = JSON.stringify(buildEnvelope(sectionStatus));
  assert.ok(envStr.length < 2500, `all-ok envelope with ok entries must stay small (got ${envStr.length} bytes)`);
});
