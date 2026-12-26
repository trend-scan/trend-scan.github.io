#!/usr/bin/env node
/**
 * snapshot_validate.test.js — tests for the P2-4 pre-publish gate
 * (scripts/validate_snapshot.js).
 *
 * The validator is a CLI (process.exit-based, fail-closed), so the tests
 * exercise it as a subprocess against fixture files written to a temp dir —
 * the same contract the CI workflow will use. Every case asserts BOTH the
 * exit code and (where it matters) the specific violation code in stderr,
 * so a regression that turns a refusal into a pass (or vice versa) is caught.
 *
 * Cases:
 *   - happy path: a fully-guarded valid snapshot + matching status.json → 0
 *   - E1 missing legacy key / undeclared key → 1
 *   - E2 bad schema_version, missing envelope, unknown status, envelope
 *     .value leak → 1
 *   - E3 empty critical FRED series / empty critical section → 1;
 *     VALIDATE_SNAPSHOT_STRICT_FRED=0 downgrades FRED empties (known-outage
 *     operator escape hatch) → 0
 *   - E4 stale generated_at / future-dated stamp → 1
 *   - E5 undersized file / envelope-vs-status disagreement → 1
 *   - exit 2: missing file / bad JSON
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

import { SCHEMA_VERSION, guardSnapshot, buildEnvelope, buildStatusFile, markSection } from './snapshot_guard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VALIDATOR = path.resolve(__dirname, 'validate_snapshot.js');

// Same import discipline as the validator itself: never a private copy.
const { LEGACY_KEYS } = await import('./snapshot_contract.test.js');

// Build a snapshot fixture that passes the whole gate, then let cases
// corrupt one thing at a time. Sizes: snapshot must be ≥ 50 KB, so the
// crypto_universe fixture carries padding rows.
function buildValidSnapshot() {
  const sections = {
    fred: Object.fromEntries(['M2SL', 'WALCL', 'WTREGEN', 'RRPONTSYD', 'NFCI', 'BAMLH0A0HYM2', 'T10YIE']
      .map(id => [id, [{ date: '2026-12-20', value: 1 }]])),
    crypto_universe: Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`C${i}`, { id: i, name: `Coin ${i}`, padding: 'x'.repeat(160) }])),
    coingecko_top: { BTC: { price: 1 } },
    global_metrics: { btcDominance: 54 },
    binance_oi: Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`S${i}`, { oiUsd: 1 }])),
    vix_realtime: { price: 20, change: 1 },
    fear_greed: [{ value: 14 }],
    ken_french: [{ year: 2026, month: 11 }],  // Nov 30 vintage — month 12 would be a future stamp under R7's ok-section as_of
    etf_flows: { BTC: [{ date: '2026-12-21', total: -197.2 }] },
  };
  const { values, sectionStatus } = guardSnapshot({ prevSnapshot: null, sections });
  const snap = {
    generated_at: new Date().toISOString(),
    ...buildEnvelope(sectionStatus),
    ...Object.fromEntries(LEGACY_KEYS.filter(k => k !== 'generated_at' && k !== 'schema_version' && k !== 'sections').map(k => {
      if (k in values) return [k, values[k]];
      // Legacy keys the guard doesn't manage (histories, computed, btc_*):
      // minimal non-empty stand-ins so the frozen-shape check has its keys.
      if (k === 'fred') return [k, values.fred];
      if (k.endsWith('_history')) return [k, [{ date: '2026-12-21', value: 1 }]];
      if (k === 'tradfi_ohlcv') return [k, { AAPL: [{ date: '2026-12-21', close: 1 }] }];
      if (k === 'cmc_trending') return [k, { trending: [] }];
      if (k === 'signal_metrics') return [k, { btc: { verdict: 'NEUTRAL' } }];
      return [k, { placeholder: true }];
    })),
  };
  // guardSnapshot returns values for exactly the guarded sections; make
  // sure those take precedence over the stand-ins above.
  for (const [k, v] of Object.entries(values)) snap[k] = v;
  const status = buildStatusFile({
    generatedAt: snap.generated_at,
    sectionStatus,
    critical: [],
    prevAgeH: 1,
  });
  return { snap, status };
}

function runValidator(args, env = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tsval-'));
  const snapPath = path.join(tmp, 'snapshot.json');
  const statusPath = path.join(tmp, 'status.json');
  return { tmp, snapPath, statusPath };
}

function writeCase({ snap, status }) {
  const { tmp, snapPath, statusPath } = runValidator();
  fs.writeFileSync(snapPath, JSON.stringify(snap));
  if (status != null) fs.writeFileSync(statusPath, JSON.stringify(status));
  // P2-4 review 2026-12-22: the tradfi companion is part of the contract
  // set — the gate fails (not warns) without it. Write a valid one next to
  // the snapshot unless the case itself provides its own (cases that test
  // tradfi-edge behavior write their own to control its content).
  const tradfiPath = path.join(tmp, 'snapshot.tradfi.json');
  fs.writeFileSync(tradfiPath, JSON.stringify({
    generated_at: snap.generated_at,
    tradfi_ohlcv: { AAPL: [{ date: '2026-12-21', close: 1 }] },
  }));
  return { snapPath, statusPath: status != null ? statusPath : null, tradfiPath, tmp };
}

function run(snapPath, statusPath, env = {}, tradfiPath = null, extraArgs = []) {
  const args = ['--import', './scripts/esm-ext-hook-register.mjs', VALIDATOR];
  if (statusPath) args.push(snapPath, statusPath);
  else args.push(snapPath);
  if (tradfiPath) args.push(tradfiPath);
  args.push(...extraArgs);
  try {
    const stdout = execFileSync('node', args, { env: { ...process.env, ...env }, cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
    return { code: 0, out: stdout };
  } catch (e) {
    return { code: e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

// ── cases ───────────────────────────────────────────────────────────────────

test('validate: happy path — guarded snapshot + matching status.json passes', () => {
  const { snap, status } = buildValidSnapshot();
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /publish-safe/);
});

test('validate: snapshot-only (no status.json arg) still passes', () => {
  const { snap } = buildValidSnapshot();
  const { snapPath } = writeCase({ snap });
  const r = run(snapPath, null);
  assert.equal(r.code, 0, r.out);
});

test('E1: missing legacy key refuses publish', () => {
  const { snap, status } = buildValidSnapshot();
  delete snap.fear_greed;
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /E1.*fear_greed/);
});

test('E1: undeclared top-level key refuses publish', () => {
  const { snap, status } = buildValidSnapshot();
  snap.total_new_key = 1;
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /E1.*total_new_key/);
});

test('E2: wrong schema_version refuses publish', () => {
  const { snap, status } = buildValidSnapshot();
  snap.schema_version = '0.9.9';
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /E2.*schema_version/);
});

test('E2: missing sections envelope refuses publish', () => {
  const { snap, status } = buildValidSnapshot();
  delete snap.sections;
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /E2.*envelope missing/);
});

test('E2: unknown section status refuses publish', () => {
  const { snap, status } = buildValidSnapshot();
  snap.sections = { vix_realtime: { status: 'mostly-fine', label: 'vix_realtime' } };
  const { snapPath } = writeCase({ snap });
  const r = run(snapPath, null);
  assert.equal(r.code, 1);
  assert.match(r.out, /E2.*mostly-fine/);
});

test('E2: envelope .value leak refuses publish (P0-2 leak regression)', () => {
  const { snap } = buildValidSnapshot();
  snap.sections = { crypto_universe: { status: 'stale-carried', label: 'crypto_universe', value: snap.crypto_universe } };
  const { snapPath } = writeCase({ snap });
  const r = run(snapPath, null);
  assert.equal(r.code, 1);
  assert.match(r.out, /E2.*\.value/);
});

test('E3: empty critical FRED series UNFLAGGED refuses publish (envelope lies)', () => {
  const { snap, status } = buildValidSnapshot();
  // Data emptied, envelope not updated to match — the silent-empty lie.
  snap.fred.WALCL = [];
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /E3.*fred\.WALCL.*not flagged/);
});

test('E3: empty critical FRED series HONESTLY FLAGGED passes (flag, not refuse — P0-2 contract)', () => {
  const { snap, status } = buildValidSnapshot();
  snap.fred.WALCL = [];
  snap.sections = snap.sections || {};
  snap.sections.fred = { status: 'degraded', label: 'fred', series_status: { WALCL: 'empty-upstream' } };
  // status.json must agree with the envelope (E5): fred flagged both places.
  status.sections.fred = { status: 'degraded', label: 'fred', series_status: { WALCL: 'empty-upstream' } };
  status.flagged_sections = [...new Set([...(status.flagged_sections || []), 'fred'])].sort();
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 0, r.out);
});

test('E3: populated FRED series declared empty-upstream refuses publish (misflag)', () => {
  const { snap } = buildValidSnapshot();
  snap.sections = snap.sections || {};
  snap.sections.fred = { status: 'degraded', label: 'fred', series_status: { WALCL: 'empty-upstream' } };
  const { snapPath } = writeCase({ snap });
  const r = run(snapPath, null);
  assert.equal(r.code, 1);
  assert.match(r.out, /E3.*fred\.WALCL.*misflagged|E3.*WALCL/);
});

test('E3: empty section declared ok refuses publish (silent-empty lie)', () => {
  const { snap, status } = buildValidSnapshot();
  snap.fear_greed = [];
  // envelope lists only non-ok sections — absence means 'ok', so an emptied
  // section with no envelope entry is exactly the silent lie P0-2 killed.
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /E3.*fear_greed/);
});

test('E3: empty section honestly flagged empty-upstream passes (the live vix_realtime state)', () => {
  const { snap, status } = buildValidSnapshot();
  snap.vix_realtime = null;
  snap.sections = snap.sections || {};
  snap.sections.vix_realtime = { status: 'empty-upstream', label: 'vix_realtime', detail: 'no fresh data and no previous data to carry' };
  status.sections.vix_realtime = { status: 'empty-upstream', label: 'vix_realtime' };
  status.flagged_sections = ['vix_realtime'];
  status.critical_empty = ['vix_realtime'];
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 0, r.out);
});

test('E3: envelope lists a section missing from the snapshot refuses publish', () => {
  const { snap, status } = buildValidSnapshot();
  snap.sections = snap.sections || {};
  snap.sections.ghost_section = { status: 'stale-carried', label: 'ghost_section' };
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /E3.*ghost_section/);
});

test('E4: stale generated_at refuses publish', () => {
  const { snap, status } = buildValidSnapshot();
  snap.generated_at = new Date(Date.now() - 12 * 3.6e6).toISOString();
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /E4/);
});

test('E4: future-dated generated_at refuses publish', () => {
  const { snap, status } = buildValidSnapshot();
  snap.generated_at = new Date(Date.now() + 6 * 3.6e6).toISOString();
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /E4.*future/);
});

test('E5: undersized snapshot refuses publish', () => {
  const { snap, status } = buildValidSnapshot();
  // Strip the padding to collapse below 50 KB while keeping every key.
  for (const v of Object.values(snap.crypto_universe)) v.padding = '';
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /E5.*(50 KB|bytes)/);
});

test('E5: envelope vs status.json disagreement refuses publish', () => {
  const { snap, status } = buildValidSnapshot();
  status.flagged_sections = ['fear_greed'];
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /E5.*agree/);
});

test('exit 2: missing snapshot file', () => {
  const r = run('/nonexistent/snapshot.json', null);
  assert.equal(r.code, 2);
});

test('exit 2: unparseable JSON', () => {
  const { tmp } = runValidator();
  const p = path.join(tmp, 'bad.json');
  fs.writeFileSync(p, '{not json');
  const r = run(p, null);
  assert.equal(r.code, 2);
});

test('E3: empty tradfi_ohlcv in the provided tradfi file refuses publish', () => {
  const { snap, status } = buildValidSnapshot();
  const { snapPath, statusPath, tmp } = writeCase({ snap, status });
  const tradfiPath = path.join(tmp, 'snapshot.tradfi.json');
  fs.writeFileSync(tradfiPath, JSON.stringify({ generated_at: snap.generated_at, tradfi_ohlcv: {} }));
  const r = run(snapPath, statusPath, {}, tradfiPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /E3.*tradfi_ohlcv/);
});

test('E3: empty tradfi_ohlcv honestly flagged in the envelope passes', () => {
  const { snap, status } = buildValidSnapshot();
  snap.sections = snap.sections || {};
  snap.sections.tradfi_ohlcv = { status: 'empty-upstream', label: 'tradfi_ohlcv' };
  status.sections.tradfi_ohlcv = { status: 'empty-upstream', label: 'tradfi_ohlcv' };
  status.flagged_sections = [...new Set([...(status.flagged_sections || []), 'tradfi_ohlcv'])].sort();
  const { snapPath, statusPath, tmp } = writeCase({ snap, status });
  const tradfiPath = path.join(tmp, 'snapshot.tradfi.json');
  fs.writeFileSync(tradfiPath, JSON.stringify({ generated_at: snap.generated_at, tradfi_ohlcv: {} }));
  const r = run(snapPath, statusPath, {}, tradfiPath);
  assert.equal(r.code, 0, r.out);
});

test('E3: populated tradfi file passes and silences the not-checked warning', () => {
  const { snap, status } = buildValidSnapshot();
  const { snapPath, statusPath, tmp } = writeCase({ snap, status });
  const tradfiPath = path.join(tmp, 'snapshot.tradfi.json');
  fs.writeFileSync(tradfiPath, JSON.stringify({ generated_at: snap.generated_at, tradfi_ohlcv: { AAPL: [{ date: '2026-12-21', close: 1 }] } }));
  const r = run(snapPath, statusPath, {}, tradfiPath);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /tradfi_ohlcv not checked/);
});

// ── P2-4 review 2026-12-22: missing tradfi is a REFUSAL, not a warning ────────
// tradfi_ohlcv is a CRITICAL section living only in snapshot.tradfi.json; a
// gate run that cannot see it cannot publish. These cases pin the new
// fail-closed semantics: no companion anywhere → exit 1; explicit
// --allow-missing-tradfi (inspection-only, never CI) → exit 0 + warning;
// auto-discovery finds the companion next to the snapshot → exit 0.

test('E3: missing snapshot.tradfi.json REFUSES publish (fail-closed, review 2026-12-22)', () => {
  const { snap, status } = buildValidSnapshot();
  const { snapPath, statusPath, tmp } = writeCase({ snap, status });
  fs.rmSync(path.join(tmp, 'snapshot.tradfi.json'));
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /E3.*tradfi_ohlcv NOT VERIFIED/);
  assert.match(r.out, /PUBLISH REFUSED/);
});

test('E3: --allow-missing-tradfi downgrades the refusal to a warning (inspection only)', () => {
  const { snap, status } = buildValidSnapshot();
  const { snapPath, statusPath, tmp } = writeCase({ snap, status });
  fs.rmSync(path.join(tmp, 'snapshot.tradfi.json'));
  const r = run(snapPath, statusPath, {}, null, ['--allow-missing-tradfi']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /tradfi_ohlcv not checked/);
  assert.match(r.out, /inspection only/);
});

test('E3: auto-discovery — companion next to the snapshot is found without an explicit arg', () => {
  const { snap, status } = buildValidSnapshot();
  const { snapPath, statusPath } = writeCase({ snap, status });
  // writeCase already dropped a valid tradfi companion next to the snapshot;
  // calling WITHOUT the explicit third arg exercises the auto-discovery.
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /NOT VERIFIED/);
  assert.doesNotMatch(r.out, /not checked/);
});

test('E3: missing tradfi REFUSES even with the companion absent from the whole directory', () => {
  const { snap, status } = buildValidSnapshot();
  const { snapPath, statusPath, tmp } = writeCase({ snap, status });
  fs.rmSync(path.join(tmp, 'snapshot.tradfi.json'));
  // Point the tradfi arg at a path that does not exist — exit 2 (fail-closed
  // load), the same way CI behaves when the fetch step found nothing.
  const r = run(snapPath, statusPath, {}, path.join(tmp, 'nonexistent.tradfi.json'));
  assert.equal(r.code, 2);
});

// ═══ P5 sections_meta (plan §4): E2 validates as_of + source ═══════════════

test('E2 (P5): valid as_of + source on a listed section — gate passes', () => {
  // Honest state: the section is REALLY empty (live vix_realtime specimen),
  // flagged in envelope AND status.json (E5), with the new fields attached.
  const { snap, status } = buildValidSnapshot();
  snap.vix_realtime = null;
  snap.sections = { vix_realtime: { status: 'empty-upstream', label: 'vix_realtime', source: 'cboe' } };
  status.sections.vix_realtime = snap.sections.vix_realtime;
  status.flagged_sections = ['vix_realtime'];
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 0, r.out);
});

test('E2 (P5): as_of on a stale-carried section with ISO stamp — gate passes', () => {
  // Honest state: fear_greed data PRESENT (carried), so stale-carried is the
  // truthful status; envelope + status.json agree (E5).
  const { snap, status } = buildValidSnapshot();
  snap.sections = {
    fear_greed: { status: 'stale-carried', label: 'fear_greed', source: 'alternative.me', as_of: new Date(Date.now() - 3 * 3.6e6).toISOString() },
  };
  status.sections.fear_greed = snap.sections.fear_greed;
  status.flagged_sections = ['fear_greed'];
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 0, r.out);
});

test('E2 (P5): malformed as_of — REFUSED', () => {
  const { snap, status } = buildValidSnapshot();
  snap.sections = { vix_realtime: { status: 'empty-upstream', label: 'vix_realtime', source: 'cboe', as_of: 'not-a-date' } };
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /as_of must be an ISO-8601 string/);
});

test('E2 (P5): future as_of (fabricated stamp) — REFUSED', () => {
  const { snap, status } = buildValidSnapshot();
  snap.sections = { fear_greed: { status: 'stale-carried', label: 'fear_greed', as_of: new Date(Date.now() + 86400e3).toISOString() } };
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /as_of is in the future/);
});

test('E2 (P5): non-string / empty source — REFUSED', () => {
  const { snap, status } = buildValidSnapshot();
  snap.sections = { vix_realtime: { status: 'empty-upstream', label: 'vix_realtime', source: 42 } };
  let { snapPath, statusPath } = writeCase({ snap, status });
  let r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /source must be a nonempty string/);

  const c2 = buildValidSnapshot();
  c2.snap.sections = { vix_realtime: { status: 'empty-upstream', label: 'vix_realtime', source: '' } };
  ({ snapPath, statusPath } = writeCase(c2));
  r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /source must be a nonempty string/);
});

test('E2 (P5): unknown envelope field — REFUSED (contract discipline)', () => {
  // New fields go through a SCHEMA_VERSION bump, not by smuggling them in.
  const { snap, status } = buildValidSnapshot();
  snap.sections = { vix_realtime: { status: 'empty-upstream', label: 'vix_realtime', vintage: 'yesterday' } };
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 1);
  assert.match(r.out, /unknown envelope field "vintage"/);
});

// ── N-3 (2026-12-23): 'dormant' is a valid envelope status ──────────────────
// Deploy #2138: the validator refused the first build carrying
// sections.cmc_trending = { status: 'dormant' } — unknown status. Dormant
// means the fetch is dead by design (key ships null for the frozen
// contract); this pin keeps it a first-class status.
test('E2: dormant cmc_trending section passes the publish gate', () => {
  // buildValidSnapshot returns { snap, status } (see the happy-path test).
  const { snap, status } = buildValidSnapshot();
  snap.cmc_trending = null;
  // The real build emits BOTH surfaces from one sectionStatus: the
  // envelope entry AND status.json's flagged list (E5 requires agreement).
  snap.sections = { ...snap.sections, cmc_trending: { status: 'dormant', label: 'cmc_trending' } };
  status.flagged_sections = [...new Set([...(status.flagged_sections || []), 'cmc_trending'])].sort();
  status.sections = { ...(status.sections || {}), cmc_trending: { status: 'dormant', label: 'cmc_trending' } };
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 0, `dormant status must pass, got:\n${r.out}`);
});

// ═══ Issue #22 (2026-12-26): mvrv_backfill has an honest-empty path now ═══
// Run #1770: CM 503 → mvrv_backfill null → E3 refused (silent-empty) —
// correct gate behavior but no honest path: the section wasn't guard-managed
// so nothing could flag it. build_snapshot now flags it empty-upstream when
// live+carry both fail; this pins that the flagged shape PASSES the gate.
test('E3: mvrv_backfill empty + flagged empty-upstream PASSES (issue #22 honest path)', () => {
  const { snap, status } = buildValidSnapshot();
  // The exact flag build_snapshot injects on the issue-#22 path
  snap.sections.mvrv_backfill = markSection('mvrv_backfill', 'empty-upstream', {
    detail: 'CM CSV fetch failed and no carryable previous snapshot (issue #22)',
  });
  snap.mvrv_backfill = null;   // the degraded reality, honestly flagged
  // status.json must agree on the flagged set (E5) — recompute it
  status.flagged_sections = [...new Set([...(status.flagged_sections || []), 'mvrv_backfill'])].sort();
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.equal(r.code, 0, `flagged empty mvrv_backfill must PASS the gate:\n${r.out}`);
});

test('E3 teeth: mvrv_backfill empty + UNflagged still REFUSES (issue #22 — the gate keeps its teeth)', () => {
  const { snap, status } = buildValidSnapshot();
  snap.mvrv_backfill = null;   // empty and NOT in sections — the silent-empty lie
  const { snapPath, statusPath } = writeCase({ snap, status });
  const r = run(snapPath, statusPath);
  assert.notEqual(r.code, 0, 'unflagged empty mvrv_backfill must still refuse (run #1770 behavior)');
  assert.match(r.out, /mvrv_backfill: empty in the data but declared ok\/absent/);
});
