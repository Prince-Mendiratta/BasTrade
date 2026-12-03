// Wave 2 R3b — our own end-of-day square-off watchdog (audit 05 R07, R25; §4.5), hermetic.
//
// LIVE: the real AngelBroker + SmartApiRest + OrderManager + PositionSupervisor + the watchdog
// against the stateful mock SmartAPI (OS-picked port) and a FILE-backed SQLite in a temp dir. A
// "kill" abandons the core (or throws SimulatedCrash at a named fault point); a "restart" builds a
// fresh core on the same DB file. PAPER: the PaperBroker on the same order manager.
//
// Times (IST, Mon 30 Nov 2026): squareOffTime 15:00 (default), Angel's MIS auto square-off 15:10.
// Invariants I1–I7 must hold after every drill (tests/helpers/invariants.ts).

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { BrokerError, SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager, SimulatedCrash } from "../../src/execution/orderManager.ts";
import { buildOrderPolicy, type OrderTypePolicy } from "../../src/execution/orderPolicy.ts";
import { reconcile } from "../../src/execution/reconciler.ts";
import { SquareOffWatchdog } from "../../src/execution/squareOff.ts";
import { squareOffWindow } from "../../src/execution/eodTimes.ts";
import type { SupervisorAlert } from "../../src/execution/supervisor.ts";
import { parseOrdertag } from "../../src/execution/ordertag.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { auditRepo, dayStateRepo, eodRunRepo, lockoutRepo, ordersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderUpdate, TickHandler } from "../../src/broker/types.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { MockSmartApi, type MockOrder } from "../helpers/mockSmartApi.ts";
import { checkInvariants, checkMockExitQty } from "../helpers/invariants.ts";

const TODAY = "2026-11-30";
/** IST HH:MM on Mon 30 Nov 2026 → epoch ms. */
const ist = (hhmm: string, date = TODAY): number => Date.parse(`${date}T${hhmm}:00.000+05:30`);
const LONG: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };
const SHORT: OrderIntent = { ...LONG, side: "SELL" };
const RESOLVER = buildResolver([
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000", expiry: "", strike: "-1.000000", lotsize: "1", instrumenttype: "" },
  { token: "11536", symbol: "TCS-EQ", name: "TCS", exch_seg: "NSE", tick_size: "5.000000", expiry: "", strike: "-1.000000", lotsize: "1", instrumenttype: "" },
]);
const CAL = new TradingCalendar();

let api: MockSmartApi;
let baseUrl: string;
let dir: string;
let dbPath: string;
let clock: number;
const abandoned: Database[] = [];

beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());

class Core {
  readonly db: Database;
  readonly angel: AngelBroker;
  readonly mgr: OrderManager;
  readonly alerts: SupervisorAlert[] = [];
  readonly watchdog: SquareOffWatchdog;
  constructor(
    faultAt: string | null = null,
    /** R3a+R3b merge drills — the M1 session-wait hook and a custom live-readiness check. */
    opts: {
      awaitSessionUsable?: (timeoutMs: number) => Promise<boolean>;
      liveReady?: (maxWaitMs?: number) => boolean | Promise<boolean>;
      /** N1 — SQUAREOFF_DEADLINE_MARGIN_S as ms (default 60 s). */
      deadlineMarginMs?: number;
      /** Equity order-type swap (review) — the order-type policy (default CURRENT_ORDER_POLICY). */
      policy?: OrderTypePolicy;
    } = {},
  ) {
    this.db = openDb(dbPath);
    this.angel = new AngelBroker({
      rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", orderTimeoutMs: 300, readTimeoutMs: 2000, readMinIntervalMs: 0 }),
      resolver: RESOLVER,
      ltpSource: { getLtp: () => 2500 },
      db: this.db,
    });
    let fault = faultAt;
    this.mgr = new OrderManager(this.angel, this.db, () => new Date(clock), opts.policy, undefined, {
      instruments: RESOLVER,
      unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true },
      ...(opts.awaitSessionUsable ? { awaitSessionUsable: opts.awaitSessionUsable } : {}),
      fault: (p) => {
        if (p === fault) {
          fault = null;
          throw new SimulatedCrash(p);
        }
      },
    });
    this.angel.onOrderUpdate((u) => this.mgr.handleOrderUpdate(u));
    this.watchdog = new SquareOffWatchdog({
      db: this.db,
      orderManager: this.mgr,
      now: () => new Date(clock),
      calendar: CAL,
      lanes: ["live"],
      liveReady: opts.liveReady ?? (() => true),
      ...(opts.deadlineMarginMs !== undefined ? { deadlineMarginMs: opts.deadlineMarginMs } : {}),
      alert: (a) => this.alerts.push(a),
    });
  }
  push(o: MockOrder): Promise<void> {
    const u: OrderUpdate = { orderId: o.orderid, status: o.status === "complete" ? "FILLED" : o.status === "open" ? "OPEN" : "CANCELLED", filledQty: o.filled };
    if (o.avg > 0) u.avgPrice = o.avg;
    if (o.ordertag) u.ordertag = o.ordertag;
    return this.angel.emitOrderUpdate(u);
  }
  supervise() {
    return reconcile({
      broker: this.angel, db: this.db, now: () => new Date(clock), orderManager: this.mgr,
      supervisor: { ordertagEchoVerified: true, alert: (a) => this.alerts.push(a), inTradingWindow: (n) => CAL.inMarketHours(n) },
    });
  }
  codes(): string[] {
    return this.alerts.map((a) => `${a.level}:${a.code}`);
  }
  kill(): void {
    abandoned.push(this.db);
  }
}

beforeEach(() => {
  api.orders.length = 0;
  api.trades.length = 0;
  api.onPlaced(null);
  api.rejectPlaces(null);
  api.onCancel(null);
  api.failNextCancels(0);
  api.cancelPending(null);
  api.pendingCancels.clear();
  api.bookDown = false;
  dir = mkdtempSync(join(tmpdir(), "bastrade-eod-"));
  dbPath = join(dir, "bastrade.db");
  clock = ist("11:00");
  const db = openDb(dbPath);
  settingsRepo.ensureDefault(db);
  settingsRepo.update(db, { globalPaperMode: false });
  dayStateRepo.ensureToday(db, TODAY);
  db.close();
});
afterEach(() => {
  try {
    while (abandoned.length) abandoned.pop()!.close(false);
  } finally {
    rmSync(dir, { recursive: true, force: true }); // even when a close throws
  }
});

const roleOf = (o: MockOrder) => (o.ordertag ? parseOrdertag(o.ordertag)?.role : undefined);
const squareOffs = () => api.orders.filter((o) => roleOf(o) === "Q");
const workingOurs = () => api.working().filter((o) => o.ordertag);
function invariants(core: Core): void {
  expect(checkInvariants(core.db, api, TODAY)).toEqual([]);
}
function row(db: Database, id: number) {
  return db.query<{ status: string; exit_reason: string | null; pnl: number | null; eod_state: string | null }, [number]>(
    "SELECT status, exit_reason, pnl, eod_state FROM positions WHERE id = ?",
  ).get(id)!;
}

async function protectedPosition(core: Core, intent: OrderIntent = LONG, price = 2500): Promise<number> {
  const { entryOrderId, positionId } = await core.mgr.placeEntry(intent);
  api.fill(entryOrderId, price);
  await core.push(api.get(entryOrderId));
  expect(positionsRepo.getById(core.db, positionId)!.status).toBe("open");
  return positionId;
}

/** Fill our working square-off at `price` and deliver the push. */
async function fillSquareOff(core: Core, price: number): Promise<void> {
  const q = squareOffs().filter((o) => o.status === "open");
  expect(q).toHaveLength(1);
  api.fill(q[0]!.orderid, price);
  await core.push(api.get(q[0]!.orderid));
}

describe("square-off windows (pure)", () => {
  it("EQ starts at squareOffTime, deadline Angel's 15:10; a configured 15:15 is clamped to 15:09", () => {
    expect(squareOffWindow("EQ", { squareOffTime: "15:00" })).toEqual({ at: "15:00", deadline: "15:10" });
    expect(squareOffWindow("EQ", { squareOffTime: "15:15" })).toEqual({ at: "15:09", deadline: "15:10" });
  });
  it("FUT starts at futSquareOffTime (default 15:10), never after 15:15 — and by 15:15 at the latest on expiry day", () => {
    expect(squareOffWindow("FUT", {})).toEqual({ at: "15:10", deadline: "15:15" });
    expect(squareOffWindow("FUT", { futSquareOffTime: "15:30" }, true)).toEqual({ at: "15:14", deadline: "15:15" });
  });
});

describe("live square-off — at the time", () => {
  it("under the ROLLBACK policy (market_slm): legs cancelled, ONE tagged MARKET SELL (role Q), booked eod; I1–I8 hold", async () => {
    // Equity order-type swap (review) — e2e coverage of the rollback at the square-off.
    const c = new Core(null, { policy: buildOrderPolicy({ equityPolicy: () => "market_slm" }) });
    const id = await protectedPosition(c);
    expect(positionsRepo.getById(c.db, id)!.orderPolicy).toBe("market_slm");
    clock = ist("15:00");
    await c.watchdog.tick();
    const q = squareOffs();
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ transactiontype: "SELL", ordertype: "MARKET", price: 0, quantity: 10 });
    await fillSquareOff(c, 2512);
    expect(row(c.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    invariants(c);
    c.kill();
  });

  it("MIS LONG at 15:00: target + stop cancelled, ONE tagged marketable LIMIT SELL (role Q) for the held qty, booked eod at the real fill, no lockout", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    clock = ist("14:59");
    await c.watchdog.tick();
    expect(squareOffs()).toHaveLength(0); // not yet
    clock = ist("15:00");
    await c.watchdog.tick();
    const q = squareOffs();
    expect(q).toHaveLength(1);
    // Equity order-type swap: the square-off is a marketable LIMIT off the LTP (2,500 × 0.998; was MARKET).
    expect(q[0]).toMatchObject({ transactiontype: "SELL", ordertype: "LIMIT", price: 2495, producttype: "INTRADAY", quantity: 10 });
    expect(api.working().filter((o) => roleOf(o) === "S" || roleOf(o) === "T")).toHaveLength(0);
    expect(row(c.db, id).eod_state).toBe("squaring");
    await fillSquareOff(c, 2512);
    expect(row(c.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(row(c.db, id).pnl).toBeCloseTo(120, 6);
    expect(lockoutRepo.listSymbols(c.db, TODAY)).toEqual([]);
    await c.watchdog.tick();
    expect(eodRunRepo.get(c.db, TODAY, "live", "EQ")!.state).toBe("done");
    expect(squareOffs()).toHaveLength(1);
    invariants(c);
    c.kill();
  });

  it("MIS SHORT: the square-off is a BUY (the buy-back), booked eod", async () => {
    const c = new Core();
    const id = await protectedPosition(c, SHORT, 2500);
    clock = ist("15:00");
    await c.watchdog.tick();
    expect(squareOffs()[0]).toMatchObject({ transactiontype: "BUY", quantity: 10 });
    await fillSquareOff(c, 2490);
    expect(row(c.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(row(c.db, id).pnl).toBeCloseTo(100, 6);
    invariants(c);
    c.kill();
  });

  it("CNC is never squared off", async () => {
    const c = new Core();
    const id = await protectedPosition(c, { ...LONG, product: "CNC" });
    clock = ist("15:01");
    await c.watchdog.tick();
    expect(squareOffs()).toHaveLength(0);
    expect(row(c.db, id).status).toBe("open");
    expect(workingOurs().length).toBe(2);
    c.kill();
  });

  it("a partial position (part of the target executed earlier) flattens only the held qty", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    const tg = positionsRepo.getById(c.db, id)!.targetOrderId!;
    api.fill(tg, 2550, 4);
    await c.push(api.get(tg));
    clock = ist("15:00");
    await c.watchdog.tick();
    expect(squareOffs()[0]!.quantity).toBe(6);
    await fillSquareOff(c, 2510);
    expect(row(c.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(row(c.db, id).pnl).toBeCloseTo(4 * 50 + 6 * 10, 6);
    invariants(c);
    c.kill();
  });

  it("a stop that executed while we cancelled it is booked as the stop (lockout), and nothing is sold twice", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    const sl = positionsRepo.getById(c.db, id)!.slOrderId!;
    api.onCancel((o) => {
      if (o.orderid === sl) api.fill(sl, 2475); // the stop triggers just before our cancel lands
    });
    clock = ist("15:00");
    await c.watchdog.tick();
    api.onCancel(null);
    expect(squareOffs()).toHaveLength(0);
    expect(row(c.db, id)).toMatchObject({ status: "closed", exit_reason: "stop_loss" });
    expect(lockoutRepo.listSymbols(c.db, TODAY)).toEqual(["RELIANCE"]);
    invariants(c);
    c.kill();
  });
});

describe("live square-off — the guard and retries", () => {
  it("the guard holds: a stop whose cancel is NOT proven blocks the square-off (no oversell); the next tick completes it", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    api.failNextCancels(10); // every cancel this tick fails; the stop stays working
    clock = ist("15:00");
    await c.watchdog.tick();
    expect(squareOffs()).toHaveLength(0);
    expect(c.codes()).toContain("P1:squareoff_cancel_unproven");
    // Nothing of ours could sell more than is held (I7).
    invariants(c);
    api.failNextCancels(0);
    clock = ist("15:00") + 20_000;
    await c.watchdog.tick();
    expect(squareOffs()).toHaveLength(1);
    await fillSquareOff(c, 2501);
    expect(row(c.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    invariants(c);
    c.kill();
  });

  it("a failed flatten is retried (bounded) with a P1 each time; after the last attempt the stop is RE-ARMED and P1 gave_up", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    api.rejectPlaces((b) => typeof b.ordertag === "string" && parseOrdertag(b.ordertag)?.role === "Q");
    for (let i = 0; i < 4; i++) {
      clock = ist("15:00") + i * 20_000;
      await c.watchdog.tick();
    }
    expect(squareOffs()).toHaveLength(0); // all rejected (never accepted at the "exchange")
    expect(c.codes().filter((x) => x === "P1:squareoff_failed")).toHaveLength(3);
    expect(c.codes()).toContain("P1:squareoff_gave_up");
    const now = positionsRepo.getById(c.db, id)!;
    expect(now.status).toBe("open");
    expect(row(c.db, id).eod_state).toBe("gave_up");
    expect(api.get(now.slOrderId!).status).toBe("open"); // never left naked without a P1 — re-protected
    expect(eodRunRepo.get(c.db, TODAY, "live", "EQ")!.state).toBe("failed");
    api.rejectPlaces(null);
    invariants(c);
    c.kill();
  });
});

describe("live square-off — working MIS entries and no naked windows (R3b fix round)", () => {
  it("a MIS entry still working at 15:00 (nothing filled) is cancelled and the row closed unfilled — no exit sent", async () => {
    const c = new Core();
    const { entryOrderId, positionId } = await c.mgr.placeEntry(LONG);
    clock = ist("15:00");
    await c.watchdog.tick();
    expect(api.get(entryOrderId).status).toBe("cancelled");
    expect(row(c.db, positionId)).toMatchObject({ status: "closed", exit_reason: "unfilled" });
    expect(squareOffs()).toHaveLength(0);
    expect(api.working()).toHaveLength(0);
    await c.watchdog.tick();
    expect(eodRunRepo.get(c.db, TODAY, "live", "EQ")!.state).toBe("done");
    invariants(c);
    c.kill();
  });

  it("a part-filled working entry (fill never pushed) is cancelled and the FILLED qty squared off in the same run", async () => {
    const c = new Core();
    const { entryOrderId, positionId } = await c.mgr.placeEntry(LONG);
    api.fill(entryOrderId, 2500, 4); // 4 of 10 executed; nobody pushed it; the rest still working
    clock = ist("15:00");
    await c.watchdog.tick();
    expect(api.get(entryOrderId).status).toBe("cancelled");
    const q = squareOffs();
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ transactiontype: "SELL", quantity: 4, status: "open" });
    expect(api.working().filter((o) => roleOf(o) === "S" || roleOf(o) === "T")).toHaveLength(0);
    await fillSquareOff(c, 2510);
    expect(row(c.db, positionId)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(row(c.db, positionId).pnl).toBeCloseTo(40, 6);
    invariants(c);
    c.kill();
  });

  it("an OPEN row whose entry remainder is still working: the remainder is cancelled before the exit", async () => {
    const c = new Core();
    const { entryOrderId, positionId } = await c.mgr.placeEntry(LONG);
    api.fill(entryOrderId, 2500, 6);
    await c.push(api.get(entryOrderId)); // opens with 6, stop + target for 6
    clock = ist("15:00");
    await c.watchdog.tick();
    expect(api.get(entryOrderId).status).toBe("cancelled");
    expect(squareOffs()[0]!.quantity).toBe(6);
    await fillSquareOff(c, 2500);
    expect(row(c.db, positionId)).toMatchObject({ status: "closed", exit_reason: "eod" });
    invariants(c);
    c.kill();
  });

  it("3 failing rounds: after EVERY round the held position has a working stop again (re-armed in the same tick) — never naked between rounds", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    api.rejectPlaces((b) => typeof b.ordertag === "string" && parseOrdertag(b.ordertag)?.role === "Q");
    for (let i = 0; i < 3; i++) {
      clock = ist("15:00") + i * 20_000;
      await c.watchdog.tick();
      const pos = positionsRepo.getById(c.db, id)!;
      expect(pos.status).toBe("open");
      const stopWorking = !!pos.slOrderId && api.get(pos.slOrderId).status === "open";
      const exitInFlight = squareOffs().some((o) => o.status === "open");
      expect(stopWorking || exitInFlight).toBe(true);
      expect(api.working().filter((o) => roleOf(o) === "S")).toHaveLength(1); // exactly one stop
      invariants(c); // I1 (a working stop), I5, I7
    }
    expect(c.codes().filter((x) => x === "P1:squareoff_failed")).toHaveLength(3);
    // Each round cancelled the stop it had re-armed before sending its exit.
    expect(api.orders.filter((o) => roleOf(o) === "S")).toHaveLength(4);
    api.rejectPlaces(null);
    clock = ist("15:01");
    await c.watchdog.tick(); // attempts exhausted → gave_up, the stop already working
    expect(c.codes()).toContain("P1:squareoff_gave_up");
    expect(api.working().filter((o) => roleOf(o) === "S")).toHaveLength(1);
    invariants(c);
    c.kill();
  });
});

describe("R3b review — H1: an acknowledged cancel is NOT proven (cancel pending)", () => {
  const sold = () => api.orders.filter((o) => o.transactiontype === "SELL").reduce((n, o) => n + o.filled, 0);
  const pending = (id: string) => (o: MockOrder) => o.orderid === id;

  it("STOP cancel acked but pending, then the stop fills → no square-off was sent; booked stop_loss; 10 sold, never 20", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    const sl = positionsRepo.getById(c.db, id)!.slOrderId!;
    api.cancelPending(pending(sl));
    clock = ist("15:00");
    await c.watchdog.tick();
    expect(squareOffs()).toHaveLength(0);
    expect(c.codes()).toContain("P1:squareoff_cancel_unproven");
    expect(positionsRepo.getById(c.db, id)!.slOrderId).toBe(sl); // still the protecting leg
    invariants(c); // the guard still counts the stop (I7), it still protects (I1)
    api.fill(sl, 2475); // it triggers before the exchange processes the cancel
    await c.push(api.get(sl));
    expect(row(c.db, id)).toMatchObject({ status: "closed", exit_reason: "stop_loss", eod_state: "done" }); // N1
    expect(sold()).toBe(10);
    await c.watchdog.tick();
    expect(squareOffs()).toHaveLength(0);
    invariants(c);
    c.kill();
  });

  it("TARGET cancel acked but pending → the stop is not even touched, no square-off; once the exchange cancels it the next round exits", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    const { slOrderId, targetOrderId } = positionsRepo.getById(c.db, id)!;
    api.cancelPending(pending(targetOrderId!));
    clock = ist("15:00");
    await c.watchdog.tick();
    expect(squareOffs()).toHaveLength(0);
    expect(api.get(slOrderId!).status).toBe("open");
    invariants(c);
    api.cancelPending(null);
    api.applyPendingCancels();
    clock = ist("15:00") + 20_000;
    await c.watchdog.tick();
    expect(squareOffs()).toHaveLength(1);
    await fillSquareOff(c, 2501);
    expect(row(c.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(sold()).toBe(10);
    invariants(c);
    c.kill();
  });

  it("a PARTIAL stop fill after the ack: recorded, no exit while pending; after the cancel lands only the remaining 7 are sold", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    const sl = positionsRepo.getById(c.db, id)!.slOrderId!;
    api.cancelPending(pending(sl));
    api.fill(sl, 2475, 3);
    clock = ist("15:00");
    await c.watchdog.tick();
    expect(squareOffs()).toHaveLength(0);
    api.cancelPending(null);
    api.applyPendingCancels(); // cancelled with 3 executed
    clock = ist("15:00") + 20_000;
    await c.watchdog.tick();
    expect(squareOffs()[0]!.quantity).toBe(7);
    await fillSquareOff(c, 2490);
    expect(row(c.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(row(c.db, id).pnl).toBeCloseTo(3 * -25 + 7 * -10, 6);
    expect(sold()).toBe(10);
    invariants(c);
    c.kill();
  });
});

describe("R3b nit N2 — an order-book outage mid-round", () => {
  it("the book is read at the START of a round: unreadable → the round is skipped (P1), nothing is cancelled", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    api.bookDown = true;
    clock = ist("15:00");
    await c.watchdog.tick();
    expect(c.codes()).toContain("P1:squareoff_book_unreadable");
    expect(api.working().filter((o) => roleOf(o) === "S" || roleOf(o) === "T")).toHaveLength(2); // untouched
    expect(row(c.db, id).eod_state).toBeNull();
    api.bookDown = false;
    c.kill();
  });

  it("stop cancel ACKED, then the book goes down: P1 'possibly gone'; next readable pass re-checks it FIRST (re-armed), then the exit — 10 sold, never 20", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    const sl = positionsRepo.getById(c.db, id)!.slOrderId!;
    api.onCancel((o) => {
      if (o.orderid === sl) api.bookDown = true; // Angel cancels it … and the book read dies right after
    });
    clock = ist("15:00");
    await c.watchdog.tick();
    api.onCancel(null);
    expect(api.get(sl).status).toBe("cancelled"); // really gone at Angel
    expect(c.codes()).toContain("P1:squareoff_stop_possibly_gone");
    expect(squareOffs()).toHaveLength(0);
    clock += 15_000;
    await c.watchdog.tick(); // still down: skipped
    expect(c.codes()).toContain("P1:squareoff_book_unreadable");
    api.bookDown = false;
    clock += 15_000;
    await c.supervise(); // readable again: the "possibly gone" stop is re-checked first → re-armed
    const p = positionsRepo.getById(c.db, id)!;
    expect(p.slOrderId).not.toBe(sl);
    expect(api.get(p.slOrderId!).status).toBe("open");
    invariants(c);
    clock += 15_000;
    await c.watchdog.tick(); // … then the exit
    expect(squareOffs()).toHaveLength(1);
    await fillSquareOff(c, 2500);
    expect(row(c.db, id)).toMatchObject({ status: "closed", exit_reason: "eod", eod_state: "done" });
    expect(api.orders.filter((o) => o.transactiontype === "SELL").reduce((n, o) => n + o.filled, 0)).toBe(10);
    invariants(c);
    c.kill();
  });

  it("the same outage with NO supervisor pass in between: the watchdog's next readable round carries on with the exit", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    const sl = positionsRepo.getById(c.db, id)!.slOrderId!;
    api.onCancel((o) => {
      if (o.orderid === sl) api.bookDown = true;
    });
    clock = ist("15:00");
    await c.watchdog.tick();
    api.onCancel(null);
    api.bookDown = false;
    clock += 15_000;
    await c.watchdog.tick();
    expect(squareOffs()).toHaveLength(1);
    expect(squareOffs()[0]!.quantity).toBe(10);
    await fillSquareOff(c, 2500);
    expect(row(c.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    invariants(c);
    c.kill();
  });
});

describe("R3b review — M1 / M2: never naked while squaring", () => {
  const rejectRoles = (roles: string[]) => (b: Record<string, unknown>) => typeof b.ordertag === "string" && roles.includes(parseOrdertag(b.ordertag)?.role ?? "");

  it("M1: squaring with NO working exit and NO stop (killed after a refused exit, before the re-arm) → the supervisor treats it as naked and re-arms", async () => {
    const c1 = new Core();
    const id = await protectedPosition(c1);
    c1.kill();
    const c2 = new Core("before_send.S"); // dies while re-arming the stop after the refused exit
    api.rejectPlaces(rejectRoles(["Q"]));
    clock = ist("15:00");
    await expect(c2.watchdog.tick()).rejects.toThrow(SimulatedCrash);
    c2.kill();
    api.rejectPlaces(null);
    expect(workingOurs()).toHaveLength(0); // naked: legs cancelled, exit refused, no stop
    clock = ist("15:01");
    const c3 = new Core();
    expect(row(c3.db, id).eod_state).toBe("squaring");
    await c3.supervise(); // must NOT skip it: squaring, but nothing protects it
    const p = positionsRepo.getById(c3.db, id)!;
    expect(p.slOrderId).not.toBeNull();
    expect(api.get(p.slOrderId!).status).toBe("open");
    invariants(c3);
    c3.kill();
  });

  it("M2 (scratch R-B): squareOffTime 15:09, the exit refused twice → at 15:10 (missed) the held position has a WORKING stop", async () => {
    const c = new Core();
    settingsRepo.update(c.db, { squareOffTime: "15:09" });
    const id = await protectedPosition(c);
    api.rejectPlaces(rejectRoles(["Q"]));
    clock = ist("15:09");
    await c.watchdog.tick();
    clock = ist("15:09") + 30_000;
    await c.watchdog.tick();
    clock = ist("15:10");
    await c.watchdog.tick();
    expect(c.codes()).toContain("P1:squareoff_missed");
    const p = positionsRepo.getById(c.db, id)!;
    expect(p.slOrderId).not.toBeNull();
    expect(api.get(p.slOrderId!).status).toBe("open");
    expect(row(c.db, id).eod_state).toBe("gave_up");
    api.rejectPlaces(null);
    invariants(c);
    c.kill();
  });

  it("M2: the missed branch re-arms EXPLICITLY when the row reaches the cut-off with no stop and no exit in flight", async () => {
    const c1 = new Core();
    settingsRepo.update(c1.db, { squareOffTime: "15:09" });
    const id = await protectedPosition(c1);
    c1.kill();
    const c2 = new Core("before_send.S"); // the 15:09 round: exit refused, then killed while re-arming
    api.rejectPlaces(rejectRoles(["Q"]));
    clock = ist("15:09");
    await expect(c2.watchdog.tick()).rejects.toThrow(SimulatedCrash);
    c2.kill();
    expect(workingOurs()).toHaveLength(0);
    clock = ist("15:10"); // back up at Angel's cut-off: no exit any more — but a stop
    const c3 = new Core();
    await c3.watchdog.tick();
    expect(c3.codes()).toContain("P1:squareoff_missed");
    const p = positionsRepo.getById(c3.db, id)!;
    expect(p.slOrderId).not.toBeNull();
    expect(api.get(p.slOrderId!).status).toBe("open");
    expect(squareOffs()).toHaveLength(0);
    api.rejectPlaces(null);
    invariants(c3);
    c3.kill();
  });
});

describe("R3b review — L1 / L7", () => {
  it("L1: a live MIS row still open from YESTERDAY, flat at the broker this morning → booked eod (Angel's RMS), P&L null, P1 to check the price", async () => {
    const c1 = new Core();
    const id = await protectedPosition(c1);
    c1.kill();
    // Next trading day: yesterday's DAY orders and executions are gone from Angel's books.
    api.orders.length = 0;
    api.trades.length = 0;
    clock = ist("09:20", "2026-12-01");
    const c2 = new Core();
    await c2.supervise();
    clock += 30_000;
    await c2.supervise();
    expect(row(c2.db, id)).toMatchObject({ status: "closed", exit_reason: "eod", pnl: null });
    expect(c2.codes()).toContain("P1:mis_overnight_eod_unpriced");
    c2.kill();
  });

  it("L7: a square-off proven absent is NOT re-sent when only the trader's own CNC shares are held (the re-check filters by product)", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    const manual = (side: "BUY" | "SELL", producttype: string, orderid: string): void => {
      api.orders.push({
        orderid, ordertag: undefined, tradingsymbol: "RELIANCE-EQ", symbolname: "RELIANCE", symboltoken: "2885", exchange: "NSE",
        transactiontype: side, ordertype: "MARKET", variety: "NORMAL", producttype, quantity: 10, price: 0, triggerprice: 0, status: "open", filled: 0, avg: 0,
      });
      api.fill(orderid, 2505);
    };
    api.onPlaced(async (o) => {
      if (roleOf(o) !== "Q") return;
      api.orders.splice(api.orders.indexOf(o), 1); // never reached the exchange
      manual("SELL", "INTRADAY", "M1"); // meanwhile the trader closed our MIS by hand …
      manual("BUY", "DELIVERY", "M2"); // … and bought delivery shares
    });
    api.faultNextPlace("drop");
    clock = ist("15:00");
    await c.watchdog.tick();
    api.onPlaced(null);
    expect(squareOffs()).toHaveLength(0); // no re-send: MIS is not held
    expect(api.orders.filter((o) => o.transactiontype === "SELL" && o.producttype === "INTRADAY").reduce((n, o) => n + o.filled, 0)).toBe(10);
    expect(auditRepo.getAll(c.db).some((r) => r.reason === "alert:P1:flatten_absent_not_resent")).toBe(true);
    expect(positionsRepo.getById(c.db, id)!.slOrderId).toBeNull(); // no stop re-armed against a flat MIS
    c.kill();
  });
});

describe("live square-off — restarts (run once per day, catch-up)", () => {
  it("down at 15:00, up at 15:03 → the boot tick catches up ONCE; later ticks and restarts send nothing more", async () => {
    const c1 = new Core();
    const id = await protectedPosition(c1);
    c1.kill(); // down from 14:5x
    clock = ist("15:03");
    const c2 = new Core();
    await c2.watchdog.tick(); // boot catch-up
    await c2.watchdog.tick();
    expect(squareOffs()).toHaveLength(1);
    await fillSquareOff(c2, 2505);
    expect(row(c2.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    c2.kill();
    clock = ist("15:05");
    const c3 = new Core();
    await c3.watchdog.tick();
    await c3.supervise();
    expect(squareOffs()).toHaveLength(1);
    expect(eodRunRepo.get(c3.db, TODAY, "live", "EQ")!.state).toBe("done");
    invariants(c3);
    c3.kill();
  });

  it("up at 15:12 (after Angel's 15:10 cut-off) → NO order, P1 missed; the supervisor books Angel's RMS square-off as eod", async () => {
    const c1 = new Core();
    const id = await protectedPosition(c1);
    c1.kill();
    // Angel's RMS at 15:10: our legs cancelled, an untagged INTRADAY SELL at 2498.
    for (const o of api.working()) o.status = "cancelled";
    const rms: MockOrder = {
      orderid: "RMS1", ordertag: undefined, tradingsymbol: "RELIANCE-EQ", symbolname: "RELIANCE", symboltoken: "2885", exchange: "NSE",
      transactiontype: "SELL", ordertype: "MARKET", variety: "NORMAL", producttype: "INTRADAY", quantity: 10, price: 0, triggerprice: 0,
      status: "open", filled: 0, avg: 0,
    };
    api.orders.push(rms);
    api.fill("RMS1", 2498);
    clock = ist("15:12");
    const c2 = new Core();
    await c2.watchdog.tick();
    expect(squareOffs()).toHaveLength(0);
    expect(c2.codes()).toContain("P1:squareoff_missed");
    expect(eodRunRepo.get(c2.db, TODAY, "live", "EQ")!.state).toBe("missed");
    await c2.supervise();
    clock += 30_000;
    await c2.supervise();
    expect(row(c2.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(row(c2.db, id).pnl).toBeCloseTo(-20, 6);
    invariants(c2);
    c2.kill();
  });

  it("K14 — killed between the protective cancel and the square-off exit → resumes with exactly one exit; the supervisor does not re-arm meanwhile", async () => {
    const c1 = new Core("before_send.Q");
    const id = await protectedPosition(c1);
    clock = ist("15:00");
    await expect(c1.watchdog.tick()).rejects.toThrow(SimulatedCrash);
    c1.kill();
    expect(squareOffs()).toHaveLength(0);
    expect(workingOurs()).toHaveLength(0); // legs cancelled, exit not sent: naked for seconds
    clock = ist("15:01");
    const c2 = new Core();
    await c2.supervise(); // boot pass first: must NOT re-arm a stop on a row being squared off
    expect(workingOurs()).toHaveLength(0);
    await c2.watchdog.tick();
    expect(squareOffs().filter((o) => o.status === "open")).toHaveLength(1);
    await fillSquareOff(c2, 2500);
    expect(row(c2.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(api.orders.filter((o) => o.transactiontype === "SELL" && o.status === "complete")).toHaveLength(1);
    invariants(c2);
    c2.kill();
  });

  it("killed after the square-off was sent (its fill missed) → restart: no second exit; the fill is booked from the book", async () => {
    const c1 = new Core();
    const id = await protectedPosition(c1);
    clock = ist("15:00");
    await c1.watchdog.tick();
    c1.kill();
    api.fill(squareOffs()[0]!.orderid, 2503); // executes while we are down
    clock = ist("15:02");
    const c2 = new Core();
    await c2.watchdog.tick();
    expect(squareOffs()).toHaveLength(1);
    expect(row(c2.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(row(c2.db, id).pnl).toBeCloseTo(30, 6);
    invariants(c2);
    c2.kill();
  });
});

describe("futures square-off (expiry day) — MockBroker", () => {
  function futRow(db: Database, product: "MIS" | "NRML", expiry: string): number {
    const id = Number(
      db.query(
        `INSERT INTO positions (symbol, qty, entry_price, sl_price, target_price, product, status, opened_at, mode, side, sl_pct, target_pct,
           inst_kind, inst_underlying, inst_exchange, inst_token, inst_tradingsymbol, inst_expiry, inst_lot_size, inst_tick_size, entry_qty)
         VALUES ('NIFTY29DEC26FUT', 65, 25000, 24750, 25500, ?, 'open', ?, 'live', 'LONG', 1, 2, 'FUT', 'NIFTY', 'NFO', '58875', 'NIFTY29DEC26FUT', ?, 65, 0.1, 65)`,
      ).run(product, new Date(ist("10:00", expiry)).toISOString(), expiry).lastInsertRowid,
    );
    return id;
  }

  it("MIS futures square off at futSquareOffTime (15:10), not at the equity 15:00; NRML in the expiring contract is NOT flattened but pages P1", async () => {
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    const broker = new MockBroker();
    broker.setLtp("NIFTY29DEC26FUT", 25000);
    // F3 — a futures exit is priced off its CONTRACT's feed label ("NFO:<token>"), never the entry fill.
    broker.setLtp("NFO:58875", 25000);
    const mgr = new OrderManager(broker, db, () => new Date(clock));
    broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    const alerts: SupervisorAlert[] = [];
    const w = new SquareOffWatchdog({ db, orderManager: mgr, now: () => new Date(clock), calendar: CAL, lanes: ["live"], liveReady: () => true, alert: (a) => alerts.push(a) });
    const mis = futRow(db, "MIS", "2026-12-29");
    const nrml = futRow(db, "NRML", "2026-12-29");
    clock = ist("15:05", "2026-12-29");
    await w.tick();
    expect(broker.getOrders()).toHaveLength(0);
    clock = ist("15:10", "2026-12-29");
    await w.tick();
    const q = broker.getOrders().filter((o) => o.ordertag && parseOrdertag(o.ordertag)?.role === "Q");
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ symbol: "NIFTY29DEC26FUT", qty: 65, side: "SELL" });
    expect(checkMockExitQty(db, broker)).toEqual([]); // I7 — the square-off cannot oversell
    expect(alerts.map((a) => a.code)).toContain("expiry_contract_open");
    expect(alerts.find((a) => a.code === "expiry_contract_open")!.payload.positionId).toBe(nrml);
    await broker.markFilled(q[0]!.id, 25010);
    expect(row(db, mis)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(row(db, nrml).status).toBe("open");
    db.close();
  });
});

describe("paper square-off — same watchdog, same times (R25: never a stop-loss booking)", () => {
  class TickBus {
    private hs: TickHandler[] = [];
    private px = new Map<string, number>();
    getLtp(s: string): number {
      const p = this.px.get(s);
      if (p === undefined) throw new Error("no ltp");
      return p;
    }
    onTick(h: TickHandler): () => void {
      this.hs.push(h);
      return () => void 0;
    }
    async tick(s: string, p: number): Promise<void> {
      this.px.set(s, p);
      for (const h of this.hs) await h(s, p);
    }
  }

  function paperCore() {
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    dayStateRepo.ensureToday(db, TODAY);
    const bus = new TickBus();
    const paper = new PaperBroker({ db, ltpSource: bus, slippageTicksFor: () => 1, tickSizeFor: () => 0.05, now: () => new Date(clock) });
    const mgr = new OrderManager(paper, db, () => new Date(clock));
    paper.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    const alerts: SupervisorAlert[] = [];
    const w = new SquareOffWatchdog({ db, orderManager: mgr, now: () => new Date(clock), calendar: CAL, lanes: ["paper"], alert: (a) => alerts.push(a) });
    return { db, bus, paper, mgr, w, alerts };
  }

  async function openPaper(p: ReturnType<typeof paperCore>, intent: OrderIntent): Promise<number> {
    // Equity order-type swap: a warm feed when the (now LIMIT) entry is placed → marketable → it fills
    // on the next tick at the market ± slippage, as the MARKET entry did.
    await p.bus.tick("RELIANCE", 2500);
    const { positionId } = await p.mgr.placeEntry({ ...intent, mode: "paper" });
    await p.bus.tick("RELIANCE", 2500);
    expect(positionsRepo.getById(p.db, positionId)!.status).toBe("open");
    return positionId;
  }

  it("paper MIS LONG at 15:00: legs cancelled (not force-filled), a marketable LIMIT square-off fills on the next tick, booked eod, no lockout", async () => {
    const p = paperCore();
    const id = await openPaper(p, LONG);
    clock = ist("15:00");
    await p.w.tick();
    const open = p.db.query<{ id: string; type: string; ordertag: string | null }, []>("SELECT id, type, ordertag FROM paper_orders WHERE status = 'open'").all();
    expect(open).toHaveLength(1);
    expect(parseOrdertag(open[0]!.ordertag!)?.role).toBe("Q");
    await p.bus.tick("RELIANCE", 2520);
    expect(row(p.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    expect(row(p.db, id).pnl).toBeCloseTo((2520 - 0.05 - (2500 + 0.05)) * 10, 6);
    expect(lockoutRepo.listSymbols(p.db, TODAY)).toEqual([]);
    expect(ordersRepo.listForPosition(p.db, id).filter((i) => i.role === "S" && i.filledQty > 0)).toHaveLength(0);
    p.paper.close();
    p.db.close();
  });

  it("paper MIS SHORT: bought back at the next tick, booked eod", async () => {
    const p = paperCore();
    const id = await openPaper(p, SHORT);
    clock = ist("15:00");
    await p.w.tick();
    await p.bus.tick("RELIANCE", 2480);
    expect(row(p.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    p.paper.close();
    p.db.close();
  });

  it("a paper MIS row left open overnight (process down from 14:58 to 09:20 next day) is squared off at once and flagged eod_late", async () => {
    const p = paperCore();
    const id = await openPaper(p, LONG);
    clock = ist("09:20", "2026-12-01");
    // Equity order-type swap: the square-off is a LIMIT priced off the LTP, so the drill first feeds the
    // new day's price (as the warm feed would at 09:20) — the limit is then marketable.
    await p.bus.tick("RELIANCE", 2490);
    await p.w.tick();
    expect(p.alerts.map((a) => a.code)).toContain("eod_late");
    await p.bus.tick("RELIANCE", 2490);
    expect(row(p.db, id)).toMatchObject({ status: "closed", exit_reason: "eod" });
    p.paper.close();
    p.db.close();
  });
});

// ── R3a + R3b merge (review-r3b M-1, L-1) ─────────────────────────────────────────────────────
describe("merge drills — the re-check is tri-state; the deadline is re-checked during a tick", () => {
  const stopsWorking = () => api.working().filter((o) => roleOf(o) === "S");
  const p1 = (db: Database, code: string) => db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM audit_log WHERE reason = ?").get(`alert:P1:${code}`)!.n;

  it("M-1 R-F: the Q is rejected AG8001, the re-mint lands, but the positions READ fails → the stop is re-armed at once (not 'not held')", async () => {
    const c = new Core(null, { awaitSessionUsable: async () => true });
    const id = await protectedPosition(c);
    const realPlace = c.angel.placeOrder.bind(c.angel);
    (c.angel as unknown as { placeOrder: typeof realPlace }).placeOrder = async (spec) => {
      if (spec.ordertag && parseOrdertag(spec.ordertag)?.role === "Q") throw new BrokerError("AG8001", "Invalid Token");
      return realPlace(spec);
    };
    (c.angel as unknown as { listOpenPositions: () => Promise<never> }).listOpenPositions = async () => {
      throw new Error("positions read timeout");
    };
    clock = ist("15:00");
    await c.watchdog.tick();
    expect(row(c.db, id).status).toBe("open");
    expect(stopsWorking()).toHaveLength(1);
    expect(positionsRepo.getById(c.db, id)!.slOrderId).not.toBeNull();
    expect(p1(c.db, "squareoff_not_held")).toBe(0);
    expect(p1(c.db, "squareoff_stop_rearmed")).toBe(1);
    delete (c.angel as unknown as { listOpenPositions?: unknown }).listOpenPositions;
    invariants(c);
    c.kill();
  });

  it("M-1 (proven-absent branch): an ambiguous Q proven absent + an unreadable re-check → re-armed, not 'not held'", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    const realPlace = c.angel.placeOrder.bind(c.angel);
    (c.angel as unknown as { placeOrder: typeof realPlace }).placeOrder = async (spec) => {
      if (spec.ordertag && parseOrdertag(spec.ordertag)?.role === "Q") throw new BrokerError("TIMEOUT", "timed out"); // never reached the mock
      return realPlace(spec);
    };
    // The tag lookup's read works (the Q is PROVEN absent); the re-send re-check's read, right
    // after it, fails.
    const realList = c.angel.listOpenPositions.bind(c.angel);
    let reads = 0;
    (c.angel as unknown as { listOpenPositions: typeof realList }).listOpenPositions = async (mode, opts) => {
      reads += 1;
      if (reads > 1) throw new Error("positions read timeout");
      return realList(mode, opts);
    };
    clock = ist("15:00");
    await c.watchdog.tick();
    expect(stopsWorking()).toHaveLength(1);
    expect(p1(c.db, "squareoff_not_held")).toBe(0);
    expect(p1(c.db, "flatten_recheck_unreadable")).toBe(1);
    expect(row(c.db, id).status).toBe("open");
    delete (c.angel as unknown as { listOpenPositions?: unknown }).listOpenPositions;
    invariants(c);
    c.kill();
  });

  it("M-1 control: a POSITIVE not-held read still refuses the re-send (ResendRefusedError → squareoff_not_held, no stop re-armed)", async () => {
    const c = new Core(null, { awaitSessionUsable: async () => true });
    const id = await protectedPosition(c);
    const realPlace = c.angel.placeOrder.bind(c.angel);
    (c.angel as unknown as { placeOrder: typeof realPlace }).placeOrder = async (spec) => {
      if (spec.ordertag && parseOrdertag(spec.ordertag)?.role === "Q") throw new BrokerError("AG8001", "Invalid Token");
      return realPlace(spec);
    };
    (c.angel as unknown as { listOpenPositions: () => Promise<unknown[]> }).listOpenPositions = async () => []; // flat at the broker
    clock = ist("15:00");
    await c.watchdog.tick();
    expect(p1(c.db, "squareoff_not_held")).toBe(1);
    expect(p1(c.db, "squareoff_stop_rearmed")).toBe(0);
    void id;
    c.kill();
  });

  it("L-1: liveReady takes us past Angel's 15:10 deadline → the MISSED branch (no exit of ours, the stop kept), P1 squareoff_missed", async () => {
    const c = new Core(null, {
      liveReady: async () => {
        clock = ist("15:09") + 20_000; // a re-mint wait that ran into the last minute before the deadline
        return true;
      },
    });
    const id = await protectedPosition(c);
    clock = ist("15:08");
    await c.watchdog.tick();
    expect(squareOffs()).toHaveLength(0);
    expect(stopsWorking()).toHaveLength(1);
    expect(c.codes()).toContain("P1:squareoff_missed");
    expect(row(c.db, id).status).toBe("open");
    invariants(c);
    c.kill();
  });

  it("L-1: the first position's round runs past the deadline → the NEXT position takes the missed branch (its stop kept)", async () => {
    const c = new Core();
    const a = await protectedPosition(c);
    const b = await protectedPosition(c, { ...LONG, symbol: "TCS" });
    const realPlace = c.angel.placeOrder.bind(c.angel);
    (c.angel as unknown as { placeOrder: typeof realPlace }).placeOrder = async (spec) => {
      const r = await realPlace(spec);
      if (spec.ordertag && parseOrdertag(spec.ordertag)?.role === "Q") clock = ist("15:09") + 10_000; // slow cancels / confirms
      return r;
    };
    clock = ist("15:08");
    await c.watchdog.tick();
    expect(squareOffs().map((o) => o.symbolname)).toEqual(["RELIANCE"]);
    expect(positionsRepo.getById(c.db, b)!.slOrderId).not.toBeNull();
    expect(api.working().filter((o) => roleOf(o) === "S" && o.symbolname === "TCS")).toHaveLength(1);
    expect(c.codes()).toContain("P1:squareoff_missed");
    void a;
    c.kill();
  });

  it("L-1 / N1: the M1 re-place wait is capped at the deadline minus 30 s", async () => {
    const waits: number[] = [];
    const c = new Core(null, {
      deadlineMarginMs: 10_000, // a small margin, so a round may start 25 s before the deadline
      awaitSessionUsable: async (ms) => {
        waits.push(ms);
        return false;
      },
    });
    await protectedPosition(c);
    const realPlace = c.angel.placeOrder.bind(c.angel);
    (c.angel as unknown as { placeOrder: typeof realPlace }).placeOrder = async (spec) => {
      if (spec.ordertag && parseOrdertag(spec.ordertag)?.role === "Q") throw new BrokerError("AG8001", "Invalid Token");
      return realPlace(spec);
    };
    clock = ist("15:09") + 25_000; // 35 s before 15:10 → at most 5 s of waiting (to 15:09:30)
    await c.watchdog.tick();
    expect(waits.length).toBe(1);
    expect(waits[0]!).toBeLessThanOrEqual(5_000);
    expect(stopsWorking()).toHaveLength(1); // the failed round re-armed the stop
    c.kill();
  });

  it("N1: no new round within SQUAREOFF_DEADLINE_MARGIN_S (60 s) of the deadline — 15:09:01 → missed (stop kept); 15:09:00 still squares off", async () => {
    const c = new Core();
    const id = await protectedPosition(c);
    clock = ist("15:09") + 1_000;
    await c.watchdog.tick();
    expect(squareOffs()).toHaveLength(0);
    expect(stopsWorking()).toHaveLength(1);
    expect(c.codes()).toContain("P1:squareoff_missed");
    expect(row(c.db, id).status).toBe("open");
    c.kill();
  });

  it("N1: exactly 60 s before the deadline a round still starts (seconds, not whole minutes)", async () => {
    const c = new Core();
    await protectedPosition(c);
    clock = ist("15:09");
    await c.watchdog.tick();
    expect(squareOffs()).toHaveLength(1);
    c.kill();
  });

  it("N1: liveReady is told how long it may wait — up to the deadline minus 30 s", async () => {
    const asked: (number | undefined)[] = [];
    const c = new Core(null, {
      liveReady: (maxWaitMs) => {
        asked.push(maxWaitMs);
        return true;
      },
    });
    await protectedPosition(c);
    clock = ist("15:05");
    await c.watchdog.tick();
    expect(asked).toEqual([270_000]); // 15:05:00 → 15:09:30
    c.kill();
  });
});

describe("N2 — never an order into SmartAPI's 15:15–15:20 block (futures)", () => {
  function futRow(db: Database): number {
    return Number(
      db.query(
        `INSERT INTO positions (symbol, qty, entry_price, sl_price, target_price, product, status, opened_at, mode, side, sl_pct, target_pct,
           inst_kind, inst_underlying, inst_exchange, inst_token, inst_tradingsymbol, inst_expiry, inst_lot_size, inst_tick_size, entry_qty)
         VALUES ('NIFTY29DEC26FUT', 65, 25000, 24750, 25500, 'MIS', 'open', ?, 'live', 'LONG', 1, 2, 'FUT', 'NIFTY', 'NFO', '58875', 'NIFTY29DEC26FUT', '2026-12-29', 65, 0.1, 65)`,
      ).run(new Date(ist("10:00")).toISOString()).lastInsertRowid,
    );
  }
  function setup() {
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    const broker = new MockBroker();
    broker.setLtp("NIFTY29DEC26FUT", 25000);
    const mgr = new OrderManager(broker, db, () => new Date(clock));
    broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    const alerts: SupervisorAlert[] = [];
    const w = new SquareOffWatchdog({ db, orderManager: mgr, now: () => new Date(clock), calendar: CAL, lanes: ["live"], liveReady: () => true, alert: (a) => alerts.push(a) });
    return { db, broker, w, alerts };
  }

  it("a FUT row missed at/after 15:15 gets NO stop order (it would be rejected): left to Angel's 15:20 RMS, ONE P1 squareoff_missed", async () => {
    const { db, broker, w, alerts } = setup();
    const id = futRow(db); // open, no stop (e.g. the round cancelled it)
    clock = ist("15:16");
    await w.tick();
    await w.tick();
    expect(broker.getOrders()).toHaveLength(0);
    expect(alerts.filter((a) => a.code === "squareoff_missed")).toHaveLength(1);
    expect(alerts.filter((a) => a.level === "P1").map((a) => a.code)).toEqual(["squareoff_missed"]);
    expect(row(db, id).status).toBe("open");
    db.close();
  });

  it("control: a FUT row missed BEFORE 15:15 (inside the margin) still gets its stop back", async () => {
    const { db, broker, w } = setup();
    futRow(db);
    clock = ist("15:14") + 30_000;
    await w.tick();
    expect(broker.getOrders().filter((o) => o.type === "STOP_LOSS")).toHaveLength(1);
    db.close();
  });
});
