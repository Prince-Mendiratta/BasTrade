// Wave 2 R2 — store layer for the durable alert inbox and the derived deployed capital.
//   • alert_inbox: the UNIQUE idempotency key is the dedup gate; the state machine only moves
//     forward (received → processing → done | failed | stale; a terminal row never changes).
//   • positions.capital_charge: written at the reservation, re-written at the fill / a growth;
//     deployed capital = Σ over the lane's pending + open rows, so it survives the day rollover
//     (the pre-R2 day_state counter restarted at 0 each morning: a CNC carried overnight vanished).
//   • the migration adds the columns to an old on-disk DB and backfills open rows, idempotently.

import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { dayStateRepo, idempotencyRepo, inboxRepo, positionsRepo, type InboxInsert } from "../../src/store/repositories.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";

const AT = new Date("2026-11-30T05:30:00.000Z");

function alert(key: string, over: Partial<InboxInsert> = {}): InboxInsert {
  return {
    traceId: "T1",
    idemKey: key,
    receivedAt: AT,
    receivedUs: AT.getTime() * 1000,
    sourceIp: "52.89.214.238",
    body: '{"secret":"***"}',
    symbol: "RELIANCE",
    action: "BUY",
    barTime: "b1",
    price: 2500,
    strategyId: null,
    firedAt: null,
    ...over,
  };
}

describe("alert_inbox repository", () => {
  it("insert is the dedup gate: a second insert of the same key returns the SAME id as a duplicate", () => {
    const db = openDb(":memory:");
    const a = inboxRepo.insert(db, alert("RELIANCE:BUY:b1"));
    expect(a).toEqual({ id: 1, duplicate: false });
    expect(inboxRepo.insert(db, alert("RELIANCE:BUY:b1", { traceId: "T2" }))).toEqual({ id: 1, duplicate: true });
    expect(inboxRepo.insert(db, alert("RELIANCE:BUY:b2"))).toEqual({ id: 2, duplicate: false });
    const row = inboxRepo.get(db, 1)!;
    expect(row).toMatchObject({ state: "received", traceId: "T1", symbol: "RELIANCE", action: "BUY", price: 2500, sourceIp: "52.89.214.238", attempts: 0 });
  });

  it("a key already in the pre-R2 idempotency table is still a duplicate (no re-trade across the upgrade)", () => {
    const db = openDb(":memory:");
    idempotencyRepo.tryInsert(db, "RELIANCE:BUY:old");
    expect(inboxRepo.insert(db, alert("RELIANCE:BUY:old")).duplicate).toBe(true);
    expect(inboxRepo.counts(db).received).toBe(0);
  });

  it("an unusable price is stored NULL and reads back NaN (decide() then fails safe)", () => {
    const db = openDb(":memory:");
    const { id } = inboxRepo.insert(db, alert("k", { price: NaN }));
    expect(Number.isNaN(inboxRepo.get(db, id)!.price)).toBe(true);
  });

  it("the state machine only moves forward; hold keeps a row received and counts the attempt", () => {
    const db = openDb(":memory:");
    const { id } = inboxRepo.insert(db, alert("k1"));
    inboxRepo.hold(db, id, "tag_sequence_unverified", AT);
    expect(inboxRepo.get(db, id)).toMatchObject({ state: "received", heldReason: "tag_sequence_unverified", attempts: 1 });
    expect(inboxRepo.markProcessing(db, id, { positionId: 7, mode: "live", at: AT })).toBe(true);
    expect(inboxRepo.get(db, id)).toMatchObject({ state: "processing", decision: "PLACE", positionId: 7, mode: "live", heldReason: null });
    expect(inboxRepo.markProcessing(db, id, { positionId: 8, mode: "live", at: AT })).toBe(false); // not 'received' any more
    expect(inboxRepo.finish(db, id, { state: "done", decision: "PLACE", reason: null, at: AT, entryOrderId: "E1" })).toBe(true);
    expect(inboxRepo.get(db, id)).toMatchObject({ state: "done", entryOrderId: "E1", positionId: 7 });
    // Terminal: nothing moves it again.
    expect(inboxRepo.finish(db, id, { state: "failed", decision: "PLACE", reason: "x", at: AT })).toBe(false);
    expect(inboxRepo.get(db, id)!.state).toBe("done");
  });

  it("listByState is arrival order; counts covers every state; recent is newest first", () => {
    const db = openDb(":memory:");
    for (const k of ["a", "b", "c"]) inboxRepo.insert(db, alert(k));
    inboxRepo.finish(db, 2, { state: "stale", decision: "SKIP", reason: "stale", at: AT });
    expect(inboxRepo.listByState(db, ["received"]).map((r) => r.id)).toEqual([1, 3]);
    expect(inboxRepo.counts(db)).toEqual({ received: 2, processing: 0, done: 0, failed: 0, stale: 1 });
    expect(inboxRepo.recent(db, 2).map((r) => r.id)).toEqual([3, 2]);
  });
});

describe("derived deployed capital (positions.capital_charge)", () => {
  const pending = (db: Database, symbol: string, charge: number | null, mode: "live" | "paper" = "live") =>
    positionsRepo.insertPending(db, { symbol, qty: 10, product: "CNC", entryOrderId: null, slPct: 1, targetPct: 2, mode, capitalCharge: charge });

  it("pending rows count their reservation; open rows count qty x fill; closed / failed rows count nothing; lanes are separate", () => {
    const db = openDb(":memory:");
    const a = pending(db, "A", 25_000);
    const b = pending(db, "B", 10_000);
    pending(db, "P", 99_000, "paper");
    expect(positionsRepo.deployedCapital(db, "live")).toBe(35_000);
    expect(positionsRepo.deployedCapital(db, "paper")).toBe(99_000);
    // The fill replaces the reservation with the real notional.
    positionsRepo.promoteToOpen(db, a, { qty: 10, entryPrice: 2600, slPrice: 2574, targetPrice: 2652, slOrderId: "s", targetOrderId: "t", openedAt: AT });
    expect(positionsRepo.deployedCapital(db, "live")).toBe(26_000 + 10_000);
    // A failed entry (never at the broker) releases its reservation.
    positionsRepo.markEntryFailed(db, b, AT);
    expect(positionsRepo.deployedCapital(db, "live")).toBe(26_000);
    // A partial-fill growth re-charges at the new average.
    positionsRepo.growFill(db, a, 12, 2610);
    expect(positionsRepo.deployedCapital(db, "live")).toBeCloseTo(12 * 2610, 6);
    positionsRepo.close(db, a, "target", 100, AT);
    expect(positionsRepo.deployedCapital(db, "live")).toBe(0);
  });

  it("BUG FIX — a CNC position carried overnight still counts on the next day (the day_state counter restarts at 0)", () => {
    const db = openDb(":memory:");
    const id = pending(db, "CARRY", 25_000);
    positionsRepo.promoteToOpen(db, id, { qty: 10, entryPrice: 2500, slPrice: 2475, targetPrice: 2550, slOrderId: "s", targetOrderId: "t", openedAt: AT });
    const tomorrow = dayStateRepo.ensureToday(db, "2026-12-01");
    expect(tomorrow.deployedCapital).toBe(0); // the old figure: the carried position has vanished
    expect(positionsRepo.deployedCapital(db, "live")).toBe(25_000); // the derived figure keeps it
  });

  it("a pending row with no known reservation (legacy / cold LTP) counts 0 until its fill", () => {
    const db = openDb(":memory:");
    pending(db, "X", null);
    expect(positionsRepo.deployedCapital(db, "live")).toBe(0);
  });
});

describe("migration (old on-disk shape)", () => {
  it("adds capital_charge + inbox_id + alert_inbox to a pre-R2 DB, backfills OPEN rows only, idempotently", () => {
    const dir = mkdtempSync(join(tmpdir(), "bastrade-r2-mig-"));
    try {
      const path = join(dir, "old.db");
      // Build a DB with today's schema, then strip the R2 additions to get the pre-R2 shape.
      const seed = openDb(path);
      seed.exec("DROP TABLE alert_inbox");
      seed.exec("DROP INDEX IF EXISTS idx_positions_inbox_id");
      seed.exec("ALTER TABLE positions DROP COLUMN inbox_id");
      seed.exec("ALTER TABLE positions DROP COLUMN capital_charge");
      seed.query("INSERT INTO positions (symbol, qty, product, entry_price, status, mode) VALUES ('OPEN1', 10, 'CNC', 2500, 'open', 'live')").run();
      seed.query("INSERT INTO positions (symbol, qty, product, entry_price, status, mode) VALUES ('GONE', 5, 'MIS', 100, 'closed', 'live')").run();
      seed.query("INSERT INTO positions (symbol, qty, product, status, mode) VALUES ('PEND', 3, 'MIS', 'pending', 'live')").run();
      seed.close();

      for (let pass = 0; pass < 2; pass += 1) {
        const db = openDb(path);
        const cols = db.query<{ name: string }, []>("PRAGMA table_info(positions)").all().map((r) => r.name);
        expect(cols).toContain("capital_charge");
        expect(cols).toContain("inbox_id");
        const charges = db
          .query<{ symbol: string; c: number | null }, []>("SELECT symbol, capital_charge AS c FROM positions ORDER BY id")
          .all();
        expect(charges).toEqual([
          { symbol: "OPEN1", c: 25_000 },
          { symbol: "GONE", c: null },
          { symbol: "PEND", c: null },
        ]);
        expect(positionsRepo.deployedCapital(db, "live")).toBe(25_000);
        expect(inboxRepo.counts(db).received).toBe(0);
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("OrderManager.reserveEntry / sendEntry (the split placeEntry)", () => {
  it("reserveEntry commits the pending row (with its capital charge + inbox link) and the entry intent WITHOUT any broker call", async () => {
    const db = openDb(":memory:");
    const broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500);
    const mgr = new OrderManager(broker, db, () => AT);
    const r = mgr.reserveEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" }, { capitalCharge: 25_010, inboxId: 42 });
    expect(broker.getOrders()).toHaveLength(0);
    const row = db.query<{ status: string; capital_charge: number; inbox_id: number }, [number]>("SELECT status, capital_charge, inbox_id FROM positions WHERE id = ?").get(r.positionId)!;
    expect(row).toEqual({ status: "pending", capital_charge: 25_010, inbox_id: 42 });
    expect(db.query<{ state: string; ordertag: string }, [number]>("SELECT state, ordertag FROM orders WHERE id = ?").get(r.intentId)).toEqual({ state: "intent", ordertag: r.ordertag });
    expect(positionsRepo.getByInboxId(db, 42)!.id).toBe(r.positionId);
    const { entryOrderId } = await mgr.sendEntry(r);
    expect(broker.getOrders().map((o) => o.id)).toEqual([entryOrderId]);
  });

  it("placeEntry (reserve + send) charges qty x the warm LTP by default", async () => {
    const db = openDb(":memory:");
    const broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500);
    const mgr = new OrderManager(broker, db, () => AT);
    const { positionId } = await mgr.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });
    expect(db.query<{ c: number }, [number]>("SELECT capital_charge AS c FROM positions WHERE id = ?").get(positionId)!.c).toBe(25_000);
  });
});
