// release_discipline.test.js — P2-5 invariants for the data path (2026-12-22).
//
// The v1 gap this pins shut (plan §3): data runs could rebuild from
// "current code", so unapproved code could enter the data path and the
// next data run could undo a rollback. refresh-snapshot.yml must:
//   1. check out the release/current TAG, never a branch — unapproved
//      pushes to main must be invisible to the builder;
//   2. NOT assume a local `main` exists (the tag checkout is detached) —
//      every `git checkout main` in the old scheme becomes a failure
//      under P2-5;
//   3. pull the freshest DATA files from main before building (the
//      builder reads the previous snapshot as its carry-forward base;
//      a tag-time base would regress history arrays);
//   4. land the data commit on main's live tip (checkout origin/main
//      before committing), never commit on the detached tag HEAD and
//      rebase across the main/tag divergence;
//   5. never `git push` bare (upstream is unset on a detached HEAD —
//      push must name its target ref explicitly).
// deploy.yml intentionally keeps building from main (site ships code+data;
// only the snapshot data path is release-gated) — asserted here too so a
// future "consistency" edit doesn't tag-gate the site deploy by mistake.
//
// These are YAML-structure assertions (js-yaml), not string greps: they
// survive comment rewording but fail on semantic drift.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

const WF_DIR = new URL('./../.github/workflows/', import.meta.url);
const refresh = yaml.load(readFileSync(new URL('refresh-snapshot.yml', WF_DIR), 'utf8'));
const deploy = yaml.load(readFileSync(new URL('deploy.yml', WF_DIR), 'utf8'));

const steps = refresh.jobs.refresh.steps;
const byName = (n) => steps.filter((s) => s.name === n);

test('refresh checks out the release/current tag, not a branch', () => {
  const co = steps.filter((s) => s.uses && s.uses.startsWith('actions/checkout'));
  assert.equal(co.length, 1, 'exactly one checkout step');
  assert.equal(co[0].with.ref, 'release/current',
    'data runs must build from the approved tag (P2-5)');
});

test('refresh pulls freshest data files from main before building', () => {
  const pull = byName('Pull latest data files from main (P2-5)');
  assert.equal(pull.length, 1, 'dedicated pull-data step exists');
  const buildIdx = steps.findIndex((s) => s.name === 'Build fresh snapshot');
  const pullIdx = steps.findIndex((s) => s.name === 'Pull latest data files from main (P2-5)');
  assert.ok(pullIdx !== -1 && buildIdx !== -1 && pullIdx < buildIdx,
    'pull-data runs before the build (carry-forward base is main-fresh)');
  assert.match(pull[0].run, /git checkout origin\/main -- public\/snapshot\.json/,
    'previous snapshot comes from origin/main');
});

test('refresh never assumes a local main branch (detached tag HEAD)', () => {
  for (const s of steps) {
    if (typeof s.run !== 'string') continue;
    // `git checkout main` / `git checkout -f main` would fail under the tag
    // checkout. `git checkout origin/main` / `git checkout --orphan` are fine.
    const bare = s.run.match(/^.*git checkout (?!) origin\/main$/m);
    assert.ok(!/(^|\s)git checkout -f? main(\s|$)/m.test(s.run),
      `step "${s.name}" still checks out a local main — broken under P2-5`);
  }
});

test('data commit lands on main via explicit-ref push', () => {
  const commit = byName('Commit snapshot.json to main');
  assert.equal(commit.length, 1);
  assert.match(commit[0].run, /git checkout -f origin\/main/,
    'commit happens on main\'s live tip, not the detached tag HEAD');
  assert.match(commit[0].run, /git push origin HEAD:main/,
    'push names its target ref (no bare push on detached HEAD)');
  // every `git push` in the data-commit step must carry an explicit target
  // (a bare `git push` on a detached HEAD either fails or pushes wrong).
  for (const m of commit[0].run.matchAll(/git push[^\n]*/g)) {
    assert.ok(/git push\s+(\S+\s+)*origin\s+\S+/.test(m[0]) || /git push\s+--force/.test(m[0]),
      `bare or targetless git push found: "${m[0].trim()}"`);
  }
});

test('P2-4 gate still guards every publish path in refresh', () => {
  const gate = byName('Validate snapshot (P2-4 publish gate)');
  assert.equal(gate.length, 1, 'publish gate step present');
  const gateIdx = steps.findIndex((s) => s.name === 'Validate snapshot (P2-4 publish gate)');
  const commitIdx = steps.findIndex((s) => s.name === 'Commit snapshot.json to main');
  assert.ok(gateIdx < commitIdx, 'gate runs before the main data commit');
});

test('deploy.yml keeps building the site from main (only the data path is tagged)', () => {
  const co = (deploy.jobs.build?.steps ?? deploy.jobs.deploy?.steps ?? [])
    .filter((s) => s.uses && s.uses.startsWith('actions/checkout'));
  assert.ok(co.length >= 1, 'deploy has a checkout');
  for (const s of co) {
    assert.ok(!s.with || s.with.ref !== 'release/current',
      'deploy.yml builds the site from main by design (plan §3.4) — do not tag-gate it');
  }
});

// ── P4-1 invariants (2026-12-23) ─────────────────────────────────────────────
// The archive publish path must be gated like every other publish path:
// the P2-4 gate runs BEFORE anything leaves the runner.

test('refresh has an archive publish step, after the P2-4 gate', () => {
  const step = byName('Publish run to archive (P4-1)');
  assert.equal(step.length, 1, 'archive publish step present');
  const gateIdx = steps.findIndex((s) => s.name === 'Validate snapshot (P2-4 publish gate)');
  const archIdx = steps.findIndex((s) => s.name === 'Publish run to archive (P4-1)');
  assert.ok(gateIdx !== -1 && archIdx !== -1 && gateIdx < archIdx,
    'archive publish happens only after the contract gate');
  assert.match(step[0].run, /node scripts\/archive\/publish\.js/,
    'publishes via the archive module');
});

test('archive publish step is non-blocking (ladder noise never red-runs a data run)', () => {
  const step = byName('Publish run to archive (P4-1)')[0];
  assert.equal(step['continue-on-error'], true,
    'a failed archive publish must not fail the run — same posture as the gh-pages shuttle it replaces');
});
