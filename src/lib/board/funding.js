// ─── Funding rate normalization + annualization (issue #15) ─────────────────
//
// Perps pay funding on different cadences per venue AND per symbol:
//   Hyperliquid  — hourly (predictedFundings reports fundingIntervalHours: 1
//                  for HlPerp; metaAndAssetCtxs' ctx.funding is the same
//                  hourly rate)
//   Bybit        — 8h default, 4h on most newer listings (instruments-info
//                  fundingInterval in minutes: 480 / 240 / 60)
//   OKX          — 8h default, some 4h (funding-rate-history returns the
//                  interval; the /funding-rate current endpoint does too)
//   Bitget       — 8h default, 4h on ~40% of symbols (current-fund-rate
//                  fundingRateInterval field)
//   Gate.io      — 8h default, 4h/1h on some (contracts funding_interval in
//                  seconds: 28800 / 14400 / 3600)
//   Binance      — 8h default, 4h/1h exceptions (fapi/v1/fundingInfo lists
//                  every symbol whose interval differs from 8h)
//
// Before this module, every consumer annualized whatever number it got as an
// 8h rate (rate * 3 * 365 * 100), which under-reported Hyperliquid-sourced
// funding 8× (and 4h venues 2×) — issue #15, reported by @harbourlark.
//
// Normalization convention: rates are stored PER 8H (the industry default)
// plus an `intervalHours` provenance field. annualizeFunding() converts a
// per-8h rate to an annualized percentage. Callers that kept raw per-interval
// rates can use fundingAnnFromInterval() instead.

/** Annualize a PER-8H funding rate to a percentage. 8h → 3×/day → ×365. */
export function annualizeFunding8h(rate8h) {
  return rate8h != null && Number.isFinite(rate8h) ? rate8h * 3 * 365 * 100 : null;
}

/**
 * Annualize a funding rate given its payment interval.
 * @param {number|null} rate - funding rate per interval (e.g. 0.0001)
 * @param {number} intervalHours - payment interval in hours (1, 4, or 8)
 * @returns {number|null} annualized percentage, or null if rate is null
 */
export function fundingAnnFromInterval(rate, intervalHours) {
  if (rate == null || !Number.isFinite(rate)) return null;
  const ih = Number.isFinite(intervalHours) && intervalHours > 0 ? intervalHours : 8; // default 8h
  return (rate * (24 / ih) * 365) * 100;
}

/**
 * Convert a funding rate from its native interval to a per-8h rate.
 * @param {number|null} rate - funding rate per interval
 * @param {number} intervalHours - payment interval in hours (1, 4, or 8)
 * @returns {number|null} equivalent rate per 8h window
 */
export function toPer8h(rate, intervalHours) {
  if (rate == null || !Number.isFinite(rate)) return null;
  const ih = Number.isFinite(intervalHours) && intervalHours > 0 ? intervalHours : 8; // default 8h
  return rate * (8 / ih);
}
