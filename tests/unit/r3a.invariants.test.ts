// R3a nit N1 — the inbox invariant (checkInbox) must stay strict: a 'failed' attempt is excused only
// for an alert the auth re-queue put back (auth_requeued=1), and only as the EARLIER of two rows with
// no broker entry id. Anything else is a double decide and must be flagged.

import { describe, it, expect } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { checkInbox } from "../helpers/invariants.ts";

const NOW = new Date("2026-11-30T05:00:00.000Z");

function setup(authRequeued: 0 | 1, positions: { status: string; entry: string | null }[], state = "done", entry: string | null = "E2") {
  const db = openDb(":memory:");
  db.query(
    `INSERT INTO alert_inbox (id, idem_key, received_at, state, decision, entry_order_id, auth_requeued, updated_at)
     VALUES (1, 'k', ?, ?, 'PLACE', ?, ?, ?)`,
  ).run(NOW.toISOString(), state, entry, authRequeued, NOW.toISOString());
  for (const p of positions) {
    db.query("INSERT INTO positions (symbol, qty, product, entry_order_id, status, inbox_id) VALUES ('S1', 1, 'MIS', ?, ?, 1)").run(p.entry, p.status);
  }
  return db;
}

describe("checkInbox — the auth re-queue exception is narrow (N1)", () => {
  it("auth_requeued=0 with 1 failed + 1 open → FLAGGED (a double decide)", () => {
    const db = setup(0, [{ status: "failed", entry: null }, { status: "open", entry: "E2" }]);
    expect(checkInbox(db, NOW, 60).length).toBeGreaterThan(0);
  });

  it("auth_requeued=1 with [failed (no entry id), open] → clean", () => {
    const db = setup(1, [{ status: "failed", entry: null }, { status: "open", entry: "E2" }]);
    expect(checkInbox(db, NOW, 60)).toEqual([]);
  });

  it("auth_requeued=1 but the failed row is the LATER one → flagged", () => {
    const db = setup(1, [{ status: "open", entry: "E2" }, { status: "failed", entry: null }]);
    expect(checkInbox(db, NOW, 60).length).toBeGreaterThan(0);
  });

  it("auth_requeued=1 but the earlier failed row has a broker entry id → flagged", () => {
    const db = setup(1, [{ status: "failed", entry: "E1" }, { status: "open", entry: "E2" }]);
    expect(checkInbox(db, NOW, 60).length).toBeGreaterThan(0);
  });

  it("three rows, or two non-failed rows → flagged", () => {
    expect(checkInbox(setup(1, [{ status: "failed", entry: null }, { status: "failed", entry: null }, { status: "open", entry: "E2" }]), NOW, 60).length).toBeGreaterThan(0);
    expect(checkInbox(setup(1, [{ status: "open", entry: "E1" }, { status: "open", entry: "E2" }]), NOW, 60).length).toBeGreaterThan(0);
  });

  it("a plain alert with ONE failed position (place_failed) is clean", () => {
    expect(checkInbox(setup(0, [{ status: "failed", entry: null }], "failed", null), NOW, 60)).toEqual([]);
  });
});
