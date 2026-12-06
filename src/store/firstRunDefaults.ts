// Simple-UX (Dec 2026) — first-run defaults, so futures are not "OFF" out of the box.
//
// A one-time boot step (the production boot only: wireApp's `firstRunDefaults`). It fills ONLY what is
// unset and never overwrites a value the user set:
//   • the four futures values that are NULL: leverage cap 5, max ₹ risk per trade 7,000, last futures
//     entry 15:00 (only if not after the futures square-off), expiry-day cut-off 14:30;
//   • the daily max-loss where it is 0 (0 = off; futures cannot trade without one): 15,000;
//   • a BRAND-NEW database only (the settings row was just created, so nothing was ever set): the kill
//     switch ARMED and max open positions 1. An existing database keeps its kill switch and max open
//     (a disarmed switch may be the trader's choice).
// The marker settings.first_run_defaults_at makes it run once: a value the user clears later stays
// cleared. One audit row names what was applied.

import type { Database } from "bun:sqlite";
import { auditRepo, futuresSettingsRepo, settingsRepo, type FuturesSettingsUpdate } from "./repositories.ts";
import type { Settings } from "../engine/types.ts";

export const FIRST_RUN_DEFAULTS = {
  futLeverageCap: 5,
  maxRiskPerTrade: 7000,
  futLastEntry: "15:00",
  futExpiryCutoff: "14:30",
  maxDailyLoss: 15_000,
  maxOpenPositions: 1,
  killSwitch: true,
} as const;

export type FirstRunKey = keyof typeof FIRST_RUN_DEFAULTS;

/** Apply the first-run defaults once. Returns the keys applied ([] when already done or nothing unset). */
export function applyFirstRunDefaults(db: Database, o: { fresh: boolean; now: () => Date }): FirstRunKey[] {
  const marker = db.query<{ at: string | null }, []>("SELECT first_run_defaults_at AS at FROM settings WHERE id = 1").get();
  if (!marker || marker.at !== null) return [];

  const applied: FirstRunKey[] = [];
  db.transaction(() => {
    const fut = futuresSettingsRepo.get(db);
    const settings = settingsRepo.get(db);
    const futPatch: FuturesSettingsUpdate = {};
    for (const k of ["futLeverageCap", "maxRiskPerTrade", "futExpiryCutoff"] as const) {
      if (fut[k] === undefined) {
        (futPatch as Record<string, unknown>)[k] = FIRST_RUN_DEFAULTS[k];
        applied.push(k);
      }
    }
    // The last futures entry must not fall after the futures square-off (the PUT route's own rule).
    if (fut.futLastEntry === undefined && FIRST_RUN_DEFAULTS.futLastEntry <= (settings.futSquareOffTime ?? "15:10")) {
      futPatch.futLastEntry = FIRST_RUN_DEFAULTS.futLastEntry;
      applied.push("futLastEntry");
    }
    futuresSettingsRepo.update(db, futPatch);

    const patch: Partial<Settings> = {};
    if (settings.maxDailyLoss === 0) {
      patch.maxDailyLoss = FIRST_RUN_DEFAULTS.maxDailyLoss;
      applied.push("maxDailyLoss");
    }
    if (o.fresh) {
      patch.killSwitch = FIRST_RUN_DEFAULTS.killSwitch;
      patch.maxOpenPositions = FIRST_RUN_DEFAULTS.maxOpenPositions;
      applied.push("killSwitch", "maxOpenPositions");
    }
    settingsRepo.update(db, patch);
    db.query("UPDATE settings SET first_run_defaults_at = ? WHERE id = 1").run(o.now().toISOString());
    if (applied.length > 0) auditRepo.append(db, "order", JSON.stringify({ applied, fresh: o.fresh }), "FIRST_RUN_DEFAULTS", null);
  })();
  return applied;
}
