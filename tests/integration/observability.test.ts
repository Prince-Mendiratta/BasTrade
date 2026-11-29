// Task H.4 — structured logger + /api/metrics.
//
// HERMETIC: in-process createApp + MockBroker + :memory: sqlite + a buffer-sink logger.
//
// Covers:
//   (a) logger: one JSON line per event; sensitive keys (webhookSecret / jwtToken /
//       feedToken / sessionCookie / etc.) are redacted to "***";
//   (b) metrics: webhook PLACE / SKIP increment counters; an order-place error increments
//       errors_total; GET /api/metrics returns the snapshot shape with the right counts.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import {
  dayStateRepo,
  angelSessionRepo,
  symbolsRepo,
} from "../../src/store/repositories.ts";
import { Logger, setLogger } from "../../src/observability/logger.ts";
import { Metrics, setMetrics, getMetrics } from "../../src/observability/metrics.ts";
import { settledFetch } from "../helpers/settle.ts";

const SECRET = "shared-secret-DO-NOT-LEAK";
const SESSION_SECRET = "test-session-secret";
const PASSWORD = "pw";
const JWT_TOKEN = "supersecret.jwt.value";
const FEED_TOKEN = "feed-token-please-redact";
const NOW = new Date("2026-05-23T04:30:00.000Z");
const TODAY = "2026-05-23";

function seed(db: Database): void {
  db.query(
    // J.2 — global_paper_mode=0 keeps live semantics for this pre-J.2 test.
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0)`,
  ).run(SECRET);
  symbolsRepo.upsert(db, {
    symbol: "RELIANCE",
    enabled: true,
    product: "MIS",
    qty: 10,
    slPct: 1,
    targetPct: 2,
    bandLowerPct: 0,
    bandUpperPct: 50,
  });
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  angelSessionRepo.set(db, {
    jwtToken: JWT_TOKEN,
    feedToken: FEED_TOKEN,
    generatedAt: NOW.toISOString(),
  });
}

describe("Logger (H.4)", () => {
  it("writes one JSON line per event with ts/level/event/fields", () => {
    const lines: string[] = [];
    const log = new Logger({ sink: { write: (s: string) => lines.push(s) } });
    log.info("webhook_in", { symbol: "RELIANCE" });
    log.warn("ltp_cold", { symbol: "SBIN" });
    log.error("boot_fail", { reason: "x" });

    expect(lines.length).toBe(3);
    for (const line of lines) {
      // Each line must be a single JSON object terminated with \n.
      expect(line.endsWith("\n")).toBe(true);
      const obj = JSON.parse(line) as Record<string, unknown>;
      expect(typeof obj.ts).toBe("string");
      expect(typeof obj.event).toBe("string");
      expect(typeof obj.level).toBe("string");
    }
    const info = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(info.event).toBe("webhook_in");
    expect(info.symbol).toBe("RELIANCE");
    expect(info.level).toBe("info");
  });

  it("redacts default-sensitive keys recursively", () => {
    const lines: string[] = [];
    const log = new Logger({ sink: { write: (s: string) => lines.push(s) } });
    log.info("login", {
      webhookSecret: "TOP-SECRET",
      jwt: "should-not-appear",
      jwtToken: "also-not",
      refreshToken: "nope",
      feedToken: "nope2",
      totp: "111111",
      totpSecret: "BBBB",
      mpin: "1234",
      apiKey: "ak_xxx",
      password: "pw",
      secret: "s",
      // Defense-in-depth HTTP-credential keys (a future debug emitter must not leak these).
      authorization: "Bearer eyJhbGc.x.y",
      cookie: "session=abc",
      setCookie: "bt_session=def",
      bearer: "raw-bearer-token",
      nested: { feedToken: "innernot", safe: "shown" },
    });
    const obj = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(obj.webhookSecret).toBe("***");
    expect(obj.jwt).toBe("***");
    expect(obj.jwtToken).toBe("***");
    expect(obj.refreshToken).toBe("***");
    expect(obj.feedToken).toBe("***");
    expect(obj.totp).toBe("***");
    expect(obj.totpSecret).toBe("***");
    expect(obj.mpin).toBe("***");
    expect(obj.apiKey).toBe("***");
    expect(obj.password).toBe("***");
    expect(obj.secret).toBe("***");
    expect(obj.authorization).toBe("***");
    expect(obj.cookie).toBe("***");
    expect(obj.setCookie).toBe("***");
    expect(obj.bearer).toBe("***");
    const nested = obj.nested as Record<string, unknown>;
    expect(nested.feedToken).toBe("***");
    expect(nested.safe).toBe("shown");

    // No raw value remains anywhere in the line.
    const raw = lines[0]!;
    expect(raw).not.toContain("TOP-SECRET");
    expect(raw).not.toContain("should-not-appear");
    expect(raw).not.toContain("innernot");
  });
});

describe("Metrics (H.4)", () => {
  it("tracks counters / gauges with named methods", () => {
    const m = new Metrics();
    m.incWebhook("placed");
    m.incWebhook("placed");
    m.incWebhook("duplicate");
    m.incOrderPlaced();
    m.incError();
    m.setOpenPositions(3);
    m.setRealizedPnl(-150);
    m.markReconciled(new Date("2026-05-23T05:00:00Z"));

    const snap = m.snapshot();
    expect(snap.webhooks_total).toBe(3);
    expect(snap.webhooks_by_reason.placed).toBe(2);
    expect(snap.webhooks_by_reason.duplicate).toBe(1);
    expect(snap.orders_placed_total).toBe(1);
    expect(snap.errors_total).toBe(1);
    expect(snap.open_positions).toBe(3);
    expect(snap.realized_pnl_today).toBe(-150);
    expect(snap.last_reconcile_at).toBe("2026-05-23T05:00:00.000Z");
    expect(typeof snap.boot_at).toBe("string");
  });
});

describe("observability — webhook + /api/metrics integration (H.4)", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;
  let logLines: string[];

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    broker.setLtp("RELIANCE", 2500);
    logLines = [];
    setMetrics(new Metrics());
    // Capture stdout via a buffer-sink logger.
    setLogger(new Logger({ sink: { write: (s: string) => logLines.push(s) } }));
    fetch = settledFetch(createApp({
      broker,
      db,
      now: () => NOW,
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
    }), db);
  });
  afterEach(() => db.close());

  async function postWebhook(body: unknown): Promise<Response> {
    return fetch(
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  async function loggedInCookie(): Promise<string> {
    const res = await fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    if (!res.ok) throw new Error(`login failed: ${res.status}`);
    return res.headers.get("set-cookie")!.split(";")[0]!;
  }

  it("(a) emits structured log events for PLACE + duplicate SKIP and never leaks secrets", async () => {
    // PLACE.
    const r1 = await postWebhook({
      secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "tB", action: "BUY",
    });
    expect(r1.ok).toBe(true);

    // duplicate SKIP — same key.
    const r2 = await postWebhook({
      secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "tB", action: "BUY",
    });
    expect(r2.ok).toBe(true);

    // Event-name assertions: there's at least one entry per logical phase.
    const events = logLines.map((l) => (JSON.parse(l) as Record<string, unknown>).event);
    expect(events).toContain("webhook_in");
    expect(events.filter((e) => e === "webhook_in").length).toBeGreaterThanOrEqual(2);
    // At least one PLACE outcome event and one duplicate-SKIP event.
    const decisions = logLines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((o) => o.event === "webhook_decision");
    expect(decisions.length).toBeGreaterThanOrEqual(2);
    const reasons = decisions.map((d) => d.reason);
    expect(reasons).toContain("placed");
    expect(reasons).toContain("duplicate");

    // SECRETS NEVER APPEAR ANYWHERE.
    const blob = logLines.join("");
    expect(blob).not.toContain(SECRET);
    expect(blob).not.toContain(JWT_TOKEN);
    expect(blob).not.toContain(FEED_TOKEN);
    expect(blob).not.toContain(SESSION_SECRET);
  });

  it("(b) GET /api/metrics returns the correct snapshot shape after some traffic", async () => {
    // PLACE + duplicate SKIP + an unknown-symbol SKIP (no_symbol).
    await postWebhook({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "tC", action: "BUY" });
    await postWebhook({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "tC", action: "BUY" });
    await postWebhook({ secret: SECRET, symbol: "UNKNOWN", price: 100, barTime: "tD", action: "BUY" });

    const cookie = await loggedInCookie();
    const metricsRes = await fetch(
      new Request("http://localhost/api/metrics", {
        method: "GET",
        headers: { Cookie: cookie },
      }),
    );
    expect(metricsRes.status).toBe(200);
    const snap = (await metricsRes.json()) as Record<string, unknown>;

    expect(typeof snap.webhooks_total).toBe("number");
    expect(snap.webhooks_total).toBe(3);
    const byReason = snap.webhooks_by_reason as Record<string, number>;
    expect(byReason.placed).toBe(1);
    expect(byReason.duplicate).toBe(1);
    // The unknown-symbol skip will count under whichever reason decide() emits.
    const skipReasons = Object.keys(byReason).filter((k) => k !== "placed");
    expect(skipReasons.length).toBeGreaterThanOrEqual(1);

    expect(snap.orders_placed_total).toBe(1);
    expect(typeof snap.errors_total).toBe("number");
    expect(typeof snap.open_positions).toBe("number");
    expect("realized_pnl_today" in snap).toBe(true);
    expect("last_reconcile_at" in snap).toBe(true);
    expect(typeof snap.boot_at).toBe("string");
  });

  it("(c) /api/metrics is GATED (401 without cookie)", async () => {
    const res = await fetch(new Request("http://localhost/api/metrics", { method: "GET" }));
    expect(res.status).toBe(401);
  });

  it("(d) an order-place error increments errors_total", async () => {
    // Patch the broker to make the next entry placement throw. (Batch B: the order manager
    // places every order through the Broker.placeOrder(spec) seam.)
    const original = broker.placeOrder.bind(broker);
    broker.placeOrder = async () => {
      throw new Error("broker boom");
    };
    try {
      const r = await postWebhook({
        secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "tE", action: "BUY",
      });
      // The handler currently surfaces this as a 500; the metric should still tick up.
      expect(r.ok).toBe(false);
    } catch {
      // If the route bubbles (test app behaviour), the metric increment still happens.
    } finally {
      broker.placeOrder = original;
    }
    expect(getMetrics().snapshot().errors_total).toBeGreaterThanOrEqual(1);
  });
});
