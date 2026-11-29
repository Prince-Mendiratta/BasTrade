// Task J.1 — strategyId on the alert contract (TDD).
//
// Covers:
//   1. POST with `strategyId: "chained-lr"` persists positions.strategy_id = 'chained-lr'.
//   2. POST without the field → positions.strategy_id IS NULL.
//   3. Over-long strategyId (>32 chars) is rejected 400 (no position inserted).
//   4. Malformed strategyId (disallowed chars) is rejected 400.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import {
  dayStateRepo,
  angelSessionRepo,
} from "../../src/store/repositories.ts";
import { settledFetch } from "../helpers/settle.ts";

const SECRET = "shared-secret";
const NOW = new Date("2026-05-23T04:30:00.000Z"); // 10:00 IST
const TODAY = "2026-05-23";

function seed(db: Database): void {
  // globalPaperMode is set to 0 (live mode) — keeps J.1's assertions on live-side
  // counters straightforward (it doesn't matter for strategy_id which is mode-agnostic,
  // but a known-live world keeps the fixture minimal).
  db.query(
    `INSERT INTO settings
       (id, kill_switch, max_open_positions, max_daily_loss, total_capital,
        trading_start, trading_end, webhook_secret, global_paper_mode, paper_total_capital)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0, 0)`,
  ).run(SECRET);
  db.query(
    `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct)
     VALUES ('RELIANCE', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0)`,
  ).run();
  db.query(
    `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct)
     VALUES ('TCS', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0)`,
  ).run();
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  angelSessionRepo.set(db, {
    jwtToken: "test-jwt",
    feedToken: "test-feed",
    generatedAt: NOW.toISOString(),
  });
}

describe("POST /webhook — strategyId attribution (J.1)", () => {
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

  const baseAlert = {
    secret: SECRET,
    symbol: "RELIANCE",
    price: 2500,
    barTime: "1716450900",
    action: "BUY",
  };

  function fetchStrategyId(symbol: string): string | null | undefined {
    const row = db
      .query<{ strategy_id: string | null }, [string]>(
        "SELECT strategy_id FROM positions WHERE symbol = ? ORDER BY id DESC LIMIT 1",
      )
      .get(symbol);
    return row?.strategy_id;
  }

  function countPositions(): number {
    return db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions")
      .get()!.n;
  }

  it("alert with strategyId persists it on the position row", async () => {
    const res = await post({ ...baseAlert, strategyId: "chained-lr" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { decision: string };
    expect(body.decision).toBe("PLACE");
    expect(fetchStrategyId("RELIANCE")).toBe("chained-lr");
  });

  it("alert WITHOUT strategyId stores NULL (the 'default' bucket)", async () => {
    const res = await post(baseAlert);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { decision: string };
    expect(body.decision).toBe("PLACE");
    expect(fetchStrategyId("RELIANCE")).toBeNull();
  });

  it("empty-string strategyId is treated as absent (stored as NULL)", async () => {
    const res = await post({ ...baseAlert, strategyId: "" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { decision: string };
    expect(body.decision).toBe("PLACE");
    expect(fetchStrategyId("RELIANCE")).toBeNull();
  });

  it("strategyId longer than 32 chars → 400 (no position inserted)", async () => {
    const res = await post({ ...baseAlert, strategyId: "a".repeat(50) });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("invalid_strategy_id");
    expect(countPositions()).toBe(0);
  });

  it("strategyId with disallowed characters → 400 (no position inserted)", async () => {
    const res = await post({ ...baseAlert, strategyId: "bad chars!" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("invalid_strategy_id");
    expect(countPositions()).toBe(0);
  });

  it("strategyId containing a comma (would break CSV) is rejected by the regex", async () => {
    const res = await post({ ...baseAlert, strategyId: "comma,strat" });
    expect(res.status).toBe(400);
  });

  it("idempotency key is UNCHANGED — second strategy on same symbol+barTime is a duplicate", async () => {
    const r1 = await post({ ...baseAlert, strategyId: "strategy-a" });
    expect(r1.status).toBe(200);
    const r2 = await post({ ...baseAlert, strategyId: "strategy-b" });
    const body2 = (await r2.json()) as { decision: string; reason?: string };
    expect(body2.decision).toBe("SKIP");
    expect(body2.reason).toBe("duplicate");
    // First insert (strategy-a) won; only one position row.
    expect(countPositions()).toBe(1);
    expect(fetchStrategyId("RELIANCE")).toBe("strategy-a");
  });

  it("non-string strategyId (number) is rejected as 400", async () => {
    const res = await post({ ...baseAlert, strategyId: 42 });
    expect(res.status).toBe(400);
  });

  // ── K.4: 'default' is reserved (collides with the null/default bucket in reports) ──

  it("K.4: strategyId='default' is rejected (collides with the report's null bucket)", async () => {
    const res = await post({ ...baseAlert, strategyId: "default" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(body.error).toBe("invalid_strategy_id");
    expect(countPositions()).toBe(0);
  });

  it("K.4: strategyId='Default' (case-insensitive) is rejected too", async () => {
    const res = await post({ ...baseAlert, strategyId: "Default" });
    expect(res.status).toBe(400);
  });

  it("K.4: strategyId='DEFAULT' (uppercase) is rejected too", async () => {
    const res = await post({ ...baseAlert, strategyId: "DEFAULT" });
    expect(res.status).toBe(400);
  });

  it("K.4: literal-null strategyId is treated identically to absent (stored as NULL)", async () => {
    const res = await post({ ...baseAlert, strategyId: null });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { decision: string };
    expect(body.decision).toBe("PLACE");
    expect(fetchStrategyId("RELIANCE")).toBeNull();
  });
});
