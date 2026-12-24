#!/usr/bin/env node
/**
 * snapshot_guard.js — carry-forward guard + section status (P0-2, 2026-12-21).
 *
 * Problem this solves (rebuild plan F-1, verified live 2026-12-21): when an
 * upstream fetch fails for one section, build_snapshot.js ships that section
 * SILENTLY EMPTY — FRED WALCL [] after a transient 502 (refresh run #1687,
 * 14:02 UTC), vix_realtime null since the CBOE 403s began, and fear_greed /
 * ken_french had no fallback at all. Consumers — the macro regime engine,
 * Board, and external readers of trend-scan.github.io/snapshot.json — cannot
 * tell "upstream genuinely has no data" from "our pipeline dropped the ball".
 *
 * Guard semantics (rebuild plan §5.2 — never silent empty, always flagged):
 *   ok             fresh data fetched and shipped.
 *   stale-carried  fresh fetch failed/empty → previous snapshot's section
 *                  carried forward (age-capped) so consumers keep last-good.
 *   empty-upstream no fresh data AND no usable previous data → ships empty,
 *                  LOUDLY FLAGGED in snapshot.sections + status.json. This is
 *                  the state that used to ship silently.
 *   degraded       shipped, but partially carried/flagged (compound sections
 *                  like fred / etf_flows) or below its health bar.
 *
 * Additive-only (invariant I-1): the guard never renames or removes legacy
 * keys. It adds `schema_version` + `sections` to snapshot.json and writes a
 * separate public/status.json. No legacy consumer iterates top-level keys
 * (verified 2026-12-21: boardEngine / scanner sources access named fields).
 *
 * Age-caps are computed from the previous snapshot's `generated_at` — the
 * ONLY top-level timestamp that actually exists. The pre-P0 code read
 * `_prevSnapshot.timestamp || _prevSnapshot.lastUpdated` (neither field
 * exists), so `new Date(Date.now())` made every previous snapshot look
 * "0h old" and the 24h/7d caps NEVER fired. See docs/INCIDENTS.md I-2.
 */

// How old the previous snapshot may be before we refuse to carry a section
// from it. Callers pass per-section caps matching data cadence:
// quotes/universe 24h, daily sentiment 7d, monthly tables 30d, FRED 7d
// (matches the old all-or-nothing FRED fallback's intended-but-broken cap).
export const SCHEMA_VERSION = '1.0.0';

/**
 * Age of the previous snapshot in hours, from its generated_at stamp.
 * Returns Infinity when unknown/unparseable so callers refuse to carry
 * (fail-closed: unknown vintage data must not ship as fresh-adjacent).
 */
export function prevAgeHours(prevSnapshot) {
  const t = prevSnapshot?.generated_at ? new Date(prevSnapshot.generated_at).getTime() : NaN;
  if (!Number.isFinite(t)) return Infinity;
  return (Date.now() - t) / 3.6e6;
}

// Default emptiness test: null/undefined, empty array, or empty object.
export function defaultIsEmpty(v) {
  if (v == null) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v).length === 0;
  return false;
}

/**
 * Guard a whole-valued section (vix_realtime, crypto_universe, ...).
 *
 * @param {object} opts
 * @param {string} opts.label        section name, for logs / status detail
 * @param {*}      opts.fresh        freshly fetched value (may be empty/null)
 * @param {*}      opts.prev         previous snapshot's value for this section
 * @param {object} opts.prevSnapshot the previous snapshot itself (age source)
 * @param {number} opts.maxAgeHours  carry cap; older previous data is refused
 * @param {Function} [opts.isEmpty]  emptiness predicate (default: null/[]/{})
 * @param {Function} [opts.degradedIf] non-empty health bar (e.g. < 100 keys)
 * @returns {{ value: *, status: string, detail?: string, label: string }}
 */
export function carryForward({ label, fresh, prev, prevSnapshot, maxAgeHours = 24, isEmpty = defaultIsEmpty, degradedIf = null }) {
  if (!isEmpty(fresh)) {
    if (degradedIf && degradedIf(fresh)) {
      return { value: fresh, status: 'degraded', label, detail: 'below health bar — shipped fresh partial data' };
    }
    return { value: fresh, status: 'ok', label };
  }
  // Age of the candidate carry data. Two sources, take the worst:
  //   - the previous snapshot's generated_at (what pre-P0 code used — well,
  //     tried to use; see the header note), and
  //   - the section's own as_of vintage recorded by a previous guarded run.
  // Without the second, carry-forward would CHAIN forever: each run carries
  // from a prev that is only ~2h older, so a snapshot-age cap never fires
  // while the actual data vintage walks back days. Compounding via as_of
  // makes repeated carries eventually refuse (fail-honest, plan §5.2).
  const prevVintage = prevSnapshot?.sections?.[label]?.as_of ?? null;
  const vintageAgeH = prevVintage ? (Date.now() - new Date(prevVintage).getTime()) / 3.6e6 : 0;
  const ageH = Math.max(prevAgeHours(prevSnapshot), vintageAgeH);
  if (!isEmpty(prev) && ageH <= maxAgeHours) {
    return {
      value: prev,
      status: 'stale-carried',
      label,
      as_of: prevVintage || prevSnapshot?.generated_at || null,
      detail: `carried from previous snapshot (${round1(ageH)}h old, cap ${maxAgeHours}h)`,
    };
  }
  return {
    value: fresh,
    status: 'empty-upstream',
    label,
    detail: isEmpty(prev)
      ? 'no fresh data and no previous data to carry'
      : `no fresh data; previous data ${round1(ageH)}h old exceeds ${maxAgeHours}h carry cap`,
  };
}

/**
 * Guard a dict-of-subsections where each key fails independently:
 * fred (per-series) and etf_flows (per-asset). Fresh values always win;
 * empty keys are carried from prev (flagged) or left empty (flagged).
 *
 * @param {object} opts
 * @param {string}  opts.label          section name (status key)
 * @param {object}  opts.fresh          freshly built dict
 * @param {object}  opts.prev           previous snapshot's dict
 * @param {object}  opts.prevSnapshot   previous snapshot (age source)
 * @param {number}  opts.maxAgeHours    default carry cap
 * @param {Function} opts.keyIsEmpty    per-key emptiness predicate
 * @param {Function} [opts.keyCarryable] override: (prevVal) => boolean.
 *        Default: prev non-empty AND snapshot age <= maxAgeHours. Pass a
 *        custom predicate when key age should come from the DATA (e.g. ETF
 *        flow rows carry their own dates), not the snapshot stamp.
 * @param {boolean} [opts.includePrevKeys] also fill keys that exist only in
 *        prev (needed when a total fetch failure yields a keyless fresh dict).
 * @returns {{ value: object, seriesStatus: Record<string, string> }}
 *          seriesStatus lists ONLY non-ok keys (absence = ok), matching the
 *          plan §5.2 envelope example.
 */
/**
 * FactorWatch carry decision (N-4, 2026-12-23 review): age the previous
 * data by its DATA VINTAGE (.as_of — the FactorWatch site's own date),
 * not by scrape time (.timestamp — when our scraper happened to run).
 * Those diverge by up to a day; a timestamp-based carry can refuse a
 * still-current vintage or accept a two-day-old one. Falls back to
 * .timestamp for pre-as_of snapshots (both parse-fail → NaN → refuse: a
 * vintage we cannot determine is not one we can vouch for).
 * @returns {{carry: boolean, vintageAgeH: number, vintageMs: number}}
 */
export function factorWatchCarryDecision(prevFw, nowMs = Date.now()) {
  // Try as_of first, then timestamp; each must PARSE (Number.isFinite) —
  // `||` alone is wrong: NaN || 0 collapses to epoch-0 (a pin test caught
  // this), and new Date(null).getTime() is 0, a falsy epoch. Explicit
  // finite checks, NaN when neither parses (callers treat NaN as refuse).
  let vintageMs = NaN;
  const asOfMs = Date.parse(prevFw?.as_of);
  if (Number.isFinite(asOfMs)) vintageMs = asOfMs;
  else if (typeof prevFw?.timestamp === 'string' || prevFw?.timestamp instanceof Date) {
    // typeof guard: new Date(null).getTime() is 0 (epoch), NOT NaN — a null
    // timestamp would masquerade as a 1970 vintage and refuse-by-age for
    // the wrong reason (pin test caught the shape).
    const tsMs = new Date(prevFw.timestamp).getTime();
    if (Number.isFinite(tsMs) && tsMs > 0) vintageMs = tsMs;
  }
  const vintageAgeH = (nowMs - vintageMs) / 3.6e6;
  return { carry: Number.isFinite(vintageAgeH) && vintageAgeH < 24, vintageAgeH, vintageMs };
}

export function carryDictPerKey({ label, fresh, prev, prevSnapshot, maxAgeHours = 24, keyIsEmpty = defaultIsEmpty, keyCarryable = null, includePrevKeys = false }) {
  const value = { ...(fresh || {}) };
  const seriesStatus = {};
  const snapshotAgeH = prevAgeHours(prevSnapshot);
  const keys = includePrevKeys
    ? [...new Set([...Object.keys(fresh || {}), ...Object.keys(prev || {})])]
    : Object.keys(fresh || {});
  for (const key of keys) {
    if (!keyIsEmpty(value[key])) continue; // fresh data wins
    const prevVal = prev?.[key];
    const carryable = keyCarryable
      ? keyCarryable(prevVal)
      : !keyIsEmpty(prevVal) && snapshotAgeH <= maxAgeHours;
    if (carryable) {
      value[key] = prevVal;
      seriesStatus[key] = 'stale-carried';
    } else {
      seriesStatus[key] = 'empty-upstream';
    }
  }
  return { value, seriesStatus };
}

/**
 * Build the ADDITIVE envelope keys for snapshot.json (plan §5.2).
 * R7 (2026-12-24): EVERY section is listed, including ok ones — the plan
 * promised as_of + source for every section, and a healthy snapshot had
 * no machine-readable vintage/provenance anywhere. Ok entries carry
 * {status:'ok', label, source, as_of?}; flagged entries unchanged.
 * Absence from sections STILL means 'ok' (a section the guard doesn't
 * manage — e.g. factor_watch_history — stays absent), so old readers
 * that treat 'present' as 'problem' keep working on the sections they
 * know. Cost: ~110 bytes per ok entry; an all-ok 14-section envelope is
 * ~1.6KB (pinned by test).
 * @param {Record<string, {status: string, label?: string, detail?: string, series_status?: object, source?: string, as_of?: string}>} sectionStatus
 */
export function buildEnvelope(sectionStatus) {
  const sections = {};
  for (const [name, st] of Object.entries(sectionStatus || {})) {
    if (!st) continue;
    sections[name] = st;
  }
  return { schema_version: SCHEMA_VERSION, sections };
}

// ── P5 sections_meta (rebuild plan §4, 2026-12-22): per-section as_of + source ──
//
// as_of = the newest observation date IN the section's shipped data — the
// content's real vintage, where generated_at only says when the file was
// written. For stale-carried sections as_of can predate generated_at by
// the whole carry cap. The health check / freshness banner (later E4 work)
// gets a principled per-section age instead of judging by the file stamp.
//
// source = which upstream filled the section. On a stale-carried section
// this answers "WHOSE data am I actually reading", which matters when the
// fallback tier differs from the fresh tier (e.g. crypto_universe fresh =
// CMC, an outage-carry may hold CoinGecko-sourced rows).
//
// Envelope stays FAILING-SECTIONS-ONLY (plan §4: "sections still listed
// ONLY when non-ok") — as_of/source attach to the listed entries, exactly
// the cases where "how old is this and from where" matters.

/**
 * Upstream identifier per section (plan §4 `source`). One place, next to
 * the guard policy that computes the section — drift between the fetcher
 * and its declared source is a review-visibility problem, not a silent one.
 * Dict sections (fred, etf_flows) use per-key sources inside their values;
 * the section-level source names the primary upstream.
 */
export const SECTION_SOURCES = {
  fred: 'fred',                  // api.stlouisfed.org (12 series, fetchFredSeries)
  crypto_universe: 'cmc',        // CoinMarketCap /info, CoinGecko fallback tier
  coingecko_top: 'coingecko',
  global_metrics: 'coingecko',
  binance_oi: 'binance-fapi',
  vix_realtime: 'cboe',
  fear_greed: 'alternative.me',
  ken_french: 'ken-french',
  etf_flows: 'farside',
  tradfi_ohlcv: 'yahoo-finance',
  factor_watch: 'factor-watch-scrape',
};

/**
 * Derive the newest observation instant from a section's shipped value.
 * Per-section shapes (verified against live snapshot 2026-12-22):
 *   fred.<series>   rows: {date, time, value}            → max row.time
 *   etf_flows.<sym> rows: {date, total}                  → max Date(row.date)
 *   fear_greed      rows: {time, value, classification}  → max row.time
 *   ken_french      rows: {year, month, ...}              → Date(year, month+1, 0)
 *                  (month is 1-based in the file; Date's is 0-based — the
 *                  last day of the observation month)
 *   factor_watch    self-reports {timestamp, as_of}       → timestamp
 *                   (scrape time — as_of is the SITE's own date; the guard
 *                   uses scrape time for envelope as_of, while the carry
 *                   decision (factorWatchCarryDecision) uses as_of vintage)
 *   tradfi_ohlcv    {sym: [{t,o,h,l,c,v}]}                → max candle t
 *   dict sections without dates (coingecko_top, binance_oi, vix quotes,
 *   global_metrics, crypto_universe rows) → null: no date IN the data, so
 *   as_of is honestly null (the file-level generated_at remains the only
 *   vintage signal for those; inventing one would be a fabricated stamp).
 * @returns {number|null} epoch ms of the newest observation, or null.
 */
export function deriveAsOf(sectionName, value) {
  try {
    if (value == null) return null;
    switch (sectionName) {
      case 'fred': {
        let max = null;
        for (const rows of Object.values(value)) {
          if (!Array.isArray(rows)) continue;
          for (const r of rows) {
            const t = typeof r?.time === 'number' ? r.time : Date.parse(r?.date);
            if (Number.isFinite(t) && (max == null || t > max)) max = t;
          }
        }
        return max;
      }
      case 'etf_flows': {
        let max = null;
        for (const rows of Object.values(value)) {
          if (!Array.isArray(rows)) continue;
          for (const r of rows) {
            const t = Date.parse(r?.date);
            if (Number.isFinite(t) && (max == null || t > max)) max = t;
          }
        }
        return max;
      }
      case 'fear_greed': {
        if (!Array.isArray(value)) return null;
        let max = null;
        for (const r of value) {
          const t = typeof r?.time === 'number' ? r.time : Date.parse(r?.date);
          if (Number.isFinite(t) && (max == null || t > max)) max = t;
        }
        return max;
      }
      case 'ken_french': {
        if (!Array.isArray(value) || value.length === 0) return null;
        const last = value[value.length - 1];
        if (!Number.isFinite(last?.year) || !Number.isFinite(last?.month)) return null;
        return new Date(last.year, last.month, 0, 23, 59, 59).getTime();
      }
      case 'factor_watch': {
        const t = Date.parse(value?.timestamp);
        return Number.isFinite(t) ? t : null;
      }
      case 'tradfi_ohlcv': {
        let max = null;
        for (const candles of Object.values(value)) {
          if (!Array.isArray(candles) || candles.length === 0) continue;
          const t = candles[candles.length - 1].t;
          if (Number.isFinite(t) && (max == null || t > max)) max = t;
        }
        return max;
      }
      default:
        return null;
    }
  } catch {
    return null;  // deriveAsOf is observability, never a ship-blocker
  }
}

/**
 * Build the standalone public/status.json (plan §10 observability, minimal
 * P0 cut). critical_empty is the page-worthy list the health check alerts
 * on: critical sections (or critical dict sections' CRITICAL keys) that
 * ended up empty after ALL carry-forward fallbacks.
 *
 * @param {object} opts
 * @param {string} opts.generatedAt
 * @param {Record<string, any>} opts.sectionStatus  same map as the envelope
 * @param {string[]} [opts.critical]                 section names considered critical
 * @param {Record<string, string[]>} [opts.criticalKeys] per-dict-section
 *        key subset that pages (e.g. { fred: FRED_CRITICAL }). Absent → all
 *        keys of a critical dict section page. Keep in sync with the health
 *        check's fallback list (snapshot-health-check.yml, P0-3 step).
 * @param {number|null} [opts.prevAgeH]
 * @param {string} [opts.pipeline]
 */
export function buildStatusFile({ generatedAt, sectionStatus, critical = [], criticalKeys = {}, prevAgeH = null, pipeline = 'legacy/build_snapshot.js' }) {
  const sections = {};
  const flagged = [];
  const criticalEmpty = [];
  for (const [name, st] of Object.entries(sectionStatus || {})) {
    sections[name] = st;
    if (st.status !== 'ok') flagged.push(name);
    if (st.status === 'empty-upstream' && critical.includes(name)) criticalEmpty.push(name);
    // Dict sections (fred, etf_flows): flag per-key empties as name.key —
    // restricted to the paging subset when one is configured (e.g. only
    // FRED_CRITICAL series page, not every fred key).
    if (st.series_status && critical.includes(name)) {
      const pageWorthy = criticalKeys[name];
      for (const [id, s] of Object.entries(st.series_status)) {
        if (s !== 'empty-upstream') continue;
        if (pageWorthy && !pageWorthy.includes(id)) continue;
        criticalEmpty.push(`${name}.${id}`);
      }
    }
  }
  return {
    schema_version: SCHEMA_VERSION,
    generated_at: generatedAt,
    pipeline,
    prev_snapshot_age_hours: prevAgeH == null ? null : round1(prevAgeH),
    sections,
    flagged_sections: flagged.sort(),
    critical_empty: [...new Set(criticalEmpty)].sort(),
  };
}

function round1(x) {
  return Math.round(x * 10) / 10;
}

// ─────────────────────────────────────────────────────────────────────────────
// Compose-level guard policy (build_snapshot.js main() calls this once).
//
// One place defines: which sections exist, their carry caps (set from data
// cadence, mirroring the caps the pre-P0 code *intended*), health bars for
// partial-but-shipped sections, and the critical list the health-check
// workflow (P0-3) pages on. main() stays a thin caller: it passes raw fetch
// results + the previous snapshot, gets guarded values + the envelope.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * FRED series considered CRITICAL for the macro regime engine (Ultra6+OB1+Core9
 * all read these; a missing series changes signal inputs — rebuild plan P0-2).
 * CPIAUCSL/ICSA feed Core9/NFCI context. Non-critical series still carry +
 * flag, they just don't page.
 */
export const FRED_CRITICAL = ['M2SL', 'WALCL', 'WTREGEN', 'RRPONTSYD', 'NFCI', 'BAMLH0A0HYM2', 'T10YIE'];

/**
 * Sections whose emptiness after ALL fallbacks warrants a health-check issue
 * (P0-3). Criticality = drives a page's primary verdict/table and has no
 * client-side live fallback. Non-critical sections still flag in
 * status.json (consumers see limits) but don't page.
 */
export const CRITICAL_SECTIONS = [
  'fred', 'crypto_universe', 'tradfi_ohlcv', 'coingecko_top', 'global_metrics',
  'binance_oi', 'fear_greed', 'ken_french', 'etf_flows', 'vix_realtime',
];

/**
 * Apply the carry-forward guard to every fetch-derived section at once.
 *
 * Semantics per section (see the per-function docs above):
 *   - fresh non-empty data always wins, silently
 *   - empty fresh → prev carried (within cap) and flagged stale-carried
 *   - nothing usable → empty + flagged empty-upstream (the loud version of
 *     what pre-P0 shipped silently)
 *
 * Sections already guarded inside build_snapshot.js main() (tradfi OHLCV via
 * the 12-16 circuit-breaker fallback, factor_watch, btc_* enrichment with
 * its own mergePrevious) are passed through with a status derived from their
 * value: they were handled before guardSnapshot() runs and main() just needs
 * their envelope entries.
 *
 * @param {object} opts
 * @param {object} opts.prevSnapshot   previous snapshot.json (may be null)
 * @param {object} opts.sections       fresh values keyed by legacy section name
 * @param {object} [opts.preGuarded]   {name: status} for sections already
 *        carried/flagged by earlier main() logic; value untouched.
 * @returns {{ values: object, sectionStatus: Record<string, object> }}
 */
export function guardSnapshot({ prevSnapshot, sections, preGuarded = {} }) {
  const values = {};
  const sectionStatus = {};

  // Whole-value sections, cap matched to data cadence:
  //   crypto quotes/universe, vix quotes  — intraday, 24h
  //   fear_greed daily sentiment          — 7d (slow-moving index)
  //   ken_french monthly factor table     — 30d (published monthly)
  //   coingecko_top/global_metrics        — 24h (price-derived)
  //   binance_oi                          — 24h (price-derived)
  //   cmc_trending                        — NOT in this list: the fetch is
  //                                          dead (CMC free-tier 403); main()
  //                                          marks it dormant (N-3) and ships
  //                                          null — no carry, no cap needed
  const wholeSections = [
    ['crypto_universe', 24, v => Object.keys(v || {}).length < 400],
    ['coingecko_top', 24, null],
    ['global_metrics', 24, null],
    ['binance_oi', 24, v => Object.keys(v || {}).length < 100],
    ['vix_realtime', 24, null],
    ['fear_greed', 7, null],
    ['ken_french', 30, null],
  ];
  for (const [name, cap, bar] of wholeSections) {
    const r = carryForward({
      label: name,
      fresh: sections[name],
      prev: prevSnapshot?.[name],
      prevSnapshot,
      maxAgeHours: cap,
      degradedIf: bar,
    });
    values[name] = r.value;
    // Envelope carries METADATA only — never the section value. The first
    // local P0-2 build leaked the carried crypto_universe (~600 KB) into
    // snapshot.sections.crypto_universe.value, nearly doubling the file.
    // P5: attach source + derived as_of alongside the P0 status fields.
    // N-5 (2026-12-23): a section value that self-reports .source WINS over
    // the static map — the shipped data knows its real provenance (e.g.
    // vix_realtime derives from Yahoo's ^VIX daily bar when CBOE 403s, issue
    // #18; the static 'cboe' label was a machine-readable lie).
    // R7: as_of derives for EVERY status now (ok sections carry their
    // vintage too — that's the point of the envelope change).
    const asOfMs = deriveAsOf(name, r.value);
    const selfSource = r.value && typeof r.value === 'object' && typeof r.value.source === 'string' ? r.value.source : null;
    sectionStatus[name] = {
      status: r.status,
      label: r.label,
      ...(r.detail != null ? { detail: r.detail } : {}),
      ...((selfSource || SECTION_SOURCES[name]) ? { source: selfSource || SECTION_SOURCES[name] } : {}),
      ...(r.as_of != null
        ? { as_of: r.as_of }
        : (asOfMs != null ? { as_of: new Date(asOfMs).toISOString() } : {})),
    };
  }

  // fred: per-series carry (7d cap — macro cadence). The fresh dict includes
  // derived FED_NET_LIQ; only guard the raw FRED_SERIES keys so a WALCL 502
  // carries its previous series without touching derived keys.
  const fredGuard = carryDictPerKey({
    label: 'fred',
    fresh: sections.fred,
    prev: prevSnapshot?.fred,
    prevSnapshot,
    maxAgeHours: 7 * 24,
  });
  values.fred = fredGuard.value;
  const fredAsOf = deriveAsOf('fred', fredGuard.value);
  sectionStatus.fred = {
    status: Object.keys(fredGuard.seriesStatus).length === 0 ? 'ok' : 'degraded',
    label: 'fred',
    source: SECTION_SOURCES.fred,
    ...(fredAsOf != null ? { as_of: new Date(fredAsOf).toISOString() } : {}),
    series_status: fredGuard.seriesStatus,
  };

  // etf_flows: per-asset carry, row-date predicate (<3d, same rule the
  // per-asset merge in main() used). includePrevKeys because a total Farside
  // outage yields a keyless {} from the fetcher.
  const etfGuard = carryDictPerKey({
    label: 'etf_flows',
    fresh: sections.etf_flows,
    prev: prevSnapshot?.etf_flows,
    prevSnapshot,
    maxAgeHours: 24, // snapshot-age backstop; the row-date predicate decides
    keyCarryable: rows => Array.isArray(rows) && rows.length > 0 &&
      (Date.now() - new Date(rows[rows.length - 1].date).getTime()) < 3 * 24 * 3.6e6,
    includePrevKeys: true,
  });
  values.etf_flows = etfGuard.value;
  const etfAsOf = deriveAsOf('etf_flows', etfGuard.value);
  sectionStatus.etf_flows = {
    status: Object.keys(etfGuard.seriesStatus).length === 0 ? 'ok' : 'degraded',
    label: 'etf_flows',
    source: SECTION_SOURCES.etf_flows,
    ...(etfAsOf != null ? { as_of: new Date(etfAsOf).toISOString() } : {}),
    series_status: etfGuard.seriesStatus,
  };

  // Pass-through of sections main() already guarded (tradfi OHLCV breaker,
  // factor_watch date-capped carry, btc_* merge-previous): value untouched,
  // status derived from emptiness so the envelope still reflects them.
  // P5: these get as_of/source too — the old `as_of: null` placeholder for
  // stale-carried tradfi was a lie-by-omission (the data's vintage is
  // derivable from its candles, and factor_watch self-reports).
  for (const [name, status] of Object.entries(preGuarded)) {
    // N-5: same self-reported-source override as the wholeSections loop.
    const selfSource = sections[name] && typeof sections[name] === 'object' && typeof sections[name].source === 'string' ? sections[name].source : null;
    // R7: as_of for every status (ok entries carry vintage too)
    const pgAsOf = deriveAsOf(name, sections[name]);
    sectionStatus[name] = {
      status,
      label: name,
      ...((selfSource || SECTION_SOURCES[name]) ? { source: selfSource || SECTION_SOURCES[name] } : {}),
      ...(pgAsOf != null ? { as_of: new Date(pgAsOf).toISOString() } : {}),
    };
  }

  return { values, sectionStatus };
}

/**
 * Section status for a section that main() carried itself (breaker path) or
 * that is derived in-memory (histories, computed features). Guard's role is
 * bookkeeping only — the value was already decided.
 */
export function markSection(name, status, extra = {}) {
  return { status, label: name, ...extra };
}
