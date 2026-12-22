/**
 * MacroRegime Page - MMM Macro Regime Suite
 * Three-composite nowcasting engine with TOTAL3ES allocation
 */

import React, { useMemo, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import RegimeCard from '../components/regime/RegimeCard';
import CompositeGauge from '../components/regime/CompositeGauge';
import AllocationPanel from '../components/regime/AllocationPanel';
import SignalTable from '../components/regime/SignalTable';
import MacroCharts from '../components/regime/MacroCharts';
import ChangeBanner from '../components/regime/ChangeBanner';
import FreshnessBanner from '../components/FreshnessBanner';
import { EnvironmentPanel } from '../components/board/SMBFeatures';
import { useSnapshot } from '../hooks/useSnapshot';
import { lazy as fwLazy, Suspense as FwSuspense } from 'react';

// FactorWatch-gated components are lazy-loaded so they're tree-shaken when
// VITE_ENABLE_FACTORWATCH is not 'true'. Uses separate aliases to avoid
// clashing with the page-level lazy/Suspense already in App.jsx.
const FW_REGIME_ENABLED = import.meta.env.VITE_ENABLE_FACTORWATCH === 'true';
const MacroNarrativeBanner = FW_REGIME_ENABLED ? fwLazy(() => import('../components/regime/MacroNarrativeBanner')) : null;
const CrossAssetDivergenceChart = FW_REGIME_ENABLED ? fwLazy(() => import('../components/regime/CrossAssetDivergenceChart')) : null;
import { computeSeasonality, getCurrentMonthBaseline, formatSeasonalityBaseline } from '../lib/regime/seasonality';
import { fetchAllRegimeData } from '../lib/regime/regimeSources';
import {
  computeGrowthSignals,
  computeInflationSignals,
  computeLiquiditySignals,
  classifyGrowthRegime,
  classifyInflationRegime,
  classifyLiquidityRegime,
  computeUltra6,
  computeOB1Signals,
  computeCore8Score,
  computeCore9Score,
  computeAllocation,
} from '../lib/regime/regimeSignals';
import {
  weightedComposite,
  computeNowcast,
  computeGrandComposite,
  classifyRegime,
} from '../lib/regime/regimeCalculations';

// Loading skeleton
function LoadingState() {
  return (
    <div className="space-y-6 animate-pulse">
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {[1, 2, 3].map(i => (
          <div key={i} className="rounded-lg p-5 h-48" style={{ background: 'var(--scanner-bg2)' }} />
        ))}
      </div>
    </div>
  );
}

// Error state
function ErrorState({ error }) {
  return (
    <div
      className="rounded-lg p-6 text-center"
      style={{ background: 'rgba(255,68,68,0.05)', border: '1px solid rgba(255,68,68,0.2)' }}
    >
      <div className="text-[14px] font-bold mb-2" style={{ color: 'var(--scanner-red)' }}>
        Data Fetch Error
      </div>
      <div className="text-[11px]" style={{ color: 'var(--scanner-text3)' }}>
        {error?.message || 'Failed to load regime data'}
      </div>
      <div className="text-[9px] mt-4" style={{ color: 'var(--scanner-text3)' }}>
        Refresh the page to retry
      </div>
    </div>
  );
}

// Fred Notice
function FredNotice({ fredAvailable, activeSignals }) {
  if (fredAvailable) return null;

  return (
    <div
      className="rounded-lg p-4 flex items-start gap-3"
      style={{ background: 'rgba(240,165,0,0.08)', border: '1px solid rgba(240,165,0,0.2)' }}
    >
      <span className="text-[14px]">⚠</span>
      <div>
        <div className="text-[10px] font-bold mb-1" style={{ color: 'var(--scanner-accent)' }}>
          FRED macro data unavailable
        </div>
        <div className="text-[9px]" style={{ color: 'var(--scanner-text3)' }}>
          {/* Audit F-14-d-13 (2026-08-26): '/44 inputs' was a stale max
              from an older signal schema. Actual max is 26 (18 crypto-native
              + 8 FRED-derived). When FRED is unavailable, the engine shows
              all 18 crypto-native inputs — the old '18/44' wording implied
              26 inputs were missing when actually all available inputs are
              active. Now phrased as 'all 18 crypto-native inputs active'. */}
          Showing all 18 crypto-native inputs active (full regime coverage
          needs 8 FRED-derived signals — register at fred.stlouisfed.org
          to enable them via the daily GitHub Action).
        </div>
      </div>
    </div>
  );
}

// Data Source Badge
function SourceBadge({ sources }) {
  const primary = sources?.fred ? 'FRED' : sources?.gold ? 'KRAKEN' : 'BINANCE';

  return (
    <div className="flex items-center gap-2">
      <span className="text-[8px] px-1.5 py-0.5 rounded" style={{
        background: 'rgba(0,230,118,0.1)',
        color: 'var(--scanner-green)',
      }}>
        ● {primary}
      </span>
      <span className="text-[8px]" style={{ color: 'var(--scanner-text3)' }}>
        {sources?.fred === false ? 'Crypto-native only' : 'Full data'}
      </span>
    </div>
  );
}

export default function MacroRegime() {
  // Snapshot is the AUTHORITATIVE source for the regime display.
  // The page reads snapshot.regime_history[-1] on mount for instant first
  // paint with server-side computed values (quadrant, nowcasts, Ultra6/OB1
  // signals, allocation). The live fetch (useQuery below) UPDATES the
  // display when it completes — it does NOT wipe the snapshot data.
  //
  // This fixes the issue where the live client-side computation produced
  // different results from the server-side computation (different data
  // sources + different input completeness), causing the displayed tables
  // to disagree with the snapshot.
  const snapshot = useSnapshot();

  // Get the latest server-side regime entry from snapshot.regime_history.
  // This is computed server-side by build_snapshot.js every 4h (Cloudflare
  // cron) with the FULL signal set (all 25 signals active).
  const serverRegimeEntry = snapshot?.regime_history?.[snapshot.regime_history.length - 1] || null;

  // Fetch all regime data (live) — used to UPDATE the display with fresh
  // data. Runs in the background; doesn't block first paint.
  const {
    data: rawData,
    isLoading,
    error,
    dataUpdatedAt,
  } = useQuery({
    queryKey: ['regime'],
    queryFn: fetchAllRegimeData,
    refetchInterval: 5 * 60 * 1000, // 5 minutes
    staleTime: 4 * 60 * 1000,
    retry: 2,
  });

  // Build a regime object from the server-side snapshot entry.
  // This is the SNAPSHOT-FIRST baseline — always available on first paint.
  const snapshotRegime = useMemo(() => {
    if (!serverRegimeEntry) return null;

    // Build the regime object shape that RegimeCard, CompositeGauge,
    // SignalTable, and AllocationPanel expect. The snapshot entry has
    // all the computed values (nowcasts, labels, scores, signals,
    // allocation) — we just reshape them.
    const e = serverRegimeEntry;
    return {
      quadrant: e.quadrant,
      liquidity: e.liquidity,
      // Audit F-14-d-14 (2026-08-26): `label` is used by changeLog.js
      // (NOT by RegimeCard — RegimeCard looks up SEASON_CONFIG via
      // `quadrant` directly). Field is kept for changeLog compatibility
      // but is just a duplicate of `quadrant`.
      label: e.quadrant,
      // Audit F-14-d-3 (2026-08-26): fallback grandComposite formula
      // was 50 + (g + i + l) / 3 * 10 — for neutral nowcasts (all=50)
      // that evaluated to 50 + 50 = 100 * 10 = 550, producing "550.0/100"
      // in the UI while the bar capped at 100%. Now uses the same
      // 0.33/0.33/0.34 weighted formula as computeGrandComposite() in
      // regimeCalculations.js, so fallback matches server-side computation.
      grandComposite: e.grandComposite ?? (
        0.33 * (e.growthNowcast ?? 50) +
        0.33 * (e.inflationNowcast ?? 50) +
        0.34 * (e.liquidityNowcast ?? 50)
      ),
      growth: {
        nowcast: e.growthNowcast ?? 50,
        meZ: 0,  // Snapshot doesn't store meZ — live refresh will fill this in
        impulseZ: 0,
        label: e.growth ?? 'NEUTRAL',
        signals: [],  // Snapshot doesn't store the full signals array
        topDrivers: e.growth_drivers || [],
      },
      inflation: {
        nowcast: e.inflationNowcast ?? 50,
        meZ: 0,
        impulseZ: 0,
        label: e.inflation ?? 'NEUTRAL',
        signals: [],
        topDrivers: e.inflation_drivers || [],
      },
      liquidityData: {
        nowcast: e.liquidityNowcast ?? 50,
        meZ: 0,
        impulseZ: 0,
        label: e.liquidity ?? 'NEUTRAL',
        signals: [],
        topDrivers: e.liquidity_drivers || [],
      },
      ultra6: {
        signals: e.ultra6_signals || {},
        score: e.ultra6_score ?? 0,
        on: e.ultra6_on ?? false,
      },
      ob1: {
        signals: e.ob1_signals || {},
        score: e.ob1_score ?? 0,
        on: e.ob1_on ?? false,
      },
      core9Score: e.core9_score ?? 0,
      allocation: {
        status: e.allocation_status ?? 'STABLECOINS',
        vehicle: e.allocation_vehicle,
        conviction: e.allocation_conviction ?? 'NONE',
      },
      fredAvailable: true,  // Server-side computation always has FRED if available
      totalSignals: 25,
      sources: { fred: true },
      btcPrice: [],
      lastUpdated: e.date ? `${e.date} (server)` : new Date().toISOString(),
      fromSnapshot: true,
    };
  }, [serverRegimeEntry]);

  // Compute regime state from live data — UPDATES (not replaces) the
  // snapshot baseline. If rawData is available, we use the live-computed
  // regime (which has meZ, impulseZ, full signals arrays). If rawData is
  // not yet loaded, we fall back to the snapshot regime.
  //
  // F-14-d-4 (2026-08-26): compositeHistoryRef maintains a rolling history
  // of growthZ/inflationZ/liquidityZ values across renders. impulseZ
  // requires compositeSeries.length >= deltaPeriod + normPeriod = 65 to
  // produce a non-zero value. Previously the live regime called
  // computeNowcast([growthZ]) (single-element array) — impulseZ was always
  // 0, and 50% of the nowcast signal was lost. History accumulates during
  // the session and resets when the component unmounts (Pine Script warmup
  // parity). Capped at 90 entries to bound memory.
  const compositeHistoryRef = useRef({
    growth: [],
    inflation: [],
    liquidity: [],
    lastTimestamp: null,
  });

  const liveRegime = useMemo(() => {
    if (!rawData) return null;

    const {
      btcPrice = [],
      ethPrice = [],
      ethBtcRatio = [],
      goldPrice = [],
      fearGreed = [],
      btcDominance = [],
      usdtDominance = [],
      btcVolume = [],
      fred = {},
      fredAvailable = false,
      sources = {},
    } = rawData;

    // Compute growth signals
    const growthSignals = computeGrowthSignals({
      btcPrice,
      ethPrice,
      ethBtcRatio,
      fearGreed,
      btcVolume,
      btcDominance,
      usdtDominance,
      fred,
      fredAvailable,
    });
    const growthZ = weightedComposite(growthSignals);
    const growthLabel = classifyGrowthRegime(growthZ);

    // Top growth drivers
    const topGrowthDrivers = growthSignals
      .filter(s => s.value != null)
      .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
      .slice(0, 3)
      .map(s => ({ name: s.name, value: s.value }));

    // Compute inflation signals
    const inflationSignals = computeInflationSignals({
      btcPrice,
      goldPrice,
      usdtDominance,
      fearGreed,
      fred,
      fredAvailable,
    });
    const inflationZ = weightedComposite(inflationSignals);
    const inflationLabel = classifyInflationRegime(inflationZ);

    // Top inflation drivers
    const topInflationDrivers = inflationSignals
      .filter(s => s.value != null)
      .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
      .slice(0, 3)
      .map(s => ({ name: s.name, value: s.value }));

    // Compute liquidity signals
    const liquiditySignals = computeLiquiditySignals({
      btcDominance,
      usdtDominance,
      btcPrice,
      fearGreed,
      ethBtcRatio,
      btcVolume,
      fred,
      fredAvailable,
    });
    const liquidityZ = weightedComposite(liquiditySignals);
    const liquidityLabel = classifyLiquidityRegime(liquidityZ);

    // Top liquidity drivers
    const topLiquidityDrivers = liquiditySignals
      .filter(s => s.value != null)
      .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
      .slice(0, 3)
      .map(s => ({ name: s.name, value: s.value }));

    // F-14-d-4 (2026-08-26): append current Z values to the rolling history
    // ref so computeNowcast has a compositeSeries long enough for impulseZ
    // to produce a non-zero value (requires >= 65 entries). Deduplicate by
    // rawData.lastUpdated so the same data fetch doesn't double-count. Cap
    // at 90 entries to bound memory (matches the snapshot's cap).
    const hist = compositeHistoryRef.current;
    const currentTs = rawData.lastUpdated;
    if (currentTs && currentTs !== hist.lastTimestamp) {
      hist.growth.push(growthZ);
      hist.inflation.push(inflationZ);
      hist.liquidity.push(liquidityZ);
      hist.lastTimestamp = currentTs;
      if (hist.growth.length > 90) {
        hist.growth = hist.growth.slice(-90);
        hist.inflation = hist.inflation.slice(-90);
        hist.liquidity = hist.liquidity.slice(-90);
      }
    }

    // Now compute nowcasts with the full history (not [growthZ] single-element).
    // F-14-d-4: impulseZ now has a chance to be non-zero once history >= 65.
    // F-14-d-8: computeNowcast returns { meZ, impulseZ, nowcast, score } — the
    // score field is meScore (zToScore of meZ), needed by CompositeGauge's
    // "Comp" column which previously always showed 50.0 because score wasn't
    // propagated through the snapshot/live merge below.
    const growthNowcast = computeNowcast(hist.growth);
    const inflationNowcast = computeNowcast(hist.inflation);
    const liquidityNowcast = computeNowcast(hist.liquidity);

    // Classify regime
    const { quadrant, liquidity, label } = classifyRegime(
      growthNowcast.nowcast,
      inflationNowcast.nowcast,
      liquidityNowcast.nowcast
    );

    // Grand composite
    const grandComposite = computeGrandComposite(
      growthNowcast.nowcast,
      inflationNowcast.nowcast,
      liquidityNowcast.nowcast
    );

    // TOTAL3ES signals
    const ultra6 = computeUltra6(
      { btcPrice, ethPrice, btcDominance, ethBtcRatio },
      growthNowcast.nowcast,
      liquidityNowcast.meZ,
      quadrant,
      liquidity
    );

    const ob1 = computeOB1Signals({
      ethPrice,
      btcPrice,
      btcVolume,
      usdtDominance,
      ethBtcRatio,
    });

    const core8Score = computeCore8Score(ultra6);
    const core9Score = computeCore9Score({ btcPrice, ethPrice }, growthSignals);
    const allocation = computeAllocation(ultra6, ob1, core9Score, btcPrice);

    // Total signal count
    const totalSignals = growthSignals.length + inflationSignals.length + liquiditySignals.length;
    // When FRED is unavailable, count only signals that don't require FRED data.
    // The optional `requiresFred` flag is set on signals that depend on FRED
    // series (M2, Fed balance sheet, etc.). Signals without the flag are
    // counted as FRED-independent.
    const fredSignals = fredAvailable
      ? totalSignals
      : growthSignals.filter(s => !s.requiresFred).length;

    // Persist regime quadrant history to localStorage — BUT only if the
    // server snapshot doesn't already have today's entry.
    //
    // This localStorage is a FALLBACK for when the snapshot fetch fails
    // (MacroCharts + RegimeCard fall back to it). The server snapshot is
    // authoritative (computed every 4h with full signal inputs). If the
    // server already has today's entry, we DON'T overwrite localStorage
    // with live values — that would create a disagreement between the
    // displayed (snapshot) verdicts and the fallback (localStorage) data.
    //
    // If the server hasn't run today yet (no entry for today's date),
    // we persist the live values so the fallback has something current.
    // This is safe — we're only adding today's intraday entry, not
    // replacing the historical series.
    try {
      const historyKey = 'trendscan_regime_history';
      const existing = JSON.parse(localStorage.getItem(historyKey) || '[]');
      const today = new Date().toISOString().split('T')[0];
      const alreadyHasToday = existing.some(h => h.date === today);

      // Check if the server snapshot has today's entry — if it does,
      // sync localStorage to match the server (authoritative) rather
      // than persisting live values that might disagree.
      const serverHistory = snapshot?.regime_history || [];
      const serverHasToday = serverHistory.some(h => h.date === today);

      if (serverHasToday) {
        // Server has today — sync localStorage to the server's values so
        // the fallback matches the displayed verdicts. Only update if
        // localStorage is missing today or has a different quadrant.
        const serverToday = serverHistory.find(h => h.date === today);
        const localToday = existing.find(h => h.date === today);
        if (!localToday || localToday.quadrant !== serverToday.quadrant) {
          // Replace or add today's entry with server values
          const filtered = existing.filter(h => h.date !== today);
          filtered.push({
            date: today,
            quadrant: serverToday.quadrant,
            growth: serverToday.growth,
            inflation: serverToday.inflation,
            liquidity: serverToday.liquidity,
            growthNowcast: serverToday.growthNowcast,
            inflationNowcast: serverToday.inflationNowcast,
            liquidityNowcast: serverToday.liquidityNowcast,
          });
          localStorage.setItem(historyKey, JSON.stringify(filtered.slice(-90)));
        }
      } else if (!alreadyHasToday) {
        // Server doesn't have today AND localStorage doesn't have today —
        // persist the live values as an intraday fallback. This is the
        // only case where live values go into localStorage.
        existing.push({
          date: today,
          quadrant,
          growth: growthLabel,
          inflation: inflationLabel,
          liquidity: liquidityLabel,
          growthNowcast: Math.round(growthNowcast.nowcast * 10) / 10,
          inflationNowcast: Math.round(inflationNowcast.nowcast * 10) / 10,
          liquidityNowcast: Math.round(liquidityNowcast.nowcast * 10) / 10,
        });
        localStorage.setItem(historyKey, JSON.stringify(existing.slice(-90)));
      }
    } catch (e) {
      console.warn('[MacroRegime] history persist failed:', e.message);
    }

    return {
      quadrant,
      liquidity,
      label,
      grandComposite,
      growth: {
        ...growthNowcast,
        label: growthLabel,
        signals: growthSignals,
        topDrivers: topGrowthDrivers,
      },
      inflation: {
        ...inflationNowcast,
        label: inflationLabel,
        signals: inflationSignals,
        topDrivers: topInflationDrivers,
      },
      liquidityData: {
        ...liquidityNowcast,
        label: liquidityLabel,
        signals: liquiditySignals,
        topDrivers: topLiquidityDrivers,
      },
      ultra6,
      ob1,
      core8Score,
      core9Score,
      allocation,
      fredAvailable,
      totalSignals,
      sources,
      btcPrice,
      lastUpdated: new Date().toISOString(),
    };
  }, [rawData]);

  // FINAL REGIME SELECTION — snapshot-first, live-updates the display fields.
  //
  // The snapshot (server-side, computed every 4h with full signal inputs) is
  // AUTHORITATIVE for verdicts: quadrant, labels, allocation, ultra6, ob1.
  // The live computation enriches the display with meZ, impulseZ, and the
  // full signals arrays (which the snapshot doesn't store in full).
  //
  // This ensures the displayed tables always match the snapshot's verdicts,
  // while still showing fresh nowcast values and signal details from the
  // live fetch. The live refresh UPDATES the display — it does NOT wipe the
  // server-side verdicts or revert to the old issue of differing computations.
  const regime = useMemo(() => {
    // If no snapshot data at all, use live (or null if neither available)
    if (!snapshotRegime) return liveRegime;

    // If no live data yet, use snapshot as-is
    if (!liveRegime) return snapshotRegime;

    // MERGE: start with snapshot (authoritative verdicts), then overlay
    // live-only display fields (meZ, impulseZ, score, full signals arrays).
    //
    // F-14-d-8 (2026-08-26): propagate `score` from the live regime through
    // the merge. Previously the snapshot's growth/inflation/liquidityData
    // objects didn't include a `score` field, and the merge didn't overlay
    // it, so the CompositeGauge's "Comp" column always displayed 50.0
    // (zToScore(0) = 50). Now the live regime's score (zToScore of the
    // current composite meZ) is overlaid on the snapshot, so "Comp"
    // reflects the actual growth/inflation/liquidity composite strength.
    return {
      ...snapshotRegime,
      // Live-enriched display fields (don't affect verdicts):
      growth: {
        ...snapshotRegime.growth,
        meZ: liveRegime.growth?.meZ ?? snapshotRegime.growth.meZ,
        impulseZ: liveRegime.growth?.impulseZ ?? snapshotRegime.growth.impulseZ,
        score: liveRegime.growth?.score ?? snapshotRegime.growth.score ?? 50,
        // Use live signals array for the CompositeGauge's signal list display
        // (snapshot only stores topDrivers, not the full array)
        signals: liveRegime.growth?.signals?.length > 0
          ? liveRegime.growth.signals
          : snapshotRegime.growth.signals,
      },
      inflation: {
        ...snapshotRegime.inflation,
        meZ: liveRegime.inflation?.meZ ?? snapshotRegime.inflation.meZ,
        impulseZ: liveRegime.inflation?.impulseZ ?? snapshotRegime.inflation.impulseZ,
        score: liveRegime.inflation?.score ?? snapshotRegime.inflation.score ?? 50,
        signals: liveRegime.inflation?.signals?.length > 0
          ? liveRegime.inflation.signals
          : snapshotRegime.inflation.signals,
      },
      liquidityData: {
        ...snapshotRegime.liquidityData,
        meZ: liveRegime.liquidityData?.meZ ?? snapshotRegime.liquidityData.meZ,
        impulseZ: liveRegime.liquidityData?.impulseZ ?? snapshotRegime.liquidityData.impulseZ,
        score: liveRegime.liquidityData?.score ?? snapshotRegime.liquidityData.score ?? 50,
        signals: liveRegime.liquidityData?.signals?.length > 0
          ? liveRegime.liquidityData.signals
          : snapshotRegime.liquidityData.signals,
      },
      // Live BTC price for the SignalTable's "BTC above MA50" display
      btcPrice: liveRegime.btcPrice || snapshotRegime.btcPrice,
      // Keep live sources/fredAvailable for the SourceBadge + FredNotice
      fredAvailable: liveRegime.fredAvailable ?? snapshotRegime.fredAvailable,
      sources: liveRegime.sources || snapshotRegime.sources,
      totalSignals: liveRegime.totalSignals || snapshotRegime.totalSignals,
      // Mark as merged (for debugging — not currently displayed)
      fromSnapshot: true,
      lastUpdated: liveRegime.lastUpdated,
    };
  }, [snapshotRegime, liveRegime]);

  // Seasonality (from Ken French data in snapshot)
  const seasonality = useMemo(() => {
    // Field is 'ken_french' in snapshot.json (snake_case from build_snapshot.js)
    // (camelCase fallback kept for legacy snapshots)
    const snapAny = /** @type {any} */ (rawData);
    const kf = snapAny?.ken_french || snapAny?.kenFrench;
    if (!kf || !kf.length) return null;
    return computeSeasonality(kf);
  }, [rawData]);

  // Loading state — only show full-page spinner if we have NO data at all
  // (not even snapshot). If snapshotRegime is available, render the page
  // immediately with snapshot data; the live fetch will update it in-place.
  if (isLoading && !regime) {
    return (
      <div className="min-h-screen pb-16" style={{ background: 'var(--scanner-bg)', fontFamily: 'IBM Plex Mono, monospace' }}>
        <div className="px-5 md:px-8 pt-4">
          {/* Header */}
          <div className="mb-6">
            <div className="flex items-center gap-3 mb-2">
              <div className="w-1 h-5 rounded-full" style={{ background: 'var(--scanner-accent)' }} />
              <h1 className="text-[14px] font-bold tracking-[0.15em]" style={{ color: 'var(--scanner-text)' }}>
                MACRO REGIME
              </h1>
            </div>
            <p className="text-[11px]" style={{ color: 'var(--scanner-text3)' }}>
              MMM Macro Suite · Growth × Inflation × Liquidity · 8-Regime Classifier
            </p>
          </div>
          <LoadingState />
        </div>
      </div>
    );
  }

  // Error state
  if (error) {
    return (
      <div className="min-h-screen pb-16" style={{ background: 'var(--scanner-bg)', fontFamily: 'IBM Plex Mono, monospace' }}>
        <div className="px-5 md:px-8 pt-4">
          <div className="mb-6">
            <div className="flex items-center gap-3 mb-2">
              <div className="w-1 h-5 rounded-full" style={{ background: 'var(--scanner-accent)' }} />
              <h1 className="text-[14px] font-bold tracking-[0.15em]" style={{ color: 'var(--scanner-text)' }}>
                MACRO REGIME
              </h1>
            </div>
          </div>
          <ErrorState error={error} />
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen pb-16" style={{ background: 'var(--scanner-bg)', fontFamily: 'IBM Plex Mono, monospace' }}>
      <div className="px-5 md:px-8 pt-4">
        {/* Header */}
        <div className="flex items-center justify-between mb-6">
          <div>
            <div className="flex items-center gap-3 mb-2">
              <div className="w-1 h-5 rounded-full" style={{ background: 'var(--scanner-accent)' }} />
              <h1 className="text-[14px] font-bold tracking-[0.15em]" style={{ color: 'var(--scanner-text)' }}>
                MACRO REGIME
              </h1>
            </div>
            <p className="text-[10px]" style={{ color: 'var(--scanner-text3)' }}>
              MMM Macro Suite · Growth × Inflation × Liquidity · 8-Regime Classifier
            </p>
          </div>
          <SourceBadge sources={regime?.sources} />
        </div>

        {/* Day-over-day change banner (shows what shifted since last visit) */}
        <ChangeBanner regime={regime} />

        {/* Snapshot freshness alert — silent when fresh, amber/red when stale */}
        <FreshnessBanner generatedAt={snapshot?.generated_at} contextLabel="macro" />

        {/* FactorWatch narrative banner (shakeout / junk rally signals) */}
        {FW_REGIME_ENABLED && MacroNarrativeBanner && (
          <FwSuspense fallback={null}><MacroNarrativeBanner /></FwSuspense>
        )}

        {/* Data coverage notice */}
        {!regime?.fredAvailable && (
          <FredNotice
            fredAvailable={regime?.fredAvailable}
            activeSignals={regime?.totalSignals || 0}
          />
        )}

        {/* Top row: Regime Card + Allocation Panel */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 mb-6">
          <RegimeCard regime={regime} />
          <AllocationPanel regime={regime} />
          {/* Grand Composite Card */}
          <div
            className="rounded-lg p-5"
            style={{ background: 'var(--scanner-bg2)', border: '1px solid var(--scanner-border2)' }}
          >
            <div className="text-[9px] font-bold tracking-[0.15em] uppercase mb-4" style={{ color: 'var(--scanner-text3)' }}>
              GRAND COMPOSITE
            </div>
            <div className="text-center mb-4">
              <span className="text-[48px] font-bold tabular-nums" style={{ color: 'var(--scanner-accent)' }}>
                {regime?.grandComposite?.toFixed(1) ?? '—'}
              </span>
              <span className="text-[18px]" style={{ color: 'var(--scanner-text3)' }}>/100</span>
            </div>
            {/* Nowcast bar */}
            <div className="h-2 rounded-sm overflow-hidden mb-4" style={{ background: 'var(--scanner-border)' }}>
              <div
                className="h-full transition-all duration-500"
                style={{
                  width: `${Math.min(100, regime?.grandComposite || 50)}%`,
                  background: 'var(--scanner-accent)',
                }}
              />
            </div>
            {/* Weights */}
            <div className="text-[9px] space-y-2" style={{ color: 'var(--scanner-text3)' }}>
              <div className="flex justify-between">
                <span>Growth (33%)</span>
                <span className="tabular-nums">{regime?.growth?.nowcast?.toFixed(1) ?? '—'}</span>
              </div>
              <div className="flex justify-between">
                <span>Inflation (33%)</span>
                <span className="tabular-nums">{regime?.inflation?.nowcast?.toFixed(1) ?? '—'}</span>
              </div>
              <div className="flex justify-between">
                <span>Liquidity (34%)</span>
                <span className="tabular-nums">{regime?.liquidityData?.nowcast?.toFixed(1) ?? '—'}</span>
              </div>
            </div>
          </div>
        </div>

        {/* Environment temperature + CBOE P/C */}
        <EnvironmentPanel />

        {/* Three Composite Gauges */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-6">
          <CompositeGauge
            label="GROWTH"
            data={regime?.growth || {}}
            regimeBand={['RECESSIONARY', 'NEUTRAL', 'EXPANSION', 'BOOM']}
          />
          <CompositeGauge
            label="INFLATION"
            data={regime?.inflation || {}}
            regimeBand={['DISINFLATION', 'NEUTRAL', 'REINFLATION', 'HOT']}
          />
          <CompositeGauge
            label="LIQUIDITY"
            data={regime?.liquidityData || {}}
            regimeBand={['TIGHT', 'NEUTRAL', 'LOOSE', 'VERY LOOSE']}
          />
        </div>

        {/* Charts */}
        <div className="mb-6">
          <MacroCharts regime={regime} />
        </div>

        {/* FactorWatch Cross-Asset Divergence Chart */}
        {FW_REGIME_ENABLED && CrossAssetDivergenceChart && (
          <div className="mb-6">
            <FwSuspense fallback={null}><CrossAssetDivergenceChart /></FwSuspense>
          </div>
        )}

        {/* Seasonality Baselines (Ken French) */}
        {seasonality && (
          <div className="mb-6 rounded-lg p-5" style={{ background: 'var(--scanner-bg2)', border: '1px solid var(--scanner-border2)' }}>
            <div className="text-[9px] font-bold tracking-[0.15em] uppercase mb-3" style={{ color: 'var(--scanner-text3)' }}>
              Seasonality Baselines (Ken French, current month)
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {['market', 'smb', 'hml'].map(factor => {
                const baseline = getCurrentMonthBaseline(seasonality, factor);
                const factorName = { market: 'US Market', smb: 'Size (SMB)', hml: 'Value (HML)' }[factor];
                return (
                  <div key={factor} className="text-[10px]">
                    <div className="text-[9px] uppercase tracking-wider mb-1" style={{ color: 'var(--scanner-text3)' }}>{factorName}</div>
                    <div style={{ color: 'var(--scanner-text2)' }}>
                      {formatSeasonalityBaseline(baseline, 'trailing_30y')}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="text-[8px] mt-3" style={{ color: 'var(--scanner-text3)', opacity: 0.6 }}>
              Source: Ken French Data Library (F-F Research Data Factors). Trailing 30y window.
              Definition differs from our crypto universe; for seasonal baseline context only.
            </div>
          </div>
        )}

        {/* Signal Table */}
        <div className="mb-6">
          <SignalTable regime={regime} />
        </div>

        {/* Footer */}
        <div className="text-[8px] leading-relaxed pt-4 border-t" style={{ borderColor: 'var(--scanner-border2)', color: 'var(--scanner-text3)', opacity: 0.6 }}>
          <strong>Methodology:</strong> Adaptive Z-Score (60% short-term / 40% long-term, 90/365 day lookback) ·
          0-100 Nowcast conversion (z→50+(z×10)) ·
          8-Regime Classifier (Growth × Inflation × Liquidity) ·
          TOTAL3ES Allocation (Ultra6 ≥4 AND OB1 ≥3) ·
          Season aliases: SPRING=GOLDILOCKS, SUMMER=OVERHEAT, FALL=STAGFLATION, WINTER=CONTRACTION ·
          Data: FRED + Binance + Kraken + CoinGecko + Alternative.me
        </div>

        {/* Last updated */}
        {dataUpdatedAt && (
          <div className="text-[8px] mt-2" style={{ color: 'var(--scanner-text3)', opacity: 0.4 }}>
            Last refresh: {new Date(dataUpdatedAt).toLocaleString('en-US')}
          </div>
        )}
      </div>
    </div>
  );
}
