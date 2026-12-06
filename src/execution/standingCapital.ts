// Simple-UX (Dec 2026) — paper trading needs no daily paperwork.
//
// The trader's rule "total capital re-confirmed each morning" protects REAL money. The paper lane's
// capital is a STANDING setting instead: a saved paper capital (> 0) confirms the paper lane every day,
// automatically. The shared day flag (day_state.capital_confirmed) is never written for it, so the
// live lane still needs today's confirmation (POST /api/capital, the dashboard's Start the day), and
// decide()'s capital_not_confirmed gate itself is unchanged: only the paper lane's input is.

import type { Database } from "bun:sqlite";
import type { Settings } from "../engine/types.ts";

/** The paper lane's capital is confirmed automatically: a positive saved paper capital. */
export function paperCapitalStanding(s: Pick<Settings, "paperTotalCapital">): boolean {
  return Number.isFinite(s.paperTotalCapital) && s.paperTotalCapital > 0;
}

/**
 * Does anything trade on the LIVE lane? Global paper mode off AND at least one enabled symbol not
 * flagged paper. No settings row = nothing trades live. (The morning capital page and the digest only
 * nag about the capital when this is true, or when the paper capital is not saved.)
 */
export function liveLaneInUse(db: Database): boolean {
  const s = db.query<{ g: number }, []>("SELECT global_paper_mode AS g FROM settings WHERE id = 1").get();
  if (!s || s.g === 1) return false;
  const n = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM symbols WHERE enabled = 1 AND paper_mode = 0").get()?.n ?? 0;
  return n > 0;
}

/**
 * Is today's capital confirmation still OWED by the trader? The day flag, unless only the paper lane
 * trades and a paper capital is saved (then paper confirms itself).
 */
export function capitalConfirmationOwed(db: Database, dayConfirmed: boolean): boolean {
  if (dayConfirmed) return false;
  if (liveLaneInUse(db)) return true;
  const p = db.query<{ c: number }, []>("SELECT paper_total_capital AS c FROM settings WHERE id = 1").get();
  return !(p && paperCapitalStanding({ paperTotalCapital: p.c }));
}
