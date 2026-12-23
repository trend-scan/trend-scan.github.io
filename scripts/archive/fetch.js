#!/usr/bin/env node
// fetch.js — P4-1 archive reader (2026-12-23).
//
// Resolves the current tradfi shard from the release store. Used by:
//   - deploy.yml (Commit B) to materialize public/snapshot.tradfi.json
//     from the archive instead of the gh-pages branch
//   - build_snapshot.js's Yahoo-outage stale-fallback (the archive URL
//     joins the fallback list ahead of the legacy raw gh-pages URL)
//   - walk-forward validation reads (public repo — no auth needed)
//
// Resolution: newest snapshot-* release → its pointer.json → the tradfi
// asset it names → sha256-verify the .gz bytes → gunzip → JSON text.
// Fails closed: any contract violation (bad pointer, sha mismatch) throws.
//
// CLI:  node scripts/archive/fetch.js --out public/snapshot.tradfi.json
// Library: import { fetchTradfi, fetchAsset, listLatest } from './fetch.js'

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolve as resolvePath } from 'node:path';
import process from 'node:process';
import { listArchiveReleases, assetUrl, parsePointer } from './store.js';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

const UA = 'TrendScan-Archive/1.0 (P4-1)';

// Download raw bytes from a public asset URL (release assets on public
// repos are unauthenticated; GitHub requires a User-Agent).
async function download(url, timeoutMs = 120_000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// Newest snapshot-* release, preferring one that has a pointer.json.
async function listLatest() {
  const releases = await listArchiveReleases(2);
  if (releases.length === 0) throw new Error('no snapshot-* releases found');
  // GitHub lists newest-first; prefer a pointer-bearing release (the very
  // first publish run creates the release before uploading pointer.json).
  const withPointer = releases.find((r) => (r.assets ?? []).some((a) => a.name === 'pointer.json'));
  const r = withPointer ?? releases[0];
  const pointerAsset = (r.assets ?? []).find((a) => a.name === 'pointer.json');
  return { release: r, tag: r.tag_name, pointerUrl: pointerAsset ? assetUrl(r.tag_name, 'pointer.json') : null };
}

// Fetch an asset by URL, verify its sha256, gunzip, return JSON text.
async function fetchAsset(url, expectedSha, timeoutMs = 120_000) {
  const gz = await download(url, timeoutMs);
  if (expectedSha && sha256(gz) !== expectedSha) {
    throw new Error(`sha256 mismatch for ${url}: expected ${expectedSha.slice(0, 12)}…, got ${sha256(gz).slice(0, 12)}…`);
  }
  return gunzipSync(gz).toString('utf8');
}

// Resolve the current tradfi shard. Returns { text, tag, name } — `tag`
// is the release HOSTING the tradfi asset (may be older than the
// pointer's release: cross-day dedup, §5 v3).
async function fetchTradfi(timeoutMs = 120_000) {
  const { tag, pointerUrl } = await listLatest();
  if (!pointerUrl) throw new Error(`release ${tag} has no pointer.json (first run not yet published?)`);
  const pointerRaw = await download(pointerUrl, 30_000);
  const pointer = parsePointer(JSON.parse(pointerRaw.toString('utf8')));
  if (!pointer) throw new Error(`pointer.json for ${tag} failed contract validation`);
  const t = pointer.tradfi;
  const text = await fetchAsset(assetUrl(t.tag, t.name), t.sha256, timeoutMs);
  return { text, tag: t.tag, name: t.name };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : fallback;
}

async function main() {
  const out = arg('out', '');
  const { text, tag, name } = await fetchTradfi();
  if (out) {
    await fs.mkdir(resolvePath(out, '..'), { recursive: true });
    await fs.writeFile(out, text);
    console.log(`fetch: wrote ${out} (${text.length}B)`);
  } else {
    process.stdout.write(text);
  }
  console.error(`fetch: OK tag=${tag} asset=${name}`);
}

if (process.argv[1] && process.argv[1].endsWith('fetch.js')) {
  main()
    .then(() => process.exit(0))
    .catch((e) => {
      console.error(`fetch: FAILED — ${e.message}`);
      process.exit(3);
    });
}

export { download, fetchAsset, fetchTradfi, listLatest, sha256 };
