// MCX M4 — the MCX entry window (pure: no I/O, no clock, no calendar). decide() passes everything in.
// docs/research/2026-12-03-mcx/03-mcx-code-impact.md §3.4.
//
// The engine has no MCX calendar. The CALLER resolves the decision's IST date with M2's time model —
// `market.mcxDay = mcxDayTimes(istDate(now), offsets)` (src/util/segmentTimes.ts) — so the US summer /
// winter close (23:30 / 23:55), holiday halves (evening-only 17:00 opens, New Year's 17:00 close) and
// option-devolvement days (Angel's cut-off 45 min before the close instead of 15) all arrive as data.
//
// An MCX entry is allowed at minute `now` (both ends inclusive) when ALL hold:
//   • the day is the decision's IST date and its data is well-formed (else fail closed);
//   • the day is COVERED (M2: its holidays, close and devolvement status are published and verified) —
//     never a new entry on a guessed calendar (e.g. from 1 Jan 2027 until MCX's 2027 holiday list is set);
//   • now ≥ the LATER of the trader's mcxEntryStart (default 09:15) and the day's entryStart (M2: the
//     first open + 15 min — 09:15, or 17:15 on an evening-only day);
//   • now ≤ the EARLIEST of the trader's mcxLastEntry (default 22:30), the day's lastEntry (M2: Angel's
//     cut-off − the offset, 70 min by default → 22:30 winter, 22:05 summer, 22:00 / 21:35 on a
//     devolvement day) and Angel's cut-off − 33 min (a hard floor: the latest last entry M2's validator
//     can produce — square-off ≥ 32 min before the cut-off, the last entry before the square-off);
//   • now is inside one of the day's sessions.
// NSE's tradingStart / tradingEnd / futLastEntry / futExpiryCutoff are never read for MCX.

import type { EngineSettings, McxDayContext } from "./types.ts";
import { istDate, istMinutesOfDay, strictHhmm } from "./futures.ts";

/** Default first MCX entry (mcxEntryStart absent): MCX's 09:00 open + 15 min. THE TRADER CONFIRMS. */
export const DEFAULT_MCX_ENTRY_START = "09:15";
/** Default last MCX entry (mcxLastEntry absent). THE TRADER CONFIRMS. */
export const DEFAULT_MCX_LAST_ENTRY = "22:30";
/**
 * The hard floor: no MCX entry later than Angel's cut-off − this, whatever the caller's lastEntry says.
 * = MCX_UNDETECTED_DEVOLVEMENT_MIN (30) + ceil((60 s margin + 1) / 60) (2) + 1 — one minute before the
 * earliest square-off M2's validator accepts (tests/unit/decide.mcx.test.ts pins it to M2's constants).
 */
export const MCX_MIN_LAST_ENTRY_BEFORE_CUTOFF_MIN = 33;

interface ParsedDay {
  sessions: { open: number; close: number }[];
  cutoff: number;
  latestSquareOff: number;
  entryStart: number;
  lastEntry: number;
}

/** The day's data in minutes, or null when it is not today's or anything in it is malformed. */
function parseDay(day: McxDayContext | null | undefined, now: Date): ParsedDay | null {
  if (!day || day.date !== istDate(now) || !Array.isArray(day.sessions) || day.sessions.length === 0) return null;
  const sessions: { open: number; close: number }[] = [];
  for (const s of day.sessions) {
    const open = strictHhmm(s?.open);
    const close = strictHhmm(s?.close);
    if (open === null || close === null || open > close) return null;
    sessions.push({ open, close });
  }
  const cutoff = strictHhmm(day.brokerCutoff);
  const latestSquareOff = strictHhmm(day.latestSquareOff);
  const entryStart = strictHhmm(day.entryStart);
  const lastEntry = strictHhmm(day.lastEntry);
  if (cutoff === null || latestSquareOff === null || entryStart === null || lastEntry === null) return null;
  // Angel's cut-off falls inside the trading day; one after the last close is not a real day's data.
  if (cutoff > Math.max(...sessions.map((s) => s.close))) return null;
  // Our last order minute is strictly before Angel's cut-off (Angel refuses AT it).
  if (latestSquareOff >= cutoff) return null;
  return { sessions, cutoff, latestSquareOff, entryStart, lastEntry };
}

const inSession = (min: number, d: ParsedDay) => d.sessions.some((s) => min >= s.open && min <= s.close);

/** Is a NEW MCX entry allowed at `now`? False → outside_hours. (Settings are validated at gate 4c.) */
export function mcxEntryWindowOpen(now: Date, day: McxDayContext | null | undefined, s: EngineSettings): boolean {
  const d = parseDay(day, now);
  const startSetting = strictHhmm(s.mcxEntryStart ?? DEFAULT_MCX_ENTRY_START);
  const lastSetting = strictHhmm(s.mcxLastEntry ?? DEFAULT_MCX_LAST_ENTRY);
  if (d === null || day?.covered !== true || startSetting === null || lastSetting === null) return false;
  const start = Math.max(startSetting, d.entryStart);
  const last = Math.min(lastSetting, d.lastEntry, d.cutoff - MCX_MIN_LAST_ENTRY_BEFORE_CUTOFF_MIN);
  const min = istMinutesOfDay(now);
  return min >= start && min <= last && inSession(min, d);
}

/**
 * Can an MCX position be CLOSED by our own order at `now` (a v3 EXIT / the close half of a reversal)?
 * Inside one of the day's sessions and no later than M2's `latestSquareOff` (Angel's cut-off − the
 * square-off margin, rounded down: 23:38 on a winter day). From the cut-off Angel accepts no fresh
 * intraday order and its RMS owns the position (00-facts A8). No entry setting applies to a close, and
 * an uncovered day still allows it (closing reduces risk).
 */
export function mcxCloseWindowOpen(now: Date, day: McxDayContext | null | undefined): boolean {
  const d = parseDay(day, now);
  if (d === null) return false;
  const min = istMinutesOfDay(now);
  return min <= d.latestSquareOff && inSession(min, d);
}
