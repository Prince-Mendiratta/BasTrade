// R5 — the deploy market-hours guard. PRINCE'S DECISION: no deploys 08:40–15:40 IST on NSE trading
// days. The windows are CONFIG (scripts/ops/lib/schedule.ts: deploy/ops-schedule.json + OPS_* env),
// because MCX (to 23:30/23:55 IST) will widen them; the default schedule is exactly the NSE rule:
//   • a weekday that is not an NSE holiday       → blocked 08:40–15:40 (the `nse-trading` window);
//   • an NSE holiday / an ordinary weekend       → open all day (unless a `weekdays` / `daily` window says otherwise);
//   • a weekend special session (budget day, muhurat) → blocked from 35 min before its open to
//     10 min after its close, even though BasTrade does not trade them by default (the trader may be
//     watching, and a broken dashboard then is a bad surprise);
//   • past the calendar's published coverage, a weekday is a trading day (fail-safe: unknown
//     holidays are not assumed), and the verdict says so.
// The calendar is the core's own (src/util/calendar.ts + NSE_HOLIDAYS). The override is explicit:
// `--emergency --reason "<text>"`, logged by the caller.

import {
  NSE_HOLIDAY_LIST,
  NSE_CALENDAR_COMPLETE_UNTIL,
  TradingCalendar,
  istDate,
  parseHolidayList,
} from "../../../src/util/calendar.ts";
import { DEFAULT_SCHEDULE, hhmmToMin, type OpsSchedule } from "./schedule.ts";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export const DEPLOY_LEAD_MIN = DEFAULT_SCHEDULE.specialSessions.leadMin;
export const DEPLOY_TRAIL_MIN = DEFAULT_SCHEDULE.specialSessions.trailMin;

export interface DeployWindowOptions {
  /** The ops schedule (default: DEFAULT_SCHEDULE, the NSE rule). */
  schedule?: OpsSchedule;
  /** Overrides of the schedule's special-session rule (tests). */
  leadMin?: number;
  trailMin?: number;
  blockSpecialSessions?: boolean;
}

export interface DeployWindowVerdict {
  blocked: boolean;
  istDate: string;
  /** IST wall clock, "HH:MM:SS". */
  istTime: string;
  /** "regular" (an NSE-trading window), a special session's kind, "other" (a weekdays/daily window), or null. */
  session: "regular" | "budget" | "muhurat" | "other" | null;
  /** The blocking window (if blocked), else the day's first window, IST "HH:MM" [from, to). Null when none. */
  window: { from: string; to: string } | null;
  reason: string;
}

const fromMin = (m: number): string => (m >= 24 * 60 ? "24:00" : `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
const isWeekend = (date: string): boolean => {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
};

interface DayWindow {
  name: string;
  session: NonNullable<DeployWindowVerdict["session"]>;
  from: number;
  to: number;
  nse: boolean;
}

/** The quiet windows that apply on IST date `d`. */
export function windowsFor(d: string, cal: TradingCalendar, opts: DeployWindowOptions = {}): DayWindow[] {
  const sched = opts.schedule ?? DEFAULT_SCHEDULE;
  const out: DayWindow[] = [];
  const weekend = isWeekend(d);
  for (const w of sched.quietWindows) {
    const applies = w.days === "daily" || (w.days === "weekdays" && !weekend) || (w.days === "nse-trading" && !weekend && !cal.isHoliday(d));
    if (applies) out.push({ name: w.name, session: w.days === "nse-trading" ? "regular" : "other", from: hhmmToMin(w.from), to: hhmmToMin(w.to, true), nse: w.days === "nse-trading" });
  }
  const special = cal.specialSession(d);
  const block = opts.blockSpecialSessions ?? sched.specialSessions.block;
  if (weekend && special && block && !cal.isHoliday(d)) {
    const lead = opts.leadMin ?? sched.specialSessions.leadMin;
    const trail = opts.trailMin ?? sched.specialSessions.trailMin;
    out.push({
      name: `${special.kind} special session (${special.open}–${special.close})`,
      session: special.kind,
      from: Math.max(0, hhmmToMin(special.open) - lead),
      to: Math.min(24 * 60, hhmmToMin(special.close) + trail),
      nse: true,
    });
  }
  return out;
}

export function deployWindow(now: Date, cal: TradingCalendar, opts: DeployWindowOptions = {}): DeployWindowVerdict {
  const d = istDate(now);
  const istTime = new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(11, 19);
  const sec = Number(istTime.slice(0, 2)) * 3600 + Number(istTime.slice(3, 5)) * 60 + Number(istTime.slice(6, 8));
  const base = { istDate: d, istTime };
  const wins = windowsFor(d, cal, opts);
  const hit = wins.find((w) => sec >= w.from * 60 && sec < w.to * 60);
  const shown = hit ?? wins[0];
  const window = shown ? { from: fromMin(shown.from), to: fromMin(shown.to) } : null;
  const coverage = shown?.nse && d > cal.completeUntil ? ` (the NSE calendar's coverage ends ${cal.completeUntil}; treated as a trading day)` : "";
  if (hit) {
    return { ...base, blocked: true, session: hit.session, window, reason: `${d} ${istTime.slice(0, 5)} IST is inside the quiet window "${hit.name}" ${window!.from}–${window!.to} IST${coverage}` };
  }
  if (cal.isHoliday(d) && !shown) {
    const name = NSE_HOLIDAY_LIST.find((h) => h.date === d)?.name ?? "NSE_HOLIDAYS";
    return { ...base, blocked: false, session: null, window: null, reason: `${d} is an NSE holiday (${name}): deploys are open` };
  }
  if (!shown) return { ...base, blocked: false, session: null, window: null, reason: `${d} has no quiet window: deploys are open` };
  const holiday = cal.isHoliday(d) ? ` (an NSE holiday: ${NSE_HOLIDAY_LIST.find((h) => h.date === d)?.name ?? "NSE_HOLIDAYS"})` : "";
  return { ...base, blocked: false, session: shown.session, window, reason: `${d} ${istTime.slice(0, 5)} IST is outside the quiet window "${shown.name}" ${window!.from}–${window!.to} IST${holiday}${coverage}` };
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
