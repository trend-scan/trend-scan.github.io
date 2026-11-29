/**
 * funding.test.js — unit tests for the shared funding normalization helpers
 * (issue #15: Hyperliquid funding is hourly; annualizing it as 8h under-
 * reported fundingAnn 8× wherever HL had priority in the source chain).
 *
 * Run with:  npm test
 * (Node's built-in node:test framework — no extra deps)
 *
 * Coverage:
 *   1. toPer8h — converts a per-interval rate to the per-8h convention
 *      (HL hourly ×8, 4h venues ×2, 8h unchanged); null/invalid safe;
 *      defaults to 8h when the interval is unknown.
 *   2. annualizeFunding8h — per-8h rate → annualized % (×3×365).
 *   3. fundingAnnFromInterval — direct per-interval annualization for
 *      callers that kept raw rates (the issue's suggested formula:
 *      rate × (24 / intervalHours) × 365).
 *   4. Regression: the issue's live example — BTC ctx.funding 0.0000095239
 *      (hourly) must annualize to ~8.3%/yr, not the ~1.0% the old
 *      rate × 3 × 365 produced.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { annualizeFunding8h, fundingAnnFromInterval, toPer8h } from '../../src/lib/board/funding.js';

// ─── 1. toPer8h ───────────────────────────────────────────────────────────────

describe('funding.toPer8h — per-interval → per-8h normalization', () => {
  test('hourly rate (Hyperliquid) is scaled ×8', () => {
    assert.equal(toPer8h(0.0000018022, 1), 0.0000144176);
  });

  test('4h rate (Bybit/Bitget/Gate/Binance non-default symbols) is scaled ×2', () => {
    assert.equal(toPer8h(0.0001, 4), 0.0002);
  });

  test('8h rate passes through unchanged', () => {
    assert.equal(toPer8h(0.0001, 8), 0.0001);
  });

  test('unknown/invalid interval defaults to 8h (no scaling)', () => {
    assert.equal(toPer8h(0.0001, undefined), 0.0001);
    assert.equal(toPer8h(0.0001, 0), 0.0001);
    assert.equal(toPer8h(0.0001, NaN), 0.0001);
  });

  test('null/invalid rate returns null', () => {
    assert.equal(toPer8h(null, 1), null);
    assert.equal(toPer8h(NaN, 8), null);
  });
});

// ─── 2. annualizeFunding8h ────────────────────────────────────────────────────

describe('funding.annualizeFunding8h — per-8h rate → annualized %', () => {
  test('0.01% per 8h ≈ 10.95% per year', () => {
    assert.ok(Math.abs(annualizeFunding8h(0.0001) - 10.95) < 0.001);
  });

  test('negative rates annualize negatively (shorts pay longs)', () => {
    assert.ok(Math.abs(annualizeFunding8h(-0.0001) + 10.95) < 0.001);
  });

  test('null/invalid rate returns null', () => {
    assert.equal(annualizeFunding8h(null), null);
    assert.equal(annualizeFunding8h(NaN), null);
  });
});

// ─── 3. fundingAnnFromInterval ────────────────────────────────────────────────

describe('funding.fundingAnnFromInterval — raw per-interval annualization', () => {
  test('issue #15 suggested formula: rate × (24/ih) × 365 × 100', () => {
    // BTC hourly 0.0000095239 → ~8.34%/yr (the issue's live example, "about 8.3%")
    const ann = fundingAnnFromInterval(0.0000095239, 1);
    assert.ok(Math.abs(ann - 8.343) < 0.01, `got ${ann}`);
  });

  test('4h rate annualizes with ×6/day', () => {
    assert.ok(Math.abs(fundingAnnFromInterval(0.0001, 4) - 21.9) < 0.001);
  });

  test('null rate → null; interval fallback is 8h', () => {
    assert.equal(fundingAnnFromInterval(null, 4), null);
    assert.ok(Math.abs(fundingAnnFromInterval(0.0001, undefined) - 10.95) < 0.001);
  });
});

// ─── 4. End-to-end regression (issue #15's report) ────────────────────────────

describe('funding — issue #15 regression (HL hourly BTC rate)', () => {
  test('BTC 0.0000095239/hour annualizes to ~8.3%/yr, not ~1.0%', () => {
    // OLD (buggy): treat hourly rate as 8h → 0.0000095239 * 3 * 365 * 100 ≈ 1.04%
    const oldWrong = 0.0000095239 * 3 * 365 * 100;
    assert.ok(oldWrong < 1.1, 'sanity: old value was ~1.0%');

    // NEW: normalize to per-8h, then annualize
    const fixed = annualizeFunding8h(toPer8h(0.0000095239, 1));
    assert.ok(Math.abs(fixed - 8.343) < 0.01, `got ${fixed}`);
    assert.ok(fixed / oldWrong > 7.9 && fixed / oldWrong < 8.1, 'exactly the 8× under-report');
  });

  test('per-8h pipeline matches direct interval annualization', () => {
    const hourly = 0.0000123456;
    assert.ok(
      Math.abs(annualizeFunding8h(toPer8h(hourly, 1)) - fundingAnnFromInterval(hourly, 1)) < 1e-9
    );
  });
});
