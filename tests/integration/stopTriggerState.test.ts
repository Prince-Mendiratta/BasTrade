// F3 review HIGH-2 (raw status) + MEDIUM-5 (paper SL-L realism). Written BEFORE the fix.
//
// Angel reports an UNTRIGGERED stop order as "trigger pending"; once its trigger is hit an SL-L is a
// LIMIT on the book and reads "open". Both normalise to status "open", so a stop that gapped
// through its limit looked like a working stop. BrokerOrder now keeps `rawStatus` and, for a stop
// order, `triggered` (true once the trigger was hit). Paper mirrors it: an SL-L persists
// `triggered_at` when a tick crosses its trigger, and from then on behaves as a LIMIT — it fills on
// ANY later tick that reaches its limit (a bounce back above the trigger included).

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { CURRENT_ORDER_POLICY } from "../../src/execution/orderPolicy.ts";
import { paperOrdersRepo } from "../../src/store/repositories.ts";
import type { OrderUpdate } from "../../src/broker/types.ts";
import { MockSmartApi } from "../helpers/mockSmartApi.ts";
import { buildFutCore, ist, K, type FutCore } from "../helpers/futCore.ts";
import { NIFTY_DEC, refOf } from "../helpers/nfo.ts";

let api: MockSmartApi;
let baseUrl: string;
beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());
let core: FutCore;
let updates: OrderUpdate[];
beforeEach(() => {
  api.orders.length = 0;
  api.trades.length = 0;
  api.hits.length = 0;
  core = buildFutCore(baseUrl);
  updates = [];
  core.paper.onOrderUpdate((u) => void updates.push(u));
});

const leg = { symbol: "NIFTY1!", qty: 65, product: "MIS" as const, kind: "FUT" as const, positionSide: "LONG" as const };
const slSpec = (mode: "paper" | "live") => ({ ...CURRENT_ORDER_POLICY.stop({ ...leg, mode, level: 25_443.1 }), instrument: refOf(NIFTY_DEC) });

describe("HIGH-2 — BrokerOrder keeps the raw status; a stop says whether it triggered (live)", () => {
  it("untriggered SL-L: rawStatus 'trigger pending', triggered false; after the trigger: 'open', triggered true; both status 'open'", async () => {
    const { orderId } = await core.angel.placeOrder(slSpec("live"));
    let o = (await core.angel.listOrders()).find((x) => x.orderId === orderId)!;
    expect(o).toMatchObject({ status: "open", rawStatus: "trigger pending", triggered: false });
    api.trigger(orderId);
    o = (await core.angel.listOrders()).find((x) => x.orderId === orderId)!;
    expect(o).toMatchObject({ status: "open", rawStatus: "open", triggered: true });
  });
  it("a non-stop order carries rawStatus but no triggered flag", async () => {
    const { orderId } = await core.angel.placeOrder({ ...CURRENT_ORDER_POLICY.target({ ...leg, mode: "live", level: 26_214.1 }), instrument: refOf(NIFTY_DEC) });
    const o = (await core.angel.listOrders()).find((x) => x.orderId === orderId)!;
    expect(o.rawStatus).toBe("open");
    expect(o.triggered).toBeUndefined();
  });
});

describe("MEDIUM-5 — paper SL-L: triggered_at, then LIMIT behaviour", () => {
  it("a gap THROUGH the limit triggers it (persisted, visible in the book) without a fill", async () => {
    core.ticks.px.set(K, 25_700);
    const { orderId } = await core.paper.placeOrder(slSpec("paper"));
    expect((await core.paper.listOrders())[0]).toMatchObject({ rawStatus: "trigger pending", triggered: false });
    core.clock.t = ist("11:00");
    await core.ticks.emit(K, 25_300); // below the 25,315.8 limit
    expect(updates).toHaveLength(0);
    expect(paperOrdersRepo.getById(core.db, orderId)!.triggeredAt).toBe(new Date(ist("11:00")).toISOString());
    expect((await core.paper.listOrders())[0]).toMatchObject({ status: "open", rawStatus: "open", triggered: true });
  });

  it("once triggered it fills on a later tick that reaches its limit — even back ABOVE the trigger — at the market − 1 tick", async () => {
    core.ticks.px.set(K, 25_700);
    const { orderId } = await core.paper.placeOrder(slSpec("paper"));
    await core.ticks.emit(K, 25_300);
    await core.ticks.emit(K, 25_500); // above the 25,443.1 trigger: a triggered SL-L SELL limit 25,315.8 is marketable
    expect(updates).toEqual([{ orderId, status: "FILLED", avgPrice: 25_499.9 }]);
  });

  it("a tick between the trigger and the limit still fills at once (unchanged), recording the trigger", async () => {
    core.ticks.px.set(K, 25_700);
    const { orderId } = await core.paper.placeOrder(slSpec("paper"));
    await core.ticks.emit(K, 25_440);
    expect(updates[0]).toMatchObject({ orderId, avgPrice: 25_439.9 });
    expect(paperOrdersRepo.getById(core.db, orderId)!.triggeredAt).not.toBeNull();
  });

  it("an untriggered SL-L that a tick above its trigger reaches does nothing (no trigger, no fill)", async () => {
    core.ticks.px.set(K, 25_700);
    const { orderId } = await core.paper.placeOrder(slSpec("paper"));
    await core.ticks.emit(K, 25_600);
    expect(updates).toHaveLength(0);
    expect(paperOrdersRepo.getById(core.db, orderId)!.triggeredAt).toBeNull();
  });
});
