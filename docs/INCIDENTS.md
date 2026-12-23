# Incident & Data-Gap Log

Chronological record of data-quality incidents, their root causes, and the
fixes that came out of them. New entries go at the BOTTOM (append-only log).
The rebuild plan (2026-12-21, §10) calls for migrating workflow-YAML comment
archaeology here over time; P0 starts that process with the entries below.

The two rules this file exists to enforce:

1. **No silent empty section ever ships.** Every empty or carried section
   must be flagged — in build logs (`[guard]` lines), the snapshot envelope
   (`sections`), and `public/status.json`. See `scripts/snapshot_guard.js`.
2. **Age caps must read a timestamp that exists.** See I-2 below for what
   happens when a cap reads a phantom field.

---

## I-1 · Silent empty sections (the F-1 class) — fixed by P0-2, 2026-12-21

**Class, not incident:** any upstream fetch failure that leaves a snapshot
section empty without a carry, a flag, or an alert. Live specimens observed
on 2026-12-21 (the rebuild plan's baseline-audit day):

| Section | Evidence (2026-12-21) | Pre-P0 behavior |
|---|---|---|
| `fred.WALCL` | refresh run #1687 (14:02 UTC): `✗ FRED WALCL: HTTP 502 Bad Gateway` → live snapshot ships `"WALCL": []` | Fallback was all-or-nothing across all 11 FRED series: 10 populated series masked the 1 empty one, and only a *total* FRED failure would trigger the old carry. **Per-series failure shipped silent `[]`.** |
| `vix_realtime` | CBOE delayed-quotes endpoint returns `HTTP 403` from CI runners (chronic) | No fallback of any kind — live snapshot ships `null` indefinitely. FreshnessBanner can't help: the snapshot *looks* fresh. |
| `cboe_pc` | Dormant by design (CBOE deprecated the P/C CSVs Oct 2019); hardcoded `null` in build_snapshot.js | Intentional. EnvironmentPanel auto-hides. Not a data gap — listed here to preempt "why is this null?" questions. |
| `fear_greed` / `ken_french` | No failure observed on 2026-12-21, but no fallback existed either | Would have shipped `[]` silently on any upstream failure — the same latent class. |
| `etf_flows` (Farside) | Run #1687: BTC/ETH 403 → alt-URL fallback worked; SOL/HYPE 404 | Had a partial per-asset fallback (<3d row age), but a *total* Farside outage returned `{}` — a keyless dict the per-asset merge couldn't rescue. |

**Why per-series matters:** the macro regime engine (Ultra6 + OB1 + Core9)
reads WALCL directly. A single empty series changes signal inputs — exactly
the plan's I-2 invariant (never break the consumer contract) and P0-2's
"replacement series require owner sign-off" rule.

**Fix (P0-2):** `scripts/snapshot_guard.js` — centralized carry-forward
guard applied to every fetch-derived section in `build_snapshot.js`:
- fresh data always wins;
- empty fetch → previous snapshot's section carried, **age-capped** by data
  cadence (24h quotes / 7d sentiment / 30d monthly tables / 7d FRED / <3d ETF
  rows), flagged `stale-carried` in the envelope + status.json;
- nothing usable → ships empty, flagged `empty-upstream` — loudly, never
  silently;
- health bars for partial-but-shipped sections (`crypto_universe` < 400
  coins, `binance_oi` < 100 assets → `degraded`);
- chain-carry refuses via `as_of` compounding (see I-3).
Plus FRED per-series retry (3 attempts, 2s/4s backoff) to clear transient
502s before any carry is needed.

**Verification:** `scripts/snapshot_guard.test.js` (19 tests) +
`scripts/snapshot_contract.test.js` (33-key frozen-shape + additive-only
envelope) — both in `npm test`.

---

## I-2 · Phantom-timestamp age caps (pre-existing bug, found during P0-1) — fixed by P0-2

**Found 2026-12-21** while auditing the fallback paths the rebuild plan
proposed to port: three carry-forward blocks in `build_snapshot.js`
(crypto_universe, binance_oi, all-or-nothing FRED) computed the previous
snapshot's age as:

```js
const prevAge = Date.now() - new Date(
  _prevSnapshot.timestamp || _prevSnapshot.lastUpdated || Date.now()
).getTime();
```

**Neither `timestamp` nor `lastUpdated` exists in any snapshot this repo has
ever shipped** — the only top-level timestamp is `generated_at`. The
expression always fell through to `Date.now()`, so `prevAge` was always
≈ 0, so **every "24h/7d age cap" never fired**: carried sections could be
arbitrarily stale, invisibly. (The F-14-a-7 audit comments describing those
caps were aspirational, not operational.)

**Fix:** the guard's `prevAgeHours()` reads `generated_at` only, and returns
`Infinity` when absent/unparseable — fail-closed (unknown vintage refuses to
carry). Regression test: "cap uses generated_at, not the dead timestamp
field".

---

## I-3 · Chain-carry staleness compounding (design hazard, guarded at birth)

Carry-forward can **chain**: run N carries from run N−1, run N+1 carries
from run N — each hop is only ~2h "fresh", so a snapshot-age cap alone never
fires while the actual data vintage walks back days during a long outage.

**Fix (in the guard from day one):** when the previous snapshot's envelope
records a carried section's `as_of` vintage, the guard takes
`max(snapshot_age, vintage_age)` against the cap. A section carried at run
N with 30h-old data will refuse at run N+1 even though the snapshot itself
is 2h old. Test: "chain-carry refuses via envelope as_of compounding".

---

## I-4 · CBOE 403 from CI runners (chronic) — derived-from-^VIX fallback 2026-12-23, see I-8

CBOE's `cdn.cboe.com/api/global/delayed_quotes/quotes/_VIX.json` returns
`HTTP 403` to GitHub Actions runner IPs (observed in runs #1612 and #1687;
works from residential IPs). This is upstream bot-blocking, not a bug on
our side.

**Current state (2026-12-23):** resolved via the I-8 derivation —
`vix_realtime` is now derived from the `^VIX` daily bar the tradfi fetch
already collects (Yahoo), with provenance fields on the value. The CBOE
endpoint remains dead from datacenter IPs (Akamai block, reproduced with
and without a browser UA from the runners and this sandbox); it is not
coming back. If a replacement real-time VIX source is adopted (changes
data lineage), that still requires owner sign-off per the rebuild plan's
P0-2 rule.

**Workarounds considered, not adopted:** none reliable from CI IPs; a
proxy adds a moving part for one field.

---

## 2026-12-16 · Yahoo outage + circuit breaker (issue #17, runs #1452, #1612)

(Pre-existing incident, recorded here from the workflow comments as part
of the P0 docs migration.) Yahoo Finance hung mid-loop and burned the
full 10-minute step budget twice; the refresh produced no commit and the
site served stale tradfi data until the next healthy run.

**Fixes then:** per-fetch timeouts everywhere (F-14-a-8), tradfi circuit
breaker (abort below a success threshold → carry the previous shard from
gh-pages raw), commit `a0d881a`.

**P0 note (2026-12-21):** the breaker's carry is preserved by the guard as a
`preGuarded` section (`tradfi_ohlcv: stale-carried`) rather than being
re-implemented — its merge semantics (fresh fetches win over the carried
shard) are richer than the generic per-key guard.

---

## 2026-10-20 · Refresh-trigger worker token expiry (issue #11 lineage)

(Pre-existing, migrated from `snapshot-health-check.yml` comments.) The
Cloudflare worker's `GH_TOKEN` PAT expired after 90 days; every cron fire
failed dispatch with 401. GitHub's own scheduled runs kept data semi-fresh
so the staleness check saw only "8.7h stale" — nothing pinpointed the
dispatch layer for 2 days.

**Fix then:** the `worker-watchdog` job (watches for the *absence* of
worker-signature dispatch runs; STALE > 9h, CRITICAL > 13h).

**P0 note:** `status.json` now exposes `pipeline` provenance; the watchdog
and the data-gap check complement — one watches the trigger, the other the
data.

---

## 2026-09 · Push-race failures (runs #623/#625/#668/#764, issues #8/#9/#14)

(Pre-existing, migrated from `refresh-snapshot.yml` comments.) Summarized:
concurrent-run gh-pages races (fixed by the `snapshot-refresh` concurrency
group), checkout pinned to a stale sha (fixed by `ref: main` +
`pull --rebase --autostash`), transient dispatch failures (3× retry +
landed-anyway verification poll), the gitignored-tradfi `git diff` trap
(hash comparison instead).

These are all symptoms of **data flowing through git** — the rebuild plan's
central thesis. The P4/P9 phases (artifact-API publishes, gh-pages shuttle
deletion) remove the entire class.

---

## 2026-12-21 · P2-4 publish gate — the honesty redesign (design decision)

`scripts/validate_snapshot.js` is the pre-publish contract gate (rebuild
plan P2-4): it runs in BOTH `refresh-snapshot.yml` (between build and the
main/gh-pages publishes) and `deploy.yml` (before Vite build/dist copy),
and exits 1/2 to stop the run — the P0-2 guard FLAGS a bad snapshot, this
gate REFUSES to PUBLISH one.

**The design decision worth recording:** the first E3 draft refused
publication when a CRITICAL section/series was empty (FRED_CRITICAL,
CRITICAL_SECTIONS). Self-running the gate against the LIVE production
files caught it before shipping: `vix_realtime` is `empty-upstream` right
now (chronic CBOE 403s, no previous data to carry — health check issue
#18), so the draft gate would have turned EVERY refresh run red and
stopped all snapshot publishes indefinitely. A flagged-but-empty critical
section is a VALID contract state — the P0-2 fix is the flag, and paging
on critical emptiness belongs to the health check (P0-3), which opens
issues, not to the publish gate, which would convert a data outage into a
pipeline outage.

E3 therefore checks **envelope honesty, not data presence**:
- a section that IS empty but is declared `ok` (or absent from the
  envelope) → REFUSE (the silent-empty lie, invariant 1 of this file);
- a section declared `empty-upstream` that secretly holds data → REFUSE
  (misflag — a build bug);
- an honestly-flagged empty (any status, incl. critical sections) → PASS;
  the health check pages on `critical_empty` as before;
- `cboe_pc` exempt (documented dormant, I-1 table);
- `tradfi_ohlcv` checked against the separate `snapshot.tradfi.json`, which
  is REQUIRED: auto-discovered next to the snapshot when not passed
  explicitly; a missing companion is a REFUSAL, not a warning (review
  2026-12-22 — a CRITICAL section the gate cannot see is not publishable).
  The one escape is `--allow-missing-tradfi`, an inspection-only flag that
  must never appear in a CI workflow.

Other checks: E1 frozen 33-legacy-key shape + declared-envelope-only
(invariant I-1); E2 envelope validity incl. the metadata-only/no-`.value`
rule (the P0-2 leak regression); E4 `generated_at` freshness (6h default —
refuses stale- or future-dated stamps); E5 size sanity (50 KB floor, 8 MB
ceiling — runaway-payload class) and snapshot↔status.json flag agreement.
Fail-closed: missing/unparseable inputs exit 2 and stop the run.

Tests: `scripts/snapshot_validate.test.js` (27 cases, in `npm test`) —
happy path, each lie class, tradfi variants (refusal when missing,
auto-discovery, `--allow-missing-tradfi` escape), escape-free (the
`VALIDATE_SNAPSHOT_STRICT_FRED` env hatch from the first draft was
removed with the presence-check itself).


---

## I-8 · Archive fetch 403 — unauthenticated LIST from a rate-limited runner IP (issue #19, 2026-12-23)

**One-off incident, fixed same day.** Scheduled deploy run #2129 (the
delayed 23:00-UTC safety-net) went red at the P2-4 gate:
`✗ snapshot.tradfi: cannot read public/snapshot.tradfi.json — ENOENT`.

Root cause chain: `scripts/archive/fetch.js` listed releases
**unauthenticated** — `store.js` attaches `GITHUB_TOKEN` only if present
in the step env, and the deploy fetch step passed none. The call went out
from a shared runner IP already over the unauth limit (60/h vs 1,000/h
authed) and 403'd in 150 ms. The step's else-branch then claimed it was
"keeping the locally-built snapshot.tradfi.json" — a file that never
exists on schedule/dispatch runs (the build step is push-only). The gate
then ENOENT'd on the missing file, exit 2, and the alert job opened
issue #19. Run #2128 seven minutes earlier passed the identical gate only
because its runner IP was clean — luck, not design.

**Fix (052569f):** `GITHUB_TOKEN` wired into all three archive-touching
steps (deploy fetch, deploy build, refresh build — the latter two cover
the builder's Yahoo-outage archive fallback, same latent class); the
fetch step is now honest and fail-closed — archive unusable + no local
file on a non-push run is a refusal (exit 1), because silently deploying
without the shard is precisely the silent-data-loss class this file
exists to kill. Pinned by `scripts/workflow_env.test.js` (5 YAML pins).

**Verification:** dispatched deploy #2132 — non-push, archive the only
tradfi source, the exact #2129 class — fetched authenticated
(`tradfi-68921481e7bf4ec9.json.gz`) and went green; #2133 followed. The
adjacent design lesson for the archive module: the module's auth header
was opt-in, so every new caller silently shipped with it off. The token
must be wired at every call site, not assumed — the test pins exist
precisely because "the runner always provides it" was wrong.


---

## I-9 · Scanner EMA warmup starvation + fresh-checkout goldens (review findings 1–3, 2026-12-23)

**Class: correctness + test-infrastructure.** External review (2026-12-23)
found the scan fetched exactly `required = max(EMA/VWAP windows)` candles,
so an EMA whose length equaled the fetch length had ZERO recurrence steps
after its SMA seed — "EMA 200" on a 200-bar fetch was a plain 200-bar
average. Measured on the live shard (462 full-history daily series):
median 3.1% off the converged value, max 25.7%, fast>mid flipped on
50/462. The same settings-derived fetch length keyed the candle cache,
so editing the longest line refetched every candle.

**Fixes** (e616c80): `SCAN_FETCH_DEPTH = 600` fixed per timeframe in both
engines — max window (500, UI cap) keeps ≥100 warmup bars, and the depth
is settings-independent so the cache key is stable (minCandles also
dropped from the key: it is a source-selection gate, not a fetch
parameter). OKX paging added (`after=` walk, 300/call, verified 1440
daily bars live) across spot/perps/okxTradfi. The snapshot path stays
data-capped at the builder's 250-bar collection — documented, bounded,
and a data-lineage change to deepen (needs owner sign-off).

**Live bug found by the fix's own golden:** `analyzeAsset`'s RSI gate
`rsi >= rsiMin && rsi <= rsiMax` evaluated `55 <= null` → false, so the
crypto scanner rejected EVERY asset whenever the RSI filter was enabled
with unset bounds — the UI's default state. Exactly the untested-port
risk the review flagged. Fixed to the tradfi engine's null-safe shape
and pinned by the new cryptoScan golden (the port's goldens covered
tradfi + board but never the main crypto scanner).

**Fresh-checkout failure (blocked CI adoption):** capture_goldens.mjs and
record_http.mjs read the gitignored `public/snapshot.tradfi.json`
directly — every fresh clone failed the suite. Both now read the
committed replay fixture (`tests/fixtures/http/misc/dc0f44cd…`), the same
bytes the engines replay: goldens hermetic by construction.

**CI adopted** (ee9a3aa): ci.yml runs lint + typecheck + the 334-test
suite on every push/PR — previously NO workflow ran the tests, and the TS
port landed without any. Lint hole closed (TS sources were silently
unlinted). Deploy push-runs now require CI green for the exact SHA
(polls up to 15 min for the simultaneous CI run; schedule/dispatch stay
ungated). Verified live: CI run #1 green, deploy #2134 passed the gate.

Tests: scan_depth.test.js (5 pins), archive.test.js ladder-integrity
case (finding 5: dedup host cited by a kept pointer survives the prune).
Suite 334 / 332 pass / 0 fail; fresh-checkout simulation green.


---

## I-10 · Review N-series: dead tradfi dedup, silent-stale section, and two ships the local suite could not catch (2026-12-23)

**Class: architecture-behavior divergence + test-coverage gap.** The second
external review (N-1..N-8) found the archive's founding behavior —
"unchanged tradfi bars stored once, ever" — was never operational: the
tradfi file's generated_at was BUILD TIME, and the asset name is
sha256(gzip(file)), so every run uploaded a new ~3MB asset regardless of
content. Verified live: five same-sized (3,078,579B) different-hash assets
on one closed-market morning. **Fix (N-1):** the file's generated_at is now
the DATA VINTAGE (deriveAsOf — max candle t); nothing downstream read the
old stamp. Pin tests both directions (same bars → same name; changed bars
→ new name). **Verified live:** refresh #1720 logged
`publish: tradfi unchanged (sha 3daff243…) — reusing asset` and uploaded
nothing; archive growth drops from ~15MB/day to ~3MB per actual change.

**N-3:** cmc_trending was carried from _prevSnapshot forever (fetch dead
since CMC's free-tier 403) with no envelope entry and no consumer —
violating invariant 1. Now dormant like cboe_pc: ships null, honest
'dormant' envelope + status entry.

**N-4:** the factor_watch carry aged by scrape time (.timestamp) while
every comment claimed as_of (vintage) semantics. factorWatchCarryDecision
now decides on as_of. The pin tests caught TWO real edge bugs in the
first draft: `Date.parse(NaN) || 0` collapses to epoch-0, and
`new Date(null).getTime()` is 0 (epoch), not NaN.

**N-5:** status.json said source 'cboe' for a Yahoo-derived VIX; a
self-reported .source on a section value now overrides the static map.

**N-6:** pointer.json swapped delete-then-upload → data-first, pointer
last (404 window: whole publish → one API round-trip; failed publishes
leave the old pointer). Archive-freshness probe added to the health check
(pointer age + tradfi asset fetchable; STALE >9h/CRITICAL >13h).

**N-7:** DEDUP_SCAN_RELEASES was PAGES not releases (renamed
DEDUP_SCAN_PAGES); the fixed-10-page ladder would never prune past page
10 — replaced with a watermark walk to the retention cutoff; pruned
releases now also delete their git tags (365 orphan tags/year otherwise).

**N-2a/b:** snapshot.json + status.json minified (1.59MB → 1.07MB, 33% off
every page load; E5 floor unaffected); deploy checkout fetch-depth 0 → 1
(the gh-pages-push reason died with the shuttle). Single-publish +
cached-dist deferred as one designed step (REBUILD_PLAN §2a). §3
tag-gating policy DECIDED: option 1 (CI gate is the floor; option 3 only
after a real incident).

**The two red deploys — and what they taught (the real lesson of I-10):**

- **#2137** `ReferenceError: cmc_trending is not defined` — the N-3 edit
  left object shorthand `cmc_trending,` referencing a variable that
  doesn't exist (binding is cmcTrending). The ENTIRE 339-test suite was
  green: no test executes the builder's main() (needs live keys/network).
  Fix + scripts/build_snapshot.smoke.test.js: every bare object-literal
  shorthand in build_snapshot.js must have a variable binding — STRICT,
  no skip-lists, no escape hatches (the first draft's "name appears as a
  key somewhere" escape hatch is EXACTLY what let this bug slip through
  the test's own first draft).
- **#2138** `E2: unknown status "dormant"` — the P2-4 publish gate
  refused the new status. The gate was RIGHT; the status needed
  registering in VALID_SECTION_STATUSES. Pin test mirrors the real build's
  two surfaces (envelope + status.json flagged list — E5 demands their
  agreement; learned via three iterations of the pin).

Both were caught by the deploy pipeline's own gates (validate before
publish), not by local tests — the pipeline worked, the local floor was
too low. The smoke test + the dormant pin raise it.

Suite: 341 tests / 339 pass / 0 fail / 2 known skips; fresh-checkout
simulation green; CI #3/#4/#5 green; deploy #2139 + refresh #1719/#1720 +
deploys #2140/#2141 green; live site verified (minified snapshot,
dormant entry, honest vix source, critical_empty []).


---

## I-11 · Cadence drift re-introduced in regenerated docs + the 7c3255a contamination (2026-12-23, same day as I-10)

**Finding 1 — cadence truth (review N-9).** The freshly regenerated docs
claimed a 4×/day pipeline while the deployed trigger worker had been
raised to every 2h: measured 73/100 runs firing at :00-:03, 15-17
runs/day for 5 straight days (~hourly observed cadence; GHA cron adds
4/day as backstop). Every doc/threshold calibrated to 4h was lying by 2×.
Fixed: watchdog STALE 9h→5h / CRITICAL 13h→9h + even-hour signature
window (validated live: new signature matches 73 fires vs 37 under the
old one; no false page — last fire 1.6h old); archive-probe 5h/9h; the
snapshot-age check KEEPS 6h/12h deliberately (user banner parity — a
single missed worker fire must not page; comment now records why).
README/workflow headers/worker source/setup guide/§2a all now describe
the real cadence, and the worker header lists every file to touch when
the cadence changes again. Health-check run #806 verified green on the
new thresholds. README companions: 149→341 tests, keys table →
LEGACY_KEYS pointer (REBUILD_PLAN's never-re-list rule — prose lists
drifted twice), file tree regenerated (lib/ is .ts, scripts/archive|
board|signal|scrapers, tests/, 5 docs), vix row → Yahoo ^VIX.

**Finding 2 — the 7c3255a contamination (self-caught in post-push
audit).** That docs commit carried three unintended passengers: a
locally-built snapshot.json+status.json and the deletion of
public/regime_history_backfill.json. Root cause: the I-10 smoke test's
first draft did `await import(build_snapshot.js)`, whose main() ran
UNCONDITIONALLY — importing the builder executed a REAL build inside the
test runner, which rewrote public/ files and consumed the backfill file;
`git add -A` shipped the debris. The same mechanism explains the dirty
data files stashed before the a8745a4 push (I-10's mystery, now solved).
Fixes: import-safe entry guard (main() only when argv[1] ends with
build_snapshot.js/.mjs); the smoke's dynamic import REMOVED — a
behavioral import-safety pin is impossible (a stray build writes only
after minutes of fetching; the 300ms mtime canary passed on the broken
variant — verified), replaced with a STATIC pin on the guard's textual
shape, proven both directions; backfill restored verbatim (functionally
inert — the merge's .slice(-90) window trims past its 2026-07-20 newest
entry — but unintended deletions in a docs commit are how drift creeps
in; deliberate removal gets its own commit).

**Lesson (extends I-10's):** when a test must import a module with side
effects, verify the module HAS an import-safe entry first — and never
trust `git add -A` on a tree that a test suite can dirty. The suite now
provably leaves public/ byte-identical (md5-verified full-suite run).


---

## I-11 addendum · Residual drift tokens + the banner was running the dead schedule (2026-12-23, third review round)

The I-11 recalibration fixed the load-bearing logic but left pre-fix
numbers in secondary prose — the exact class I-11 documents. One pass
fixed all of it (grep tokens: `0 0/4`, `4× daily`, `8h/24h`, `9h/13h`,
`339`):

- **Worker deploy step 6 (operational)**: still said `0 0/4 * * *` while
  the header said 2h — anyone re-deploying from the instructions would
  have recreated the 4h worker. Fixed to `0 0/2`.
- Health-check Summary step printed 8h/24h while comparing 6/12; issue
  bodies said "4+ scheduled refresh runs" (4×/day framing). Both now
  match the code and the hourly cadence.
- README health bullet: probe "9h/13h" → 5h/9h, snapshot "8h/24h" →
  6h/12h, banner reference corrected.
- Test counts 339 → 341 in four places.
- §2a size figure now states both bases (API 144 MB packed default
  branch vs 273 MiB local pack with unreachable pre-ladder history) so
  the urgency number is reproducible.

**New catch while checking banner truth:** the user-facing code was
still ON the dead schedule. `useSnapshotFreshness.ts` and
`RegimeCard.jsx` hardcoded `REFRESH_HOURS_UTC = [0,4,8,12,16,20]` for
the "next refresh in Xh" countdown — at the real ~hourly cadence the
banner overstated the wait by up to 2×. Both now use the worker's
even-hour grid (upper bound, never overpromises). The banner thresholds
themselves (5h/9h) were already right — the workflow header matched;
README's "6h/12h" attribution was the stale copy.

Verified live: health-check #807 green on all three jobs from the fix
SHA; CI #11 + deploy #2150 green (deploy also shipped the fixed banner
to the site). The worker header's cross-reference list is now genuinely
exhaustive — this round exercised it to the leaves, including the
client-side countdown grids nobody remembered were schedules too.

**Lesson:** a "docs" drift sweep must grep the TOKENS, not re-read the
files — the eye corrects stale numbers it expects to be right. And when
a cadence changes, every hardcoded schedule list in client code is part
of the contract, not just the monitoring thresholds.
