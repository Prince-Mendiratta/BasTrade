// MCX M8 — read-only MCX views for the dashboard. Nothing here writes, places or decides anything: it shapes
// M3a's commodity table, M2's MCX times and the stored MCX settings into what web/ shows.
//
//   • mcxSpecViews  — GET /api/mcx specs: per commodity, the lot, ₹ per point per lot / per unit of order
//                     quantity, the tick, the settlement and the roll basis (expiry, or Angel's pre-tender
//                     block for delivery commodities);
//   • mcxDayView    — one IST date's MCX times (M2's mcxDayTimes) with the trader's entry window applied
//                     exactly as the engine applies it (src/engine/mcx.ts mcxEntryWindowOpen);
//   • mcxStatus     — GET /api/status `mcx`: the switch, today's times and where `now` is in the day;
//   • mcxOverview   — GET /api/mcx: specs, defaults, bounds, today and the next US-DST switch date.
//
// The times are M2's for the process calendar (built-in data + the MCX_* overrides) and the offsets
// (MCX M7: the trader's stored offsets, mcxEodOffsetsOf; unset = DEFAULT_MCX_EOD_OFFSETS). A day M2 does not cover takes no
// MCX entry at all (M4), and the view says so (`covered: false`).

import { MCX_SPECS, MCX_UNDERLYINGS, MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER, MCX_DEFAULT_ROLL_DAYS } from "../market/mcx/index.ts";
import { DEFAULT_MCX_ENTRY_START, DEFAULT_MCX_LAST_ENTRY, MCX_MIN_LAST_ENTRY_BEFORE_CUTOFF_MIN } from "../engine/mcx.ts";
import { DEFAULT_MCX_MAX_BASIS_PCT } from "../engine/futures.ts";
import { DEFAULT_V3_STOP_POINTS } from "../engine/signals.ts";
import { DEFAULT_MCX_ORDER_SETTINGS, MCX_LIMIT_BUFFER_MAX_PCT, MCX_STOP_LIMIT_GAP_MAX_PCT } from "../execution/orderPolicy.ts";
import { DEFAULT_EXIT_WATCHDOG_SETTINGS } from "../execution/exitWatchdog.ts";
import { DEFAULT_MCX_EOD_OFFSETS, mcxDayTimes, segmentCalendars, type McxDayTimes, type SegmentCalendars } from "../util/segmentTimes.ts";
import { istDate } from "../util/calendar.ts";
import type { FuturesStoredSettings } from "../store/repositories.ts";
import { MCX_ENTRY_START_MIN, MCX_LAST_ENTRY_MAX, MCX_MARGIN_BUDGET_MAX, MCX_MAX_BASIS_PCT_MAX, mcxEodOffsetsOf } from "./futuresSettings.ts";

// ── the commodity table ──────────────────────────────────────────────────────────────

export interface McxSpecView {
  underlying: string;
  group: "energy" | "bullion" | "base_metal";
  settlement: "cash" | "delivery";
  /** Angel's lotsize (the master's), in `lotUnit`. */
  lotSize: number;
  lotUnit: string;
  /** What Angel's order quantity counts (UNVERIFIED until the canary: "units" = lots × lotSize). */
  qtyUnit: "units";
  /** ₹ per 1.0 price move per LOT (TradingView's pointvalue). */
  pointValuePerLot: number;
  /** ₹ per 1.0 price move per unit of order quantity (the snapshot's pointValue). */
  pointValue: number;
  /** Tick in ₹. */
  tick: number;
  /** The price is ₹ per this much ("1 bbl", "10 g"). */
  quotation: string;
  maxLotsPerOrder: number;
  /** cash → rolls before the expiry; delivery → before Angel's block ahead of the tender period. */
  rollBasis: "expiry" | "tender_start";
  /** Delivery: the tender period in trading days (0 for cash). */
  tenderTradingDays: number;
}

export function mcxSpecViews(): McxSpecView[] {
  return MCX_UNDERLYINGS.map((u) => {
    const s = MCX_SPECS[u];
    return {
      underlying: s.underlying,
      group: s.group,
      settlement: s.settlement,
      lotSize: s.lotsizeExpected,
      lotUnit: s.lotsizeUnit,
      qtyUnit: s.qtyUnit,
      pointValuePerLot: s.pointValuePerLot,
      pointValue: s.pointValuePerQtyUnit,
      tick: s.tick,
      quotation: `${s.quotation.qty} ${s.quotation.unit}`,
      maxLotsPerOrder: s.maxLotsPerOrder,
      rollBasis: s.settlement === "cash" ? "expiry" : "tender_start",
      tenderTradingDays: s.tenderTradingDays,
    };
  });
}

// ── a day's times ────────────────────────────────────────────────────────────────────

export interface McxDayView {
  date: string;
  sessions: { open: string; close: string }[];
  open: string;
  close: string;
  /** regular = 09:00 to the close; evening_only = an NSE holiday's evening session; morning_only = an early close. */
  dayKind: "regular" | "evening_only" | "morning_only" | "split";
  regime: string;
  /** False when the close is inferred / projected (no MCX circular yet). */
  closeVerified: boolean;
  /** Option-devolvement day (Angel's cut-off 45 min before the close): yes / no / assumed (not known yet → early). */
  devolvement: "yes" | "no" | "assumed";
  /** Angel's intraday auto square-off. */
  brokerCutoff: string;
  /** Our square-off (M2: cut-off − 40 min by default). */
  squareOffAt: string;
  /** The first new entry the ENGINE allows: max(the trader's start, M2's entryStart). */
  entryStart: string;
  /** The last new entry the ENGINE allows: min(the trader's last entry, M2's lastEntry, cut-off − 33). */
  lastEntry: string;
  /** M2's own times, before the trader's window (for the Settings card's "capped by" notes). */
  dayEntryStart: string;
  dayLastEntry: string;
  /** The hard floor: Angel's cut-off − 33 min. */
  hardLastEntry: string;
  /** No entry window left once the trader's window is applied. */
  noEntries: boolean;
  /** Every piece of the day's data is published and verified; false = no MCX entry that day (M4). */
  covered: boolean;
}

const toMin = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const toHhmm = (m: number): string => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const HHMM_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const validOr = (v: string | undefined, d: string): string => (typeof v === "string" && HHMM_RE.test(v) ? v : d);

function dayKindOf(t: McxDayTimes): McxDayView["dayKind"] {
  if (t.sessions.length > 1) return "split";
  if (t.open > "09:00") return "evening_only";
  if (t.close < "23:00") return "morning_only";
  return "regular";
}

/** The trader's window over M2's day, as the engine applies it. */
export function mcxDayViewOf(t: McxDayTimes, trader: { mcxEntryStart?: string; mcxLastEntry?: string }): McxDayView {
  const hard = toMin(t.brokerCutoff) - MCX_MIN_LAST_ENTRY_BEFORE_CUTOFF_MIN;
  const start = Math.max(toMin(validOr(trader.mcxEntryStart, DEFAULT_MCX_ENTRY_START)), toMin(t.entryStart));
  const last = Math.min(toMin(validOr(trader.mcxLastEntry, DEFAULT_MCX_LAST_ENTRY)), toMin(t.lastEntry), hard);
  return {
    date: t.date,
    sessions: t.sessions.map((s) => ({ open: s.open, close: s.close })),
    open: t.open,
    close: t.close,
    dayKind: dayKindOf(t),
    regime: t.regime,
    closeVerified: t.closeVerified,
    devolvement: t.devolvement,
    brokerCutoff: t.brokerCutoff,
    squareOffAt: t.squareOffAt,
    entryStart: toHhmm(start),
    lastEntry: toHhmm(last),
    dayEntryStart: t.entryStart,
    dayLastEntry: t.lastEntry,
    hardLastEntry: toHhmm(hard),
    noEntries: start > last,
    covered: t.covered,
  };
}

/** One date's view; null when MCX does not trade that day (or the calendar has no data / fails). */
export function mcxDayView(date: string, stored: FuturesStoredSettings, cals?: SegmentCalendars): McxDayView | null {
  try {
    // MCX M7 — the trader's stored offsets (unset = M2's defaults): the times the core squares off at.
    const t = mcxDayTimes(date, mcxEodOffsetsOf(stored), undefined, cals ?? segmentCalendars());
    return t ? mcxDayViewOf(t, stored) : null;
  } catch {
    return null;
  }
}

/** The next date (after `from`) whose MCX close differs from `from`'s — the US-DST switch — and its first MCX day. */
export function nextMcxSwitch(
  from: string,
  stored: FuturesStoredSettings,
  cals: SegmentCalendars = segmentCalendars(),
): { date: string; close: string; regime: string; verified: boolean; day: McxDayView | null } | null {
  try {
    const cal = cals.mcx;
    const base = cal.closeRegime(from);
    const d = new Date(`${from}T00:00:00.000Z`);
    for (let i = 1; i <= 400; i++) {
      d.setUTCDate(d.getUTCDate() + 1);
      const date = d.toISOString().slice(0, 10);
      const r = cal.closeRegime(date);
      if (r === null) return null; // past the calendar's data
      if (base !== null && r.close === base.close) continue;
      // The switch date itself may be a closed day: show the first MCX day from it.
      let day: McxDayView | null = null;
      const e = new Date(d);
      for (let j = 0; j < 10 && day === null; j++) {
        day = mcxDayView(e.toISOString().slice(0, 10), stored, cals);
        e.setUTCDate(e.getUTCDate() + 1);
      }
      return { date: day?.date ?? date, close: r.close, regime: r.regime, verified: r.verified, day };
    }
    return null;
  } catch {
    return null;
  }
}

// ── status ───────────────────────────────────────────────────────────────────────────

export type McxPhase = "closed_today" | "before_open" | "before_entries" | "open" | "no_new_entries" | "squared_off" | "closed";

export interface McxStatus {
  /** The stored master switch (absent = off). Note: the live gates stay shut until MCX M7. */
  enabled: boolean;
  date: string;
  today: McxDayView | null;
  /** Inside one of today's MCX sessions. */
  inSession: boolean;
  phase: McxPhase;
}

const istMinutes = (at: Date): number => {
  const ms = at.getTime() + 5.5 * 3_600_000;
  return Math.floor((ms % 86_400_000) / 60_000);
};

export function mcxStatus(now: Date, stored: FuturesStoredSettings, cals?: SegmentCalendars): McxStatus {
  const date = istDate(now);
  const today = mcxDayView(date, stored, cals);
  const enabled = stored.mcxEnabled === true;
  if (!today) return { enabled, date, today: null, inSession: false, phase: "closed_today" };
  const m = istMinutes(now);
  const inSession = today.sessions.some((s) => m >= toMin(s.open) && m <= toMin(s.close));
  let phase: McxPhase;
  if (m < toMin(today.open)) phase = "before_open";
  else if (m > toMin(today.close)) phase = "closed";
  else if (m >= toMin(today.squareOffAt)) phase = "squared_off";
  else if (!today.covered || today.noEntries || m > toMin(today.lastEntry)) phase = "no_new_entries";
  else if (m < toMin(today.entryStart) || !inSession) phase = "before_entries";
  else phase = "open";
  return { enabled, date, today, inSession, phase };
}

// ── GET /api/mcx ─────────────────────────────────────────────────────────────────────

export function mcxOverview(now: Date, stored: FuturesStoredSettings, cals?: SegmentCalendars): Record<string, unknown> {
  const date = istDate(now);
  return {
    enabled: stored.mcxEnabled === true,
    specs: mcxSpecViews(),
    defaults: {
      entryStart: DEFAULT_MCX_ENTRY_START,
      lastEntry: DEFAULT_MCX_LAST_ENTRY,
      maxBasisPct: DEFAULT_MCX_MAX_BASIS_PCT,
      rollDays: MCX_DEFAULT_ROLL_DAYS,
      blockDaysBeforeTender: MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER,
      entryLimitBufferPct: DEFAULT_MCX_ORDER_SETTINGS.entryLimitBufferPct,
      exitLimitBufferPct: DEFAULT_MCX_ORDER_SETTINGS.exitLimitBufferPct,
      stopLimitGapPct: DEFAULT_MCX_ORDER_SETTINGS.stopLimitGapPct,
      entryTtlS: DEFAULT_EXIT_WATCHDOG_SETTINGS.mcxEntryTtlS,
      v3StopPoints: DEFAULT_V3_STOP_POINTS,
      offsets: { ...DEFAULT_MCX_EOD_OFFSETS },
    },
    bounds: {
      entryStartMin: MCX_ENTRY_START_MIN,
      lastEntryMax: MCX_LAST_ENTRY_MAX,
      bufferMaxPct: MCX_LIMIT_BUFFER_MAX_PCT,
      stopGapMaxPct: MCX_STOP_LIMIT_GAP_MAX_PCT,
      maxBasisPctMax: MCX_MAX_BASIS_PCT_MAX,
      marginBudgetMax: MCX_MARGIN_BUDGET_MAX,
      lastEntryBeforeCutoffMin: MCX_MIN_LAST_ENTRY_BEFORE_CUTOFF_MIN,
    },
    today: mcxDayView(date, stored, cals),
    nextSwitch: nextMcxSwitch(date, stored, cals),
  };
}
