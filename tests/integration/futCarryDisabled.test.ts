// F3 review HIGH-1 — carry-forward (NRML) futures are HARD-DISABLED in both lanes until F7 builds
// overnight protection. Today a lapsed NRML stop is re-armed at 09:15+ at its OLD level with no gap
// check (live), or never (paper). Three independent locks, each tested:
//
//   1. decide(): a FUT symbol with product NRML SKIPs `fut_carry_disabled` unless
//      settings.futCarryEnabled === true (default absent = false; only F7 flips it).
//   2. OrderManager.reserveEntry throws for a FUT + NRML intent in BOTH lanes, before anything is
//      written or sent, unless the manager is built with futCarryEnabled (F7).
//   3. The dashboard API refuses product NRML on a FUT symbol (with the reason).

import { describe, it, expect } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { createApp } from "../../src/server/webhook.ts";
import { settingsRepo, symbolsRepo, dayStateRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { futSettings, reason, runFut } from "../helpers/futures.ts";

describe("HIGH-1 (1) decide(): fut_carry_disabled", () => {
  const off = { ...futSettings, futCarryEnabled: undefined };
  it("NRML on a FUT symbol SKIPs fut_carry_disabled when futCarryEnabled is absent or false", () => {
    expect(reason(runFut({ config: { product: "NRML" }, settings: off }))).toBe("fut_carry_disabled");
    expect(reason(runFut({ config: { product: "NRML" }, settings: { futCarryEnabled: false } }))).toBe("fut_carry_disabled");
  });
  it("it precedes the contract check (no snapshot needed to refuse) and follows futures_not_configured", () => {
    expect(reason(runFut({ config: { product: "NRML" }, settings: off, instrument: null }))).toBe("fut_carry_disabled");
    expect(reason(runFut({ config: { product: "NRML" }, settings: { ...off, futLastEntry: undefined } }))).toBe("futures_not_configured");
  });
  it("MIS futures are unaffected; futCarryEnabled true lets NRML through (F7)", () => {
    expect(reason(runFut({ settings: off }))).toBe("PLACE");
    expect(reason(runFut({ config: { product: "NRML" }, settings: { futCarryEnabled: true } }))).toBe("PLACE");
  });
});

describe("HIGH-1 (2) OrderManager.reserveEntry refuses FUT + NRML in both lanes", () => {
  const intent = (mode: "paper" | "live"): OrderIntent => {
    const d = runFut({ config: { product: "NRML", paperMode: mode === "paper" }, settings: { futCarryEnabled: true } });
    if (d.type !== "PLACE") throw new Error(reason(d));
    return d.order;
  };
  for (const mode of ["paper", "live"] as const) {
    it(`${mode}: throws before any row or order; an F7-built manager (futCarryEnabled) accepts it`, () => {
      const db = openDb(":memory:");
      settingsRepo.ensureDefault(db);
      const broker = new MockBroker();
      broker.setLtp("NFO:58875", 25_700);
      const mgr = new OrderManager(broker, db);
      expect(() => mgr.reserveEntry(intent(mode))).toThrow(/carry-forward/);
      expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions").get()!.n).toBe(0);
      expect(broker.getOrders()).toHaveLength(0);
      const f7 = new OrderManager(broker, db, undefined, undefined, undefined, { futCarryEnabled: true });
      expect(f7.reserveEntry(intent(mode)).positionId).toBeGreaterThan(0);
    });
  }
  it("an equity CNC intent is unaffected", () => {
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    const broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    const mgr = new OrderManager(broker, db);
    expect(mgr.reserveEntry({ symbol: "RELIANCE", side: "BUY", qty: 1, product: "CNC", slPct: 1, targetPct: 2, mode: "paper" }).positionId).toBe(1);
  });
});

describe("HIGH-1 (3) the dashboard API refuses NRML on a FUT symbol", () => {
  it("POST /api/symbols {kind FUT, product NRML} → 400 with the F7 reason; NRML on any symbol stays refused", async () => {
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    settingsRepo.update(db, { webhookSecret: "s" });
    dayStateRepo.ensureToday(db, "2026-12-01");
    const app = createApp({ broker: new MockBroker(), db, now: () => new Date("2026-12-01T04:30:00Z"), auth: { password: "pw", sessionSecret: "x".repeat(32) } });
    const login = await app.fetch(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) }));
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const post = (body: unknown) =>
      app.fetch(new Request("http://localhost/api/symbols", { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) }));
    const base = { symbol: "NIFTY1!", enabled: true, qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 };
    const fut = await post({ ...base, kind: "FUT", product: "NRML" });
    expect(fut.status).toBe(400);
    expect(JSON.stringify(await fut.json())).toMatch(/carry-forward.*disabled/i);
    const eq = await post({ ...base, product: "NRML" });
    expect(eq.status).toBe(400);
    expect(symbolsRepo.get(db, "NIFTY1!")).toBeUndefined();
    await app.worker.stop(1000);
  });
});
