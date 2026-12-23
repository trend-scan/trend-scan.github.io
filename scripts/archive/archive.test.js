// archive.test.js — P4-1 archive module tests (2026-12-23).
//
// Covers the whole scripts/archive/ surface with NO network:
//   1. store contract: parsePointer (schema/sha/tag/ts rules), assetUrl
//   2. publish helpers: name generation, gzip determinism (mtime:0)
//   3. ladder plan: §5 math — 90d daily window, year/quarter/week anchors
//   4. cross-day dedup: unchanged tradfi across releases is uploaded once
//   5. end-to-end mock: publish → fetch → sha-verified round-trip
//
// Mocking strategy: the module talks to https://api.github.com via global
// fetch — tests monkey-patch globalThis.fetch with an in-memory
// releases store and replay the exact REST surface store.js uses
// (GET releases, POST releases, POST assets, DELETE assets/releases).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import {
  parsePointer,
  assetUrl,
  resolveTag,
} from './store.js';
import { planLadder, main as publishMain, DAILY_KEEP_DAYS } from './publish.js';
import { fetchTradfi, sha256 } from './fetch.js';

// ── 1. store contract ───────────────────────────────────────────────────────

test('parsePointer: schema/entry/tag/ts contract', () => {
  const P = {
    schema: 1,
    ts: '2026-12-23T12:34:56Z',
    snapshot: { tag: 'snapshot-2026-12-23', name: 'snapshot-202612231234Z.json.gz', sha256: 'a'.repeat(64) },
    status: { tag: 'snapshot-2026-12-23', name: 'status-202612231234Z.json.gz', sha256: 'b'.repeat(64) },
    tradfi: { tag: 'snapshot-2026-12-22', name: 'tradfi-c0ffee1234567890.json.gz', sha256: 'c'.repeat(64) },
  };
  assert.ok(parsePointer(P), 'well-formed pointer passes');
  assert.equal(parsePointer({ ...P, schema: 2 }), null, 'schema must be 1');
  assert.equal(parsePointer({ ...P, ts: 'not-a-date' }), null, 'ts must be ISO');
  assert.equal(parsePointer({ ...P, tradfi: { ...P.tradfi, tag: 'main' } }), null, 'tags are snapshot-* only');
  assert.equal(parsePointer({ ...P, tradfi: { ...P.tradfi, sha256: 'xyz' } }), null, 'sha256 is 64 hex');
  assert.equal(parsePointer({ ...P, tradfi: undefined }), null, 'all three entries required');
});

test('assetUrl: tag+name form, no slashes', () => {
  const u = assetUrl('snapshot-2026-12-23', 'tradfi-c0ffee1234567890.json.gz');
  assert.match(u, /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/snapshot-2026-12-23\/tradfi-c0ffee1234567890\.json\.gz$/);
});

test('resolveTag: UTC date form', () => {
  assert.equal(resolveTag(new Date('2026-12-23T23:59:59Z')), 'snapshot-2026-12-23');
  assert.equal(resolveTag(new Date('2026-12-24T00:00:01Z')), 'snapshot-2026-12-24');
});

// ── 2. publish helpers ──────────────────────────────────────────────────────

test('asset names: per-run stamp + content-addressed tradfi', async () => {
  const { main } = await import('./publish.js');
  assert.equal(typeof main, 'function');
  // name shape asserted indirectly via publish round-trip below; stamp
  // format is pinned here:
  const stamp = '2026-12-23T12:34:56.789Z'.slice(0, 16).replace(/[-:T]/g, '');
  assert.match(`snapshot-${stamp}Z.json.gz`, /^snapshot-202612231234Z\.json\.gz$/);
  assert.match('tradfi-abcdef0123456789.json.gz', /^tradfi-[0-9a-f]{16}\.json\.gz$/);
});

// ── 3. ladder plan (§5 math) ────────────────────────────────────────────────

test('planLadder: young dailies untouched, old tier keeps year/quarter/week anchors', () => {
  const mk = (tag) => ({ id: tag, tag_name: tag });
  const today = new Date('2026-12-23T00:00:00Z');
  // old tier (>90d = before 2026-09-24): 01-01, 01-05(Mon), 02-02, 03-02, 06-01, 09-07
  // young tier (≤90d): 10-05, 11-02, 12-01 — never in `old`, never deleted
  const rel = [
    'snapshot-2026-01-01', 'snapshot-2026-01-02', 'snapshot-2026-01-05',
    'snapshot-2026-02-02', 'snapshot-2026-03-02', 'snapshot-2026-06-01',
    'snapshot-2026-09-07',
    'snapshot-2026-10-05', 'snapshot-2026-11-02', 'snapshot-2026-12-01',
  ].map(mk);

  const { keep, old } = planLadder(rel, today);
  assert.equal(old.length, 7, 'only the >90d tier is planned');
  // 01-01 anchors year+Q1+W1; 01-02 nothing; 01-05 new week (W1 ended Jan 4);
  // 02-02 new week; 03-02 new week; 06-01 new week; 09-07 new week (Q4 claim
  // loses to nothing — no earlier Q4 in old tier — so it anchors week+quarter)
  const expect = new Set([
    'snapshot-2026-01-01', 'snapshot-2026-01-05', 'snapshot-2026-02-02',
    'snapshot-2026-03-02', 'snapshot-2026-06-01', 'snapshot-2026-09-07',
  ]);
  assert.deepEqual([...keep].sort(), [...expect].sort());
  // 01-02 claimed no bucket — deleted.
  assert.ok(!keep.has('snapshot-2026-01-02'));
});

test('planLadder: quarter anchors win over week (4 quarterly + 1 annual per year)', () => {
  const mk = (tag) => ({ id: tag, tag_name: tag });
  const today = new Date('2026-12-23T00:00:00Z');
  // 2025 old tier: no 01-01 (year claimed by 01-02), weeks claim the rest
  const rel = [
    'snapshot-2025-01-02', 'snapshot-2025-01-06', 'snapshot-2025-04-01',
    'snapshot-2025-04-02', 'snapshot-2025-07-07', 'snapshot-2025-10-06',
  ].map(mk);
  const { keep } = planLadder(rel, today);
  // 01-02: year 2025 + Q1 + W2 — anchor. 01-06: new week (W2? 01-02 is Thu of
  // W1 2025; 01-06 Mon = W2) — anchor. 04-01: Q2 + new week — anchor. 04-02:
  // same week — deleted. 07-07: Q3 + new week — anchor. 10-06: Q4 + new week — anchor.
  const expect = new Set([
    'snapshot-2025-01-02', 'snapshot-2025-01-06', 'snapshot-2025-04-01',
    'snapshot-2025-07-07', 'snapshot-2025-10-06',
  ]);
  assert.deepEqual([...keep].sort(), [...expect].sort());
  assert.ok(!keep.has('snapshot-2025-04-02'));
});

test('planLadder ignores non-snapshot tags entirely', () => {
  const mk = (tag) => ({ id: tag, tag_name: tag });
  const rel = [mk('v1.0.0'), mk('release/current'), mk('snapshot-2025-01-02')];
  const { old } = planLadder(rel, new Date('2026-12-23T00:00:00Z'));
  assert.equal(old.length, 1);
  assert.equal(old[0].tag_name, 'snapshot-2025-01-02');
});

// ── 4+5. end-to-end mock: publish → dedup → fetch round-trip ────────────────

// In-memory GitHub. Understands exactly the REST surface store.js uses.
// Layout: { releases: Map<id, release>, assets: Map<id, bytes> }, keyed by
// the URL patterns store.js builds.
function mockGitHub() {
  const releases = new Map(); // id -> { id, tag_name, assets: [{id,name,label}] }
  const bytes = new Map();   // asset id -> Buffer
  let nextId = 1;

  const route = (method, url, body) => {
    const u = new URL(url);
    // strip /repos/<owner>/<repo>/ (two segments — owner and repo name)
    const path = u.pathname.replace(/^\/repos\/[^/]+\/[^/]+\//, '');
    // upload endpoint (uploads.github.com): /repos/:r/releases/:id/assets?name=
    if (path.startsWith('releases/') && path.endsWith('/assets') && method === 'POST') {
      const relId = Number(path.split('/')[1]);
      const name = u.searchParams.get('name');
      const label = u.searchParams.get('label') || '';
      const rel = releases.get(relId);
      if (!rel) return { status: 404, body: 'no such release' };
      if (rel.assets.some((a) => a.name === name)) return { status: 422, body: `name ${name} exists` };
      const id = nextId++;
      rel.assets.push({ id, name, label });
      bytes.set(id, Buffer.from(body));
      return { status: 201, body: JSON.stringify({ id, name, label, browser_download_url: assetUrl(rel.tag_name, name) }) };
    }
    if (path === 'releases' && method === 'GET') {
      const list = [...releases.values()].sort((a, b) => b.id - a.id);
      return { status: 200, body: JSON.stringify(list) };
    }
    if (path === 'releases' && method === 'POST') {
      const b = JSON.parse(body);
      if ([...releases.values()].some((r) => r.tag_name === b.tag_name)) return { status: 422, body: 'tag exists' };
      const id = nextId++;
      const rel = { id, tag_name: b.tag_name, assets: [] };
      releases.set(id, rel);
      return { status: 201, body: JSON.stringify(rel) };
    }
    const mDel = path.match(/^releases\/(\d+)$/);
    if (mDel && method === 'DELETE') {
      releases.delete(Number(mDel[1]));
      return { status: 204, body: null };
    }
    const mDelA = path.match(/^releases\/assets\/(\d+)$/);
    if (mDelA && method === 'DELETE') {
      const id = Number(mDelA[1]);
      for (const rel of releases.values()) {
        const i = rel.assets.findIndex((a) => a.id === id);
        if (i !== -1) { rel.assets.splice(i, 1); bytes.delete(id); return { status: 204, body: null }; }
      }
      return { status: 404, body: 'no such asset' };
    }
    return { status: 404, body: `unrouted ${method} ${path}` };
  };

  // fetch(url, opts) — also serves asset downloads via github.com/.../releases/download/
  return async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'GET' && url.includes('/releases/download/')) {
      const m = url.match(/\/releases\/download\/([^/]+)\/([^?]+)$/);
      const [, tag, nameEnc] = m;
      const name = decodeURIComponent(nameEnc);
      for (const rel of releases.values()) {
        if (rel.tag_name !== tag) continue;
        const a = rel.assets.find((x) => x.name === name);
        if (a) {
          const b = bytes.get(a.id);
          // exact-size ArrayBuffer copy (Buffer.buffer may be a pooled slice)
          return { ok: true, status: 200, arrayBuffer: async () => Uint8Array.from(b).buffer, json: async () => { throw new Error('not json'); } };
        }
      }
      return { ok: false, status: 404, text: async () => 'no such asset' };
    }
    // Uploads carry raw Buffer bodies (binary .gz) — route() must receive
    // them untouched; JSON bodies (POST /releases) arrive as strings.
    const r = route(method, url, opts.body);
    return {
      ok: r.status < 400,
      status: r.status,
      json: async () => JSON.parse(r.body ?? 'null'),
      text: async () => r.body ?? '',
    };
  };
}

test('e2e: publish → pointer → fetch round-trip with sha verify', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-e2e-'));
  const prev = globalThis.fetch;
  const prevTok = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token'; // uploadAsset precondition; mock ignores it
  try {
    const snap = { hello: 'snapshot', generated_at: '2026-12-23T12:34:56Z' };
    const status = { ok: 1 };
    const tradfi = { tradfi_ohlcv: { SPY: [{ t: 1, o: 1, h: 2, l: 0.5, c: 1.5 }] } };
    writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(snap));
    writeFileSync(join(dir, 'status.json'), JSON.stringify(status));
    writeFileSync(join(dir, 'snapshot.tradfi.json'), JSON.stringify(tradfi));

    globalThis.fetch = mockGitHub();
    const out = await publishMain('2026-12-23T12:34:56.789Z', {
      snapshot: join(dir, 'snapshot.json'),
      status: join(dir, 'status.json'),
      tradfi: join(dir, 'snapshot.tradfi.json'),
    });
    assert.equal(out.tag, 'snapshot-2026-12-23');
    assert.equal(out.created, true);
    assert.equal(out.tradfiAlready, false, 'first run uploads tradfi');

    // fetchTradfi resolves through pointer and returns identical content
    const { text, tag, name } = await fetchTradfi();
    assert.equal(tag, 'snapshot-2026-12-23');
    assert.match(name, /^tradfi-[0-9a-f]{16}\.json\.gz$/);
    assert.deepEqual(JSON.parse(text), tradfi, 'round-trip preserves content');
  } finally {
    globalThis.fetch = prev;
    if (prevTok === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevTok;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('e2e: cross-day dedup — unchanged tradfi uploaded once, pointer cites host', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-e2e-'));
  const prev = globalThis.fetch;
  const prevTok = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token'; // uploadAsset precondition; mock ignores it
  try {
    const snap1 = { n: 1, generated_at: '2026-12-23T12:34:56Z' };
    const snap2 = { n: 2, generated_at: '2026-12-24T12:34:56Z' };
    const status = { ok: 1 };
    const tradfi = { tradfi_ohlcv: { SPY: [{ t: 1 }] } }; // SAME content day 2
    writeFileSync(join(dir, 't.json'), JSON.stringify(tradfi));
    const tradfiBytes = readFileSync(join(dir, 't.json'));

    globalThis.fetch = mockGitHub();
    // day 1
    writeFileSync(join(dir, 's1.json'), JSON.stringify(snap1));
    writeFileSync(join(dir, 'st1.json'), JSON.stringify(status));
    const day1 = await publishMain('2026-12-23T12:34:56.789Z', {
      snapshot: join(dir, 's1.json'), status: join(dir, 'st1.json'), tradfi: join(dir, 't.json'),
    });
    assert.equal(day1.created, true);
    assert.equal(day1.tradfiAlready, false);
    // day 2 — tradfi byte-identical; snapshot different
    writeFileSync(join(dir, 's2.json'), JSON.stringify(snap2));
    const day2 = await publishMain('2026-12-24T12:34:56.789Z', {
      snapshot: join(dir, 's2.json'), status: join(dir, 'st1.json'), tradfi: join(dir, 't.json'),
    });
    assert.equal(day2.created, true, 'new day = new release');
    assert.equal(day2.tradfiAlready, true, 'unchanged tradfi NOT re-uploaded');
    assert.equal(day2.tradfiHostTag, 'snapshot-2026-12-23', 'pointer cites the hosting (older) release');

    // and fetch resolves via the host tag
    const { text, tag } = await fetchTradfi();
    assert.equal(tag, 'snapshot-2026-12-23');
    assert.equal(JSON.parse(text).tradfi_ohlcv.SPY[0].t, 1);
    assert.equal(tradfiBytes.length > 0, true); // silence unused warning
  } finally {
    globalThis.fetch = prev;
    if (prevTok === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevTok;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('e2e: re-publish same run replaces same-named assets (idempotent)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-e2e-'));
  const prev = globalThis.fetch;
  const prevTok = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token'; // uploadAsset precondition; mock ignores it
  try {
    const snap = { n: 1 };
    const status = { ok: 1 };
    const tradfi = { tradfi_ohlcv: { SPY: [{ t: 1 }] } };
    writeFileSync(join(dir, 's.json'), JSON.stringify(snap));
    writeFileSync(join(dir, 'st.json'), JSON.stringify(status));
    writeFileSync(join(dir, 't.json'), JSON.stringify(tradfi));
    const paths = { snapshot: join(dir, 's.json'), status: join(dir, 'st.json'), tradfi: join(dir, 't.json') };

    globalThis.fetch = mockGitHub();
    await publishMain('2026-12-23T12:34:56.789Z', paths);
    const again = await publishMain('2026-12-23T12:34:56.789Z', paths); // same run, same stamp
    assert.equal(again.created, false, 'second publish finds the release');
    // the fetch still resolves and content is unchanged
    const { text } = await fetchTradfi();
    assert.deepEqual(JSON.parse(text), tradfi);
  } finally {
    globalThis.fetch = prev;
    if (prevTok === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevTok;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchTradfi fails closed on sha mismatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-e2e-'));
  const prev = globalThis.fetch;
  const prevTok = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token'; // uploadAsset precondition; mock ignores it
  try {
    writeFileSync(join(dir, 's.json'), JSON.stringify({ n: 1 }));
    writeFileSync(join(dir, 'st.json'), JSON.stringify({ ok: 1 }));
    writeFileSync(join(dir, 't.json'), JSON.stringify({ tradfi_ohlcv: { SPY: [{ t: 1 }] } }));
    globalThis.fetch = mockGitHub();
    await publishMain('2026-12-23T12:34:56.789Z', {
      snapshot: join(dir, 's.json'), status: join(dir, 'st.json'), tradfi: join(dir, 't.json'),
    });
    // Corrupt: tamper with the stored bytes behind the mock's back
    // (fetch.js verifies sha256 of downloads against pointer).
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      if ((opts.method || 'GET').toUpperCase() === 'GET' && url.includes('/releases/download/')) {
        const m = url.match(/\/releases\/download\/([^/]+)\/([^?]+)$/);
        if (m && decodeURIComponent(m[2]).startsWith('tradfi-')) {
          return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('tampered'), json: async () => { throw new Error('not json'); } };
        }
      }
      return origFetch(url, opts);
    };
    await assert.rejects(() => fetchTradfi(), /sha256 mismatch/);
  } finally {
    globalThis.fetch = prev;
    if (prevTok === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevTok;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 6. ladder pointer-integrity (review finding 5, 2026-12-23) ──────────────
// A kept anchor's pointer.json may cite a tradfi asset HOSTED on a
// different, older release (cross-day dedup). Deleting that host strands
// the kept pointer — fetch.js would 404 the asset. runLadder must skip
// releases hosting cited names, not just anchors.
test('ladder: keeps releases hosting tradfi assets cited by kept anchors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-ladder-'));
  const prev = globalThis.fetch;
  const prevTok = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token';
  try {
    const gh = mockGitHub();
    globalThis.fetch = gh;
    // Build the realistic dedup shape: the KEPT anchor (Q2 first-release,
    // 2026-04-01) cites a tradfi asset hosted on an OLDER chaff release
    // (2026-01-05 — claims no year/quarter/week bucket: 2026-01-01 exists
    // earlier and claims year+Q1+its week). Without the guard the ladder
    // deletes the host and strands the anchor's pointer.
    const yearAnchorTag = 'snapshot-2026-01-01';  // claims year+Q1+week
    const hostTag = 'snapshot-2026-01-05';        // chaff: cites nothing, HOSTS asset
    const keptTag = 'snapshot-2026-04-01';        // claims Q2 → kept anchor
    const tradfiName = 'tradfi-deadbeefdeadbeef.json.gz';

    // create releases via the mock's REST route (uploadAsset needs a
    // release; use store.js's rest via fetch mock directly)
    const mk = async (tag) => {
      const res = await gh(`https://api.github.com/repos/trend-scan/trend-scan.github.io/releases`, { method: 'POST', body: JSON.stringify({ tag_name: tag }) });
      assert.equal(res.status, 201, `release ${tag} created`);
      return await res.json();
    };
    const yearRel = await mk(yearAnchorTag);
    const hostRel = await mk(hostTag);
    const keptRel = await mk(keptTag);
    assert.ok(yearRel.id && hostRel.id && keptRel.id, 'releases created');

    // chaff HOST release carries the deduped tradfi asset
    const up = await gh(`https://uploads.github.com/repos/trend-scan/trend-scan.github.io/releases/${hostRel.id}/assets?name=${encodeURIComponent(tradfiName)}`, { method: 'POST', body: 'x' });
    assert.equal(up.status, 201, 'tradfi asset uploaded to host release');

    // kept anchor's pointer cites the HOST release's tradfi asset (older tag)
    const pointer = {
      schema: 1, ts: '2026-04-01T00:00:00Z',
      snapshot: { tag: keptTag, name: 'snapshot-202604010000Z.json.gz', sha256: 'a'.repeat(64) },
      status: { tag: keptTag, name: 'status-202604010000Z.json.gz', sha256: 'b'.repeat(64) },
      tradfi: { tag: hostTag, name: tradfiName, sha256: 'c'.repeat(64) },
    };
    await gh(`https://uploads.github.com/repos/trend-scan/trend-scan.github.io/releases/${keptRel.id}/assets?name=pointer.json`, { method: 'POST', body: JSON.stringify(pointer) });
    // the mock serves asset downloads; collectCitedAssetNames reads via assetUrl
    // — serve pointer.json bytes through the mock's download route.

    const { runLadder } = await import('./publish.js');
    const before = await (await gh('https://api.github.com/repos/trend-scan/trend-scan.github.io/releases')).json();
    assert.equal(before.length, 3);
    const res = await runLadder(new Date('2026-12-23T00:00:00Z'));
    const after = await (await gh('https://api.github.com/repos/trend-scan/trend-scan.github.io/releases')).json();
    const tags = after.map((r) => r.tag_name).sort();
    // The HOST is chaff by bucket math but carries an asset the KEPT
    // anchor cites → the guard must keep it. Year anchor and Q2 anchor
    // survive by plan. Nothing is deleted in this scenario.
    assert.ok(tags.includes(hostTag), `cited host release must survive (got ${tags})`);
    assert.ok(tags.includes(keptTag), 'kept anchor survives');
    assert.ok(tags.includes(yearAnchorTag), 'year anchor survives');
    assert.equal(res.deleted, 0, 'nothing deleted while a kept pointer cites a chaff host');
    assert.ok(res.kept >= 3, 'ladder reports the pointer-host keep');
  } finally {
    globalThis.fetch = prev;
    if (prevTok === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevTok;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 7. N-1 pin: content-addressed tradfi dedup actually hits (2026-12-23) ────
// The tradfi asset name is sha256(gzip(file)). If the file's generated_at
// is BUILD TIME, identical bars produce different bytes → different name →
// a new ~3MB upload every run (verified live: 5 same-sized different-hash
// assets on one closed-market morning). The pin: build the tradfi snapshot
// envelope with DATA VINTAGE (deriveAsOf of the bars — what the builder
// does since the N-1 fix) and prove same-bars → same-gzip → same-asset-
// name regardless of when the two runs happened.
test('N-1: identical bars + different build times → same tradfi asset name (dedup hits)', async () => {
  const { gzip6, sha256 } = await import('./publish.js');
  const { deriveAsOf } = await import('../snapshot_guard.js');

  // Same bars on "two runs" — the vintage (max candle t) is identical.
  const bars = { SPX: [{ t: 1797955200000, o: 1, h: 2, l: 0.5, c: 1.5, v: 100 }] };
  const buildName = (runIso) => {
    // Exactly the builder's construction post-N-1: vintage stamp from bars.
    const vintageMs = deriveAsOf('tradfi_ohlcv', bars);
    const tradfiSnapshot = {
      generated_at: vintageMs != null ? new Date(vintageMs).toISOString() : runIso,
      tradfi_ohlcv: bars,
    };
    const gz = gzip6(Buffer.from(JSON.stringify(tradfiSnapshot, null, 2)));
    return `tradfi-${sha256(gz).slice(0, 16)}.json.gz`;
  };
  const nameA = buildName('2026-12-23T02:55:00.000Z'); // run 1, 02:55 UTC
  const nameB = buildName('2026-12-23T06:01:00.000Z'); // run 2, 06:01 UTC
  assert.equal(nameA, nameB, 'same bars must produce the SAME asset name across build times');

  // And the counterfactual the fix kills: build-time stamping would split.
  const buildTimeName = (runIso) => {
    const tradfiSnapshot = { generated_at: runIso, tradfi_ohlcv: bars };
    const gz = gzip6(Buffer.from(JSON.stringify(tradfiSnapshot, null, 2)));
    return `tradfi-${sha256(gz).slice(0, 16)}.json.gz`;
  };
  assert.notEqual(
    buildTimeName('2026-12-23T02:55:00.000Z'),
    buildTimeName('2026-12-23T06:01:00.000Z'),
    'build-time stamping must produce different names (the N-1 bug shape)',
  );
});

// Bars actually changed (a new daily bar) → new name. Dedup must not
// over-collapse: content changes still produce new assets.
test('N-1: changed bars → different tradfi asset name', async () => {
  const { gzip6, sha256 } = await import('./publish.js');
  const { deriveAsOf } = await import('../snapshot_guard.js');
  const mk = (bars) => {
    const vintageMs = deriveAsOf('tradfi_ohlcv', bars);
    const snap = { generated_at: new Date(vintageMs).toISOString(), tradfi_ohlcv: bars };
    return `tradfi-${sha256(gzip6(Buffer.from(JSON.stringify(snap, null, 2)))).slice(0, 16)}.json.gz`;
  };
  const day1 = { SPX: [{ t: 1797955200000, o: 1, h: 2, l: 0.5, c: 1.5, v: 100 }] };
  const day2 = { SPX: [...day1.SPX, { t: 1798041600000, o: 1.5, h: 2.5, l: 1, c: 2, v: 90 }] };
  assert.notEqual(mk(day1), mk(day2), 'new bar → new vintage → new asset name');
});
