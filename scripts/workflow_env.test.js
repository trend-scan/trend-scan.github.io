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
