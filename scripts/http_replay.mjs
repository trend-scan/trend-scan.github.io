/**
 * http_replay.mjs — record-replay layer for engine testing & goldens (P3).
 *
 * WHY (plan §8): "exact rank matching won't happen with separate fetches" —
 * two live pipeline runs see different prices (markets move between
 * fetches), so the only honest parity oracle feeds old and new pipelines
 * the SAME recorded bytes. This module replaces global fetch with a
 * recording or replaying wrapper, keyed by request signature.
 *
 * MODES (env TRENDSCAN_HTTP_MODE):
 *   'live'    — pass through to real fetch (default; recorder chains this
 *               after the capture hook)
 *   'record'  — real fetch, response body saved as a fixture first
 *   'replay'  — fixtures ONLY. Missing fixture = hard error (fail-closed:
 *               a live fetch in a replay run would silently destroy the
 *               determinism the goldens depend on — plan §8: "never edited
 *               by hand" also means never silently substituted)
 *   'deny'    — every fetch throws. For pure-function tests (regime) to
 *               prove no hidden network dependency.
 *
 * Fixture layout (one JSON file per response):
 *   tests/fixtures/http/<source>/<sha1(method|url|body)>.json
 *     { "url": "...", "method": "GET", "status": 200,
 *       "recordedAt": "ISO", "provenance": "live|synthesized",
 *       "body": <raw response body as text> }
 * <source> is derived from the URL host (api.okx.com → okx, etc.) so a
 * human can see at a glance which upstreams the fixtures cover.
 *
 * Determinism notes for consumers:
 *   - Response text is byte-preserved (body stored as received).
 *   - Response headers are NOT replayed (only status + body) — engines only
 *     read res.ok / res.status / res.json() / res.text().
 *   - crypto.randomUUID / Date.now are NOT touched here; engines'
 *     nondeterministic fields are stripped by capture_goldens.mjs instead
 *     (single place, auditable).
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURE_DIR = join(REPO_ROOT, 'tests', 'fixtures', 'http');

// Mode is read PER CALL (not module-load time): tests in one process flip
// modes between cases, and the golden-parity child may not exist yet when
// this module loads. Cost is one env lookup per fetch — negligible against
// a network call.
function currentMode() {
  return process.env.TRENDSCAN_HTTP_MODE || 'live';
}

// Host → fixture subfolder. New sources must be added here so fixtures
// stay organized; unknown hosts get 'misc' (still works, just uglier).
const HOST_TO_SOURCE = {
  'www.okx.com': 'okx',
  'api.okx.com': 'okx',
  'fapi.binance.com': 'binance_perps',
  'api.binance.com': 'binance_spot',
  'api.hyperliquid.xyz': 'hyperliquid',
  'api.bybit.com': 'bybit',
  'api.kraken.com': 'kraken',
  'api.coincap.io': 'coincap',
  'api.coingecko.com': 'coingecko',
  'api.cryptocompare.com': 'cryptocompare',
  'pro-api.coinmarketcap.com': 'cmc',
  'query1.finance.yahoo.com': 'yahoo',
  'query2.finance.yahoo.com': 'yahoo',
  'www.cboe.com': 'cboe',
  'api.stlouisfed.org': 'fred',
};

export function sourceForUrl(url) {
  try {
    const host = new URL(url).host;
    return HOST_TO_SOURCE[host] || 'misc';
  } catch {
    return 'misc';
  }
}

export function fixtureKey(method, url, body) {
  const h = createHash('sha1');
  h.update(`${method.toUpperCase()}|${url}|${body ?? ''}`);
  return h.digest('hex');
}

function fixturePath(source, key) {
  return join(FIXTURE_DIR, source, `${key}.json`);
}

export function loadFixture(method, url, body) {
  const key = fixtureKey(method, url, body);
  const source = sourceForUrl(url);
  const p = fixturePath(source, key);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8'));
}

export function saveFixture({ method, url, body, status, respBody, provenance = 'live', meta }) {
  const key = fixtureKey(method, url, body);
  const source = sourceForUrl(url);
  const dir = join(FIXTURE_DIR, source);
  mkdirSync(dir, { recursive: true });
  const fx = {
    url,
    method: method.toUpperCase(),
    status,
    recordedAt: new Date().toISOString(),
    provenance,
    ...(meta ? { meta } : {}),
    body: respBody,
  };
  writeFileSync(fixturePath(source, key), JSON.stringify(fx, null, 1) + '\n');
  return fixturePath(source, key);
}

// ── The fetch wrapper ───────────────────────────────────────────────────────
const realFetch = globalThis.fetch;

export function replayingFetch(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const body = typeof options.body === 'string' ? options.body : null;

  if (currentMode() === 'deny') {
    throw new Error(`[http_replay] network denied: ${method} ${url} (TRENDSCAN_HTTP_MODE=deny — pure-function test hit the network)`);
  }

  if (currentMode() === 'replay') {
    // Edge-snapshot override (P3 synthetic edges): the golden child sets
    // TRENDSCAN_EDGE_SNAPSHOT=<name>; serve that edge file for the site
    // snapshot URL instead of the normal fixture.
    const edge = process.env.TRENDSCAN_EDGE_SNAPSHOT;
    const urlStr = String(url);
    if (edge && urlStr === '/snapshot.tradfi.json') {
      const edgePath = join(FIXTURE_DIR, 'edge-snapshots', `${edge}.json`);
      if (!existsSync(edgePath)) {
        throw new Error(`[http_replay] edge snapshot missing: ${edgePath}`);
      }
      return Promise.resolve(new Response(readFileSync(edgePath, 'utf8'), { status: 200 }));
    }
    const fx = loadFixture(method, urlStr, body);
    if (!fx) {
      throw new Error(`[http_replay] REPLAY MISS: ${method} ${url}${body ? ` body=${body.slice(0, 120)}` : ''} — no fixture. Re-record with TRENDSCAN_HTTP_MODE=record (scripts/record_http.mjs). Never hand-edit fixtures (plan §8).`);
    }
    return Promise.resolve(new Response(fx.body, { status: fx.status }));
  }

  if (currentMode() === 'record') {
    return realFetch(url, options).then(async (res) => {
      // Clone before anyone consumes the body — the caller still gets a
      // usable Response, and we snapshot the bytes as they arrived.
      const clone = res.clone();
      let respBody = '';
      try { respBody = await clone.text(); } catch { /* body unreadable — record empty */ }
      saveFixture({ method, url: String(url), body, status: res.status, respBody });
      return new Response(respBody, {
        status: res.status,
        headers: res.headers,
      });
    });
  }

  // MODE === 'live'
  return realFetch(url, options);
}

/**
 * Install the wrapper as globalThis.fetch. Call at the very top of a
 * test/capture script BEFORE importing any engine module — ESM import
 * hoisting means engines capture `fetch` at module scope only if they
 * reference the global, which they all do (`fetch(...)` unqualified).
 * fetchWithTimeout wraps global fetch at call time, so installing late
 * is safe for it too — but early is the only universally-safe order.
 */
export function installFetchShim() {
  globalThis.fetch = replayingFetch;
  return currentMode();
}
