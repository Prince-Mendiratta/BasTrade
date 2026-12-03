// MCX M1 — an MCX position row exists, and EVERY reader handles it (03 §1 item 5, §4 M1 "Done when";
// 10 §1 item 3). Written BEFORE the code.
//
// No MCX order can be placed in M1 (the gates are shut), so the row is written straight into the
// store, exactly as the order manager would write it. Then:
//   • the store reads it back (no "partial FUT snapshot" throw) with its qtyUnit / pointValue, and
//     the ₹ figures (deployed capital, open risk) take the point value;
//   • the feed subscribes its contract by the key label "MCX:<token>" with exchangeType 5; a held
//     row on an exchange the feed does not know is a P1, never skipped silently;
//   • the paper book reports its contract key;
//   • the square-off never sweeps it at an NSE time (no MCX square-off until M7) and pages P1;
//     the exit watchdog runs over it;
//   • AngelBroker maps MCX broker rows to our position by EXCHANGE + TOKEN (MCX shares 117 tokens
//     with NSE / NFO), so the supervisor sees the live MCX position as held — it does not book it
//     flat and cancel its stop (10 §1 item 3);
//   • P&L is booked × pointValue: GOLDM ₹10 / point / lot, ZINC ₹5,000 / point / lot.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { planFeedSubscriptions } from "../../src/broker/feedPlan.ts";
import { feedSubscriptions } from "../../src/bootstrap.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { SquareOffWatchdog } from "../../src/execution/squareOff.ts";
import { ExitWatchdog } from "../../src/execution/exitWatchdog.ts";
import { PositionSupervisor, type SupervisorAlert } from "../../src/execution/supervisor.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { auditRepo, dayStateRepo, eodRunRepo, paperOrdersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { NFO_ROWS } from "../helpers/nfo.ts";
import { GOLD_FEB, GOLDM_JAN, MCX_ROWS, ZINC_DEC, insertMcxRow } from "../helpers/mcx.ts";
import { pointValueOf } from "../../src/market/segment.ts";

const TODAY = "2026-12-04"; // a Friday, an NSE trading day
const at = (hhmm: string, plusS = 0) => new Date(Date.parse(`${TODAY}T${hhmm}:00.000+05:30`) + plusS * 1000);
const RESOLVER = buildResolver([...NFO_ROWS, ...MCX_ROWS], ["NSE", "NFO"]);
const CAL = new TradingCalendar();

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, TODAY);
});
afterEach(() => db.close());

const audits = (reason: string) => auditRepo.getAll(db).filter((a) => a.reason === reason);

describe("the store reads an MCX row", () => {
  it("getById: the whole MCX snapshot with qtyUnit / pointValue — no throw", () => {
    const id = insertMcxRow(db);
    expect(positionsRepo.getById(db, id)!.instrument).toEqual(GOLDM_JAN);
    const z = insertMcxRow(db, { snapshot: ZINC_DEC, qty: 5, entryPrice: 280, slPrice: 277.2, targetPrice: 285.6 });
    expect(positionsRepo.getById(db, z)!.instrument).toEqual(ZINC_DEC);
  });

  it("the write path round-trips them: insertPending (the order manager's write-ahead) → promoteToOpen → getById", () => {
    const id = positionsRepo.insertPending(db, { symbol: "MCX:GOLDM1!", qty: 100, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "paper", instrument: GOLDM_JAN, capitalCharge: 90_000 });
    positionsRepo.promoteToOpen(db, id, { entryPrice: 130_000, slPrice: 128_700, targetPrice: 132_600, slOrderId: "S", targetOrderId: "T", openedAt: at("10:00") });
    expect(positionsRepo.getById(db, id)!.instrument).toEqual(GOLDM_JAN);
  });

  it("getActive / getOpen: the open MCX row carries pointValue; NSE / NFO rows carry none (unchanged)", () => {
    insertMcxRow(db);
    positionsRepo.insertOpen(db, { symbol: "RELIANCE", qty: 10, product: "MIS", entryPrice: 2500, slPrice: 2475, targetPrice: 2550, entryOrderId: "E", slOrderId: "S", targetOrderId: "T", openedAt: at("10:00") });
    const active = positionsRepo.getActive(db);
    expect(active.find((p) => p.symbol === "MCX:GOLDM1!")).toMatchObject({ kind: "FUT", underlying: "GOLDM", lotSize: 100, pointValue: 0.1, capitalCharge: 90_000, riskAtStop: 13_000 });
    expect("pointValue" in active.find((p) => p.symbol === "RELIANCE")!).toBe(false);
    expect(positionsRepo.getOpen(db).map((p) => p.symbol).sort()).toEqual(["MCX:GOLDM1!", "RELIANCE"]);
  });

  it("deployed capital: a row with no stored charge falls back to qty × entry × pointValue (₹13 lakh, not ₹1.3 crore)", () => {
    insertMcxRow(db, { capitalCharge: null, mode: "paper" });
    expect(positionsRepo.deployedCapital(db, "paper")).toBe(1_300_000);
    // The fill charge of a pending MCX row with no reservation is valued the same way.
    const id = positionsRepo.insertPending(db, { symbol: "MCX:ZINC1!", qty: 5, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live", instrument: ZINC_DEC });
    positionsRepo.promoteToOpen(db, id, { entryPrice: 280, slPrice: 277.2, targetPrice: 285.6, slOrderId: "S", targetOrderId: "T", openedAt: at("10:00") });
    expect(positionsRepo.deployedCapital(db, "live")).toBe(1_400_000);
  });

  it("FAIL-SAFE: an MCX row with no usable point value / qty unit reads WITHOUT throwing, marked unusable (null) — never 1", () => {
    for (const bad of [{ rawPointValue: null }, { rawQtyUnit: null }, { rawPointValue: null, rawQtyUnit: null }, { rawPointValue: 0 }, { rawPointValue: -10 }, { rawQtyUnit: "grams" }]) {
      const fresh = openDb(":memory:");
      const id = insertMcxRow(fresh, bad);
      const inst = positionsRepo.getById(fresh, id)!.instrument!;
      expect(inst).toMatchObject({ kind: "FUT", exchange: "MCX", token: "578779" }); // still the whole contract: it can be protected
      expect(pointValueOf(inst)).toBeNull();
      expect(positionsRepo.getActive(fresh)[0]!.pointValue).toBeNull();
      fresh.close();
    }
  });

  it("FAIL-SAFE: deployed capital with an MCX row of unknown value and no stored charge is unknown → Infinity (every entry in the lane SKIPs)", () => {
    insertMcxRow(db, { capitalCharge: null, rawPointValue: null, mode: "paper" });
    expect(positionsRepo.deployedCapital(db, "paper")).toBe(Number.POSITIVE_INFINITY);
    expect(positionsRepo.deployedCapital(db, "live")).toBe(0); // the other lane is untouched
  });
});

describe("the feed subscribes a held MCX contract", () => {
  it("planFeedSubscriptions: the key label MCX:<token> with exchangeType 5", () => {
    const p = planFeedSubscriptions({ equities: [], futures: [], held: [{ symbol: "MCX:GOLDM1!", exchange: "MCX", token: "578779" }], today: TODAY, resolver: RESOLVER });
    expect(p.subscriptions).toEqual([{ symbol: "MCX:578779", token: "578779", exchangeType: 5 }]);
    expect(p.alarms).toEqual([]);
  });

  it("an MCX token equal to an NSE token is a different subscription (keyed exchangeType:token)", () => {
    const p = planFeedSubscriptions({
      equities: [{ symbol: "RELIANCE", token: "2885" }],
      futures: [],
      held: [{ symbol: "MCX:X1!", exchange: "MCX", token: "2885" }],
      today: TODAY,
      resolver: RESOLVER,
    });
    expect(p.subscriptions).toEqual([
      { symbol: "RELIANCE", token: "2885", exchangeType: 1 },
      { symbol: "MCX:2885", token: "2885", exchangeType: 5 },
    ]);
  });

  it("a held row on an exchange the feed does not know is an ALARM (P1), never skipped silently", () => {
    const p = planFeedSubscriptions({ equities: [], futures: [], held: [{ symbol: "NG1!", exchange: "NCO", token: "12345" }], today: TODAY, resolver: RESOLVER });
    expect(p.subscriptions).toEqual([]);
    expect(p.alarms).toHaveLength(1);
    expect(p.alarms[0]).toMatch(/NG1!.*NCO/);
  });

  it("feedSubscriptions (bootstrap): the open MCX row is subscribed; an unknown-exchange row pages P1 once", () => {
    insertMcxRow(db);
    expect(feedSubscriptions(db, RESOLVER, at("11:00"))).toEqual([{ symbol: "MCX:578779", token: "578779", exchangeType: 5 }]);
    db.query("UPDATE positions SET inst_exchange = 'NCO' WHERE symbol = 'MCX:GOLDM1!'").run();
    expect(feedSubscriptions(db, RESOLVER, at("11:00"))).toEqual([]);
    feedSubscriptions(db, RESOLVER, at("11:00"));
    expect(audits("alert:P1:feed_held_unsubscribed")).toHaveLength(1);
  });
});

describe("the paper book reports the MCX contract key", () => {
  it("listOpenPositions and listOrders carry { exchange: MCX, token }", async () => {
    insertMcxRow(db, { mode: "paper" });
    paperOrdersRepo.insert(db, {
      id: "paper-mcx-1", symbol: "MCX:GOLDM1!", side: "SELL", qty: 100, type: "STOPLOSS_LIMIT", product: "MIS", triggerPrice: 128_700, limitPrice: 128_000,
      placedAt: at("10:00"), exchange: "MCX", symboltoken: "578779", ordertag: null,
    });
    const paper = new PaperBroker({ db, ltpSource: { getLtp: () => 130_000, onTick: () => () => {} }, slippageTicksFor: () => 1, tickSizeFor: () => 0.05, now: () => at("11:00") });
    expect(await paper.listOpenPositions()).toEqual([{ symbol: "MCX:GOLDM1!", qty: 100, product: "MIS", instrument: { exchange: "MCX", token: "578779" } }]);
    expect((await paper.listOrders())[0]).toMatchObject({ orderId: "paper-mcx-1", instrument: { exchange: "MCX", token: "578779" } });
    paper.close();
  });
});

describe("the square-off and the exit watchdog over an MCX row", () => {
  const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };

  it("15:01: the NSE equity row is squared off as today; the MCX rows are NOT (no NSE time for MCX) and page P1 once a day", async () => {
    let clock = at("10:00");
    const broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500);
    const mgr = new OrderManager(broker, db, () => clock, undefined, undefined, { unknownLookup: { sleep: async () => {} } });
    broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    const { entryOrderId, positionId: eq } = await mgr.placeEntry(INTENT);
    await broker.markFilled(entryOrderId, 2500);
    const live = insertMcxRow(db, { mode: "live" });
    const paperRow = insertMcxRow(db, { mode: "paper", entryOrderId: "MCX-E2", slOrderId: "MCX-S2", targetOrderId: "MCX-T2" });
    const pending = insertMcxRow(db, { mode: "live", status: "pending", entryOrderId: "MCX-E3" });
    const alerts: SupervisorAlert[] = [];
    const wd = new SquareOffWatchdog({ db, orderManager: mgr, now: () => clock, calendar: CAL, liveReady: () => true, alert: (a) => alerts.push(a) });

    clock = at("15:01");
    await wd.tick();
    await wd.tick();
    // NSE: squared off exactly as before (a flatten went out for the equity row).
    expect(broker.getOrders().filter((o) => o.purpose === "flatten")).toHaveLength(1);
    expect(positionsRepo.getEod(db, eq).state).not.toBeNull();
    // MCX: untouched — no order, no eod state, still open / pending.
    for (const id of [live, paperRow]) {
      expect(positionsRepo.getById(db, id)!.status).toBe("open");
      expect(positionsRepo.getEod(db, id).state).toBeNull();
    }
    expect(positionsRepo.getById(db, pending)!.status).toBe("pending");
    expect(broker.getOrders().filter((o) => o.symbol.startsWith("MCX:"))).toEqual([]);
    // The paper MCX row has a known point value: no point-value P1.
    expect(alerts.filter((a) => a.code === "mcx_point_value_missing")).toEqual([]);
    // One P1 per LIVE MCX row per day, across ticks. MCX M6 — the PAPER lane sweeps MCX at the MCX
    // square-off time (PAPER_SQUARE_OFF_SEGMENTS), so the paper row is wired: untouched at 15:01, no P1.
    const unwired = alerts.filter((a) => a.code === "squareoff_segment_unwired");
    expect(unwired.map((a) => a.payload.positionId).sort()).toEqual([live, pending].sort());
    expect(unwired.every((a) => a.level === "P1" && a.payload.segment === "MCX_FUT")).toBe(true);
    // eod_run: the NSE segments only (today's EQ label), never an MCX row.
    expect(eodRunRepo.get(db, TODAY, "live", "EQ")).not.toBeNull();
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM eod_run WHERE segment NOT IN ('EQ', 'FUT')").get()!.n).toBe(0);
  });

  it("FAIL-SAFE: the square-off pages P1 mcx_point_value_missing once for a row of unknown value, in BOTH lanes", async () => {
    const mgr = new OrderManager(new MockBroker(), db, () => at("11:00"), undefined, undefined, { unknownLookup: { sleep: async () => {} } });
    const live = insertMcxRow(db, { mode: "live", rawPointValue: null });
    const paperRow = insertMcxRow(db, { mode: "paper", rawQtyUnit: null, entryOrderId: "MCX-E2", slOrderId: "MCX-S2", targetOrderId: "MCX-T2" });
    insertMcxRow(db, { mode: "paper", entryOrderId: "MCX-E3", slOrderId: "MCX-S3", targetOrderId: "MCX-T3" }); // known: no P1
    const alerts: SupervisorAlert[] = [];
    const wd = new SquareOffWatchdog({ db, orderManager: mgr, now: () => at("11:00"), calendar: CAL, liveReady: () => true, alert: (a) => alerts.push(a) });
    await wd.tick();
    await wd.tick();
    const p1 = alerts.filter((a) => a.code === "mcx_point_value_missing");
    expect(p1.map((a) => a.payload.positionId).sort()).toEqual([live, paperRow].sort());
    expect(p1.every((a) => a.level === "P1")).toBe(true);
  });

  it("the exit watchdog ticks over open / pending MCX rows without throwing (and sends nothing for them)", async () => {
    const broker = new MockBroker();
    const mgr = new OrderManager(broker, db, () => at("11:00"), undefined, undefined, { unknownLookup: { sleep: async () => {} } });
    insertMcxRow(db, { mode: "live" });
    insertMcxRow(db, { mode: "paper", entryOrderId: "MCX-E2", slOrderId: "MCX-S2", targetOrderId: "MCX-T2" });
    insertMcxRow(db, { mode: "live", status: "pending", entryOrderId: "MCX-E3" });
    const alerts: SupervisorAlert[] = [];
    const wd = new ExitWatchdog({ db, orderManager: mgr, now: () => at("15:16"), alert: (a) => alerts.push(a) });
    await expect(wd.tick()).resolves.toMatchObject({ entriesExpired: 0, stopsRepriced: 0, stopsFlattened: 0, exitsRepriced: 0 });
    expect(alerts.filter((a) => a.code === "exit_watchdog_error")).toEqual([]);
    expect(broker.getOrders()).toEqual([]);
  });
});

describe("P&L of an MCX position is booked × pointValue", () => {
  it("exitPnl: GOLDM 1 lot (qty 100) +₹100 = ₹1,000; ZINC 1 lot (qty 5) +₹1 = ₹5,000; GOLD 1 lot (qty 1) +₹100 = ₹10,000", () => {
    const mgr = new OrderManager(new MockBroker(), db, () => at("11:00"));
    const g = insertMcxRow(db);
    const z = insertMcxRow(db, { snapshot: ZINC_DEC, qty: 5, entryPrice: 280, slPrice: 277.2, targetPrice: 285.6, entryOrderId: "Z-E", slOrderId: "Z-S", targetOrderId: "Z-T" });
    const gold = insertMcxRow(db, { snapshot: GOLD_FEB, qty: 1, entryPrice: 1_300_000, slPrice: 1_287_000, targetPrice: 1_326_000, entryOrderId: "G-E", slOrderId: "G-S", targetOrderId: "G-T" });
    expect(positionsRepo.getById(db, g)!.instrument!.pointValue).toBe(0.1); // per unit of order quantity
    expect(mgr.exitPnl(positionsRepo.getById(db, g)!, 130_100)).toBe(1_000);
    expect(mgr.exitPnl(positionsRepo.getById(db, z)!, 281)).toBe(5_000);
    expect(mgr.exitPnl(positionsRepo.getById(db, gold)!, 1_300_100)).toBe(10_000);
  });

  it("FAIL-SAFE: with no stored point value, exitPnl REFUSES (null) and pages P1 mcx_point_value_missing once per position", () => {
    const mgr = new OrderManager(new MockBroker(), db, () => at("11:00"));
    const id = insertMcxRow(db, { rawPointValue: null });
    expect(mgr.exitPnl(positionsRepo.getById(db, id)!, 130_100)).toBeNull();
    expect(mgr.exitPnl(positionsRepo.getById(db, id)!, 130_200)).toBeNull();
    expect(audits("alert:P1:mcx_point_value_missing")).toHaveLength(1);
  });

  it("FAIL-SAFE: a target fill on such a row closes it with NO P&L (NULL) — the day's P&L untouched, no halt — and P1 once", async () => {
    const broker = new MockBroker();
    const mgr = new OrderManager(broker, db, () => at("11:00"), undefined, undefined, { unknownLookup: { sleep: async () => {} } });
    const id = insertMcxRow(db, { mode: "live", rawPointValue: null });
    await mgr.handleOrderUpdate({ orderId: "MCX-T1", status: "FILLED", filledQty: 100, avgPrice: 132_600 });
    const row = db.query<{ status: string; exit_reason: string; pnl: number | null }, [number]>("SELECT status, exit_reason, pnl FROM positions WHERE id = ?").get(id)!;
    expect(row).toEqual({ status: "closed", exit_reason: "target", pnl: null });
    expect(dayStateRepo.get(db, TODAY)).toMatchObject({ realizedPnl: 0, halted: false });
    expect(audits("alert:P1:mcx_point_value_missing")).toHaveLength(1);
  });

  it("a target fill books (target − entry) × qty × pointValue to the row AND the day (GOLDM: 2,600 × 100 × 0.1 = ₹26,000)", async () => {
    const broker = new MockBroker();
    const mgr = new OrderManager(broker, db, () => at("11:00"), undefined, undefined, { unknownLookup: { sleep: async () => {} } });
    const id = insertMcxRow(db, { mode: "live" });
    await mgr.handleOrderUpdate({ orderId: "MCX-T1", status: "FILLED", filledQty: 100, avgPrice: 132_600 });
    const row = db.query<{ status: string; exit_reason: string; pnl: number }, [number]>("SELECT status, exit_reason, pnl FROM positions WHERE id = ?").get(id)!;
    expect(row).toEqual({ status: "closed", exit_reason: "target", pnl: 26_000 });
    expect(dayStateRepo.get(db, TODAY)!.realizedPnl).toBe(26_000);
  });
});

describe("AngelBroker maps MCX broker rows by exchange + token; the supervisor sees the position as held", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let positions: unknown[] = [];
  let orders: unknown[] = [];
  let trades: unknown[] = [];
  let writes: string[] = [];
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        const name = path.slice(path.lastIndexOf("/") + 1);
        if (["placeOrder", "modifyOrder", "cancelOrder"].includes(name)) {
          writes.push(name);
          return Response.json({ status: true, message: "SUCCESS", errorcode: "", data: { orderid: "X1" } });
        }
        const data = name === "getPosition" ? positions : name === "getOrderBook" ? orders : name === "getTradeBook" ? trades : name === "getHolding" ? [] : null;
        return Response.json({ status: true, message: "SUCCESS", errorcode: "", data });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.stop(true));
  beforeEach(() => {
    writes = [];
    // Angel's own wording for an MCX contract: symbolname is the UNDERLYING (02 §1.3).
    const base = { tradingsymbol: "GOLDM05JAN27FUT", symbolname: "GOLDM", symboltoken: "578779", exchange: "MCX", producttype: "INTRADAY" };
    positions = [{ ...base, netqty: "100" }];
    orders = [
      { ...base, orderid: "MCX-E1", transactiontype: "BUY", quantity: "100", orderstatus: "complete", ordertype: "LIMIT", variety: "NORMAL", price: "130100", averageprice: "130000", filledshares: "100" },
      { ...base, orderid: "MCX-S1", transactiontype: "SELL", quantity: "100", orderstatus: "trigger pending", ordertype: "STOPLOSS_LIMIT", variety: "STOPLOSS", triggerprice: "128700", price: "128000", averageprice: "0", filledshares: "0" },
      { ...base, orderid: "MCX-T1", transactiontype: "SELL", quantity: "100", orderstatus: "open", ordertype: "LIMIT", variety: "NORMAL", price: "132600", averageprice: "0", filledshares: "0" },
    ];
    trades = [{ ...base, orderid: "MCX-E1", transactiontype: "BUY", fillsize: "100", fillprice: "130000" }];
  });

  const angelFor = (d: Database) =>
    new AngelBroker({ rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", readMinIntervalMs: 0 }), resolver: RESOLVER, ltpSource: { getLtp: () => 130_000 }, db: d });

  it("listOpenPositions / listOrders / listTrades report our symbol and the MCX key when our live row holds that contract", async () => {
    insertMcxRow(db);
    const a = angelFor(db);
    expect(await a.listOpenPositions()).toEqual([{ symbol: "MCX:GOLDM1!", qty: 100, product: "MIS", instrument: { exchange: "MCX", token: "578779" } }]);
    for (const o of await a.listOrders()) expect(o).toMatchObject({ symbol: "MCX:GOLDM1!", instrument: { exchange: "MCX", token: "578779" } });
    expect((await a.listTrades())[0]).toMatchObject({ symbol: "MCX:GOLDM1!", qty: 100, instrument: { exchange: "MCX", token: "578779" } });
  });

  it("with no MCX row of ours: the full tradingsymbol — never the bare underlying, and never an NSE / NFO row that shares the token", async () => {
    // MCX shares tokens with NSE / NFO (10 §2.1: 117 of them): rows of ours on those exchanges must not capture the MCX row.
    positionsRepo.insertPending(db, { symbol: "COLLIDE", qty: 1, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live",
      instrument: { kind: "EQ", underlying: "COLLIDE", exchange: "NSE", token: "578779", tradingsymbol: "COLLIDE-EQ", lotSize: 1, tickSize: 0.05 } });
    positionsRepo.insertPending(db, { symbol: "NIFTYX1!", qty: 65, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live",
      instrument: { kind: "FUT", underlying: "NIFTY", exchange: "NFO", token: "578779", tradingsymbol: "NIFTYX", expiry: "2026-12-29", lotSize: 65, tickSize: 0.1 } });
    const a = angelFor(db);
    expect((await a.listOpenPositions())[0]).toEqual({ symbol: "GOLDM05JAN27FUT", qty: 100, product: "MIS", instrument: { exchange: "MCX", token: "578779" } });
    expect((await a.listOrders())[0]!.symbol).toBe("GOLDM05JAN27FUT");
    expect((await a.listTrades())[0]!.symbol).toBe("GOLDM05JAN27FUT");
  });

  it("FAIL-SAFE: with NO stored point value the supervisor still keeps the position protected (open, legs kept, nothing cancelled), with no ₹ math, and pages P1 once", async () => {
    let clock = at("11:00");
    const id = insertMcxRow(db, { openedAt: at("10:00").toISOString(), rawPointValue: null, rawQtyUnit: null });
    const a = angelFor(db);
    const mgr = new OrderManager(a, db, () => clock, undefined, undefined, { unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true } });
    const alerts: SupervisorAlert[] = [];
    for (let pass = 0; pass < 3; pass++) {
      clock = new Date(clock.getTime() + 6 * 60_000);
      await new PositionSupervisor({ db, broker: a, orderManager: mgr, now: () => clock, alert: (x) => void alerts.push(x), inTradingWindow: () => true, ordertagEchoVerified: true }).runOnce();
    }
    const row = positionsRepo.getById(db, id)!;
    expect(row).toMatchObject({ status: "open", slOrderId: "MCX-S1", targetOrderId: "MCX-T1" });
    expect(writes).toEqual([]);
    expect(alerts.filter((x) => x.code === "mcx_point_value_missing")).toHaveLength(1);
    expect(alerts.filter((x) => x.code === "mcx_point_value_missing")[0]!.level).toBe("P1");
    expect(alerts.map((x) => x.code).filter((c) => /orphan|external|flat|naked|error/.test(c))).toEqual([]);
    expect(db.query<{ pnl: number | null }, [number]>("SELECT pnl FROM positions WHERE id = ?").get(id)!.pnl).toBeNull();
  });

  it("the supervisor, over three passes, keeps the live MCX position open with its stop and target — no external exit, no cancel, no orphan", async () => {
    let clock = at("11:00");
    const id = insertMcxRow(db, { openedAt: at("10:00").toISOString() });
    const a = angelFor(db);
    const mgr = new OrderManager(a, db, () => clock, undefined, undefined, { unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true } });
    const alerts: SupervisorAlert[] = [];
    for (let pass = 0; pass < 3; pass++) {
      clock = new Date(clock.getTime() + 6 * 60_000);
      await new PositionSupervisor({ db, broker: a, orderManager: mgr, now: () => clock, alert: (x) => void alerts.push(x), inTradingWindow: () => true, ordertagEchoVerified: true }).runOnce();
    }
    const row = positionsRepo.getById(db, id)!;
    expect(row.status).toBe("open");
    expect(row.slOrderId).toBe("MCX-S1");
    expect(row.targetOrderId).toBe("MCX-T1");
    expect(writes).toEqual([]);
    expect(alerts.map((x) => x.code).filter((c) => /orphan|external|flat|naked/.test(c))).toEqual([]);
  });
});
