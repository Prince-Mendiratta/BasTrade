// The live canary and the MCX margin probe reuse the trading core's session: today's
// `angel_session` row, opened READ-ONLY. Neither ever writes the trading DB.
//
// Review L1 — with no session today they REFUSE unless --mint-session is given (a second TOTP login
// can disturb the core's session), and a DB that cannot be read is a refusal naming the error, never
// a silent mint.

import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { angelSessionRepo, type AngelSession } from "../store/repositories.ts";
import { CanaryRefused } from "./errors.ts";

const IST_OFFSET_MS = 5.5 * 3600_000;
const istDay = (ms: number): string => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);

export type SessionChoice = { kind: "reuse"; session: AngelSession } | { kind: "mint" };

const NO_SESSION_HINT =
  "log in from the dashboard first (POST /api/session), or pass --mint-session (a second TOTP login — NOT while the core is trading)";

/**
 * Today's (IST) session from the trading DB, opened read-only; `mint` only when --mint-session.
 * Refuses (CanaryRefused) when there is no usable session today, and when the DB cannot be read.
 */
export function chooseSession(a: { dbPath: string; mintSession: boolean; now?: Date }): SessionChoice {
  if (a.mintSession) return { kind: "mint" };
  if (!existsSync(a.dbPath)) throw new CanaryRefused("no_session", `refused: no trading DB at ${a.dbPath}, so no session today — ${NO_SESSION_HINT}`);
  let db: Database | null = null;
  let s: AngelSession | undefined;
  try {
    db = new Database(a.dbPath, { readonly: true });
    s = angelSessionRepo.get(db);
  } catch (e) {
    throw new CanaryRefused(
      "session_unreadable",
      `refused: could not read the session from ${a.dbPath} (${e instanceof Error ? e.message : String(e)}) — fix that, or ${NO_SESSION_HINT.replace(/^log in from the dashboard first \([^)]*\), or /, "")}`,
    );
  } finally {
    db?.close();
  }
  const now = a.now ?? new Date();
  if (!s || istDay(Date.parse(s.generatedAt)) !== istDay(now.getTime())) {
    throw new CanaryRefused("no_session", `refused: no Angel session for today in ${a.dbPath} — ${NO_SESSION_HINT}`);
  }
  return { kind: "reuse", session: s };
}
