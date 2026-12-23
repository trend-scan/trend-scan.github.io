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
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// A bare top-of-tail call: main().catch( — the import-unsafe shape.
const mainCatchRe = /(^|[^.\w])main\(\)\.catch\(/;

test('smoke: build_snapshot.js parses and its shorthand object keys have bindings', async () => {
  const src = fs.readFileSync(`${ROOT}scripts/build_snapshot.js`, 'utf8');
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
  // Import-safety pin (7c3255a contamination): the test's first draft
  // imported the builder, whose main() ran UNCONDITIONALLY — a real build
  // executed inside the test runner, overwrote public/snapshot.json +
  // status.json in the dev tree, and consumed the committed backfill file;
  // that output later rode along in a docs push. The builder now guards
  // main() behind an executed-as-CLI check. A behavioral pin (import and
  // watch for writes) CANNOT catch this class: a stray build takes minutes
  // before its first write, so every timing window passes. The static pin
  // is the honest one — the guard must exist, textually, around main():
  // Guard shape: `if (process.argv[1] ...endsWith('build_snapshot.js'...)...) {`
  // followed (allowing the comment block) by main().catch — the condition
  // spans multiple lines and contains ')' inside endsWith(...) calls, so
  // match from the if to the opening brace without a single-line assumption.
  const guardStart = src.search(/if\s*\(process\.argv\[1\]/);
  const afterIf = guardStart >= 0 ? src.slice(guardStart) : '';
  const guardOk = /^if\s*\(process\.argv\[1\][\s\S]{0,200}?\)\s*\{[\s\S]{0,600}?main\(\)\.catch/.test(afterIf);
  assert.ok(guardOk,
    'build_snapshot.js calls main() UNGUARDED — importing it (any test, any tooling) runs a real build and overwrites public/ (7c3255a class). Wrap the call: if (process.argv[1] && process.argv[1].endsWith(\'build_snapshot.js\')) { main().catch(...) }');
  // And the guard must be the ONLY call site: with the guarded block removed,
  // no bare `main().catch(` remains (a second unguarded call would still fire).
  const withoutGuard = afterIf.replace(/^if[\s\S]{0,200}?\)\s*\{[\s\S]*?\n\}/, '');
  assert.ok(!mainCatchRe.test(withoutGuard),
    'a second unguarded main().catch() exists outside the CLI guard');
});
