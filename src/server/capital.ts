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
// Kept out of webhook.ts so createApp stays thin — it just delegates here. AUTH NOTE: like
// the other /api/* routes this will be wrapped by the dashboard session guard in Task 1.9;
// for now it is an unauthenticated /api/* route.

import type { Database } from "bun:sqlite";
import { settingsRepo, dayStateRepo, auditRepo } from "../store/repositories.ts";

export interface CapitalDeps {
  db: Database;
  /** Injected clock so "today" matches the rest of the app (and tests can simulate rollover). */
  now: () => Date;
}

/** Handle POST /api/capital: set total_capital + confirm today's capital → JSON result. */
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

  const today = now().toISOString().slice(0, 10);
  // Atomic (M7): set the cap + confirm today in one transaction so they can't diverge.
  db.transaction(() => {
    dayStateRepo.ensureToday(db, today);
    settingsRepo.update(db, { totalCapital: amount });
    dayStateRepo.update(db, today, { capitalConfirmed: true });
  })();

  auditRepo.append(db, "order", JSON.stringify({ amount, date: today }), "CAPITAL", null);

  return Response.json({ ok: true, totalCapital: amount, date: today, capitalConfirmed: true });
}
