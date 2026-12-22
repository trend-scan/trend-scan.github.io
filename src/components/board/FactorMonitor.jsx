/**
 * Factor Monitor — crypto factor spread monitor (factorwatch-style table).
 *
 * For each factor: shows 1d/5d/20d/60d/ytd returns for both:
 *   - rel = long-only minus benchmark
 *   - spread = Q5 - Q1 (cleaner factor signal)
 *
 * Cells show: return %, z-score, percentile.
 * |z| >= 2 cells are highlighted.
 */

import React, { useState, useEffect, lazy, Suspense } from 'react';
import { computeFactorScores, buildQuintilePortfolios, computeSpreadMonitor, detectFactorRotation, buildQuilt } from '@/lib/scanner/factorEngine';
import { fetchCandlesBatch } from '@/lib/scanner/sourceResolver';
import { fetchMarketData } from '@/lib/scanner/sources/coingecko';
import { detectRotation, loadFactorHistory, saveFactorHistory, appendToHistory } from '@/lib/factors/rotationDetector';
import { computeFactorStance, pickPrimarySignal } from '@/lib/factors/compositeEngine';
import { filterTradableUniverse } from '@/lib/factors/universeFilter';
import { generateSignalCard } from '@/lib/factors/narrativeGenerator';
import { buildCrowdingMatrix, extractSpreadSeries } from '@/lib/factors/crowdingMatrix';

// FactorWatch-gated components are lazy-loaded so they're tree-shaken when
// VITE_ENABLE_FACTORWATCH is not 'true'. This keeps the Board chunk lean
// (saves ~14KB raw / ~4KB gzip) for users who don't have the feature enabled.
const FW_ENABLED = import.meta.env.VITE_ENABLE_FACTORWATCH === 'true';
const TradFiThematicProxy = FW_ENABLED ? lazy(() => import('./TradFiThematicProxy')) : null;
const RevisionArbitrageTable = FW_ENABLED ? lazy(() => import('./RevisionArbitrageTable')) : null;
const FactorSignalCard = lazy(() => import('./FactorSignalCard'));
const FactorQuilt = lazy(() => import('./FactorQuilt'));

const HORIZONS = [
  { days: 1,  label: '1D' },
  { days: 5,  label: '5D' },
  { days: 20, label: '20D' },
  { days: 60, label: '60D' },
];

const FACTORS = ['momentum', 'size', 'volatility', 'beta', 'liquidity'];

function fmtPct(v) {
  if (v == null || !Number.isFinite(v)) return '—';
  return (v >= 0 ? '+' : '') + (v * 100).toFixed(2) + '%';
}
function fmtZ(z) {
  if (z == null || !Number.isFinite(z)) return '—';
  return (z >= 0 ? '+' : '') + z.toFixed(2) + 'σ';
}

function ZCell({ ret, z, pctile }) {
  if (ret == null) {
    return <td className="text-center text-[10px]" style={{ color: 'var(--scanner-text3)' }}>—</td>;
  }
  const isBreached = Math.abs(z) >= 2;
  const bg = isBreached
    ? (z > 0 ? 'rgba(0,230,118,0.12)' : 'rgba(255,68,68,0.12)')
    : 'transparent';
  const color = z > 0 ? 'var(--scanner-green)' : z < 0 ? 'var(--scanner-red)' : 'var(--scanner-text2)';
  return (
    <td
      className="text-center text-[10px] tabular-nums px-2 py-1.5"
      style={{ background: bg, color, fontWeight: isBreached ? 600 : 400 }}
      title={`Return: ${fmtPct(ret)}\nZ-score: ${fmtZ(z)}\nPercentile: ${pctile?.toFixed(1)}%`}
    >
      <div>{fmtPct(ret)}</div>
      <div className="text-[9px] opacity-70">{fmtZ(z)} · {(pctile || 50).toFixed(0)}p</div>
    </td>
  );
}

export default function FactorMonitor() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [snapshotLoaded, setSnapshotLoaded] = useState(false);
  // F-14-b-6: status message for the live-refresh button (e.g., "already
  // up-to-date" when the freshness check aborts the refresh).
  const [liveRefreshMessage, setLiveRefreshMessage] = useState(null);

  const [hasLoaded, setHasLoaded] = useState(false);

  // Phase 3: Load crypto factors from snapshot for instant first paint.
  // The server computes factors every 6 hours (4× daily) and stores them in
  // snapshot.json. This gives the user immediate data while the live
  // fetch (manual trigger) runs in the background.
  useEffect(() => {
    let cancelled = false;
    fetch('/snapshot.json')
      .then(r => r.ok ? r.json() : null)
      .then(snap => {
        if (cancelled || !snap?.crypto_factors) return;
        const cf = snap.crypto_factors;
        const history = snap.crypto_factor_history || [];
        const confirmedRotation = detectRotation(history);

        // Use server-side crowding if available, otherwise compute from snapshot
        const serverCrowding = cf.crowding;
        const crowdingAdapter = serverCrowding ? {
          matrix: serverCrowding.matrix,
          maxCorrelation: (factor) => serverCrowding.max_correlations?.[factor] ?? 0,
          avgCorrelation: (factor) => {
            const row = serverCrowding.matrix?.[factor] || {};
            let sum = 0, count = 0;
            for (const [other, corr] of Object.entries(row)) {
              if (other === factor) continue;
              sum += Math.abs(corr);
              count++;
            }
            return count > 0 ? sum / count : 0;
          },
        } : null;

        // F-14-b-6 (2026-08-26): USE the server's computed stances directly
        // instead of recomputing them client-side. The server now uses the
        // canonical `computeFactorStance` from compositeEngine.js (same
        // function the client would call), so the snapshot's `cf.stances`
        // field already contains the full FactorStance shape (stance,
        // confidence, rationale, color, gates, raw) — no need to recompute.
        // This eliminates the drift between server and client stance logic.
        /** @type {Record<string, import('@/lib/factors/compositeEngine').FactorStance>} */
        let stances = {};
        if (cf.stances) {
          // Server-computed stances — use directly.
          for (const row of (cf.spread_monitor || [])) {
            const serverStance = cf.stances[row.factor];
            if (serverStance) {
              stances[row.factor] = serverStance;
            } else {
              // Missing in server stances — fall back to client computation
              // (handles the rare case of a factor being added to spread_monitor
              // but not to stances due to a partial snapshot).
              const spread20d = row.spread_20d || {};
              stances[row.factor] = computeFactorStance({
                spreadZ: spread20d.z,
                spreadPctile: spread20d.pctile,
                rotation: confirmedRotation.currentLabel === row.factor ? confirmedRotation : null,
                crowdingScore: serverCrowding?.max_correlations?.[row.factor],
                factorName: row.factor,
              });
            }
          }
        } else {
          // Fallback: snapshot has no server stances — compute client-side
          // (legacy snapshot support).
          for (const row of (cf.spread_monitor || [])) {
            const spread20d = row.spread_20d || {};
            stances[row.factor] = computeFactorStance({
              spreadZ: spread20d.z,
              spreadPctile: spread20d.pctile,
              rotation: confirmedRotation.currentLabel === row.factor ? confirmedRotation : null,
              crowdingScore: serverCrowding?.max_correlations?.[row.factor],
              factorName: row.factor,
            });
          }
        }

        const primaryEntry = pickPrimarySignal(stances);

        if (!cancelled) {
          // F-14-b-6 (2026-08-26): record the snapshot's build timestamp so
          // the live-refresh button can freshness-check before replacing any
          // displayed data. The live refresh should only replace if the
          // freshly-fetched candle data is actually newer than the snapshot;
          // otherwise the snapshot is already up-to-date and replacing it
          // would discard the server's authoritative values for no benefit.
          setData({
            spreadMonitor: cf.spread_monitor || [],
            rotation: {
              leader_20d: cf.leader,
              leader_held_days: cf.leader_held_days,
              flipped_from: cf.previous_leader,
              flip_flag: cf.flip_flag,
              trailing_20d_returns: cf.trailing_20d_returns || {},
            },
            confirmedRotation,
            crowding: crowdingAdapter,  // Server-side crowding from 90-day history
            quilt: cf.quilt || null,   // Server-side quilt (monthly returns heatmap) — added 2026-08-18
            stances,
            primarySignal: primaryEntry ? {
              factorName: primaryEntry.factorName,
              stance: primaryEntry.stance,
              rotation: confirmedRotation,
            } : null,
            universeSize: cf.universe_size || 100,
            q5Size: Math.floor((cf.universe_size || 100) / 5),
            fromSnapshot: true,
            snapshotTimestamp: cf.timestamp || null,  // for live-refresh freshness check
          });
          setSnapshotLoaded(true);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!hasLoaded) return;  // Wait for manual trigger
    let cancelled = false;

    async function load() {
      try {
        setLoading(true);
        setError(null);

        // 1. Fetch top 100 crypto by market cap.
        // Audit (2026-08-29, "Factor Monitor always WAIT"): run the shared
        // pegged-asset filter (stablecoins, tokenized gold, wrapped/staked
        // derivatives, exchange revenue tokens) — the same filter the server
        // applies in compute_crypto_factors.js — so the live-refresh universe
        // matches the snapshot universe. Previously 9+ stablecoins sat in
        // the quintile portfolios (e.g. "Low Volatility" Q1 was mostly
        // stables+gold), corrupting every factor's spread.
        const marketData = await fetchMarketData([]);
        const topSymbols = filterTradableUniverse(
          Object.entries(marketData)
            .sort((a, b) => b[1].marketCap - a[1].marketCap)
            .slice(0, 120)
            .map(([sym]) => ({ symbol: sym }))
        )
          .slice(0, 100)
          .map(c => c.symbol);

        if (topSymbols.length < 10) {
          throw new Error('Not enough market data available');
        }

        // 2. Fetch 1 year of daily candles for each (via resolver)
        const candlesResult = await fetchCandlesBatch(topSymbols, { timeframe: '1D', limit: 365 }, 5);

        // 3. Build universe with market cap + 24h volume (for liquidity factor)
        // CoinGecko OHLC endpoint returns vol=0, so we inject volume from /markets data
        const universe = topSymbols
          .map(sym => {
            const candles = candlesResult.get(sym)?.candles || [];
            const md = marketData[sym] || {};
            // If candles have vol=0 (CoinGecko OHLC limitation), estimate daily vol from 24h vol
            const dailyVolUsd = md.volume24h || 0;
            if (dailyVolUsd > 0 && candles.length > 0) {
              // Distribute 24h volume equally across the most recent candle
              // (better than 0 — gives the liquidity factor something to work with)
              const lastCandle = candles[candles.length - 1];
              if (lastCandle && lastCandle.vol === 0) {
                lastCandle.vol = dailyVolUsd / (lastCandle.close || 1);
              }
            }
            return {
              symbol: sym,
              candles,
              marketCap: md.marketCap || 0,
              volume24h: dailyVolUsd,
            };
          })
          .filter(u => u.candles && u.candles.length >= 60);

        if (universe.length < 10) {
          throw new Error('Not enough candle data available');
        }

        // 4. Compute factor scores
        const scored = computeFactorScores(universe);

        // 5. Build quintile portfolios for each factor
        const portfoliosByFactor = {};
        for (const factor of FACTORS) {
          portfoliosByFactor[factor] = buildQuintilePortfolios(scored, factor);
        }

        // 6. Build candles-by-symbol map for spread monitor
        const candlesBySymbol = /** @type {Record<string, {ts: number, close: number}[]>} */ ({});
        for (const u of universe) candlesBySymbol[u.symbol] = u.candles;

        // 7. Compute spread monitor
        // Pass array of symbol STRINGS (not objects) — buildEqualWeightSeries expects strings
        const benchmarkSymbols = universe.map(u => u.symbol);
        const spreadMonitor = computeSpreadMonitor(portfoliosByFactor, candlesBySymbol, benchmarkSymbols);

        // 8. Compute rotation (snapshot-based, for current leader)
        const snapshotRotation = detectFactorRotation(portfoliosByFactor, candlesBySymbol);

        // 8b. Compute crowding matrix from spread series
        const spreadSeries = extractSpreadSeries(portfoliosByFactor, candlesBySymbol, 90);
        const crowding = buildCrowdingMatrix(spreadSeries, 90);

        // 8c. Use server-side factor history from snapshot as the HISTORICAL BASE.
        // The server builds this 90-day series every 4h — it's the authoritative
        // historical record needed for rotation detection (3-session confirm /
        // 10-session fresh). The live refresh enriches with fresh candle data,
        // but must NOT replace the historical series — that would break the
        // multi-day rotation calculations.
        const HISTORY_KEY = 'trendscan_crypto_factor_history';
        const today = new Date().toISOString().slice(0, 10);

        // Read server-side history from snapshot — this is the BASE (days 1-89)
        let snapshotHistory = null;
        try {
          const snapRes = await fetch('/snapshot.json');
          if (snapRes.ok) {
            const snap = await snapRes.json();
            snapshotHistory = snap?.crypto_factor_history || null;
          }
        } catch {}

        // Build the history for rotation detection:
        // - If server history exists, use it as the base. Only append today's
        //   client-derived leader if the server doesn't already have today's
        //   entry (server runs 4h ago, live is fresher — but the server's
        //   historical entries for prior days are authoritative).
        // - If no server history (snapshot fetch failed), fall back to
        //   localStorage (which was populated from prior server fetches).
        let history;
        if (snapshotHistory && snapshotHistory.length > 0) {
          const serverHasToday = snapshotHistory.some(h => h.date === today);
          if (serverHasToday) {
            // Server already has today's entry — use it as-is. Don't append
            // a client-derived entry that could disagree with the server's
            // leader for today. The server's historical base is what drives
            // the rotation calculation (held-days, flip-flag).
            history = snapshotHistory;
          } else {
            // Server doesn't have today yet (hasn't run since midnight UTC).
            // Append today's client-derived leader to the server base.
            // This is safe — we're only adding today's entry, not replacing
            // the historical series.
            history = appendToHistory(snapshotHistory, today, snapshotRotation.leader_20d);
          }
          // Update localStorage with the server-based history so the
          // fallback stays in sync with the server (not stale client data)
          saveFactorHistory(HISTORY_KEY, history);
        } else {
          // No server history available — use localStorage fallback
          history = loadFactorHistory(HISTORY_KEY);
          history = appendToHistory(history, today, snapshotRotation.leader_20d);
          saveFactorHistory(HISTORY_KEY, history);
        }
        const confirmedRotation = detectRotation(history);

        // 8d. Build quilt (activates previously dead code)
        const quilt = buildQuilt(portfoliosByFactor, candlesBySymbol);

        // 8e. Compute factor stances for all factors
        /** @type {Record<string, import('@/lib/factors/compositeEngine').FactorStance>} */
        const stances = {};
        for (const row of Object.values(spreadMonitor)) {
          const spread20d = row.spread_20d || row.rel_20d || {};
          const stance = computeFactorStance({
            spreadZ: spread20d.z,
            spreadPctile: spread20d.pctile,
            rotation: confirmedRotation.currentLabel === row.factor ? confirmedRotation : null,
            crowdingScore: crowding.maxCorrelation(row.factor),
            factorName: row.factor,
          });
          stances[row.factor] = stance;
        }

        // 8f. Find the primary signal (highest confidence, |z| tie-break)
        const picked = pickPrimarySignal(stances);
        const primarySignal = picked ? {
          factorName: picked.factorName,
          stance: picked.stance,
          rotation: confirmedRotation,
        } : null;



        // F-14-b-6 (2026-08-26): Freshness guard. The live refresh button is
        // user-initiated, but we still check whether the freshly-fetched data
        // is actually newer than the snapshot before replacing the displayed
        // data. If the snapshot was just rebuilt (within the last few minutes)
        // and the live fetch's freshest candle is the same age or older, we
        // abort and leave all snapshot data intact — "snapshot is already
        // up-to-date". This prevents the live refresh from discarding the
        // server's authoritative values for no benefit.
        //
        // Compare the freshest candle's timestamp (live fetch) with the
        // snapshot's build timestamp (cf.timestamp stored in data.snapshotTimestamp).
        const liveLatestTs = universe.reduce((max, u) => {
          const last = u.candles?.[u.candles.length - 1]?.ts || 0;
          return Math.max(max, last);
        }, 0);
        const snapshotTs = data?.snapshotTimestamp
          ? new Date(data.snapshotTimestamp).getTime()
          : 0;
        if (snapshotTs > 0 && liveLatestTs <= snapshotTs) {
          // Live fetch is NOT fresher than snapshot — leave all snapshot data intact.
          if (!cancelled) {
            setLiveRefreshMessage('ℹ Snapshot is already up-to-date — no refresh needed.');
            setLoading(false);
          }
          return;
        }

        if (!cancelled) {
          // Freshness check passed: live data is newer than snapshot.
          // Replace all displayed data with fresh values (existing behavior).
          // Other snapshot fields are NOT preserved here because the user
          // explicitly requested a refresh AND the fresh data is confirmed
          // newer — replacing wholesale is the right call.
          setData({
            spreadMonitor: Object.values(spreadMonitor),
            rotation: snapshotRotation,
            confirmedRotation,
            crowding,
            quilt,
            stances,
            primarySignal,
            universeSize: universe.length,
            q5Size: Math.floor(universe.length / 5),
            snapshotTimestamp: data?.snapshotTimestamp || null,  // preserve for next refresh
          });
          setLiveRefreshMessage('✓ Refreshed with live data.');
          setLoading(false);
        }
      } catch (e) {
        if (!cancelled) {
          setError(e.message);
          setLoading(false);
        }
      }
    }

    if (hasLoaded) load();
    return () => { cancelled = true; };
  }, [hasLoaded]);

  if (loading) {
    return (
      <div className="font-mono text-center py-12 px-5">
        <div className="text-3xl mb-4 animate-pulse opacity-30">◈</div>
        <div className="text-sm" style={{ color: 'var(--scanner-text2)' }}>Computing factor scores…</div>
        <div className="text-[11px] mt-2" style={{ color: 'var(--scanner-text3)' }}>
          Fetching 1y of daily candles for top 100 crypto assets
        </div>
      </div>
    );
  }

  // Phase: Now that the server computes the quilt + all factor data, the
  // snapshot is the authoritative source. The manual "LIVE REFRESH" button
  // is still available for users who want the freshest possible data (the
  // snapshot refreshes every 4h), but it's no longer REQUIRED for full
  // data display — the Factor Monitor renders fully from snapshot on
  // first paint.
  if (!hasLoaded && !loading && !data && !snapshotLoaded) {
    return (
      <div className="font-mono text-center py-12 px-5">
        <div className="text-3xl mb-4 animate-pulse opacity-30">◈</div>
        <div className="text-sm" style={{ color: 'var(--scanner-text2)' }}>Loading factor data…</div>
        <div className="text-[11px] mt-2" style={{ color: 'var(--scanner-text3)' }}>
          Reading from server-side snapshot
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="font-mono text-center py-12 px-5">
        <div className="text-3xl mb-4 opacity-20">⚠</div>
        <div className="text-sm mb-2" style={{ color: 'var(--scanner-red)' }}>{error}</div>
        <div className="text-[11px] mb-4" style={{ color: 'var(--scanner-text3)' }}>
          Market data sources may be rate-limited. Try again in a minute.
        </div>
        <button
          onClick={() => {
            setError(null);
            setLoading(true);
            // Force re-render by toggling state; the useEffect will re-run
            setHasLoaded(true); setLoading(true);
          }}
          className="font-mono text-[10px] font-bold tracking-wide px-4 py-2 rounded"
          style={{
            background: 'var(--scanner-accent)',
            color: '#000',
            border: 'none',
            cursor: 'pointer',
          }}
        >
          ↻ RETRY
        </button>
      </div>
    );
  }

  const { spreadMonitor, rotation, confirmedRotation, crowding, quilt, stances, primarySignal, universeSize, q5Size } = data;

  // Generate narrative for the primary signal
  const signalCard = primarySignal ? generateSignalCard({
    factorName: primarySignal.factorName,
    stance: primarySignal.stance,
    rotation: primarySignal.rotation,
  }) : null;

  return (
    <div className="font-mono px-5 md:px-8 py-5 space-y-5">
      {/* FactorWatch TradFi Thematic Proxies (above crypto board) */}
      {FW_ENABLED && TradFiThematicProxy && (
        <Suspense fallback={null}><TradFiThematicProxy /></Suspense>
      )}

      {/* Header strip */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <div className="text-[10px] tracking-[0.15em] uppercase" style={{ color: 'var(--scanner-text3)' }}>
            Crypto Factor Monitor
            {data.fromSnapshot && (
              <span className="ml-2 text-[8px] px-1.5 py-0.5 rounded" style={{
                background: 'rgba(245,158,11,0.08)',
                color: 'var(--scanner-accent)',
                border: '1px solid rgba(245,158,11,0.2)',
              }}>
                snapshot
              </span>
            )}
          </div>
          <div className="text-[11px] mt-1" style={{ color: 'var(--scanner-text2)' }}>
            Quintile portfolios · top {universeSize} by mcap · Q5={q5Size} assets · monthly rebalance
          </div>
        </div>
        <div className="flex items-center gap-3">
          {!hasLoaded && data && (
            <button
              onClick={() => {
                setHasLoaded(true);
                setLoading(true);
                setLiveRefreshMessage(null);  // F-14-b-6: clear stale status
              }}
              className="font-mono text-[9px] font-bold tracking-wide px-3 py-1.5 rounded"
              style={{ background: 'var(--scanner-bg2)', color: 'var(--scanner-text3)', border: '1px solid var(--scanner-border2)', cursor: 'pointer' }}
              title="Fetch fresh candles from exchange APIs (snapshot refreshes every 4h via Cloudflare cron)"
            >
              ↻ LIVE REFRESH
            </button>
          )}
          {liveRefreshMessage && (
            <span className="font-mono text-[9px]" style={{ color: 'var(--scanner-text3)' }}>
              {liveRefreshMessage}
            </span>
          )}
          <div className="text-right">
            <div className="text-[9px] uppercase tracking-wider" style={{ color: 'var(--scanner-text3)' }}>20D Leader</div>
            <div className="text-[14px] font-bold capitalize" style={{ color: 'var(--scanner-accent)' }}>
              {rotation.leader_20d || '—'}
            </div>
          </div>
        </div>
      </div>

      {/* Spread Monitor Table */}
      <div className="overflow-x-auto" style={{ background: 'var(--scanner-bg2)', border: '1px solid var(--scanner-border2)' }}>
        <table className="w-full text-left">
          <thead>
            <tr style={{ borderBottom: '1px solid var(--scanner-border2)' }}>
              <th className="text-[9px] uppercase tracking-wider px-3 py-2" style={{ color: 'var(--scanner-text3)' }}>Factor</th>
              {HORIZONS.map(h => (
                <th key={h.label} className="text-[9px] uppercase tracking-wider text-center px-2 py-2" style={{ color: 'var(--scanner-text3)' }}>
                  {h.label}
                </th>
              ))}
              <th className="text-[9px] uppercase tracking-wider text-center px-2 py-2" style={{ color: 'var(--scanner-text3)' }}>YTD</th>
            </tr>
          </thead>
          <tbody>
            {spreadMonitor.map(factorData => (
              <React.Fragment key={factorData.factor}>
                {/* rel row (long-only minus benchmark) */}
                <tr style={{ borderBottom: '1px solid var(--scanner-border)' }}>
                  <td className="px-3 py-2">
                    <div className="text-[11px] font-bold" style={{ color: 'var(--scanner-text)' }}>
                      {factorData.label}
                    </div>
                    <div className="text-[8px]" style={{ color: 'var(--scanner-text3)' }}>vs benchmark</div>
                  </td>
                  {HORIZONS.map(h => (
                    <ZCell key={h.label} {...factorData[`rel_${h.days}d`]} />
                  ))}
                  <td className="text-center text-[10px] tabular-nums" style={{ color: 'var(--scanner-text2)' }}>
                    {fmtPct(factorData.rel_ytd?.ret)}
                  </td>
                </tr>
                {/* spread row (Q5 - Q1) */}
                <tr style={{ borderBottom: '1px solid var(--scanner-border2)' }}>
                  <td className="px-3 py-2">
                    <div className="text-[10px]" style={{ color: 'var(--scanner-text3)' }}>spread</div>
                    <div className="text-[8px]" style={{ color: 'var(--scanner-text3)' }}>Q5 − Q1</div>
                  </td>
                  {HORIZONS.map(h => (
                    <ZCell key={h.label} {...factorData[`spread_${h.days}d`]} />
                  ))}
                  <td className="text-center text-[10px] tabular-nums" style={{ color: 'var(--scanner-text2)' }}>
                    {fmtPct(factorData.spread_ytd?.ret)}
                  </td>
                </tr>
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>

      {/* 20d Returns Bar */}
      <div>
        <div className="text-[9px] uppercase tracking-wider mb-2" style={{ color: 'var(--scanner-text3)' }}>
          Trailing 20D Returns (Long-Only)
        </div>
        <div className="space-y-1">
          {Object.entries(rotation.trailing_20d_returns || {})
            .sort((a, b) => b[1] - a[1])
            .map(([factor, ret]) => {
              const maxAbs = Math.max(...Object.values(rotation.trailing_20d_returns).map(v => Math.abs(v))) || 1;
              // Clamp width to max 48% so bars never overlap the percentage text
              const widthPct = Math.min(48, (Math.abs(ret) / maxAbs) * 48);
              const isLeader = factor === rotation.leader_20d;
              const color = ret >= 0 ? 'var(--scanner-green)' : 'var(--scanner-red)';
              return (
                <div key={factor} className="flex items-center gap-2">
                  <span className="text-[10px] w-20 capitalize flex-shrink-0" style={{ color: isLeader ? 'var(--scanner-accent)' : 'var(--scanner-text2)', fontWeight: isLeader ? 600 : 400 }}>
                    {factor}
                  </span>
                  <div className="flex-1 relative h-4 overflow-hidden" style={{ background: 'var(--scanner-bg)', border: '1px solid var(--scanner-border)' }}>
                    <div
                      className="absolute inset-y-0"
                      style={{
                        width: `${widthPct}%`,
                        background: color,
                        opacity: isLeader ? 1 : 0.6,
                        left: ret >= 0 ? '50%' : `${50 - widthPct}%`,
                      }}
                    />
                    <div className="absolute inset-y-0 left-1/2 w-px" style={{ background: 'var(--scanner-border2)' }} />
                  </div>
                  <span className="text-[10px] tabular-nums w-16 text-right flex-shrink-0" style={{ color }}>
                    {fmtPct(ret)}
                  </span>
                </div>
              );
            })}
        </div>
      </div>

      {/* Factor Signal Card — the actionable verdict */}
      {primarySignal && (
        <Suspense fallback={null}>
          <FactorSignalCard
            factorName={primarySignal.factorName}
            stance={primarySignal.stance}
            rotation={confirmedRotation}
          />
        </Suspense>
      )}

      {/* Factor Quilt — monthly returns heatmap (activates previously dead buildQuilt) */}
      {quilt && quilt.length > 0 && (
        <Suspense fallback={null}><FactorQuilt quilt={quilt} /></Suspense>
      )}

      {/* Crowding matrix summary */}
      {crowding && stances && (
        <div className="text-[8px] leading-relaxed pt-2" style={{ color: 'var(--scanner-text3)' }}>
          <strong>Crowding:</strong> {' '}
          {Object.keys(stances).map(factor => {
            const maxCorr = crowding.maxCorrelation(factor);
            return (
              <span key={factor}>
                {factor}: max corr {maxCorr.toFixed(2)}
                {maxCorr > 0.7 ? ' ⚠' : ''}
                {' · '}
              </span>
            );
          })}
        </div>
      )}

      {/* Methodology footer */}
      <div className="text-[8px] leading-relaxed pt-3 border-t" style={{ borderColor: 'var(--scanner-border2)', color: 'var(--scanner-text3)', opacity: 0.6 }}>
        <strong>Methodology:</strong> Top 100 by market cap · quintile portfolios rebalanced monthly ·
        long-only (Q5, equal-weighted) · spread (Q5 − Q1, equal-weighted) ·
        z-scores vs trailing 252 overlapping h-day windows ·
        |z| ≥ 2 highlighted · Factor scores winsorized at 2.5%/97.5% then z-scored ·
        Rotation: 3-session confirm / 10-session fresh (factorwatch §6) ·
        Crowding: pairwise Pearson correlation of 90d spread returns ·
        Inspired by <a href="https://factorwatch.ai/methodology.html" target="_blank" rel="noopener" style={{ color: 'var(--scanner-accent)' }}>factorwatch.ai</a>
      </div>

      {/* FactorWatch Revision Arbitrage Table (below crypto board) */}
      {FW_ENABLED && RevisionArbitrageTable && (
        <Suspense fallback={null}><RevisionArbitrageTable /></Suspense>
      )}
    </div>
  );
}
