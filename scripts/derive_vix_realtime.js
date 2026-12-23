// derive_vix_realtime.js — issue #18 fallback (2026-12-23).
//
// vix_realtime (the CBOE delayed-quotes JSON: price/change/OHLC/prevClose
// of _VIX) has been empty-upstream since 2026-12-21: cdn.cboe.com 307s to
// cdn-api.cboe.com, which 403s EVERY datacenter IP (Akamai bot filter —
// reproduced from the sandbox and the runners with and without a browser
// User-Agent; it is an IP-class block, not a UA block). No fix exists on
// the CBOE side; the section needs a different supplier or it stays
// empty-upstream forever (health-check issue #18 keeps paging).
//
// The fix: derive the section from the ^VIX daily bar the tradfi fetch
// ALREADY collects (Yahoo, scripts/build_snapshot.js:1092 — 'VIX':'^VIX').
// Zero new upstreams, zero new credentials, and the derivation is
// honest: the derived value carries provenance fields the CBOE payload
// never had (source: 'yahoo-^VIX-daily-bar', derivation: a fixed mapping,
// as_of: the bar's own date) so the guard envelope can tell a real-time
// CBOE quote from a derived daily bar. Consumers: the regime engine does
// NOT read vix_realtime (it uses getLatest('VIX') — the Yahoo bar —
// directly); vix_realtime feeds status.json + the health check, so this
// restores the monitored surface without touching signal inputs (INCIDENTS
// I-1 rule: no signal-input changes without owner sign-off — this is a
// monitoring-section repair, not a signal change).
//
// Mapping (bar -> realtime shape, field by field):
//   price        <- c          (last daily close)
//   open/high/low/close  <- o/h/l/c
//   change       <- c - o     (intraday change of the same daily bar —
//                              NOT the CBOE prev-close delta; documented
//                              difference, kept honest by the provenance)
//   changePercent<- (c-o)/o*100
//   prevClose    <- previous bar's c (n-2 close) — matches CBOE's
//                              "prev day close" semantics
//   timestamp/lastTradeTime <- bar t (ms epoch) — labeled as the daily
//                              bar's date, not an intraday quote time.
// Field-level honesty over shape-level mimicry: every consumer
// (status.json rendering, health check emptiness) only needs the section
// non-empty + flagged provenance; nothing computes on the intraday
// delta.

// Build the realtime-shaped object from a ^VIX candle array.
// Returns null when the bars are missing/too thin (caller keeps the
// CBOE result — usually null — and the guard flags empty-upstream).
export function deriveVixRealtime(candles) {
  if (!Array.isArray(candles) || candles.length === 0) return null;
  const last = candles[candles.length - 1];
  if (!last || typeof last.c !== 'number' || last.c <= 0) return null;
  const prev = candles.length >= 2 ? candles[candles.length - 2] : null;
  const o = typeof last.o === 'number' && last.o > 0 ? last.o : last.c;
  const h = typeof last.h === 'number' && last.h >= last.c ? last.h : last.c;
  const l = typeof last.l === 'number' && last.l > 0 && last.l <= last.c ? last.l : last.c;
  const change = last.c - o;
  return {
    price: last.c,
    change,
    changePercent: o > 0 ? (change / o) * 100 : 0,
    open: o,
    high: h,
    low: l,
    close: last.c,
    prevClose: prev && typeof prev.c === 'number' ? prev.c : null,
    // provenance fields (the CBOE payload never had these; the guard
    // envelope and any debugging session want them):
    source: 'yahoo-^VIX-daily-bar',
    as_of: typeof last.t === 'number' ? new Date(last.t).toISOString() : null,
    derived: true,
  };
}

// Fallback chain: CBOE first (real-time when it works), derived bar
// second. Returns { value, derived } so the caller can log honestly.
export function resolveVixRealtime(cboeResult, tradfiOHLCV) {
  if (cboeResult) return { value: cboeResult, derived: false };
  const bars = tradfiOHLCV && typeof tradfiOHLCV === 'object' ? tradfiOHLCV.VIX : null;
  const value = deriveVixRealtime(bars);
  if (value) return { value, derived: true };
  return { value: null, derived: false };
}
