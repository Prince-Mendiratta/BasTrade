// Wave 2 F3 — DONE-WHEN: an index-futures round trip end to end, BOTH lanes (07 §4 F3).
//
//   alert NIFTY1! (BUY / SELL) → decide() (the F2 engine; the snapshot is built here, as F4's webhook
//   will) → OrderManager → RoutingBroker →
//     PAPER: PaperBroker, filled by ticks on the contract's feed label "NFO:58875";
//     LIVE : AngelBroker → SmartApiRest → the stateful mock SmartAPI (OS-picked port, never Angel);
//   → an NFO entry of lots × lot size (a marketable LIMIT, never MARKET) → its fill → an SL-L stop and
//   a LIMIT target on the SAME contract → the exit → P&L = points × lot size × lots (gross: paper
//   books no costs).
//   Plus: MIS squared off by our watchdog at futSquareOffTime (15:10), NRML legs lapse at the close
//   in paper and go out as CARRYFORWARD live, invariants I1–I7 after every live step.
//
// Times: Tue 1 Dec 2026 (a trading day), IST.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { RoutingBroker } from "../../src/broker/routing.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { reconcile } from "../../src/execution/reconciler.ts";
import { SquareOffWatchdog } from "../../src/execution/squareOff.ts";
import type { SupervisorAlert } from "../../src/execution/supervisor.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { dayStateRepo, lockoutRepo, paperOrdersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import type { TickHandler, TickSource } from "../../src/broker/types.ts";
import { MockSmartApi } from "../helpers/mockSmartApi.ts";
import { checkInvariants } from "../helpers/invariants.ts";
import { runFut } from "../helpers/futures.ts";
import { nfoResolver } from "../helpers/nfo.ts";

const DATE = "2026-12-01";
const ist = (hhmm: string, date = DATE): number => Date.parse(`${date}T${hhmm}:00.000+05:30`);
const K = "NFO:58875"; // NIFTY29DEC26FUT
const NEXT = "NFO:54749"; // NIFTY25JAN27FUT
const CAL = new TradingCalendar();

class Ticks implements TickSource {
  readonly px = new Map<string, number>();
  private handlers: TickHandler[] = [];
  getLtp(label: string): number {
    const p = this.px.get(label);
    if (p === undefined) throw new Error(`no LTP for ${label}`);
    return p;
  }
  onTick(h: TickHandler): () => void {
    this.handlers.push(h);
    return () => (this.handlers = this.handlers.filter((x) => x !== h));
  }
  async emit(label: string, price: number): Promise<void> {
    this.px.set(label, price);
    for (const h of [...this.handlers]) await h(label, price);
  }
}

let api: MockSmartApi;
let baseUrl: string;
beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());

let clock: number;
let db: Database;
let ticks: Ticks;
let angel: AngelBroker;
let paper: PaperBroker;
let mgr: OrderManager;
let alerts: SupervisorAlert[];
let watchdog: SquareOffWatchdog;

beforeEach(() => {
  api.orders.length = 0;
  api.trades.length = 0;
  api.hits.length = 0;
  clock = ist("10:00");
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db); // as wireApp does (futSquareOffTime defaults to 15:10)
  ticks = new Ticks();
  alerts = [];
  const resolver = nfoResolver();
  angel = new AngelBroker({
    rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", orderTimeoutMs: 1000, readTimeoutMs: 2000, readMinIntervalMs: 0 }),
    resolver,
    ltpSource: ticks,
    db,
  });
  paper = new PaperBroker({
    db,
    ltpSource: ticks,
    slippageTicksFor: () => 1,
    tickSizeFor: () => 0.05,
    now: () => new Date(clock),
    contractFacts: (k) => {
      try {
        return resolver.byKey(k);
      } catch {
        return undefined;
      }
    },
  });
  const broker = new RoutingBroker({ db, paper, live: angel });
  mgr = new OrderManager(broker, db, () => new Date(clock), undefined, undefined, {
    // F3 review HIGH-1 — NRML is hard-disabled until F7; these tests exercise the NRML plumbing
    // F7 will build on (CARRYFORWARD payloads, the paper DAY lapse), so they opt in explicitly.
    futCarryEnabled: true,
    instruments: resolver,
    unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true },
  });
  broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
  watchdog = new SquareOffWatchdog({ db, orderManager: mgr, now: () => new Date(clock), calendar: CAL, liveReady: () => true, alert: (a) => alerts.push(a) });
});

/** decide() for the NIFTY1! alert: 2 lots unless told otherwise, the lane from paperMode. */
function alert(over: { action?: "BUY" | "SELL"; paper?: boolean; product?: "MIS" | "NRML"; lots?: number } = {}): OrderIntent {
  const d = runFut({
    signal: { action: over.action ?? "BUY" },
    config: { lots: over.lots ?? 2, paperMode: over.paper ?? false, product: over.product ?? "MIS" },
    settings: { maxRiskPerTrade: 60_000, maxDailyLoss: 200_000, futLeverageCap: 5, futMarginBudget: 1_000_000 },
  });
  if (d.type !== "PLACE") throw new Error(`expected PLACE, got ${d.type === "SKIP" ? d.reason : d.type}`);
  return d.order;
}

/** The position (repo shape) plus the raw exit / capital columns the repo record does not carry. */
function row(id: number) {
  const r = db.query<{ exit_reason: string | null; pnl: number | null; capital_charge: number | null }, [number]>(
    "SELECT exit_reason, pnl, capital_charge FROM positions WHERE id = ?",
  ).get(id)!;
  return { ...positionsRepo.getById(db, id)!, exitReason: r.exit_reason, pnl: r.pnl, capitalCharge: r.capital_charge };
}
const placeBodies = () => api.hits.filter((h) => h.path.endsWith("/placeOrder")).map((h) => h.body);
async function pushLive(orderId: string): Promise<void> {
  const o = api.get(orderId);
  await angel.emitOrderUpdate({
    orderId: o.orderid,
    status: o.status === "complete" ? "FILLED" : o.status === "open" ? "OPEN" : "CANCELLED",
    filledQty: o.filled,
    ...(o.avg > 0 ? { avgPrice: o.avg } : {}),
    ...(o.ordertag ? { ordertag: o.ordertag } : {}),
  });
}
const supervise = () =>
  reconcile({
    broker: angel, db, now: () => new Date(clock), orderManager: mgr,
    supervisor: { ordertagEchoVerified: true, alert: (a) => alerts.push(a), inTradingWindow: (n) => CAL.inMarketHours(n) },
  });
const inv = () => checkInvariants(db, api, DATE);

describe("F3 e2e — PAPER lane", () => {
  it("NIFTY1! BUY → 2-lot NFO LIMIT entry → fill on the contract's tick → SL-L + target on the SAME contract → target → P&L = points × 65 × 2", async () => {
    const intent = alert({ paper: true });
    expect(intent).toMatchObject({ mode: "paper", qty: 130, lots: 2, lotSize: 65, instrument: { token: "58875", exchange: "NFO" } });
    ticks.px.set(K, 25_700);
    const { positionId } = await mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    const [e] = paperOrdersRepo.listAll(db);
    expect(e).toMatchObject({ type: "LIMIT", side: "BUY", qty: 130, symboltoken: "58875", limitPrice: 25_751.4, marketable: true });
    expect(row(positionId)).toMatchObject({ status: "pending", capitalCharge: intent.capitalCharge });

    await ticks.emit(NEXT, 25_800); // the next contract's tick fills nothing
    await ticks.emit(K, 25_702);
    const open = row(positionId);
    expect(open).toMatchObject({ status: "open", entryPrice: 25_702.1, qty: 130, slPrice: 25_445.1, targetPrice: 26_216.1 });
    expect(open.instrument).toMatchObject({ exchange: "NFO", token: "58875", lotSize: 65 });
    const legs = paperOrdersRepo.listOpen(db).sort((a, b) => a.type.localeCompare(b.type)); // same placed_at: sort
    expect(legs.map((o) => [o.type, o.side, o.symboltoken, o.qty, o.triggerPrice, o.limitPrice])).toEqual([
      ["LIMIT", "SELL", "58875", 130, null, 26_216.1],
      ["STOPLOSS_LIMIT", "SELL", "58875", 130, 25_445.1, 25_317.8],
    ]);

    await ticks.emit(K, 26_230);
    const closed = row(positionId);
    expect(closed).toMatchObject({ status: "closed", exitReason: "target" });
    expect(closed.pnl!).toBeCloseTo((26_216.1 - 25_702.1) * 65 * 2, 6); // 514 points × 130 = ₹66,820
    expect(paperOrdersRepo.listOpen(db)).toHaveLength(0);
    expect(dayStateRepo.get(db, DATE)!.paperRealizedPnl).toBeCloseTo(66_820, 6);
  });

  it("NIFTY1! SELL (a futures short) → stop-loss exit: P&L negative, the day lockout is written", async () => {
    const intent = alert({ paper: true, action: "SELL" });
    ticks.px.set(K, 25_700);
    const { positionId } = await mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    await ticks.emit(K, 25_698);
    expect(row(positionId)).toMatchObject({ status: "open", side: "SHORT", entryPrice: 25_697.9, slPrice: 25_954.8, targetPrice: 25_184 });
    await ticks.emit(K, 25_960);
    const r = row(positionId);
    expect(r).toMatchObject({ status: "closed", exitReason: "stop_loss" });
    expect(r.pnl!).toBeCloseTo((25_697.9 - 25_960.1) * 130, 6);
    expect(lockoutRepo.listSymbols(db, DATE)).toContain("NIFTY1!");
  });

  it("MIS: our watchdog squares it off at futSquareOffTime 15:10 with a marketable LIMIT on the contract, booked 'eod'", async () => {
    const intent = alert({ paper: true, lots: 1 });
    ticks.px.set(K, 25_700);
    const { positionId } = await mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    await ticks.emit(K, 25_700);
    clock = ist("15:09");
    await watchdog.tick();
    expect(row(positionId).status).toBe("open");
    clock = ist("15:10");
    ticks.px.set(K, 25_750);
    await watchdog.tick();
    const q = paperOrdersRepo.listOpen(db);
    expect(q.map((o) => [o.type, o.side, o.symboltoken, o.qty])).toEqual([["LIMIT", "SELL", "58875", 65]]);
    expect(q[0]!.limitPrice).toBeCloseTo(25_750 * 0.998, 0);
    await ticks.emit(K, 25_750);
    const r = row(positionId);
    expect(r).toMatchObject({ status: "closed", exitReason: "eod" });
    expect(r.pnl!).toBeCloseTo((25_749.9 - 25_700.1) * 65, 6);
  });

  it("NRML: not squared off; at the 15:30 close its stop and target LAPSE (the position stays open, unprotected — F7 re-arms)", async () => {
    const intent = alert({ paper: true, product: "NRML", lots: 1 });
    ticks.px.set(K, 25_700);
    const { positionId } = await mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    await ticks.emit(K, 25_700);
    clock = ist("15:10");
    await watchdog.tick();
    expect(paperOrdersRepo.listOpen(db)).toHaveLength(2);
    clock = ist("15:30");
    expect(paper.lapseDayOrders(new Date(clock))).toBe(2);
    expect(paperOrdersRepo.listAll(db).filter((o) => o.status === "lapsed").map((o) => o.type).sort()).toEqual(["LIMIT", "STOPLOSS_LIMIT"]);
    expect(row(positionId)).toMatchObject({ status: "open", product: "NRML" });
    await ticks.emit(K, 25_000); // through the old stop: nothing fills — the protection is gone
    expect(row(positionId).status).toBe("open");
  });
});

describe("F3 e2e — LIVE lane against the mock SmartAPI", () => {
  it("NIFTY1! BUY → NFO entry of 130 units → fill → SL-L + target on token 58875 → target → P&L; I1–I7 hold at every step", async () => {
    const intent = alert();
    expect(intent.mode).toBe("live");
    ticks.px.set(K, 25_700);
    const { positionId, entryOrderId } = await mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    expect(placeBodies()[0]).toMatchObject({
      variety: "NORMAL", ordertype: "LIMIT", transactiontype: "BUY", producttype: "INTRADAY", duration: "DAY",
      price: "25751.4", triggerprice: "0", quantity: "130", tradingsymbol: "NIFTY29DEC26FUT", symboltoken: "58875", exchange: "NFO",
    });
    expect(inv()).toEqual([]);

    api.fill(entryOrderId, 25_702);
    await pushLive(entryOrderId);
    const open = row(positionId);
    expect(open).toMatchObject({ status: "open", entryPrice: 25_702, slPrice: 25_445, targetPrice: 26_216 });
    const [, sl, tg] = placeBodies();
    expect(sl).toMatchObject({ variety: "STOPLOSS", ordertype: "STOPLOSS_LIMIT", transactiontype: "SELL", triggerprice: "25445", price: "25317.7", quantity: "130", symboltoken: "58875", exchange: "NFO", producttype: "INTRADAY" });
    expect(tg).toMatchObject({ variety: "NORMAL", ordertype: "LIMIT", transactiontype: "SELL", price: "26216", quantity: "130", symboltoken: "58875", exchange: "NFO" });
    expect(inv()).toEqual([]);

    // The supervisor sees the NFO book row as OUR position (no orphan, no flatten, no naked alarm).
    await supervise();
    expect(alerts.map((a) => a.code)).toEqual([]);
    expect(row(positionId).status).toBe("open");
    expect(inv()).toEqual([]);

    api.fill(open.targetOrderId!, 26_216);
    await pushLive(open.targetOrderId!);
    const closed = row(positionId);
    expect(closed).toMatchObject({ status: "closed", exitReason: "target" });
    expect(closed.pnl!).toBeCloseTo((26_216 - 25_702) * 65 * 2, 6);
    expect(api.get(open.slOrderId!).status).toBe("cancelled");
    expect(dayStateRepo.get(db, DATE)!.realizedPnl).toBeCloseTo(66_820, 6);
    expect(inv()).toEqual([]);
    await supervise();
    expect(alerts.map((a) => a.code)).toEqual([]);
    expect(inv()).toEqual([]);
  });

  it("a futures SHORT stopped out live: BUY SL-L, P&L negative, lockout; invariants hold", async () => {
    const intent = alert({ action: "SELL", lots: 1 });
    ticks.px.set(K, 25_700);
    const { positionId, entryOrderId } = await mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    expect(placeBodies()[0]).toMatchObject({ ordertype: "LIMIT", transactiontype: "SELL", price: "25648.6", quantity: "65" });
    api.fill(entryOrderId, 25_690);
    await pushLive(entryOrderId);
    const open = row(positionId);
    expect(placeBodies()[1]).toMatchObject({ ordertype: "STOPLOSS_LIMIT", transactiontype: "BUY", triggerprice: "25946.9", price: "26076.7" });
    expect(inv()).toEqual([]);
    api.fill(open.slOrderId!, 25_950);
    await pushLive(open.slOrderId!);
    const r = row(positionId);
    expect(r).toMatchObject({ status: "closed", exitReason: "stop_loss" });
    expect(r.pnl!).toBeCloseTo((25_690 - 25_950) * 65, 6);
    expect(lockoutRepo.listSymbols(db, DATE)).toContain("NIFTY1!");
    expect(inv()).toEqual([]);
  });

  it("MIS live: the watchdog cancels both legs at 15:10 and sends ONE marketable LIMIT on the contract; its fill books 'eod'", async () => {
    const intent = alert({ lots: 1 });
    ticks.px.set(K, 25_700);
    const { positionId, entryOrderId } = await mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    api.fill(entryOrderId, 25_700);
    await pushLive(entryOrderId);
    const open = row(positionId);
    clock = ist("15:10");
    ticks.px.set(K, 25_760);
    await watchdog.tick();
    expect(api.get(open.slOrderId!).status).toBe("cancelled");
    expect(api.get(open.targetOrderId!).status).toBe("cancelled");
    const q = api.working();
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ ordertype: "LIMIT", transactiontype: "SELL", symboltoken: "58875", exchange: "NFO", quantity: 65, price: 25_708.5 }); // 25,760 × 0.998 = 25,708.48 → up
    // (Mid-square-off the stop is cancelled by design and Q is working: I1/I2 are checked after its fill.)
    api.fill(q[0]!.orderid, 25_758);
    await pushLive(q[0]!.orderid);
    const r = row(positionId);
    expect(r).toMatchObject({ status: "closed", exitReason: "eod" });
    expect(r.pnl!).toBeCloseTo((25_758 - 25_700) * 65, 6);
    expect(inv()).toEqual([]);
  });

  it("NRML live: entry and both legs go out as CARRYFORWARD; the 15:10 watchdog leaves it alone", async () => {
    const intent = alert({ product: "NRML", lots: 1 });
    ticks.px.set(K, 25_700);
    const { positionId, entryOrderId } = await mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    api.fill(entryOrderId, 25_700);
    await pushLive(entryOrderId);
    expect(placeBodies().map((b) => b.producttype)).toEqual(["CARRYFORWARD", "CARRYFORWARD", "CARRYFORWARD"]);
    clock = ist("15:10");
    await watchdog.tick();
    expect(api.working()).toHaveLength(2);
    expect(row(positionId).status).toBe("open");
    expect(inv()).toEqual([]);
  });

  it("F4: points-mode exits are placed (tests/integration/futOrderManager.test.ts); an UNKNOWN exit mode is still refused before anything is written or sent", async () => {
    const intent = { ...alert({ lots: 1 }), exit: { mode: "ticks", sl: 100, target: 200 } } as unknown as OrderIntent;
    expect(() => mgr.reserveEntry(intent)).toThrow(/exit mode/);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions").get()!.n).toBe(0);
    expect(placeBodies()).toHaveLength(0);
  });
});
