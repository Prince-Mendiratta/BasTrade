// F2 (docs/runbooks/mcx-sim-report.md, mcx-m7-report.md §B.5) — no false square-off alarms after a
// restart. Written BEFORE the fix.
//
// The boot catch-up (index.ts: the boot supervisor pass, THEN the feeds) runs before the LTP feed's
// first tick, so a LIMIT flatten (futures; equity limit_sll) cannot be priced yet: today it pages P1
// squareoff_unpriced + P1 squareoff_failed, and the next round (15 s later) squares off normally.
//
// The fix: right after boot (the watchdog's first tick), a row whose exit has no price YET is left for
// a later tick quietly — at most 30 s, and never past the live deadline minus the margin. Still
// unpriced after that → exactly today's round and pages. A row that IS priceable (a warm price, or a
// MARKET flatten that needs none) is squared off at the boot tick, as today.
//
// LIVE lane: AngelBroker against the stateful mock SmartAPI (tests/helpers/futCore.ts), 1 Dec 2026.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { SquareOffWatchdog } from "../../src/execution/squareOff.ts";
import type { SupervisorAlert } from "../../src/execution/supervisor.ts";
import { buildOrderPolicy, type EquityOrderPolicyName } from "../../src/execution/orderPolicy.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { positionsRepo } from "../../src/store/repositories.ts";
import { parseOrdertag } from "../../src/execution/ordertag.ts";
import { MockSmartApi, type MockOrder } from "../helpers/mockSmartApi.ts";
import { audits, buildFutCore, futAlert, ist, K, pushLive, restartMgr, type FutCore } from "../helpers/futCore.ts";

// A calendar whose coverage is not running out (no calendar_coverage_low noise in the P1 lists).
const CAL = new TradingCalendar({ completeUntil: "2027-12-31" });
const S = "RELIANCE";

let api: MockSmartApi;
let baseUrl: string;
beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());

const sw: { name: EquityOrderPolicyName } = { name: "limit_sll" };
let core: FutCore;
let alerts: SupervisorAlert[];
beforeEach(() => {
  api.orders.length = 0;
  api.trades.length = 0;
  api.hits.length = 0;
  api.triggered.clear();
  sw.name = "limit_sll";
  core = buildFutCore(baseUrl, { policy: buildOrderPolicy({ equityPolicy: () => sw.name }) });
  alerts = [];
});

const at = (hhmm: string, plusS = 0) => ist(hhmm) + plusS * 1000;
const roleOf = (o: MockOrder) => (o.ordertag ? parseOrdertag(o.ordertag)?.role : undefined);
const squareOffs = () => api.orders.filter((o) => roleOf(o) === "Q");
/** Every P1 raised: the watchdog's (its alert sink) and the order manager's (audit rows). */
const p1s = () => [...alerts.filter((a) => a.level === "P1").map((a) => a.code), ...audits(core.db, "alert:P1:%")].sort();
const TODAYS_UNPRICED_P1S = ["alert:P1:squareoff_unpriced", "squareoff_failed"];

/** The process that just booted: a fresh OrderManager on the same DB, the feed cold, a fresh watchdog. */
function boot(opts: { bootPriceWaitMs?: number } = {}): SquareOffWatchdog {
  restartMgr(core);
  return new SquareOffWatchdog({
    db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t), calendar: CAL, lanes: ["live"], liveReady: () => true,
    alert: (a) => alerts.push(a), ...opts,
  });
}

/** A live 1-lot NIFTY MIS long filled at 25,700 at 10:00 (stop + target working). */
async function liveFutLong(): Promise<{ id: number; sl: string; tg: string }> {
  const intent = futAlert({ lots: 1 });
  core.ticks.px.set(K, 25_700);
  const { positionId, entryOrderId } = await core.mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
  api.fill(entryOrderId, 25_700);
  await pushLive(core, api, entryOrderId);
  const p = positionsRepo.getById(core.db, positionId)!;
  return { id: positionId, sl: p.slOrderId!, tg: p.targetOrderId! };
}

/** A live 10-share RELIANCE MIS long filled at 2,501 at 10:00 (stop + target working). */
async function liveEqLong(): Promise<{ id: number; sl: string; tg: string }> {
  core.ticks.px.set(S, 2500);
  const { positionId, entryOrderId } = await core.mgr.placeEntry({ symbol: S, side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });
  api.fill(entryOrderId, 2501);
  await pushLive(core, api, entryOrderId);
  const p = positionsRepo.getById(core.db, positionId)!;
  return { id: positionId, sl: p.slOrderId!, tg: p.targetOrderId! };
}

describe("F2 — a restart past the futures square-off time (15:10) with a live NIFTY MIS long open", () => {
  it("the first tick arrives 10 s after boot → no P1 at all; squared off on the next round (15 s), booked eod", async () => {
    const { id, sl, tg } = await liveFutLong();
    core.ticks.px.delete(K); // the restarted process has no price yet
    core.clock.t = at("15:12");
    const wd = boot();
    await wd.tick(); // the boot catch-up: no price yet → waits quietly
    expect(squareOffs()).toHaveLength(0);
    expect([api.get(sl).status, api.get(tg).status]).toEqual(["open", "open"]); // nothing cancelled
    expect(p1s()).toEqual([]);

    core.clock.t = at("15:12", 10);
    await core.ticks.emit(K, 25_650); // the feed's first tick
    core.clock.t = at("15:12", 15);
    await wd.tick(); // the next supervisor round
    const q = squareOffs();
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ ordertype: "LIMIT", transactiontype: "SELL", status: "open" });
    expect(p1s()).toEqual([]);

    api.fill(q[0]!.orderid, 25_650);
    await pushLive(core, api, q[0]!.orderid);
    const r = core.db.query<{ status: string; exit_reason: string | null }, [number]>("SELECT status, exit_reason FROM positions WHERE id = ?").get(id)!;
    expect(r).toEqual({ status: "closed", exit_reason: "eod" });
    expect(p1s()).toEqual([]);
  });

  it("no tick for 30 s → exactly today's P1s (squareoff_unpriced + squareoff_failed), once; nothing sent, the stop kept", async () => {
    const { id, sl } = await liveFutLong();
    core.ticks.px.delete(K);
    core.clock.t = at("15:12");
    const wd = boot();
    await wd.tick();
    core.clock.t = at("15:12", 15);
    await wd.tick();
    expect(p1s()).toEqual([]); // still within the 30 s
    core.clock.t = at("15:12", 30);
    await wd.tick();
    expect(p1s()).toEqual(TODAYS_UNPRICED_P1S);
    expect(squareOffs()).toHaveLength(0);
    expect(api.get(sl).status).toBe("open");
    expect(positionsRepo.getById(core.db, id)!.status).toBe("open");
  });

  it("today's behaviour, for comparison (the wait off): the boot round pages the same P1s at once", async () => {
    await liveFutLong();
    core.ticks.px.delete(K);
    core.clock.t = at("15:12");
    await boot({ bootPriceWaitMs: 0 }).tick();
    expect(p1s()).toEqual(TODAYS_UNPRICED_P1S);
  });

  it("the wait never runs past the deadline minus the margin: boot at 15:13:50 → it pages at 15:14:00 (15:15 − 60 s), 10 s after boot", async () => {
    await liveFutLong();
    core.ticks.px.delete(K);
    core.clock.t = at("15:13", 50);
    const wd = boot();
    await wd.tick();
    expect(p1s()).toEqual([]);
    core.clock.t = at("15:14");
    await wd.tick();
    expect(p1s()).toEqual(TODAYS_UNPRICED_P1S);
  });

  it("a price already there at boot → squared off at the boot tick, as today (no wait)", async () => {
    await liveFutLong();
    core.ticks.px.set(K, 25_650);
    core.clock.t = at("15:12");
    await boot().tick();
    expect(squareOffs()).toHaveLength(1);
    expect(p1s()).toEqual([]);
  });

  it("only right after boot: a watchdog running since 14:00 pages at once when the price is missing at 15:10", async () => {
    await liveFutLong();
    core.clock.t = at("14:00");
    const wd = boot();
    await wd.tick(); // nothing due yet
    core.ticks.px.delete(K);
    core.clock.t = at("15:10");
    await wd.tick();
    expect(p1s()).toEqual(TODAYS_UNPRICED_P1S);
  });
});

describe("F2 — NSE equity: the same rule, otherwise unchanged", () => {
  it("limit_sll, cold feed at a boot past 15:00 → no P1; the first tick 10 s later → squared off on the next round", async () => {
    await liveEqLong();
    core.ticks.px.delete(S);
    core.clock.t = at("15:02");
    const wd = boot();
    await wd.tick();
    expect(squareOffs()).toHaveLength(0);
    expect(p1s()).toEqual([]);
    core.clock.t = at("15:02", 10);
    await core.ticks.emit(S, 2490);
    core.clock.t = at("15:02", 15);
    await wd.tick();
    expect(squareOffs()).toHaveLength(1);
    expect(squareOffs()[0]).toMatchObject({ ordertype: "LIMIT", transactiontype: "SELL" });
    expect(p1s()).toEqual([]);
  });

  it("market_slm (a MARKET flatten needs no price): squared off at the boot tick even with a cold feed — no wait", async () => {
    sw.name = "market_slm";
    await liveEqLong();
    core.ticks.px.delete(S);
    core.clock.t = at("15:02");
    await boot().tick();
    expect(squareOffs()).toHaveLength(1);
    expect(squareOffs()[0]).toMatchObject({ ordertype: "MARKET", transactiontype: "SELL" });
    expect(p1s()).toEqual([]);
  });
});
