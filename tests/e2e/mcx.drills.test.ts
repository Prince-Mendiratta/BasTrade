// MCX M7 (Part B) — the K-list drills for MCX (03 §4 M7 item 5), hermetic.
//
// LIVE: the real AngelBroker + SmartApiRest + OrderManager + PositionSupervisor + SquareOffWatchdog (MCX
// live) against the stateful mock SmartAPI (OS-picked port), an in-memory SQLite, and the MCX resolver
// from the committed 3 Dec 2026 master excerpt behind a DeferredResolver (so a refresh can swap it).
//
// Wed 9 Dec 2026: MCX 09:00–23:55 (US winter), not a devolvement day → Angel's MCX cut-off 23:40, our
// square-off 23:00 (M2's default offsets), the last moment a round may start 23:39:00 (the 60 s margin).
//
//   K-MCX1  square-off MISSED at the MCX deadline (the core was down until 23:39:30): no order of ours,
//           P1 squareoff_missed (deadline 23:40), the stop still working; Angel's RMS flattens at 23:40 →
//           the supervisor books it 'eod'. Invariants hold.
//   K-MCX2  an MCX order REJECTED for quantity: (a) at or above the freeze quantity it is refused BEFORE
//           anything is sent; (b) Angel rejects the entry → the row ends with nothing working, no position.
//   K-MCX3  an MCX contract MISSING from a refreshed master while a position in it is open: the square-off
//           still exits it at 23:00 by its stored snapshot (exchange + token, lot, tick), booked 'eod'.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { DeferredResolver } from "../../src/broker/deferredResolver.ts";
import { buildResolver, snapshotOf, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { SquareOffWatchdog } from "../../src/execution/squareOff.ts";
import { reconcile } from "../../src/execution/reconciler.ts";
import type { SupervisorAlert } from "../../src/execution/supervisor.ts";
import { dayStateRepo, eodRunRepo, ordersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import { McxCalendar, setMcxCalendarForTests } from "../../src/util/mcxCalendar.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { MockSmartApi, type MockOrder } from "../helpers/mockSmartApi.ts";
import { checkInvariants } from "../helpers/invariants.ts";
import { Ticks } from "../helpers/futCore.ts";
import { NFO_ROWS } from "../helpers/nfo.ts";
import { loadMcxExcerpt, mcxTestCalendar } from "../helpers/mcx.ts";

const DATE = "2026-12-09";
const ist = (hms: string): number => Date.parse(`${DATE}T${hms.length === 5 ? `${hms}:00` : hms}.000+05:30`);
const CRUDE = "MCX:576264"; // CRUDEOIL18DEC26FUT: lot 100, ₹1 tick, freeze 10,000
const ROWS = [...NFO_ROWS, ...(loadMcxExcerpt() as unknown as ScripMasterRow[])];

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
  mgr: OrderManager;
  resolver: DeferredResolver;
  clock: { t: number };
  alerts: SupervisorAlert[];
}
let core: Core;

beforeEach(() => {
  setMcxCalendarForTests(new McxCalendar());
  api.orders.length = 0;
  api.trades.length = 0;
  api.hits.length = 0;
  api.rejectPlaces(null);
  const clock = { t: ist("10:00") };
  const db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, DATE);
  const ticks = new Ticks();
  const resolver = new DeferredResolver();
  resolver.set(buildResolver(ROWS, ["NSE", "NFO", "MCX"]));
  const angel = new AngelBroker({
    rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", orderTimeoutMs: 1000, readTimeoutMs: 2000, readMinIntervalMs: 0 }),
    resolver,
    ltpSource: ticks,
    db,
    protectiveTimeoutMs: 1000,
  });
  const mgr = new OrderManager(angel, db, () => new Date(clock.t), undefined, undefined, {
    instruments: resolver,
    unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true },
    cancelConfirm: { sleep: async () => {}, delaysMs: [0, 0] },
  });
  angel.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
  core = { db, ticks, angel, mgr, resolver, clock, alerts: [] };
});
afterEach(() => {
  core.db.close();
  setMcxCalendarForTests(null);
});

const places = () => api.hits.filter((h) => h.path.endsWith("/placeOrder")).map((h) => h.body);
const codes = () => core.alerts.map((a) => `${a.level}:${a.code}`);
const row = (id: number) => core.db.query<{ status: string; exit_reason: string | null; pnl: number | null }, [number]>("SELECT status, exit_reason, pnl FROM positions WHERE id = ?").get(id)!;

async function push(orderId: string): Promise<void> {
  const o = api.get(orderId);
  await core.angel.emitOrderUpdate({
    orderId: o.orderid,
    status: o.status === "complete" ? "FILLED" : o.status === "open" ? "OPEN" : o.status === "rejected" ? "REJECTED" : "CANCELLED",
    filledQty: o.filled,
    ...(o.avg > 0 ? { avgPrice: o.avg } : {}),
    ...(o.ordertag ? { ordertag: o.ordertag } : {}),
  });
}

function crudeIntent(lots = 1): OrderIntent {
  const snap = snapshotOf(core.resolver.resolveMcxFuture!("CRUDEOIL", DATE, { calendar: mcxTestCalendar }));
  return {
    symbol: "MCX:CRUDEOIL1!", side: "BUY", qty: lots * snap.lotSize, product: "MIS", slPct: 1, targetPct: 2, mode: "live",
    instrument: snap, lots, lotSize: snap.lotSize, capitalCharge: 50_000, riskAtStop: 5_000, exit: { mode: "pct", sl: 1, target: 2 },
  };
}

/** A live CRUDEOIL position open at 6005 with its SL-L + LIMIT target working at the broker. */
async function openCrude(): Promise<number> {
  core.ticks.px.set(CRUDE, 6000);
  const { positionId, entryOrderId } = await core.mgr.placeEntry(crudeIntent());
  api.fill(entryOrderId, 6005);
  await push(entryOrderId);
  expect(positionsRepo.getById(core.db, positionId)).toMatchObject({ status: "open", entryPrice: 6005 });
  return positionId;
}

const watchdog = () =>
  new SquareOffWatchdog({ db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t), liveReady: () => true, lanes: ["live"], alert: (a) => void core.alerts.push(a), mcxLive: () => true });

async function supervise(at: number): Promise<void> {
  core.clock.t = at;
  await reconcile({ broker: core.angel, db: core.db, now: () => new Date(core.clock.t), orderManager: core.mgr, supervisor: { inFlightGraceMs: 0, ordertagEchoVerified: true, alert: (a) => void core.alerts.push(a), mcxTradingWindow: () => true } });
}

describe("K-MCX1 — the MCX square-off is MISSED at Angel's MCX cut-off (the core was down until 23:39:30)", () => {
  it("no order of ours, P1 squareoff_missed (deadline 23:40), the stop still working; Angel's RMS flattens at 23:40 → booked 'eod'; invariants hold", async () => {
    const id = await openCrude();
    const sl = positionsRepo.getById(core.db, id)!.slOrderId!;
    const sent = places().length;

    core.clock.t = ist("23:39:30");
    await watchdog().tick();
    expect(places().length).toBe(sent); // nothing sent: past deadline − margin
    expect(ordersRepo.latestForRole(core.db, id, "Q")).toBeFalsy();
    expect(codes()).toContain("P1:squareoff_missed");
    expect(core.alerts.find((a) => a.code === "squareoff_missed")!.payload).toMatchObject({ segment: "MCX", deadline: "23:40", lane: "live" });
    expect(eodRunRepo.get(core.db, DATE, "live", "MCX")?.state).toBe("missed");
    expect(api.get(sl).status).toBe("open"); // the stop is still the protection until Angel's RMS acts

    // 23:40 — Angel's RMS: cancels our legs and flattens at 5990 (untagged, at the exchange).
    for (const o of api.working()) {
      o.status = "cancelled";
    }
    const rms: MockOrder = {
      orderid: "RMS1", ordertag: undefined, tradingsymbol: "CRUDEOIL18DEC26FUT", symbolname: "CRUDEOIL", symboltoken: "576264", exchange: "MCX", transactiontype: "SELL",
      ordertype: "MARKET", variety: "NORMAL", producttype: "INTRADAY", quantity: 100, price: 0, triggerprice: 0, status: "open", filled: 0, avg: 0,
    };
    api.orders.push(rms);
    api.fill("RMS1", 5990);
    await supervise(ist("23:42"));
    await supervise(ist("23:43"));
    expect(row(id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(row(id).pnl!).toBeCloseTo((5990 - 6005) * 100 * 1, 6);
    expect(checkInvariants(core.db, api, DATE)).toEqual([]);
  });
});

describe("K-MCX2 — an MCX order rejected for QUANTITY", () => {
  it("(a) 100 lots of CRUDEOIL (10,000 units = the freeze quantity): refused BEFORE anything is sent; no position left pending", async () => {
    core.ticks.px.set(CRUDE, 6000);
    await core.mgr.placeEntry(crudeIntent(100)).catch(() => undefined);
    expect(places()).toEqual([]);
    expect(core.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status IN ('open', 'pending')").get()!.n).toBe(0);
    expect(checkInvariants(core.db, api, DATE)).toEqual([]);
  });

  it("(b) Angel rejects the MCX entry (RMS: quantity): nothing working at the broker, no open / pending position", async () => {
    core.ticks.px.set(CRUDE, 6000);
    api.rejectPlaces((b) => b.exchange === "MCX");
    await core.mgr.placeEntry(crudeIntent(2)).catch(() => undefined);
    expect(places()).toHaveLength(1);
    expect(api.working()).toEqual([]);
    expect(core.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status IN ('open', 'pending')").get()!.n).toBe(0);
    expect(checkInvariants(core.db, api, DATE)).toEqual([]);
  });
});

describe("K-MCX3 — the held MCX contract is MISSING from a refreshed master", () => {
  it("the square-off at 23:00 still exits it by its stored snapshot (MCX 576264, 100 units, ₹1 tick), booked 'eod'", async () => {
    const id = await openCrude();
    // The sim invariants hold an MCX position by its contract (exchange + token), as NFO's.
    expect(checkInvariants(core.db, api, DATE)).toEqual([]);
    // The refresh drops CRUDEOIL18DEC26FUT (token 576264); the resolver in use is swapped.
    core.resolver.set(buildResolver(ROWS.filter((r) => r.token !== "576264"), ["NSE", "NFO", "MCX"]));
    expect(() => core.resolver.byKey({ exchange: "MCX", token: "576264" })).toThrow();

    core.ticks.px.set(CRUDE, 6010);
    core.clock.t = ist("23:00");
    await watchdog().tick();
    const q = ordersRepo.latestForRole(core.db, id, "Q");
    expect(q?.brokerOrderId).toBeTruthy();
    const exit = places().find((b) => b.ordertag === q!.ordertag)!;
    expect(exit).toMatchObject({ exchange: "MCX", symboltoken: "576264", tradingsymbol: "CRUDEOIL18DEC26FUT", transactiontype: "SELL", ordertype: "LIMIT", quantity: "100", producttype: "INTRADAY" });
    expect(Number(exit.price) % 1).toBe(0); // on the ₹1 tick
    api.fill(q!.brokerOrderId!, 6008);
    await push(q!.brokerOrderId!);
    expect(row(id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(codes().filter((c) => /squareoff_(failed|unresolved|error|gave_up)/.test(c))).toEqual([]);
    expect(checkInvariants(core.db, api, DATE)).toEqual([]);
  });
});
