#!/usr/bin/env node
/**
 * validate_snapshot.js — pre-publish contract gate (P2-4, 2026-12-21).
 *
 * The P0-2 guard FLAGS a bad snapshot (envelope + status.json); this gate
 * REFUSES to publish one. It runs in CI between `build_snapshot.js` and
 * the commit/push/deploy steps (refresh-snapshot.yml + deploy.yml) so a
 * contract violation fails the run BEFORE anything reaches main, the archive,
 * or the live site — the rebuild plan's §5.2 "validate before publish" rule.
 *
 * What it checks (rebuild plan §5.2 / P1-1 data contract, enforced at the
 * gate rather than only in unit tests):
 *
 *   E1 shape        every LEGACY_KEYS top-level key present (invariant I-1)
 *                   no undeclared keys beyond the known envelope keys
 *   E2 envelope     schema_version === SCHEMA_VERSION; sections entries
 *                   carry a known status; series_status values known
 *   E3 honesty      the envelope must not lie about the data: a section/
 *                   series that IS empty may not be claimed 'ok', and one
 *                   claimed 'empty-upstream' may not secretly hold data.
 *                   An honestly-flagged empty critical section PASSES the
 *                   gate — empty-upstream is a valid contract state (the
 *                   P0-2 fix is the FLAG, not the refusal); paging on
 *                   critical emptiness belongs to the health check
 *                   (P0-3), which opens the issue, not to this gate.
 *   E4 freshness    generated_at parses and is recent (default 6h — the
 *                   refresh cadence is 2-6h; a stale stamp means the build
 *                   wrote no snapshot at all or wrote a future-dated one)
 *   E5 sanity       snapshot.json ≥ 50 KB (a ~1.4 MB file that collapses to
 *                   tens of KB means sections were dropped), ≤ 8 MB guard
 *                   against a runaway envelope (the P0-2 leak regression);
 *                   status.json agrees with the snapshot's envelope
 *
 * Exit codes: 0 = publish-safe, 1 = violation (fail the run), 2 = usage
 * error (file missing/unparseable — also fail the run, but with a distinct
 * message so a missing build output isn't misread as a contract violation).
 *
 * Usage:
 *   node scripts/validate_snapshot.js <snapshot.json> [status.json] [snapshot.tradfi.json] [--max-age-hours N] [--allow-missing-tradfi]
 *
 * snapshot.tradfi.json is REQUIRED by default (review 2026-12-22: the gate
 * must FAIL, not warn, when it is missing). tradfi_ohlcv is a CRITICAL
 * section that lives in this separate file, not in the small snapshot, so
 * a gate run without it cannot verify a critical section — an unverifiable
 * publish is not publishable. When the third arg is absent the gate
 * auto-discovers snapshot.tradfi.json next to the snapshot; if none is
 * found it REFUSES (E3). CI always passes it explicitly: refresh runs build
 * it, deploy runs get it from the archive fetch or the push-time build.
 * The one escape is --allow-missing-tradfi, which downgrades the refusal
 * to a warning for inspection-only local runs — it must never appear in a
 * CI workflow.
 */

import fs from 'fs';
import path from 'path';
import process from 'process';

// ── Policy imports: single source of truth ──────────────────────────────────
// LEGACY_KEYS/ENVELOPE_KEYS from the contract test (the frozen shape the
// live site ships); SCHEMA_VERSION/FRED_CRITICAL from the guard policy
// (CRITICAL_SECTIONS is intentionally NOT imported: after the honesty
// redesign, E3 checks every section's declared status against its actual
// value — criticality only decides PAGING, which is the health check's
// job, not this gate's). The validator must never grow its own private
// copy — drift between the gate and the tests is exactly the bug class
// this gate exists to kill.
import {
  LEGACY_KEYS,
  ENVELOPE_KEYS,
  FRED_CRITICAL,
} from './snapshot_contract.test.js';
import {
  SCHEMA_VERSION,
} from './snapshot_guard.js';

// N-3 (2026-12-23): 'dormant' = the fetch is dead by design (CMC free-tier
// 403); the key ships null for the frozen contract and the envelope says
// so. Distinct from empty-upstream (fetch attempted, upstream returned
// nothing): dormant sections are not outages and must not page.
const VALID_SECTION_STATUSES = new Set(['ok', 'stale-carried', 'empty-upstream', 'degraded', 'dormant']);

// ── Result collection ───────────────────────────────────────────────────────

class Report {
  constructor() {
    this.violations = []; // publish-stopping
    this.warnings = [];   // logged, not fatal
  }
  violation(code, msg) {
    this.violations.push(`${code}: ${msg}`);
  }
  warn(code, msg) {
    this.warnings.push(`${code}: ${msg}`);
  }
}

function parseArgs(argv) {
  const rest = [];
  let maxAgeHours = 6;
  let allowMissingTradfi = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--max-age-hours') {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v) || v <= 0) {
        console.error('validate_snapshot: --max-age-hours needs a positive number');
        process.exit(2);
      }
      maxAgeHours = v;
    } else if (argv[i] === '--allow-missing-tradfi') {
      // Inspection-only escape hatch: downgrades the missing-tradfi refusal
      // to a warning. For local diagnosis, NEVER for CI (a CRITICAL section
      // unverifiable is not publishable).
      allowMissingTradfi = true;
    } else {
      rest.push(argv[i]);
    }
    // unknown flags are tolerated for forward-compat but flagged
  }
  return { files: rest, maxAgeHours, allowMissingTradfi };
}// ── The checks ──────────────────────────────────────────────────────────────

/**
 * @returns {object} parsed snapshot (fail-closed exit on any problem)
 */
function loadJson(p, what) {
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    console.error(`✗ ${what}: cannot read ${p} — ${e.message}`);
    console.error('  (Was the build step run before this gate? Publish refused.)');
    process.exit(2);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    console.error(`✗ ${what}: ${p} is not valid JSON — ${e.message}`);
    process.exit(2);
  }
}

function checkShape(snap, rep) {
  const keys = Object.keys(snap);
  const missing = LEGACY_KEYS.filter(k => !keys.includes(k));
  if (missing.length > 0) {
    rep.violation('E1', `legacy key(s) missing: ${missing.join(', ')} — invariant I-1 (frozen contract)`);
  }
  const extras = keys.filter(k => !LEGACY_KEYS.includes(k) && !ENVELOPE_KEYS.includes(k));
  if (extras.length > 0) {
    rep.violation('E1', `undeclared top-level key(s): ${extras.join(', ')} — additive means declared-envelope-only`);
  }
}

function checkEnvelope(snap, rep) {
  if (snap.schema_version !== SCHEMA_VERSION) {
    rep.violation('E2', `schema_version ${JSON.stringify(snap.schema_version)} !== ${SCHEMA_VERSION}`);
  }
  const sections = snap.sections;
  if (sections == null) {
    rep.violation('E2', 'sections envelope missing — every snapshot needs the P0-2 envelope (even when all-ok: {})');
    return;
  }
  if (typeof sections !== 'object' || Array.isArray(sections)) {
    rep.violation('E2', 'sections envelope must be an object');
    return;
  }
  for (const [name, st] of Object.entries(sections)) {
    if (st == null || typeof st !== 'object') {
      rep.violation('E2', `sections.${name}: entry must be an object`);
      continue;
    }
    if (!VALID_SECTION_STATUSES.has(st.status)) {
      rep.violation('E2', `sections.${name}: unknown status ${JSON.stringify(st.status)}`);
    }
    // P5 sections_meta (plan §4): as_of (newest observation in the section's
    // data) and source (upstream identifier) are additive metadata. Strict
    // typing: as_of must be a parseable ISO string (fabricated stamps are the
    // failure mode the E4 freshness work will build on), source a nonempty
    // string. Unknown extra fields are refused — the envelope is a contract,
    // not a dumping ground; new fields go through a schema_version bump.
    if (st.as_of != null) {
      const t = Date.parse(st.as_of);
      if (typeof st.as_of !== 'string' || !Number.isFinite(t)) {
        rep.violation('E2', `sections.${name}: as_of must be an ISO-8601 string (got ${JSON.stringify(st.as_of).slice(0, 60)})`);
      } else if (t > Date.now() + 5 * 60 * 1000) {
        rep.violation('E2', `sections.${name}: as_of is in the future — fabricated stamp (like E4's future check, per section)`);
      }
    }
    if (st.source != null && (typeof st.source !== 'string' || st.source.length === 0)) {
      rep.violation('E2', `sections.${name}: source must be a nonempty string`);
    }
    const KNOWN_ENTRY_FIELDS = new Set(['status', 'label', 'detail', 'series_status', 'as_of', 'source']);
    for (const f of Object.keys(st)) {
      if (!KNOWN_ENTRY_FIELDS.has(f)) {
        rep.violation('E2', `sections.${name}: unknown envelope field ${JSON.stringify(f)} — additive contract; bump SCHEMA_VERSION for new fields`);
      }
    }
    // Envelope carries METADATA ONLY — a .value key means the P0-2 leak
    // regression is back (it nearly doubled the file on its first outing).
    if ('value' in st) {
      rep.violation('E2', `sections.${name}: envelope carries a .value — the metadata-only rule (INCIDENTS.md leak regression) forbids this`);
    }
    if (st.series_status != null) {
      if (typeof st.series_status !== 'object' || Array.isArray(st.series_status)) {
        rep.violation('E2', `sections.${name}: series_status must be an object`);
      } else {
        for (const [id, s] of Object.entries(st.series_status)) {
          if (!VALID_SECTION_STATUSES.has(s)) {
            rep.violation('E2', `sections.${name}.series_status.${id}: unknown status ${JSON.stringify(s)}`);
          }
        }
      }
    }
  }
}

function isEmptyValue(v) {
  return v == null || (Array.isArray(v) && v.length === 0) ||
    (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
}

function emptyFREDIds(snap) {
  const fred = snap.fred;
  if (fred == null || typeof fred !== 'object') return null; // E1 catches the missing key
  return FRED_CRITICAL.filter(id => !Array.isArray(fred[id]) || fred[id].length === 0);
}

// Sections that are intentionally empty/null by design and therefore
// exempt from the E3 honesty check (their emptiness is documented, not a
// data gap — docs/INCIDENTS.md I-1 table). Keep in sync with that table.
const INTENTIONALLY_EMPTY = new Set([
  'cboe_pc', // CBOE deprecated the P/C CSVs Oct 2019; hardcoded null, panel auto-hides
]);

/**
 * E3 — envelope honesty. The gate's job is to refuse a snapshot whose
 * envelope LIES, not one whose upstreams are down:
 *   - a section that is actually empty must not be claimed 'ok'
 *   - a section claimed empty-upstream/stale-carried/degraded that secretly
 *     holds fresh-shaped data is suspect in the other direction (build bug)
 *   - fred is checked per CRITICAL series (the regime engine's inputs) —
 *     but an honestly-flagged empty (series_status says empty-upstream or
 *     stale-carried-with-nothing... i.e. empty-upstream) is a PASS: the
 *     P0-2 contract ships flagged empties; the health check (P0-3) pages
 *     on them. Refusing here would turn every chronic-outage (CBOE 403s,
 *     the live vix_realtime state today) into a red pipeline — a far worse
 *     failure mode than the flagged empty it tried to prevent.
 */
function checkCritical(snap, tradfiSnap, rep, allowMissingTradfi) {
  // FRED per-series honesty: a CRITICAL series that is empty must be
  // declared non-ok in fred.series_status; one that is populated must not
  // be declared empty-upstream.
  const fredStatus = snap.sections?.fred?.series_status || {};
  const emptyIds = emptyFREDIds(snap);
  if (emptyIds != null) {
    for (const id of emptyIds) {
      const declared = fredStatus[id];
      if (declared == null || declared === 'ok') {
        rep.violation('E3', `fred.${id}: empty in the data but not flagged in sections.fred.series_status — envelope LIES (the P0-2 silent-empty class is back)`);
      }
    }
    for (const [id, s] of Object.entries(fredStatus)) {
      if (s === 'empty-upstream' && !emptyIds.includes(id)) {
        rep.violation('E3', `fred.${id}: declared empty-upstream but the series has data — misflagged`);
      }
    }
  }

  // Whole-section honesty: every section listed in the envelope gets its
  // declared status cross-checked against the actual value. Sections NOT
  // listed are 'ok' by the envelope's convention (only non-ok are listed),
  // so an unlisted-but-empty section is the silent-empty lie.
  const declared = snap.sections || {};
  for (const name of Object.keys(snap)) {
    if (name === 'generated_at' || name === 'schema_version' || name === 'sections') continue;
    if (INTENTIONALLY_EMPTY.has(name)) continue; // documented dormant, not a lie
    const st = declared[name];
    const declaredOk = st == null || st.status === 'ok';
    const v = snap[name];
    if (v === undefined) continue; // not a section this gate knows (E1 covers key shape)
    const empty = isEmptyValue(v);
    if (empty && declaredOk) {
      rep.violation('E3', `${name}: empty in the data but declared ok/absent in the envelope — silent empty (invariant 1 of docs/INCIDENTS.md)`);
    }
    if (!empty && st?.status === 'empty-upstream') {
      rep.violation('E3', `${name}: declared empty-upstream but holds data — misflagged`);
    }
  }

  // tradfi_ohlcv is a special case twice over: it is a CRITICAL section but
  // lives in the separate snapshot.tradfi.json (NOT a legacy key of the small
  // snapshot), so the per-key loop above never visits it. When a tradfi file
  // is given, check it here with the same honesty rule: an empty tradfi_ohlcv
  // declared ok (or absent from the envelope) is the silent-empty lie; an
  // honestly-flagged empty passes (paging is the health check's job).
  //
  // Review 2026-12-22: a MISSING tradfi file is a refusal, not a warning —
  // the gate cannot verify a CRITICAL section it was not given, and an
  // unverifiable publish is not publishable (fail-closed). Only the explicit
  // --allow-missing-tradfi flag (inspection-only, never in CI) downgrades
  // this to a warning.
  if (tradfiSnap != null) {
    const st = declared.tradfi_ohlcv;
    const declaredOk = st == null || st.status === 'ok';
    const empty = isEmptyValue(tradfiSnap.tradfi_ohlcv);
    if (empty && declaredOk) {
      rep.violation('E3', `tradfi_ohlcv: empty in snapshot.tradfi.json but declared ok/absent in the envelope — silent empty`);
    }
    if (!empty && st?.status === 'empty-upstream') {
      rep.violation('E3', `tradfi_ohlcv: declared empty-upstream but snapshot.tradfi.json holds data — misflagged`);
    }
  } else if (allowMissingTradfi) {
    rep.warn('E3', 'tradfi_ohlcv not checked — no snapshot.tradfi.json given (--allow-missing-tradfi: inspection only, never publish)');
  } else {
    rep.violation('E3', 'tradfi_ohlcv NOT VERIFIED — snapshot.tradfi.json missing and no --allow-missing-tradfi: a CRITICAL section the gate cannot see is a publish refusal, not a warning (fail-closed)');
  }

  // Envelope may not list sections that do not exist in the snapshot at all.
  for (const name of Object.keys(declared)) {
    if (!(name in snap) && !(name === 'tradfi_ohlcv' && tradfiSnap != null)) {
      rep.violation('E3', `sections.${name}: envelope lists a section that does not exist in the snapshot`);
    }
  }
}

function checkFreshness(snap, maxAgeHours, rep) {
  const t = snap.generated_at ? new Date(snap.generated_at).getTime() : NaN;
  if (!Number.isFinite(t)) {
    rep.violation('E4', 'generated_at missing/unparseable');
    return;
  }
  const ageH = (Date.now() - t) / 3.6e6;
  if (ageH > maxAgeHours) {
    rep.violation('E4', `generated_at ${round1(ageH)}h old (cap ${maxAgeHours}h) — refusing to (re)publish stale data as fresh`);
  }
  if (ageH < -1) {
    rep.violation('E4', `generated_at is ${round1(-ageH)}h in the future — clock skew or a fabricated stamp`);
  }
}

function checkSanity(snapPath, statusPath, snap, rep) {
  const bytes = fs.statSync(snapPath).size;
  if (bytes < 50 * 1024) {
    rep.violation('E5', `snapshot.json is only ${bytes} bytes (< 50 KB) — sections were dropped`);
  }
  if (bytes > 8 * 1024 * 1024) {
    rep.violation('E5', `snapshot.json is ${(bytes / 1e6).toFixed(1)} MB (> 8 MB) — runaway payload (envelope leak class)`);
  }
  if (statusPath == null) return;
  // status.json is written from the same sectionStatus map — the two must
  // agree on which sections are flagged. A disagreement means the build
  // wrote them from different states (or one write failed silently).
  let status;
  try {
    status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
  } catch {
    rep.violation('E5', 'status.json missing/unparseable alongside snapshot.json');
    return;
  }
  // R7 (2026-12-24): the envelope lists EVERY section (ok included, with
  // as_of/source) — the flagged set is now the non-ok SUBSET, not all keys.
  const snapFlagged = Object.entries(snap.sections || {})
    .filter(([, st]) => st && st.status !== 'ok')
    .map(([name]) => name)
    .sort();
  const statusFlagged = (status.flagged_sections || []).sort();
  if (JSON.stringify(snapFlagged) !== JSON.stringify(statusFlagged)) {
    rep.violation('E5', `snapshot envelope flags [${snapFlagged.join(', ')}] but status.json flags [${statusFlagged.join(', ')}] — they must agree`);
  }
  if (status.schema_version !== SCHEMA_VERSION) {
    rep.violation('E5', `status.json schema_version ${JSON.stringify(status.schema_version)} !== ${SCHEMA_VERSION}`);
  }
}

function round1(x) {
  return Math.round(x * 10) / 10;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

function main() {
  const { files, maxAgeHours, allowMissingTradfi } = parseArgs(process.argv.slice(2));
  if (files.length < 1 || files.length > 3) {
    console.error('usage: node scripts/validate_snapshot.js <snapshot.json> [status.json] [snapshot.tradfi.json] [--max-age-hours N] [--allow-missing-tradfi]');
    process.exit(2);
  }
  const [snapPath, statusPath, tradfiPathArg] = files;

  // Auto-discovery (review 2026-12-22): the tradfi file is part of the
  // contract set; when the caller doesn't name it, look next to the
  // snapshot before refusing.
  let tradfiPath = tradfiPathArg;
  if (tradfiPath == null) {
    const guess = path.join(path.dirname(snapPath), 'snapshot.tradfi.json');
    if (fs.existsSync(guess)) tradfiPath = guess;
  }

  console.log(`validate_snapshot: ${path.relative(process.cwd(), snapPath)}${statusPath ? ` + ${path.relative(process.cwd(), statusPath)}` : ''}${tradfiPath ? ` + ${path.relative(process.cwd(), tradfiPath)}` : ''} (max age ${maxAgeHours}h)`);
  const snap = loadJson(snapPath, 'snapshot');
  // The tradfi companion is REQUIRED unless --allow-missing-tradfi is set:
  // a PRESENT-but-unparseable file is exit 2 (fail-closed), an absent one
  // is an E3 violation (the gate cannot see a CRITICAL section).
  const tradfiSnap = tradfiPath ? loadJson(tradfiPath, 'snapshot.tradfi') : null;
  const rep = new Report();

  checkShape(snap, rep);
  checkEnvelope(snap, rep);
  checkCritical(snap, tradfiSnap, rep, allowMissingTradfi);
  checkFreshness(snap, maxAgeHours, rep);
  try {
    checkSanity(snapPath, statusPath, snap, rep);
  } catch (e) {
    rep.violation('E5', `sanity check failed to run: ${e.message}`);
  }

  if (rep.warnings.length > 0) {
    for (const w of rep.warnings) console.log(`  ⚠ ${w}`);
  }
  if (rep.violations.length > 0) {
    for (const v of rep.violations) console.log(`  ✗ ${v}`);
    console.log(`\nvalidate_snapshot: ${rep.violations.length} violation(s) — PUBLISH REFUSED (P2-4 gate)`);
    process.exit(1);
  }
  console.log(`  ✓ contract holds: ${LEGACY_KEYS.length} legacy keys, envelope v${SCHEMA_VERSION}, ${Object.keys(snap.sections || {}).length} flagged section(s), ${round1((Date.now() - new Date(snap.generated_at).getTime()) / 3.6e6)}h old`);
  console.log('validate_snapshot: publish-safe');
  process.exit(0);
}

main();
