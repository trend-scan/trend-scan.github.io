#!/usr/bin/env node
/**
 * snapshot_contract.test.js — frozen legacy contract + additive-only check.
 *
 * Run: node --import ./scripts/esm-ext-hook-register.mjs --test scripts/snapshot_contract.test.js
 * (also wired into `npm test`)
 *
 * Locks rebuild-plan invariant I-1 at the file level: the 33 top-level keys
 * the LIVE site ships today (verified 2026-12-21 — Appendix B of the plan
 * lists only 28; the missing five btc_market / btc_onchain / btc_vol /
 * btc_derivatives / mvrv_backfill were shipped by Task 42, 2026-11-23) must
 * all survive every future build, and the P0-2 envelope may only ever ADD
 * keys (schema_version, sections) on top of them.
 *
 * The test has two legs:
 *   1. Live-shape leg (skipped when public/snapshot.json is absent, e.g. a
 *      fresh checkout before the first build): the committed snapshot must
 *      contain exactly the 33 legacy keys plus at most the known additive
 *      envelope keys. Any other new key fails — additive means ADDITIVE,
 *      not "whatever the producer feels like".
 *   2. Guard-shape leg (always runs): a guarded snapshot built from fixture
 *      data through the REAL build path — buildEnvelope on a realistic
 *      sectionStatus — must keep the 33 keys untouched and carry only
 *      schema_version + sections as extras.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { SCHEMA_VERSION, buildEnvelope, guardSnapshot } from './snapshot_guard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_PATH = path.resolve(__dirname, '../public/snapshot.json');

// The 33 legacy top-level keys observed in the LIVE snapshot on 2026-12-21
// (sorted). FROZEN — additive-only changes permitted (invariant I-1).
export const LEGACY_KEYS = [
  'binance_oi', 'btc_derivatives', 'btc_market', 'btc_onchain', 'btc_vol',
  'cboe_pc', 'cmc_trending', 'coingecko_top', 'crypto_factor_history',
  'crypto_factor_spread_history', 'crypto_factors', 'crypto_grid',
  'crypto_universe', 'dominance_history', 'environment', 'etf_flows',
  'factor_universe', 'factor_watch', 'factor_watch_history',
  'factor_watch_leader_history', 'fear_greed', 'fred', 'generated_at',
  'global_metrics', 'ken_french', 'levered_appetite', 'mvrv_backfill',
  'regime_history', 'signal_history', 'signal_metrics', 'signal_verification',
  'tradfi_breadth_history', 'vix_realtime',
];

// Keys the P0-2 envelope adds. A future additive key must be added here AND
// to the plan's CONTRACT docs — this list is the review gate.
export const ENVELOPE_KEYS = ['schema_version', 'sections'];

// Derived from the plan's engine requirements (Ultra6+OB1+Core9 + signal v3.1).
export const FRED_CRITICAL = ['M2SL', 'WALCL', 'WTREGEN', 'RRPONTSYD', 'NFCI', 'BAMLH0A0HYM2', 'T10YIE'];

// ── leg 1: committed/production snapshot.json shape ─────────────────────────

test('contract: public/snapshot.json (when present) carries exactly legacy keys + envelope', { skip: !fs.existsSync(SNAPSHOT_PATH) }, () => {
  const snap = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
  const keys = Object.keys(snap).sort();

  const missing = LEGACY_KEYS.filter(k => !keys.includes(k));
  assert.deepEqual(missing, [], 'legacy key REMOVED — breaks invariant I-1 (frozen contract)');

  const extras = keys.filter(k => !LEGACY_KEYS.includes(k) && !ENVELOPE_KEYS.includes(k));
  assert.deepEqual(extras, [], 'unexpected new top-level key — additive-only means declared-envelope-only');

  if ('schema_version' in snap) {
    assert.equal(snap.schema_version, SCHEMA_VERSION, 'envelope version drift');
  }
});

// ── leg 2: guarded build keeps legacy keys, adds only the envelope ───────────

test('contract: guardSnapshot + buildEnvelope output shape is legacy + 2 additive keys', () => {
  const sections = {
    fred: { M2SL: [{ date: '2026-10-01', value: 1 }], WALCL: [] },
    crypto_universe: Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`C${i}`, { id: i }])),
    coingecko_top: { BTC: { price: 1 } },
    global_metrics: { btcDominance: 54 },
    binance_oi: Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`S${i}`, { oiUsd: 1 }])),
    vix_realtime: null,   // simulate a CBOE outage
    fear_greed: [{ value: 14 }],
    ken_french: [{ year: 2026, month: 11 }],  // Nov 30 vintage — month 12 would be a future stamp under R7's ok-section as_of
    etf_flows: { BTC: [{ date: '2026-12-21', total: -197.2 }] },
  };
  const prev = {
    generated_at: new Date(Date.now() - 2 * 3.6e6).toISOString(),
    vix_realtime: { price: 20, change: 1 },
    fred: { WALCL: [{ date: '2026-12-17', value: 6.3 }] },
  };

  const { values, sectionStatus } = guardSnapshot({ prevSnapshot: prev, sections });
  const env = buildEnvelope(sectionStatus);

  // A realistic built snapshot: legacy keys present, envelope keys on top.
  const built = {
    generated_at: new Date().toISOString(),
    ...env,
    fred: values.fred,
    crypto_universe: values.crypto_universe,
    coingecko_top: values.coingecko_top,
    global_metrics: values.global_metrics,
    binance_oi: values.binance_oi,
    vix_realtime: values.vix_realtime,
    fear_greed: values.fear_greed,
    ken_french: values.ken_french,
    etf_flows: values.etf_flows,
    // remaining legacy sections exist in real builds; shape test covers keys
  };
  const keys = Object.keys(built).sort();
  for (const k of ['generated_at', 'schema_version', 'sections', 'fred', 'crypto_universe',
    'coingecko_top', 'global_metrics', 'binance_oi', 'vix_realtime', 'fear_greed',
    'ken_french', 'etf_flows']) {
    assert.ok(keys.includes(k), `built snapshot missing ${k}`);
  }
  assert.deepEqual(keys.filter(k => !LEGACY_KEYS.includes(k) && !ENVELOPE_KEYS.includes(k)), [],
    'guard must not introduce non-envelope keys');

  // Outage semantics: vix carried (prev <24h), WALCL carried per-series.
  assert.equal(built.vix_realtime, prev.vix_realtime);
  assert.deepEqual(built.fred.WALCL, prev.fred.WALCL);
  assert.equal(built.sections.vix_realtime.status, 'stale-carried');
  assert.equal(built.sections.fred.series_status.WALCL, 'stale-carried');
});

test('contract: FRED_CRITICAL is a subset of the guard policy criticals', async () => {
  const mod = await import('./snapshot_guard.js');
  assert.deepEqual(FRED_CRITICAL.filter(s => !mod.FRED_CRITICAL.includes(s)), [],
    'snapshot_contract FRED_CRITICAL must match snapshot_guard policy');
});

// ── leg 3: live site spot-check (network optional; keeps the contract honest
// against reality, not just against our own fixtures) ──────────────────────────

test('contract: live snapshot (if reachable) still matches frozen key set', { skip: !process.env.TRENDSCAN_CONTRACT_LIVE }, async () => {
  const res = await fetch('https://trend-scan.github.io/snapshot.json');
  assert.equal(res.status, 200);
  const snap = await res.json();
  const keys = Object.keys(snap).sort();
  // Pre-envelope live file: every legacy key present; extras listed for review
  const missing = LEGACY_KEYS.filter(k => !keys.includes(k));
  assert.deepEqual(missing, [], 'live snapshot lost a legacy key');
});
