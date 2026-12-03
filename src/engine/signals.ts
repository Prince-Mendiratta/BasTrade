// Trading rules v3 — pure helpers for GO LONG / GO SHORT / EXIT signals (docs/specs/trading-decisions-
// v3-signals.md). No I/O, no clock: decide() passes everything in.
//
// A CLOSE — an EXIT, or the close half of a reversal — reduces risk, so none of the ENTRY gates apply
// to it (kill switch, capital confirmation, daily-loss halt, lockout, the symbol's enabled flag, the
// last-entry time, caps, the price band). It is refused only when it cannot be done safely:
//   exit_strategy_mismatch     another indicator (strategyId) opened the position
//   exit_older_than_position   the position came from the SAME or a LATER bar than the alert (a late
//                              EXIT must never close a newer position) — or the order cannot be proven.
//                              Same-bar tie-break: an EXIT (not a reversal's close) on the opening
//                              alert's own bar closes when its firedAt is >= SAME_BAR_EXIT_MIN_GAP_MS
//                              (2 s) after that alert's (a strategy's intrabar stop exit)
//   (a PENDING entry is not refused: the caller cancels the working entry, then closes what filled)
//   outside_hours              the exchange is closed (outside tradingStart..tradingEnd; an MCX symbol:
//                              outside MCX's session up to M2's latestSquareOff — src/engine/mcx.ts)

import type { Action, CloseTarget, ExitSpec, OpenPosition, PositionSide, Signal, SignalMode, SkipReason, SymbolConfig } from "./types.ts";

/** The broker stop of a v3 symbol, in points from the entry fill, unless the symbol sets slPoints. */
export const DEFAULT_V3_STOP_POINTS = 30;

/**
 * Review MED-2 — an EQUITY v3 stop wider than this % of the price is refused (invalid_exit_config;
 * the dashboard refuses it at save time when it knows the LTP): 30 points on a ₹25 stock would be a
 * stop at or below zero, placed and flattened at once.
 */
export const MAX_V3_EQ_STOP_PCT = 10;

const SIGNAL_MODES: readonly SignalMode[] = ["v2_entry_only", "v3_long_short_exit"];

/** Is `mode` a value the engine knows (absent = v2)? Anything else is refused, never guessed. */
export function knownSignalMode(mode: unknown): boolean {
  return mode === undefined || (SIGNAL_MODES as readonly unknown[]).includes(mode);
}

/** Does this symbol trade the v3 rules (GO LONG / GO SHORT / EXIT with reversal)? */
export function isV3(cfg: Pick<SymbolConfig, "signalMode">): boolean {
  return cfg.signalMode === "v3_long_short_exit";
}

/** A wire action the engine accepts: BUY, SELL or EXIT. */
export function isSignalAction(a: unknown): a is Signal["action"] {
  return a === "BUY" || a === "SELL" || a === "EXIT";
}

/**
 * TradingView's `{{exchange}}` of a DELAYED chart ends in "_DL" or "_DLY" (e.g. "NSE_DLY"; TradingView's
 * placeholder help names both, MCX research 02 §8.2 [M33]): its signals are 15 minutes late. Case- and
 * whitespace-insensitive; absent / non-string = not delayed.
 */
export function isDelayedExchange(exchange: unknown): boolean {
  return typeof exchange === "string" && /_DLY?$/i.test(exchange.trim());
}

const isPos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/**
 * A `{{time}}` bar time as epoch ms: ISO-8601 (TradingView's format), or epoch digits (13 = ms,
 * 10 = seconds). NaN when unreadable.
 */
export function barTimeMs(v: string | null | undefined): number {
  if (typeof v !== "string") return Number.NaN;
  const t = v.trim();
  if (/^\d{13}$/.test(t)) return Number(t);
  if (/^\d{10}$/.test(t)) return Number(t) * 1000;
  return Date.parse(t);
}

/**
 * The exit spec of a v3 symbol, or null when unusable (→ invalid_exit_config): ALWAYS a points stop
 * (slPoints, default 30) — the symbol's % exit mode is ignored — and no target unless targetMode is
 * "fixed" (then targetPoints > 0 is required).
 */
export function v3ExitSpec(cfg: SymbolConfig): ExitSpec | null {
  const sl = cfg.slPoints ?? DEFAULT_V3_STOP_POINTS;
  if (!isPos(sl)) return null;
  const targetMode = cfg.targetMode ?? "none";
  if (targetMode === "none") return { mode: "points", sl, target: 0, noTarget: true };
  if (targetMode === "fixed" && isPos(cfg.targetPoints)) return { mode: "points", sl, target: cfg.targetPoints };
  return null;
}

/** The active (open or pending) position a symbol's alert acts on: by symbol, or (FUT) underlying. */
export function positionFor(open: readonly OpenPosition[], cfg: SymbolConfig): OpenPosition | undefined {
  const isFut = cfg.kind === "FUT";
  const underlying = cfg.underlying ?? cfg.symbol;
  // MCX M5 — a close is routed by exchange and, on MCX, by TICKER:
  //   • an MCX symbol acts on its OWN row only (its config key). MCX:CRUDEOIL1! and MCX:CRUDEOIL2! both
  //     trade CRUDEOIL, but one ticker's EXIT / opposite signal never closes or reverses the other's
  //     position: the opposite signal falls to the entry path (gate 9: position_exists), the EXIT finds
  //     nothing of its own (exit_no_position). The lead's guard; one position per underlying still holds
  //     at gate 9;
  //   • a non-MCX symbol never matches an MCX row by underlying (a bare CRUDEOIL row's EXIT must never
  //     close the MCX position); NSE / NFO keep F2's underlying match among themselves. A row whose
  //     exchange is unknown (a legacy snapshot-less row) is a non-MCX one, as it was before MCX existed.
  if (cfg.exchange === "MCX") return open.find((p) => p.symbol === cfg.symbol);
  return open.find((p) => p.symbol === cfg.symbol || (isFut && p.exchange !== "MCX" && (p.underlying ?? p.symbol) === underlying));
}

/**
 * The same-bar EXIT tie-break: an EXIT on the opening alert's own bar closes only when it fired
 * ({{timenow}}) at least this long after that alert. The indicator's EXIT + GO SHORT pair fires on one
 * bar close (~1 s apart, {{timenow}} has second resolution) and stays refused; a strategy's intrabar
 * stop / trailing exit fires later in the bar.
 */
export const SAME_BAR_EXIT_MIN_GAP_MS = 2_000;

/**
 * May an EXIT close a position whose opening alert carries the EXIT's own bar time? Only an EXIT (a
 * reversal's close half keeps the strict rule), only with the position's bar time known, and only when
 * both firedAt values read and the EXIT's is SAME_BAR_EXIT_MIN_GAP_MS or more after the opening alert's.
 */
function sameBarExitAllowed(signal: Signal, pos: OpenPosition): boolean {
  if (signal.action !== "EXIT" || !pos.signalBarTime) return false;
  const exitFired = barTimeMs(signal.firedAt);
  const openFired = barTimeMs(pos.signalFiredAt);
  return Number.isFinite(exitFired) && Number.isFinite(openFired) && exitFired - openFired >= SAME_BAR_EXIT_MIN_GAP_MS;
}

/** The position side an entry action opens. */
export function sideOfAction(action: Action): PositionSide {
  return action === "SELL" ? "SHORT" : "LONG";
}

/**
 * The guards of a close (an EXIT, or a reversal's close half), in order. Returns the SKIP reason,
 * or the position to close. `windowOpen` = the exchange window is open: tradingStart..tradingEnd, or for
 * an MCX symbol MCX's session up to M2's latestSquareOff (decide() picks; mcxCloseWindowOpen).
 */
export function closeGate(
  signal: Signal,
  pos: OpenPosition | undefined,
  windowOpen: boolean,
): { skip: SkipReason } | { close: CloseTarget } {
  if (pos === undefined || pos.id === undefined) return { skip: "exit_no_position" };
  if ((pos.strategyId ?? null) !== (signal.strategyId ?? null)) return { skip: "exit_strategy_mismatch" };
  // A late EXIT never closes a position opened after its bar — nor on the SAME bar: the indicator fires
  // "EXIT (opposite signal)" and "GO SHORT" on one bar close, and if the GO SHORT arrives first the
  // short it opens carries that bar's time; the EXIT is for the position BEFORE it. So the position's
  // bar must be strictly earlier — except an EXIT (not a reversal's close) on the opening alert's own
  // bar that fired SAME_BAR_EXIT_MIN_GAP_MS or more after it (sameBarExitAllowed). Without its bar
  // time, its FILL must precede the alert's bar opening. Unreadable → refused (the order cannot be
  // proven; the stop protects).
  const alertBar = barTimeMs(signal.barTime);
  const posBar = pos.signalBarTime ? barTimeMs(pos.signalBarTime) : pos.openedAt.getTime();
  if (!Number.isFinite(alertBar) || !Number.isFinite(posBar) || posBar > alertBar) return { skip: "exit_older_than_position" };
  if (posBar === alertBar && !sameBarExitAllowed(signal, pos)) return { skip: "exit_older_than_position" };
  // A PENDING entry (a LIMIT still working, since the order-types batch) is closed too: the caller
  // cancels it (proven) first — whatever filled is protected, then closed.
  if (!windowOpen) return { skip: "outside_hours" };
  return { close: { positionId: pos.id, symbol: pos.symbol, side: pos.side ?? "LONG" } };
}
