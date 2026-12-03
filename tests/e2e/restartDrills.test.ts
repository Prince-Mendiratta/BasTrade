// Wave 2 R1b — restart / chaos drills K3–K12 (audit 05 §6), hermetic.
//
// The real AngelBroker + SmartApiRest + OrderManager + PositionSupervisor run against a stateful
// mock SmartAPI (tests/helpers/mockSmartApi.ts, an OS-picked port) and a FILE-backed SQLite in a
// temp dir. A "kill" is a SimulatedCrash at a named fault point (or simply abandoning the core):
// the in-memory state is gone, the DB file and the broker's state remain. A "restart" builds a
// fresh core on the same DB file and runs the boot supervisor pass. After every drill the §6
// invariants I1–I6 must hold (I3, the alert inbox, arrives with R2).

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { OrderManager, SimulatedCrash } from "../../src/execution/orderManager.ts";
import { reconcile } from "../../src/execution/reconciler.ts";
import { dayStateRepo, lockoutRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { OrderUpdate } from "../../src/broker/types.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { MockSmartApi, type MockOrder } from "../helpers/mockSmartApi.ts";
import { parseOrdertag } from "../../src/execution/ordertag.ts";
import { buildOrderPolicy, type OrderTypePolicy } from "../../src/execution/orderPolicy.ts";
import { checkInvariants } from "../helpers/invariants.ts";

const TODAY = "2026-11-30";
const T0 = Date.parse("2026-11-30T05:30:00.000Z"); // 11:00 IST
const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };
const RESOLVER = buildResolver([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" }]);

let api: MockSmartApi;
let baseUrl: string;
let dir: string;
let dbPath: string;
let clock: number;
/** Connections of "killed" cores — closed only after the drill. */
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
  constructor(faultAt: string | null = null, readonly echo = true, policy?: OrderTypePolicy) {
    this.db = openDb(dbPath);
    this.angel = new AngelBroker({
      rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", orderTimeoutMs: 150, readTimeoutMs: 2000, readMinIntervalMs: 0 }),
      resolver: RESOLVER,
      ltpSource: { getLtp: () => 2500 },
      db: this.db,
    });
    let fault = faultAt;
    this.mgr = new OrderManager(this.angel, this.db, () => new Date(clock), policy, undefined, {
      instruments: RESOLVER,
      // The drills run in the post-canary world: Angel's book is known to echo ordertag.
      unknownLookup: { sleep: async () => {}, ordertagEchoVerified: echo },
      fault: (p) => {
        if (p === fault) {
          fault = null;
          throw new SimulatedCrash(p);
        }
      },
    });
    this.angel.onOrderUpdate((u) => this.mgr.handleOrderUpdate(u));
  }
  /** The push feed delivering an order's current state. */
  push(o: MockOrder): Promise<void> {
    const u: OrderUpdate = { orderId: o.orderid, status: o.status === "complete" ? "FILLED" : "OPEN", filledQty: o.filled };
    if (o.avg > 0) u.avgPrice = o.avg;
    if (o.ordertag) u.ordertag = o.ordertag;
    return this.angel.emitOrderUpdate(u);
  }
  supervise() {
    return reconcile({
      broker: this.angel,
      db: this.db,
      now: () => new Date(clock),
      orderManager: this.mgr,
      supervisor: { ordertagEchoVerified: this.echo, alert: () => {} },
    });
  }
  /**
   * SIGKILL: no close, no checkpoint — the handle is simply abandoned (its WAL left as is) and the
   * next core opens a SECOND connection on the same file, which must recover from the WAL.
   */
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
  dir = mkdtempSync(join(tmpdir(), "bastrade-drill-"));
  dbPath = join(dir, "bastrade.db");
  clock = T0;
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

// Equity order-type swap — the drills select orders by their ROLE (the ordertag's role char), not
// their type: under the limit_sll default the entry, the target and every flatten are LIMITs and the
// stop is an SL-L (the legacy market_slm used MARKET / STOPLOSS_MARKET / LIMIT / MARKET).
const roleOf = (o: { ordertag?: string | undefined }) => (o.ordertag ? parseOrdertag(o.ordertag)?.role : undefined);
const byRole = (roles: string, side?: "BUY" | "SELL") =>
  api.orders.filter((o) => roles.includes(roleOf(o) ?? "?") && (side === undefined || o.transactiontype === side));
const open = (os: MockOrder[]) => os.filter((o) => o.status === "open");
const entries = () => byRole("E", "BUY");
const stops = () => byRole("S");
const workingStops = () => open(stops());
const workingTargets = () => open(byRole("T"));
const flattens = () => byRole("FQX", "SELL");
function invariants(core: Core): void {
  expect(checkInvariants(core.db, api, TODAY)).toEqual([]);
}

/** A protected position (entry filled + pushed), on a core that keeps running. */
async function protectedPosition(core: Core): Promise<number> {
  const { entryOrderId, positionId } = await core.mgr.placeEntry(INTENT);
  api.fill(entryOrderId, 2500);
  await core.push(api.get(entryOrderId));
  return positionId;
}

describe("restart drills K3–K12 (+ invariants I1, I2, I4–I6)", () => {
  it("K3 — killed after the entry intent commit, before placeOrder was sent → intent failed, nothing at the broker", async () => {
    const c1 = new Core("before_send.E");
    await expect(c1.mgr.placeEntry(INTENT)).rejects.toThrow(SimulatedCrash);
    c1.kill();
    clock += 60_000;
    clock += 60_000; // a restart takes time (and the supervisor skips rows touched just now)
    const c2 = new Core();
    await c2.supervise();
    expect(positionsRepo.getById(c2.db, 1)!.status).toBe("failed");
    expect(api.orders).toHaveLength(0);
    invariants(c2);
    c2.kill();
  });

  it("K3' — same, while ordertag echo is UNVERIFIED: nothing is sent and the entry is NOT failed blind", async () => {
    const c1 = new Core("before_send.E", false);
    await expect(c1.mgr.placeEntry(INTENT)).rejects.toThrow(SimulatedCrash);
    c1.kill();
    clock += 60_000;
    clock += 60_000;
    const c2 = new Core(null, false);
    await c2.supervise();
    expect(positionsRepo.getById(c2.db, 1)!.status).toBe("pending");
    expect(api.orders).toHaveLength(0);
    invariants(c2);
    c2.kill();
  });

  it("K4 — placeOrder accepted, then the connection drops → unknown → found by tag → adopted; the fill is protected", async () => {
    const c = new Core();
    api.faultNextPlace("drop");
    const { entryOrderId, positionId } = await c.mgr.placeEntry(INTENT);
    expect(entries()).toHaveLength(1);
    expect(entryOrderId).toBe(entries()[0]!.orderid);
    api.fill(entryOrderId, 2500);
    await c.push(api.get(entryOrderId));
    expect(positionsRepo.getById(c.db, positionId)!.status).toBe("open");
    invariants(c);
    c.kill();
  });

  it("K5 — placeOrder response delayed past the hard timeout → same as K4, no duplicate entry", async () => {
    const c = new Core();
    api.faultNextPlace("slow", 600);
    const { entryOrderId } = await c.mgr.placeEntry(INTENT);
    await Bun.sleep(700); // let the late response land (it must not create anything)
    expect(entries()).toHaveLength(1);
    api.fill(entryOrderId, 2500);
    await c.push(api.get(entryOrderId));
    expect(workingStops()).toHaveLength(1);
    expect(workingTargets()).toHaveLength(1); // R1a review: protection exists, not just "placed"
    invariants(c);
    c.kill();
  });

  it("K6 — the entry fills while the core is down → the boot supervisor places the stop and the target", async () => {
    const c1 = new Core();
    const { entryOrderId, positionId } = await c1.mgr.placeEntry(INTENT);
    c1.kill();
    api.fill(entryOrderId, 2500); // nobody is listening
    clock += 60_000; // a restart takes time (and the supervisor skips rows touched just now)
    const c2 = new Core();
    const report = await c2.supervise();
    expect(report.promoted).toBe(1);
    expect(positionsRepo.getById(c2.db, positionId)!.status).toBe("open");
    expect(workingStops()).toHaveLength(1);
    expect(workingTargets()).toHaveLength(1);
    invariants(c2);
    c2.kill();
  });

  it("K6 under the ROLLBACK policy (market_slm): MARKET entry fills while down → the boot supervisor places an SL-M + LIMIT target; I1–I8 hold", async () => {
    // Equity order-type swap (review) — e2e coverage of the rollback: the legacy order types still
    // survive a restart exactly as before.
    const legacy = buildOrderPolicy({ equityPolicy: () => "market_slm" });
    const c1 = new Core(null, true, legacy);
    const { entryOrderId, positionId } = await c1.mgr.placeEntry(INTENT);
    expect(api.get(entryOrderId).ordertype).toBe("MARKET");
    c1.kill();
    api.fill(entryOrderId, 2500);
    clock += 60_000;
    const c2 = new Core(null, true, legacy);
    const report = await c2.supervise();
    expect(report.promoted).toBe(1);
    expect(positionsRepo.getById(c2.db, positionId)).toMatchObject({ status: "open", orderPolicy: "market_slm" });
    expect(workingStops().map((o) => o.ordertype)).toEqual(["STOPLOSS_MARKET"]);
    expect(workingTargets().map((o) => o.ordertype)).toEqual(["LIMIT"]);
    invariants(c2);
    c2.kill();
  });

  it("K7 — the fill is pushed BEFORE the placeOrder response → matched by tag, protected within the call", async () => {
    const c = new Core();
    api.onPlaced(async (o) => {
      if (roleOf(o) !== "E") return;
      api.fill(o.orderid, 2500);
      await c.push(o);
    });
    const { positionId } = await c.mgr.placeEntry(INTENT);
    api.onPlaced(null);
    expect(positionsRepo.getById(c.db, positionId)!.status).toBe("open");
    expect(workingStops()).toHaveLength(1);
    invariants(c);
    c.kill();
  });

  it("K8 — killed after the stop was placed, before the target → boot adopts the stop by tag (exactly one), places the target", async () => {
    const c1 = new Core("fill.after_sl_ack");
    const { entryOrderId, positionId } = await c1.mgr.placeEntry(INTENT);
    api.fill(entryOrderId, 2500);
    await expect(c1.push(api.get(entryOrderId))).rejects.toThrow(SimulatedCrash);
    c1.kill();
    clock += 60_000; // a restart takes time (and the supervisor skips rows touched just now)
    const c2 = new Core();
    await c2.supervise();
    expect(stops()).toHaveLength(1);
    expect(workingTargets()).toHaveLength(1);
    expect(positionsRepo.getById(c2.db, positionId)!.status).toBe("open");
    invariants(c2);
    c2.kill();
  });

  it("K9 — killed after both legs, before the DB commit → both adopted, nothing duplicated", async () => {
    const c1 = new Core("fill.after_target_ack");
    const { entryOrderId } = await c1.mgr.placeEntry(INTENT);
    api.fill(entryOrderId, 2500);
    await expect(c1.push(api.get(entryOrderId))).rejects.toThrow(SimulatedCrash);
    c1.kill();
    clock += 60_000; // a restart takes time (and the supervisor skips rows touched just now)
    const c2 = new Core();
    await c2.supervise();
    expect(api.orders).toHaveLength(3);
    invariants(c2);
    c2.kill();
  });

  it("K10 — the stop fills while the core is down (target still working) → booked, target cancelled, lockout, P&L", async () => {
    const c1 = new Core();
    await protectedPosition(c1);
    c1.kill();
    api.fill(workingStops()[0]!.orderid, 2475);
    clock += 60_000; // a restart takes time (and the supervisor skips rows touched just now)
    const c2 = new Core();
    await c2.supervise();
    const row = c2.db.query<{ status: string; exit_reason: string; pnl: number }, []>("SELECT status, exit_reason, pnl FROM positions").get()!;
    expect(row).toEqual({ status: "closed", exit_reason: "stop_loss", pnl: -250 });
    expect(workingTargets()).toHaveLength(0);
    expect(lockoutRepo.listSymbols(c2.db, TODAY)).toEqual(["RELIANCE"]);
    invariants(c2);
    c2.kill();
  });

  it("K11 — killed after receiving the stop fill, before the sibling cancel → same as K10", async () => {
    const c1 = new Core("exit.after_fill");
    await protectedPosition(c1);
    const stop = workingStops()[0]!;
    api.fill(stop.orderid, 2475);
    await expect(c1.push(api.get(stop.orderid))).rejects.toThrow(SimulatedCrash);
    c1.kill();
    clock += 60_000; // a restart takes time (and the supervisor skips rows touched just now)
    const c2 = new Core();
    await c2.supervise();
    expect(c2.db.query<{ exit_reason: string }, []>("SELECT exit_reason FROM positions").get()!.exit_reason).toBe("stop_loss");
    expect(workingTargets()).toHaveLength(0);
    invariants(c2);
    c2.kill();
  });

  it("K12 — killed after the sibling cancel, before the DB close → booked from the order book, lockout present", async () => {
    const c1 = new Core("exit.after_cancel");
    await protectedPosition(c1);
    const stop = workingStops()[0]!;
    api.fill(stop.orderid, 2475);
    await expect(c1.push(api.get(stop.orderid))).rejects.toThrow(SimulatedCrash);
    expect(workingTargets()).toHaveLength(0); // the cancel went out before the "kill"
    c1.kill();
    clock += 60_000; // a restart takes time (and the supervisor skips rows touched just now)
    const c2 = new Core();
    await c2.supervise();
    expect(c2.db.query<{ exit_reason: string; pnl: number }, []>("SELECT exit_reason, pnl FROM positions").get()).toEqual({ exit_reason: "stop_loss", pnl: -250 });
    expect(lockoutRepo.listSymbols(c2.db, TODAY)).toEqual(["RELIANCE"]);
    invariants(c2);
    c2.kill();
  });

  it("a second boot pass after any drill changes nothing (idempotent convergence)", async () => {
    const c1 = new Core("fill.after_sl_ack");
    const { entryOrderId } = await c1.mgr.placeEntry(INTENT);
    api.fill(entryOrderId, 2500);
    await expect(c1.push(api.get(entryOrderId))).rejects.toThrow(SimulatedCrash);
    c1.kill();
    clock += 60_000; // a restart takes time (and the supervisor skips rows touched just now)
    const c2 = new Core();
    await c2.supervise();
    const before = api.orders.length;
    const r = await c2.supervise();
    expect(api.orders.length).toBe(before);
    expect(r.rearmed + r.promoted + r.booked + r.closed).toBe(0);
    invariants(c2);
    c2.kill();
  });

  it("partial exit drill — the target fills 4/10 while down; boot shrinks the stop to 6; RMS cancels it; re-armed for 6 (I7)", async () => {
    const c1 = new Core();
    await protectedPosition(c1);
    const tg = workingTargets()[0]!;
    api.fill(tg.orderid, 2550, 4);
    c1.kill();
    clock += 60_000;
    const c2 = new Core();
    await c2.supervise();
    expect(workingStops().map((o) => o.quantity)).toEqual([6]);
    invariants(c2);
    workingStops()[0]!.status = "cancelled"; // RMS / operator cancels it
    clock += 60_000;
    await c2.supervise();
    expect(workingStops().map((o) => o.quantity - o.filled)).toEqual([6]);
    expect(positionsRepo.getById(c2.db, 1)!.status).toBe("open");
    invariants(c2);
    c2.kill();
  });

  it("racing drill — a supervisor pass whose snapshot straddles a live entry fill never closes or strips the position", async () => {
    const c = new Core();
    const { entryOrderId } = await c.mgr.placeEntry(INTENT);
    const realHold = c.angel.listHoldings.bind(c.angel);
    c.angel.listHoldings = async (...a) => {
      api.fill(entryOrderId, 2500);
      await c.push(api.get(entryOrderId)); // handled live while the snapshot is being taken
      return realHold(...a);
    };
    await c.supervise(); // its net read preceded the fill
    c.angel.listHoldings = realHold;
    expect(positionsRepo.getById(c.db, 1)!.status).toBe("open");
    clock += 15_000;
    await c.supervise();
    clock += 60_000;
    await c.supervise();
    expect(positionsRepo.getById(c.db, 1)!.status).toBe("open");
    expect(workingStops()).toHaveLength(1);
    expect(workingTargets()).toHaveLength(1);
    invariants(c);
    c.kill();
  });

  it("cancel-race drill — the target part-fills (3/10); shrinking the stop fails, its cancel fails once and the stop part-fills during the retry → recorded, a correctly sized stop, I7", async () => {
    const c = new Core();
    await protectedPosition(c);
    const tg = workingTargets()[0]!;
    const st = workingStops()[0]!;
    // The modify of the stop is rejected (the mock's modifyOrder rejects a wrong variety? no: force it).
    const realModify = c.angel.modifyOrder.bind(c.angel);
    c.angel.modifyOrder = async () => {
      throw new (await import("../../src/broker/smartApiRest.ts")).BrokerError("AB4011", "modify rejected");
    };
    api.failNextCancels(1);
    api.onCancel((o) => {
      if (o.orderid === st.orderid) api.fill(st.orderid, 2475, 2); // the stop part-fills during the race
    });
    api.fill(tg.orderid, 2550, 3);
    await c.push(api.get(tg.orderid));
    c.angel.modifyOrder = realModify;
    api.onCancel(null);
    const held = 10 - 3 - 2;
    expect(workingStops().map((o) => o.quantity - o.filled)).toEqual([held]);
    invariants(c);
    c.kill();
  });

  it("partial-entry drill — 4/10 fill, the stop is rejected → the entry is cancelled and 4 flattened; the rest fills anyway → flattened too", async () => {
    const c = new Core();
    const { entryOrderId, positionId } = await c.mgr.placeEntry(INTENT);
    api.rejectPlaces((b) => roleOf({ ordertag: typeof b.ordertag === "string" ? b.ordertag : undefined }) === "S");
    api.failNextCancels(2); // the entry cancel (and its retry) lose the race
    api.fill(entryOrderId, 2500, 4);
    await c.push(api.get(entryOrderId));
    api.rejectPlaces(null);
    expect(positionsRepo.getById(c.db, positionId)!.status).toBe("closed");
    api.fill(entryOrderId, 2500); // the remaining 6 fill after the flatten
    await c.push(api.get(entryOrderId));
    const qtys = flattens().map((o) => o.quantity).sort((a, b) => a - b);
    expect(qtys).toEqual([4, 6]);
    for (const f of flattens().filter((o) => o.status === "open")) api.fill(f.orderid, 2499); // the market exits execute
    expect([...api.net().values()].reduce((n, x) => n + x.qty, 0)).toBe(0); // flat
    invariants(c);
    c.kill();
  });
});
