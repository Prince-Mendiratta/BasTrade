// Task 1.3 — Idempotency gate + real engine inputs (webhook integration).
// Written BEFORE implementation (TDD: red → green).
//
// Covers:
//   1. The dedup gate: posting the SAME alert (symbol+action+barTime) twice places
//      exactly one order + persists exactly one position; the second is SKIP `duplicate`.
//   2. A different barTime is NOT a duplicate (the key includes barTime).
//   3. End-to-end gauntlet skips wired from REAL repo state (kill_switch_off,
//      stopped_out_today) prevent an order via the webhook.
//   4. Real openPositions are assembled from positionsRepo (a 2nd symbol after one
//      open position respects max_open_positions).
//   5. Unknown symbol (no warm LTP) fails safe to outside_price_band — never trades.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import {
  settingsRepo,
  lockoutRepo,
  dayStateRepo,
  angelSessionRepo,
} from "../../src/store/repositories.ts";
import { settledFetch } from "../helpers/settle.ts";

const SECRET = "shared-secret";
// 04:30 UTC = 10:00 IST — inside trading hours; same calendar day as the lockout dates.
const NOW = new Date("2026-05-23T04:30:00.000Z");
const TODAY = "2026-05-23";

function seed(db: Database): void {
  db.query(
    // J.2 — global_paper_mode=0 keeps live semantics (this test predates per-mode isolation
    // and was implicitly testing the live lane). The schema default is now 1 (fail-safe).
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0)`,
  ).run(SECRET);
  db.query(
    `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct)
     VALUES ('RELIANCE', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0)`,
  ).run();
  db.query(
    `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct)
     VALUES ('TCS', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0)`,
  ).run();
  // Today's capital must be confirmed for the gauntlet to allow trading.
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  // A valid daily session must exist for the webhook session gate to allow trading.
  angelSessionRepo.set(db, {
    jwtToken: "test-jwt",
    feedToken: "test-feed",
    generatedAt: NOW.toISOString(),
  });
}

describe("POST /webhook — idempotency + real engine inputs", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    broker.setLtp("RELIANCE", 2500);
    broker.setLtp("TCS", 3500);
    fetch = settledFetch(createApp({ broker, db, now: () => NOW }), db);
  });

  afterEach(() => db.close());

  function post(body: unknown): Promise<Response> {
    return fetch(
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  const alert = {
    secret: SECRET,
    symbol: "RELIANCE",
    price: 2500,
    barTime: "1716450900",
    action: "BUY",
  };

  function countMarketBuys(): number {
    return broker.getOrders().filter((o) => o.type === "MARKET_BUY").length;
  }

  function countOpenPositions(): number {
    return db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status='open'")
      .get()!.n;
  }

  function countPendingPositions(): number {
    return db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status='pending'")
      .get()!.n;
  }

  /** Fill the most recent OPEN MARKET_BUY at `price` (drives the event-driven fill). */
  async function fillLatestEntry(price: number): Promise<void> {
    const entries = broker.getOrders().filter((o) => o.type === "MARKET_BUY" && o.status === "OPEN");
    const last = entries[entries.length - 1]!;
    await broker.markFilled(last.id, price);
  }

  it("first POST places an order + a pending position; the fill opens it", async () => {
    const res = await post(alert);
    const body = (await res.json()) as { decision: string };
    expect(body.decision).toBe("PLACE");
    expect(countMarketBuys()).toBe(1);
    // Event-driven: the webhook records a pending position; the fill (below) opens it.
    expect(countPendingPositions()).toBe(1);
    expect(countOpenPositions()).toBe(0);

    await fillLatestEntry(2500);
    expect(countOpenPositions()).toBe(1);
    expect(countPendingPositions()).toBe(0);
  });

  it("redacts the shared secret in the audit payload (never persists it in plaintext)", async () => {
    await post(alert);
    const payloads = db
      .query<{ payload: string | null }, []>(
        "SELECT payload FROM audit_log WHERE payload IS NOT NULL",
      )
      .all()
      .map((r) => r.payload ?? "");
    expect(payloads.length).toBeGreaterThan(0);

    // No audit row anywhere may contain the plaintext secret.
    for (const p of payloads) {
      expect(p).not.toContain(SECRET);
    }

    // The body-derived rows (webhook + decision) carry the redacted secret with other
    // fields verbatim. (The `order` row stringifies the OrderIntent, which has no secret.)
    const bodyRows = payloads.filter((p) => p.includes('"secret"'));
    expect(bodyRows.length).toBeGreaterThan(0);
    for (const p of bodyRows) {
      expect(p).toContain('"secret":"***"');
      expect(p).toContain('"symbol":"RELIANCE"');
    }
  });

  it("second identical POST is SKIP duplicate: no 2nd order, still one position", async () => {
    await post(alert);
    const res2 = await post(alert);
    const body2 = (await res2.json()) as { decision: string; reason?: string };

    expect(body2.decision).toBe("SKIP");
    expect(body2.reason).toBe("duplicate");
    expect(countMarketBuys()).toBe(1); // no second order
    expect(countPendingPositions()).toBe(1); // only one position (pending — never filled here)

    // An audit row recorded the duplicate skip.
    const dupRows = db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE reason='duplicate'",
      )
      .get()!.n;
    expect(dupRows).toBeGreaterThanOrEqual(1);
  });

  it("the idempotency key includes barTime: a different bar is NOT a duplicate", async () => {
    await post(alert);
    // Same symbol+action, different barTime → new key → not deduped. But RELIANCE now
    // has an open position, so this is SKIP position_exists (NOT duplicate) — proving
    // the gate let it past the dedup check.
    const res2 = await post({ ...alert, barTime: "1716450960" });
    const body2 = (await res2.json()) as { decision: string; reason?: string };
    expect(body2.decision).toBe("SKIP");
    expect(body2.reason).toBe("position_exists");
  });

  it("kill_switch_off (real settings) prevents an order end-to-end", async () => {
    settingsRepo.update(db, { killSwitch: false });
    const res = await post(alert);
    const body = (await res.json()) as { decision: string; reason?: string };
    expect(body.decision).toBe("SKIP");
    expect(body.reason).toBe("kill_switch_off");
    expect(countMarketBuys()).toBe(0);
  });

  it("stopped_out_today (real lockout repo) prevents an order end-to-end", async () => {
    lockoutRepo.add(db, TODAY, "RELIANCE");
    const res = await post(alert);
    const body = (await res.json()) as { decision: string; reason?: string };
    expect(body.decision).toBe("SKIP");
    expect(body.reason).toBe("stopped_out_today");
    expect(countMarketBuys()).toBe(0);
  });

  it("capital_not_confirmed (real day_state) prevents an order end-to-end", async () => {
    dayStateRepo.update(db, TODAY, { capitalConfirmed: false });
    const res = await post(alert);
    const body = (await res.json()) as { decision: string; reason?: string };
    expect(body.decision).toBe("SKIP");
    expect(body.reason).toBe("capital_not_confirmed");
    expect(countMarketBuys()).toBe(0);
  });

  it("real openPositions feed max_positions: 2nd symbol blocked at the cap", async () => {
    settingsRepo.update(db, { maxOpenPositions: 1 });
    // First places RELIANCE → 1 active (pending) position; a pending entry counts toward the cap.
    await post(alert);
    expect(countPendingPositions()).toBe(1);
    // TCS now hits the cap (1 active >= max 1).
    const res = await post({
      secret: SECRET,
      symbol: "TCS",
      price: 3500,
      barTime: "1716450900",
      action: "BUY",
    });
    const body = (await res.json()) as { decision: string; reason?: string };
    expect(body.decision).toBe("SKIP");
    expect(body.reason).toBe("max_positions");
  });

  it("unknown symbol (no warm LTP) fails safe to outside_price_band, never trades", async () => {
    // INFY has no symbol config — but symbol_not_allowed would fire first. Use a
    // configured symbol with no LTP set: getLtp throws → ltp NaN → band fail-safe.
    db.query(
      `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct)
       VALUES ('WIPRO', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0)`,
    ).run();
    // No broker.setLtp("WIPRO", ...) — feed is cold for it.
    const res = await post({
      secret: SECRET,
      symbol: "WIPRO",
      price: 500,
      barTime: "1716450900",
      action: "BUY",
    });
    const body = (await res.json()) as { decision: string; reason?: string };
    expect(body.decision).toBe("SKIP");
    expect(body.reason).toBe("outside_price_band");
    expect(countMarketBuys()).toBe(0);
  });
});
