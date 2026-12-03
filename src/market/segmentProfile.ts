// MCX M1 — the per-segment PROFILE: the time and exchange rules a consumer used to pick with
// `kind === "FUT"` (03 §3.1 "The rule that makes this safe").
//
// The NSE_EQ and NSE_FUT profiles REPRODUCE TODAY'S CONSTANTS BYTE FOR BYTE — each member delegates to
// the function the code called before (src/execution/eodTimes.ts, NFO_SL_LIMIT_GAP_MAX_PCT), so the
// consumers moved here changed nothing for NSE (tests/unit/mcx.segment.test.ts checks every minute).
//
// The MCX_FUT profile is DEFINED BUT UNUSED in M1. Its per-date times are null — "not known in this
// build" — and every consumer treats null as fail-closed (no square-off at an NSE time, no repricing,
// no lapse). HOOK POINTS (one place each, marked "MCX M2 hook" / "MCX M6 hook" below):
//   • squareOffWindow(settings, date) → M2's per-segment square-off (MCX offsets before Angel's cut-off,
//     DST and devolvement days; src/util/segmentTimes.ts squareOffWindowFor("MCX_FUT", …));
//   • dayOrderLapse(date) → M2's dayOrderLapse("MCX_FUT", date) (the MCX close of that date);
//   • inOrderBlock / inRearmHold → M2's orderBlocks("MCX_FUT", date) (none known: 02 §4);
//   • slLimitGapMaxPct → M6, from 02 and the M0 canary (MCX's SL-L rules are unconfirmed).
// MCX_FUT joins SQUARE_OFF_SEGMENTS only in M7, together with its MCX calendar.

import type { InstrumentExchange, Settings } from "../engine/types.ts";
import { inSmartApiEntryBlock, nfoCloseTime, squareOffWindow, type SquareOffWindow } from "../execution/eodTimes.ts";
import { NFO_SL_LIMIT_GAP_MAX_PCT } from "../broker/orderSpec.ts";
import { segmentOf, type Segment, type SegmentInput } from "./segment.ts";

/** The square-off lane / eod_run.segment label of a segment (EQ and FUT are today's stored values). */
export type EodLabel = "EQ" | "FUT" | "MCX";

export type SquareOffSettings = Pick<Settings, "squareOffTime" | "futSquareOffTime">;

export interface SegmentProfile {
  readonly segment: Segment;
  /** The exchanges whose instruments are in this segment. */
  readonly exchanges: readonly InstrumentExchange[];
  /** Futures mechanics (lots, contract snapshot, margin charge, points exits). */
  readonly futures: boolean;
  /** The eod_run.segment value and square-off alert label (NSE: today's "EQ" / "FUT"). */
  readonly eodLabel: EodLabel;
  /** The trading calendar the segment's days come from (M2's MarketCalendar per id). */
  readonly calendar: "NSE" | "MCX";
  /**
   * Our square-off window on IST `date` ("expiryToday": the contract expires today — NSE futures are
   * out by 15:15 at the latest). null = not known in this build: never square off at a guessed time.
   */
  squareOffWindow(settings: SquareOffSettings, date: string, expiryToday?: boolean): SquareOffWindow | null;
  /** Inside a window in which the broker refuses this segment's order entry: send / modify nothing. */
  inOrderBlock(now: Date): boolean;
  /** Inside a window in which a protective re-arm waits (the supervisor's re-arm, the square-off's missed branch). */
  inRearmHold(now: Date): boolean;
  /** When this segment's working DAY orders lapse on IST `date` (the paper book). null = never / not known. */
  dayOrderLapse(date: string): string | null;
  /** The exchange's SL-L limit-gap cap, % of the trigger. null = no cap known (nothing to clamp to). */
  readonly slLimitGapMaxPct: number | null;
}

const NSE_EQ: SegmentProfile = Object.freeze({
  segment: "NSE_EQ",
  exchanges: Object.freeze(["NSE", "BSE"] as const),
  futures: false,
  eodLabel: "EQ",
  calendar: "NSE",
  // Equity has no expiry: today's call never passed one.
  squareOffWindow: (s: SquareOffSettings) => squareOffWindow("EQ", s),
  // SmartAPI refuses ALL order entry 15:15–15:20 (the exit watchdog has always held the whole lane).
  inOrderBlock: (now: Date) => inSmartApiEntryBlock(now),
  // Today's re-arm hold is futures-only: by 15:15 Angel's 15:10 equity RMS has already run. Unchanged.
  inRearmHold: () => false,
  // Equity paper orders carry no DAY validity (unchanged since v1).
  dayOrderLapse: () => null,
  slLimitGapMaxPct: null,
} satisfies SegmentProfile);

const NSE_FUT: SegmentProfile = Object.freeze({
  segment: "NSE_FUT",
  exchanges: Object.freeze(["NFO"] as const),
  futures: true,
  eodLabel: "FUT",
  calendar: "NSE",
  squareOffWindow: (s: SquareOffSettings, _date: string, expiryToday = false) => squareOffWindow("FUT", s, expiryToday),
  inOrderBlock: (now: Date) => inSmartApiEntryBlock(now),
  // A futures re-arm inside SmartAPI's block would be rejected; Angel's 15:20 F&O RMS owns the row.
  inRearmHold: (now: Date) => inSmartApiEntryBlock(now),
  dayOrderLapse: (date: string) => nfoCloseTime(date),
  slLimitGapMaxPct: NFO_SL_LIMIT_GAP_MAX_PCT,
} satisfies SegmentProfile);

const MCX_FUT: SegmentProfile = Object.freeze({
  segment: "MCX_FUT",
  exchanges: Object.freeze(["MCX"] as const),
  futures: true,
  eodLabel: "MCX",
  calendar: "MCX",
  // MCX M2 hook — per-date MCX square-off (offset before Angel's cut-off: 23:15 / 23:40, devolvement
  // days − 45 min; 02 §4.1). Unknown here → null: the square-off pages instead of guessing.
  squareOffWindow: () => null,
  // MCX M2 hook — no SmartAPI order-entry block is documented for MCX (02 §4); NSE's never applies.
  inOrderBlock: () => false,
  inRearmHold: () => false,
  // MCX M2 hook — DAY orders lapse at that date's MCX close (23:30 / 23:55). Unknown here → null.
  dayOrderLapse: () => null,
  // MCX M6 hook — MCX's SL-L limit-gap rule is unconfirmed (02 §5; the M0 canary).
  slLimitGapMaxPct: null,
} satisfies SegmentProfile);

const PROFILES: Readonly<Record<Segment, SegmentProfile>> = Object.freeze({ NSE_EQ, NSE_FUT, MCX_FUT });

export function segmentProfile(seg: Segment): SegmentProfile {
  return PROFILES[seg];
}

/** The profile of an instrument's segment (a snapshot, a broker key, a spec's instrument; null = NSE_EQ). */
export function profileOf(inst: SegmentInput): SegmentProfile {
  return PROFILES[segmentOf(inst)];
}

/**
 * The segments our own end-of-day square-off runs, in order (today's loop: EQ, then FUT). MCX_FUT is
 * added by MCX M7, together with its calendar and Angel's MCX cut-off. Until then an open MCX MIS row is
 * never swept at an NSE time — the square-off pages P1 squareoff_segment_unwired instead.
 */
export const SQUARE_OFF_SEGMENTS: readonly Segment[] = Object.freeze(["NSE_EQ", "NSE_FUT"] as const);

/** The segments whose paper orders carry DAY validity (they lapse at dayOrderLapse), in lapse order. */
export const DAY_ORDER_SEGMENTS: readonly Segment[] = Object.freeze(["NSE_FUT", "MCX_FUT"] as const);
