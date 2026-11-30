// Wave 2 F4 B2 — the order manager for intraday futures (F2 review L3 / M4, R2 review). Written BEFORE the code.
//
//   L3  points-mode exits: levels from the persisted exit spec + the snapshot tick (never slPct /
//       targetPct), the same after a restart. The reserveEntry guard is gone.
//   R2  the pending FUT row stores the intent's capitalCharge (margin), riskAtStop and an entry
//       estimate, so F2's gates count it before the fill.
//   M4  a FUT stop-out locks the UNDERLYING too ("NIFTY"): every NIFTY config is locked out today.
//   Capital: a FUT position's capital is its capital_charge (margin), derived from the rows; the
//       legacy day_state notional counter is not touched by FUT fills / closes. Equity unchanged.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { dayStateRepo, lockoutRepo, positionsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { MockSmartApi } from "../helpers/mockSmartApi.ts";
import { checkInvariants } from "../helpers/invariants.ts";
import { reason, runFut } from "../helpers/futures.ts";
import { buildFutCore, DATE, K, pushLive, restartMgr, type FutCore } from "../helpers/futCore.ts";

let api: MockSmartApi;
let baseUrl: string;
beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());
let core: FutCore;
beforeEach(() => {
  api.orders.length = 0;
  api.trades.length = 0;
  api.hits.length = 0;
  core = buildFutCore(baseUrl);
});

/** A points-mode NIFTY1! intent: stop 100 points, target 200 points. */
function pointsIntent(over: { paper?: boolean; action?: "BUY" | "SELL" } = {}): OrderIntent {
  const d = runFut({
    signal: { action: over.action ?? "BUY" },
    config: { lots: 1, paperMode: over.paper ?? false, exitMode: "points", slPoints: 100, targetPoints: 200 },
    settings: { maxRiskPerTrade: 60_000, maxDailyLoss: 200_000, futLeverageCap: 5, futMarginBudget: 1_000_000 },
  });
  if (d.type !== "PLACE") throw new Error(reason(d));
  return d.order;
}
const rawRow = (id: number) =>
  core.db.query<{ risk_at_stop: number | null; entry_estimate: number | null; capital_charge: number | null; exit_mode: string | null; sl_points: number | null }, [number]>(
    "SELECT risk_at_stop, entry_estimate, capital_charge, exit_mode, sl_points FROM positions WHERE id = ?",
  ).get(id)!;

describe("L3 — points-mode exits", () => {
  it("live: stop = fill − 100, target = fill + 200 (snapped toward the fill), on the contract; the guard is gone", async () => {
    const intent = pointsIntent();
    expect(intent.exit).toEqual({ mode: "points", sl: 100, target: 200 });
    core.ticks.px.set(K, 25_700);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge!, entryEstimate: 25_700 });
    api.fill(entryOrderId, 25_702.05);
    await pushLive(core, api, entryOrderId);
    expect(positionsRepo.getById(core.db, positionId)).toMatchObject({ status: "open", slPrice: 25_602.1, targetPrice: 25_902 });
    expect(checkInvariants(core.db, api, DATE)).toEqual([]);
  });

  it("paper: the same rule (a SHORT: stop above, target below)", async () => {
    const intent = pointsIntent({ paper: true, action: "SELL" });
    core.ticks.px.set(K, 25_700);
    const { positionId } = await core.mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge!, entryEstimate: 25_700 });
    await core.ticks.emit(K, 25_700); // SELL LIMIT marketable → fills at 25,699.9
    expect(positionsRepo.getById(core.db, positionId)).toMatchObject({ status: "open", slPrice: 25_799.9, targetPrice: 25_499.9 });
  });

  it("the exit spec is persisted on the pending row: a restart before the fill derives the same levels", async () => {
    const intent = pointsIntent();
    core.ticks.px.set(K, 25_700);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge!, entryEstimate: 25_700 });
    expect(rawRow(positionId)).toMatchObject({ exit_mode: "points", sl_points: 100 });
    restartMgr(core);
    api.fill(entryOrderId, 25_702.05);
    await pushLive(core, api, entryOrderId);
    expect(positionsRepo.getById(core.db, positionId)).toMatchObject({ slPrice: 25_602.1, targetPrice: 25_902 });
  });
});

describe("R2 — the pending FUT row carries its margin, risk at stop and entry estimate", () => {
  it("capital_charge = the intent's margin, risk_at_stop = the intent's, entry_estimate = the gauntlet's LTP", async () => {
    const intent = pointsIntent();
    core.ticks.px.set(K, 25_700);
    const { positionId } = core.mgr.reserveEntry(intent, { entryEstimate: 25_700 });
    expect(rawRow(positionId)).toMatchObject({ capital_charge: intent.capitalCharge, risk_at_stop: intent.riskAtStop, entry_estimate: 25_700 });
    expect(positionsRepo.getActive(core.db)[0]).toMatchObject({ entryPrice: 25_700, riskAtStop: intent.riskAtStop, capitalCharge: intent.capitalCharge });
  });
});

describe("M4 — a FUT stop-out locks the underlying", () => {
  it("live: the stop fills → day_lockout has NIFTY1! AND NIFTY; a NIFTY (spot-chart) config is then stopped_out_today", async () => {
    const intent = pointsIntent();
    core.ticks.px.set(K, 25_700);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge!, entryEstimate: 25_700 });
    api.fill(entryOrderId, 25_702.05);
    await pushLive(core, api, entryOrderId);
    const sl = positionsRepo.getById(core.db, positionId)!.slOrderId!;
    api.fill(sl, 25_600);
    await pushLive(core, api, sl);
    expect(lockoutRepo.listSymbols(core.db, DATE)).toEqual(["FUT:NIFTY", "NIFTY1!"]);
    const d = runFut({ config: { symbol: "NIFTY", bandRef: "spot" }, day: { stoppedOutToday: lockoutRepo.listSymbols(core.db, DATE) } });
    expect(reason(d)).toBe("stopped_out_today");
    expect(checkInvariants(core.db, api, DATE)).toEqual([]);
  });

  it("an equity stop-out still locks only its symbol", async () => {
    core.ticks.px.set("RELIANCE", 2500);
    const { positionId, entryOrderId } = await core.mgr.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });
    api.fill(entryOrderId, 2500);
    await pushLive(core, api, entryOrderId);
    const sl = positionsRepo.getById(core.db, positionId)!.slOrderId!;
    api.fill(sl, 2475);
    await pushLive(core, api, sl);
    expect(lockoutRepo.listSymbols(core.db, DATE)).toEqual(["RELIANCE"]);
  });
});

describe("capital — a futures position holds its margin, not a notional", () => {
  it("open: deployed (derived) = its capital_charge; day_state's notional counter untouched by the FUT fill and close", async () => {
    const intent = pointsIntent();
    core.ticks.px.set(K, 25_700);
    const { positionId, entryOrderId } = await core.mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge!, entryEstimate: 25_700 });
    expect(positionsRepo.deployedCapital(core.db, "live")).toBe(intent.capitalCharge!);
    api.fill(entryOrderId, 25_702.05);
    await pushLive(core, api, entryOrderId);
    expect(positionsRepo.deployedCapital(core.db, "live")).toBe(intent.capitalCharge!);
    expect(dayStateRepo.get(core.db, DATE)!.deployedCapital).toBe(0);
    const tg = positionsRepo.getById(core.db, positionId)!.targetOrderId!;
    api.fill(tg, 25_902);
    await pushLive(core, api, tg);
    expect(positionsRepo.deployedCapital(core.db, "live")).toBe(0);
    expect(dayStateRepo.get(core.db, DATE)!.deployedCapital).toBe(0);
    expect(dayStateRepo.get(core.db, DATE)!.realizedPnl).toBeCloseTo((25_902 - 25_702.05) * 65, 6);
    expect(checkInvariants(core.db, api, DATE)).toEqual([]);
  });
});
