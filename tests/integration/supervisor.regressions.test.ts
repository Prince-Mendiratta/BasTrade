// Wave 2 R1b — regressions found by the migration proof (a supervisor pass on a migrated copy of
// the production DB).
//
//   1. Recording an ACK must never throw on a duplicate broker order id (a UNIQUE index made the
//      re-arm's commit throw AFTER the stop was live — the pass aborted, the stop untracked).
//   2. A CNC long from an earlier day lives in HOLDINGS: the unknown-order cross-check must count
//      them, or a leftover stop intent reads as "the quantity is gone" and the re-arm is held.

import { describe, it, expect } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { PositionSupervisor } from "../../src/execution/supervisor.ts";
import { dayStateRepo, ordersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";

const NOW = new Date("2026-11-30T05:30:00.000Z");

describe("supervisor regressions", () => {
  it("markPlaced with a broker id another intent already holds does not throw", () => {
    const db = openDb(":memory:");
    const base = {
      positionId: 1, role: "S" as const, mode: "live" as const, symbol: "X", instrument: null, side: "SELL" as const,
      positionSide: "LONG" as const, qty: 1, kind: "STOPLOSS_MARKET", product: "MIS" as const, triggerPrice: 1, limitPrice: null, traceId: null, at: NOW,
    };
    const a = ordersRepo.insertIntent(db, { ...base, attempt: 0, ordertag: "B261130S0000010" });
    const b = ordersRepo.insertIntent(db, { ...base, attempt: 1, ordertag: "B261130S0000011" });
    ordersRepo.markPlaced(db, a, "dup-1", NOW);
    expect(() => ordersRepo.markPlaced(db, b, "dup-1", NOW)).not.toThrow();
    expect(ordersRepo.getByBrokerOrderId(db, "dup-1")!.id).toBe(b);
  });

  it("a CNC position from an earlier day with a leftover stop intent is re-armed (holdings count)", async () => {
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    dayStateRepo.ensureToday(db, "2026-11-30");
    const broker = new MockBroker();
    const mgr = new OrderManager(broker, db, () => NOW, undefined, undefined, { unknownLookup: { sleep: async () => {} } });
    const id = positionsRepo.insertOpen(db, {
      symbol: "SBIN", qty: 5, entryPrice: 800, slPrice: 792, targetPrice: 816, product: "CNC",
      openedAt: new Date("2026-11-27T05:00:00.000Z"), entryOrderId: "y-e", slOrderId: "y-s", targetOrderId: "y-t", mode: "live",
    });
    // A stop placement that died with the process yesterday (never reached the broker).
    ordersRepo.insertIntent(db, {
      positionId: id, role: "S", attempt: 0, ordertag: "B261127S0000010", mode: "live", symbol: "SBIN", instrument: null,
      side: "SELL", positionSide: "LONG", qty: 5, kind: "STOPLOSS_MARKET", product: "CNC", triggerPrice: 792, limitPrice: null,
      traceId: null, at: new Date("2026-11-27T09:00:00.000Z"),
    });
    broker.setNetPositions([]);
    broker.setHoldings([{ symbol: "SBIN", qty: 5, product: "CNC" }]);
    const alerts: string[] = [];
    await new PositionSupervisor({ db, broker, orderManager: mgr, now: () => NOW, alert: (a) => void alerts.push(a.code) }).runOnce();
    expect(alerts).not.toContain("rearm_held");
    expect(broker.getOrders().filter((o) => o.purpose === "stop" && o.status === "OPEN")).toHaveLength(1);
    expect(positionsRepo.getById(db, id)!.status).toBe("open");
  });
});
