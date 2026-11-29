// Task 0.6 — End-to-end webhook skeleton (against MockBroker + in-memory sqlite).
// Written BEFORE implementation (TDD: red → green).
//
// Flow: POST /webhook with a valid alert → decide() returns PLACE → OrderManager places
// the MARKET BUY and records a `pending` position. The fill arrives via the broker's
// order-update stream (driven here by MockBroker.markFilled), which places the protective
// SL/target and promotes the position to `open` → audit_log gets `decision` + `order`.
//
// The full gauntlet/market wiring is Phase 1; this just proves the pipeline runs.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { dayStateRepo, angelSessionRepo } from "../../src/store/repositories.ts";
import { settledFetch } from "../helpers/settle.ts";

const SECRET = "shared-secret";
// Matches the pinned clock below (04:30 UTC = 10:00 IST on 2026-05-23).
const TODAY = "2026-05-23";

function seed(db: Database): void {
  db.query(
    // global_paper_mode=0 → live semantics (matches pre-J.2 implicit assumption). The schema
    // defaults to 1 (fail-safe), so a settings INSERT without this column would run the test
    // in paper mode with paper_total_capital=0 → insufficient_capital.
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0)`,
  ).run(SECRET);

  db.query(
    `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct)
     VALUES ('RELIANCE', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0)`,
  ).run();

  // The full gauntlet now reads real day_state; confirm today's capital so trading is allowed.
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });

  // A valid daily session must exist for the webhook session gate to allow trading.
  angelSessionRepo.set(db, {
    jwtToken: "test-jwt",
    feedToken: "test-feed",
    generatedAt: "2026-05-23T04:30:00.000Z",
  });
}

describe("POST /webhook (skeleton)", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    // Warm LTP so the entry "fills" at this price.
    broker.setLtp("RELIANCE", 2500);
    // Pin the clock inside IST trading hours (04:30 UTC = 10:00 IST) so the gauntlet's
    // trading-hours gate is deterministic regardless of when the suite runs.
    app = createApp({ broker, db, now: () => new Date("2026-05-23T04:30:00.000Z") });
    fetch = settledFetch(app, db);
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

  const validAlert = {
    secret: SECRET,
    symbol: "RELIANCE",
    price: 2500,
    barTime: "1716450900",
    action: "BUY",
  };

  it("places a MARKET BUY for the seeded symbol/qty on a valid alert", async () => {
    const res = await post(validAlert);
    expect(res.status).toBe(200);

    const orders = broker.getOrders();
    const entry = orders.find((o) => o.type === "MARKET_BUY");
    expect(entry).toBeDefined();
    expect(entry!.symbol).toBe("RELIANCE");
    expect(entry!.qty).toBe(10);
    expect(entry!.product).toBe("MIS");
  });

  it("writes audit_log rows of type decision and order", async () => {
    await post(validAlert);

    const decisionRows = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE type='decision'")
      .get();
    const orderRows = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE type='order'")
      .get();

    expect(decisionRows!.n).toBeGreaterThanOrEqual(1);
    expect(orderRows!.n).toBeGreaterThanOrEqual(1);
  });

  it("records a pending position on PLACE, then opens it after the fill arrives", async () => {
    await post(validAlert);
    // Event-driven: the webhook records a pending position; no open one yet.
    expect(
      db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status='pending'").get()!.n,
    ).toBe(1);
    expect(
      db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status='open'").get()!.n,
    ).toBe(0);

    // The broker confirms the entry fill at 2500 → protective OCO placed, position opened.
    const entry = broker.getOrders().find((o) => o.type === "MARKET_BUY")!;
    await broker.markFilled(entry.id, 2500);

    expect(
      db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status='open'").get()!.n,
    ).toBe(1);
  });

  it("skips on a bad secret: no order placed, decision audited", async () => {
    const res = await post({ ...validAlert, secret: "wrong" });
    // R2 — refused before anything is stored: 401 with a generic body (no inbox row, no key).
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "unauthorized" });
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM alert_inbox").get()!.n).toBe(0);
    // Review M1: no write on the request path; the audit row is coalesced off it (timer / drain).
    const badSecretRows = () =>
      db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE type='decision' AND reason='bad_secret'").get()!.n;
    expect(badSecretRows()).toBe(0);
    app.rejects.flush();
    expect(badSecretRows()).toBe(1);

    const orders = broker.getOrders().filter((o) => o.type === "MARKET_BUY");
    expect(orders.length).toBe(0);

    const orderRows = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE type='order'")
      .get();
    expect(orderRows!.n).toBe(0);
  });
});
