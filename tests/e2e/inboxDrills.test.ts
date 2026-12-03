// Wave 2 R2 — restart / chaos drills for the durable inbox (audit 05 §6: K1, K2, K19, K24), hermetic.
//
// The REAL wiring (wireApp: RoutingBroker → AngelBroker → SmartApiRest, the OrderManager, the alert
// worker, the PositionSupervisor) runs against the stateful mock SmartAPI (tests/helpers/
// mockSmartApi.ts, an OS-picked port) and a FILE-backed SQLite (WAL + synchronous=FULL) in a temp
// dir. A "kill" is R1's real-crash style: a SimulatedCrash at a named fault point, or simply
// abandoning the core — the in-memory state is gone, the DB handle is abandoned WITHOUT a close or
// a checkpoint, and the next core opens a SECOND connection on the same file, which must recover
// from the WAL. A "restart" runs the production listen-first boot (src/server/lifecycle.ts).
//
// Drill names follow the lead's R2 brief; the audit's own K19 / K24 wording is covered too:
//   K1   crash after the inbox commit, before processing        → replayed on boot (fresh)
//   K1a  crash after the commit, before the 200 is sent         → resend = 200 duplicate; replayed once
//   K1s  the same, but the restart comes after MAX_ALERT_AGE_S  → stale, no order
//   K2   crash during processing (reserved, before the POST)    → settled via the intent; never re-placed
//   K2b  crash during processing (after Angel's ack)            → adopted by ordertag; exactly one entry
//   K19  an alert burst during boot                             → all accepted at once, traded after recovery
//   K24  SIGTERM mid-processing                                 → the drain finishes it; checkpoint; exit 0
//   K24f (audit K19) SIGTERM with a placement AND fill handling in flight → both finish; protected
//   K24b (audit K24) 10 alerts in 50 ms, 3 for one symbol       → one entry per symbol; caps hold

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { wireApp, type WiredApp } from "../../src/bootstrap.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { SimulatedCrash } from "../../src/execution/orderManager.ts";
import { angelSessionRepo, dayStateRepo, inboxRepo, positionsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { listenFirstBoot, makeShutdown } from "../../src/server/lifecycle.ts";
import { closeDb } from "../../src/store/db.ts";
import { Logger, getLogger, setLogger } from "../../src/observability/logger.ts";
import type { OrderUpdate } from "../../src/broker/types.ts";
import { MockSmartApi, type MockOrder } from "../helpers/mockSmartApi.ts";
import { parseOrdertag } from "../../src/execution/ordertag.ts";
import { checkInbox, checkInvariants } from "../helpers/invariants.ts";

const TODAY = "2026-11-30";
const T0 = Date.parse("2026-11-30T05:30:00.000Z"); // 11:00 IST
const SECRET = "drill-secret";
const SYMBOLS = [
  ["RELIANCE", "2885"],
  ["TCS", "11536"],
  ["INFY", "1594"],
  ["SBIN", "3045"],
  ["ITC", "1660"],
  ["HDFCBANK", "1333"],
] as const;
const RESOLVER = buildResolver(SYMBOLS.map(([s, t]) => ({ token: t, symbol: `${s}-EQ`, name: s, exch_seg: "NSE", tick_size: "5.000000" })));
const MAX_AGE_S = 60;

let api: MockSmartApi;
let baseUrl: string;
let dir: string;
let dbPath: string;
let clock: number;
/** Connections of "killed" cores — closed only after the drill (never checkpointed). */
const abandoned: Database[] = [];
let prevLogger: ReturnType<typeof getLogger>;

beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
  prevLogger = getLogger();
  setLogger(new Logger({ sink: { write: () => {} } }));
});
afterAll(() => {
  api.stop();
  setLogger(prevLogger);
});

class Core {
  readonly wired: WiredApp;
  constructor(faultAt: string | null = null) {
    let fault = faultAt;
    this.wired = wireApp({
      dbPath,
      auth: { password: "pw", sessionSecret: "s".repeat(32) },
      angel: { apiKey: "k", clientCode: "C", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: baseUrl, wsUrl: "ws://127.0.0.1:1" },
      resolver: RESOLVER,
      now: () => new Date(clock),
      inTradingWindow: () => true,
      // The drills run in the post-canary world: Angel's book is known to echo ordertag.
      ordertagEcho: { required: true, verified: true },
      // Production boot: the worker is started by the listen-first boot, after recovery.
      inbox: { autoStart: false, holdRetryMs: 20, maxAlertAgeS: MAX_AGE_S },
      rest: { orderTimeoutMs: 1000, readTimeoutMs: 2000, readMinIntervalMs: 0 },
      // No background trace flush: a killed core must not write after its "death".
      trace: { flushIntervalMs: 0 },
      faults: (p) => {
        if (p === fault) {
          fault = null;
          throw new SimulatedCrash(p);
        }
      },
    });
    // The warm LTP feed (its socket is out of scope here).
    this.wired.live.setLtpSource({ getLtp: () => 2500 });
  }
  get db(): Database {
    return this.wired.db;
  }
  post(symbol: string, barTime: string): Promise<Response> {
    return this.wired.app.fetch(
      new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: SECRET, symbol, price: 2500, barTime, action: "BUY" }) }),
    );
  }
  /** The production listen-first boot (listener = this in-process app), with an optional slow recovery. */
  boot(slowRecovery?: Promise<void>) {
    return listenFirstBoot({
      listen: () => {},
      recover: async () => {
        if (slowRecovery) await slowRecovery;
        await this.wired.reconcileOnce(); // the boot supervisor pass (R1)
      },
      startWorker: () => this.wired.app.worker.start(),
      log: new Logger({ sink: { write: () => {} } }),
    });
  }
  /** The push feed delivering an order's current state. */
  push(o: MockOrder): Promise<void> {
    const u: OrderUpdate = { orderId: o.orderid, status: o.status === "complete" ? "FILLED" : "OPEN", filledQty: o.filled };
    if (o.avg > 0) u.avgPrice = o.avg;
    if (o.ordertag) u.ordertag = o.ordertag;
    return this.wired.live.emitOrderUpdate(u);
  }
  /** SIGKILL: no drain, no close, no checkpoint — the handle is abandoned as is. */
  kill(): void {
    void this.wired.app.worker.stop(0);
    abandoned.push(this.wired.db);
  }
}

beforeEach(() => {
  api.orders.length = 0;
  api.trades.length = 0;
  api.onPlaced(null);
  api.rejectPlaces(null);
  api.onCancel(null);
  api.failNextCancels(0);
  dir = mkdtempSync(join(tmpdir(), "bastrade-r2-drill-"));
  dbPath = join(dir, "bastrade.db");
  clock = T0;
  const db = openDb(dbPath);
  settingsRepo.ensureDefault(db);
  settingsRepo.update(db, { globalPaperMode: false, killSwitch: true, webhookSecret: SECRET, totalCapital: 1_000_000, maxOpenPositions: 5, tradingStart: "00:00", tradingEnd: "23:59" });
  for (const [s] of SYMBOLS) symbolsRepo.upsert(db, { symbol: s, enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "jwt", feedToken: "feed", generatedAt: new Date(T0).toISOString() });
  db.close();
});
afterEach(() => {
  try {
    while (abandoned.length) abandoned.pop()!.close(false);
  } finally {
    rmSync(dir, { recursive: true, force: true }); // even when a close throws
  }
});

// Equity order-type swap — select by ROLE (the ordertag's role char), not type: under the limit_sll
// default the entry is a LIMIT and the stop an SL-L.
const roleOf = (o: { ordertag?: string | undefined }) => (o.ordertag ? parseOrdertag(o.ordertag)?.role : undefined);
const entries = () => api.orders.filter((o) => roleOf(o) === "E");
function invariants(core: Core): void {
  expect(checkInvariants(core.db, api, TODAY)).toEqual([]);
  expect(checkInbox(core.db, new Date(clock), MAX_AGE_S)).toEqual([]);
}

describe("inbox drills K1, K2, K19, K24 (+ invariants I1–I7)", () => {
  it("K1 — killed after the inbox commit, before processing → the row is replayed on boot; a resend is a duplicate", async () => {
    const c1 = new Core();
    const res = await c1.post("RELIANCE", "k1");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { accepted: boolean }).accepted).toBe(true);
    c1.kill(); // the worker never ran
    expect(entries()).toHaveLength(0);

    clock += 5_000; // a quick restart, well inside MAX_ALERT_AGE_S
    const c2 = new Core();
    // TradingView's resend (or a manual one) before the worker has even started: a duplicate.
    const again = await c2.post("RELIANCE", "k1");
    expect(await again.json()).toMatchObject({ duplicate: true, id: 1 });
    expect(await c2.boot()).toBe("ready");
    await c2.wired.app.worker.idle();
    expect(inboxRepo.get(c2.db, 1)).toMatchObject({ state: "done", decision: "PLACE" });
    expect(entries()).toHaveLength(1);
    api.fill(entries()[0]!.orderid, 2500);
    await c2.push(api.get(entries()[0]!.orderid));
    expect(positionsRepo.getById(c2.db, 1)!.status).toBe("open");
    invariants(c2);
    c2.kill();
  });

  it("K1a — killed after the commit but BEFORE the 200 → TradingView's resend is a 200 duplicate; the alert trades once", async () => {
    const c1 = new Core("webhook.after_commit");
    await expect(c1.post("RELIANCE", "k1a")).rejects.toThrow(SimulatedCrash); // the caller sees a dropped connection
    c1.kill();
    clock += 3_000;
    const c2 = new Core();
    const bootP = c2.boot();
    const resend = await c2.post("RELIANCE", "k1a"); // TradingView resends (listener up, recovery running)
    expect(resend.status).toBe(200);
    expect(await resend.json()).toMatchObject({ duplicate: true });
    await bootP;
    await c2.wired.app.worker.idle();
    expect(entries()).toHaveLength(1);
    expect(inboxRepo.counts(c2.db)).toMatchObject({ done: 1, received: 0 });
    invariants(c2);
    c2.kill();
  });

  it("K1s — the restart comes after MAX_ALERT_AGE_S → the replayed row is 'stale': no late entry", async () => {
    const c1 = new Core();
    await c1.post("RELIANCE", "k1s");
    c1.kill();
    clock += (MAX_AGE_S + 30) * 1000;
    const c2 = new Core();
    await c2.boot();
    await c2.wired.app.worker.idle();
    expect(inboxRepo.get(c2.db, 1)).toMatchObject({ state: "stale", reason: "stale" });
    expect(entries()).toHaveLength(0);
    invariants(c2);
    c2.kill();
  });

  it("K2 — killed during processing (reserved, before the POST) → the boot supervisor fails the intent; the alert is never re-placed", async () => {
    const c1 = new Core("before_send.E");
    await c1.post("RELIANCE", "k2");
    c1.wired.app.worker.start();
    await c1.wired.app.worker.idle();
    expect(inboxRepo.get(c1.db, 1)).toMatchObject({ state: "processing", decision: "PLACE" });
    expect(positionsRepo.getById(c1.db, 1)!.status).toBe("pending");
    c1.kill();
    expect(entries()).toHaveLength(0);

    clock += 120_000; // a restart takes time (and the supervisor skips rows touched just now)
    const c2 = new Core();
    await c2.boot();
    await c2.wired.app.worker.idle();
    // Settled through the write-ahead intent + tag lookup: absent at the broker → failed. NOT re-decided.
    expect(positionsRepo.getById(c2.db, 1)!.status).toBe("failed");
    expect(inboxRepo.get(c2.db, 1)).toMatchObject({ state: "failed", reason: "entry_failed" });
    expect(entries()).toHaveLength(0);
    invariants(c2);
    c2.kill();
  });

  it("K2b — killed during processing AFTER Angel accepted the entry → adopted by ordertag; exactly one entry, protected", async () => {
    const c1 = new Core("entry.after_ack");
    await c1.post("RELIANCE", "k2b");
    c1.wired.app.worker.start();
    await c1.wired.app.worker.idle();
    expect(entries()).toHaveLength(1);
    expect(inboxRepo.get(c1.db, 1)!.state).toBe("processing");
    c1.kill();
    api.fill(entries()[0]!.orderid, 2500); // it fills while we are down

    clock += 120_000;
    const c2 = new Core();
    await c2.boot();
    await c2.wired.app.worker.idle();
    expect(entries()).toHaveLength(1); // never re-sent
    expect(inboxRepo.get(c2.db, 1)).toMatchObject({ state: "done", decision: "PLACE", entryOrderId: entries()[0]!.orderid });
    expect(positionsRepo.getById(c2.db, 1)!.status).toBe("open");
    invariants(c2);
    c2.kill();
  });

  it("K19 — an alert burst DURING boot: all accepted at once while recovery runs, none traded until it is done, then all in order", async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const c = new Core();
    const bootP = c.boot(slow);
    const t0 = performance.now();
    const res = await Promise.all(["RELIANCE", "TCS", "INFY", "SBIN", "RELIANCE"].map((s, i) => c.post(s, `k19-${i}`)));
    const acceptMs = performance.now() - t0;
    expect(res.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(acceptMs).toBeLessThan(2_000); // durably accepted well inside TradingView's 3 s
    await Bun.sleep(20);
    expect(entries()).toHaveLength(0); // recovery still running: nothing decided
    expect(inboxRepo.counts(c.db).received).toBe(5);
    release();
    await bootP;
    await c.wired.app.worker.idle();
    expect(entries().map((o) => o.symbolname)).toEqual(["RELIANCE", "TCS", "INFY", "SBIN"]);
    expect(inboxRepo.get(c.db, 5)).toMatchObject({ decision: "SKIP", reason: "position_exists" });
    invariants(c);
    c.kill();
  });

  it("K24 — SIGTERM mid-processing: the drain lets the entry finish, keeps accepting into the inbox, checkpoints and exits 0", async () => {
    const c = new Core();
    await c.boot();
    api.faultNextPlace("slow", 300); // the entry's REST round trip is in flight when SIGTERM lands
    await c.post("RELIANCE", "k24");
    for (let i = 0; i < 100 && c.wired.app.worker.inFlight() === 0; i += 1) await Bun.sleep(5);
    expect(c.wired.app.worker.inFlight()).toBe(1);
    const exits: number[] = [];
    const shutdown = makeShutdown({
      worker: c.wired.app.worker,
      stopBackground: () => {},
      backgroundIdle: () => c.wired.app.orderManager.idle(),
      stopFeeds: () => {
        c.wired.shutdownOrderUpdates();
        c.wired.shutdownLtpFeeds();
      },
      stopServer: async () => {},
      flush: async () => c.wired.tracer.stop(),
      closeDb: () => closeDb(c.wired.db),
      exit: (code) => void exits.push(code),
      timeoutMs: 5_000,
      log: new Logger({ sink: { write: () => {} } }),
    });
    const draining = shutdown("SIGTERM");
    const late = await c.post("TCS", "k24-late"); // arrives during the drain: accepted, kept for the next boot
    expect(late.status).toBe(200);
    await draining;
    expect(exits).toEqual([0]);
    // The WAL was folded back into the main file (TRUNCATE checkpoint) before the close.
    expect(!existsSync(`${dbPath}-wal`) || statSync(`${dbPath}-wal`).size === 0).toBe(true);
    const db = openDb(dbPath);
    try {
      expect(inboxRepo.get(db, 1)).toMatchObject({ state: "done", decision: "PLACE", entryOrderId: entries()[0]!.orderid });
      expect(inboxRepo.get(db, 2)!.state).toBe("received");
      expect(entries()).toHaveLength(1);
    } finally {
      db.close();
    }
    // The next boot replays the alert accepted during the drain.
    clock += 2_000;
    const next = new Core();
    await next.boot();
    await next.wired.app.worker.idle();
    expect(inboxRepo.get(next.db, 2)).toMatchObject({ state: "done", decision: "PLACE" });
    expect(entries().map((o) => o.symbolname)).toEqual(["RELIANCE", "TCS"]);
    next.kill();
  });

  it("K24f (audit K19) — SIGTERM with a placement AND fill handling in flight: both finish, the position is protected, no orphan", async () => {
    const c = new Core();
    await c.boot();
    await c.post("RELIANCE", "k24f-a");
    await c.wired.app.worker.idle();
    const first = entries()[0]!;
    api.fill(first.orderid, 2500);
    // Every REST placement is now slow: the fill handler (placing the stop, then the target) AND a
    // second entry placement are mid-flight when SIGTERM lands.
    api.onPlaced(async () => {
      await Bun.sleep(120);
    });
    const filling = c.push(api.get(first.orderid));
    await c.post("TCS", "k24f-b");
    for (let i = 0; i < 100 && c.wired.app.worker.inFlight() === 0; i += 1) await Bun.sleep(5);
    expect(c.wired.app.worker.inFlight()).toBe(1);
    const exits: number[] = [];
    const shutdown = makeShutdown({
      worker: c.wired.app.worker,
      stopBackground: () => {},
      backgroundIdle: () => c.wired.app.orderManager.idle(),
      stopFeeds: () => c.wired.shutdownOrderUpdates(),
      stopServer: async () => {},
      flush: async () => c.wired.tracer.stop(),
      closeDb: () => closeDb(c.wired.db),
      exit: (code) => void exits.push(code),
      timeoutMs: 5_000,
      log: new Logger({ sink: { write: () => {} } }),
    });
    await shutdown("SIGTERM");
    await filling;
    expect(exits).toEqual([0]);
    const db = openDb(dbPath);
    try {
      expect(positionsRepo.getById(db, 1)!.status).toBe("open");
      expect(api.working().filter((o) => roleOf(o) === "S")).toHaveLength(1);
      expect(checkInvariants(db, api, TODAY)).toEqual([]);
      expect(checkInbox(db, new Date(clock), MAX_AGE_S)).toEqual([]);
      expect(inboxRepo.get(db, 2)).toMatchObject({ state: "done", decision: "PLACE" });
    } finally {
      db.close();
    }
  });

  it("K24c (review N5) — the same burst where the CAPITAL cap binds before max-open: exactly what fits is placed", async () => {
    const db0 = openDb(dbPath);
    settingsRepo.update(db0, { maxOpenPositions: 50, totalCapital: 60_000 }); // 2 entries of 25 000
    db0.close();
    const c = new Core();
    await c.boot();
    const burst = ["RELIANCE", "TCS", "INFY", "SBIN", "ITC", "HDFCBANK", "RELIANCE", "TCS", "INFY", "SBIN"];
    const res = await Promise.all(burst.map((s, i) => c.post(s, `k24c-${i}`)));
    expect(res.every((r) => r.status === 200)).toBe(true);
    await c.wired.app.worker.idle();
    expect(entries()).toHaveLength(2);
    expect(positionsRepo.deployedCapital(c.db, "live")).toBeLessThanOrEqual(60_000);
    expect(inboxRepo.listByState(c.db, ["done"]).filter((r) => r.reason === "insufficient_capital").length).toBeGreaterThanOrEqual(4);
    invariants(c);
    c.kill();
  });

  it("K24b (audit K24) — 10 alerts in 50 ms, 3 for one symbol, through the real wiring: one entry per symbol; caps hold", async () => {
    const db0 = openDb(dbPath);
    settingsRepo.update(db0, { maxOpenPositions: 4, totalCapital: 100_000 }); // 4 entries of 25 000 at most
    db0.close();
    const c = new Core();
    await c.boot();
    const burst = ["RELIANCE", "RELIANCE", "RELIANCE", "TCS", "INFY", "SBIN", "ITC", "HDFCBANK", "TCS", "INFY"];
    const res = await Promise.all(burst.map((s, i) => c.post(s, `k24b-${i}`)));
    expect(res.every((r) => r.status === 200)).toBe(true);
    await c.wired.app.worker.idle();
    const placed = entries();
    expect(new Set(placed.map((o) => o.symbolname)).size).toBe(placed.length);
    expect(placed.length).toBe(4);
    expect(positionsRepo.deployedCapital(c.db, "live")).toBeLessThanOrEqual(100_000);
    invariants(c);
    c.kill();
  });
});
