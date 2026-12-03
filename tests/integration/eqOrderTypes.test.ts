// Equity order-type swap (Dec 2026) — the order manager + exit watchdog under the equity LIMIT / SL-L
// policy, LIVE lane (AngelBroker against the stateful mock SmartAPI). Written BEFORE the order-manager
// changes (TDD). The paper lane is in tests/integration/paperEqLimit.test.ts.
//
//   • entry: a marketable LIMIT (LTP ± 0.2%, rounded so it never pays more than the buffer); the row
//     records the policy its entry used (positions.order_policy).
//   • stop: SL-L (the legacy trigger, limit 0.5% beyond); target: the LIMIT it always was.
//   • flatten / square-off: a marketable LIMIT off the LIVE quote, then the LAST quote (paged), never
//     the entry fill; no price at all → nothing is cancelled, the stop stays.
//   • THE SWITCH never affects a position already open: every later order of a row is built with the
//     policy its entry used; a row with NO recorded policy uses the CURRENT setting (review: fail
//     toward the types NSE accepts — pre-swap rows are backfilled 'market_slm' by the migration).
//   • the exit watchdog is kind-agnostic: the equity entry TTL (eqEntryTtlS), the SL-L gap-through
//     (reprice → cancel-proven + LIMIT flatten), the exit reprice.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { ExitWatchdog } from "../../src/execution/exitWatchdog.ts";
import type { SupervisorAlert } from "../../src/execution/supervisor.ts";
import { buildOrderPolicy, type EquityOrderPolicyName } from "../../src/execution/orderPolicy.ts";
import { lockoutRepo, positionsRepo } from "../../src/store/repositories.ts";
import { parseOrdertag } from "../../src/execution/ordertag.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { MockSmartApi, type MockOrder } from "../helpers/mockSmartApi.ts";
import { checkInvariants } from "../helpers/invariants.ts";
import { audits, buildFutCore, DATE, ist, pushLive, type FutCore } from "../helpers/futCore.ts";

let api: MockSmartApi;
let baseUrl: string;
beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());

const S = "RELIANCE"; // tick ₹0.05 (tests/helpers/nfo.ts)
const sw: { name: EquityOrderPolicyName } = { name: "limit_sll" };
let core: FutCore;
let alerts: SupervisorAlert[];
let wd: ExitWatchdog;
beforeEach(() => {
  api.orders.length = 0;
  api.trades.length = 0;
  api.hits.length = 0;
  api.triggered.clear();
  sw.name = "limit_sll";
  core = buildFutCore(baseUrl, { policy: buildOrderPolicy({ equityPolicy: () => sw.name }) });
  alerts = [];
  wd = new ExitWatchdog({ db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t), alert: (a) => alerts.push(a) });
});

const at = (hhmm: string, plusS = 0) => ist(hhmm) + plusS * 1000;
const codes = () => alerts.map((a) => a.code);
const modifies = () => api.hits.filter((h) => h.path.endsWith("/modifyOrder"));
const roleOf = (o: MockOrder) => (o.ordertag ? parseOrdertag(o.ordertag)?.role : undefined);
const inv = () => checkInvariants(core.db, api, DATE);
const row = (id: number) => {
  const r = core.db.query<{ exit_reason: string | null; pnl: number | null }, [number]>("SELECT exit_reason, pnl FROM positions WHERE id = ?").get(id)!;
  return { ...positionsRepo.getById(core.db, id)!, exitReason: r.exit_reason, pnl: r.pnl };
};
const intent = (side: "BUY" | "SELL" = "BUY", qty = 10): OrderIntent => ({ symbol: S, side, qty, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });

/** A live RELIANCE long entered at LTP 2,500 and filled at 2,501 → stop 2,475.99 / target 2,551.02. */
async function openLong(): Promise<{ id: number; entry: string; sl: string; tg: string }> {
  core.ticks.px.set(S, 2500);
  const { positionId, entryOrderId } = await core.mgr.placeEntry(intent());
  api.fill(entryOrderId, 2501);
  await pushLive(core, api, entryOrderId);
  const p = positionsRepo.getById(core.db, positionId)!;
  return { id: positionId, entry: entryOrderId, sl: p.slOrderId!, tg: p.targetOrderId! };
}

describe("limit_sll — the entry and its protection", () => {
  it("LONG: a LIMIT BUY at LTP × 1.002 (₹2,505), the row records limit_sll; the fill places an SL-L stop + the LIMIT target", async () => {
    const { id, entry, sl, tg } = await openLong();
    expect(api.get(entry)).toMatchObject({ ordertype: "LIMIT", variety: "NORMAL", transactiontype: "BUY", price: 2505, quantity: 10 });
    expect(row(id).orderPolicy).toBe("limit_sll");
    // trigger 2,475.99 → nearest tick 2,476 (as the legacy SL-M); limit 2,475.99 × 0.995 = 2,463.60 (rounded down)
    expect(api.get(sl)).toMatchObject({ ordertype: "STOPLOSS_LIMIT", variety: "STOPLOSS", transactiontype: "SELL", triggerprice: 2476, price: 2463.6, quantity: 10 });
    expect(api.get(tg)).toMatchObject({ ordertype: "LIMIT", variety: "NORMAL", transactiontype: "SELL", price: 2551, quantity: 10 });
    expect(row(id)).toMatchObject({ status: "open", slPrice: 2476, targetPrice: 2551 });
    expect(inv()).toEqual([]);
  });

  it("SHORT: a LIMIT SELL at LTP × 0.998 (₹2,495); SL-L BUY stop (trigger rounded down, limit up)", async () => {
    core.ticks.px.set(S, 2500);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(intent("SELL"));
    expect(api.get(entryOrderId)).toMatchObject({ ordertype: "LIMIT", transactiontype: "SELL", price: 2495 });
    api.fill(entryOrderId, 2499);
    await pushLive(core, api, entryOrderId);
    const p = row(positionId);
    // 2,499 × 1.01 = 2,523.99 → trigger DOWN 2,523.95; limit 2,523.99 × 1.005 = 2,536.60 → UP 2,536.65
    expect(api.get(p.slOrderId!)).toMatchObject({ ordertype: "STOPLOSS_LIMIT", transactiontype: "BUY", triggerprice: 2523.95, price: 2536.65 });
    expect(p.side).toBe("SHORT");
  });

  it("a cold feed refuses the LIMIT entry (no price, no trade) — nothing reaches the broker", async () => {
    await expect(core.mgr.placeEntry(intent())).rejects.toThrow(/quote|LTP/);
    expect(api.orders).toHaveLength(0);
  });

  it("market_slm (the rollback) → MARKET entry, SL-M stop, the row records market_slm", async () => {
    sw.name = "market_slm";
    const { id, entry, sl } = await openLong();
    expect(api.get(entry)).toMatchObject({ ordertype: "MARKET", price: 0 });
    expect(api.get(sl)).toMatchObject({ ordertype: "STOPLOSS_MARKET", triggerprice: 2476, price: 0 });
    expect(row(id).orderPolicy).toBe("market_slm");
  });
});

describe("THE SWITCH never affects a position already open", () => {
  it("opened under limit_sll, switched to market_slm: its re-armed stop is SL-L, its square-off a LIMIT; the NEXT entry is MARKET", async () => {
    const { id, sl } = await openLong();
    sw.name = "market_slm";
    // The stop dies at the broker (e.g. an RMS cancel): the re-arm is built with the row's policy.
    await core.angel.cancelOrder(sl, { variety: "STOPLOSS" });
    const r = await core.mgr.rearm(id, { stop: true, target: false });
    expect(r.rearmed).toBe(1);
    const sl2 = row(id).slOrderId!;
    expect(sl2).not.toBe(sl);
    expect(api.get(sl2)).toMatchObject({ ordertype: "STOPLOSS_LIMIT", triggerprice: 2476, price: 2463.6 });
    core.ticks.px.set(S, 2520);
    const out = await core.mgr.squareOffPosition(id, { maxAttempts: 3 });
    expect(out.kind).toBe("placed");
    const q = api.working().filter((o) => roleOf(o) === "Q");
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ ordertype: "LIMIT", transactiontype: "SELL", price: 2515 }); // 2,520 × 0.998 = 2,514.96 → UP to the tick
    api.fill(q[0]!.orderid, 2519);
    await pushLive(core, api, q[0]!.orderid);
    expect(row(id)).toMatchObject({ status: "closed", exitReason: "eod" });
    const next = await core.mgr.placeEntry(intent());
    expect(api.get(next.entryOrderId).ordertype).toBe("MARKET");
    expect(row(next.positionId).orderPolicy).toBe("market_slm");
  });

  it("opened under market_slm, switched to limit_sll: its square-off is the legacy MARKET", async () => {
    sw.name = "market_slm";
    const { id } = await openLong();
    sw.name = "limit_sll";
    const out = await core.mgr.squareOffPosition(id, { maxAttempts: 3 });
    expect(out.kind).toBe("placed");
    const q = api.orders.filter((o) => roleOf(o) === "Q");
    expect(q.map((o) => o.ordertype)).toEqual(["MARKET"]);
  });

  it("a row with NO recorded policy (NULL) uses the CURRENT setting — never silently the legacy MARKET / SL-M", async () => {
    const { id, sl } = await openLong();
    core.db.query("UPDATE positions SET order_policy = NULL WHERE id = ?").run(id);
    await core.angel.cancelOrder(sl, { variety: "STOPLOSS" });
    await core.mgr.rearm(id, { stop: true, target: false });
    expect(api.get(row(id).slOrderId!).ordertype).toBe("STOPLOSS_LIMIT"); // the setting is limit_sll
    sw.name = "market_slm";
    const sl2 = row(id).slOrderId!;
    await core.angel.cancelOrder(sl2, { variety: "STOPLOSS" });
    await core.mgr.rearm(id, { stop: true, target: false });
    expect(api.get(row(id).slOrderId!).ordertype).toBe("STOPLOSS_MARKET"); // …and follows it
  });

  it("a pre-swap row (backfilled 'market_slm' by the migration) keeps the legacy orders under limit_sll", async () => {
    const { id, sl } = await openLong();
    core.db.query("UPDATE positions SET order_policy = 'market_slm' WHERE id = ?").run(id);
    await core.angel.cancelOrder(sl, { variety: "STOPLOSS" });
    await core.mgr.rearm(id, { stop: true, target: false });
    expect(api.get(row(id).slOrderId!).ordertype).toBe("STOPLOSS_MARKET");
  });

  it("an adopted orphan (protectOrphan) records the CURRENT policy and is protected with it", async () => {
    core.ticks.px.set(S, 2500);
    const id = await core.mgr.protectOrphan({ symbol: S, side: "LONG", qty: 10, product: "MIS", mode: "live" }, 2500, { slPct: 1, targetPct: 2 });
    expect(row(id).orderPolicy).toBe("limit_sll");
    expect(api.get(row(id).slOrderId!)).toMatchObject({ ordertype: "STOPLOSS_LIMIT", triggerprice: 2475 });
  });
});

describe("review — sim invariant I8: no NSE MARKET / SL-M of ours reaches the broker unless its row is market_slm", () => {
  it("a tagged MARKET for a limit_sll row is a violation; the same order for a market_slm row is not", async () => {
    const { buildOrdertag } = await import("../../src/execution/ordertag.ts");
    const { id } = await openLong();
    expect(inv()).toEqual([]);
    const tag = buildOrdertag({ at: new Date(core.clock.t), role: "F", seq: id, attempt: 5 });
    await core.angel.placeOrder({ purpose: "flatten", positionSide: "LONG", symbol: S, qty: 1, product: "MIS", side: "SELL", kind: "MARKET", ordertag: tag });
    expect(inv().some((x) => x.startsWith("I8:") && x.includes(`position ${id}`) && x.includes("limit_sll"))).toBe(true);
    core.db.query("UPDATE positions SET order_policy = 'market_slm' WHERE id = ?").run(id);
    expect(inv().filter((x) => x.startsWith("I8:"))).toEqual([]);
  });
  it("a whole legacy (market_slm) lifecycle satisfies I8", async () => {
    sw.name = "market_slm";
    const { id, sl } = await openLong();
    api.fill(sl, 2475);
    await pushLive(core, api, sl);
    expect(row(id).status).toBe("closed");
    expect(inv()).toEqual([]);
  });
});

describe("review — a low-priced stock's marketable LIMIT is at least one tick through the LTP", () => {
  it("the order manager passes the snapshot's tick: BUY at ₹4.00 (tick ₹0.01) → LIMIT ₹4.01, not the LTP", async () => {
    const { buildResolver } = await import("../../src/broker/instruments.ts");
    const { MockBroker } = await import("../../src/broker/mock.ts");
    const { OrderManager } = await import("../../src/execution/orderManager.ts");
    const { openDb } = await import("../../src/store/db.ts");
    const { settingsRepo } = await import("../../src/store/repositories.ts");
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    const resolver = buildResolver([{ token: "9001", symbol: "PENNY-EQ", name: "PENNY", exch_seg: "NSE", tick_size: "1.000000", lotsize: "1", instrumenttype: "", expiry: "", strike: "-1.000000" }]);
    const broker = new MockBroker();
    broker.setLtp("PENNY", 4);
    const mgr = new OrderManager(broker, db, () => new Date(at("10:00")), undefined, undefined, { instruments: resolver });
    const { entryOrderId } = await mgr.placeEntry({ symbol: "PENNY", side: "BUY", qty: 100, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });
    expect(broker.getOrders().find((o) => o.id === entryOrderId)!.limitPrice).toBeCloseTo(4.01, 9);
    db.close();
  });
});

describe("limit_sll flatten / square-off — priced off the LIVE quote, never the entry fill", () => {
  it("the square-off is a LIMIT SELL at the current LTP × 0.998 (rounded up), not the 2,501 fill", async () => {
    const { id } = await openLong();
    core.ticks.px.set(S, 2450);
    expect((await core.mgr.squareOffPosition(id, { maxAttempts: 3 })).kind).toBe("placed");
    const q = api.working().filter((o) => roleOf(o) === "Q");
    expect(q[0]).toMatchObject({ ordertype: "LIMIT", price: 2445.1 }); // 2,450 × 0.998
  });

  it("a STALE feed prices it off the last LTP and pages P1 flatten_priced_stale once a day", async () => {
    const { id } = await openLong();
    core.ticks.px.set(S, 2450);
    core.ticks.stale.add(S);
    expect((await core.mgr.squareOffPosition(id, { maxAttempts: 3 })).kind).toBe("placed");
    expect(api.working().filter((o) => roleOf(o) === "Q")[0]).toMatchObject({ ordertype: "LIMIT", price: 2445.1 });
    expect(audits(core.db, "alert:P1:flatten_priced_stale")).toHaveLength(1);
  });

  it("no price at all → the round sends nothing and cancels nothing (P1 squareoff_unpriced); the stop stays", async () => {
    const { id, sl } = await openLong();
    core.ticks.px.delete(S);
    const out = await core.mgr.squareOffPosition(id, { maxAttempts: 3 });
    expect(out.kind).toBe("failed");
    expect(api.get(sl).status).toBe("open");
    expect(api.orders.filter((o) => roleOf(o) === "Q")).toHaveLength(0);
    expect(audits(core.db, "alert:P1:squareoff_unpriced")).toHaveLength(1);
  });
});

describe("the exit watchdog — the equity LIMIT entry TTL", () => {
  it("unfilled after eqEntryTtlS (30 s) → cancelled (proven), closed 'unfilled'; nothing before the TTL", async () => {
    core.ticks.px.set(S, 2500);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(intent());
    core.clock.t = at("10:00", 20);
    await wd.tick();
    expect(row(positionId).status).toBe("pending");
    core.clock.t = at("10:00", 31);
    const rep = await wd.tick();
    expect(rep.entriesExpired).toBe(1);
    expect(api.get(entryOrderId).status).toBe("cancelled");
    expect(row(positionId)).toMatchObject({ status: "closed", exitReason: "unfilled", pnl: null });
    expect(inv()).toEqual([]);
  });

  it("a part-fill is kept and protected; the remainder is cancelled", async () => {
    core.ticks.px.set(S, 2500);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(intent("BUY", 10));
    api.fill(entryOrderId, 2501, 4);
    await pushLive(core, api, entryOrderId);
    expect(row(positionId)).toMatchObject({ status: "open", qty: 4 });
    core.clock.t = at("10:00", 31);
    await wd.tick();
    expect(api.get(entryOrderId).status).toBe("cancelled");
    const p = row(positionId);
    expect(p).toMatchObject({ status: "open", qty: 4 });
    expect(api.get(p.slOrderId!)).toMatchObject({ ordertype: "STOPLOSS_LIMIT", quantity: 4, status: "open" });
    expect(inv()).toEqual([]);
  });

  it("the equity TTL is its own setting (eqEntryTtlS), separate from futEntryTtlS", async () => {
    wd = new ExitWatchdog({ db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t), alert: (a) => alerts.push(a), settings: { eqEntryTtlS: 60, futEntryTtlS: 10 } });
    core.ticks.px.set(S, 2500);
    const { positionId } = await core.mgr.placeEntry(intent());
    core.clock.t = at("10:00", 31);
    await wd.tick();
    expect(row(positionId).status).toBe("pending");
    core.clock.t = at("10:01", 1);
    await wd.tick();
    expect(row(positionId)).toMatchObject({ status: "closed", exitReason: "unfilled" });
  });

  it("a legacy MARKET entry is never expired", async () => {
    sw.name = "market_slm";
    core.ticks.px.set(S, 2500);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(intent());
    core.clock.t = at("10:01");
    await wd.tick();
    expect(api.get(entryOrderId).status).toBe("open");
    expect(row(positionId).status).toBe("pending");
  });
});

describe("the exit watchdog — an equity SL-L the market gapped through", () => {
  it("beyond the trigger for ≥ 5 s → its limit is modified to LTP × 0.998 (trigger kept); its fill books a stop-loss + lockout", async () => {
    const { id, sl } = await openLong();
    core.ticks.px.set(S, 2450); // below the 2,463.60 limit: triggered, unfilled
    api.trigger(sl);
    core.clock.t = at("10:05");
    await wd.tick();
    core.clock.t = at("10:05", 3);
    await wd.tick();
    expect(modifies()).toHaveLength(0);
    core.clock.t = at("10:05", 6);
    await wd.tick();
    expect(modifies()).toHaveLength(1);
    expect(api.get(sl)).toMatchObject({ ordertype: "STOPLOSS_LIMIT", price: 2445.1, triggerprice: 2476, quantity: 10, status: "open" });
    expect(audits(core.db, "stop_repriced%")).toHaveLength(1);
    api.fill(sl, 2446);
    await pushLive(core, api, sl);
    expect(row(id)).toMatchObject({ status: "closed", exitReason: "stop_loss" });
    expect(row(id).pnl!).toBeCloseTo((2446 - 2501) * 10, 6);
    expect(lockoutRepo.listSymbols(core.db, DATE)).toContain(S);
    expect(inv()).toEqual([]);
  });

  it("3 reprices that do not fill → cancel target + stop (proven) → ONE LIMIT flatten (role F), P1 stop_gapped_through; its fill books a stop-loss", async () => {
    const { id, sl, tg } = await openLong();
    core.ticks.px.set(S, 2450);
    api.trigger(sl);
    for (const s of [0, 6, 12, 18, 24]) {
      core.clock.t = at("10:05", s);
      await wd.tick();
    }
    expect(modifies()).toHaveLength(3);
    expect(api.get(sl).status).toBe("cancelled");
    expect(api.get(tg).status).toBe("cancelled");
    const f = api.working();
    expect(f.map(roleOf)).toEqual(["F"]);
    expect(f[0]).toMatchObject({ ordertype: "LIMIT", transactiontype: "SELL", quantity: 10, price: 2445.1 });
    expect(codes()).toEqual(["stop_gapped_through"]);
    api.fill(f[0]!.orderid, 2447);
    await pushLive(core, api, f[0]!.orderid);
    expect(row(id)).toMatchObject({ status: "closed", exitReason: "stop_loss" });
    expect(lockoutRepo.listSymbols(core.db, DATE)).toContain(S);
    expect(inv()).toEqual([]);
  });

  it("a legacy SL-M stop is never touched", async () => {
    sw.name = "market_slm";
    await openLong();
    core.ticks.px.set(S, 2450);
    for (const s of [0, 6, 12, 18, 24]) {
      core.clock.t = at("10:05", s);
      await wd.tick();
    }
    expect(modifies()).toHaveLength(0);
    expect(codes()).toEqual([]);
  });
});

describe("the exit watchdog — an equity square-off LIMIT the market left behind is repriced", () => {
  it("not marketable for ≥ 5 s → modified to the fresh LTP × 0.998", async () => {
    const { id } = await openLong();
    core.ticks.px.set(S, 2500);
    core.clock.t = at("14:59");
    expect((await core.mgr.squareOffPosition(id, { maxAttempts: 3 })).kind).toBe("placed");
    const q = api.working().filter((o) => roleOf(o) === "Q")[0]!;
    expect(q.price).toBe(2495);
    core.ticks.px.set(S, 2480); // fell away below the 2,495 limit
    core.clock.t = at("14:59", 6);
    const rep = await wd.tick();
    expect(rep.exitsRepriced).toBe(1);
    expect(api.get(q.orderid)).toMatchObject({ ordertype: "LIMIT", price: 2475.05 }); // 2,480 × 0.998 = 2,475.04 → up 2,475.05
  });
});
