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
// How many recent releases the tradfi dedup search scans (~1.5 weeks:
// covers weekends + short holidays when bars don't move).
const DEDUP_SCAN_RELEASES = 10;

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
  const releases = await listArchiveReleases(10); // ~2.5y of dailies worst-case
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
  const recent = await listArchiveReleases(DEDUP_SCAN_RELEASES);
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
  for (const a of [byName.get(snapName), byName.get(statusName), byName.get('pointer.json')]) {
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
  await uploadAsset(release.id, 'pointer.json', Buffer.from(JSON.stringify(pointer, null, 2)), 'current run pointer');
  console.log('publish: ↑ pointer.json');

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

export { gzip6, sha256, isoWeek, planLadder, runLadder, collectCitedAssetNames, main, DAILY_KEEP_DAYS, DEDUP_SCAN_RELEASES };
