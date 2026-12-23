/**
 * build_snapshot.smoke.test.js — main() reference-integrity smoke (2026-12-23).
 *
 * Deploy #2137 failed with `ReferenceError: cmc_trending is not defined`
 * INSIDE main() — the entire 339-test suite was green because nothing
 * executes the builder's main() body (it needs live API keys + network).
 * A full mock-build harness is the real fix and is deferred (§2a); this
 * smoke is the cheap floor: the builder module must PARSE (import), and
 * every identifier main() references from its own scope must resolve at
 * module level where statically checkable. The #2137 class (object
 * shorthand referencing a non-existent variable) is caught by
 * `node --check` only at parse time — but `import` + a syntax-walk of the
 * AST for shorthand properties whose names have no matching binding IS
 * statically checkable, so that's what this does.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('smoke: build_snapshot.js parses and its shorthand object keys have bindings', async () => {
  const src = readFileSync(`${ROOT}scripts/build_snapshot.js`, 'utf8');
  // Every shorthand property `foo,` inside an object literal must have a
  // variable `foo` in scope somewhere in the file (const/let/var/function
  // decl or param). Crude but effective for this file's single-scope style.
  const declared = new Set();
  for (const m of src.matchAll(/\b(?:const|let|var|function)\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
  // Destructured bindings: const { values: guarded, sectionStatus } = ...
  // (each binding name, both plain and renamed). Also function params —
  // crude over-approximation is FINE here: the check's job is catching
  // references with NO binding anywhere, and over-collecting only weakens
  // it slightly while keeping the #2137 class caught.
  for (const m of src.matchAll(/\{\s*([\w$:\s,]+)\s*\}\s*=\s/g)) {
    for (const part of m[1].split(',')) {
      const name = part.split(':').pop().trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) declared.add(name);
    }
  }
  for (const m of src.matchAll(/^\s{4,}([A-Za-z_$][\w$]*),\s*$/gm)) {
    const name = m[1];
    // STRICT: a bare `name,` shorthand must ALWAYS have a binding. No
    // skip-list, no `name:`-somewhere escape hatch — a KEY somewhere in
    // the file does not create a BINDING, and the escape hatch is exactly
    // what let the #2137 class (`cmc_trending,` in the guard call, while
    // `cmc_trending: 'dormant'` existed 10 lines above) slip through the
    // first draft of this very test. Verified: fixed builder → clean;
    // broken variant → both occurrences flagged.
    assert.ok(
      declared.has(name),
      `Shorthand property '${name}' has no variable binding — ReferenceError inside main() at runtime (deploy #2137 class). Use an explicit key: value pair.`,
    );
  }
  // And the module must import cleanly (top-level reference errors).
  await import('../scripts/build_snapshot.js').then(() => {}, (e) => {
    // importing build_snapshot.js runs main() if it detects CLI execution —
    // it checks process.argv, so under the test runner it should NOT run.
    // A failure here is a real top-level breakage.
    throw e;
  });
});
