// Review (order-type swap) — the stop gap-through check runs on its OWN fast timer (default 2 s), not
// only on the 15 s supervisor loop: under SL-M a gapped stop exited at once; under SL-L the watchdog is
// what exits, so it must notice within seconds. Written BEFORE the code (TDD).
//
//   • tickStops() runs the stop step alone, both lanes. It reads the in-memory LTP; it calls REST only
//     when it acts (a reprice reads the book once, then modifies). A row mid-escalation ('flattening')
//     is left to the 15 s tick (settling it reads the book every pass — keep the fast timer cheap).
//   • the entry TTL and the exit reprice stay on the 15 s tick.
//   • startFastStops / stopFastStops / idleFastStops: no overlapping passes; stop is final; idle waits.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { DEFAULT_FAST_STOPS_MS, ExitWatchdog, fastStopsInterval } from "../../src/execution/exitWatchdog.ts";
import { buildOrderPolicy } from "../../src/execution/orderPolicy.ts";
import { positionsRepo } from "../../src/store/repositories.ts";
import { MockSmartApi } from "../helpers/mockSmartApi.ts";
import { buildFutCore, ist, pushLive, type FutCore } from "../helpers/futCore.ts";

let api: MockSmartApi;
let baseUrl: string;
beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());

const S = "RELIANCE";
let core: FutCore;
let wd: ExitWatchdog;
beforeEach(() => {
  api.orders.length = 0;
  api.trades.length = 0;
  api.hits.length = 0;
  api.triggered.clear();
  core = buildFutCore(baseUrl, { policy: buildOrderPolicy() });
  wd = new ExitWatchdog({ db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t), alert: () => {} });
});
const at = (hhmm: string, plusS = 0) => ist(hhmm) + plusS * 1000;
const modifies = () => api.hits.filter((h) => h.path.endsWith("/modifyOrder"));

async function openLong(): Promise<{ id: number; sl: string }> {
  core.ticks.px.set(S, 2500);
  const { positionId, entryOrderId } = await core.mgr.placeEntry({ symbol: S, side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });
  api.fill(entryOrderId, 2501);
  await pushLive(core, api, entryOrderId);
  return { id: positionId, sl: positionsRepo.getById(core.db, positionId)!.slOrderId! };
}

describe("tickStops — the stop gap-through step alone", () => {
  it("the default fast interval is 2 s", () => {
    expect(DEFAULT_FAST_STOPS_MS).toBe(2_000);
  });

  it("2 s passes: seen at the first, repriced once the gap is ≥ 5 s old (at 6 s), not at 4 s", async () => {
    const { sl } = await openLong();
    core.ticks.px.set(S, 2450);
    for (const s of [0, 2, 4]) {
      core.clock.t = at("10:05", s);
      await wd.tickStops();
    }
    expect(modifies()).toHaveLength(0);
    core.clock.t = at("10:05", 6);
    const rep = await wd.tickStops();
    expect(rep.stopsRepriced).toBe(1);
    expect(api.get(sl)).toMatchObject({ ordertype: "STOPLOSS_LIMIT", price: 2445.1 });
  });

  it("does NOT expire an entry past its TTL, nor reprice an exit (both stay on the 15 s tick)", async () => {
    core.ticks.px.set(S, 2500);
    const { positionId, entryOrderId } = await core.mgr.placeEntry({ symbol: S, side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });
    core.clock.t = at("10:01");
    await wd.tickStops();
    expect(api.get(entryOrderId).status).toBe("open");
    expect(positionsRepo.getById(core.db, positionId)!.status).toBe("pending");
    await wd.tick();
    expect(api.get(entryOrderId).status).toBe("cancelled");
  });

  it("skips a row mid-escalation ('flattening'): settling it reads the book every pass — the 15 s tick does that", async () => {
    const { id } = await openLong();
    core.db.query("UPDATE positions SET stop_gap_state = 'flattening' WHERE id = ?").run(id);
    api.hits.length = 0;
    core.ticks.px.set(S, 2450);
    core.clock.t = at("10:05");
    await wd.tickStops();
    expect(api.hits).toHaveLength(0); // no REST at all
  });

  it("a quiet book costs no REST call (it reads the in-memory LTP only)", async () => {
    await openLong();
    api.hits.length = 0;
    for (const s of [0, 2, 4, 6]) {
      core.clock.t = at("10:05", s);
      await wd.tickStops();
    }
    expect(api.hits).toHaveLength(0);
  });
});

describe("review nit — the fast pass backs off book reads that find nothing to do (2 s → 10 s → 30 s)", () => {
  const bookReads = () => api.hits.filter((h) => h.path.endsWith("/getOrderBook")).length;
  it("a stop past its trigger whose order is NOT working: read at 6 s, then 10 s later, then every 30 s — not every 2 s", async () => {
    const { sl } = await openLong();
    api.get(sl).status = "cancelled"; // gone at the broker (e.g. overnight); the DB still points at it
    core.ticks.px.set(S, 2450);
    api.hits.length = 0;
    const readsAt: number[] = [];
    for (let s = 0; s <= 80; s += 2) {
      core.clock.t = at("10:05", s);
      const before = bookReads();
      await wd.tickStops();
      if (bookReads() > before) readsAt.push(s);
    }
    expect(readsAt).toEqual([6, 16, 46, 76]);
    expect(modifies()).toHaveLength(0);
  });

  it("a NEW stop (re-armed: another order id) resets the backoff at once", async () => {
    const { id, sl } = await openLong();
    api.get(sl).status = "cancelled";
    core.ticks.px.set(S, 2450);
    for (const s of [0, 6, 8]) {
      core.clock.t = at("10:05", s);
      await wd.tickStops();
    }
    // The supervisor re-arms the stop: a working SL-L with a new id (the LTP is still past its trigger).
    await core.mgr.rearm(id, { stop: true, target: false });
    const sl2 = positionsRepo.getById(core.db, id)!.slOrderId!;
    expect(sl2).not.toBe(sl);
    api.triggered.add(sl2);
    api.hits.length = 0;
    core.clock.t = at("10:05", 10);
    await wd.tickStops(); // not skipped: the stop changed → acts on it (reads the book, then modifies)
    expect(modifies()).toHaveLength(1);
  });

  it("a kept stop whose limit cannot move (exhausted, nothing to modify) is backed off too", async () => {
    const { id } = await openLong();
    core.db.query("UPDATE positions SET stop_gap_flattens = 3 WHERE id = ?").run(id); // every flatten used up
    core.ticks.px.set(S, 2450);
    const readsAt: number[] = [];
    for (let s = 0; s <= 50; s += 2) {
      core.clock.t = at("10:05", s);
      const before = bookReads();
      await wd.tickStops();
      if (bookReads() > before) readsAt.push(s);
    }
    // 6 s: read + the kept stop's limit moved (a modify re-arms the gap clock); 12 s: read, nothing to
    // move → backed off: 22 s, then every 30 s.
    expect(readsAt).toEqual([6, 12, 22, 52].filter((x) => x <= 50));
    expect(modifies()).toHaveLength(1);
  });
});

describe("the fast pass cadence — 2 s in market hours only (skip-idle sims, nights and holidays stay cheap)", () => {
  const all = () => true;
  it("2 s on a trading day 09:00–15:35 IST; 5 min otherwise (the supervisor's own off-hours cadence)", () => {
    expect(fastStopsInterval(new Date(at("10:30")), all)).toBe(2_000);
    expect(fastStopsInterval(new Date(at("09:00")), all)).toBe(2_000);
    expect(fastStopsInterval(new Date(at("15:35")), all)).toBe(2_000);
    expect(fastStopsInterval(new Date(at("08:40")), all)).toBe(300_000);
    expect(fastStopsInterval(new Date(at("15:40")), all)).toBe(300_000);
    expect(fastStopsInterval(new Date(at("10:30")), () => false)).toBe(300_000); // a holiday
  });
  it("startFastStops takes an interval FUNCTION: an off-hours interval runs no pass meanwhile", async () => {
    let calls = 0;
    wd.tickStops = async () => {
      calls += 1;
      return { entriesExpired: 0, stopsRepriced: 0, stopsFlattened: 0, exitsRepriced: 0 };
    };
    wd.startFastStops(() => 60_000);
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(0);
    wd.stopFastStops();
    await wd.idleFastStops();
  });
});

describe("the fast timer", () => {
  it("runs tickStops on its interval; never overlaps; stop is final; idle waits for a pass in flight", async () => {
    let calls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const orig = wd.tickStops.bind(wd);
    wd.tickStops = async () => {
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25)); // slower than the interval
      inFlight -= 1;
      return orig();
    };
    wd.startFastStops(5);
    wd.startFastStops(5); // idempotent
    await new Promise((r) => setTimeout(r, 120));
    wd.stopFastStops();
    await wd.idleFastStops();
    const after = calls;
    expect(after).toBeGreaterThan(1);
    expect(maxInFlight).toBe(1);
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(after);
    wd.startFastStops(5); // stopped for good (a drain): never restarted
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(after);
  });

  it("a pass that throws is contained (P1 exit_watchdog_error via the alert sink), and the timer keeps going", async () => {
    const alerts: string[] = [];
    wd = new ExitWatchdog({ db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t), alert: (a) => alerts.push(a.code) });
    let calls = 0;
    wd.tickStops = async () => {
      calls += 1;
      throw new Error("boom");
    };
    wd.startFastStops(5);
    await new Promise((r) => setTimeout(r, 40));
    wd.stopFastStops();
    await wd.idleFastStops();
    expect(calls).toBeGreaterThan(1);
    expect(alerts).toContain("exit_watchdog_error");
  });
});
