// F3 review HIGH-2, HIGH-3, MEDIUM-6 — the exit watchdog (src/execution/exitWatchdog.ts), run on
// every supervisor tick. Written BEFORE the implementation. Both lanes: live = AngelBroker against
// the mock SmartAPI, paper = PaperBroker filled by ticks on NFO:58875.
//
//   HIGH-2 stop gap-through: the contract's LTP beyond an SL-L's trigger for ≥ stopGapThroughS (5 s)
//     while the stop is working and unfilled → MODIFY its limit to the quote ∓ the exit buffer (within
//     the 2% SL-L gap cap), at most stopRepriceAttempts (3) times; then cancel the target and the stop
//     (proven), a LIMIT flatten (role F), P1 stop_gapped_through; its fill books a STOP-LOSS (lockout).
//     A limit the 2% cap cannot reach escalates at once. Kind-agnostic: keyed on an SL-L stop (an SL-M
//     — the legacy equity policy — is never touched). No live modify in SmartAPI's 15:15–15:20 block.
//   HIGH-3 exit reprice: a working Q / F LIMIT that is no longer marketable for ≥ exitRepriceAfterS
//     (5 s) is modified to the fresh quote ∓ the exit buffer, at most exitRepriceAttempts (3) times,
//     then P1 exit_reprice_exhausted. LIVE: never within the square-off deadline margin (60 s) of the
//     deadline, nor in the 15:15–15:20 block.
//   MEDIUM-6 FUT entry TTL: a FUT LIMIT entry still working after futEntryTtlS (30 s) is cancelled
//     (proven): nothing filled → closed 'unfilled' (its reservation released); part-filled → the
//     filled lots are kept and protected, the remainder cancelled. Equity MARKET entries untouched.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { ExitWatchdog, DEFAULT_EXIT_WATCHDOG_SETTINGS } from "../../src/execution/exitWatchdog.ts";
import { buildOrderPolicy } from "../../src/execution/orderPolicy.ts";
import { SquareOffWatchdog } from "../../src/execution/squareOff.ts";
import { reconcile } from "../../src/execution/reconciler.ts";
import type { SupervisorAlert } from "../../src/execution/supervisor.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { lockoutRepo, paperOrdersRepo, positionsRepo } from "../../src/store/repositories.ts";
import { parseOrdertag } from "../../src/execution/ordertag.ts";
import { MockSmartApi, type MockOrder } from "../helpers/mockSmartApi.ts";
import { checkInvariants } from "../helpers/invariants.ts";
import { audits, buildFutCore, DATE, futAlert, ist, K, pushLive, type FutCore } from "../helpers/futCore.ts";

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
beforeEach(() => {
  api.orders.length = 0;
  api.trades.length = 0;
  api.hits.length = 0;
  api.triggered.clear();
  core = buildFutCore(baseUrl);
  alerts = [];
  wd = new ExitWatchdog({ db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t), alert: (a) => alerts.push(a) });
});

/** Rebuild the core with the legacy equity policy (market_slm) — the pre-swap behaviour, kept for rollback. */
function useLegacyEquity(): void {
  core = buildFutCore(baseUrl, { policy: buildOrderPolicy({ equityPolicy: () => "market_slm" }) });
  wd = new ExitWatchdog({ db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t), alert: (a) => alerts.push(a) });
}
const codes = () => alerts.map((a) => a.code);
const modifies = () => api.hits.filter((h) => h.path.endsWith("/modifyOrder"));
const row = (id: number) => {
  const r = core.db.query<{ status: string; exit_reason: string | null; pnl: number | null; qty: number }, [number]>("SELECT status, exit_reason, pnl, qty FROM positions WHERE id = ?").get(id)!;
  return { ...positionsRepo.getById(core.db, id)!, exitReason: r.exit_reason, pnl: r.pnl };
};
const roleOf = (o: MockOrder) => (o.ordertag ? parseOrdertag(o.ordertag)?.role : undefined);
const inv = () => checkInvariants(core.db, api, DATE);
const at = (hhmm: string, plusS = 0) => ist(hhmm) + plusS * 1000;

/** A live 1-lot NIFTY long filled at 25,700: SL-L trigger 25,443 / limit 25,315.7, target 26,214. */
async function liveLong(): Promise<{ id: number; sl: string; tg: string }> {
  const intent = futAlert({ lots: 1 });
  core.ticks.px.set(K, 25_700);
  const { positionId, entryOrderId } = await core.mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
  api.fill(entryOrderId, 25_700);
  await pushLive(core, api, entryOrderId);
  const p = positionsRepo.getById(core.db, positionId)!;
  return { id: positionId, sl: p.slOrderId!, tg: p.targetOrderId! };
}

describe("the defaults are the trader's decisions", () => {
  it("gap-through 5 s, 3 stop reprices, exit reprice after 5 s × 3, FUT + MCX + equity entry TTL 30 s, deadline margin 60 s", () => {
    // eqEntryTtlS: the equity LIMIT entry TTL added by the Dec 2026 equity order-type swap; mcxEntryTtlS: MCX M6.
    expect(DEFAULT_EXIT_WATCHDOG_SETTINGS).toEqual({ stopGapThroughS: 5, stopRepriceAttempts: 3, stopFlattenAttempts: 3, exitRepriceAfterS: 5, exitRepriceAttempts: 3, futEntryTtlS: 30, mcxEntryTtlS: 30, eqEntryTtlS: 30, deadlineMarginS: 60 });
  });
});

describe("HIGH-2 — stop gap-through (live)", () => {
  it("beyond the trigger for ≥ 5 s → the SL-L limit is modified to quote − 0.2% (trigger kept); its fill books a stop-loss", async () => {
    const { id, sl } = await liveLong();
    core.ticks.px.set(K, 25_300);
    core.clock.t = at("10:05");
    await wd.tick();
    core.clock.t = at("10:05", 3);
    await wd.tick();
    expect(modifies()).toHaveLength(0);
    core.clock.t = at("10:05", 6);
    await wd.tick();
    expect(modifies()).toHaveLength(1);
    expect(api.get(sl)).toMatchObject({ price: 25_249.4, triggerprice: 25_443, quantity: 65, status: "open" }); // 25,300 × 0.998
    expect(audits(core.db, "stop_repriced%")).toHaveLength(1);
    api.fill(sl, 25_250);
    await pushLive(core, api, sl);
    expect(row(id)).toMatchObject({ status: "closed", exitReason: "stop_loss" });
    expect(row(id).pnl!).toBeCloseTo((25_250 - 25_700) * 65, 6);
    expect(lockoutRepo.listSymbols(core.db, DATE)).toContain("NIFTY1!");
    expect(inv()).toEqual([]);
  });

  it("a price that recovers resets the clock: no action", async () => {
    await liveLong();
    core.ticks.px.set(K, 25_300);
    core.clock.t = at("10:05");
    await wd.tick();
    core.ticks.px.set(K, 25_500);
    core.clock.t = at("10:05", 3);
    await wd.tick();
    core.ticks.px.set(K, 25_300);
    core.clock.t = at("10:05", 6);
    await wd.tick();
    core.clock.t = at("10:05", 9);
    await wd.tick();
    expect(modifies()).toHaveLength(0);
  });

  it("3 reprices that do not fill → cancel target + stop (proven) → ONE LIMIT flatten (role F), P1 stop_gapped_through; the supervisor does not re-arm meanwhile; the fill books a stop-loss", async () => {
    const { id, sl, tg } = await liveLong();
    core.ticks.px.set(K, 25_300);
    for (const s of [0, 6, 12, 18, 24]) {
      core.clock.t = at("10:05", s);
      await wd.tick();
    }
    expect(modifies()).toHaveLength(3);
    expect(api.get(sl).status).toBe("cancelled");
    expect(api.get(tg).status).toBe("cancelled");
    const f = api.working();
    expect(f.map(roleOf)).toEqual(["F"]);
    expect(f[0]).toMatchObject({ ordertype: "LIMIT", transactiontype: "SELL", quantity: 65, price: 25_249.4, symboltoken: "58875" });
    expect(codes()).toEqual(["stop_gapped_through"]);
    await reconcile({ broker: core.angel, db: core.db, now: () => new Date(core.clock.t), orderManager: core.mgr, supervisor: { ordertagEchoVerified: true, alert: (a) => alerts.push(a), inTradingWindow: (n) => CAL.inMarketHours(n) } });
    expect(api.working().map(roleOf)).toEqual(["F"]); // no stop re-armed next to the flatten
    api.fill(f[0]!.orderid, 25_290);
    await pushLive(core, api, f[0]!.orderid);
    expect(row(id)).toMatchObject({ status: "closed", exitReason: "stop_loss" });
    expect(row(id).pnl!).toBeCloseTo((25_290 - 25_700) * 65, 6);
    expect(lockoutRepo.listSymbols(core.db, DATE)).toContain("NIFTY1!");
    expect(inv()).toEqual([]);
  });

  it("a gap past the 2% SL-L cap cannot be repriced: escalates at once (no modify)", async () => {
    await liveLong();
    core.ticks.px.set(K, 24_800); // 24,800 × 0.998 = 24,750.4 is 2.7% below the 25,443 trigger
    core.clock.t = at("10:05");
    await wd.tick();
    core.clock.t = at("10:05", 6);
    await wd.tick();
    expect(modifies()).toHaveLength(0);
    expect(api.working().map(roleOf)).toEqual(["F"]);
    expect(api.working()[0]!.price).toBe(24_750.4);
    expect(codes()).toEqual(["stop_gapped_through"]);
  });

  it("no live modify inside SmartAPI's 15:15–15:20 block", async () => {
    await liveLong();
    core.ticks.px.set(K, 25_300);
    core.clock.t = at("15:16");
    await wd.tick();
    core.clock.t = at("15:16", 6);
    await wd.tick();
    expect(modifies()).toHaveLength(0);
    expect(api.working().map(roleOf).sort()).toEqual(["S", "T"]);
  });

  it("kind-agnostic: an equity SL-M stop (the legacy market_slm policy) is never touched", async () => {
    // Equity order-type swap: SL-M is no longer the default, so this pins the rollback policy explicitly
    // (an equity SL-L IS watched — tests/integration/eqOrderTypes.test.ts).
    useLegacyEquity();
    core.ticks.px.set("RELIANCE", 2500);
    const { positionId, entryOrderId } = await core.mgr.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });
    api.fill(entryOrderId, 2500);
    await pushLive(core, api, entryOrderId);
    expect(positionsRepo.getById(core.db, positionId)!.status).toBe("open");
    core.ticks.px.set("RELIANCE", 2400);
    for (const s of [0, 6, 12, 18, 24]) {
      core.clock.t = at("10:05", s);
      await wd.tick();
    }
    expect(modifies()).toHaveLength(0);
    expect(alerts).toEqual([]);
  });
});

describe("HIGH-2 / MEDIUM-5 — the paper gap-through is visible and repriced too", () => {
  it("a paper SL-L gapped through its limit is modified after 5 s and fills on the next tick, booked stop-loss", async () => {
    const intent = futAlert({ paper: true, lots: 1 });
    core.ticks.px.set(K, 25_700);
    const { positionId } = await core.mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    await core.ticks.emit(K, 25_700);
    core.clock.t = at("10:05");
    await core.ticks.emit(K, 25_300); // triggered, below the 25,315.8 limit: no fill
    expect(row(positionId).status).toBe("open");
    await wd.tick();
    core.clock.t = at("10:05", 6);
    await wd.tick();
    const s = paperOrdersRepo.getById(core.db, positionsRepo.getById(core.db, positionId)!.slOrderId!)!;
    expect(s).toMatchObject({ limitPrice: 25_249.4, triggerPrice: 25_443.1 });
    await core.ticks.emit(K, 25_300);
    expect(row(positionId)).toMatchObject({ status: "closed", exitReason: "stop_loss" });
    expect(row(positionId).pnl!).toBeCloseTo((25_299.9 - 25_700.1) * 65, 6);
  });
});

describe("HIGH-3 — a working square-off / flatten LIMIT is repriced", () => {
  const square = () =>
    new SquareOffWatchdog({ db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t), calendar: CAL, liveReady: () => true, alert: (a) => alerts.push(a) });

  it("paper: the Q LIMIT left behind by a falling market is repriced after 5 s and fills, booked eod", async () => {
    const intent = futAlert({ paper: true, lots: 1 });
    core.ticks.px.set(K, 25_700);
    const { positionId } = await core.mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    await core.ticks.emit(K, 25_700);
    core.clock.t = at("15:10");
    core.ticks.px.set(K, 25_750);
    await square().tick();
    await core.ticks.emit(K, 25_600); // below the 25,698.5 limit: not filled
    core.clock.t = at("15:10", 3);
    await wd.tick();
    expect(paperOrdersRepo.listOpen(core.db)[0]!.limitPrice).toBe(25_698.5);
    core.clock.t = at("15:10", 6);
    await wd.tick();
    expect(paperOrdersRepo.listOpen(core.db)[0]!.limitPrice).toBe(25_548.8);
    await core.ticks.emit(K, 25_600);
    expect(row(positionId)).toMatchObject({ status: "closed", exitReason: "eod" });
    expect(row(positionId).pnl!).toBeCloseTo((25_599.9 - 25_700.1) * 65, 6);
  });

  it("live: at most 3 reprices, then ONE P1 exit_reprice_exhausted", async () => {
    await liveLong();
    core.clock.t = at("15:10");
    core.ticks.px.set(K, 25_750);
    await square().tick();
    const q = api.working()[0]!;
    expect(roleOf(q)).toBe("Q");
    const steps: [number, number][] = [[6, 25_600], [12, 25_500], [18, 25_400], [24, 25_300], [30, 25_200]];
    for (const [s, px] of steps) {
      core.ticks.px.set(K, px);
      core.clock.t = at("15:10", s);
      await wd.tick();
    }
    expect(modifies().map((h) => h.body.price)).toEqual(["25548.8", "25449", "25349.2"]);
    expect(codes().filter((c) => c === "exit_reprice_exhausted")).toHaveLength(1);
  });

  it("live: never within 60 s of the square-off deadline (15:15 → from 15:14:00)", async () => {
    await liveLong();
    core.clock.t = at("15:10");
    core.ticks.px.set(K, 25_750);
    await square().tick();
    core.ticks.px.set(K, 25_600);
    core.clock.t = at("15:14", 5);
    await wd.tick();
    expect(modifies()).toHaveLength(0);
  });
});

describe("MEDIUM-6 — the FUT LIMIT entry TTL", () => {
  it("paper: unfilled after 30 s → cancelled (proven), closed 'unfilled'; nothing before the TTL", async () => {
    const intent = futAlert({ paper: true, lots: 1 });
    core.ticks.px.set(K, 25_700);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    await core.ticks.emit(K, 25_800); // ran away above the 25,751.4 limit
    core.clock.t = at("10:00", 20);
    await wd.tick();
    expect(row(positionId).status).toBe("pending");
    core.clock.t = at("10:00", 31);
    await wd.tick();
    expect(paperOrdersRepo.getById(core.db, entryOrderId)!.status).toBe("cancelled");
    expect(row(positionId)).toMatchObject({ status: "closed", exitReason: "unfilled", pnl: null });
  });

  it("live part-fill: the filled lot is kept and protected; the remainder is cancelled; invariants hold", async () => {
    const intent = futAlert({ lots: 2 });
    core.ticks.px.set(K, 25_700);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    api.fill(entryOrderId, 25_700, 65);
    await pushLive(core, api, entryOrderId);
    expect(row(positionId)).toMatchObject({ status: "open", qty: 65 });
    core.clock.t = at("10:00", 31);
    await wd.tick();
    expect(api.get(entryOrderId).status).toBe("cancelled");
    const p = row(positionId);
    expect(p).toMatchObject({ status: "open", qty: 65 });
    expect(api.get(p.slOrderId!)).toMatchObject({ quantity: 65, status: "open" });
    expect(inv()).toEqual([]);
  });

  it("an equity MARKET entry (the legacy market_slm policy) is never expired", async () => {
    // Equity order-type swap: the default equity entry is a LIMIT, which IS expired (eqEntryTtlS —
    // tests/integration/eqOrderTypes.test.ts); this pins the rollback policy explicitly.
    useLegacyEquity();
    core.ticks.px.set("RELIANCE", 2500);
    const { positionId, entryOrderId } = await core.mgr.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });
    core.clock.t = at("10:01");
    await wd.tick();
    expect(api.get(entryOrderId).status).toBe("open");
    expect(row(positionId).status).toBe("pending");
  });
});
