// Wave 2 R3b — the product field on broker trades (BrokerTrade.product).
//
// The R1 nit: the supervisor's G1 trade-net corroboration and its mixed-account (manual trade)
// logic read the trade book by SYMBOL only, so the trader's own CNC (DELIVERY) shares in the same
// symbol were mistaken for ours. Every trade / position read the supervisor uses to judge a row
// must be filtered by the row's product. Hermetic: real AngelBroker + SmartApiRest against the
// stateful mock SmartAPI (OS-picked port) and a temp-file SQLite.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { reconcile } from "../../src/execution/reconciler.ts";
import { auditRepo, dayStateRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderUpdate } from "../../src/broker/types.ts";
import type { SupervisorAlert } from "../../src/execution/supervisor.ts";
import { MockSmartApi, type MockOrder } from "../helpers/mockSmartApi.ts";
import { checkInvariants } from "../helpers/invariants.ts";

const TODAY = "2026-11-30";
const T0 = Date.parse("2026-11-30T05:30:00.000Z"); // 11:00 IST, Mon
const RESOLVER = buildResolver([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000", expiry: "", strike: "-1.000000", lotsize: "1", instrumenttype: "" }]);

let api: MockSmartApi;
let baseUrl: string;
let dir: string;
let db: Database;
let clock: number;
let angel: AngelBroker;
let mgr: OrderManager;
let alerts: SupervisorAlert[];

beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());

beforeEach(() => {
  api.orders.length = 0;
  api.trades.length = 0;
  dir = mkdtempSync(join(tmpdir(), "bastrade-product-"));
  db = openDb(join(dir, "bastrade.db"));
  settingsRepo.ensureDefault(db);
  settingsRepo.update(db, { globalPaperMode: false });
  dayStateRepo.ensureToday(db, TODAY);
  clock = T0;
  angel = new AngelBroker({
    rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", orderTimeoutMs: 500, readTimeoutMs: 2000, readMinIntervalMs: 0 }),
    resolver: RESOLVER,
    ltpSource: { getLtp: () => 2500 },
    db,
  });
  mgr = new OrderManager(angel, db, () => new Date(clock), undefined, undefined, {
    instruments: RESOLVER,
    unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true },
  });
  angel.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
  alerts = [];
});
afterEach(() => {
  try {
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true }); // even when a close throws
  }
});

const supervise = () =>
  reconcile({ broker: angel, db, now: () => new Date(clock), orderManager: mgr, supervisor: { ordertagEchoVerified: true, alert: (a) => alerts.push(a) } });

function push(o: MockOrder): Promise<void> {
  const u: OrderUpdate = { orderId: o.orderid, status: o.status === "complete" ? "FILLED" : "OPEN", filledQty: o.filled };
  if (o.avg > 0) u.avgPrice = o.avg;
  if (o.ordertag) u.ordertag = o.ordertag;
  return angel.emitOrderUpdate(u);
}

/** The trader's own order in the Angel app (no tag), executed at once. */
function manual(side: "BUY" | "SELL", qty: number, producttype: "INTRADAY" | "DELIVERY", price: number): MockOrder {
  const o: MockOrder = {
    orderid: `M${api.orders.length + 1}`, ordertag: undefined, tradingsymbol: "RELIANCE-EQ", symbolname: "RELIANCE", symboltoken: "2885",
    exchange: "NSE", transactiontype: side, ordertype: "MARKET", variety: "NORMAL", producttype, quantity: qty, price: 0, triggerprice: 0,
    status: "open", filled: 0, avg: 0,
  };
  api.orders.push(o);
  api.fill(o.orderid, price);
  return o;
}

async function protectedMis(): Promise<number> {
  const { entryOrderId, positionId } = await mgr.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });
  api.fill(entryOrderId, 2500);
  await push(api.get(entryOrderId));
  expect(positionsRepo.getById(db, positionId)!.status).toBe("open");
  return positionId;
}

describe("BrokerTrade.product", () => {
  it("AngelBroker.listTrades maps producttype (INTRADAY → MIS, DELIVERY → CNC)", async () => {
    manual("BUY", 3, "DELIVERY", 2490);
    manual("BUY", 2, "INTRADAY", 2491);
    const t = await angel.listTrades();
    expect(t.map((x) => x.product)).toEqual(["CNC", "MIS"]);
  });

  it("an unmapped producttype reads as unknown (undefined), never as MIS", async () => {
    const o = manual("BUY", 1, "DELIVERY", 2490);
    api.trades[0]!.producttype = "MARGIN";
    expect(o.orderid).toBeTruthy();
    expect((await angel.listTrades())[0]!.product).toBeUndefined();
  });

  it("the paper and mock brokers report the product of every trade", async () => {
    const pdb = openDb(":memory:");
    const paper = new PaperBroker({ db: pdb, ltpSource: { getLtp: () => 100, onTick: () => () => {} }, slippageTicksFor: () => 0, tickSizeFor: () => 0.05 });
    const id = (await paper.placeOrder({ purpose: "entry", positionSide: "LONG", symbol: "X", qty: 1, product: "CNC", side: "BUY", kind: "MARKET" })).orderId;
    pdb.query("UPDATE paper_orders SET status = 'complete', fill_price = 100 WHERE id = ?").run(id);
    expect((await paper.listTrades())[0]!.product).toBe("CNC");
    pdb.close();
    const mock = new MockBroker();
    const mid = await mock.placeMarketBuy("Y", 1, "MIS");
    mock.setLtp("Y", 10);
    await mock.markFilled(mid, 10);
    expect((await mock.listTrades()).find((x) => x.orderId === mid)!.product).toBe("MIS");
  });
});

describe("supervisor — a manual CNC trade in the same symbol is not ours", () => {
  it("does not BLOCK our MIS row: a missing stop is re-armed despite the trader's own CNC buy", async () => {
    const id = await protectedMis();
    const sl = positionsRepo.getById(db, id)!.slOrderId!;
    api.get(sl).status = "cancelled"; // the stop vanished at the broker (e.g. cancelled in the app)
    manual("BUY", 5, "DELIVERY", 2495); // the trader's own delivery shares
    clock += 60_000;
    await supervise();
    expect(alerts.map((a) => a.code)).not.toContain("mixed_account_hold");
    const now = positionsRepo.getById(db, id)!;
    expect(now.slOrderId).not.toBe(sl);
    expect(api.get(now.slOrderId!).status).toBe("open");
    expect(api.get(now.slOrderId!).producttype).toBe("INTRADAY");
  });

  it("does not CORROBORATE a held MIS row: the trader sold our MIS shares and bought CNC — booked manual, our legs cancelled", async () => {
    const id = await protectedMis();
    const { slOrderId, targetOrderId } = positionsRepo.getById(db, id)!;
    manual("SELL", 10, "INTRADAY", 2510); // the trader closes our MIS position by hand …
    manual("BUY", 10, "DELIVERY", 2511); // … and buys the same quantity for delivery
    clock += 60_000;
    await supervise(); // first flat sighting
    clock += 60_000;
    await supervise(); // second: corroborated by the manual MIS sell
    const row = db.query<{ status: string; exit_reason: string; pnl: number }, [number]>("SELECT status, exit_reason, pnl FROM positions WHERE id = ?").get(id)!;
    expect(row.status).toBe("closed");
    expect(row.exit_reason).toBe("manual");
    expect(row.pnl).toBeCloseTo((2510 - 2500) * 10, 6);
    expect(api.get(slOrderId!).status).toBe("cancelled");
    expect(api.get(targetOrderId!).status).toBe("cancelled");
    expect(alerts.map((a) => a.code)).not.toContain("position_book_contradicted");
    // Nothing of ours is left working against the trader's CNC shares.
    expect(api.working().filter((o) => o.ordertag)).toHaveLength(0);
    expect(auditRepo.getAll(db).some((r) => (r.reason ?? "").includes("open_gone_from_broker:manual"))).toBe(true);
    // I1 is about OUR rows: the trader's CNC holding is theirs (excluded: no tagged row).
    const v = checkInvariants(db, api, TODAY).filter((x) => !x.includes("broker holds 10 RELIANCE"));
    expect(v).toEqual([]);
  });
});

describe("R3b review L4 — a trade of UNKNOWN product never corroborates or prices our exit", () => {
  it("MIS row flat at the broker + an untracked SELL whose product is unknown → not corroborated (P1), never closed at that price", async () => {
    const mdb = openDb(":memory:");
    settingsRepo.ensureDefault(mdb);
    dayStateRepo.ensureToday(mdb, TODAY);
    let now = T0;
    const broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500);
    const m = new OrderManager(broker, mdb, () => new Date(now));
    broker.onOrderUpdate((u) => m.handleOrderUpdate(u));
    const { entryOrderId, positionId } = await m.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });
    await broker.markFilled(entryOrderId, 2500);
    broker.setNetPositions([]); // flat
    broker.addExternalTrade({ orderId: "X1", symbol: "RELIANCE", side: "SELL", qty: 10, price: 2510 }); // no product (unmapped)
    const seen: SupervisorAlert[] = [];
    const pass = () => reconcile({ broker, db: mdb, now: () => new Date(now), orderManager: m, supervisor: { ordertagEchoVerified: true, alert: (a) => seen.push(a), inTradingWindow: () => true } });
    now += 60_000;
    await pass();
    now += 60_000;
    await pass();
    const r = mdb.query<{ status: string; pnl: number | null }, [number]>("SELECT status, pnl FROM positions WHERE id = ?").get(positionId)!;
    expect(r.status).toBe("open");
    expect(seen.map((a) => a.code)).toContain("flat_uncorroborated");
    mdb.close();
  });
});

