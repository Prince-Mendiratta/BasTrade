// Simple-UX — Symbols: the one-click "Add NIFTY futures" preset and the Add dialog's automatic defaults.
// Pure (tests/symbol-presets.test.ts). The preset follows docs/specs/tradingview-alert-setup.md "One
// alert for a strategy": NIFTY1!, one strategy alert (long / short / exit), short ON, a 100-point
// safety-net stop at the broker, no target, near-month band reference, intraday. New symbols start
// on paper (the core's rule).

import type { BandRef, SignalMode } from "@/server/core-data";
import type { SymbolConfigInput } from "@/server/core-mutations";
import { UNDERLYINGS } from "@/lib/futures";

export const NIFTY_PRESET_SYMBOL = "NIFTY1!";

export const NIFTY_FUTURES_PRESET: SymbolConfigInput = {
  symbol: NIFTY_PRESET_SYMBOL,
  enabled: true,
  product: "MIS",
  qty: 0,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 1,
  bandUpperPct: 1,
  kind: "FUT",
  underlying: "NIFTY",
  lots: 1,
  bandRef: "chart_contract",
  exitMode: "pct",
  rollDaysBeforeExpiry: 0,
  signalMode: "v3_long_short_exit",
  slPoints: 100,
  targetMode: "none",
  create: true,
  allowLong: true,
  allowShort: true,
};

/** "NIFTY1!" / "banknifty2!" → the index when it is one we trade; else null. */
export function underlyingFromTicker(ticker: string): string | null {
  const m = /^([A-Z&-]+?)\d*!?$/.exec(ticker.trim().toUpperCase());
  const root = m?.[1] ?? null;
  return root && (UNDERLYINGS as readonly string[]).includes(root) ? root : null;
}

/** A continuous futures ticker (NIFTY1!, CRUDEOIL2!) is charted as the near-month future. */
export function defaultBandRef(ticker: string): BandRef | null {
  return /\d!$/.test(ticker.trim()) ? "chart_contract" : null;
}

/** Futures default to the one strategy alert; shares to entry only. */
export function defaultSignalMode(kind: "EQ" | "FUT" | "MCX"): SignalMode {
  return kind === "EQ" ? "v2_entry_only" : "v3_long_short_exit";
}

/** Long / short / exit needs shorts on (a GO SHORT alert would be skipped otherwise); shorts are MIS only. */
export function defaultAllowShort(signalMode: SignalMode, product: "MIS" | "CNC"): boolean {
  return signalMode === "v3_long_short_exit" && product === "MIS";
}
