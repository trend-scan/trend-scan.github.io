# TrendScan Rebuild Plan (v2 — corrected 2026-12-22 after external review)

This is the authoritative rebuild plan. v1 (drafted in-session 2026-12-20,
never committed) had baseline errors and design gaps; an external review on
2026-12-22 checked it against the live files and the app source. Every
correction below is verified against the repo as of commit d0ae110.

Status legend: ✅ shipped & live-verified · 🔶 committed, push pending · ⬜ not started.

## 0. Direction (unchanged by the review)

The review endorsed the core direction: **port, don't rewrite**; **keep data
out of git**; **no scan server** (the browser scanner with free-form settings
computes everything client-side already — a server would only re-fetch data
the site already has and add a moving part to secure).

## 1. Baseline (corrected — v1 said "four empty FRED series"; false)

- **FRED is healthy.** Live snapshot 2026-12-22T00:01Z: 12 series, zero
  empty. The four "empty" FRED series named in v1 are populated.
- **`vix_realtime` is the actual empty one.** `None` in live and in all
  Dec 10 2026 snapshot commits; populated (`price: 22.91`) on Nov 15 2026.
  Chronic CBOE 403s (issue #18), no prior data to carry — honestly flagged
  `empty-upstream`, paging handled by the health check, not the gate.
- **P0 and P2-4 are already committed** (5d0ecbf, b94a712): snapshot_guard
  carry-forward + additive envelope (schema_version + sections listing only
  non-ok sections) + status.json; validate_snapshot.js publish gate wired
  into both workflows.
- **What the envelope does NOT have:** per-section as-of date and source
  (the per-section `sections_meta` idea). The live envelope carries only
  `{status, label, detail}` for failing sections; ok sections are absent.
  This becomes §4 design work below.

## 2. Data contract (corrected — v1 froze 28 keys; the live file has 33)

The frozen top-level legacy-key set is the 33 keys in
`scripts/snapshot_contract.test.js` (`LEGACY_KEYS`) — the v1 doc's 28-key
list omitted `btc_market`, `btc_onchain`, `btc_vol`, `btc_derivatives`,
`mvrv_backfill` (all shipped by Task 42, 2026-11-23). The contract test is
the source of truth; this doc must never re-list the keys (drift risk).

Envelope: additive-only `schema_version` + `sections`; `E1` in the gate
refuses undeclared top-level keys; `E2` enforces the metadata-only rule.

### §2a — Remaining data-path debt (N-2, 2026-12-23 review; sequenced after integrity)

Shipped now: minified snapshot.json + status.json (33% off the every-page
payload), shallow deploy checkout (the gh-pages shuttle's fetch-depth: 0
vestige), tradfi content-addressed dedup actually working (N-1).

Deliberately deferred (each is a workflow-architecture change, not a
patch — do them as one designed step, not opportunistically):
1. **Single atomic publish.** Today: refresh commits to main → dispatches
   deploy → deploy rebuilds the site from scratch. Two runs, a dispatch,
   a verify-poll, and a full vite build per data refresh. Target: refresh
   publishes data-only artifacts (archive + a dist-cached path) and the
   site consumes them without a rebuild.
2. **Cached dist.** A code push builds; a data refresh should not. Needs
   either a Pages artifact cache keyed by SHA or serving snapshot data
   from the archive with a thin index.html.
3. **Repo growth from data commits** stops when (1)+(2) land: snapshot.json
   + status.json leave main (~16 commits/day observed at the ~hourly
   cadence × ~1.1MB minified ≈ 17MB/day pre-compression). Size, both bases
   (measured 2026-12-23): local full-clone pack 273 MiB (all refs incl.
   pre-ladder history), GitHub API 144 MB (server-side pack of the default
   branch — the number that matters for clone size; the local pack is
   bigger because it retains unreachable pre-GC history). Either way the
   slope is ~17MB/day of new packable data, so the absolute number is a
   detail — the direction is the argument. Until (1)+(2) land the archive
   carries history and main keeps growing. Cadence note (2026-12-23): the
   deployed trigger worker fires every 2h (raised from 4h), GHA adds 4
   scheduled runs/day → 15-17 runs/day observed.

App-side performance (per-domain slices, columnar tradfi, worker compute,
virtualized tables, IndexedDB SWR — the 22MB lazy load and full-file
first paint) remains sequenced AFTER the data path: integrity before
speed, unchanged.

## 3. Release discipline (v1 gap: data runs could ship unapproved code)

v1 let any data run rebuild from "current code", so code that failed app
checks could ship, and the next data run could undo a rollback. Fix: data
runs never build from "current code". Instead:

1. **Releases are approved manually.** After app checks (§6) pass on a
   commit, an operator tags it as the "current release" (a git tag
   `release/current` pointing at the commit, or a file `config/RELEASE.json`
   containing the SHA — tag preferred: atomic, auditable, no merge races).
2. **Data runs check out the tagged release, not main.** refresh-snapshot.yml
   checks out `release/current` before `build_snapshot.js`. A push to main
   that hasn't passed §6 checks cannot enter the data path until tagged.
3. **Rollback = re-tag.** Moving `release/current` to an older SHA is
   atomic and immediate; the next data run builds from the older code and
   cannot be undone by main moving forward.
4. Deploy.yml keeps building from main (the site ships code + data; the
   snapshot data path is the only thing tagged).

Why tag-not-file: a config file has no history on its own commit and can
drift between the check and the run; a tag is a single ref update GitHub
atomically serializes.

**Open policy question for the owner (2026-12-23, review finding 4):**
the site deploy still builds from `main` — a push is live in minutes, and
the `release/current` tag only gates the *data* path. Two mitigations now
in place: (a) deploy.yml refuses push-run builds whose CI (ci.yml: lint,
typecheck, 333-test suite) is not green for the exact SHA; (b) CI runs on
every push and PR. The remaining exposure is *policy*, not mechanics: a
green-CI push can still ship unreviewed code to the site. Options, in
escalating strictness: (1) status quo + CI gate (current); (2) deploy
builds from `release/current` too (site and data share one approval —
adds tag-move latency to every site ship); (3) deploy builds from
`release/current` for code-touching pushes only, from `main` for
data-only commits (needs a paths filter — more moving parts). Decision (2026-12-23, reviewer + maintainer converge): **option 1 —
status quo + CI gate** is the standing policy. The CI gate is a real
mechanical floor (a push cannot deploy without a green 341-test run for
the exact SHA); option 2 taxes every ship with a tag move; option 3
(paths-filtered hybrid) adds moving parts for an exposure that has not
materialized. Revisit option 3 ONLY if an unreviewed green-CI push
actually causes a live incident.

## 4. Envelope extension: per-section `sections_meta` (new design work)

The review asks for per-section date + source in the envelope. Design:

- `sections.<name>` gains optional `as_of` (the newest observation date in
  that section's data) and `source` (upstream identifier, e.g. `cboe`,
  `fred:WALCL`, `coingecko`) fields, alongside the existing
  `status/label/detail`. Still metadata-only — never a `.value`.
- `as_of` gives the health check and the freshness banner a principled
  per-section age (today "fresh" is judged only by top-level `generated_at`,
  which says when the file was written, not how old the content is).
- Contract: additive (E2 allows the new fields; E1 untouched); the gate's
  E4 freshness check could later cross-check `as_of` vs `generated_at` per
  section rather than only the file-level stamp.
- Scope: build_snapshot.js computes `as_of` from each section's last
  observation; `source` from the fetcher that filled it. Sections still
  listed ONLY when non-ok (envelope stays failing-sections-only).

## 5. Archive math (corrected — v1 said 2.6 GB/yr; actual ≈100 GB/yr)

Measured on the live files (2026-12-22):
- `snapshot.json` 1.59 MB raw → 0.24 MB gzip -6 (15%)
- `status.json` ~0.3 KB raw → ~0.1 KB gzip
- `snapshot.tradfi.json` 22.23 MB raw → 3.13 MB gzip -6 (14%)

Naive full-copy archival (v1's plan): 4 runs/day × 23.8 MB ≈ 95 MB/day
≈ 35 GB/yr raw, and the review's estimate of ~100 GB/yr reflects the older
9/day cadence plus overhead. Either way it exceeds R2's 10 GB free tier fast.
The v1 "2.6 GB/yr" figure forgot that **each archive copy includes the
22 MB tradfi file**.

Design v3 (2026-12-23) — backend selected: **GitHub Releases**, not R2.
Research the same day (B2 / Tigris / Storj / Supabase / KV / D1 / OCI /
STRG / Filebase / Wasabi / Scaleway / AWS; full comparison in the session
worklog): R2's signup card requirement and the 10 GB cap sat fine, but
Releases wins on the axes that matter for THIS repo:
- zero new credentials (GITHUB_TOKEN already in every run; public-repo
  asset downloads need no auth) — one fewer PAT-class lifecycle to manage;
- no total-size cap ("no limit on the total size of a release, nor
  bandwidth"; 2 GiB/asset vs our 3.13 MB largest gz = 600× headroom);
- retention via release deletes instead of list+delete loops;
- kills the gh-pages race that caused 22% of July 2026 refresh failures
  (no checkout/push interleaving at all).

Store mapping (§5 design → release store):
- **Gzip everything** — `.gz` assets; readers gunzip after sha-verify
  (scripts/archive/fetch.js). No Content-Encoding negotiation needed.
- **TradFi content-addressed** — asset `tradfi-<sha256[0:16]>.json.gz`;
  the hash IS the name, so a name hit on ANY recent release means the
  content is already stored: **cross-day dedup** (unchanged bars are
  uploaded once per content change, ever — not per run, not per day).
  snapshot/status stay per-run names (prices move every run).
- Marginal cost per run ≈ 0.24 MB (snapshot) + ~0.05 MB (tradfi delta)
  ≈ **0.3 MB/run ≈ 450 MB/yr at 4 runs/day** — same math as v2.
- **Retention ladder**: releases older than 90 days keep only anchors —
  the first release of each year, quarter, and ISO week. All other old
  releases are deleted by the publish job (planLadder in
  scripts/archive/publish.js). ~4+12+52/y kept ≈ 68/y at maturity.
- **pointer.json** replaces the `latest/` object: a per-run asset naming
  this run's 3 assets + sha256s; every entry carries its HOSTING tag
  (tradfi may live on an older release than the pointer's).
- Publishing remains artifact-API for the site; the gh-pages data
  shuttle is deleted after cutover (P4/P9) — the math above makes it
  mandatory (gh-pages carries the same 22 MB blob per refresh commit).

## 6. App parity checklist (corrected — v1 omitted live features)

Port must preserve ALL of:
- **TradingView chart** (`src/components/scanner/TradingViewChart.jsx`) —
  external script embed; TS port keeps the widget config, CSP unchanged.
- **Scanner gate toggles** (exactly two): `fastAboveMidEnabled` ("Gate:
  Fast > Mid") and `priceAboveSlowEnabled` ("Gate: Price > Slow") in
  `src/components/scanner/ScannerControls.jsx` + Scanner settings.
- **CSV export is live in 9 board tabs + scanner results** (not "possibly
  new"): CopyCsvButtons, CryptoTab, ExtensionTab, FactorWatchTable,
  LeveredETFTab, MomentumScanTab, MomentumTab, ScannersTab, ThemeScoresTab,
  ThemesTab, WatchlistTab, ResultsTable + tableUtils/leveredETFs/
  traditionalMarkets/watchlistStore libs.
- **Browser storage keys** (localStorage, exact keys):
  - `trendscan_scanner_settings` (Scanner settings incl. API keys)
  - `trendscan_watchlists_v1` (watchlists)
  - `trendscan_regime_history` (MacroRegime user history)
  - `trendscan_last_regime` (+ ts key from changeLog.js)
  - `trendscan_adr_window`, `trendscan_board_exchange` (board UI state)
  - API-key keys: `ALPHAVANTAGE_KEY`, `CMC_API_KEY`, `MASSIVE_API_KEY`,
    `TWELVEDATA_KEY`, `YAHOO_PROXY_TOKEN`, `YAHOO_PROXY_URL`
- **Scanner sources**: OKX/Bybit/Kraken/Gateway candle fetchers
  (`src/lib/scanner/exchanges.js`), snapshot-first fallback chain (snapshot
  → CMC → CoinGecko → CoinCap → Binance), tradfi scan engine reading
  `/snapshot.tradfi.json`.
- **Engines**: board/watchlistEngine, scanner/scanEngine + tradfiScanEngine,
  regime (regimeEngine/Signals/Calculations/Rotation/Sources/Percentile).

## 7. Testing the untested engines (v1 gap: engines have no unit tests)

`src/lib/{board,scanner,regime}` have zero direct tests today (only
scripts/signal + scripts/board helpers are tested). Before any TS port:

1. **Golden-capture**: run each engine on fixed recorded inputs and commit
   the JSON outputs (`tests/golden/<engine>.json`). Sources: the record-replay
   fixtures from §8 plus synthetic edge cases (empty section, single row,
  missing series). These captures become the parity oracle for the port.
2. **Unit tests** beside the goldens: ranking stability, gate toggle
   behavior, regime calc edge cases. Same node:test runner.
3. Port criterion: TS port output must match goldens byte-identically
   (JSON-normalized) on the same inputs.

## 8. Record-replay for pipeline testing (review: "exact rank matching won't
happen with separate fetches")

Recorded-response fixtures: capture live upstream HTTP responses (FRED,
CMC, CoinGecko, Yahoo, CBOE, exchange APIs) once per source; feed old and
new pipelines the SAME recorded bytes. This kills fetch-timing variance
between two live fetches (prices move between them) and gives §7's golden
captures deterministic inputs. Storage: `tests/fixtures/http/<source>/`
with request-URL → response-body mapping; loader keyed by URL. Re-record
quarterly or on upstream format change; never edited by hand.

## 9. Browser candle cache (review: "no candle cache — EMA-length change
refetches everything")

`runScan` fetches candles per asset per timeframe with no candle-level
cache (only `_cgMarketCache` for CoinGecko market data exists). Two fixes:

1. **In-memory candle cache in the scanner page** keyed
   `(exchange, symbol, timeframe, limit)` with a 60–120s TTL — long enough
   to survive a settings change (EMA length, gate toggles), short enough
   not to serve stale prices mid-session. Changing only indicator settings
   re-runs `calculateSignals` on cached candles — no refetch.
2. **Scan-time budget instrumentation** — `runScan` already measures
   duration; add per-phase breakdown (universe fetch, candle fetch, signal
   calc) to `scanMeta` so it is visible in the UI, and a `performance.mark`
   trace. No hard cap on scan time (asset count varies), but the phases
   make refetch-vs-cache wins measurable.

## 10. Publish gate (corrected per review: fail, not warn, on missing tradfi)

Shipped in d0ae110 (commit locally; push pending PAT — see STATE.md):
- Missing `snapshot.tradfi.json` → E3 violation, exit 1, PUBLISH REFUSED.
- Auto-discovery of the companion next to the snapshot; explicit
  `--allow-missing-tradfi` is inspection-only and must never appear in CI.
- Present-but-unparseable companion → exit 2 (fail-closed as before).
- Tests: snapshot_validate.test.js 23→27 cases; suite 274 tests green.

## 11. base44 copy (review question: "is the base44 copy still in use?")

No `base44` references exist anywhere in the repo (code, config, docs,
HTML). The current production app is the GitHub Pages site
(trend-scan.github.io) built from this repo. If a base44-hosted copy of the
app from before the Pages migration is still reachable and users saved
settings/watchlists there, those live in THAT origin's localStorage —
browsers isolate storage per origin, so no data was lost with the move, but
no automatic migration is possible either (different origin = unreadable
from the Pages site).

Migration path if that copy is still in use: add a one-time import on the
Pages site — an import/export modal that accepts an exported JSON
(settings + watchlists in our `trendscan_*` key shapes) that users of the
base44 copy generate by hand (open its console, copy localStorage) or via
an export button on the old copy if we still control it. Until then: no
base44 migration path exists because no base44 references exist.

## 12. Phase table (updated)

| Phase | Item | Status |
|---|---|---|
| P0 | stabilize: guard + envelope + status.json | ✅ 5d0ecbf, live |
| P1-1 | data contract: frozen 33-key shape | ✅ (inside P0-2 + contract test) |
| P2-4 | pre-publish contract gate | ✅ b94a712 live; ✅ b46fb0b tradfi fail-closed (live since 2026-12-22) |
| P2-5 | release approval (§3: `release/current` tag → data runs build from it) | ✅ 582c4d6, live |
| P3 | record-replay fixtures + engine golden captures + unit tests (§7–8) | ✅ 1d5892e |
| P4-1 | archive publish on GitHub Releases: gzip + content-addressed tradfi (cross-day dedup) + retention ladder + pointer.json (§5 v3) | ✅ 16a6720 live — verified 2026-12-23: run #1714 populated release snapshot-2026-12-23 (4 assets; snapshot 233 KB / tradfi 3.08 MB gz; pointer round-trip 474 tickers) |
| P4/P9 | gh-pages shuttle deletion after P4-1 cutover | ✅ e6d271a live — branch deleted, deploy #2128 fetched tradfi from archive (474 tickers live), refresh+deploy green |
| P5 | envelope `sections_meta` (`as_of` + `source`, §4) | ✅ a0944b2 live |
| P6 | TS port under parity harness (goldens as oracle, §6 checklist) | ✅ dc12b96, goldens byte-identical |
| P7 | browser candle cache + scan-time instrumentation (§9) | ✅ 763765e live |
| Residuals | S7 WEAK-gate, S8 BTC-STRONG demotion, S10 regime gating, macroZ>2.5 suppression | parked, walk-forward validation |

Order rationale: release approval (P2-5) is small and unblocks nothing but
closes the unapproved-code-ships hole immediately; P3 fixtures+goldens must
precede the TS port (P6) — the port's parity oracle doesn't exist yet;
P4-1 no longer needs R2 credentials (backend switched to GitHub
Releases, 2026-12-23); P5/P7 shipped independently before it.

## 13. Verification checklist (every ship)

1. `npm test` — suite green (274 tests today).
2. `npx eslint` + `npx tsc --noEmit` clean.
3. Gate self-run on live 3-file set → publish-safe.
4. Push → deploy run green (gate step present + success).
5. For refresh-path changes: dispatch refresh, gate step green, live files
   re-downloaded and re-verified.
6. STATE.md Current section updated; worklog entry appended.
