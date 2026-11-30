// POST /api/capital — the morning capital confirmation route (design-spec §6, §9, §10).
//
// Each trading morning the trader re-confirms today's total capital before trading is
// allowed. This route does two things, wrapped in ONE transaction (review item M7) so the
// cap and the confirmation flag can never disagree (e.g. capital_confirmed=true with a
// stale/zero total_capital, which would let the gauntlet trade against the wrong cap):
//   1. settings.total_capital = amount    (the deployment cap the gauntlet's capital check
//                                           reads — qty×LTP must fit total_capital − deployed)
//   2. day_state(today).capital_confirmed = true   (the §7 step-6 gate; until set, every
//                                                    webhook is skipped `capital_not_confirmed`)
//
// J.2 — accepts an optional `mode` ('paper'|'live', default 'live'). With mode='paper' the
// route sets settings.paper_total_capital instead of total_capital (paper's isolated cap).
// capital_confirmed is SHARED across lanes — one morning confirm covers both. Audited with
// the chosen mode so the morning log shows which lane the operator just confirmed.
//
// Kept out of webhook.ts so createApp stays thin — it just delegates here. Like every other
// /api/* route, this is gated by the dashboard session guard (Task 1.9).

import type { Database } from "bun:sqlite";
import { settingsRepo, dayStateRepo, auditRepo } from "../store/repositories.ts";
import { istDate } from "../util/calendar.ts";

export interface CapitalDeps {
  db: Database;
  /** Injected clock so "today" matches the rest of the app (and tests can simulate rollover). */
  now: () => Date;
}

type CapitalMode = "paper" | "live";

/** Handle POST /api/capital: set the chosen lane's capital + confirm today's capital. */
export async function handleCapital(req: Request, deps: CapitalDeps): Promise<Response> {
  const { db, now } = deps;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
  }

  const raw = (body ?? {}) as Record<string, unknown>;
  const amount = typeof raw.amount === "number" ? raw.amount : Number(raw.amount);
  // Money guard: the deployment cap must be a finite positive number.
  if (!Number.isFinite(amount) || amount <= 0) {
    return Response.json({ ok: false, error: "invalid_amount" }, { status: 400 });
  }

  // J.2 — optional mode. Absent → live (back-compat with the pre-J.2 contract).
  let mode: CapitalMode = "live";
  if (raw.mode !== undefined) {
    if (raw.mode === "paper" || raw.mode === "live") {
      mode = raw.mode;
    } else {
      return Response.json({ ok: false, error: "invalid_mode" }, { status: 400 });
    }
  }

  // Wave 2 F4 — the morning FUTURES margin budget (₹), optional: confirmed for today with the capital.
  let futMarginBudget: number | undefined;
  if (raw.futMarginBudget !== undefined) {
    const b = typeof raw.futMarginBudget === "number" ? raw.futMarginBudget : Number(raw.futMarginBudget);
    if (!Number.isFinite(b) || b <= 0) return Response.json({ ok: false, error: "invalid_fut_margin_budget" }, { status: 400 });
    futMarginBudget = b;
  }

  const today = istDate(now()); // R24 — the IST trading date
  // Atomic (M7): set the cap + confirm today in one transaction so they can't diverge.
  db.transaction(() => {
    dayStateRepo.ensureToday(db, today);
    if (mode === "paper") {
      settingsRepo.update(db, { paperTotalCapital: amount });
    } else {
      settingsRepo.update(db, { totalCapital: amount });
    }
    dayStateRepo.update(db, today, { capitalConfirmed: true });
    if (futMarginBudget !== undefined) dayStateRepo.setFutMarginBudget(db, today, futMarginBudget);
  })();

  auditRepo.append(
    db,
    "order",
    JSON.stringify({ amount, mode, date: today, ...(futMarginBudget !== undefined ? { futMarginBudget } : {}) }),
    "CAPITAL",
    null,
  );

  return Response.json({
    ok: true,
    amount,
    mode,
    date: today,
    capitalConfirmed: true,
  });
}
