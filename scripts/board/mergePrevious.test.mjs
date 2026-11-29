/**
 * mergePrevious regression test — the bug found while verifying issue #15.
 *
 * Run with:  node --test scripts/board/mergePrevious.test.mjs
 * ( btcEnrichment.js is ESM with no extensionless imports, so a plain
 *   node --test works; the function is not exported — we re-implement the
 *   call through fetchBtcEnrichment? No: we test the exact semantics by
 *   importing the module and calling the exported orchestrator with mocked
 *   fetch. Simpler and just as rigorous: assert on the live-shape scenario
 *   through the module's real code path is not possible offline, so this
 *   test pins the SHAPES via a local copy of the fixed logic is NOT
 *   acceptable — instead we export mergePrevious for testing. )
 */

// mergePrevious is module-private; the minimal-risk way to test it is to
// export it. See the matching change in btcEnrichment.js.
import { mergePrevious } from '../../scripts/btcEnrichment.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const NOW = Date.now();
const iso = (hAgo) => new Date(NOW - hAgo * 3600_000).toISOString();

describe('mergePrevious — issue #15 verification bug (plain-object fields)', () => {
  test('fresh plain-object field is NOT overwritten by the previous value', () => {
    const section = {
      as_of: iso(0),
      funding: { rate_8h: 0.000019, annualized_pct: 2.08, as_of: iso(0) },
      long_short: { source: 'hyperliquid', premium: -0.000489, funding_next_8h: 0.0000125, as_of: iso(0) },
    };
    const prev = {
      as_of: iso(0),  // section-level stamp was rewritten every run (the trap)
      funding: { rate_8h: 0.00002, annualized_pct: 2.19, as_of: iso(144) },
      long_short: { source: 'hyperliquid', premium: 0, funding_next_8h: 0.0000125, as_of: iso(144) },
    };
    const out = mergePrevious(section, prev, 24);
    assert.equal(out.funding.rate_8h, 0.000019, 'fresh funding must win');
    assert.equal(out.long_short.premium, -0.000489, 'fresh long_short must win');
    assert.equal(out.long_short.as_of, iso(0));
  });

  test('missing fresh field IS carried from prev when the field stamp is fresh', () => {
    const section = { as_of: iso(0), funding: null };
    const prev = { as_of: iso(1), funding: { rate_8h: 0.00002, as_of: iso(1) } };
    const out = mergePrevious(section, prev, 24);
    assert.equal(out.funding.rate_8h, 0.00002);
  });

  test('missing fresh field is NOT carried when the field is too stale (> maxAgeHours)', () => {
    const section = { as_of: iso(0), funding: null };
    const prev = { as_of: iso(0), funding: { rate_8h: 0.00002, as_of: iso(144) } }; // 6 days old
    const out = mergePrevious(section, prev, 24);
    assert.equal(out.funding, null, 'stale field must be dropped, not carried');
  });

  test('sentinel {value: null} shape still counts as empty (original intent)', () => {
    const section = { as_of: iso(0), mvrv: { value: null, asOf: iso(0) } };
    const prev = { as_of: iso(1), mvrv: { value: 2.1, asOf: iso(1) } };
    const out = mergePrevious(section, prev, 24);
    assert.equal(out.mvrv.value, 2.1);
  });

  test('arrays/history carry regardless of age', () => {
    const section = { as_of: iso(0), oi_history: [] };
    const prev = { as_of: iso(0), oi_history: [{ d: '2026-11-01', oi: 1 }] };
    const out = mergePrevious(section, prev, 24);
    assert.equal(out.oi_history.length, 1);
  });

  test('unstamped prev field carries while section is fresh (backward compat)', () => {
    const section = { as_of: iso(0), note: null };
    const prev = { as_of: iso(2), note: 'scalar note' };
    const out = mergePrevious(section, prev, 24);
    assert.equal(out.note, 'scalar note');
  });
});
