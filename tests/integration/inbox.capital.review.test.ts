// Wave 2 R2 review part 2 — capital charge (F1, F2), the worker's staleness / settling /
// classification (F3, F4, F5) and the nits (N1 IMMEDIATE decide+reserve, N2 firedAt skew P1).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp, type AppDeps } from "../../src/server/webhook.ts";
import { reservationCharge } from "../../src/execution/alertWorker.ts";
import { angelSessionRepo, auditRepo, dayStateRepo, inboxRepo, positionsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { Logger, getLogger, setLogger } from "../../src/observability/logger.ts";
import { NIFTY_DEC_SNAPSHOT, reason, runFut } from "../helpers/futures.ts";

const SECRET = "shared-secret";
const T0 = Date.parse("2026-05-23T04:30:00.000Z");
const TODAY = "2026-05-23";
const AT = new Date(T0);

function seed(db: Database, capital = 1_000_000): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 10, 0, ?, '09:15', '15:15', ?, 0)`,
  ).run(capital, SECRET);
  for (const s of ["S1", "S2", "S3"]) symbolsRepo.upsert(db, { symbol: s, enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: AT.toISOString() });
}

let db: Database;
let broker: MockBroker;
let clock: number;
let app: ReturnType<typeof createApp>;
let prevLogger: ReturnType<typeof getLogger>;
const build = (extra: Partial<AppDeps> = {}) =>
  (app = createApp({ broker, db, now: () => new Date(clock), auth: { password: "p", sessionSecret: "s".repeat(32) }, ...extra }));
const post = (symbol: string, barTime: string, over: Record<string, unknown> = {}) =>
  app.fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: SECRET, symbol, price: 2500, barTime, action: "BUY", ...over }) }));
const entries = () => broker.getOrders().filter((o) => o.purpose === "entry");

beforeEach(() => {
  prevLogger = getLogger();
  setLogger(new Logger({ sink: { write: () => {} } }));
  db = openDb(":memory:");
  broker = new MockBroker();
  for (const s of ["S1", "S2", "S3"]) broker.setLtp(s, 2500);
  clock = T0;
});
afterEach(async () => {
  await app?.worker.stop(2000);
  db.close();
  setLogger(prevLogger);
});

describe("F1 — a partial entry fill keeps the reservation for the unfilled remainder (money)", () => {
  it("the reviewer's repro: cap 40k, S1 10 @ 2500 part-fills 4 → S2 (25k) must NOT fit; deployed never exceeds the cap", async () => {
    seed(db, 40_000);
    build();
    await post("S1", "pf");
    await app.worker.idle();
    const e = entries()[0]!;
    await broker.emitOrderUpdate({ orderId: e.id, status: "OPEN", filledQty: 4, avgPrice: 2500, ...(e.ordertag ? { ordertag: e.ordertag } : {}) });
    expect(positionsRepo.getById(db, 1)!.status).toBe("open");
    expect(positionsRepo.deployedCapital(db, "live")).toBe(25_000); // the requested 10, not the filled 4
    await post("S2", "pf");
    await app.worker.idle();
    expect(inboxRepo.get(db, 2)).toMatchObject({ decision: "SKIP", reason: "insufficient_capital" });
    await broker.emitOrderUpdate({ orderId: e.id, status: "FILLED", filledQty: 10, avgPrice: 2500, ...(e.ordertag ? { ordertag: e.ordertag } : {}) });
    expect(positionsRepo.deployedCapital(db, "live")).toBe(25_000);
    expect(positionsRepo.deployedCapital(db, "live")).toBeLessThanOrEqual(40_000);
  });

  it("EQ: the charge is max(reservation, requested qty x fill) until close, then released", () => {
    const id = positionsRepo.insertPending(db, { symbol: "S1", qty: 10, product: "MIS", entryOrderId: "E1", slPct: 1, targetPct: 2, mode: "live", capitalCharge: 25_000 });
    // A partial fill of 4 at a HIGHER price: the requested 10 at that price is now the charge.
    positionsRepo.promoteToOpen(db, id, { qty: 4, entryPrice: 2600, slPrice: 2574, targetPrice: 2652, slOrderId: "s", targetOrderId: "t", openedAt: AT });
    expect(positionsRepo.deployedCapital(db, "live")).toBe(26_000);
    positionsRepo.growFill(db, id, 10, 2550); // full, at a lower average: never below the reservation
    expect(positionsRepo.deployedCapital(db, "live")).toBe(26_000);
    positionsRepo.close(db, id, "target", 100, AT);
    expect(positionsRepo.deployedCapital(db, "live")).toBe(0);
  });
});

describe("F2 — capital_charge follows the engine's semantics (FUT = margin, EQ = notional)", () => {
  it("(a) the worker reserves the intent's capitalCharge when the engine sized it, else qty x LTP", () => {
    const eq: OrderIntent = { symbol: "S1", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };
    expect(reservationCharge(eq, 2500)).toBe(25_000);
    expect(reservationCharge({ ...eq, symbol: "NIFTY1!", qty: 65, lots: 1, lotSize: 65, capitalCharge: 209_000 }, 25_700)).toBe(209_000);
  });

  it("(b) a FUT row keeps its reserved MARGIN through partial and full fills (never rewritten to notional)", () => {
    const id = positionsRepo.insertPending(db, { symbol: "BANKNIFTY1!", qty: 60, product: "MIS", entryOrderId: "F1", slPct: 1, targetPct: 2, mode: "live", capitalCharge: 150_000, instrument: { ...NIFTY_DEC_SNAPSHOT, underlying: "BANKNIFTY", token: "999", tradingsymbol: "BANKNIFTY29DEC26FUT", lotSize: 30 } });
    positionsRepo.promoteToOpen(db, id, { qty: 30, entryPrice: 57_000, slPrice: 56_430, targetPrice: 58_140, slOrderId: "s", targetOrderId: "t", openedAt: AT });
    expect(positionsRepo.deployedCapital(db, "live")).toBe(150_000);
    positionsRepo.growFill(db, id, 60, 57_010);
    expect(positionsRepo.deployedCapital(db, "live")).toBe(150_000);
  });

  it("(c) getActive maps capital_charge (+ kind / underlying / lot size) onto OpenPosition, so the engine's margin gate sees it", () => {
    const id = positionsRepo.insertPending(db, { symbol: "BANKNIFTY1!", qty: 30, product: "MIS", entryOrderId: "F1", slPct: 1, targetPct: 2, mode: "live", capitalCharge: 150_000, instrument: { ...NIFTY_DEC_SNAPSHOT, underlying: "BANKNIFTY", token: "999", tradingsymbol: "BANKNIFTY29DEC26FUT", lotSize: 30 } });
    const pending = positionsRepo.getActive(db)[0]!;
    expect(pending).toMatchObject({ kind: "FUT", underlying: "BANKNIFTY", lotSize: 30, capitalCharge: 150_000 });
    positionsRepo.promoteToOpen(db, id, { qty: 30, entryPrice: 57_000, slPrice: 56_430, targetPrice: 58_140, slOrderId: "s", targetOrderId: "t", openedAt: AT });
    const open = positionsRepo.getActive(db);
    expect(open[0]).toMatchObject({ kind: "FUT", underlying: "BANKNIFTY", capitalCharge: 150_000 });
    // The engine: with the open FUT's margin visible, a new NIFTY entry is sized against the budget.
    expect(reason(runFut({ open, settings: { riskBudgetMode: "off", futMarginBudget: 500_000, futLeverageCap: 5 } }))).toBe("PLACE");
    expect(reason(runFut({ open, settings: { riskBudgetMode: "off", futMarginBudget: 300_000, futLeverageCap: 5 } }))).toBe("insufficient_margin");
    // An EQ row reads its notional charge.
    const eq = positionsRepo.insertPending(db, { symbol: "S1", qty: 10, product: "MIS", entryOrderId: "E9", slPct: 1, targetPct: 2, mode: "live", capitalCharge: 25_000 });
    expect(positionsRepo.getActive(db).find((p) => p.symbol === "S1")!.capitalCharge).toBe(25_000);
    void eq;
  });
});

describe("F3 — staleness is re-checked AFTER the readiness await", () => {
  it("a row picked at 50 s whose readiness check takes 30 s is stale at reserve time: no order", async () => {
    seed(db);
    build({
      inbox: { autoStart: false, maxAlertAgeS: 60 },
      ensureLiveEntriesReady: async () => {
        await Bun.sleep(10);
        clock += 30_000;
        return { ready: true };
      },
    });
    await post("S1", "slowready");
    clock += 50_000;
    app.worker.start();
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "stale", reason: "stale" });
    expect(entries()).toHaveLength(0);
  });
});

describe("F4 — a 'processing' row settles as soon as its position does", () => {
  it("no new alert needed: the worker re-checks unresolved processing rows on its own", async () => {
    seed(db);
    build({ inbox: { autoStart: false, holdRetryMs: 20 } });
    const { id } = inboxRepo.insert(db, { traceId: null, idemKey: "p", receivedAt: AT, receivedUs: null, sourceIp: null, body: null, symbol: "S1", action: "BUY", barTime: "p", price: 2500, strategyId: null, firedAt: null });
    const pid = positionsRepo.insertPending(db, { symbol: "S1", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live", capitalCharge: 25_000, inboxId: id });
    inboxRepo.markProcessing(db, id, { positionId: pid, mode: "live", at: AT });
    app.worker.start();
    await app.worker.idle();
    expect(inboxRepo.get(db, id)!.state).toBe("processing");
    positionsRepo.attachEntryOrder(db, pid, "E-FOUND-BY-TAG", "live"); // the supervisor adopted it
    for (let i = 0; i < 100 && inboxRepo.get(db, id)!.state === "processing"; i += 1) await Bun.sleep(10);
    expect(inboxRepo.get(db, id)).toMatchObject({ state: "done", entryOrderId: "E-FOUND-BY-TAG" });
  });
});

describe("F5 — an unexpected exception in the send is classified from the position, never blindly 'failed'", () => {
  it("the entry is at the broker (position has its id) → done; pending without an id → processing; position failed → failed", async () => {
    seed(db);
    build();
    const orig = app.orderManager.sendEntry.bind(app.orderManager);
    let mode: "after_ack" | "before" | "rejected" = "after_ack";
    app.orderManager.sendEntry = async (r) => {
      if (mode === "after_ack") {
        await orig(r);
        throw new Error("bookkeeping glitch after the ack");
      }
      if (mode === "rejected") {
        positionsRepo.markEntryFailed(db, r.positionId, AT);
        throw new Error("odd error, entry known not placed");
      }
      throw new Error("glitch before we know anything");
    };
    await post("S1", "f5a");
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "done", decision: "PLACE" });
    expect(inboxRepo.get(db, 1)!.entryOrderId).toBe(entries()[0]!.id);
    mode = "before";
    await post("S2", "f5b");
    await app.worker.idle();
    expect(inboxRepo.get(db, 2)).toMatchObject({ state: "processing", reason: "entry_unresolved" });
    mode = "rejected";
    await post("S3", "f5c");
    await app.worker.idle();
    expect(inboxRepo.get(db, 3)).toMatchObject({ state: "failed", reason: "place_failed" });
  });
});

describe("N1 — evaluate + reserve run in ONE IMMEDIATE transaction", () => {
  it("a second process holding the write lock with an uncommitted entry: the worker waits and then sees it (no duplicate)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bastrade-r2-n1-"));
    const path = join(dir, "n1.db");
    try {
      db.close();
      db = openDb(path);
      seed(db);
      build({ inbox: { autoStart: false } });
      await post("S1", "n1");
      // Another process: BEGIN IMMEDIATE, insert a pending S1 entry, hold the lock 300 ms, commit.
      const child = Bun.spawn(["bun", join(import.meta.dir, "../helpers/lockHolder.ts"), path, "300"], { stdout: "pipe", stderr: "inherit" });
      const reader = child.stdout.getReader();
      let out = "";
      while (!out.includes("LOCKED")) out += new TextDecoder().decode((await reader.read()).value);
      app.worker.start();
      await app.worker.idle();
      await child.exited;
      expect(inboxRepo.get(db, 1)).toMatchObject({ state: "done", decision: "SKIP", reason: "position_exists" });
      expect(entries()).toHaveLength(0);
    } finally {
      await app.worker.stop(1000);
      db.close();
      db = openDb(":memory:");
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("N2 — repeated firedAt-only staleness (clock skew?) raises a P1", () => {
  it("three alerts fresh by receipt but stale by firedAt → one P1 fired_at_skew", async () => {
    seed(db);
    build({ inbox: { maxAlertAgeS: 60 } });
    for (const s of ["S1", "S2", "S3"]) await post(s, `sk-${s}`, { firedAt: new Date(T0 - 120_000).toISOString() });
    await app.worker.idle();
    expect(inboxRepo.counts(db).stale).toBe(3);
    expect(auditRepo.getAll(db).filter((a) => a.reason === "alert:P1:fired_at_skew")).toHaveLength(1);
  });
});
