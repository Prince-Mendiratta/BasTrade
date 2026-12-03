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
import { DEFAULT_MCX_EOD_OFFSETS, type McxEodOffsets } from "../util/segmentTimes.ts";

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
