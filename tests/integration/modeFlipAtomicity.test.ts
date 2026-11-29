// Batch K.4c — Atomic mode-flip (TDD).
//
// POST /api/symbols/:symbol/mode does TWO writes: (1) symbols.paper_mode flip,
// (2) audit row 'mode_changed:X->Y'. Pre-K.4 they were two separate statements; if the
// audit insert failed (disk full, schema drift, etc.) the mode silently flipped without
// the audit trail. Wrap both in a transaction so either both land or neither does.
//
// Repro: temporarily make the second write throw (monkey-patch auditRepo.append). Call
// the mode-flip endpoint. Assert paper_mode stayed at its old value.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { auditRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { settledFetch } from "../helpers/settle.ts";

const PASSWORD = "atomicity-pw";
const SESSION_SECRET = "atomicity-session";
const SECRET = "shared-secret";
const NOW = new Date("2026-05-23T04:30:00.000Z");

function seed(db: Database): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital,
       trading_start, trading_end, webhook_secret, global_paper_mode, paper_total_capital)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0, 500000)`,
  ).run(SECRET);
  // RELIANCE starts in LIVE mode; we'll try to flip to paper while the audit insert throws.
  db.query(
    `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct,
       band_lower_pct, band_upper_pct, paper_mode)
     VALUES ('RELIANCE', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0, 0)`,
  ).run();
}

describe("K.4 — mode-flip is atomic", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;
  let cookie: string;
  const originalAppend = auditRepo.append;

  beforeEach(async () => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    fetch = settledFetch(createApp({
      broker,
      db,
      now: () => NOW,
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
    }), db);
    const login = await fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  });

  afterEach(() => {
    auditRepo.append = originalAppend;
    db.close();
  });

  it("rolls back paper_mode if the audit insert fails", async () => {
    expect(symbolsRepo.get(db, "RELIANCE")!.paperMode).toBe(false);

    // Inject a failure on the NEXT audit append matching the mode-flip decision.
    auditRepo.append = (
      database,
      type,
      payload,
      decision,
      reason,
      latencyMs,
    ) => {
      if (decision === "MODE_CHANGE") {
        throw new Error("simulated audit failure");
      }
      return originalAppend(database, type, payload, decision, reason, latencyMs);
    };

    const res = await fetch(
      new Request("http://localhost/api/symbols/RELIANCE/mode", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ mode: "paper" }),
      }),
    );
    expect(res.status).toBe(500);

    // The mode flip MUST have been rolled back — paper_mode still 0.
    expect(symbolsRepo.get(db, "RELIANCE")!.paperMode).toBe(false);
  });

  it("commits both writes on the happy path", async () => {
    const res = await fetch(
      new Request("http://localhost/api/symbols/RELIANCE/mode", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ mode: "paper" }),
      }),
    );
    expect(res.status).toBe(200);
    // Both writes landed.
    expect(symbolsRepo.get(db, "RELIANCE")!.paperMode).toBe(true);
    const audit = db
      .query<{ reason: string | null }, []>(
        "SELECT reason FROM audit_log WHERE decision='MODE_CHANGE' ORDER BY id DESC LIMIT 1",
      )
      .get();
    expect(audit?.reason).toBe("mode_changed:live->paper");
  });
});
