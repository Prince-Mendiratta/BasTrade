// MCX M6 — DONE WHEN: a resolved MCX:CRUDEOIL contract → an MCX LIMIT entry of the right quantity →
// SL-L on the same contract → close, with P&L correct under pointValue — against the stateful mock
// SmartAPI (live) and the paper broker, driven from the REAL OrderManager (the alert → engine wiring is
// M5 / M7). Plus: the paper MCX stop survives past 15:45 and lapses at the MCX close; paper MCX MIS is
// swept at the MCX square-off time; the Angel payloads; the MCX settings. Written BEFORE the code.
//
// Date: Mon 7 Dec 2026 — NFO closes 15:45 that day (nfoCloseTime), MCX 23:55 (US winter), not an
// option-devolvement day → Angel's MCX cut-off 23:40, our square-off 23:00 (DEFAULT_MCX_EOD_OFFSETS).

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { RoutingBroker } from "../../src/broker/routing.ts";
import { buildResolver, snapshotOf, type FullInstrumentResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { SquareOffWatchdog } from "../../src/execution/squareOff.ts";
import { ExitWatchdog } from "../../src/execution/exitWatchdog.ts";
import { dayStateRepo, eodRunRepo, futuresSettingsRepo, ordersRepo, paperOrdersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import { exitWatchdogSettingsOf, mcxOrderSettingsOf, parseFuturesSettings } from "../../src/server/futuresSettings.ts";
import { DEFAULT_MCX_ORDER_SETTINGS, buildOrderPolicy, type OrderTypePolicy } from "../../src/execution/orderPolicy.ts";
import type { ContractSnapshot, OrderIntent } from "../../src/engine/types.ts";
import type { OrderSpec } from "../../src/broker/types.ts";
import { MockSmartApi } from "../helpers/mockSmartApi.ts";
import { enabledSymbolLabels, feedSubscriptions, futuresContractsToday } from "../../src/bootstrap.ts";
import { symbolsRepo } from "../../src/store/repositories.ts";
import { Ticks, audits, pushLive } from "../helpers/futCore.ts";
import { BANKNIFTY_DEC, FINNIFTY_DEC, NFO_ROWS, NIFTY_DEC, refOf } from "../helpers/nfo.ts";
import { GOLDM_JAN, insertMcxRow, loadMcxExcerpt, mcxTestCalendar } from "../helpers/mcx.ts";
import { reason, runFut } from "../helpers/futures.ts";
import { runMcx } from "../helpers/mcxEngine.ts";

const DATE = "2026-12-07";
const ist = (hhmm: string, date = DATE): number => Date.parse(`${date}T${hhmm}:00.000+05:30`);
const CRUDE = "MCX:576264"; // CRUDEOIL18DEC26FUT: lotsize 100, ₹1 tick, ₹1 per point per unit

let api: MockSmartApi;
let baseUrl: string;
beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());

interface Core {
  db: Database;
  ticks: Ticks;
  angel: AngelBroker;
  paper: PaperBroker;
  broker: RoutingBroker;
  mgr: OrderManager;
  resolver: FullInstrumentResolver;
  clock: { t: number };
}

/** The resolver as M7 will build it (MCX loaded) — the production one stays NSE + NFO (gate 1). */
const mcxResolver = (): FullInstrumentResolver => buildResolver([...NFO_ROWS, ...(loadMcxExcerpt() as ScripMasterRow[])], ["NSE", "NFO", "MCX"]);

function buildCore(policy?: OrderTypePolicy): Core {
  const clock = { t: ist("10:00") };
  const db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  const ticks = new Ticks();
  const resolver = mcxResolver();
  const angel = new AngelBroker({
    rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", orderTimeoutMs: 1000, readTimeoutMs: 2000, readMinIntervalMs: 0 }),
    resolver,
    ltpSource: ticks,
    db,
    protectiveTimeoutMs: 1000,
  });
  const paper = new PaperBroker({
    db,
    ltpSource: ticks,
    slippageTicksFor: () => 1,
    tickSizeFor: () => 0.05,
    now: () => new Date(clock.t),
    contractFacts: (k) => {
      try {
        return resolver.byKey(k);
      } catch {
        return undefined;
      }
    },
  });
  const broker = new RoutingBroker({ db, paper, live: angel });
  const mgr = new OrderManager(broker, db, () => new Date(clock.t), policy, undefined, {
    instruments: resolver,
    unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true },
    cancelConfirm: { sleep: async () => {}, delaysMs: [0, 0] },
  });
  broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
  return { db, ticks, angel, paper, broker, mgr, resolver, clock };
}

let core: Core;
beforeEach(() => {
  api.orders.length = 0;
  api.trades.length = 0;
  api.hits.length = 0;
  core = buildCore();
});

/** The contract M3a / M3b resolve for a new MCX:<u>1! entry today (what the alert worker will freeze). */
const contractOf = (u: string): ContractSnapshot => snapshotOf(core.resolver.resolveMcxFuture(u, DATE, { calendar: mcxTestCalendar }));

/** An MCX entry intent of `lots` lots: qty in BROKER quantity units (lots × lotsize — 02 §1.4). */
function mcxIntent(u: string, o: { lots?: number; mode?: "live" | "paper"; action?: "BUY" | "SELL" } = {}): OrderIntent {
  const snap = contractOf(u);
  const lots = o.lots ?? 1;
  return {
    symbol: `MCX:${u}1!`, side: o.action ?? "BUY", qty: lots * snap.lotSize, product: "MIS", slPct: 1, targetPct: 2, mode: o.mode ?? "live",
    instrument: snap, lots, lotSize: snap.lotSize, capitalCharge: 50_000, riskAtStop: 5_000, exit: { mode: "pct", sl: 1, target: 2 },
  };
}

const places = () => api.hits.filter((h) => h.path.endsWith("/placeOrder")).map((h) => h.body);
/** The closed row's exit reason and booked P&L (₹). */
const closed = (id: number) => core.db.query<{ status: string; exit_reason: string | null; pnl: number | null }, [number]>("SELECT status, exit_reason, pnl FROM positions WHERE id = ?").get(id)!;

describe("DONE WHEN (live, mock SmartAPI): MCX:CRUDEOIL → LIMIT entry → SL-L on the same contract → close, P&L × pointValue", () => {
  it("CRUDEOIL 1 lot: entry quantity 100 on MCX; stop SL-L on token 576264; the stop fills → closed, P&L = Δ × 100 × 1", async () => {
    const intent = mcxIntent("CRUDEOIL");
    expect(intent.instrument).toMatchObject({ exchange: "MCX", token: "576264", tradingsymbol: "CRUDEOIL18DEC26FUT", lotSize: 100, tickSize: 1, qtyUnit: "units", pointValue: 1 });
    core.ticks.px.set(CRUDE, 6000);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(intent);
    expect(places()[0]).toEqual({
      variety: "NORMAL", ordertype: "LIMIT", transactiontype: "BUY", producttype: "INTRADAY", duration: "DAY",
      price: "6012", triggerprice: "0", squareoff: "0", stoploss: "0", quantity: "100",
      tradingsymbol: "CRUDEOIL18DEC26FUT", symboltoken: "576264", exchange: "MCX", ordertag: expect.any(String),
    });
    api.fill(entryOrderId, 6005);
    await pushLive(core, api, entryOrderId);
    const open = positionsRepo.getById(core.db, positionId)!;
    expect(open).toMatchObject({ status: "open", entryPrice: 6005, slPrice: 5945, targetPrice: 6125 });
    const stop = places().find((b) => b.ordertype === "STOPLOSS_LIMIT")!;
    expect(stop).toMatchObject({ variety: "STOPLOSS", transactiontype: "SELL", producttype: "INTRADAY", quantity: "100", triggerprice: "5945", price: "5915", exchange: "MCX", symboltoken: "576264" });
    expect(places().find((b) => b.ordertype === "LIMIT" && b.transactiontype === "SELL")).toMatchObject({ price: "6125", quantity: "100", exchange: "MCX", symboltoken: "576264" });
    api.fill(open.slOrderId!, 5940);
    await pushLive(core, api, open.slOrderId!);
    expect(closed(positionId)).toMatchObject({ status: "closed", exit_reason: "stop_loss" });
    expect(closed(positionId).pnl!).toBeCloseTo((5940 - 6005) * 100 * 1, 6);
    expect(dayStateRepo.get(core.db, DATE)!.realizedPnl).toBeCloseTo((5940 - 6005) * 100 * 1, 6);
    expect(places().every((b) => b.exchange === "MCX" && b.producttype === "INTRADAY")).toBe(true);
  });

  it("GOLDM 2 lots (pointValue 0.1): quantity 200; the target fills → P&L = Δ × 200 × 0.1 (not × 200: 10× over)", async () => {
    const intent = mcxIntent("GOLDM", { lots: 2 });
    expect(intent.instrument).toMatchObject({ exchange: "MCX", lotSize: 100, pointValue: 0.1, qtyUnit: "units" });
    const label = `MCX:${intent.instrument!.token}`;
    core.ticks.px.set(label, 130_000);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(intent);
    expect(places()[0]).toMatchObject({ ordertype: "LIMIT", quantity: "200", exchange: "MCX", symboltoken: intent.instrument!.token, price: "130260" });
    api.fill(entryOrderId, 130_100);
    await pushLive(core, api, entryOrderId);
    const open = positionsRepo.getById(core.db, positionId)!;
    expect(open).toMatchObject({ status: "open", slPrice: 128_799, targetPrice: 132_702 });
    api.fill(open.targetOrderId!, 132_702);
    await pushLive(core, api, open.targetOrderId!);
    expect(closed(positionId)).toMatchObject({ status: "closed", exit_reason: "target" });
    expect(closed(positionId).pnl!).toBeCloseTo((132_702 - 130_100) * 200 * 0.1, 6);
    expect(dayStateRepo.get(core.db, DATE)!.realizedPnl).toBeCloseTo((132_702 - 130_100) * 200 * 0.1, 6);
  });

  it("a SHORT (MIS): SELL LIMIT entry below the quote; BUY SL-L above, on the same contract", async () => {
    const intent = mcxIntent("CRUDEOIL", { action: "SELL" });
    core.ticks.px.set(CRUDE, 6000);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(intent);
    expect(places()[0]).toMatchObject({ transactiontype: "SELL", ordertype: "LIMIT", price: "5988", quantity: "100", exchange: "MCX" });
    api.fill(entryOrderId, 5995);
    await pushLive(core, api, entryOrderId);
    expect(positionsRepo.getById(core.db, positionId)).toMatchObject({ status: "open", side: "SHORT", slPrice: 6054, targetPrice: 5876 });
    expect(places().find((b) => b.ordertype === "STOPLOSS_LIMIT")).toMatchObject({ transactiontype: "BUY", triggerprice: "6054", price: "6086", symboltoken: "576264" });
  });
});

describe("DONE WHEN (paper): the same flow fills from ticks on the contract label, P&L × pointValue", () => {
  it("CRUDEOIL paper: marketable LIMIT fills on the next tick; SL-L triggers on a tick through it; closed 'sl', P&L × 1", async () => {
    const intent = mcxIntent("CRUDEOIL", { mode: "paper" });
    core.ticks.px.set(CRUDE, 6000);
    const { positionId } = await core.mgr.placeEntry(intent);
    const entry = paperOrdersRepo.listAll(core.db)[0]!;
    expect(entry).toMatchObject({ exchange: "MCX", symboltoken: "576264", type: "LIMIT", qty: 100, limitPrice: 6012, tickSize: 1, lotSize: 100, validity: "DAY", tradeDate: DATE, marketable: true });
    await core.ticks.emit(CRUDE, 6000); // fills at 6000 + 1 tick slippage
    const open = positionsRepo.getById(core.db, positionId)!;
    expect(open).toMatchObject({ status: "open", entryPrice: 6001, slPrice: 5941, targetPrice: 6121 });
    const stop = paperOrdersRepo.listAll(core.db).find((o) => o.type === "STOPLOSS_LIMIT")!;
    expect(stop).toMatchObject({ exchange: "MCX", symboltoken: "576264", side: "SELL", triggerPrice: 5941, limitPrice: 5911, tickSize: 1 });
    await core.ticks.emit(CRUDE, 5940); // through the trigger: fills at 5940 − 1 tick (above its limit)
    expect(closed(positionId)).toMatchObject({ status: "closed", exit_reason: "stop_loss" });
    expect(closed(positionId).pnl!).toBeCloseTo((5939 - 6001) * 100 * 1, 6);
    expect(dayStateRepo.get(core.db, DATE)!.paperRealizedPnl).toBeCloseTo((5939 - 6001) * 100 * 1, 6);
  });

  it("GOLDM paper: a tick on ANOTHER exchange's same token never fills it; the target books Δ × 100 × 0.1", async () => {
    const intent = mcxIntent("GOLDM", { mode: "paper" });
    const label = `MCX:${intent.instrument!.token}`;
    core.ticks.px.set(label, 130_000);
    const { positionId } = await core.mgr.placeEntry(intent);
    await core.ticks.emit(`NFO:${intent.instrument!.token}`, 1); // the same number on NFO: not this contract
    expect(positionsRepo.getById(core.db, positionId)!.status).toBe("pending");
    await core.ticks.emit(label, 130_000);
    const open = positionsRepo.getById(core.db, positionId)!;
    expect(open).toMatchObject({ status: "open", entryPrice: 130_001, targetPrice: 132_601 });
    await core.ticks.emit(label, 132_700);
    expect(closed(positionId)).toMatchObject({ status: "closed", exit_reason: "target" });
    expect(closed(positionId).pnl!).toBeCloseTo((132_601 - 130_001) * 100 * 0.1, 6);
    expect(dayStateRepo.get(core.db, DATE)!.paperRealizedPnl).toBeCloseTo((132_601 - 130_001) * 100 * 0.1, 6);
  });
});

describe("DAY validity: a paper MCX stop survives past 15:45 (NFO's close today) and lapses at the MCX close", () => {
  it("at 15:46 the NFO stop has lapsed, the MCX stop is still working; it can still fill at 20:00; one placed later lapses at 23:55", async () => {
    // An MCX position (paper) with its SL-L working, and an NFO paper stop for contrast.
    const intent = mcxIntent("CRUDEOIL", { mode: "paper" });
    core.ticks.px.set(CRUDE, 6000);
    const { positionId } = await core.mgr.placeEntry(intent);
    await core.ticks.emit(CRUDE, 6000);
    const mcxStop = paperOrdersRepo.listAll(core.db).find((o) => o.type === "STOPLOSS_LIMIT")!;
    const nfo = await core.paper.placeOrder({ purpose: "stop", positionSide: "LONG", symbol: "NIFTY1!", qty: 65, product: "MIS", side: "SELL", kind: "STOPLOSS_LIMIT", triggerPrice: 25_400, limitPrice: 25_300, mode: "paper", instrument: refOf(NIFTY_DEC) });

    core.clock.t = ist("15:46");
    expect(core.paper.lapseDayOrders(new Date(core.clock.t))).toBe(1);
    expect(paperOrdersRepo.getById(core.db, nfo.orderId)!.status).toBe("lapsed");
    expect(paperOrdersRepo.getById(core.db, mcxStop.id)!.status).toBe("open");

    core.clock.t = ist("23:54");
    expect(core.paper.lapseDayOrders(new Date(core.clock.t))).toBe(0);
    expect(paperOrdersRepo.getById(core.db, mcxStop.id)!.status).toBe("open");

    core.clock.t = ist("23:55");
    expect(core.paper.lapseDayOrders(new Date(core.clock.t))).toBeGreaterThanOrEqual(1);
    expect(paperOrdersRepo.getById(core.db, mcxStop.id)!.status).toBe("lapsed");
    expect(positionsRepo.getById(core.db, positionId)!.status).toBe("open"); // the lapse never books an exit
  });

  it("a working MCX stop fills on an evening tick (20:00); an earlier day's MCX order lapses before the next tick is evaluated", async () => {
    const intent = mcxIntent("CRUDEOIL", { mode: "paper" });
    core.ticks.px.set(CRUDE, 6000);
    const { positionId } = await core.mgr.placeEntry(intent);
    await core.ticks.emit(CRUDE, 6000);
    core.clock.t = ist("20:00");
    await core.ticks.emit(CRUDE, 5930); // through the 5941 trigger, above the 5911 limit
    expect(closed(positionId)).toMatchObject({ status: "closed", exit_reason: "stop_loss" });

    // A target left working from yesterday never fills on today's first tick: it lapses first.
    const id2 = (await core.paper.placeOrder({ purpose: "target", positionSide: "LONG", symbol: "MCX:CRUDEOIL1!", qty: 100, product: "MIS", side: "SELL", kind: "LIMIT", limitPrice: 6100, mode: "paper", instrument: { exchange: "MCX", token: "576264", tradingsymbol: "CRUDEOIL18DEC26FUT", tickSize: 1, kind: "FUT", lotSize: 100, qtyUnit: "units" } })).orderId;
    core.clock.t = ist("09:05", "2026-12-08");
    await core.ticks.emit(CRUDE, 6200);
    expect(paperOrdersRepo.getById(core.db, id2)!.status).toBe("lapsed");
  });
});

describe("the EOD sweep: paper MCX MIS is squared off at the MCX square-off time (23:00 today), never at an NSE time", () => {
  const sweep = () => new SquareOffWatchdog({ db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t) });

  it("15:10 / 22:59: nothing; 23:00: a LIMIT exit on the contract, filled on the next tick, closed 'eod'", async () => {
    const intent = mcxIntent("CRUDEOIL", { mode: "paper" });
    core.ticks.px.set(CRUDE, 6000);
    const { positionId } = await core.mgr.placeEntry(intent);
    await core.ticks.emit(CRUDE, 6000);
    for (const t of ["15:10", "15:30", "22:59"]) {
      core.clock.t = ist(t);
      expect(await sweep().tick()).toMatchObject({ placed: 0 });
      expect(positionsRepo.getById(core.db, positionId)!.status).toBe("open");
    }
    expect(audits(core.db, "alert:P1:squareoff_segment_unwired")).toEqual([]); // paper MCX is wired now
    core.clock.t = ist("23:00");
    expect((await sweep().tick()).placed).toBe(1);
    const q = ordersRepo.latestForRole(core.db, positionId, "Q")!;
    expect(q).toMatchObject({ kind: "LIMIT", state: "placed" });
    const exit = paperOrdersRepo.listAll(core.db).find((o) => o.id === q.brokerOrderId)!;
    expect(exit).toMatchObject({ exchange: "MCX", symboltoken: "576264", side: "SELL", qty: 100, type: "LIMIT" });
    await core.ticks.emit(CRUDE, 6010);
    expect(closed(positionId)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(closed(positionId).pnl!).toBeCloseTo((6009 - 6001) * 100 * 1, 6);
    expect(eodRunRepo.get(core.db, DATE, "paper", "MCX")).toBeTruthy();
  });

  it("the LIVE lane is not swept for MCX in M6 (M7): an open live MCX MIS row still pages squareoff_segment_unwired", async () => {
    const intent = mcxIntent("CRUDEOIL");
    core.ticks.px.set(CRUDE, 6000);
    const { entryOrderId } = await core.mgr.placeEntry(intent);
    api.fill(entryOrderId, 6005);
    await pushLive(core, api, entryOrderId);
    core.clock.t = ist("23:00");
    const before = api.hits.length;
    await sweep().tick();
    expect(api.hits.slice(before).filter((h) => h.path.endsWith("/placeOrder"))).toEqual([]);
    expect(audits(core.db, "alert:P1:squareoff_segment_unwired")).toHaveLength(1);
    expect(eodRunRepo.get(core.db, DATE, "live", "MCX")).toBeNull();
  });

  it("nothing open: the paper MCX sweep writes no eod_run row (production state unchanged while MCX is off)", async () => {
    core.clock.t = ist("23:30");
    await sweep().tick();
    expect(eodRunRepo.get(core.db, DATE, "paper", "MCX")).toBeNull();
    expect(eodRunRepo.get(core.db, DATE, "paper", "EQ")).toBeTruthy(); // the NSE lanes as before
  });

  it("an MCX holiday (25 Dec: MCX closed) never throws: no window today, no sweep, no squareoff_error", async () => {
    core.clock.t = ist("10:00", "2026-12-24");
    core.ticks.px.set(CRUDE, 6000);
    const { positionId } = await core.mgr.placeEntry({ ...mcxIntent("CRUDEOIL", { mode: "paper" }) });
    await core.ticks.emit(CRUDE, 6000);
    expect(positionsRepo.getById(core.db, positionId)!.status).toBe("open");
    // Next day is Christmas: the row is from an earlier IST day → late (eod_late) and swept at once.
    core.clock.t = ist("12:00", "2026-12-25");
    await sweep().tick();
    expect(audits(core.db, "alert:P1:squareoff_error")).toEqual([]);
    expect(ordersRepo.latestForRole(core.db, positionId, "Q")).toBeTruthy();
  });
});

describe("the Angel adapter's MCX checks (assertMcxOrder): nothing reaches SmartAPI when refused", () => {
  const ref = { exchange: "MCX" as const, token: "576264", tradingsymbol: "CRUDEOIL18DEC26FUT", tickSize: 1, kind: "FUT" as const, lotSize: 100, qtyUnit: "units" as const };
  const spec = (over: Partial<OrderSpec> = {}): OrderSpec => ({
    purpose: "entry", positionSide: "LONG", symbol: "MCX:CRUDEOIL1!", qty: 100, product: "MIS", side: "BUY", kind: "LIMIT", limitPrice: 6012.4, limitRounding: "down", mode: "live", instrument: ref, ...over,
  });

  it("refuses MARKET, SL-M, NRML, a part lot, a quantity in lots, a snapshot whose unit disagrees with the master", async () => {
    const bad: [Partial<OrderSpec>, string][] = [
      [{ kind: "MARKET", limitPrice: undefined }, "MCX_ORDER_TYPE"],
      [{ purpose: "stop", side: "SELL", kind: "STOPLOSS_MARKET", limitPrice: undefined, triggerPrice: 5945 }, "MCX_ORDER_TYPE"],
      [{ product: "NRML" }, "MCX_PRODUCT"],
      [{ qty: 1 }, "MCX_LOT_MULTIPLE"],
      [{ qty: 10_000 }, "MCX_FREEZE_QTY"],
      [{ instrument: { ...ref, qtyUnit: "lots" } }, "INSTRUMENT_MISMATCH"],
      [{ instrument: { ...ref, lotSize: 10 } }, "INSTRUMENT_MISMATCH"],
    ];
    for (const [over, errorcode] of bad) await expect(core.angel.placeOrder(spec(over))).rejects.toMatchObject({ errorcode });
    await expect(core.angel.modifyOrder("A1", spec({ purpose: "stop", side: "SELL", kind: "STOPLOSS_MARKET", limitPrice: undefined, triggerPrice: 5945 }))).rejects.toMatchObject({ errorcode: "MCX_ORDER_TYPE" });
    expect(api.hits.filter((h) => h.path.endsWith("/placeOrder") || h.path.endsWith("/modifyOrder"))).toEqual([]);
  });

  it("rounds to the contract tick before sending (6012.4 ↓ → 6012); the modify of an SL-L carries MCX's identifiers", async () => {
    const { orderId } = await core.angel.placeOrder(spec());
    expect(places()[0]).toMatchObject({ price: "6012", quantity: "100", exchange: "MCX" });
    await core.angel.modifyOrder(orderId, spec({ purpose: "stop", side: "SELL", kind: "STOPLOSS_LIMIT", triggerPrice: 5945.2, triggerRounding: "up", limitPrice: 5915.7, limitRounding: "down" }));
    const m = api.hits.find((h) => h.path.endsWith("/modifyOrder"))!.body;
    expect(m).toMatchObject({ variety: "STOPLOSS", ordertype: "STOPLOSS_LIMIT", triggerprice: "5946", price: "5915", quantity: "100", exchange: "MCX", symboltoken: "576264", orderid: orderId });
  });

  it("gate shut (a resolver without MCX): an MCX ENTRY is refused (freeze unknown); an exit of a held position still goes out", async () => {
    const db = openDb(":memory:");
    const shut = new AngelBroker({
      rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", readMinIntervalMs: 0 }),
      resolver: buildResolver([...NFO_ROWS, ...(loadMcxExcerpt() as ScripMasterRow[])], ["NSE", "NFO"]),
      ltpSource: core.ticks,
      db,
    });
    await expect(shut.placeOrder(spec())).rejects.toMatchObject({ errorcode: "MCX_FREEZE_UNKNOWN" });
    await shut.placeOrder(spec({ purpose: "flatten", side: "SELL", limitPrice: 5990 }));
    expect(places()).toHaveLength(1);
    db.close();
  });
});

describe("the MCX order settings (stored with the futures settings) and the MCX entry TTL", () => {
  it("PUT validates the MCX bounds; null clears back to the defaults; the policy reads them", () => {
    const settings = settingsRepo.get(core.db);
    expect(parseFuturesSettings({ mcxEntryLimitBufferPct: 0.6 }, {}, settings)).toMatchObject({ error: expect.stringMatching(/entryLimitBufferPct/) });
    expect(parseFuturesSettings({ mcxStopLimitGapPct: 2 }, {}, settings)).toMatchObject({ error: expect.stringMatching(/stopLimitGapPct/) });
    expect(parseFuturesSettings({ mcxEntryTtlS: 601 }, {}, settings)).toMatchObject({ error: expect.stringMatching(/mcxEntryTtlS/) });
    const ok = parseFuturesSettings({ mcxEntryLimitBufferPct: 0.3, mcxExitLimitBufferPct: 0.25, mcxStopLimitGapPct: 0.8, mcxEntryTtlS: 45 }, {}, settings);
    expect(ok).toEqual({ partial: { mcxEntryLimitBufferPct: 0.3, mcxExitLimitBufferPct: 0.25, mcxStopLimitGapPct: 0.8, mcxEntryTtlS: 45 } });
    futuresSettingsRepo.update(core.db, (ok as { partial: never }).partial);
    const stored = futuresSettingsRepo.get(core.db);
    expect(mcxOrderSettingsOf(stored)).toEqual({ entryLimitBufferPct: 0.3, exitLimitBufferPct: 0.25, stopLimitGapPct: 0.8 });
    expect(exitWatchdogSettingsOf(stored)).toMatchObject({ mcxEntryTtlS: 45 });
    expect(mcxOrderSettingsOf({})).toEqual(DEFAULT_MCX_ORDER_SETTINGS);
    // An NFO-only setting never moves MCX, and the reverse.
    expect(mcxOrderSettingsOf({ futEntryLimitBufferPct: 1 })).toEqual(DEFAULT_MCX_ORDER_SETTINGS);
  });

  it("an unfilled MCX LIMIT entry is cancelled after mcxEntryTtlS (not the NFO TTL)", async () => {
    const intent = mcxIntent("CRUDEOIL");
    core.ticks.px.set(CRUDE, 6000);
    const { positionId } = await core.mgr.placeEntry(intent);
    const xw = (s: Record<string, number>) => new ExitWatchdog({ db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t), lanes: ["live"], settings: s });
    core.clock.t += 40_000;
    await xw({ futEntryTtlS: 30, mcxEntryTtlS: 60 }).tick();
    expect(positionsRepo.getById(core.db, positionId)!.status).toBe("pending");
    core.clock.t += 30_000;
    await xw({ futEntryTtlS: 600, mcxEntryTtlS: 60 }).tick();
    expect(closed(positionId)).toMatchObject({ status: "closed", exit_reason: "unfilled" });
  });
});

describe("OpenPosition.exchange — toOpenPosition maps inst_exchange (per-segment margin budgets, M4)", () => {
  const EQ_SNAP: ContractSnapshot = { kind: "EQ", underlying: "RELIANCE", exchange: "NSE", token: "2885", tradingsymbol: "RELIANCE-EQ", lotSize: 1, tickSize: 0.05 };
  /** One open row per kind of exchange: MCX, NFO, NSE equity, and a legacy FUT row with NULL inst_exchange. */
  const seed = () => {
    insertMcxRow(core.db, { snapshot: GOLDM_JAN, capitalCharge: 90_000 }); // MCX:GOLDM1!
    insertMcxRow(core.db, { snapshot: FINNIFTY_DEC, symbol: "FINNIFTY1!", entryOrderId: "N-E", slOrderId: "N-S", targetOrderId: "N-T", capitalCharge: 90_000 });
    insertMcxRow(core.db, { snapshot: EQ_SNAP, symbol: "RELIANCE", qty: 10, entryOrderId: "Q-E", slOrderId: "Q-S", targetOrderId: "Q-T", capitalCharge: 25_000 });
    const legacy = insertMcxRow(core.db, { snapshot: BANKNIFTY_DEC, symbol: "BANKNIFTY1!", entryOrderId: "L-E", slOrderId: "L-S", targetOrderId: "L-T", capitalCharge: 90_000 });
    core.db.query("UPDATE positions SET inst_exchange = NULL WHERE id = ?").run(legacy);
    const open = positionsRepo.getOpen(core.db);
    const by = (sym: string) => open.find((p) => p.symbol === sym)!;
    return { open, mcx: by("MCX:GOLDM1!"), nfo: by("FINNIFTY1!"), eq: by("RELIANCE"), legacy: by("BANKNIFTY1!") };
  };

  it("MCX → MCX, NFO → NFO, equity → NSE; a legacy FUT row with NULL inst_exchange has NO exchange (unknown)", () => {
    const { open, mcx, nfo, eq, legacy } = seed();
    expect(open).toHaveLength(4);
    expect(mcx.exchange).toBe("MCX");
    expect(nfo.exchange).toBe("NFO");
    expect(eq.exchange).toBe("NSE");
    expect(legacy.kind).toBe("FUT");
    expect("exchange" in legacy).toBe(false);
  });

  it("engine: an MCX row's charge never reduces NFO headroom (nor an NFO row's MCX headroom); a NULL-exchange row's reduces BOTH", () => {
    const { mcx, nfo, legacy } = seed();
    const roomy = { futLeverageCap: 1000, totalCapital: 1e9, maxDailyLoss: 1e8, riskBudgetMode: "off" as const };
    // NFO entry (NIFTY1!): a budget with ₹1,000 of room above this entry's charge.
    const base = runFut({ settings: { ...roomy, futMarginBudget: 1e9 } });
    if (base.type !== "PLACE") throw new Error(reason(base));
    const nfoBudget = base.order.capitalCharge! + 1_000;
    expect(reason(runFut({ settings: { ...roomy, futMarginBudget: nfoBudget }, open: [mcx] }))).toBe("PLACE");
    expect(reason(runFut({ settings: { ...roomy, futMarginBudget: nfoBudget }, open: [nfo] }))).toBe("insufficient_margin");
    expect(reason(runFut({ settings: { ...roomy, futMarginBudget: nfoBudget }, open: [legacy] }))).toBe("insufficient_margin");
    // MCX entry (MCX:CRUDEOIL1!): the same with mcxMarginBudget.
    const mbase = runMcx({ settings: { ...roomy, mcxMarginBudget: 1e9 } });
    if (mbase.type !== "PLACE") throw new Error(reason(mbase));
    const mcxBudget = mbase.order.capitalCharge! + 1_000;
    expect(reason(runMcx({ settings: { ...roomy, mcxMarginBudget: mcxBudget }, open: [nfo] }))).toBe("PLACE");
    expect(reason(runMcx({ settings: { ...roomy, mcxMarginBudget: mcxBudget }, open: [mcx] }))).toBe("insufficient_margin");
    expect(reason(runMcx({ settings: { ...roomy, mcxMarginBudget: mcxBudget }, open: [legacy] }))).toBe("insufficient_margin");
  });
});

describe("review 4 — the MCX SL-L gap after tick rounding never exceeds the 2% cap (the stop is never refused for it)", () => {
  it("a 1.99% gap setting on CRUDEOIL (fill 6005, ₹1 tick): the stop goes out at limit 5827 (≤ 2% of 5945), not 5826 (refused)", async () => {
    core = buildCore(buildOrderPolicy({ mcxSettings: () => ({ ...DEFAULT_MCX_ORDER_SETTINGS, stopLimitGapPct: 1.99 }) }));
    core.ticks.px.set(CRUDE, 6000);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(mcxIntent("CRUDEOIL"));
    api.fill(entryOrderId, 6005);
    await pushLive(core, api, entryOrderId);
    const stop = places().find((b) => b.ordertype === "STOPLOSS_LIMIT")!;
    expect(stop).toMatchObject({ triggerprice: "5945", price: "5827" });
    expect(positionsRepo.getById(core.db, positionId)).toMatchObject({ status: "open", slPrice: 5945 });
  });
});

describe("bootstrap: an enabled MCX:<ticker> FUT symbol plans its MCX contracts (feed, margin cache, feed health)", () => {
  // MCX M7 — an MCX symbol is planned only while the trader's switch (mcxEnabled) is on: switched on here.
  const enable = () => {
    futuresSettingsRepo.update(core.db, { mcxEnabled: true });
    symbolsRepo.upsert(core.db, { symbol: "MCX:CRUDEOIL1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, kind: "FUT", underlying: "CRUDEOIL", lots: 1, bandRef: "traded" });
  };

  it("MCX loaded (M7's resolver): active + next contract on exchangeType 5; the margin cache prices the active one; the health label is its key", () => {
    enable();
    const now = new Date(ist("10:00"));
    const subs = feedSubscriptions(core.db, core.resolver, now);
    expect(subs).toEqual([
      { symbol: "MCX:576264", token: "576264", exchangeType: 5 },
      { symbol: "MCX:580377", token: "580377", exchangeType: 5 },
    ]);
    expect(futuresContractsToday(core.db, core.resolver, now)).toEqual([expect.objectContaining({ exchange: "MCX", token: "576264", qtyUnit: "units", pointValue: 1 })]);
    expect(enabledSymbolLabels(core.db, core.resolver, now)).toEqual([{ symbol: "MCX:CRUDEOIL1!", label: "MCX:576264" }]);
  });

  it("MCX on but the resolver was built without it (gate 1 shut at boot): no MCX subscription, never an NFO lookup of CRUDEOIL — one P2 naming the gate", () => {
    enable();
    const shut = buildResolver([...NFO_ROWS, ...(loadMcxExcerpt() as ScripMasterRow[])], ["NSE", "NFO"]);
    const now = new Date(ist("10:00"));
    expect(feedSubscriptions(core.db, shut, now)).toEqual([]);
    expect(futuresContractsToday(core.db, shut, now)).toEqual([]);
    expect(enabledSymbolLabels(core.db, shut, now)).toEqual([{ symbol: "MCX:CRUDEOIL1!", label: null }]);
    const p2 = core.db.query<{ payload: string }, []>("SELECT payload FROM audit_log WHERE reason LIKE '%feed_subscription_problem%'").all().map((r) => r.payload).join("\n");
    expect(p2).toMatch(/not loaded/);
    expect(p2).not.toMatch(/no unexpired future/);
  });
});
