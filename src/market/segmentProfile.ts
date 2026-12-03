// MCX M1 — the per-segment PROFILE: the time and exchange rules a consumer used to pick with
// `kind === "FUT"` (03 §3.1 "The rule that makes this safe").
//
// THE TIME SOURCE IS MCX M2's MODEL (src/util/segmentTimes.ts). The NSE_EQ and NSE_FUT members delegate
// to it (squareOffWindowFor, inOrderBlock, dayOrderLapse), whose NSE answers are today's constants byte
// for byte (eodTimes.squareOffWindow, inSmartApiEntryBlock, nfoCloseTime, MARKET_CLOSE) — so the
// consumers moved here changed nothing for NSE (tests/unit/mcx.segment.test.ts checks every 30 s and
// every settings shape against both). NFO's SL-L cap is NFO_SL_LIMIT_GAP_MAX_PCT.
//
// The MCX_FUT profile was DEFINED BUT UNUSED in M1. Its per-date times are null — "not wired in this
// build" — and every consumer treats null as fail-closed (no square-off at an NSE time, no repricing,
// no lapse). HOOK POINTS (one place each, marked "MCX M7 hook" / "MCX M6 hook" below):
//   • squareOffWindow(date, input) → squareOffWindowFor("MCX_FUT", date, input) — WIRED by MCX M7a; the
//     caller passes the trader's MCX offsets in `input.mcx` (M2's SquareOffWindowInput; pending);
//   • dayOrderLapse(date) → dayOrderLapse("MCX_FUT", date) (the MCX close of that date) — WIRED by MCX M6
//     (the paper broker's DAY lapse: a paper MCX stop survives the NSE close);
//   • inOrderBlock / inRearmHold → inOrderBlock("MCX_FUT", at) (no MCX block: 09 §5.3) — already false;
//   • slLimitGapMaxPct → MCX_SL_LIMIT_GAP_MAX_PCT — WIRED by MCX M6 (2%, UNVERIFIED: canary C5).
// MCX_FUT joins the PAPER sweep in M6 (PAPER_SQUARE_OFF_SEGMENTS) and the live SQUARE_OFF_SEGMENTS only in
// M7, together with the evening supervision and Angel's MCX cut-off.

import type { InstrumentExchange } from "../engine/types.ts";
import type { SquareOffWindow } from "../execution/eodTimes.ts";
import { istDate, istHHMM, nseCalendar } from "../util/calendar.ts";
import type { McxCalendar } from "../util/mcxCalendar.ts";
import {
  brokerCutoff,
  dayOrderLapse as segDayOrderLapse,
  inOrderBlock as segInOrderBlock,
  squareOffWindowFor,
  type SegmentCalendars,
  type SquareOffWindowInput,
} from "../util/segmentTimes.ts";
import { MCX_SL_LIMIT_GAP_MAX_PCT, NFO_SL_LIMIT_GAP_MAX_PCT } from "../broker/orderSpec.ts";
import { segmentOf, type Segment, type SegmentInput } from "./segment.ts";

export type { SquareOffWindowInput };

/** The square-off lane / eod_run.segment label of a segment (EQ and FUT are today's stored values). */
export type EodLabel = "EQ" | "FUT" | "MCX";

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
   * Our square-off window on IST `date`. `input` is M2's SquareOffWindowInput: the stored NSE settings,
   * `expiryToday` (an NSE future expiring today is out by 15:15), and — for MCX, from M7 — the trader's
   * MCX offsets. null = not wired in this build: never square off at a guessed time.
   */
  squareOffWindow(date: string, input: SquareOffWindowInput): SquareOffWindow | null;
  /** Inside a window in which the broker refuses this segment's order entry: send / modify nothing. */
  inOrderBlock(now: Date): boolean;
  /** Inside a window in which a protective re-arm waits (the supervisor's re-arm, the square-off's missed branch). */
  inRearmHold(now: Date): boolean;
  /**
   * When this segment's working DAY orders lapse on IST `date` (the session close). null = not wired in
   * this build. Which PAPER orders carry DAY validity is DAY_ORDER_SEGMENTS (equity paper orders do not).
   */
  dayOrderLapse(date: string): string | null;
  /** The exchange's SL-L limit-gap cap, % of the trigger. null = no cap known (nothing to clamp to). */
  readonly slLimitGapMaxPct: number | null;
}

/**
 * The calendars for an NSE question. segmentTimes' NSE answers never read the MCX calendar; this makes
 * that structural — building the MCX calendar (its data, the MCX_* env overrides) can never break an
 * NSE square-off, block or lapse.
 */
const NSE_ONLY: SegmentCalendars = {
  get nse() {
    return nseCalendar();
  },
  get mcx(): McxCalendar {
    throw new Error("segmentProfile: an NSE segment asked for the MCX calendar");
  },
};

const NSE_EQ: SegmentProfile = Object.freeze({
  segment: "NSE_EQ",
  exchanges: Object.freeze(["NSE", "BSE"] as const),
  futures: false,
  eodLabel: "EQ",
  calendar: "NSE",
  // = squareOffWindow("EQ", settings): equity has no expiry, and MCX offsets never move it.
  squareOffWindow: (date: string, input: SquareOffWindowInput) => squareOffWindowFor("NSE_EQ", date, input, NSE_ONLY),
  // SmartAPI refuses ALL order entry 15:15–15:20 (the exit watchdog has always held the whole lane).
  inOrderBlock: (now: Date) => segInOrderBlock("NSE_EQ", now, NSE_ONLY),
  // Today's re-arm hold is futures-only: by 15:15 Angel's 15:10 equity RMS has already run. Unchanged.
  inRearmHold: () => false,
  // The cash close, 15:30. (Equity PAPER orders carry no DAY validity — not in DAY_ORDER_SEGMENTS.)
  dayOrderLapse: (date: string) => segDayOrderLapse("NSE_EQ", date, NSE_ONLY),
  slLimitGapMaxPct: null,
} satisfies SegmentProfile);

const NSE_FUT: SegmentProfile = Object.freeze({
  segment: "NSE_FUT",
  exchanges: Object.freeze(["NFO"] as const),
  futures: true,
  eodLabel: "FUT",
  calendar: "NSE",
  // = squareOffWindow("FUT", settings, expiryToday).
  squareOffWindow: (date: string, input: SquareOffWindowInput) => squareOffWindowFor("NSE_FUT", date, input, NSE_ONLY),
  inOrderBlock: (now: Date) => segInOrderBlock("NSE_FUT", now, NSE_ONLY),
  // A futures re-arm inside SmartAPI's block would be rejected; Angel's 15:20 F&O RMS owns the row.
  inRearmHold: (now: Date) => segInOrderBlock("NSE_FUT", now, NSE_ONLY),
  // = nfoCloseTime(date).
  dayOrderLapse: (date: string) => segDayOrderLapse("NSE_FUT", date, NSE_ONLY),
  slLimitGapMaxPct: NFO_SL_LIMIT_GAP_MAX_PCT,
} satisfies SegmentProfile);

const MCX_FUT: SegmentProfile = Object.freeze({
  segment: "MCX_FUT",
  exchanges: Object.freeze(["MCX"] as const),
  futures: true,
  eodLabel: "MCX",
  calendar: "MCX",
  // MCX M7a — wired to M2's model: squareOffWindowFor("MCX_FUT", date, input), the trader's offsets in
  // input.mcx (default DEFAULT_MCX_EOD_OFFSETS until decided): our square-off = Angel's cut-off − the
  // offset; the deadline = Angel's cut-off (close − 15, or close − 45 on a devolvement day AND on one
  // whose status is "assumed", so square-off retries stop at latestBeforeDeadline(close − 45) then).
  // null on a day MCX does not trade. Read by the supervisor's afterClose and the exit watchdog; MCX is
  // still not in SQUARE_OFF_SEGMENTS (no MCX square-off order until M7 opens the gates).
  squareOffWindow: (date: string, input: SquareOffWindowInput) => squareOffWindowFor("MCX_FUT", date, input),
  // MCX M7 hook — no SmartAPI order-entry block exists for MCX (02 §4; 09 §5.3); NSE's never applies.
  inOrderBlock: () => false,
  // MCX M7 — from Angel's MCX cut-off of the day (close − 15, − 45 on a devolvement day) Angel accepts no
  // fresh intraday order and its RMS owns the row: a re-arm then would only be refused (and cascade into a
  // refused flatten). Before the cut-off, and on a day MCX does not trade, nothing is held.
  inRearmHold: (now: Date) => {
    try {
      const cutoff = brokerCutoff("MCX_FUT", istDate(now));
      return cutoff !== null && istHHMM(now) >= cutoff;
    } catch {
      return false; // the calendar failed: never hold a stop back on a guess
    }
  },
  // MCX M6 — DAY orders lapse at that date's MCX close (23:30 / 23:55; "00:00" on a day MCX is closed).
  dayOrderLapse: (date: string) => segDayOrderLapse("MCX_FUT", date),
  // MCX M6 — MCX's SL-L limit-gap cap is UNVERIFIED (09 U14; canary C5): NSE's 2% as the conservative bound.
  slLimitGapMaxPct: MCX_SL_LIMIT_GAP_MAX_PCT,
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

/**
 * MCX M6 — the segments the PAPER lane's end-of-day sweep runs: the live ones plus MCX_FUT, at the MCX
 * square-off time (M2's window: Angel's cut-off − the offset; 23:00 on a normal winter day). Paper has
 * no Angel cut-off to miss, and without it a paper MCX MIS row would never be squared off. LIVE MCX
 * joins SQUARE_OFF_SEGMENTS in M7 (evening supervision, the session, the missed branch).
 */
export const PAPER_SQUARE_OFF_SEGMENTS: readonly Segment[] = Object.freeze(["NSE_EQ", "NSE_FUT", "MCX_FUT"] as const);

/** The segments whose PAPER orders carry DAY validity (they lapse at dayOrderLapse), in lapse order. */
export const DAY_ORDER_SEGMENTS: readonly Segment[] = Object.freeze(["NSE_FUT", "MCX_FUT"] as const);
