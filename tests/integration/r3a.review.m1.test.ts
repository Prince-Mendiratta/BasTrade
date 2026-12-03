// R3a review M1 — a protective leg rejected with a SESSION error is proven not placed (the gateway
// refused the token). Once the session is usable again (waited for boundedly) it is re-placed ONCE
// with a bumped attempt; only if that fails does the old path (flatten) run. Without the hook, or if
// the session never becomes usable in time, behaviour is unchanged.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { BrokerError } from "../../src/broker/smartApiRest.ts";
import type { OrderSpec, PlacedOrder } from "../../src/broker/types.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { dayStateRepo, ordersRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";

const NOW = new Date("2026-05-25T04:30:00.000Z");
const TODAY = "2026-05-25";
const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2 };

/** Rejects the next N placements of `purpose` with a session error (or another error). */
class AuthFlakyBroker extends MockBroker {
  fail: Record<string, number> = {};
  code = "AG8001";
  override async placeOrder(spec: OrderSpec): Promise<PlacedOrder> {
    const n = this.fail[spec.purpose] ?? 0;
    if (n > 0) {
      this.fail[spec.purpose] = n - 1;
      throw new BrokerError(this.code, "Invalid Token");
    }
    return super.placeOrder(spec);
  }
}

let db: Database;
let broker: AuthFlakyBroker;
let waits: number[];
let usable: boolean;

function mgr(withHook = true): OrderManager {
  const m = new OrderManager(broker, db, () => NOW, undefined, undefined, {
    ...(withHook
      ? {
          awaitSessionUsable: async (ms: number) => {
            waits.push(ms);
            return usable;
          },
        }
      : {}),
  });
  broker.onOrderUpdate((u) => m.handleOrderUpdate(u));
  return m;
}
const types = () => broker.getOrders().map((o) => o.type);
const pos = () => db.query<{ status: string; exit_reason: string | null }, []>("SELECT status, exit_reason FROM positions ORDER BY id DESC LIMIT 1").get()!;

beforeEach(() => {
  db = openDb(":memory:");
  broker = new AuthFlakyBroker();
  broker.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
  waits = [];
  usable = true;
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 'shared-secret')`,
  ).run();
  dayStateRepo.ensureToday(db, TODAY);
});
afterEach(() => db.close());

describe("M1 — a session error on a protective leg is re-placed once, not flattened", () => {
  it("AG8001 on the STOP → waits for the session → re-placed once (attempt bumped) → protected, no flatten", async () => {
    const m = mgr();
    const { entryOrderId, positionId } = await m.placeEntry(INTENT);
    broker.fail.stop = 1;
    await broker.markFilled(entryOrderId, 2500);
    expect(pos().status).toBe("open");
    expect(types().filter((t) => t === "STOP_LOSS").length).toBe(1);
    expect(types()).not.toContain("MARKET_SELL");
    expect(waits.length).toBe(1);
    expect(waits[0]).toBeLessThanOrEqual(10_000);
    const stops = db.query<{ attempt: number; state: string }, [number]>("SELECT attempt, state FROM orders WHERE position_id = ? AND role = 'S' ORDER BY id").all(positionId);
    expect(stops.map((s) => s.state)).toEqual(["failed", "placed"]);
    expect(stops[1]!.attempt).toBeGreaterThan(stops[0]!.attempt);
    void ordersRepo;
  });

  it("AG8001 on the TARGET → re-placed once → both legs working", async () => {
    const m = mgr();
    const { entryOrderId } = await m.placeEntry(INTENT);
    broker.fail.target = 1;
    await broker.markFilled(entryOrderId, 2500);
    expect(pos().status).toBe("open");
    expect(types().filter((t) => t === "STOP_LOSS").length).toBe(1);
    expect(types().filter((t) => t === "TARGET").length).toBe(1);
  });

  it("the re-placed stop fails with a session error AGAIN → the old path: flatten (never naked)", async () => {
    const m = mgr();
    const { entryOrderId } = await m.placeEntry(INTENT);
    broker.fail.stop = 2;
    await broker.markFilled(entryOrderId, 2500);
    expect(pos().exit_reason).toBe("protect_failed");
    expect(types()).toContain("MARKET_SELL");
  });

  it("the session does not become usable in time → no re-place: flatten", async () => {
    usable = false;
    const m = mgr();
    const { entryOrderId } = await m.placeEntry(INTENT);
    broker.fail.stop = 1;
    await broker.markFilled(entryOrderId, 2500);
    expect(pos().exit_reason).toBe("protect_failed");
  });

  it("a NON-session rejection still flattens at once (no wait, no re-place)", async () => {
    broker.code = "AB4008";
    const m = mgr();
    const { entryOrderId } = await m.placeEntry(INTENT);
    broker.fail.stop = 1;
    await broker.markFilled(entryOrderId, 2500);
    expect(pos().exit_reason).toBe("protect_failed");
    expect(waits).toEqual([]);
  });

  it("without the hook (paper-only / v1 wiring) behaviour is unchanged: flatten", async () => {
    const m = mgr(false);
    const { entryOrderId } = await m.placeEntry(INTENT);
    broker.fail.stop = 1;
    await broker.markFilled(entryOrderId, 2500);
    expect(pos().exit_reason).toBe("protect_failed");
  });

  for (const code of ["AB1010", "AB1011"]) {
    it(`${code} (post-gateway) is NOT re-placed after a wait — R1's existing path runs`, async () => {
      broker.code = code;
      const m = mgr();
      const { entryOrderId } = await m.placeEntry(INTENT);
      broker.fail.stop = 1;
      await broker.markFilled(entryOrderId, 2500);
      expect(waits).toEqual([]);
      expect(pos().exit_reason).toBe("protect_failed");
    });
  }

  it("merge (b): a session-error exit whose re-check refuses the re-send surfaces as ResendRefusedError (square-off: P1 squareoff_not_held, no re-arm)", async () => {
    const m = mgr();
    const { entryOrderId, positionId } = await m.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    expect(pos().status).toBe("open");
    broker.setNetPositions([]); // the broker no longer holds it (the trader closed it by hand)
    broker.fail.flatten = 1; // the square-off exit is rejected at the gateway for its token
    const r = await m.squareOffPosition(positionId, { maxAttempts: 3 });
    expect(r.kind).toBe("failed");
    const reasons = db.query<{ reason: string }, []>("SELECT reason FROM audit_log").all().map((x) => x.reason);
    expect(reasons).toContain("alert:P1:squareoff_not_held");
    expect(reasons).not.toContain("alert:P1:squareoff_stop_rearmed");
    expect(waits.length).toBe(1);
  });
});
