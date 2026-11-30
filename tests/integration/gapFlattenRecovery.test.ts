// F3 review round 3 HIGH — a gapped-through stop's escalation must never strand the position.
// Written BEFORE the fix. Live lane: AngelBroker against the mock SmartAPI. Every "pass" is what the
// supervisor loop does each tick: the supervisor, then the exit watchdog. After EVERY pass the
// position must have a WORKING stop or a WORKING exit at the broker (never nothing).
//
//   F rejected by the exchange (after its ack): the F intent is settled from the book / the push, the
//     stop (and target) are re-armed at once, the gap state is reset (the re-armed SL-L is repriced and
//     escalated again), at most stopFlattenAttempts (3) flattens, a P1 each, then P1
//     stop_gap_flatten_exhausted with the stop left working.
//   A crash mid-escalation (legs cancelled, F not sent): after the restart either the supervisor
//     re-arms the stop (the watchdog then resumes the normal cycle on it) or the watchdog, finding
//     nothing working, sends the flatten itself.
//   F unresolved (a timed-out placement while the book is unreadable): it counts as working; once the
//     book is readable it is resolved, and its fill books the stop-loss.
//   LOW — an unpriceable flatten never cancels the legs (no cancel → re-arm → re-detect loop).

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { ExitWatchdog } from "../../src/execution/exitWatchdog.ts";
import { reconcile } from "../../src/execution/reconciler.ts";
import { OrderManager, SimulatedCrash, type OrderManagerOptions } from "../../src/execution/orderManager.ts";
import { CURRENT_ORDER_POLICY, type OrderTypePolicy } from "../../src/execution/orderPolicy.ts";
import type { SupervisorAlert } from "../../src/execution/supervisor.ts";
import { parseOrdertag } from "../../src/execution/ordertag.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { lockoutRepo, positionsRepo } from "../../src/store/repositories.ts";
import { MockSmartApi, type MockOrder } from "../helpers/mockSmartApi.ts";
import { buildFutCore, DATE, futAlert, ist, K, pushLive, restartMgr, type FutCore } from "../helpers/futCore.ts";
import { nfoResolver } from "../helpers/nfo.ts";

const CAL = new TradingCalendar();
let api: MockSmartApi;
let baseUrl: string;
beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());

let core: FutCore;
let alerts: SupervisorAlert[];
let wd: ExitWatchdog;
function boot(mgr: OrderManagerOptions = {}, fresh = true): void {
  if (fresh) core = buildFutCore(baseUrl, { mgr });
  else restartMgr(core, mgr);
  wd = new ExitWatchdog({ db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t), alert: (a) => alerts.push(a) });
}
beforeEach(() => {
  api.orders.length = 0;
  api.trades.length = 0;
  api.hits.length = 0;
  api.triggered.clear();
  api.bookDown = false;
  api.onPlaced(null);
  api.rejectPlaces(null);
  alerts = [];
  boot();
});

const roleOf = (o: MockOrder) => (o.ordertag ? parseOrdertag(o.ordertag) : null);
const roles = (id: number) => api.working().filter((o) => roleOf(o)?.seq === id).map((o) => roleOf(o)!.role).sort();
/** A working stop (S) or a working exit (F / Q) for position `id` at the broker. */
const covered = (id: number) => roles(id).some((r) => r === "S" || r === "F" || r === "Q");
const codes = () => alerts.map((a) => a.code);
const fOrders = (id: number) => api.orders.filter((o) => roleOf(o)?.seq === id && roleOf(o)?.role === "F");
const modifies = () => api.hits.filter((h) => h.path.endsWith("/modifyOrder"));
const at = (s: number) => ist("10:05") + s * 1000;

async function liveLong(): Promise<number> {
  const intent = futAlert({ lots: 1 });
  core.ticks.px.set(K, 25_700);
  const { positionId, entryOrderId } = await core.mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
  api.fill(entryOrderId, 25_700);
  await pushLive(core, api, entryOrderId);
  return positionId;
}
async function pass(s: number): Promise<void> {
  core.clock.t = at(s);
  try {
    await reconcile({ broker: core.angel, db: core.db, now: () => new Date(core.clock.t), orderManager: core.mgr, supervisor: { ordertagEchoVerified: true, alert: (a) => alerts.push(a), inTradingWindow: (n) => CAL.inMarketHours(n) } });
  } catch {
    /* an unreadable book fails the supervisor pass; the watchdog still runs (as in bootstrap) */
  }
  await wd.tick();
}

describe("round 3 HIGH — the exchange rejects the gap flatten", () => {
  it("every pass from 10:05 to 10:20 leaves a working stop or exit; 3 flattens at most, a P1 each, then exhausted with the stop working", async () => {
    const id = await liveLong();
    api.onPlaced(async (o) => {
      if (roleOf(o)?.role === "F") o.status = "rejected"; // accepted, then rejected (e.g. LPP)
    });
    core.ticks.px.set(K, 24_800); // past the 2% SL-L cap: each escalation goes straight to a flatten
    for (let s = 0; s <= 900; s += 5) {
      await pass(s);
      expect(covered(id)).toBe(true);
    }
    expect(fOrders(id)).toHaveLength(3);
    expect(codes().filter((c) => c === "stop_gap_flatten_failed")).toHaveLength(3);
    expect(codes().filter((c) => c === "stop_gap_flatten_exhausted")).toHaveLength(1);
    expect(roles(id)).toContain("S");
    expect(positionsRepo.getById(core.db, id)!.status).toBe("open");
  });

  it("with the REJECTED push delivered, the stop is back before the next pass", async () => {
    const id = await liveLong();
    let rejected: string | null = null;
    api.onPlaced(async (o) => {
      if (roleOf(o)?.role === "F") {
        o.status = "rejected";
        rejected = o.orderid;
      }
    });
    core.ticks.px.set(K, 24_800);
    await pass(0);
    await pass(6);
    expect(rejected).not.toBeNull();
    await pushLive(core, api, rejected!); // a REJECTED update for F is acted on, never ignored
    expect(covered(id)).toBe(true);
  });

  it("within the cap: after a rejected flatten the RE-ARMED SL-L is repriced again (the gap state is reset)", async () => {
    const id = await liveLong();
    api.onPlaced(async (o) => {
      if (roleOf(o)?.role === "F") o.status = "rejected";
    });
    core.ticks.px.set(K, 25_300);
    for (let s = 0; s <= 40; s += 5) {
      await pass(s);
      expect(covered(id)).toBe(true);
    }
    // 3 reprices of the first stop, the rejected flatten, then the re-armed stop is repriced.
    const reStop = positionsRepo.getById(core.db, id)!.slOrderId!;
    expect(modifies().some((h) => h.body.orderid === reStop)).toBe(true);
  });
});

describe("round 3 HIGH — a crash mid-escalation (legs cancelled, F not yet sent)", () => {
  async function crashMidEscalation(): Promise<number> {
    let armed = true;
    boot({ fault: (p) => { if (p === "gap.before_flatten" && armed) { armed = false; throw new SimulatedCrash(p); } } });
    const id = await liveLong();
    core.ticks.px.set(K, 24_800);
    await pass(0);
    core.clock.t = at(6);
    await expect(wd.tick()).rejects.toThrow(/gap.before_flatten/);
    expect(roles(id)).toEqual([]); // the process died naked — the restart must fix it
    boot({}, false);
    return id;
  }

  it("restart → the supervisor re-arms the stop; the watchdog resumes on it; covered at every pass and the stop-loss books", async () => {
    const id = await crashMidEscalation();
    for (let s = 7; s <= 40; s += 5) {
      await pass(s);
      expect(covered(id)).toBe(true);
    }
    const f = api.working().find((o) => roleOf(o)?.seq === id && roleOf(o)?.role === "F");
    expect(f).toBeDefined(); // escalated again on the re-armed stop
    api.fill(f!.orderid, 24_790);
    await pushLive(core, api, f!.orderid);
    expect(positionsRepo.getById(core.db, id)!.status).toBe("closed");
    expect(lockoutRepo.listSymbols(core.db, DATE)).toContain("NIFTY1!");
  });

  it("restart → the watchdog alone (before any supervisor pass) finds nothing working and sends the flatten", async () => {
    const id = await crashMidEscalation();
    core.clock.t = at(7);
    await wd.tick();
    expect(roles(id)).toEqual(["F"]);
  });
});

describe("round 3 HIGH — the gap flatten's outcome is unknown", () => {
  it("a timed-out F while the book is unreadable counts as working; once readable it is resolved and its fill books the stop-loss", async () => {
    const id = await liveLong();
    core.ticks.px.set(K, 24_800);
    api.onPlaced(async (o) => {
      if (roleOf(o)?.role === "F") api.bookDown = true;
    });
    await pass(0);
    api.faultNextPlace("slow", 1500); // > the 1 s protective timeout: an ambiguous outcome
    await pass(6);
    expect(covered(id)).toBe(true);
    await pass(11);
    expect(covered(id)).toBe(true);
    expect(roles(id).filter((r) => r === "S")).toHaveLength(0); // never a stop next to a possibly-live exit
    api.bookDown = false;
    api.onPlaced(null);
    for (let s = 16; s <= 31; s += 5) {
      await pass(s);
      expect(covered(id)).toBe(true);
    }
    expect(fOrders(id)).toHaveLength(1); // resolved, never a second flatten
    const f = fOrders(id)[0]!;
    api.fill(f.orderid, 24_790);
    await pushLive(core, api, f.orderid);
    expect(positionsRepo.getById(core.db, id)!.status).toBe("closed");
  });
});

describe("round 3 LOW — an unpriceable gap flatten never cancels the legs", () => {
  it("a policy that cannot price the exit: no cancel, one P1, the stop and target stay working", async () => {
    const noExit: OrderTypePolicy = { ...CURRENT_ORDER_POLICY, flatten: () => { throw new Error("no price"); } };
    core.unsubscribe?.();
    core.mgr = new OrderManager(core.broker, core.db, () => new Date(core.clock.t), noExit, undefined, {
      instruments: nfoResolver(),
      unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true },
      cancelConfirm: { sleep: async () => {}, delaysMs: [0, 0] },
    });
    core.unsubscribe = core.broker.onOrderUpdate((u) => core.mgr.handleOrderUpdate(u));
    wd = new ExitWatchdog({ db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t), alert: (a) => alerts.push(a) });
    const id = await liveLong();
    core.ticks.px.set(K, 24_800);
    for (let s = 0; s <= 30; s += 5) await pass(s);
    expect(api.hits.filter((h) => h.path.endsWith("/cancelOrder"))).toHaveLength(0);
    expect(roles(id)).toEqual(["S", "T"]);
    expect(codes().filter((c) => c === "stop_gap_unpriceable")).toHaveLength(1);
  });
});

describe("round 3 HIGH (a) — the supervisor alone sees a terminal flatten in its book", () => {
  it("F rejected AFTER the post-ack check, push missed: supervisor-only passes re-arm the stop (the predicate settles F from the book)", async () => {
    const id = await liveLong();
    core.ticks.px.set(K, 24_800);
    await pass(0);
    await pass(6); // escalates: F accepted and working
    const f = fOrders(id)[0]!;
    expect(f.status).toBe("open");
    f.status = "rejected"; // the exchange rejects it later; no push
    // Supervisor only (no watchdog). R1 defers a row changed within its 30 s grace (the escalation
    // touched it at 10:05:06), so it acts from 10:05:41 on.
    for (const sec of [11, 21, 31, 41]) {
      core.clock.t = at(sec);
      await reconcile({ broker: core.angel, db: core.db, now: () => new Date(core.clock.t), orderManager: core.mgr, supervisor: { ordertagEchoVerified: true, alert: (a) => alerts.push(a), inTradingWindow: (n) => CAL.inMarketHours(n) } });
    }
    expect(roles(id)).toContain("S");
  });
});
