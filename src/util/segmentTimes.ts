// MCX M2 — THE per-segment time model (pure: no I/O, no clock). Nothing calls it yet: M1 (the
// segment seam) and M7 (live wiring across the evening) move the time consumers onto it.
//
// A SEGMENT is an (exchange, instrument class) with its own calendar, session, broker cut-off,
// order blocks and DAY-order lapse:
//
//   | per date            | NSE_EQ           | NSE_FUT                    | MCX_FUT                              |
//   |---------------------|------------------|----------------------------|--------------------------------------|
//   | calendar            | NSE              | NSE                        | MCX (src/util/mcxCalendar.ts)        |
//   | sessions            | 09:15–15:30      | 09:15–nfoCloseTime(date)   | 09:00–23:30/23:55, holiday halves    |
//   | brokerCutoff        | 15:10            | 15:20                      | close − 15 min (− 45 on devolvement) |
//   | orderBlocks         | [15:15, 15:20)   | [15:15, 15:20)             | none (MCX has no auction)            |
//   | squareOffDeadline   | 15:10            | 15:15                      | = brokerCutoff                       |
//   | dayOrderLapse       | 15:30            | nfoCloseTime(date)         | the day's close ("00:00" if closed)  |
//
// THE NSE RULE: every NSE value is today's, byte for byte (the NSE functions delegate to
// src/execution/eodTimes.ts and the NSE calendar; tests/unit/segmentTimes.test.ts checks each
// against them). NSE values are DATE-INDEPENDENT constants, as today; only MCX_FUT answers null on a
// day it does not trade (or has no data for).
//
// THE MCX RULE: our square-off and last entry are OFFSETS BEFORE ANGEL'S CUT-OFF, resolved to clock
// times per date (mcxDayTimes). The close moves 25 minutes at each US DST switch and the cut-off a
// further 30 minutes on option-devolvement days, so a fixed clock time is right on some dates and
// late on others; an offset is right on every date. THE OFFSETS ARE THE TRADER'S DECISION
// (03-mcx-code-impact.md §7 item 4); DEFAULT_MCX_EOD_OFFSETS only proposes values.
//
// THE DAY RULE: no session of any segment crosses midnight (asserted by the calendars and tested),
// so the IST date stays the trading-day key. A loss BOOKED after midnight belongs to the trading
// date of the EXIT (tradingDateOf), not to the booking's IST date.

import type { Settings } from "../engine/types.ts";
import {
  ANGEL_EQ_MIS_SQUAREOFF,
  ANGEL_FO_MIS_SQUAREOFF,
  DEFAULT_SQUAREOFF_DEADLINE_MARGIN_S,
  FUT_SQUAREOFF_LATEST,
  SMARTAPI_ENTRY_BLOCK_FROM,
  SMARTAPI_ENTRY_BLOCK_UNTIL,
  latestBeforeDeadline,
  latestSquareOffTime,
  nfoCloseTime,
  squareOffWindow,
  validateEodOrder,
  type SquareOffWindow,
} from "../execution/eodTimes.ts";
import { MARKET_CLOSE, addDays, istDate, istHHMM, nseCalendar, type TradingCalendar } from "./calendar.ts";
import { mcxCalendar, type DevolvementStatus, type McxCalendar, type McxCloseRegime } from "./mcxCalendar.ts";
import { hhmmToMinutes, inSessions, istInstant, minutesToHhmm, type CalendarExchange, type DaySession, type MarketCalendar } from "./marketCalendar.ts";

// ── Segments ─────────────────────────────────────────────────────────────────────────────────

/**
 * The segment of a position or symbol. M1 owns the CANONICAL type in src/market/segment.ts (with
 * `segmentOf` and `segmentProfile`); this local copy is identical in shape and order, and at merge
 * becomes `export type { Segment } from "../market/segment.ts"` (SEGMENTS likewise).
 */
export type Segment = "NSE_EQ" | "NSE_FUT" | "MCX_FUT";

export const SEGMENTS: readonly Segment[] = ["NSE_EQ", "NSE_FUT", "MCX_FUT"];

/** The exchange whose calendar a segment trades on. */
export const SEGMENT_EXCHANGE: Readonly<Record<Segment, CalendarExchange>> = { NSE_EQ: "NSE", NSE_FUT: "NSE", MCX_FUT: "MCX" };

export interface SegmentCalendars {
  readonly nse: TradingCalendar;
  readonly mcx: McxCalendar;
}

/** The process-wide calendars (NSE + NSE_HOLIDAYS, MCX + the MCX_* overrides). */
export function segmentCalendars(): SegmentCalendars {
  return { nse: nseCalendar(), mcx: mcxCalendar() };
}

/** The calendar a segment's trading DAYS come from (NSE_FUT's later close is in segmentSessions). */
export function segmentCalendar(seg: Segment, cals: SegmentCalendars = segmentCalendars()): MarketCalendar {
  return seg === "MCX_FUT" ? cals.mcx : cals.nse;
}

/** The segment's sessions on `date` (null = it does not trade that day). */
export function segmentSessions(seg: Segment, date: string, cals: SegmentCalendars = segmentCalendars()): readonly DaySession[] | null {
  if (seg === "MCX_FUT") return cals.mcx.sessions(date);
  const s = cals.nse.sessions(date);
  if (!s || seg === "NSE_EQ") return s;
  const close = nfoCloseTime(date); // F&O trades to 15:45 from 7 Dec 2026
  return s.map((x) => (x.kind === "regular" ? { ...x, close } : x));
}

export function isSegmentTradingDay(seg: Segment, date: string, cals: SegmentCalendars = segmentCalendars()): boolean {
  return segmentSessions(seg, date, cals) !== null;
}

/** Is `at` inside one of the segment's sessions of its IST date (the close minute counts)? */
export function inSegmentSession(seg: Segment, at: Date, cals: SegmentCalendars = segmentCalendars()): boolean {
  return inSessions(istHHMM(at), segmentSessions(seg, istDate(at), cals));
}

// ── Angel's cut-off, blocks, deadline, lapse ─────────────────────────────────────────────────

/** Angel squares off MCX intraday this many minutes before the close (23:15 / 23:40) [09 §5.5, M3]. */
export const ANGEL_MCX_SQUAREOFF_BEFORE_CLOSE_MIN = 15;
/** …and this many on an MCX option-devolvement day, for ALL contracts (22:45 / 23:10) [09 §5.5, M3]. */
export const ANGEL_MCX_DEVOLVEMENT_SQUAREOFF_BEFORE_CLOSE_MIN = 45;

/**
 * Angel's intraday auto square-off (RMS) on `date`: from then on Angel owns the position. NSE: the
 * constants (any date). MCX: the close − 15 min, or − 45 min on a devolvement day (also when the
 * day's devolvement status is unknown: the early, safe side); null when MCX does not trade.
 */
export function brokerCutoff(seg: Segment, date: string, cals: SegmentCalendars = segmentCalendars()): string | null {
  if (seg === "NSE_EQ") return ANGEL_EQ_MIS_SQUAREOFF;
  if (seg === "NSE_FUT") return ANGEL_FO_MIS_SQUAREOFF;
  const close = cals.mcx.closeOf(date);
  if (close === null) return null;
  const before = cals.mcx.devolvement(date) === "no" ? ANGEL_MCX_SQUAREOFF_BEFORE_CLOSE_MIN : ANGEL_MCX_DEVOLVEMENT_SQUAREOFF_BEFORE_CLOSE_MIN;
  return minutesToHhmm(hhmmToMinutes(close) - before);
}

export interface OrderBlock {
  /** IST "HH:MM", inclusive. */
  readonly from: string;
  /** IST "HH:MM", exclusive. */
  readonly until: string;
  readonly reason: "smartapi_entry_block";
}

const NSE_BLOCKS: readonly OrderBlock[] = Object.freeze([Object.freeze({ from: SMARTAPI_ENTRY_BLOCK_FROM, until: SMARTAPI_ENTRY_BLOCK_UNTIL, reason: "smartapi_entry_block" as const })]);
const NO_BLOCKS: readonly OrderBlock[] = Object.freeze([]);

/**
 * Windows in which no order of ours can be placed. SmartAPI's [15:15, 15:20) entry block comes from
 * NSE cash's closing auction and applies to both NSE segments (today's exit watchdog applies it to
 * every live row). MCX has no auction and no such window [09 §5.3]; its 08:45–09:00 special session
 * (cancel-only) is outside the session, not a block.
 */
export function orderBlocks(seg: Segment, _date: string, _cals?: SegmentCalendars): readonly OrderBlock[] {
  return seg === "MCX_FUT" ? NO_BLOCKS : NSE_BLOCKS;
}

/** Inside one of the segment's order blocks now? For NSE exactly inSmartApiEntryBlock(at). */
export function inOrderBlock(seg: Segment, at: Date, cals?: SegmentCalendars): boolean {
  const t = istHHMM(at);
  return orderBlocks(seg, istDate(at), cals).some((b) => t >= b.from && t < b.until);
}

/**
 * The last moment our own square-off may send an order (live): NSE_EQ 15:10 (Angel's RMS), NSE_FUT
 * 15:15 (the entry block), MCX the day's broker cut-off (no block precedes it); null when MCX does
 * not trade that day.
 */
export function squareOffDeadline(seg: Segment, date: string, cals: SegmentCalendars = segmentCalendars()): string | null {
  if (seg === "NSE_EQ") return ANGEL_EQ_MIS_SQUAREOFF;
  if (seg === "NSE_FUT") return FUT_SQUAREOFF_LATEST;
  return brokerCutoff(seg, date, cals);
}

/** The latest square-off time a trader may have on `date`: the deadline minus the margin (see eodTimes). */
export function latestSquareOffTimeFor(seg: Segment, date: string, marginS: number = DEFAULT_SQUAREOFF_DEADLINE_MARGIN_S, cals: SegmentCalendars = segmentCalendars()): string | null {
  if (seg === "NSE_EQ") return latestSquareOffTime("EQ", marginS);
  if (seg === "NSE_FUT") return latestSquareOffTime("FUT", marginS);
  const d = squareOffDeadline(seg, date, cals);
  return d === null ? null : latestBeforeDeadline(d, marginS);
}

/**
 * When the segment's working DAY orders lapse on `date`: NSE_FUT at nfoCloseTime(date) (as the paper
 * broker does, any date); NSE_EQ at the 15:30 close; MCX at the day's close, or "00:00" (at once) on
 * a day MCX does not trade.
 */
export function dayOrderLapse(seg: Segment, date: string, cals: SegmentCalendars = segmentCalendars()): string {
  if (seg === "NSE_FUT") return nfoCloseTime(date);
  if (seg === "NSE_EQ") return MARKET_CLOSE;
  return cals.mcx.closeOf(date) ?? "00:00";
}

// ── MCX: our times as offsets before Angel's cut-off ─────────────────────────────────────────

export interface McxEodOffsets {
  /** First entry = the day's first open + this (09:15 normally; 17:15 on an evening-only day). */
  entryStartAfterOpenMin: number;
  /** Last new entry = Angel's cut-off − this (inclusive, as lastEntryTime). */
  lastEntryBeforeCutoffMin: number;
  /** Our square-off = Angel's cut-off − this. */
  squareOffBeforeCutoffMin: number;
}

/**
 * PROPOSED defaults (the trader decides). On a normal day they give 09's recommended times: square-
 * off 23:00 / 22:35 and last entry 22:30 / 22:05 (winter / summer); on a devolvement day both move
 * 30 minutes earlier with Angel's cut-off (22:30 / 22:00 in winter).
 */
export const DEFAULT_MCX_EOD_OFFSETS: Readonly<McxEodOffsets> = Object.freeze({ entryStartAfterOpenMin: 15, lastEntryBeforeCutoffMin: 70, squareOffBeforeCutoffMin: 40 });

/** Bounds the validator enforces (they catch a unit mistake, e.g. hours typed as minutes). */
export const MCX_ENTRY_START_MAX_MIN = 120;
export const MCX_OFFSET_MAX_MIN = 300;

/**
 * Review F2 backstop: how much earlier Angel squares off on a devolvement day than on a normal one
 * (45 − 15 = 30 min). The validator keeps our square-off at least this far (plus the margin) before
 * the normal cut-off, so a devolvement day we failed to detect still sees our square-off first.
 */
export const MCX_UNDETECTED_DEVOLVEMENT_MIN = ANGEL_MCX_DEVOLVEMENT_SQUAREOFF_BEFORE_CLOSE_MIN - ANGEL_MCX_SQUAREOFF_BEFORE_CLOSE_MIN;

export interface McxDayTimes {
  date: string;
  sessions: readonly DaySession[];
  /** The first open and the last close of the day. */
  open: string;
  close: string;
  regime: McxCloseRegime;
  /** False when the close comes from an inferred / projected switch. */
  closeVerified: boolean;
  devolvement: DevolvementStatus;
  /** Angel's intraday auto square-off. */
  brokerCutoff: string;
  /** No order of ours after this (= brokerCutoff: MCX has no order block). */
  deadline: string;
  /** deadline − margin, rounded down (the cap a configured square-off must respect). */
  latestSquareOff: string;
  /** Our square-off: cut-off − offset, never after latestSquareOff. */
  squareOffAt: string;
  /** Last new entry: cut-off − offset, never after squareOffAt. */
  lastEntry: string;
  /** First new entry: first open + offset, inside [open, close]. */
  entryStart: string;
  /** [entryStart, lastEntry], or null when that resolves empty. */
  entryWindow: { from: string; to: string } | null;
  dayOrderLapse: string;
  /** Every piece of the day's data is published and verified (McxCalendar.covered). */
  covered: boolean;
}

/** Every MCX time of `date`, resolved; null when MCX does not trade that day (or has no data). */
export function mcxDayTimes(
  date: string,
  offsets: Readonly<McxEodOffsets> = DEFAULT_MCX_EOD_OFFSETS,
  marginS: number = DEFAULT_SQUAREOFF_DEADLINE_MARGIN_S,
  cals: SegmentCalendars = segmentCalendars(),
): McxDayTimes | null {
  const mcx = cals.mcx;
  const sessions = mcx.sessions(date);
  const regime = mcx.closeRegime(date);
  if (!sessions || !regime) return null;
  // A non-finite or negative offset (a corrupt row) falls back to that field's default: this runs on
  // the square-off path and must never throw there (the validator refuses such values at entry).
  const off = (k: keyof McxEodOffsets): number => {
    const v = offsets[k];
    return Number.isFinite(v) && v >= 0 ? Math.ceil(v) : DEFAULT_MCX_EOD_OFFSETS[k];
  };
  const open = sessions[0]!.open;
  const close = sessions[sessions.length - 1]!.close;
  const cutoff = brokerCutoff("MCX_FUT", date, cals)!;
  const deadline = cutoff;
  const cutMin = hhmmToMinutes(cutoff);
  const closeMin = hhmmToMinutes(close);
  const latestSquareOff = latestBeforeDeadline(deadline, marginS);
  const squareMin = clamp(cutMin - off("squareOffBeforeCutoffMin"), 0, hhmmToMinutes(latestSquareOff)); // review F3
  const lastMin = clamp(cutMin - off("lastEntryBeforeCutoffMin"), 0, squareMin);
  const openMin = hhmmToMinutes(open);
  const startMin = clamp(openMin + off("entryStartAfterOpenMin"), openMin, closeMin);
  const entryStart = minutesToHhmm(startMin);
  const lastEntry = minutesToHhmm(lastMin);
  return {
    date,
    sessions,
    open,
    close,
    regime: regime.regime,
    closeVerified: regime.verified,
    devolvement: mcx.devolvement(date),
    brokerCutoff: cutoff,
    deadline,
    latestSquareOff,
    squareOffAt: minutesToHhmm(squareMin),
    lastEntry,
    entryStart,
    entryWindow: startMin <= lastMin ? { from: entryStart, to: lastEntry } : null,
    dayOrderLapse: close,
    covered: mcx.covered(date),
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), hi);
}

export interface SquareOffWindowInput {
  /** NSE segments: the stored settings (as squareOffWindow). */
  settings?: Pick<Settings, "squareOffTime" | "futSquareOffTime">;
  /** MCX_FUT: the offsets (default DEFAULT_MCX_EOD_OFFSETS). */
  mcx?: Readonly<McxEodOffsets>;
  /** NSE_FUT: the expiring contract is out by 15:15 at the latest. */
  expiryToday?: boolean;
}

/**
 * The square-off window of a segment on `date`. NSE: exactly squareOffWindow (date-independent).
 * MCX: `{at: squareOffAt, deadline}` from mcxDayTimes, or null when MCX does not trade that day.
 */
export function squareOffWindowFor(seg: Segment, date: string, input: SquareOffWindowInput = {}, cals: SegmentCalendars = segmentCalendars()): SquareOffWindow | null {
  if (seg === "NSE_EQ") return squareOffWindow("EQ", input.settings ?? {});
  if (seg === "NSE_FUT") return squareOffWindow("FUT", input.settings ?? {}, input.expiryToday ?? false);
  const t = mcxDayTimes(date, input.mcx ?? DEFAULT_MCX_EOD_OFFSETS, undefined, cals);
  return t ? { at: t.squareOffAt, deadline: t.deadline } : null;
}

export type SegmentEodInput =
  | { segment: "NSE_EQ"; lastEntryTime?: string | undefined; squareOffTime?: string | undefined }
  | { segment: "NSE_FUT"; futLastEntry?: string | undefined; futSquareOffTime?: string | undefined }
  | ({ segment: "MCX_FUT" } & Partial<McxEodOffsets>);

/**
 * The end-of-day checks per segment. NSE: exactly validateEodOrder. MCX: whole minutes within the
 * bounds; the square-off at least 30 + ceil((margin + 1) / 60) min before the cut-off, so it is
 * never past latestSquareOff even on a devolvement day we failed to detect (Angel 30 min earlier);
 * the last entry strictly before the square-off. Error message, or null.
 */
export function validateSegmentEod(input: SegmentEodInput, marginS: number = DEFAULT_SQUAREOFF_DEADLINE_MARGIN_S): string | null {
  if (input.segment === "NSE_EQ") return validateEodOrder({ lastEntryTime: input.lastEntryTime, squareOffTime: input.squareOffTime }, marginS);
  if (input.segment === "NSE_FUT") return validateEodOrder({ futLastEntry: input.futLastEntry, futSquareOffTime: input.futSquareOffTime }, marginS);
  const whole = (k: keyof McxEodOffsets, v: number | undefined, max: number): string | null =>
    v !== undefined && (!Number.isInteger(v) || v < 0 || v > max) ? `${k} must be a whole number of minutes from 0 to ${max} (got ${v})` : null;
  const bad =
    whole("entryStartAfterOpenMin", input.entryStartAfterOpenMin, MCX_ENTRY_START_MAX_MIN) ??
    whole("squareOffBeforeCutoffMin", input.squareOffBeforeCutoffMin, MCX_OFFSET_MAX_MIN) ??
    whole("lastEntryBeforeCutoffMin", input.lastEntryBeforeCutoffMin, MCX_OFFSET_MAX_MIN);
  if (bad) return bad;
  const sq = input.squareOffBeforeCutoffMin;
  const le = input.lastEntryBeforeCutoffMin;
  const margin = Number.isFinite(marginS) ? Math.max(0, marginS) : DEFAULT_SQUAREOFF_DEADLINE_MARGIN_S; // review F5
  const minSq = MCX_UNDETECTED_DEVOLVEMENT_MIN + Math.ceil((margin + 1) / 60);
  if (sq !== undefined && sq < minSq) {
    return `squareOffBeforeCutoffMin must be at least ${minSq} min (${MCX_UNDETECTED_DEVOLVEMENT_MIN} min in case Angel squares off early for a devolvement day we did not detect, plus the ${margin} s square-off margin; got ${sq})`;
  }
  if (sq !== undefined && le !== undefined && le <= sq) {
    return `lastEntryBeforeCutoffMin (${le}) must be more than squareOffBeforeCutoffMin (${sq}): the last entry comes before the square-off`;
  }
  return null;
}

// ── The union view (process-wide timers) ─────────────────────────────────────────────────────

export interface UnionInterval {
  readonly date: string;
  /** IST "HH:MM" (the close minute is in session). */
  readonly open: string;
  readonly close: string;
  /** The instant of the open. */
  readonly openAt: Date;
  /** The first instant OUTSIDE the interval (the close minute + 60 s). */
  readonly endsAt: Date;
  /** The segments with a session inside this interval (in SEGMENTS order). */
  readonly segments: readonly Segment[];
}

/** The day's sessions of `segments`, merged (overlapping or touching sessions become one interval). */
export function unionSessions(date: string, segments: readonly Segment[], cals: SegmentCalendars = segmentCalendars()): UnionInterval[] {
  const items: { o: number; c: number; seg: Segment }[] = [];
  for (const seg of SEGMENTS) {
    if (!segments.includes(seg)) continue;
    for (const s of segmentSessions(seg, date, cals) ?? []) items.push({ o: hhmmToMinutes(s.open), c: hhmmToMinutes(s.close), seg });
  }
  items.sort((a, b) => a.o - b.o || a.c - b.c);
  const merged: { o: number; c: number; segs: Set<Segment> }[] = [];
  for (const it of items) {
    const last = merged[merged.length - 1];
    if (last && it.o <= last.c + 1) {
      last.c = Math.max(last.c, it.c);
      last.segs.add(it.seg);
    } else merged.push({ o: it.o, c: it.c, segs: new Set([it.seg]) });
  }
  return merged.map((m) => {
    const open = minutesToHhmm(m.o);
    const close = minutesToHhmm(m.c);
    return { date, open, close, openAt: istInstant(date, open), endsAt: new Date(istInstant(date, close).getTime() + 60_000), segments: SEGMENTS.filter((s) => m.segs.has(s)) };
  });
}

/**
 * Is ANY of `segments` in session at `at`? `leadMin` / `trailMin` widen every interval (e.g. the
 * supervisor's 15 s cadence from 15 min before the open to 5 min after the close); the padding works
 * across midnight (a 23:55 close + 10 min trail reaches 00:05).
 */
export function anySegmentInSession(at: Date, segments: readonly Segment[], pad: { leadMin?: number; trailMin?: number } = {}, cals: SegmentCalendars = segmentCalendars()): boolean {
  const lead = Math.max(0, pad.leadMin ?? 0) * 60_000;
  const trail = Math.max(0, pad.trailMin ?? 0) * 60_000;
  const t = at.getTime();
  const d = istDate(at);
  const dates = lead === 0 && trail === 0 ? [d] : [addDays(d, -1), d, addDays(d, 1)];
  for (const date of dates) {
    for (const u of unionSessions(date, segments, cals)) if (t >= u.openAt.getTime() - lead && t < u.endsAt.getTime() + trail) return true;
  }
  return false;
}

/** Which of `segments` are in session at `at` (in SEGMENTS order). */
export function segmentsInSession(at: Date, segments: readonly Segment[], cals: SegmentCalendars = segmentCalendars()): Segment[] {
  return SEGMENTS.filter((s) => segments.includes(s) && inSegmentSession(s, at, cals));
}

/**
 * The union interval containing `at` (or null) and the next one to open after `at` (or null when
 * none opens within `horizonDays`). For timers: "until when is anything open", "when does the next
 * session start".
 */
export function unionWindow(
  at: Date,
  segments: readonly Segment[],
  cals: SegmentCalendars = segmentCalendars(),
  horizonDays = 14,
): { current: UnionInterval | null; next: UnionInterval | null } {
  const t = at.getTime();
  const d = istDate(at);
  let current: UnionInterval | null = null;
  for (let i = 0; i <= horizonDays; i++) {
    for (const u of unionSessions(addDays(d, i), segments, cals)) {
      if (!current && t >= u.openAt.getTime() && t < u.endsAt.getTime()) current = u;
      else if (u.openAt.getTime() > t) return { current, next: u };
    }
  }
  return { current, next: null };
}

/** The earliest open of `segments` on `date` (null when none trades). */
export function firstOpen(date: string, segments: readonly Segment[], cals: SegmentCalendars = segmentCalendars()): string | null {
  return unionSessions(date, segments, cals)[0]?.open ?? null;
}

/** The latest close of `segments` on `date` (null when none trades). */
export function lastClose(date: string, segments: readonly Segment[], cals: SegmentCalendars = segmentCalendars()): string | null {
  const u = unionSessions(date, segments, cals);
  return u.length ? u[u.length - 1]!.close : null;
}

// ── Day boundaries ───────────────────────────────────────────────────────────────────────────

/** Minutes before the first open from which an exit can fill on a day: NSE's 09:00 pre-open. */
const PRE_OPEN_MIN: Readonly<Record<Segment, number>> = { NSE_EQ: 15, NSE_FUT: 15, MCX_FUT: 0 };

/**
 * THE booking rule for a loss that is BOOKED after midnight: it belongs to the trading date of the
 * EXIT. Pass the best-known exit instant (the fill's exchange time when known; otherwise the time it
 * was booked). An instant on a trading day of `seg`, at or after its first open (less NSE's 15 min
 * pre-open), is that IST date; anything earlier (after midnight, before the open) or on a closed day
 * belongs to the segment's previous trading day. E.g. Angel's MCX RMS square-off at 23:40, booked at
 * 00:20 after a restart → the previous date's daily-loss halt and lockout.
 */
export function tradingDateOf(instant: Date, seg: Segment, cals: SegmentCalendars = segmentCalendars()): string {
  const d = istDate(instant);
  const s = segmentSessions(seg, d, cals);
  if (s && hhmmToMinutes(istHHMM(instant)) >= hhmmToMinutes(s[0]!.open) - PRE_OPEN_MIN[seg]) return d;
  const cal = segmentCalendar(seg, cals);
  const prev = cal.previousTradingDay(d);
  return cal.isTradingDay(prev) ? prev : d; // no trading day within 30 days (no data): the IST date
}
