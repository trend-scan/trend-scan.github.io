/**
 * candleCache.js — P7 browser candle cache (rebuild plan §9).
 *
 * Problem: `runScan` fetched candles per asset per timeframe with no
 * candle-level cache (only _cgMarketCache for CoinGecko market data
 * existed). Changing a scan setting (EMA length, gate toggles) re-runs
 * calculateSignals and REFETCHeS every candle — hundreds of exchange API
 * calls for data that is seconds old.
 *
 * Fix: an in-memory cache at the scanEngine call layer, keyed
 * `(symbol, exchange, timeframe, limit)` with a TTL inside the
 * plan's 60–120s window (90s chosen: long enough to survive a settings
 * tweak-and-rescan, short enough not to serve stale prices mid-session)
 * and an entry cap (LRU eviction) so a 500-asset × multi-timeframe scan
 * can't grow it unbounded across sessions.
 *
 * Placement: wraps fetchCandles() where scanEngine calls it — NOT inside
 * exchanges.js — so explicit-exchange fetches, the auto resolver, and the
 * retry pass all benefit identically, and the module is testable with a
 * fake clock and a counting fetcher.
 *
 * Only SUCCESSFUL fetches are cached (null/empty results are not — a failed
 * fetch must retry on the next scan, not get pinned for the TTL).
 * `limit` is part of the key: a deep VWAP fetch (limit 2190) must never be
 * served from a shallow 300-candle entry.
 *
 * minCandles (R3, 2026-12-24): deliberately NOT in the key — it derives
 * from user settings and keying on it refetched everything on an edit.
 * But a SHORT entry (source returned fewer bars than asked) must not be
 * served to a DEEPER ask: each entry remembers `minAsked` (the deepest
 * window it was fetched to satisfy). A hit serves minCandles only if
 * candles.length >= minCandles (bars are there) OR entry.minAsked >=
 * minCandles (the source already refused to go deeper — refetching
 * cannot help and must not hammer the API). Same rule for in-flight
 * joins: the pending fetch's minAsked must cover the joiner's ask.
 */

const DEFAULT_TTL_MS = 90 * 1000;          // plan §9: 60–120s window
const DEFAULT_MAX_ENTRIES = 4000;          // 500 assets × ~8 key shapes, headroom

// ── Module-level state (single cache per page, like _cgMarketCache) ─────────
const _cache = new Map();   // key → { candles, expiresAt, minAsked } ; Map iteration order = insertion order (LRU basis)
const _inflight = new Map(); // key → Promise<candles> ; concurrent identical fetches share one request
                            // (the promise's creating ask's minCandles is tracked in _inflightMinAsked)
const _stats = { hits: 0, misses: 0, evictions: 0 };

let _now = () => Date.now();   // injectable clock for tests
let _ttlMs = DEFAULT_TTL_MS;
let _maxEntries = DEFAULT_MAX_ENTRIES;
const _inflightMinAsked = new Map(); // key → minCandles of the ask that created the in-flight fetch

// R3: can a cached/pending entry answer an ask of `minCandles`?
// Yes iff the bars are there, or the entry was already fetched at a
// depth-window the source refused to exceed (minAsked >= minCandles).
function entrySatisfies(candlesLen, entryMinAsked, minCandles) {
  if (minCandles == null) return true;
  if (candlesLen >= minCandles) return true;
  return entryMinAsked != null && entryMinAsked >= minCandles;
}

/**
 * Test hook: clear cache + counters, optionally inject a fake clock, TTL,
 * and entry cap. Production code never calls this.
 * @param {{ now?: () => number, ttlMs?: number, maxEntries?: number }} [opts]
 */
export function _resetCandleCacheForTests({ now, ttlMs, maxEntries }: { now?: () => number; ttlMs?: number; maxEntries?: number } = {}) {
  _cache.clear();
  _inflight.clear();
  _inflightMinAsked.clear();
  _stats.hits = 0;
  _stats.misses = 0;
  _stats.evictions = 0;
  if (now) _now = now;
  else _now = () => Date.now();
  if (ttlMs != null) _ttlMs = ttlMs;
  else _ttlMs = DEFAULT_TTL_MS;
  if (maxEntries != null) _maxEntries = maxEntries;
  else _maxEntries = DEFAULT_MAX_ENTRIES;
}

function makeKey(symbol, exchange, timeframe, limit, minCandles) {
  // JSON key: unambiguous across all shapes (null vs undefined normalized
  // to '-' so a plain fetchCandles(sym, ex, tf) and one passing the same
  // effective defaults share an entry).
  //
  // minCandles is DELIBERATELY NOT part of the key (2026-12-23, review
  // finding 2): it derives from user settings (longest EMA/VWAP window),
  // so keying on it made an EMA-length edit miss the cache and refetch
  // every candle. It is a source-selection gate, not a fetch parameter —
  // a fixed-depth fetch (SCAN_FETCH_DEPTH) is deep enough to satisfy any
  // window the UI allows, so a cached entry is valid across settings.
  // The fetcher still receives minCandles (the resolver uses it to avoid
  // shallow sources); the cache just doesn't fragment on it.
  return JSON.stringify([symbol, exchange ?? 'auto', timeframe ?? '4H', limit ?? 300]);
}

/**
 * Cached fetchCandles. `fetcher` is injected (the real call site passes a
 * closure over exchanges.fetchCandles) so tests count calls and the module
 * has no import cycle with exchanges.js.
 */
export async function fetchCandlesCached(
  fetcher: (symbol: string, exchange: string, timeframe: string, limit?: number, minCandles?: number) => Promise<any[] | null>,
  symbol: string,
  exchange: string,
  timeframe: string,
  limit?: number,
  minCandles?: number,
) {
  const key = makeKey(symbol, exchange, timeframe, limit, minCandles);
  const now = _now();
  const entry = _cache.get(key);

  if (entry && entry.expiresAt > now && entrySatisfies(entry.candles.length, entry.minAsked, minCandles)) {
    // LRU touch: delete+reinsert moves the key to the newest position.
    _cache.delete(key);
    _cache.set(key, entry);
    _stats.hits++;
    return entry.candles;
  }
  if (entry) _cache.delete(key);   // present but expired → drop before refetch

  // In-flight dedupe: analyzeAsset runs under a concurrency pool, so two
  // workers can request the same (symbol, tf) in the same wave (main +
  // RSI timeframes, or a rescan racing the previous scan's stragglers).
  // Sharing the in-flight promise means one fetch for N waiters.
  const pending = _inflight.get(key);
  if (pending) {
    // R3: only join if the in-flight fetch can answer OUR window. A join
    // whose minCandles exceeds both the pending ask's minAsked and the
    // (unknown-yet) result length must not piggyback — it would receive
    // the same too-short series with no retry. It misses instead and
    // fetches for itself; the dedupe still collapses the common case.
    const pendingMin = _inflightMinAsked.get(key);
    if (minCandles == null || pendingMin == null || pendingMin >= minCandles) {
      _stats.hits++;
      return pending;
    }
  }

  _stats.misses++;
  const p = (async () => {
    try {
      const candles = await fetcher(symbol, exchange, timeframe, limit, minCandles);
      // Only cache a real result. A null (unknown exchange / total failure) or
      // an empty array is NOT pinned — the next scan retries the live fetch.
      if (candles && candles.length > 0) {
        _cache.set(key, { candles, expiresAt: _now() + _ttlMs, minAsked: minCandles ?? null });
        // LRU cap: evict from the OLDEST insertion-order end.
        while (_cache.size > _maxEntries) {
          const oldest = _cache.keys().next().value;
          _cache.delete(oldest);
          _stats.evictions++;
        }
      }
      return candles;
    } finally {
      _inflight.delete(key);
      _inflightMinAsked.delete(key);
    }
  })();
  _inflight.set(key, p);
  _inflightMinAsked.set(key, minCandles ?? null);
  return p;
}

export function getCandleCacheStats() {
  return {
    entries: _cache.size,
    hits: _stats.hits,
    misses: _stats.misses,
    totalFetches: _stats.hits + _stats.misses,
    evictions: _stats.evictions,
    hitRate: _stats.hits + _stats.misses === 0 ? null : _stats.hits / (_stats.hits + _stats.misses),
  };
}
