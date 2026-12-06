// Simple-UX (Dec 2026) — first-run defaults, so futures are not "OFF" out of the box. Written BEFORE
// the code. Applied once (a marker), only where a value is NULL / unset; a value the user set is never
// overwritten:
//   • futures (NULL only): leverage cap 5, max ₹ risk per trade 7,000, last futures entry 15:00,
//     expiry-day cut-off 14:30;
//   • daily max-loss 15,000 where it is 0 (0 = off: futures cannot trade with it);
//   • a BRAND-NEW database only (the settings row was just created): kill switch ARMED, max open 1.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { futuresSettingsRepo, settingsRepo } from "../../src/store/repositories.ts";
import { applyFirstRunDefaults, FIRST_RUN_DEFAULTS } from "../../src/store/firstRunDefaults.ts";

const AT = new Date("2026-12-06T10:00:00.000Z");
let db: Database;

beforeEach(() => {
  db = openDb(":memory:");
});
afterEach(() => db.close());

const auditRows = () => db.query<{ decision: string; payload: string }, []>("SELECT decision, payload FROM audit_log WHERE decision = 'FIRST_RUN_DEFAULTS'").all();

describe("applyFirstRunDefaults", () => {
  it("the defaults are the agreed numbers", () => {
    expect(FIRST_RUN_DEFAULTS).toEqual({
      futLeverageCap: 5,
      maxRiskPerTrade: 7000,
      futLastEntry: "15:00",
      futExpiryCutoff: "14:30",
      maxDailyLoss: 15_000,
      maxOpenPositions: 1,
      killSwitch: true,
    });
  });

  it("ensureDefault says whether it created the settings row", () => {
    expect(settingsRepo.ensureDefault(db)).toBe(true);
    expect(settingsRepo.ensureDefault(db)).toBe(false);
  });

  it("a brand-new database: every default, the kill switch armed, max open 1, one audit row", () => {
    const fresh = settingsRepo.ensureDefault(db);
    const applied = applyFirstRunDefaults(db, { fresh, now: () => AT });
    expect(applied.sort()).toEqual(["futExpiryCutoff", "futLastEntry", "futLeverageCap", "killSwitch", "maxDailyLoss", "maxOpenPositions", "maxRiskPerTrade"]);
    expect(settingsRepo.get(db)).toMatchObject({ killSwitch: true, maxOpenPositions: 1, maxDailyLoss: 15_000 });
    expect(futuresSettingsRepo.get(db)).toMatchObject({ futLeverageCap: 5, maxRiskPerTrade: 7000, futLastEntry: "15:00", futExpiryCutoff: "14:30" });
    expect(auditRows()).toHaveLength(1);
  });

  it("an existing database: only the NULL futures values and a 0 daily max-loss; the kill switch and max open are left alone", () => {
    settingsRepo.ensureDefault(db);
    settingsRepo.update(db, { killSwitch: false, maxOpenPositions: 3, maxDailyLoss: 0 });
    const applied = applyFirstRunDefaults(db, { fresh: false, now: () => AT });
    expect(applied.sort()).toEqual(["futExpiryCutoff", "futLastEntry", "futLeverageCap", "maxDailyLoss", "maxRiskPerTrade"]);
    expect(settingsRepo.get(db)).toMatchObject({ killSwitch: false, maxOpenPositions: 3, maxDailyLoss: 15_000 });
  });

  it("never overwrites a value the user set", () => {
    settingsRepo.ensureDefault(db);
    settingsRepo.update(db, { maxDailyLoss: 5000 });
    futuresSettingsRepo.update(db, { futLeverageCap: 3, maxRiskPerTrade: 2500, futLastEntry: "14:00", futExpiryCutoff: "13:00" });
    expect(applyFirstRunDefaults(db, { fresh: false, now: () => AT })).toEqual([]);
    expect(settingsRepo.get(db).maxDailyLoss).toBe(5000);
    expect(futuresSettingsRepo.get(db)).toMatchObject({ futLeverageCap: 3, maxRiskPerTrade: 2500, futLastEntry: "14:00", futExpiryCutoff: "13:00" });
  });

  it("runs once: after the marker, a value the user clears later stays cleared (idempotent boot step)", () => {
    const fresh = settingsRepo.ensureDefault(db);
    applyFirstRunDefaults(db, { fresh, now: () => AT });
    futuresSettingsRepo.update(db, { futLeverageCap: null });
    settingsRepo.update(db, { maxDailyLoss: 0, killSwitch: false });
    expect(applyFirstRunDefaults(db, { fresh: false, now: () => AT })).toEqual([]);
    expect(futuresSettingsRepo.get(db).futLeverageCap).toBeUndefined();
    expect(settingsRepo.get(db)).toMatchObject({ maxDailyLoss: 0, killSwitch: false });
    expect(auditRows()).toHaveLength(1);
  });

  it("skips the last futures entry when it would fall after the futures square-off", () => {
    settingsRepo.ensureDefault(db);
    settingsRepo.update(db, { futSquareOffTime: "14:45" });
    const applied = applyFirstRunDefaults(db, { fresh: false, now: () => AT });
    expect(applied).not.toContain("futLastEntry");
    expect(futuresSettingsRepo.get(db).futLastEntry).toBeUndefined();
  });

  it("a reopened on-disk database keeps the marker (the column migrates)", () => {
    const cols = db.query<{ name: string }, []>("PRAGMA table_info(settings)").all().map((r) => r.name);
    expect(cols).toContain("first_run_defaults_at");
    expect(cols).toContain("fut_margin_budget_standing");
  });
});
