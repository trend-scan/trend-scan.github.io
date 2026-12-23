// store.js — minimal GitHub Releases client for the P4-1 archive (2026-12-23).
//
// Backend decision (REBUILD_PLAN §5 v3): the snapshot archive lives in
// GitHub Releases of this repo — one release per UTC day, tag
// `snapshot-YYYY-MM-DD`. Zero new credentials (the runner's GITHUB_TOKEN
// publishes; public-repo asset downloads need no auth), native retention
// via release deletes, and no git traffic.
//
// This module is REST-only and dependency-free (Node 22 global fetch).
// It never logs tokens or full URLs containing them.
//
// Auth: GITHUB_TOKEN env. REQUIRED for the releases LIST call in practice:
// unauthenticated list calls are fine on a residential IP, but shared
// GitHub runner IPs are chronically 403-rate-limited (60/h unauth vs
// 1k/h authed) — run #2129 (issue #19, 2026-12-23) died exactly there:
// listArchiveReleases() 403'd in 150ms on a rate-limited runner. The
// token is only attached if present in the env, so every workflow step
// that imports this module (deploy fetch, builder fallback) must pass
// GITHUB_TOKEN explicitly — the runner does NOT inject it into step env
// by default. Read/write asset downloads use the public download URL
// (no auth on a public repo).
// Repo: GITHUB_REPOSITORY env, default trend-scan/trend-scan.github.io.
// API base: GITHUB_API_URL env, default https://api.github.com.

const API = process.env.GITHUB_API_URL || 'https://api.github.com';
const REPO = process.env.GITHUB_REPOSITORY || 'trend-scan/trend-scan.github.io';

const UA = 'TrendScan-Archive/1.0 (P4-1)';
const PER_PAGE = 100; // releases list page size (max)

// ── low-level REST ──────────────────────────────────────────────────────────

async function rest(method, path, body, opt = {}) {
  const headers = {
    'User-Agent': UA,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const token = process.env.GITHUB_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${API}/repos/${REPO}/${path.replace(/^\/+/, '')}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(opt.timeoutMs ?? 30_000),
    redirect: opt.follow ? 'follow' : 'manual',
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`GitHub API ${method} ${path} -> HTTP ${res.status}: ${detail.slice(0, 300)}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

// Upload a release asset (binary). GitHub's asset endpoint is
// uploads.github.com and is not under /repos/:repo — hence the raw URL.
async function uploadAsset(releaseId, name, data, label) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN required to upload archive assets');
  const url =
    `${API.replace('https://api', 'https://uploads')}/repos/${REPO}/releases/${releaseId}/assets` +
    `?name=${encodeURIComponent(name)}${label ? `&label=${encodeURIComponent(label)}` : ''}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(data.length),
    },
    body: data,
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    // 422 = name already exists on this release — caller decides (dedup hit).
    throw new Error(`asset upload ${name} -> HTTP ${res.status}: ${detail.slice(0, 300)}`);
  }
  return res.json();
}

// ── archive-shaped helpers ─────────────────────────────────────────────────

// Tag for a UTC calendar day. Pure: callers pass `new Date()` in prod.
function resolveTag(utcDate) {
  return `snapshot-${utcDate.toISOString().slice(0, 10)}`;
}

// One page (100) of snapshot-* releases, newest first. The ladder's
// watermark walk (N-7) fetches page by page and stops at the retention
// cutoff instead of scanning a fixed page budget.
async function listArchiveReleasesPage(page = 1) {
  const batch = await rest('GET', `releases?per_page=${PER_PAGE}&page=${page}`);
  if (!Array.isArray(batch) || batch.length === 0) return [];
  return batch.filter((r) => /^snapshot-\d{4}-\d{2}-\d{2}$/.test(r.tag_name || ''));
}

// All releases in the snapshot-* namespace, newest first.
// Paginates (100/page) up to `maxPages` to bound ladder work.
async function listArchiveReleases(maxPages = 4) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await rest('GET', `releases?per_page=${PER_PAGE}&page=${page}`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    out.push(...batch.filter((r) => /^snapshot-\d{4}-\d{2}-\d{2}$/.test(r.tag_name || '')));
    if (batch.length < PER_PAGE) break; // short page = last page
  }
  return out;
}

// Find (or create) the release for `tag`. Created releases carry a
// target_commitish of main so GitHub auto-creates the lightweight tag.
async function ensureRelease(tag, nowIso) {
  const existing = await listArchiveReleases();
  const hit = existing.find((r) => r.tag_name === tag);
  if (hit) return { release: hit, created: false };
  const release = await rest('POST', 'releases', {
    tag_name: tag,
    target_commitish: 'main',
    name: `Snapshot archive ${tag.slice('snapshot-'.length)}`,
    body:
      `TrendScan data archive (P4-1). Assets for every refresh run of this UTC day ` +
      `(gzip -6; content-addressed tradfi). Auto-managed by refresh-snapshot.yml — ` +
      `do not edit. Created ${nowIso}.`,
  });
  return { release, created: true };
}

// Public download URL for an asset (no auth for public repos).
function assetUrl(tag, name) {
  return `https://github.com/${REPO}/releases/download/${tag}/${encodeURIComponent(name)}`;
}

// Parse+validate a pointer.json payload. Returns null on any contract
// violation — callers treat a bad pointer as absent (fall back a day).
// Every entry must carry its HOSTING tag: tradfi may live on an older
// release than the pointer's (cross-day dedup, §5 v3).
function parsePointer(json) {
  if (!json || typeof json !== 'object') return null;
  if (json.schema !== 1) return null;
  const need = ['snapshot', 'status', 'tradfi'];
  for (const k of need) {
    const e = json[k];
    if (!e || typeof e !== 'object') return null;
    if (typeof e.name !== 'string' || !e.name) return null;
    if (typeof e.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.sha256)) return null;
    if (typeof e.tag !== 'string' || !/^snapshot-\d{4}-\d{2}-\d{2}$/.test(e.tag)) return null;
  }
  if (typeof json.ts !== 'string' || Number.isNaN(Date.parse(json.ts))) return null;
  return json;
}

export {
  rest,
  uploadAsset,
  resolveTag,
  listArchiveReleases,
  listArchiveReleasesPage,
  ensureRelease,
  assetUrl,
  parsePointer,
  API,
  REPO,
};
