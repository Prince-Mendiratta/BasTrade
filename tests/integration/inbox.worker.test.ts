// Wave 2 R2 — the serial "decide + reserve" alert worker (audit 05 R08, R12).
//
//   • arrival order, one row at a time; decide + reserve is ONE synchronous step, so a later alert
//     sees an earlier entry as a pending position (one-per-symbol, max-open) and its capital charge;
//   • 10 concurrent alerts (3 for one symbol, a slow broker) cannot breach any cap;
//   • deployed capital is derived from the positions (a CNC carried overnight still counts);
//   • staleness (MAX_ALERT_AGE_S): a row older than the bound when reached is 'stale', never traded;
//   • live readiness (R1) HOLDS the row (accepted, retried) instead of refusing it;
//   • a cold LTP right after a restart is held for the warm-up window instead of skipped;
//   • a crashed 'processing' row is settled from its position, never re-decided or re-placed.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import type { OrderSpec, PlacedOrder } from "../../src/broker/types.ts";
import { createApp, type AppDeps } from "../../src/server/webhook.ts";
import {
  angelSessionRepo,
  auditRepo,
  dayStateRepo,
  inboxRepo,
  positionsRepo,
  settingsRepo,
  symbolsRepo,
} from "../../src/store/repositories.ts";

const SECRET = "shared-secret";
const T0 = Date.parse("2026-05-23T04:30:00.000Z"); // 10:00 IST
const TODAY = "2026-05-23";
const SYMBOLS = ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"];

/** A broker whose entry placements take a while (the window in which R12's races happened). */
class SlowBroker extends MockBroker {
  delayMs = 25;
  override async placeOrder(spec: OrderSpec): Promise<PlacedOrder> {
    if (spec.purpose === "entry") await Bun.sleep(this.delayMs);
    const r = await super.placeOrder(spec);
    if (spec.mode !== "paper") return r;
    // The PaperBroker mints "paper-*" ids (the order manager derives the lane from the prefix).
    const internal = (this as unknown as { orders: { id: string }[] }).orders.find((o) => o.id === r.orderId);
    if (internal) internal.id = `paper-${r.orderId}`;
    return { ...r, orderId: `paper-${r.orderId}` };
  }
}

function seed(db: Database, opts: { maxOpen?: number; capital?: number } = {}): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode, paper_total_capital)
     VALUES (1, 1, ?, 0, ?, '09:15', '15:15', ?, 0, 1000000)`,
  ).run(opts.maxOpen ?? 5, opts.capital ?? 1_000_000, SECRET);
  for (const s of SYMBOLS) {
    symbolsRepo.upsert(db, { symbol: s, enabled: true, product: "CNC", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
  }
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "jwt", feedToken: "feed", generatedAt: new Date(T0).toISOString() });
}

const entries = (b: MockBroker) => b.getOrders().filter((o) => o.purpose === "entry");

describe("alert worker", () => {
  let db: Database;
  let broker: SlowBroker;
  let clock: number;
  let app: ReturnType<typeof createApp>;

  function build(extra: Partial<AppDeps> = {}): ReturnType<typeof createApp> {
    app = createApp({ broker, db, now: () => new Date(clock), auth: { password: "p", sessionSecret: "s".repeat(32) }, ...extra });
    return app;
  }
  const post = (symbol: string, barTime: string, over: Record<string, unknown> = {}) =>
    app.fetch(
      new Request("http://localhost/webhook", {
        method: "POST",
        body: JSON.stringify({ secret: SECRET, symbol, price: 2500, barTime, action: "BUY", ...over }),
      }),
    );

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new SlowBroker();
    for (const s of SYMBOLS) broker.setLtp(s, 2500);
    clock = T0;
  });
  afterEach(async () => {
    await app?.worker.stop(2000);
    db.close();
  });

  it("processes rows serially in arrival order: a later alert sees the earlier PENDING entry", async () => {
    seed(db);
    build();
    await post("S1", "a");
    await post("S2", "a");
    await post("S1", "b"); // same symbol, a different bar — the first entry is still pending
    await app.worker.idle();
    expect(inboxRepo.listByState(db, ["done"]).map((r) => [r.symbol, r.decision, r.reason])).toEqual([
      ["S1", "PLACE", null],
      ["S2", "PLACE", null],
      ["S1", "SKIP", "position_exists"],
    ]);
    expect(entries(broker).map((o) => o.symbol)).toEqual(["S1", "S2"]);
  });

  it("10 alerts at once (3 for one symbol, a slow broker) cannot breach one-per-symbol, max-open or capital", async () => {
    // Capital fits 4 entries of 10 x 2500 = 25 000; max-open is 5; 8 distinct symbols + 2 repeats.
    seed(db, { maxOpen: 5, capital: 100_000 });
    build();
    const burst = ["S1", "S1", "S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"].map((s, i) => post(s, `burst${i}`));
    const responses = await Promise.all(burst);
    expect(responses.map((r) => r.status)).toEqual(Array(10).fill(200));
    await app.worker.idle();
    const placed = entries(broker);
    // One entry per symbol at most…
    expect(new Set(placed.map((o) => o.symbol)).size).toBe(placed.length);
    // …at most max-open, and the reserved capital never exceeds the cap.
    expect(placed.length).toBeLessThanOrEqual(5);
    expect(placed.length).toBe(4);
    expect(positionsRepo.deployedCapital(db, "live")).toBeLessThanOrEqual(100_000);
    const reasons = inboxRepo.listByState(db, ["done"]).filter((r) => r.decision === "SKIP").map((r) => r.reason);
    expect(reasons.filter((r) => r === "position_exists")).toHaveLength(2);
    expect(reasons.filter((r) => r === "insufficient_capital")).toHaveLength(4);
  });

  it("the max-open cap counts pending entries (no fill needed)", async () => {
    seed(db, { maxOpen: 2 });
    build();
    for (const s of ["S1", "S2", "S3"]) await post(s, "m");
    await app.worker.idle();
    expect(entries(broker)).toHaveLength(2);
    expect(inboxRepo.get(db, 3)).toMatchObject({ decision: "SKIP", reason: "max_positions" });
  });

  it("BUG FIX — a CNC position carried from yesterday still counts against today's capital", async () => {
    seed(db, { capital: 40_000 });
    // Yesterday's CNC entry, still held (open) — today's day_state.deployed_capital is 0.
    const id = positionsRepo.insertPending(db, { symbol: "S1", qty: 10, product: "CNC", entryOrderId: "yday-1", slPct: 1, targetPct: 2, mode: "live", capitalCharge: 25_000 });
    positionsRepo.promoteToOpen(db, id, { qty: 10, entryPrice: 2500, slPrice: 2475, targetPrice: 2550, slOrderId: "s", targetOrderId: "t", openedAt: new Date(T0 - 86_400_000) });
    expect(dayStateRepo.get(db, TODAY)!.deployedCapital).toBe(0);
    build();
    await post("S2", "c"); // 25 000 more would need 50 000 of a 40 000 cap
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ decision: "SKIP", reason: "insufficient_capital" });
    expect(entries(broker)).toHaveLength(0);
  });

  it("per-mode separation holds: a pending PAPER entry does not consume LIVE capital", async () => {
    seed(db, { capital: 30_000 });
    symbolsRepo.upsert(db, { symbol: "S1", enabled: true, product: "CNC", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50, paperMode: true });
    build();
    await post("S1", "p"); // paper, reserves 25 000 of PAPER capital
    await post("S2", "p"); // live, 25 000 of a 30 000 live cap: fits
    await app.worker.idle();
    expect(positionsRepo.deployedCapital(db, "paper")).toBe(25_000);
    expect(positionsRepo.deployedCapital(db, "live")).toBe(25_000);
    expect(inboxRepo.listByState(db, ["done"]).map((r) => [r.mode, r.decision])).toEqual([
      ["paper", "PLACE"],
      ["live", "PLACE"],
    ]);
  });

  it("staleness: a row older than MAX_ALERT_AGE_S when the worker reaches it is 'stale' — audited (P2), never traded", async () => {
    seed(db);
    build({ inbox: { autoStart: false, maxAlertAgeS: 60 } });
    await post("S1", "old");
    await post("S2", "young");
    clock += 30_000;
    // Make the first row look 61 s old by rewinding its receipt.
    db.query("UPDATE alert_inbox SET received_at = ? WHERE id = 1").run(new Date(clock - 61_000).toISOString());
    app.worker.start();
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "stale", decision: "SKIP", reason: "stale" });
    expect(inboxRepo.get(db, 2)).toMatchObject({ state: "done", decision: "PLACE" });
    expect(entries(broker).map((o) => o.symbol)).toEqual(["S2"]);
    expect(auditRepo.getAll(db).filter((a) => a.reason === "alert:P2:alert_stale")).toHaveLength(1);
  });

  it("staleness also applies to TradingView's own fire time (firedAt), when it is plausible", async () => {
    seed(db);
    build({ inbox: { maxAlertAgeS: 60 } });
    await post("S1", "f1", { firedAt: new Date(T0 - 90_000).toISOString() }); // fired 90 s ago
    await post("S2", "f2", { firedAt: new Date(T0 - 2_000).toISOString() });
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)!.state).toBe("stale");
    expect(inboxRepo.get(db, 2)!.state).toBe("done");
  });

  it("R1 readiness HOLDS a live row (accepted, retried) — then places it once ready", async () => {
    seed(db);
    let ready: { ready: true } | { ready: false; reason: string } = { ready: false, reason: "tag_sequence_unverified" };
    build({ ensureLiveEntriesReady: async () => ready, inbox: { holdRetryMs: 20 } });
    const res = await post("S1", "h");
    expect(res.status).toBe(200);
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "received", heldReason: "tag_sequence_unverified" });
    expect(entries(broker)).toHaveLength(0);
    ready = { ready: true };
    for (let i = 0; i < 50 && inboxRepo.get(db, 1)!.state === "received"; i += 1) await Bun.sleep(10);
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "done", decision: "PLACE" });
    expect(entries(broker)).toHaveLength(1);
    // The first hold is audited once (no spam on the retries).
    expect(auditRepo.getAll(db).filter((a) => a.decision === "HOLD")).toHaveLength(1);
  });

  it("a held row goes stale once older than the bound — no late entry", async () => {
    seed(db);
    build({ ensureLiveEntriesReady: async () => ({ ready: false, reason: "session_stale" }), inbox: { holdRetryMs: 20, maxAlertAgeS: 60 } });
    await post("S1", "hs");
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)!.state).toBe("received");
    expect(auditRepo.getAll(db).filter((a) => a.reason === "alert:P1:live_refused_session_stale")).toHaveLength(1);
    clock += 61_000;
    for (let i = 0; i < 50 && inboxRepo.get(db, 1)!.state === "received"; i += 1) await Bun.sleep(10);
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "stale", reason: "stale" });
    expect(entries(broker)).toHaveLength(0);
  });

  it("a held live row does not block another symbol, but keeps a later row of ITS symbol behind it", async () => {
    seed(db);
    symbolsRepo.upsert(db, { symbol: "S2", enabled: true, product: "CNC", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50, paperMode: true });
    let ready = false;
    build({ ensureLiveEntriesReady: async () => ready, inbox: { holdRetryMs: 20 } });
    await post("S1", "x1"); // live → held
    await post("S2", "x1"); // paper → no readiness needed
    await post("S1", "x2"); // live, same symbol → waits behind x1 (arrival order)
    await app.worker.idle();
    expect(inboxRepo.get(db, 2)).toMatchObject({ state: "done", decision: "PLACE" });
    expect(inboxRepo.get(db, 1)!.state).toBe("received");
    expect(inboxRepo.get(db, 3)!.state).toBe("received");
    ready = true;
    for (let i = 0; i < 50 && inboxRepo.get(db, 3)!.state === "received"; i += 1) await Bun.sleep(10);
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ decision: "PLACE" });
    expect(inboxRepo.get(db, 3)).toMatchObject({ decision: "SKIP", reason: "position_exists" });
  });

  it("right after a (re)start, a cold LTP holds the row for the warm-up window instead of skipping it", async () => {
    seed(db);
    const cold = new SlowBroker();
    broker = cold;
    build({ inbox: { ltpWarmupMs: 5_000, holdRetryMs: 20 } });
    await post("S1", "w");
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "received", heldReason: "ltp_cold" });
    cold.setLtp("S1", 2500); // the feed's first tick
    for (let i = 0; i < 50 && inboxRepo.get(db, 1)!.state === "received"; i += 1) await Bun.sleep(10);
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "done", decision: "PLACE" });
  });

  it("outside the warm-up window a cold LTP fails safe exactly as before (outside_price_band)", async () => {
    seed(db);
    broker = new SlowBroker();
    build({ inbox: { ltpWarmupMs: 0 } });
    await post("S1", "w0");
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "done", decision: "SKIP", reason: "outside_price_band" });
  });

  it("an ambiguous entry outcome leaves the row 'processing' (R1 resolves it by tag; it is never re-sent)", async () => {
    seed(db);
    build({ inbox: { holdRetryMs: 20 } });
    broker.timeoutNextPlace("entry", { accepted: false });
    broker.failNextOrderBookReads(99); // the tag lookup proves nothing → unresolved
    // A fast lookup: the app's order manager uses the default 3 reads; make them instant.
    await post("S1", "u");
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "processing", decision: "PLACE", reason: "entry_unresolved" });
    expect(positionsRepo.getById(db, 1)!.status).toBe("pending");
    expect(entries(broker)).toHaveLength(0);
  }, 15_000);

  it("on start, crashed 'processing' rows are settled from their positions — never re-decided or re-placed", async () => {
    seed(db);
    build({ inbox: { autoStart: false } });
    const at = new Date(T0);
    const mk = (symbol: string, key: string, pos: { entryOrderId: string | null; failed?: boolean }) => {
      const { id } = inboxRepo.insert(db, { traceId: null, idemKey: key, receivedAt: at, receivedUs: null, sourceIp: null, body: null, symbol, action: "BUY", barTime: key, price: 2500, strategyId: null, firedAt: null });
      const pid = positionsRepo.insertPending(db, { symbol, qty: 10, product: "CNC", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live", capitalCharge: 25_000, inboxId: id });
      if (pos.entryOrderId) positionsRepo.attachEntryOrder(db, pid, pos.entryOrderId, "live");
      if (pos.failed) positionsRepo.markEntryFailed(db, pid, at);
      inboxRepo.markProcessing(db, id, { positionId: pid, mode: "live", at });
      return id;
    };
    const acked = mk("S1", "p1", { entryOrderId: "E-ADOPTED" });
    const failed = mk("S2", "p2", { entryOrderId: null, failed: true });
    const open = mk("S3", "p3", { entryOrderId: null });
    app.worker.start();
    await app.worker.idle();
    expect(inboxRepo.get(db, acked)).toMatchObject({ state: "done", entryOrderId: "E-ADOPTED" });
    expect(inboxRepo.get(db, failed)).toMatchObject({ state: "failed", reason: "entry_failed" });
    expect(inboxRepo.get(db, open)).toMatchObject({ state: "processing", reason: "entry_unresolved" });
    expect(broker.getOrders()).toHaveLength(0); // nothing re-placed
  });

  it("worker.stop drains: the in-flight entry send completes and is recorded; no new rows are picked", async () => {
    seed(db);
    broker.delayMs = 150;
    build();
    await post("S1", "d1");
    await Bun.sleep(30); // the worker has reserved S1 and is inside the slow broker call
    expect(app.worker.inFlight()).toBe(1);
    const stopped = app.worker.stop(2_000);
    await post("S2", "d2"); // accepted during the drain: stays in the inbox for the next boot
    expect(await stopped).toBe(true);
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "done", decision: "PLACE" });
    expect(inboxRepo.get(db, 2)!.state).toBe("received");
    expect(entries(broker).map((o) => o.symbol)).toEqual(["S1"]);
  });

  it("settings vanishing mid-flight fails the row loudly (not a trading skip)", async () => {
    seed(db);
    build({ inbox: { autoStart: false } });
    await post("S1", "s");
    db.exec("DELETE FROM settings");
    app.worker.start();
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "failed", reason: "settings_missing" });
    settingsRepo.ensureDefault(db);
  });
});
