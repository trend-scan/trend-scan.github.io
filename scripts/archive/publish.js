#!/usr/bin/env node
// publish.js — P4-1 archive publisher (2026-12-23).
//
// Usage (refresh-snapshot.yml, right after the P2-4 gate):
//   node scripts/archive/publish.js --snapshot public/snapshot.json \
//                                   --status  public/status.json \
//                                   --tradfi  public/snapshot.tradfi.json
//
// Store layout (REBUILD_PLAN §5 v3, GitHub Releases backend):
//   release snapshot-<UTC day>   (one per refresh day, auto-created)
//   ├─ tradfi-<sha256[0:16]>.json.gz   content-addressed — unchanged bars
//   │   stored once per CONTENT CHANGE, not per run and not per day
//   ├─ snapshot-<YYYYMMDDHHMM>Z.json.gz   per-run (prices move every run)
//   ├─ status-<YYYYMMDDHHMM>Z.json.gz    per-run
//   └─ pointer.json   names this run's 3 assets; each entry carries the
//       tag of the release HOSTING the asset (tradfi may live on an older
//       release when its content is unchanged — cross-day dedup, §5)
//
// Retention ladder (§5): releases older than 90 days keep only anchors —
// the first release of each year, each quarter, and each ISO week. All
// other old releases are deleted. Runs inside publish, never manually.
//
// Idempotent: re-publishing the same run replaces same-named assets
// (delete + re-upload) and reuses an unchanged tradfi hash. Exits 1 only
// on unrecoverable errors; the workflow marks the step non-blocking
// (same posture as the gh-pages shuttle it replaces).

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { resolve as resolvePath } from 'node:path';
import process from 'node:process';
import {
  resolveTag,
  listArchiveReleases,
  listArchiveReleasesPage,
  uploadAsset,
  assetUrl,
  rest,
} from './store.js';

// ── helpers ─────────────────────────────────────────────────────────────────

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// zlib level 6 matches the CLI `gzip -6` used for the §5 measurements.
// mtime:0 keeps the output deterministic — the same raw file always
// gzips to the same bytes, so the content hash (and dedup) is stable.
const gzip6 = (buf) => gzipSync(buf, { level: 6, mtime: 0 });

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : fallback;
}

// ISO week like 2026-W51 (Thursday rule).
function isoWeek(d) {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = date.getUTCDay() || 7; // Mon=1..Sun=7
  date.setUTCDate(date.getUTCDate() + 4 - dayNum); // this ISO week's Thursday
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date - yearStart) / 86400000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

// ── retention ladder (§5) ───────────────────────────────────────────────────

const DAILY_KEEP_DAYS = 90;
// N-7 (2026-12-23): this is a count of PAGES, not releases — each page is
// 100 releases (listArchiveReleases paginates at 100/page). 10 pages =
// 1000 releases ≈ 2.7 years of dailies: overkill for the dedup scan,
// whose only job is finding an unchanged tradfi hash in the last ~10
// runs (a long weekend). 2 pages (200 releases ≈ 6.5 months) is ample
// headroom. Kept at 10 PAGES only because the same listing feeds the
// ladder — see LADDER watermark note in runLadder.
const DEDUP_SCAN_PAGES = 10;

// Decide, for each release older than DAILY_KEEP_DAYS, whether it is an
// anchor (kept) or chaff (deleted). Input must be snapshot-* releases
// only; returns { keep: Set<id>, old: [...] } sorted oldest-first.
function planLadder(releases, today) {
  const old = releases
    .filter((r) => /^snapshot-\d{4}-\d{2}-\d{2}$/.test(r.tag_name || ''))
    .filter((r) => {
      const d = new Date(`${r.tag_name.slice('snapshot-'.length)}T00:00:00Z`);
      return !Number.isNaN(d.getTime()) && (today - d) / 86400000 > DAILY_KEEP_DAYS;
    })
    // oldest first, so "first of year/quarter/week" is well-defined
    .sort((a, b) => a.tag_name.localeCompare(b.tag_name));

  const keptYears = new Set();
  const keptQuarters = new Set();
  const keptWeeks = new Set();
  const keep = new Set();
  for (const r of old) {
    const d = new Date(`${r.tag_name.slice('snapshot-'.length)}T00:00:00Z`);
    const y = d.getUTCFullYear();
    const q = `${y}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`;
    const w = isoWeek(d);
    // An anchor claims its year+quarter+week simultaneously; a later old
    // release survives only by claiming a bucket nothing has claimed yet.
    if (!keptYears.has(y)) { keptYears.add(y); keep.add(r.id); }
    if (!keptQuarters.has(q)) { keptQuarters.add(q); keep.add(r.id); }
    if (!keptWeeks.has(w)) { keptWeeks.add(w); keep.add(r.id); }
  }
  return { keep, old };
}

// One ladder pass: plan, then delete the non-anchors. Per-release delete
// failures log and continue (the next run plans again with fresh state).
//
// Pointer-integrity guard (review finding 5, 2026-12-23): tradfi assets
// are content-addressed and DEDUPED across releases — a kept anchor's
// pointer.json may cite a tradfi asset hosted on a DIFFERENT (older)
// release. Deleting that host would strand the kept pointer: fetch.js
// resolves the asset URL from the pointer's own `tag` field, so the asset
// 404s and every archive read of that anchor breaks. Before deleting a
// non-anchor, collect the asset names every KEPT release's pointer.json
// cites (all three entries — tradfi is the deduped one, but snapshot and
// status names are timestamped per-run and never collide, so scanning
// all of them costs nothing and guards future dedup too) and skip any
// release hosting a cited name. The skipped release logs loudly — an
// entry the ladder can't prune is a retention-policy signal, not an
// error.
async function collectCitedAssetNames(releases, keepIds) {
  const cited = new Set();
  for (const r of releases) {
    if (!keepIds.has(r.id)) continue;
    const pointerAsset = (r.assets ?? []).find((a) => a.name === 'pointer.json');
    if (!pointerAsset) continue;
    try {
      const res = await fetch(assetUrl(r.tag_name, 'pointer.json'), {
        headers: { 'User-Agent': 'TrendScan-Archive/1.0' },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) continue;                    // unreadable pointer — skip, don't block pruning
      const pointer = JSON.parse(await res.text());
      for (const key of ['snapshot', 'status', 'tradfi']) {
        const name = pointer?.[key]?.name;
        if (typeof name === 'string' && name) cited.add(name);
      }
    } catch (e) {
      console.log(`  ⚠ ladder: could not read pointer of ${r.tag_name}: ${e.message}`);
    }
  }
  return cited;
}

async function runLadder(now = new Date()) {
  // N-7 (2026-12-23): the ladder used to list a FIXED 10 pages (~2.7y of
  // dailies) every run — wasteful now, and a leak later: once the archive
  // exceeds 10 pages, releases beyond page 10 are never seen and never
  // pruned. Watermark instead: paginate until the first release OLDER
  // than the 90d window (+ 35d margin so same-week stragglers aren't
  // missed by tag-date rounding) — everything older than that boundary
  // is by definition in `old`, and pages are newest-first, so the scan
  // stops exactly when the retention question starts.
  const MARGIN_DAYS = 35;
  const cutoff = new Date(now.getTime() - (DAILY_KEEP_DAYS + MARGIN_DAYS) * 86400_000);
  const releases = [];
  for (let page = 1; page <= DEDUP_SCAN_PAGES; page++) {
    const batch = await listArchiveReleasesPage(page);
    if (!batch.length) break;
    releases.push(...batch);
    // newest-first: once we see a release older than the cutoff, every
    // later page is older still — stop.
    const oldest = batch[batch.length - 1];
    const d = new Date(`${oldest.tag_name.slice('snapshot-'.length)}T00:00:00Z`);
    if (!Number.isNaN(d.getTime()) && d < cutoff) break;
  }
  const { keep, old } = planLadder(releases, now);
  let deleted = 0;
  let skippedHosts = 0;
  if (old.some((r) => !keep.has(r.id))) {
    const cited = await collectCitedAssetNames(releases, keep);
    for (const r of old) {
      if (keep.has(r.id)) continue;
      const hosts = (r.assets ?? []).some((a) => cited.has(a.name));
      if (hosts) {
        skippedHosts += 1;
        console.log(`  ⚠ ladder: keeping ${r.tag_name} — it hosts an asset still cited by a kept anchor's pointer`);
        continue;
      }
      try {
        await rest('DELETE', `releases/${r.id}`, undefined);
        deleted += 1;
        // N-7: deleting a release does NOT delete its git tag (GitHub
        // keeps the ref); a year of dailies would leave 365 orphan tags.
        // Best-effort cleanup — a 404 (already gone) is fine.
        try {
          await rest('DELETE', `git/refs/tags/${r.tag_name}`, undefined);
        } catch {
          // tag missing or already deleted — nothing to do
        }
      } catch (e) {
        console.log(`  ⚠ ladder: could not delete ${r.tag_name}: ${e.message}`);
      }
    }
  }
  const kept = old.length - deleted;
  console.log(`  ladder: ${old.length} releases past ${DAILY_KEEP_DAYS}d — kept ${kept} anchors${skippedHosts ? ` (+${skippedHosts} pointer-host)` : ''}, deleted ${deleted}`);
  return { past: old.length, kept, deleted };
}

// ── main ────────────────────────────────────────────────────────────────────

// nowIso is injectable for deterministic tests; default = real now.
// paths is injectable for tests; default = --snapshot/--status/--tradfi
// CLI args (falling back to the public/ defaults the workflow uses).
async function main(nowIso = new Date().toISOString(), paths = null) {
  const now = new Date(nowIso);
  const tag = resolveTag(now);
  const stamp = nowIso.slice(0, 16).replace(/[-:T]/g, ''); // 202612231234

  const snapPath = paths?.snapshot ?? arg('snapshot', 'public/snapshot.json');
  const statusPath = paths?.status ?? arg('status', 'public/status.json');
  const tradfiPath = paths?.tradfi ?? arg('tradfi', 'public/snapshot.tradfi.json');

  const [snapRaw, statusRaw, tradfiRaw] = await Promise.all([
    fs.readFile(resolvePath(snapPath)),
    fs.readFile(resolvePath(statusPath)),
    fs.readFile(resolvePath(tradfiPath)),
  ]);

  const snapGz = gzip6(snapRaw);
  const statusGz = gzip6(statusRaw);
  const tradfiGz = gzip6(tradfiRaw);

  const snapName = `snapshot-${stamp}Z.json.gz`;
  const statusName = `status-${stamp}Z.json.gz`;
  const tradfiSha = sha256(tradfiGz);
  const tradfiName = `tradfi-${tradfiSha.slice(0, 16)}.json.gz`; // content-addressed

  console.log(`publish: target release ${tag}`);
  console.log(`publish: snapshot ${snapGz.length}B gz | status ${statusGz.length}B gz | tradfi ${tradfiGz.length}B gz (sha ${tradfiSha.slice(0, 12)}…)`);

  // One listing serves three purposes: finding today's release, the
  // cross-day tradfi dedup scan, and (via runLadder's own call) nothing
  // else — runLadder re-lists because publish may have created a release.
  const recent = await listArchiveReleases(DEDUP_SCAN_PAGES);
  let release = recent.find((r) => r.tag_name === tag) ?? null;
  let created = false;
  if (!release) {
    release = await rest('POST', 'releases', {
      tag_name: tag,
      target_commitish: 'main',
      name: `Snapshot archive ${tag.slice('snapshot-'.length)}`,
      body:
        'TrendScan data archive (P4-1). Assets for every refresh run of this UTC day ' +
        '(gzip -6; content-addressed tradfi). Auto-managed by refresh-snapshot.yml — ' +
        'do not edit. Created ' + nowIso + '.',
    });
    created = true;
  }
  console.log(`publish: ${created ? 'created' : 'found'} release ${tag} (#${release.id})`);

  const existing = release.assets ?? [];
  const byName = new Map(existing.map((a) => [a.name, a]));

  // Cross-day dedup: the content hash IS the name, so a name hit on ANY
  // recent release means this exact tradfi content is already stored —
  // skip the upload and let the pointer cite the hosting release.
  const dupHost = recent.find((r) => (r.assets ?? []).some((a) => a.name === tradfiName));
  const tradfiAlready = Boolean(dupHost);
  const tradfiHostTag = dupHost ? dupHost.tag_name : tag;

  // Same-named assets from a re-publish of this run get replaced
  // (delete + re-upload; latest wins, "current" semantics).
  // N-6 (2026-12-23): pointer.json is deliberately NOT deleted up front.
  // The old order (delete pointer → upload data → upload pointer) left a
  // window where a concurrent reader resolving the archive got a 404 on
  // the pointer. New order: upload data assets first (timestamped names
  // never collide with the live ones), then swap the pointer in one
  // delete+upload pair at the END — the 404 window shrinks from
  // "entire publish" to "one API round-trip", and a failed publish now
  // leaves the OLD pointer intact (readers keep working) instead of no
  // pointer at all.
  for (const a of [byName.get(snapName), byName.get(statusName)]) {
    if (!a) continue;
    try {
      await rest('DELETE', `releases/assets/${a.id}`, undefined);
    } catch (e) {
      console.log(`  ⚠ could not delete stale ${a.name}: ${e.message}`);
    }
  }

  if (!tradfiAlready) {
    await uploadAsset(release.id, tradfiName, tradfiGz, `tradfi sha ${tradfiSha.slice(0, 8)}`);
    console.log(`publish: ↑ tradfi ${tradfiName} (${tradfiGz.length}B) -> ${tag}`);
  } else {
    console.log(`publish: tradfi unchanged (sha ${tradfiSha.slice(0, 12)}…) — reusing asset on ${tradfiHostTag}`);
  }

  await uploadAsset(release.id, snapName, snapGz, 'snapshot (current)');
  console.log(`publish: ↑ snapshot ${snapName} (${snapGz.length}B)`);

  await uploadAsset(release.id, statusName, statusGz, 'status (current)');
  console.log(`publish: ↑ status ${statusName} (${statusGz.length}B)`);

  // Every entry carries its hosting tag — tradfi may live on an older
  // release; readers resolve URLs per entry, not per pointer tag.
  const pointer = {
    schema: 1,
    ts: nowIso,
    snapshot: { tag, name: snapName, sha256: sha256(snapGz), bytes: snapGz.length },
    status: { tag, name: statusName, sha256: sha256(statusGz), bytes: statusGz.length },
    tradfi: { tag: tradfiHostTag, name: tradfiName, sha256: tradfiSha, bytes: tradfiGz.length },
  };
  // N-6: swap the pointer LAST — delete+upload back-to-back so concurrent
  // readers see either the old or the new pointer, never a 404 for long.
  const stalePointer = byName.get('pointer.json');
  if (stalePointer) {
    try {
      await rest('DELETE', `releases/assets/${stalePointer.id}`, undefined);
    } catch (e) {
      console.log(`  ⚠ could not delete stale pointer.json: ${e.message}`);
    }
  }
  await uploadAsset(release.id, 'pointer.json', Buffer.from(JSON.stringify(pointer, null, 2)), 'current run pointer');
  console.log('publish: ↑ pointer.json (swapped last — N-6)');

  const ladder = await runLadder(now);
  console.log(`publish: done — ${assetUrl(tag, 'pointer.json')}`);
  console.log(`SUMMARY: release=${tag} created=${created} tradfi_reused=${tradfiAlready} tradfi_host=${tradfiHostTag} ladder_deleted=${ladder.deleted}`);
  return { tag, created, tradfiAlready, tradfiHostTag, ladder };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

if (process.argv[1] && process.argv[1].endsWith('publish.js')) {
  main()
    .then(() => process.exit(0))
    .catch((e) => {
      console.error(`publish: FAILED — ${e.message}`);
      process.exit(1);
    });
}

export { gzip6, sha256, isoWeek, planLadder, runLadder, collectCitedAssetNames, main, DAILY_KEEP_DAYS, DEDUP_SCAN_PAGES };
