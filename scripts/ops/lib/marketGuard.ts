// R5 — the deploy market-hours guard. PRINCE'S DECISION: no deploys 08:40–15:40 IST on trading days.
//
// The window is the session widened by a lead and a trail: 09:15 − 35 min = 08:40, 15:30 + 10 min =
// 15:40. It uses the core's own NSE calendar (src/util/calendar.ts), so holidays, NSE_HOLIDAYS and
// the special weekend sessions are the same ones the core trades by:
//   • a weekday that is not a holiday           → blocked 08:40–15:40;
//   • an NSE holiday / an ordinary weekend      → open all day;
//   • a weekend special session (budget day, muhurat) → blocked from 35 min before its open to
//     10 min after its close, even though BasTrade does not trade them by default (the trader may be
//     watching, and a broken dashboard then is a bad surprise). `blockSpecialSessions: false` opens them.
//   • past the calendar's published coverage, a weekday is a trading day (fail-safe: unknown
//     holidays are not assumed), and the verdict says so.
// The override is explicit: `--emergency --reason "<text>"`, logged by the caller.

import {
  NSE_HOLIDAY_LIST,
  NSE_CALENDAR_COMPLETE_UNTIL,
  TradingCalendar,
  istDate,
  parseHolidayList,
} from "../../../src/util/calendar.ts";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export const DEPLOY_LEAD_MIN = 35;
export const DEPLOY_TRAIL_MIN = 10;

export interface DeployWindowOptions {
  leadMin?: number;
  trailMin?: number;
  /** Block weekend special sessions too (default true). */
  blockSpecialSessions?: boolean;
}

export interface DeployWindowVerdict {
  blocked: boolean;
  istDate: string;
  /** IST wall clock, "HH:MM:SS". */
  istTime: string;
  session: "regular" | "budget" | "muhurat" | "other" | null;
  /** The no-deploy window of that day, IST "HH:MM" [from, to). Null when the day has no session. */
  window: { from: string; to: string } | null;
  reason: string;
}

const toMin = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const fromMin = (m: number): string => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const isWeekend = (date: string): boolean => {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
};

export function deployWindow(now: Date, cal: TradingCalendar, opts: DeployWindowOptions = {}): DeployWindowVerdict {
  const lead = opts.leadMin ?? DEPLOY_LEAD_MIN;
  const trail = opts.trailMin ?? DEPLOY_TRAIL_MIN;
  const d = istDate(now);
  const istTime = new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(11, 19);
  const secOfDay = Number(istTime.slice(0, 2)) * 3600 + Number(istTime.slice(3, 5)) * 60 + Number(istTime.slice(6, 8));
  const base = { istDate: d, istTime };

  let session: DeployWindowVerdict["session"] = null;
  let hours: { open: string; close: string } | null = null;
  if (cal.isHoliday(d)) {
    const name = NSE_HOLIDAY_LIST.find((h) => h.date === d)?.name ?? "NSE_HOLIDAYS";
    return { ...base, blocked: false, session: null, window: null, reason: `${d} is an NSE holiday (${name}): deploys are open` };
  }
  const special = cal.specialSession(d);
  if (!isWeekend(d)) {
    session = "regular";
    hours = cal.sessionHours(d) ?? { open: "09:15", close: "15:30" };
  } else if (special && opts.blockSpecialSessions !== false) {
    session = special.kind;
    hours = { open: special.open, close: special.close };
  }
  if (!session || !hours) {
    return { ...base, blocked: false, session: null, window: null, reason: `${d} has no market session: deploys are open` };
  }
  const from = Math.max(0, toMin(hours.open) - lead);
  const to = Math.min(24 * 60, toMin(hours.close) + trail);
  const window = { from: fromMin(from), to: fromMin(to) };
  const blocked = secOfDay >= from * 60 && secOfDay < to * 60;
  const coverage = d > cal.completeUntil ? ` (the NSE calendar's coverage ends ${cal.completeUntil}; treated as a trading day)` : "";
  const what = session === "regular" ? "a trading day" : `a ${session} special session (${hours.open}–${hours.close})`;
  const reason = blocked
    ? `${d} ${istTime.slice(0, 5)} IST is inside the no-deploy window ${window.from}–${window.to} IST on ${what}${coverage}`
    : `${d} ${istTime.slice(0, 5)} IST is outside the no-deploy window ${window.from}–${window.to} IST${coverage}`;
  return { ...base, blocked, session, window, reason };
}

export interface GuardDecision {
  allow: boolean;
  /** True only when the window was blocked and --emergency overrode it (the caller logs it). */
  emergencyUsed: boolean;
  message: string;
}

export function guardDecision(v: DeployWindowVerdict, o: { emergency: boolean; reason?: string | undefined }): GuardDecision {
  if (!v.blocked) return { allow: true, emergencyUsed: false, message: v.reason };
  if (!o.emergency) {
    return {
      allow: false,
      emergencyUsed: false,
      message: `refused: ${v.reason}. Deploy after the window, or override with --emergency --reason "<why>" (logged).`,
    };
  }
  const why = (o.reason ?? "").trim();
  if (!why) return { allow: false, emergencyUsed: false, message: `refused: --emergency needs a non-blank --reason (${v.reason})` };
  return { allow: true, emergencyUsed: true, message: `EMERGENCY OVERRIDE inside the no-deploy window: ${v.reason}. Reason: ${why}` };
}

/**
 * The calendar the core would build from this environment (src/util/calendar.ts nseCalendar()):
 * the built-in NSE list + NSE_HOLIDAYS, and NSE_CALENDAR_COMPLETE_UNTIL when it extends coverage.
 * The deploy tools pass the SHARED .env here, so they see the same holidays as the running core.
 */
export function calendarFromEnv(env: Record<string, string | undefined>): TradingCalendar {
  const declared = parseHolidayList(env.NSE_CALENDAR_COMPLETE_UNTIL)[0];
  return new TradingCalendar({
    extraHolidays: parseHolidayList(env.NSE_HOLIDAYS),
    ...(declared !== undefined && declared > NSE_CALENDAR_COMPLETE_UNTIL ? { completeUntil: declared } : {}),
  });
}
