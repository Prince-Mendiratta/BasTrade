// F3 review MEDIUM-4 + LOW-7. Written BEFORE the fix.
//
//   MEDIUM-4 — a futures flatten / square-off is never priced off the ENTRY fill (it can be hours
//   old). Fresh LTP first; on a stale feed the LAST LTP regardless of age (Broker.getLastLtp, the
//   warm feed's cache) with a P1 `flatten_priced_stale`; neither → no price, no order (the existing
//   failure path keeps the stop). The futures policy itself never falls back to refPrice.
//   LOW-7 — the freeze quantity never blocks an EXIT locally: an exit above freeze_qty − 1 goes out
//   as-is (live and paper) with a P1 `exit_above_freeze`; entries are still refused.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { CURRENT_ORDER_POLICY } from "../../src/execution/orderPolicy.ts";
import { SquareOffWatchdog } from "../../src/execution/squareOff.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { LtpFeed } from "../../src/broker/feed.ts";
import { paperOrdersRepo, positionsRepo } from "../../src/store/repositories.ts";
import { MockSmartApi } from "../helpers/mockSmartApi.ts";
import { MockAngelWs, waitFor } from "../helpers/mockAngelWs.ts";
import { audits, buildFutCore, futAlert, ist, K, type FutCore } from "../helpers/futCore.ts";
import { NIFTY_DEC, refOf } from "../helpers/nfo.ts";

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

const fut = { symbol: "NIFTY1!", qty: 65, product: "MIS" as const, kind: "FUT" as const };

describe("MEDIUM-4 — the futures policy never prices a flatten off refPrice", () => {
  it("a throwing quote with a refPrice → throws (no price), never the entry fill", () => {
    expect(() =>
      CURRENT_ORDER_POLICY.flatten({ ...fut, positionSide: "LONG", refPrice: 25_700, quote: () => { throw new Error("stale"); } }),
    ).toThrow(/no price/);
  });
});

describe("MEDIUM-4 — the order manager prices a FUT square-off off the last LTP on a stale feed", () => {
  async function openPaperLong(): Promise<number> {
    const intent = futAlert({ paper: true, lots: 1 });
    core.ticks.px.set(K, 25_700);
    const { positionId } = await core.mgr.placeEntry(intent, { capitalCharge: intent.capitalCharge! });
    await core.ticks.emit(K, 25_700);
    return positionId;
  }
  const watchdog = () =>
    new SquareOffWatchdog({ db: core.db, orderManager: core.mgr, now: () => new Date(core.clock.t), calendar: new TradingCalendar(), lanes: ["paper"], alert: () => {} });

  it("stale feed: the Q LIMIT is priced off the last LTP (25,600), not the entry (25,700.1); P1 flatten_priced_stale", async () => {
    const id = await openPaperLong();
    core.clock.t = ist("15:10");
    core.ticks.px.set(K, 25_600);
    core.ticks.stale.add(K);
    await watchdog().tick();
    const q = paperOrdersRepo.listOpen(core.db);
    expect(q.map((o) => o.type)).toEqual(["LIMIT"]);
    expect(q[0]!.limitPrice).toBeCloseTo(25_548.8, 6); // 25,600 × 0.998 = 25,548.8
    expect(audits(core.db, "alert:P1:flatten_priced_stale%")).toHaveLength(1);
    expect(positionsRepo.getById(core.db, id)!.status).toBe("open");
  });

  it("no price at all: no exit order is sent and the stop is kept (re-armed), never a guess", async () => {
    const id = await openPaperLong();
    core.clock.t = ist("15:10");
    core.ticks.px.delete(K);
    await watchdog().tick();
    const open = paperOrdersRepo.listOpen(core.db);
    expect(open.some((o) => o.ordertag?.includes("Q"))).toBe(false);
    expect(open.some((o) => o.type === "STOPLOSS_LIMIT")).toBe(true);
    expect(positionsRepo.getById(core.db, id)!.status).toBe("open");
  });

  it("a fresh feed: no stale P1", async () => {
    await openPaperLong();
    core.clock.t = ist("15:10");
    core.ticks.px.set(K, 25_650);
    await watchdog().tick();
    expect(audits(core.db, "alert:P1:flatten_priced_stale%")).toHaveLength(0);
  });
});

describe("MEDIUM-4 — LtpFeed.getLastLtp ignores the staleness rule (getLtp keeps it)", () => {
  it("a tick older than maxStalenessMs: getLtp throws, getLastLtp returns it with its age", async () => {
    const ws = new MockAngelWs();
    const feed = new LtpFeed({ url: ws.start(), jwtToken: "j", apiKey: "k", clientCode: "c", feedToken: "f", maxStalenessMs: 5, subscriptions: [{ symbol: K, token: "58875", exchangeType: 2 }] });
    try {
      await feed.connect();
      await waitFor(() => ws.subscriptionFrames().length >= 1);
      ws.emitLtp("58875", 25_600_00, 2);
      await waitFor(() => feed.getLastLtp(K) !== undefined);
      await Bun.sleep(20);
      expect(() => feed.getLtp(K)).toThrow(/stale/);
      const last = feed.getLastLtp(K)!;
      expect(last.price).toBe(25_600);
      expect(last.ageMs).toBeGreaterThanOrEqual(5);
      expect(feed.getLastLtp("NFO:1")).toBeUndefined();
    } finally {
      feed.close();
      ws.stop();
    }
  });
});

describe("LOW-7 — the freeze quantity never blocks an exit locally", () => {
  const big = { ...fut, qty: 28 * 65 }; // above NIFTY's 1,800-unit freeze
  it("live: a 28-lot STOP goes out as-is with P1 exit_above_freeze; a 28-lot ENTRY is still refused", async () => {
    await core.angel.placeOrder({ ...CURRENT_ORDER_POLICY.stop({ ...big, positionSide: "LONG", level: 25_443.1 }), instrument: refOf(NIFTY_DEC) });
    expect(api.hits.filter((h) => h.path.endsWith("/placeOrder")).map((h) => h.body.quantity)).toEqual(["1820"]);
    expect(audits(core.db, "alert:P1:exit_above_freeze%")).toHaveLength(1);
    let code: string | undefined;
    try {
      await core.angel.placeOrder({ ...CURRENT_ORDER_POLICY.entry({ ...big, positionSide: "LONG", quote: () => 25_700 }), instrument: refOf(NIFTY_DEC) });
    } catch (e) {
      code = (e as { errorcode?: string }).errorcode;
    }
    expect(code).toBe("NFO_FREEZE_QTY");
  });
  it("paper: a 28-lot flatten is stored with the same P1", async () => {
    core.ticks.px.set(K, 25_700);
    await core.paper.placeOrder({ ...CURRENT_ORDER_POLICY.flatten({ ...big, positionSide: "LONG", quote: () => 25_700 }), instrument: refOf(NIFTY_DEC) });
    expect(paperOrdersRepo.listOpen(core.db)).toHaveLength(1);
    expect(audits(core.db, "alert:P1:exit_above_freeze%")).toHaveLength(1);
  });
});
