// workflow_env.test.js — issue #19 pins (2026-12-23).
//
// Run #2129 (scheduled deploy) died because scripts/archive/fetch.js
// listed releases UNAUTHENTICATED: store.js only attaches GITHUB_TOKEN
// when it is in the step env, and neither the deploy fetch step, the
// deploy build step, nor the refresh build step passed one. Shared
// runner IPs are chronically 403-rate-limited (60/h unauth); the fetch
// failed in 150ms, no locally-built shard exists on non-push runs, and
// the P2-4 gate ENOENT'd. These tests pin the three wirings + the
// fail-closed fetch step so the class cannot regress silently.
//
// Style: YAML-structure assertions (js-yaml), same as
// release_discipline.test.js — survives comment rewording, fails on
// semantic drift. The fetch step's run script is asserted on its
// semantic content (three-way fallback + exit 1), the only place a
// fail-closed contract can live.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import yaml from 'js-yaml';

const WF_DIR = new URL('./../.github/workflows/', import.meta.url);
const deploy = yaml.load(readFileSync(new URL('deploy.yml', WF_DIR), 'utf8'));
const refresh = yaml.load(readFileSync(new URL('refresh-snapshot.yml', WF_DIR), 'utf8'));

const deploySteps = deploy.jobs.build.steps;
const byName = (n) => deploySteps.filter((s) => s.name === n);
const refreshSteps = refresh.jobs.refresh.steps;
const refreshByName = (n) => refreshSteps.filter((s) => s.name === n);

test('deploy: archive fetch step passes GITHUB_TOKEN (issue #19)', () => {
  const [fetch] = byName('Fetch snapshot.tradfi.json (from archive, P4-1)');
  assert.ok(fetch, 'fetch step exists');
  assert.equal(fetch.env && fetch.env.GITHUB_TOKEN, '${{ secrets.GITHUB_TOKEN }}',
    'fetch step must authenticate the releases LIST call');
});

test('deploy: archive fetch step is fail-closed on non-push runs (issue #19)', () => {
  const [fetch] = byName('Fetch snapshot.tradfi.json (from archive, P4-1)');
  const script = fetch.run;
  assert.match(script, /if node scripts\/archive\/fetch\.js/, 'archive fetch first');
  assert.match(script, /elif.*-s public\/snapshot\.tradfi\.json.*push/, 'local shard allowed only on push runs');
  assert.match(script, /exit 1/, 'refuses (exit 1) when archive unusable and no local shard');
  // the refusal must be reachable on schedule/dispatch runs, not just push
  assert.match(script, /\$\{\{ github\.event_name \}\}/, 'branches on event name');
});

test('deploy: build step passes GITHUB_TOKEN (builder archive fallback, issue #19 class)', () => {
  const [build] = byName('Build FRED snapshot');
  assert.ok(build, 'build step exists');
  assert.equal(build.env && build.env.GITHUB_TOKEN, '${{ secrets.GITHUB_TOKEN }}',
    'builder archive-fallback import must be able to authenticate');
});

test('refresh: build step passes GITHUB_TOKEN (builder archive fallback, issue #19 class)', () => {
  const [build] = refreshByName('Build fresh snapshot');
  assert.ok(build, 'refresh build step exists');
  assert.equal(build.env && build.env.GITHUB_TOKEN, '${{ secrets.GITHUB_TOKEN }}',
    'builder archive-fallback import must be able to authenticate');
});

test('deploy: P2-4 gate comment no longer claims tradfi-missing degrades to a warning', () => {
  const [gate] = byName('Validate snapshot (P2-4 publish gate)');
  assert.ok(gate, 'validate step exists');
  assert.doesNotMatch(gate.run, /--allow-missing-tradfi/,
    'the escape hatch must never appear in CI');
});

// ═══ R2 (2026-12-24): data-triggered deploys must ship the newest GREEN code ═══
// The "Require green CI" gate only guarded push runs. Scheduled and
// dispatched runs check out main HEAD — code that FAILED CI shipped to
// production at the next data refresh. The fix: non-push deploys resolve
// the newest successful ci.yml run on main, check out THAT SHA (detached),
// and overlay the live data files from main. If no green CI exists, fail.
test('deploy: non-push runs resolve the newest green CI SHA (R2)', () => {
  const [resolve] = byName('Resolve newest green CI SHA (schedule/dispatch, R2)');
  assert.ok(resolve, 'resolve step exists');
  assert.equal(resolve.if, "github.event_name != 'push'",
    'resolve runs only on schedule/dispatch');
  // writes GREEN_SHA to the step output for the checkout step to consume
  assert.match(resolve.with?.script || '', /conclusion.*success|success.*conclusion/,
    'selects a successful ci.yml run');
  assert.match(resolve.with?.script || '', /workflow_id: 'ci\.yml'/,
    'queries ci.yml runs specifically');
});

test('deploy: non-push checkouts pin the green SHA, not main HEAD (R2)', () => {
  const [checkout] = byName('Checkout');
  assert.ok(checkout, 'checkout step exists');
  const ref = checkout.with && checkout.with.ref;
  assert.ok(
    ref === '${{ steps.green_sha.outputs.GREEN_SHA }}' ||
    (typeof ref === 'string' && ref.includes('GREEN_SHA')),
    `checkout ref must be the resolved GREEN_SHA on non-push runs, got: ${ref}`,
  );
});

test('deploy: non-push runs overlay live data from main (R2)', () => {
  const [overlay] = byName('Overlay live data files from main (R2)');
  assert.ok(overlay, 'overlay step exists');
  assert.equal(overlay.if, "github.event_name != 'push'",
    'overlay runs only on schedule/dispatch');
  // snapshot.json + status.json come from origin/main; tradfi comes from
  // the archive (its fetch step already runs) — assert the two data files
  assert.match(overlay.run, /public\/snapshot\.json/, 'overlays snapshot.json');
  assert.match(overlay.run, /public\/status\.json/, 'overlays status.json');
  assert.match(overlay.run, /origin\/main/, 'sources them from origin/main');
});

test('deploy: green-SHA resolution fails closed when no green CI exists (R2)', () => {
  const [resolve] = byName('Resolve newest green CI SHA (schedule/dispatch, R2)');
  assert.match(resolve.with?.script || '', /setFailed|core\.setFailed/,
    'no green ci.yml run on main → hard failure, never deploy untested code');
});

test('deploy: push gate unchanged (R2 — do not break the existing gate)', () => {
  const [gate] = byName('Require green CI for this SHA (push runs only)');
  assert.ok(gate, 'push gate step still exists');
  assert.equal(gate.if, "github.event_name == 'push'", 'push gate still push-only');
});

// ═══ R6 (2026-12-24): a failed archive publish must not be silent ═══
// The publish step (id: archive_publish) has continue-on-error: true —
// correct (an archive hiccup must not red-run a data run) — but NOTHING
// read its outcome: Releases is the ONLY TradFi store, so a failing
// publish meant the site redeploys older tradfi data while the run stays
// green. The fix: a dedicated alert job that opens/updates ONE
// deduplicated issue on failure and closes it on the next success.
test('refresh: archive publish failure opens a deduplicated issue (R6)', () => {
  assert.ok(refresh.jobs['alert-archive-publish'], 'alert-archive-publish job exists');
  const job = refresh.jobs['alert-archive-publish'];
  assert.equal(job.needs, 'refresh', 'runs after the refresh job');
  assert.match(job.if || '', /always\(\)/, 'runs on always() so it sees failures');
  assert.match(job.if || '', /archive_publish_outcome == 'failure'/, 'fires on the publish step outcome (via the job output)');
  assert.ok(job.permissions && job.permissions.issues === 'write', 'issues: write');
});

test('refresh: archive publish alert dedups by label and comments on recurrence (R6)', () => {
  const steps = refresh.jobs['alert-archive-publish'].steps || [];
  const script = steps.map(s => (s.with && s.with.script) || '').join('\n');
  assert.match(script, /listForRepo[\s\S]*?state: 'open'/, 'looks for an existing OPEN issue');
  assert.match(script, /createComment/, 'comments on recurrence instead of opening a new issue');
  assert.match(script, /archive-publish-failure/, 'label name pinned');
});

test('refresh: archive publish alert CLOSES the issue on recovery (R6)', () => {
  const steps = refresh.jobs['alert-archive-publish'].steps || [];
  const script = steps.map(s => (s.with && s.with.script) || '').join('\n');
  assert.match(script, /update[\s\S]*?state: 'closed'|state: 'closed'[\s\S]*?update/, 'closes the open issue when publish succeeds again');
});

test('refresh: publish outcome is exported as a job output (R6 wiring)', () => {
  assert.equal(
    refresh.jobs.refresh.outputs && refresh.jobs.refresh.outputs.archive_publish_outcome,
    "${{ steps.archive_publish_outcome.outputs.outcome }}",
    'refresh job exports the outcome for the alert job',
  );
  const [capture] = refreshByName('Record archive publish outcome (R6)');
  assert.ok(capture, 'outcome capture step exists');
  assert.equal(capture.if, 'always()', 'captures even when the publish step failed');
});
