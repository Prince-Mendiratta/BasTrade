// MCX M7 — THE MCX SWITCH, read live from the store (no restart needed to turn MCX off).
//
//   • mcxEnabled (the trader's stored master switch; MCX M8's column; NULL = OFF) opens gate 1 — the
//     resolver loads MCX (tradedExchanges, at boot and at each scrip refresh) — and with it the MCX feed
//     plan, the margin cache, the MCX daily checks and the MCX settings decide() reads. OFF: every MCX
//     alert SKIPs segment_disabled and nothing MCX is planned, paged or scheduled — NSE / NFO exactly as
//     before M7.
//   • "MCX supervised" = the switch OR an MCX row still open / pending. Everything that PROTECTS a held
//     position (the live MCX square-off, the evening supervisor cadence, the 2 s stop pass, the feed
//     watchdog's MCX hours, the session's MCX day) follows it, so switching MCX off mid-evening never
//     abandons an open MCX position: it is supervised until it is flat.
//   • The trader's MCX offsets (M2's McxEodOffsets; NULL = the defaults), for every MCX time consumer.
//
// Every read here is on a timer path: it NEVER throws (an unreadable store = OFF / the defaults / not held).

import type { Database } from "bun:sqlite";
import { futuresSettingsRepo, type PositionMode } from "../store/repositories.ts";
import { segmentSql } from "../market/segment.ts";
import { mcxEodOffsetsOf } from "../server/futuresSettings.ts";
import { DEFAULT_MCX_EOD_OFFSETS, inSegmentSession, segmentSessions, type McxEodOffsets } from "../util/segmentTimes.ts";
import { hhmmMinutes, istDate, istMidnight } from "../util/calendar.ts";

/** The trader's stored MCX master switch (false when unset or unreadable). */
export function mcxEnabledIn(db: Database): boolean {
  try {
    return futuresSettingsRepo.get(db).mcxEnabled === true;
  } catch {
    return false;
  }
}

/** Is an MCX position open or pending (in `lane`, or either lane)? false when unreadable. */
export function mcxHeldIn(db: Database, lane?: PositionMode): boolean {
  try {
    const sql = `SELECT 1 AS x FROM positions WHERE status IN ('open', 'pending') AND ${segmentSql("MCX_FUT")}${lane ? " AND mode = ?" : ""} LIMIT 1`;
    const row = lane ? db.query<{ x: number }, [string]>(sql).get(lane) : db.query<{ x: number }, []>(sql).get();
    return row !== null && row !== undefined;
  } catch {
    return false;
  }
}

/** MCX supervision is on: the switch, or an MCX row still held (in `lane`, or either lane). */
export function mcxSupervisedIn(db: Database, lane?: PositionMode): boolean {
  return mcxEnabledIn(db) || mcxHeldIn(db, lane);
}

/** The trader's MCX end-of-day offsets (each unset field M2's default; the defaults when unreadable). */
export function mcxOffsetsIn(db: Database): McxEodOffsets {
  try {
    return mcxEodOffsetsOf(futuresSettingsRepo.get(db));
  } catch {
    return { ...DEFAULT_MCX_EOD_OFFSETS };
  }
}

/**
 * MCX M7 — the MCX DAY the process-level schedules add while MCX is supervised (the SessionManager's
 * auto-mint / no-session window, the capital page): IST `date`'s first MCX open and last close, or null
 * (MCX not supervised, closed that day, or the calendar failed).
 */
export function mcxSessionWhenSupervised(db: Database): (date: string) => { open: string; close: string } | null {
  return (date) => {
    if (!mcxSupervisedIn(db)) return null;
    try {
      const s = segmentSessions("MCX_FUT", date);
      return s && s.length > 0 ? { open: s[0]!.open, close: s[s.length - 1]!.close } : null;
    } catch {
      return null;
    }
  };
}

/** MCX M7 — MCX supervised and in session at `at` (the feed watchdog's / health model's MCX market). */
export function mcxMarketOpen(db: Database, at: Date): boolean {
  try {
    return mcxSupervisedIn(db) && inSegmentSession("MCX_FUT", at);
  } catch {
    return false;
  }
}

/** MCX M7 — the instant of today's (IST) first MCX open, or null (closed / no data). */
export function mcxOpenedAt(nowMs: number): number | null {
  try {
    const date = istDate(new Date(nowMs));
    const s = segmentSessions("MCX_FUT", date);
    const open = s && s.length > 0 ? hhmmMinutes(s[0]!.open) : null;
    return open === null ? null : istMidnight(date).getTime() + open * 60_000;
  } catch {
    return null;
  }
}
