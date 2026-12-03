// Wave 2 R3b — R24: every day key is the IST trading date, never the UTC date.
//
// Between 00:00 and 05:30 IST the UTC date is still YESTERDAY. A recovery / reconcile / close in
// that window (an overnight reboot) used to write yesterday's day_state and lockout. On a UTC
// host, these must all land on the IST date.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { dayStateRepo, lockoutRepo, settingsRepo } from "../../src/store/repositories.ts";
import { handleCapital } from "../../src/server/capital.ts";

// 00:10 IST on Mon 30 Nov 2026 = 18:40Z on Sun 29 Nov.
const NOW = new Date("2026-11-29T18:40:00.000Z");
const IST_TODAY = "2026-11-30";
const UTC_DATE = "2026-11-29";

describe("R24 — IST day keys on a UTC host", () => {
  let db: Database;
  let broker: MockBroker;
  let mgr: OrderManager;

  beforeEach(() => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    settingsRepo.update(db, { killSwitch: true, totalCapital: 1_000_000, webhookSecret: "s", globalPaperMode: false });
    broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    mgr = new OrderManager(broker, db, () => NOW);
    broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
  });
  afterEach(() => db.close());

  it("a stop-loss exit at 00:10 IST books P&L and the lockout on the IST date", async () => {
    const { entryOrderId } = await mgr.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "CNC", slPct: 1, targetPct: 2 });
    await broker.markFilled(entryOrderId, 1000);
    const sl = broker.getOrders().find((o) => o.type === "STOP_LOSS")!;
    await broker.markFilled(sl.id, 990);
    expect(dayStateRepo.get(db, IST_TODAY)?.realizedPnl).toBe(-100);
    expect(dayStateRepo.get(db, UTC_DATE)).toBeUndefined();
    expect(lockoutRepo.listSymbols(db, IST_TODAY)).toEqual(["RELIANCE"]);
    expect(lockoutRepo.listSymbols(db, UTC_DATE)).toEqual([]);
  });

  it("the morning capital confirmation confirms the IST date", async () => {
    const req = new Request("http://x/api/capital", { method: "POST", body: JSON.stringify({ amount: 500000 }) });
    const res = await handleCapital(req, { db, now: () => NOW });
    expect(res.status).toBe(200);
    expect(dayStateRepo.get(db, IST_TODAY)?.capitalConfirmed).toBe(true);
    expect(dayStateRepo.get(db, UTC_DATE)?.capitalConfirmed ?? false).toBe(false);
  });
});
