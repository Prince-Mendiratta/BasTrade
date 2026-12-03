// The live canary and the MCX margin probe reuse the trading core's session: today's
// `angel_session` row, opened READ-ONLY. Neither ever writes the trading DB.

import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { angelSessionRepo, type AngelSession } from "../store/repositories.ts";

const IST_OFFSET_MS = 5.5 * 3600_000;
const istDay = (ms: number): string => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);

/** Today's (IST) session from the trading DB, opened read-only; undefined if absent, stale or unreadable. */
export function reuseTodaySession(dbPath: string, now: Date = new Date()): AngelSession | undefined {
  if (!existsSync(dbPath)) return undefined;
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    const s = angelSessionRepo.get(db);
    if (s && istDay(Date.parse(s.generatedAt)) === istDay(now.getTime())) return s;
  } catch {
    /* treated as "no session" */
  } finally {
    db?.close();
  }
  return undefined;
}
