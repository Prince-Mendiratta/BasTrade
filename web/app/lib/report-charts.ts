// Pure transforms: strategy report rows → chart series.
//
// The Reports charts are drawn from the SAME aggregated rows the strategy table
// shows (CoreStrategyRow[] = positionsRepo.summarizeStrategy). Keeping the
// row→series shaping here (no React, no recharts) means the data each chart
// renders is unit-testable in isolation.
//
// Note on the equity curve: the core sends per-GROUP aggregates, not per-trade
// rows, so the curve is the running cumulative net P&L across groups (a faithful
// derivation from the available data, not an invented per-trade ledger).

import type { CoreStrategyRow } from "@/server/core-data";

export type PnlTone = "profit" | "loss" | "flat";

/** A single categorical bar point (P&L / win-rate / drawdown by group). */
export interface GroupPoint {
  /** Full "symbol · strategy · mode" label (for tooltips / legends). */
  label: string;
  /** Short "symbol·strategy" key for a crowded x-axis. */
  short: string;
  value: number;
  tone: PnlTone;
}

/** A point on the cumulative equity curve. */
export interface EquityPoint {
  label: string;
  /** This group's net P&L (the step). */
  delta: number;
  /** Running cumulative net P&L up to and including this group. */
  equity: number;
}

function tone(n: number): PnlTone {
  if (!Number.isFinite(n) || n === 0) return "flat";
  return n > 0 ? "profit" : "loss";
}

/** "RELIANCE · ema-cross · live · long"; the null-strategy bucket renders as "default". */
export function groupLabel(r: CoreStrategyRow): string {
  return `${r.symbol} · ${r.strategyId ?? "default"} · ${r.mode} · ${r.side === "SHORT" ? "short" : "long"}`;
}

/** "RELIANCE·ema-cross" (long) / "RELIANCE·ema-cross·short" — compact, for an x-axis tick. */
export function groupShort(r: CoreStrategyRow): string {
  const base = `${r.symbol}·${r.strategyId ?? "default"}`;
  return r.side === "SHORT" ? `${base}·short` : base;
}

/** Net P&L per group (signed), with a tone flag for colour. */
export function pnlByGroupSeries(rows: readonly CoreStrategyRow[]): GroupPoint[] {
  return rows.map((r) => ({
    label: groupLabel(r),
    short: groupShort(r),
    value: r.netPnl,
    tone: tone(r.netPnl),
  }));
}

/** Win-rate per group as a 0..100 percentage. */
export function winRateSeries(rows: readonly CoreStrategyRow[]): GroupPoint[] {
  return rows.map((r) => ({
    label: groupLabel(r),
    short: groupShort(r),
    value: Math.round(r.winRate * 1000) / 10,
    tone: "flat" as const,
  }));
}

/** Max drawdown per group, as a positive rupee magnitude. */
export function drawdownSeries(rows: readonly CoreStrategyRow[]): GroupPoint[] {
  return rows.map((r) => ({
    label: groupLabel(r),
    short: groupShort(r),
    value: Math.abs(r.maxDrawdown),
    tone: "loss" as const,
  }));
}

/**
 * True when the visible rows include BOTH a paper and a live group. The blended
 * "Total" row, blended win-rate, and the cumulative-P&L line then mix simulated
 * (paper) with real (live) P&L, so callers should surface a caveat. Filter by a
 * single mode for a lane-pure view.
 */
export function spansBothLanes(rows: readonly CoreStrategyRow[]): boolean {
  let hasPaper = false;
  let hasLive = false;
  for (const r of rows) {
    if (r.mode === "paper") hasPaper = true;
    else if (r.mode === "live") hasLive = true;
    if (hasPaper && hasLive) return true;
  }
  return false;
}

/** The shared caveat copy for a blended (paper + live) view. */
export const BLEND_CAVEAT =
  "Totals blend paper + live lanes — filter by mode for a single-lane view.";

/** Cumulative net P&L across groups (running equity total). */
export function equityCurveSeries(rows: readonly CoreStrategyRow[]): EquityPoint[] {
  let running = 0;
  return rows.map((r) => {
    running += r.netPnl;
    return { label: groupShort(r), delta: r.netPnl, equity: running };
  });
}

/** Headline totals across all visible groups (blended win-rate over total trades). */
export function reportTotals(rows: readonly CoreStrategyRow[]): {
  trades: number;
  wins: number;
  losses: number;
  netPnl: number;
  grossPnl: number;
  winRatePct: number;
} {
  const totals = rows.reduce(
    (acc, r) => {
      acc.trades += r.trades;
      acc.wins += r.wins;
      acc.losses += r.losses;
      acc.netPnl += r.netPnl;
      acc.grossPnl += r.grossPnl;
      return acc;
    },
    { trades: 0, wins: 0, losses: 0, netPnl: 0, grossPnl: 0 },
  );
  const winRatePct = totals.trades > 0 ? Math.round((totals.wins / totals.trades) * 1000) / 10 : 0;
  return { ...totals, winRatePct };
}
