// Node ESM hooks for running Vite-style (extensionless relative import) source
// files under plain Node — used by `npm test` via `--import`.
//
// Vite resolves './boardEngine' → './boardEngine.js' at build/dev time; Node's
// ESM resolver does not. This hook retries a failed extensionless RELATIVE
// import with '.js' appended. Absolute/bare specifiers (node:*, npm packages,
// '@/' aliases) are passed through untouched — the hook only ever fires when
// default resolution has already failed, so it is a no-op for code that
// already uses explicit extensions.
//
// P6 TS port: with type-stripped .ts sources in tree, a missing './x' can
// mean './x.ts' (ported) instead of './x.js'. Try .ts FIRST (the port only
// ever ADDS .ts files; a leaf flipped to .ts still has its .js importers
// rewritten in the same commit, so both extensions never live together),
// then .js. A '.js' specifier whose target was ported is rewritten to '.ts'
// by the importers themselves in the same commit — Node does not do this
// rewrite natively (verified Node 24.23: no --experimental-rewrite-import-
// extensions; ERR_MODULE_NOT_FOUND), while Vite/esbuild DOES resolve .js
// specifiers to .ts sources. Node is the binding constraint.

export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (e) {
    if (e.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.js') && !specifier.endsWith('.ts')) {
      // extensionless relative: prefer the ported .ts sibling, fall back to .js
      try {
        return await next(specifier + '.ts', context);
      } catch {
        return next(specifier + '.js', context);
      }
    }
    if (e.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && specifier.endsWith('.js')) {
      // './x.js' or '../x.js' missing → maybe the target was ported to '.ts'
      // (same-commit rewrite means this should be rare; belt-and-braces).
      try {
        return await next(specifier.slice(0, -3) + '.ts', context);
      } catch {
        throw e;
      }
    }
    throw e;
  }
}
