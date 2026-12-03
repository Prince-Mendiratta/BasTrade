// MCX M7a — supervision across the evening, the parts that need no MCX order yet.
//
// (4) The M1 carry-over: the supervisor's afterClose and its minHHMM(w.at, tradingEnd) clamp are PER
//     SEGMENT. An MCX row uses the MCX session's times (M2's segmentTimes via the MCX profile, wired
//     here), never the NSE tradingEnd: a flat MCX row after 15:30 is booked 'manual' while MCX still
//     trades, and 'eod' only after OUR MCX square-off time (cut-off − offset). NSE rows: unchanged.
// (3a) The M2 carry-over: on a day whose devolvement status is "assumed", the square-off's RETRIES
//     stop at latestBeforeDeadline(close − 45) (Angel's early devolvement cut-off), not at the normal
//     close − 15 cut-off. Pinned through the square-off watchdog with the MCX segment injected (MCX
//     is still NOT in SQUARE_OFF_SEGMENTS: no MCX square-off order in production until M7 opens it),
//     which also proves an injected MCX segment trades on the MCX calendar (an NSE holiday with an
//     MCX evening session).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { dayStateRepo, positionsRepo } from "../../src/store/repositories.ts";
import { reconcile } from "../../src/execution/reconciler.ts";
import { SquareOffWatchdog } from "../../src/execution/squareOff.ts";
import type { OrderManager } from "../../src/execution/orderManager.ts";
import type { SupervisorAlert } from "../../src/execution/supervisor.ts";
import { McxCalendar, setMcxCalendarForTests } from "../../src/util/mcxCalendar.ts";
import { latestBeforeDeadline } from "../../src/execution/eodTimes.ts";
import { mcxDayTimes } from "../../src/util/segmentTimes.ts";
import { SQUARE_OFF_SEGMENTS } from "../../src/market/segmentProfile.ts";
import { insertMcxRow } from "../helpers/mcx.ts";

const ist = (date: string, hhmm: string, ss = "00") => new Date(`${date}T${hhmm}:${ss}.000+05:30`);

function seedSettings(db: Database): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 'shared-secret')`,
  ).run();
}

/** Two passes (the supervisor closes a flat row on the SECOND consecutive flat pass). */
async function settle(db: Database, broker: MockBroker, at: Date): Promise<void> {
  await reconcile({ broker, db, now: () => at, supervisor: { inFlightGraceMs: 0 } });
  const t = new Date(at.getTime() + 1000);
  await reconcile({ broker, db, now: () => t, supervisor: { inFlightGraceMs: 0 } });
}

const exitReason = (db: Database, id: number) =>
  db.query<{ status: string; exit_reason: string | null }, [number]>("SELECT status, exit_reason FROM positions WHERE id = ?").get(id)!;

describe("MCX M7a (4) — the supervisor's afterClose is per segment", () => {
  // Fri 4 Dec 2026: MCX 09:00–23:55, devolvement "no" → Angel's cut-off 23:40, our square-off 23:00.
  const DAY = "2026-12-04";
  let db: Database;
  let broker: MockBroker;

  beforeEach(() => {
    setMcxCalendarForTests(new McxCalendar()); // the built-in MCX data (no env overrides leak in)
    db = openDb(":memory:");
    broker = new MockBroker();
    seedSettings(db);
    dayStateRepo.ensureToday(db, DAY);
  });
  afterEach(() => {
    db.close();
    setMcxCalendarForTests(null);
  });

  const ghostMcx = () =>
    insertMcxRow(db, { openedAt: ist(DAY, "10:00").toISOString(), entryOrderId: "ghost-e", slOrderId: "ghost-s", targetOrderId: "ghost-t" });

  it("sanity: today's MCX times (our square-off 23:00, Angel 23:40)", () => {
    expect(mcxDayTimes(DAY)).toMatchObject({ squareOffAt: "23:00", brokerCutoff: "23:40", devolvement: "no" });
  });

  it("a flat MCX MIS row at 16:00 (NSE closed, MCX trading) is booked 'manual' — NOT 'eod' by the NSE tradingEnd", async () => {
    const id = ghostMcx();
    await settle(db, broker, ist(DAY, "16:00"));
    expect(exitReason(db, id)).toEqual({ status: "closed", exit_reason: "manual" });
  });

  it("…and at 22:59 (before our MCX square-off): still 'manual' (the MCX window is not clamped to the NSE close)", async () => {
    const id = ghostMcx();
    await settle(db, broker, ist(DAY, "22:59"));
    expect(exitReason(db, id)).toEqual({ status: "closed", exit_reason: "manual" });
  });

  it("…at 23:05 (after our MCX square-off time): 'eod'", async () => {
    const id = ghostMcx();
    await settle(db, broker, ist(DAY, "23:05"));
    expect(exitReason(db, id)).toEqual({ status: "closed", exit_reason: "eod" });
  });

  it("NSE unchanged: a flat equity MIS row at 15:01 (after the 15:00 square-off) is 'eod'; at 14:00 'manual'", async () => {
    const mk = (hhmm: string) =>
      positionsRepo.insertOpen(db, {
        symbol: `RELIANCE${hhmm}`, qty: 10, entryPrice: 2500, slPrice: 2475, targetPrice: 2550, product: "MIS",
        openedAt: ist(DAY, "09:30"), entryOrderId: `ghost-e-${hhmm}`, slOrderId: `ghost-s-${hhmm}`, targetOrderId: `ghost-t-${hhmm}`,
      });
    const a = mk("1400");
    await settle(db, broker, ist(DAY, "14:00"));
    expect(exitReason(db, a).exit_reason).toBe("manual");
    const b = mk("1501");
    await settle(db, broker, ist(DAY, "15:01"));
    expect(exitReason(db, b).exit_reason).toBe("eod");
  });

  it("an MCX row on a day MCX does not trade (Christmas) is never booked 'eod' by a clock time (only the overnight rule applies)", async () => {
    const XMAS = "2026-12-25";
    dayStateRepo.ensureToday(db, XMAS);
    const id = insertMcxRow(db, { openedAt: ist(XMAS, "10:00").toISOString(), entryOrderId: "g-e", slOrderId: "g-s", targetOrderId: "g-t" });
    await settle(db, broker, ist(XMAS, "23:30"));
    expect(exitReason(db, id).exit_reason).toBe("manual");
  });
});

/** A stub order manager: records which rows a square-off round was STARTED for. */
function stubManager(started: number[]): OrderManager {
  return {
    squareOffPosition: async (id: number) => {
      started.push(id);
      return { kind: "failed", message: "stub: retry next tick" };
    },
    squareOffPending: async () => "closed",
    ensureStopAfterSquareOff: async () => undefined,
  } as unknown as OrderManager;
}

describe("MCX M7a (3a) — square-off retries on an ASSUMED devolvement day stop at latestBeforeDeadline(close − 45)", () => {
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

  const wd = (at: Date) =>
    new SquareOffWatchdog({ db, orderManager: stubManager(started), now: () => at, liveReady: () => true, alert: (a) => void alerts.push(a), lanes: ["live"], segments: ["MCX_FUT"] });

  it("production still runs NSE only (MCX joins SQUARE_OFF_SEGMENTS when M7 opens the gates)", () => {
    expect([...SQUARE_OFF_SEGMENTS]).toEqual(["NSE_EQ", "NSE_FUT"]);
  });

  // Mon 1 Feb 2027 is past the static devolvement list's known range (to 29 Jan 2027): "assumed".
  const ASSUMED = "2027-02-01";
  it("the day's times: close 23:55, assumed → Angel's cut-off close − 45 = 23:10; the retry limit latestBeforeDeadline(23:10) = 23:08", () => {
    const t = mcxDayTimes(ASSUMED)!;
    expect(t).toMatchObject({ devolvement: "assumed", close: "23:55", brokerCutoff: "23:10", deadline: "23:10", squareOffAt: "22:30" });
    expect(t.latestSquareOff).toBe(latestBeforeDeadline("23:10"));
    expect(t.latestSquareOff).toBe("23:08");
  });

  it("a retry round at 23:08:59 still starts (inside latestBeforeDeadline(close − 45))", async () => {
    const id = insertMcxRow(db, { openedAt: ist(ASSUMED, "10:00").toISOString() });
    await wd(ist(ASSUMED, "23:08", "59")).tick();
    expect(started).toEqual([id]);
    expect(alerts.map((a) => a.code)).not.toContain("squareoff_missed");
  });

  it("at 23:09:01 no round starts: the missed branch, P1 squareoff_missed with the 23:10 deadline (not the normal 23:40)", async () => {
    const id = insertMcxRow(db, { openedAt: ist(ASSUMED, "10:00").toISOString() });
    await wd(ist(ASSUMED, "23:09", "01")).tick();
    expect(started).toEqual([]);
    const missed = alerts.find((a) => a.code === "squareoff_missed");
    expect(missed?.level).toBe("P1");
    expect(missed?.payload).toMatchObject({ segment: "MCX", deadline: "23:10", lane: "live" });
    expect((missed?.payload.positions as { positionId: number }[]).map((p) => p.positionId)).toEqual([id]);
  });

  it("contrast — a KNOWN normal day (Fri 4 Dec 2026, 'no'): the same 23:09:01 still retries (deadline 23:40)", async () => {
    const DAY = "2026-12-04";
    const id = insertMcxRow(db, { openedAt: ist(DAY, "10:00").toISOString() });
    await wd(ist(DAY, "23:09", "01")).tick();
    expect(started).toEqual([id]);
  });

  it("an injected MCX segment trades on the MCX calendar: Guru Nanak Jayanti 24 Nov 2026 (NSE closed, MCX evening session, assumed) squares off at 22:30", async () => {
    const DAY = "2026-11-24";
    const id = insertMcxRow(db, { openedAt: ist(DAY, "17:30").toISOString() });
    await wd(ist(DAY, "22:31")).tick();
    expect(started).toEqual([id]);
  });
});
