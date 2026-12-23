// derive_vix_realtime.test.js — issue #18 fallback tests (2026-12-23).
//
// Pins the contract of scripts/derive_vix_realtime.js:
//   1. happy path: healthy ^VIX bars -> realtime-shaped value with
//      provenance (source, as_of, derived:true) and prevClose from bar n-2;
//   2. thin/missing bars -> null (caller keeps the CBOE null, guard flags
//      empty-upstream — no fake data);
//   3. degenerate bars (null close, non-positive, prev missing) -> honest
//      defaults (open falls back to close etc.), never invented values;
//   4. resolveVixRealtime precedence: CBOE real-time wins when present;
//      derivation only fills when CBOE is null; both null -> null.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveVixRealtime, resolveVixRealtime } from './derive_vix_realtime.js';

const bar = (t, o, h, l, c) => ({ t, o, h, l, c, v: 0 });

test('healthy bars -> derived realtime value with provenance + prevClose', () => {
  const bars = [bar(1797753600000, 16.5, 18, 16, 17.5), bar(1797840000000, 17.7, 17.9, 16.8, 17.0)];
  const v = deriveVixRealtime(bars);
  assert.ok(v, 'derivation succeeds');
  assert.equal(v.price, 17.0);
  assert.equal(v.close, 17.0);
  assert.equal(v.open, 17.7);
  assert.equal(v.high, 17.9);
  assert.equal(v.low, 16.8);
  assert.equal(v.prevClose, 17.5, 'prevClose = previous bar close');
  assert.equal(v.change, 17.0 - 17.7);
  assert.ok(Math.abs(v.changePercent - ((17.0 - 17.7) / 17.7) * 100) < 1e-9);
  assert.equal(v.source, 'yahoo-^VIX-daily-bar');
  assert.equal(v.derived, true);
  assert.equal(v.as_of, new Date(1797840000000).toISOString());
});

test('empty / missing / non-array bars -> null (no fake data)', () => {
  assert.equal(deriveVixRealtime(null), null);
  assert.equal(deriveVixRealtime(undefined), null);
  assert.equal(deriveVixRealtime([]), null);
  assert.equal(deriveVixRealtime('nope'), null);
  // last bar unreadable close -> refuse rather than invent
  assert.equal(deriveVixRealtime([bar(1, 10, 12, 9, null)]), null);
  assert.equal(deriveVixRealtime([bar(1, 10, 12, 9, 0)]), null);
});

test('degenerate bar fields -> honest fallbacks (open=close etc.), never invented', () => {
  // open missing -> close; high missing -> close; low above close -> close
  const v = deriveVixRealtime([bar(1797840000000, null, null, 99, 17.0)]);
  assert.ok(v);
  assert.equal(v.open, 17.0, 'open falls back to close');
  assert.equal(v.high, 17.0, 'high falls back to close');
  assert.equal(v.low, 17.0, 'low>close clamped to close');
  assert.equal(v.prevClose, null, 'single bar -> prevClose null');
  assert.equal(v.change, 0);
  assert.equal(v.changePercent, 0);
});

test('resolveVixRealtime precedence: CBOE wins; derivation only fills null', () => {
  const cboe = { price: 18.2, source: 'cboe', derived: false };
  const bars = [bar(1, 10, 11, 9, 10.5)];
  assert.deepEqual(
    resolveVixRealtime(cboe, { VIX: bars }),
    { value: cboe, derived: false },
    'real CBOE result wins over derivation',
  );
  const d = resolveVixRealtime(null, { VIX: bars });
  assert.equal(d.derived, true);
  assert.equal(d.value.price, 10.5);
  const none = resolveVixRealtime(null, null);
  assert.equal(none.value, null);
  assert.equal(none.derived, false);
});

test('as_of provenance is the bar date when t missing -> null (not invented)', () => {
  const v = deriveVixRealtime([{ o: 10, h: 11, l: 9, c: 10.5 }]); // no t
  assert.ok(v);
  assert.equal(v.as_of, null);
});
