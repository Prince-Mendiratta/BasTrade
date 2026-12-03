// MCX M7 (Part A) — the evening: the live MCX square-off, the supervisor per row, the MCX lockout key.
// Written BEFORE the code. 03 §3.11, §4 M7 and its carry-overs (M7a, M4, M6 reports).
//
// Square-off (SquareOffWatchdog):
//   • the LIVE lane sweeps MCX_FUT only while MCX is supervised (`mcxLive`: the switch, or a live MCX row
//     held — bootstrap). Absent (the default) = exactly today: NSE only, a live MCX row pages
//     squareoff_segment_unwired;
//   • the MCX time is the TRADER'S offset before Angel's cut-off (`mcxOffsets`), never the default;
//   • a null MCX window (MCX closed today, or no calendar data for today) is "no window today": the row is
//     never swept at a guessed time, and it pages squareoff_no_window ONCE per row per day (P1 live, P2
//     paper) — never a throw, never every tick;
//   • the MCX calendar's coverage is paged (P1 mcx_calendar_coverage_low, once a day) while MCX is live.
// Supervisor (PositionSupervisor):
//   • canActFor(row): an MCX row is acted on in the MCX SESSION (20:00 re-arm), an NSE row in NSE hours —
//     unchanged; before the MCX open the MCX row is read-only;
//   • from Angel's MCX cut-off (its RMS owns the row; Angel refuses fresh intraday orders) a missing MCX
//     stop is NOT re-armed: P1 mcx_cutoff_hold once;
//   • afterClose ('eod' vs 'manual') uses the trader's MCX offsets.
// Lockout: an MCX stop-loss exit locks FUT:MCX:<underlying> (M4's key), an NFO one FUT:<underlying> (as before).

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { SquareOffWatchdog } from "../../src/execution/squareOff.ts";
import { PositionSupervisor, type SupervisorAlert } from "../../src/execution/supervisor.ts";
import { reconcile } from "../../src/execution/reconciler.ts";
import { dayStateRepo, lockoutRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import { McxCalendar, setMcxCalendarForTests } from "../../src/util/mcxCalendar.ts";
import { DEFAULT_MCX_EOD_OFFSETS } from "../../src/util/segmentTimes.ts";
import { NFO_ROWS, NIFTY_DEC } from "../helpers/nfo.ts";
import { insertMcxRow, loadMcxExcerpt } from "../helpers/mcx.ts";

const DAY = "2026-12-04"; // Fri: NSE trading day; MCX 09:00–23:55, devolvement "no" → Angel's cut-off 23:40
const XMAS = "2026-12-25"; // MCX closed all day
const ist = (date: string, hhmm: string, ss = "00") => new Date(`${date}T${hhmm}:${ss}.000+05:30`);

function seedSettings(db: Database): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 'shared-secret')`,
  ).run();
}

function stubManager(started: number[], rearmed: number[] = []) {
  return {
    squareOffPosition: async (id: number) => {
      started.push(id);
      return { kind: "failed", message: "stub: retry next tick" };
    },
    squareOffPending: async () => "closed",
    ensureStopAfterSquareOff: async (id: number) => void rearmed.push(id),
  } as unknown as OrderManager;
}

describe("the live MCX square-off", () => {
  let db: Database;
  let alerts: SupervisorAlert[];
  let started: number[];
  beforeEach(() => {
    setMcxCalendarForTests(new McxCalendar());
    db = openDb(":memory:");
    seedSettings(db);
    alerts = [];
    started = [];
  });
  afterEach(() => {
    db.close();
    setMcxCalendarForTests(null);
  });

  const wd = (at: Date, o: { mcxLive?: boolean; offsets?: typeof DEFAULT_MCX_EOD_OFFSETS; lanes?: ("live" | "paper")[] } = {}) =>
    new SquareOffWatchdog({
      db, orderManager: stubManager(started), now: () => at, liveReady: () => true, alert: (a) => void alerts.push(a), lanes: o.lanes ?? ["live"],
      ...(o.mcxLive !== undefined ? { mcxLive: () => o.mcxLive! } : {}),
      ...(o.offsets ? { mcxOffsets: () => o.offsets! } : {}),
    });
  const codes = () => alerts.map((a) => a.code);

  it("default (no mcxLive): exactly today — no MCX round, P1 squareoff_segment_unwired", async () => {
    insertMcxRow(db, { openedAt: ist(DAY, "10:00").toISOString() });
    await wd(ist(DAY, "23:05")).tick();
    expect(started).toEqual([]);
    expect(codes()).toContain("squareoff_segment_unwired");
  });

  it("MCX live: no round before our MCX square-off (22:59), one at 23:00 (Angel's 23:40 − the default 40), and no unwired page", async () => {
    const id = insertMcxRow(db, { openedAt: ist(DAY, "10:00").toISOString() });
    await wd(ist(DAY, "22:59"), { mcxLive: true }).tick();
    expect(started).toEqual([]);
    await wd(ist(DAY, "23:00"), { mcxLive: true }).tick();
    expect(started).toEqual([id]);
    expect(codes()).not.toContain("squareoff_segment_unwired");
  });

  it("the TRADER'S offset moves it: 60 min before the cut-off → from 22:40", async () => {
    const id = insertMcxRow(db, { openedAt: ist(DAY, "10:00").toISOString() });
    const offsets = { ...DEFAULT_MCX_EOD_OFFSETS, squareOffBeforeCutoffMin: 60 };
    await wd(ist(DAY, "22:39"), { mcxLive: true, offsets }).tick();
    expect(started).toEqual([]);
    await wd(ist(DAY, "22:40"), { mcxLive: true, offsets }).tick();
    expect(started).toEqual([id]);
  });

  it("past the MCX deadline (23:39:01 = 23:40 − the 60 s margin): the missed branch, no round; the stop is still put back before Angel's 23:40 cut-off (as NSE equity's)", async () => {
    const rearmed: number[] = [];
    const id = insertMcxRow(db, { openedAt: ist(DAY, "10:00").toISOString() });
    await new SquareOffWatchdog({ db, orderManager: stubManager(started, rearmed), now: () => ist(DAY, "23:39", "01"), liveReady: () => true, alert: (a) => void alerts.push(a), lanes: ["live"], mcxLive: () => true }).tick();
    expect(started).toEqual([]);
    expect(alerts.find((a) => a.code === "squareoff_missed")?.payload).toMatchObject({ segment: "MCX", deadline: "23:40" });
    expect(rearmed).toEqual([id]);
  });

  it("from Angel's cut-off (23:40:30) the missed branch does NOT re-arm the stop: Angel refuses fresh intraday orders, its RMS owns the row", async () => {
    const rearmed: number[] = [];
    insertMcxRow(db, { openedAt: ist(DAY, "10:00").toISOString() });
    await new SquareOffWatchdog({ db, orderManager: stubManager(started, rearmed), now: () => ist(DAY, "23:40", "30"), liveReady: () => true, alert: (a) => void alerts.push(a), lanes: ["live"], mcxLive: () => true }).tick();
    expect(started).toEqual([]);
    expect(codes()).toContain("squareoff_missed");
    expect(rearmed).toEqual([]);
  });

  it("NSE unchanged with MCX live: an equity MIS row is still swept at 15:00", async () => {
    const id = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE", qty: 10, entryPrice: 2500, slPrice: 2475, targetPrice: 2550, product: "MIS", openedAt: ist(DAY, "09:30"),
      entryOrderId: "E", slOrderId: "S", targetOrderId: "T",
    });
    await wd(ist(DAY, "15:00"), { mcxLive: true }).tick();
    expect(started).toEqual([id]);
  });

  describe("a null MCX window (no square-off time today) never throws, never guesses, and pages once per row per day", () => {
    it("live, Christmas (MCX closed): no round, ONE P1 squareoff_no_window over two ticks; the NSE segments still ran", async () => {
      const id = insertMcxRow(db, { openedAt: ist(XMAS, "10:00").toISOString() });
      await wd(ist(XMAS, "23:00"), { mcxLive: true }).tick();
      await wd(ist(XMAS, "23:01"), { mcxLive: true }).tick();
      expect(started).toEqual([]);
      const pages = alerts.filter((a) => a.code === "squareoff_no_window");
      expect(pages).toHaveLength(1);
      expect(pages[0]).toMatchObject({ level: "P1", payload: { positionId: id, lane: "live", date: XMAS } });
      expect(codes()).not.toContain("squareoff_error");
    });

    it("…the next day it pages again (once per row per DAY)", async () => {
      insertMcxRow(db, { openedAt: ist(XMAS, "10:00").toISOString() });
      await wd(ist(XMAS, "23:00"), { mcxLive: true }).tick();
      await wd(ist("2026-12-26", "10:00"), { mcxLive: true }).tick(); // Saturday: MCX closed
      expect(alerts.filter((a) => a.code === "squareoff_no_window")).toHaveLength(2);
    });

    it("a weekday past the MCX calendar's data (no data = closed, fail-closed): no window either → P1", async () => {
      // A calendar whose close-time table ends with 2025: every 2026 date has no data, so MCX is "closed".
      setMcxCalendarForTests(new McxCalendar({ closeSwitches: [{ from: "2025-11-03", close: "23:55", regime: "us_winter", verified: true, source: "test" }] }));
      insertMcxRow(db, { openedAt: ist(DAY, "10:00").toISOString() });
      await wd(ist(DAY, "23:00"), { mcxLive: true }).tick();
      expect(started).toEqual([]);
      expect(alerts.filter((a) => a.code === "squareoff_no_window").map((a) => a.level)).toEqual(["P1"]);
    });

    it("paper (today's row, MCX closed): P2, not swept", async () => {
      insertMcxRow(db, { mode: "paper", openedAt: ist(XMAS, "10:00").toISOString() });
      await wd(ist(XMAS, "23:00"), { lanes: ["paper"] }).tick();
      expect(started).toEqual([]);
      expect(alerts.filter((a) => a.code === "squareoff_no_window").map((a) => a.level)).toEqual(["P2"]);
    });
  });

  describe("the MCX calendar's coverage", () => {
    it("MCX live: P1 mcx_calendar_coverage_low once a day while MCX's data runs out within 30 days (4 Dec: holidays to 31 Dec)", async () => {
      await wd(ist(DAY, "10:00"), { mcxLive: true }).tick();
      await wd(ist(DAY, "10:01"), { mcxLive: true }).tick();
      const pages = alerts.filter((a) => a.code === "mcx_calendar_coverage_low");
      expect(pages).toHaveLength(1);
      expect(pages[0]).toMatchObject({ level: "P1", payload: { today: DAY, completeUntil: "2026-12-31", limitedBy: "holidays" } });
      expect(String(pages[0]!.payload.fix)).toMatch(/MCX_HOLIDAYS/);
    });
    it("MCX not live: no MCX coverage page (the NSE one is unchanged)", async () => {
      await wd(ist(DAY, "10:00")).tick();
      expect(codes()).not.toContain("mcx_calendar_coverage_low");
      expect(codes()).toContain("calendar_coverage_low");
    });
  });
});

describe("the supervisor acts on an MCX row in the MCX session (canActFor)", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let orders: unknown[] = [];
  let writes: string[] = [];
  const RESOLVER = buildResolver([...NFO_ROWS, ...(loadMcxExcerpt() as unknown as ScripMasterRow[])], ["NSE", "NFO", "MCX"]);
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        const name = path.slice(path.lastIndexOf("/") + 1);
        if (["placeOrder", "modifyOrder", "cancelOrder"].includes(name)) {
          writes.push(name);
          return Response.json({ status: true, message: "SUCCESS", errorcode: "", data: { orderid: `W${writes.length}` } });
        }
        const base = { tradingsymbol: "GOLDM05JAN27FUT", symbolname: "GOLDM", symboltoken: "578779", exchange: "MCX", producttype: "INTRADAY" };
        const data =
          name === "getPosition" ? [{ ...base, netqty: "100" }]
          : name === "getOrderBook" ? orders
          : name === "getTradeBook" ? [{ ...base, orderid: "MCX-E1", transactiontype: "BUY", fillsize: "100", fillprice: "130000" }]
          : name === "getHolding" ? [] : null;
        return Response.json({ status: true, message: "SUCCESS", errorcode: "", data });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.stop(true));

  let db: Database;
  beforeEach(() => {
    setMcxCalendarForTests(new McxCalendar());
    db = openDb(":memory:");
    seedSettings(db);
    dayStateRepo.ensureToday(db, DAY);
    writes = [];
    const base = { tradingsymbol: "GOLDM05JAN27FUT", symbolname: "GOLDM", symboltoken: "578779", exchange: "MCX", producttype: "INTRADAY" };
    // The stop was cancelled at the broker (a terminal status): the supervisor must put it back.
    orders = [
      { ...base, orderid: "MCX-E1", transactiontype: "BUY", quantity: "100", orderstatus: "complete", ordertype: "LIMIT", variety: "NORMAL", price: "130100", averageprice: "130000", filledshares: "100" },
      { ...base, orderid: "MCX-S1", transactiontype: "SELL", quantity: "100", orderstatus: "cancelled", ordertype: "STOPLOSS_LIMIT", variety: "STOPLOSS", triggerprice: "128700", price: "128000", averageprice: "0", filledshares: "0" },
      { ...base, orderid: "MCX-T1", transactiontype: "SELL", quantity: "100", orderstatus: "open", ordertype: "LIMIT", variety: "NORMAL", price: "132600", averageprice: "0", filledshares: "0" },
    ];
  });
  afterEach(() => {
    db.close();
    setMcxCalendarForTests(null);
  });

  async function pass(at: Date, alerts: SupervisorAlert[] = []): Promise<SupervisorAlert[]> {
    const a = new AngelBroker({ rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", readMinIntervalMs: 0 }), resolver: RESOLVER, ltpSource: { getLtp: () => 130_000 }, db });
    const mgr = new OrderManager(a, db, () => at, undefined, undefined, { unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true } });
    // The production NSE window (NSE closed in the evening) — not injected; the MCX window is the MCX session.
    await new PositionSupervisor({ db, broker: a, orderManager: mgr, now: () => at, alert: (x) => void alerts.push(x), ordertagEchoVerified: true, inFlightGraceMs: 0 }).runOnce();
    return alerts;
  }

  it("20:00 (NSE closed, MCX open): the missing MCX stop is re-armed", async () => {
    insertMcxRow(db, { openedAt: ist(DAY, "10:00").toISOString() });
    await pass(ist(DAY, "20:00"));
    expect(writes).toContain("placeOrder");
  });

  it("08:30 (before the MCX open): read-only — nothing sent", async () => {
    insertMcxRow(db, { openedAt: ist("2026-12-03", "10:00").toISOString() });
    await pass(ist(DAY, "08:30"));
    expect(writes).toEqual([]);
  });

  it("23:45 (after Angel's 23:40 MCX cut-off, MCX still open): NOT re-armed — P1 mcx_cutoff_hold once", async () => {
    const id = insertMcxRow(db, { openedAt: ist(DAY, "10:00").toISOString() });
    const alerts = await pass(ist(DAY, "23:45"));
    await pass(ist(DAY, "23:46"), alerts);
    expect(writes).toEqual([]);
    const holds = alerts.filter((a) => a.code === "mcx_cutoff_hold");
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ level: "P1", payload: { positionId: id, cutoff: "23:40" } });
  });
});

describe("the supervisor's afterClose uses the TRADER'S MCX offsets", () => {
  let db: Database;
  beforeEach(() => {
    setMcxCalendarForTests(new McxCalendar());
    db = openDb(":memory:");
    seedSettings(db);
    dayStateRepo.ensureToday(db, DAY);
  });
  afterEach(() => {
    db.close();
    setMcxCalendarForTests(null);
  });
  const settle = async (at: Date, offsets?: typeof DEFAULT_MCX_EOD_OFFSETS) => {
    const broker = new MockBroker();
    const sup = { inFlightGraceMs: 0, ...(offsets ? { mcxOffsets: () => offsets } : {}) };
    await reconcile({ broker, db, now: () => at, supervisor: sup });
    const t = new Date(at.getTime() + 1000);
    await reconcile({ broker, db, now: () => t, supervisor: sup });
  };
  const reasonOf = (id: number) => db.query<{ exit_reason: string | null }, [number]>("SELECT exit_reason FROM positions WHERE id = ?").get(id)!.exit_reason;

  it("default offsets: a flat MCX row at 22:45 is 'manual' (our square-off 23:00)", async () => {
    const id = insertMcxRow(db, { openedAt: ist(DAY, "10:00").toISOString(), entryOrderId: "g-e", slOrderId: "g-s", targetOrderId: "g-t" });
    await settle(ist(DAY, "22:45"));
    expect(reasonOf(id)).toBe("manual");
  });
  it("the trader's 60-min offset (square-off 22:40): the same row at 22:45 is 'eod'", async () => {
    const id = insertMcxRow(db, { openedAt: ist(DAY, "10:00").toISOString(), entryOrderId: "g-e", slOrderId: "g-s", targetOrderId: "g-t" });
    await settle(ist(DAY, "22:45"), { ...DEFAULT_MCX_EOD_OFFSETS, squareOffBeforeCutoffMin: 60 });
    expect(reasonOf(id)).toBe("eod");
  });
});

describe("the MCX stop-loss lockout key is FUT:MCX:<underlying> (M4's key); NFO keeps FUT:<underlying>", () => {
  let db: Database;
  beforeEach(() => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    dayStateRepo.ensureToday(db, DAY);
  });
  afterEach(() => db.close());

  it("an MCX stop fill locks the symbol and FUT:MCX:GOLDM — never the bare FUT:GOLDM", async () => {
    const mgr = new OrderManager(new MockBroker(), db, () => ist(DAY, "20:00"), undefined, undefined, { unknownLookup: { sleep: async () => {} } });
    const id = insertMcxRow(db, { mode: "live", openedAt: ist(DAY, "10:00").toISOString() });
    await mgr.handleOrderUpdate({ orderId: "MCX-S1", status: "FILLED", filledQty: 100, avgPrice: 128_700 });
    expect(db.query<{ exit_reason: string }, [number]>("SELECT exit_reason FROM positions WHERE id = ?").get(id)!.exit_reason).toBe("stop_loss");
    expect(lockoutRepo.listSymbols(db, DAY).sort()).toEqual(["FUT:MCX:GOLDM", "MCX:GOLDM1!"]);
  });

  it("an NFO stop fill: FUT:NIFTY, exactly as before", async () => {
    const mgr = new OrderManager(new MockBroker(), db, () => ist(DAY, "11:00"), undefined, undefined, { unknownLookup: { sleep: async () => {} } });
    const id = insertMcxRow(db, {
      snapshot: NIFTY_DEC, symbol: "NIFTY1!", qty: NIFTY_DEC.lotSize, entryPrice: 25_000, slPrice: 24_750, targetPrice: 25_500, openedAt: ist(DAY, "10:00").toISOString(),
      entryOrderId: "N-E", slOrderId: "N-S", targetOrderId: "N-T",
    });
    await mgr.handleOrderUpdate({ orderId: "N-S", status: "FILLED", filledQty: NIFTY_DEC.lotSize, avgPrice: 24_750 });
    expect(db.query<{ exit_reason: string }, [number]>("SELECT exit_reason FROM positions WHERE id = ?").get(id)!.exit_reason).toBe("stop_loss");
    expect(lockoutRepo.listSymbols(db, DAY).sort()).toEqual(["FUT:NIFTY", "NIFTY1!"]);
  });
});
