// Task H.3 — webhook latency measurement (p50/p95).
//
// HERMETIC: in-process createApp + MockBroker + :memory: sqlite. No real network.
//
// Covers:
//   (a) a webhook write records latency_ms on its final audit row (PLACE → the `order`
//       row carries it; SKIP → the `decision` row);
//   (b) GET /api/status exposes latencyP50 / latencyP95 (numbers) after enough samples;
//   (c) PERF: 100 sequential POSTs land with p50 under 25ms — a sanity ceiling protecting
//       the hot path. (Apply lookup caching / batched audit writes only if this fails.)

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import {
  dayStateRepo,
  angelSessionRepo,
  auditRepo,
  symbolsRepo,
} from "../../src/store/repositories.ts";
import { SESSION_COOKIE } from "../../src/server/auth.ts";
import { settledFetch } from "../helpers/settle.ts";

const SECRET = "shared-secret";
const SESSION_SECRET = "test-session-secret";
const PASSWORD = "pw";
const NOW = new Date("2026-05-23T04:30:00.000Z"); // 10:00 IST, inside hours
const TODAY = "2026-05-23";

function seed(db: Database): void {
  db.query(
    // J.2 — global_paper_mode=0 keeps live semantics; this test pre-dates per-mode isolation.
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 200, 0, 100000000, '09:15', '15:15', ?, 0)`,
  ).run(SECRET);
  // A pool of 200 symbols so the per-symbol cap doesn't choke a 100-shot perf test.
  for (let i = 0; i < 200; i += 1) {
    symbolsRepo.upsert(db, {
      symbol: `SYM${i}`,
      enabled: true,
      product: "MIS",
      qty: 1,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
    });
  }
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  angelSessionRepo.set(db, {
    jwtToken: "j",
    feedToken: "f",
    generatedAt: "2026-05-23T04:30:00.000Z",
  });
}

describe("webhook latency (H.3)", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    for (let i = 0; i < 200; i += 1) broker.setLtp(`SYM${i}`, 100);
    fetch = settledFetch(createApp({
      broker,
      db,
      now: () => NOW,
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
    }), db);
  });
  afterEach(() => db.close());

  function postWebhook(symbol: string, barTime: string): Promise<Response> {
    return fetch(
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: SECRET, symbol, price: 100, barTime, action: "BUY" }),
      }),
    );
  }

  /** Log in via the actual /api/login route — the cookie's issuedAt then matches real
   * Date.now(), which isAuthenticated() uses internally (it doesn't honour `now: () => NOW`). */
  async function loggedInCookie(): Promise<string> {
    const res = await fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    if (!res.ok) throw new Error(`login failed: ${res.status}`);
    const setCookie = res.headers.get("set-cookie") ?? "";
    const first = setCookie.split(";")[0] ?? "";
    return first;
  }

  async function authedGet(path: string): Promise<Response> {
    const cookie = await loggedInCookie();
    return fetch(
      new Request(`http://localhost${path}`, {
        method: "GET",
        headers: { Cookie: cookie },
      }),
    );
  }

  // Mark SESSION_COOKIE referenced (silences unused-import in strict-TS).
  void SESSION_COOKIE;

  it("(a) records latency_ms on the final audit row for both PLACE and SKIP webhooks", async () => {
    // PLACE — last row in this flow is the `order` row.
    await postWebhook("SYM0", "t-0");
    let row = db
      .query<{ latency_ms: number | null }, []>(
        "SELECT latency_ms FROM audit_log WHERE type='order' ORDER BY id DESC LIMIT 1",
      )
      .get();
    expect(row).not.toBeNull();
    expect(row!.latency_ms).not.toBeNull();
    expect(Number.isFinite(row!.latency_ms!)).toBe(true);
    expect(row!.latency_ms!).toBeGreaterThanOrEqual(0);

    // SKIP (duplicate) — last row is a `decision` row with reason=duplicate.
    await postWebhook("SYM0", "t-0");
    row = db
      .query<{ latency_ms: number | null }, []>(
        "SELECT latency_ms FROM audit_log WHERE type='decision' AND reason='duplicate' ORDER BY id DESC LIMIT 1",
      )
      .get();
    expect(row).not.toBeNull();
    expect(row!.latency_ms).not.toBeNull();
    expect(Number.isFinite(row!.latency_ms!)).toBe(true);
  });

  it("(b) GET /api/status surfaces latencyP50 / latencyP95 after enough samples", async () => {
    // <5 samples → null per spec.
    const earlyRes = await authedGet("/api/status");
    expect(earlyRes.status).toBe(200);
    const earlyBody = (await earlyRes.json()) as Record<string, unknown>;
    expect(earlyBody.latencyP50).toBe(null);
    expect(earlyBody.latencyP95).toBe(null);

    for (let i = 0; i < 10; i += 1) await postWebhook(`SYM${i}`, `b-${i}`);
    const res = await authedGet("/api/status");
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body.latencyP50).toBe("number");
    expect(typeof body.latencyP95).toBe("number");
    expect((body.latencyP50 as number) >= 0).toBe(true);
    expect((body.latencyP95 as number) >= (body.latencyP50 as number)).toBe(true);
  });

  it("(c) perf: 100 sequential webhook POSTs land with p50 under 25ms", async () => {
    const samples: number[] = [];
    for (let i = 0; i < 100; i += 1) {
      const t0 = performance.now();
      await postWebhook(`SYM${i}`, `bp-${i}`);
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const p50 = samples[Math.floor(samples.length * 0.5)]!;
    const p95 = samples[Math.floor(samples.length * 0.95)]!;
    // Failing this ceiling means the hot path regressed — investigate before slackening.
    expect(p50).toBeLessThan(25);
    // Looser bound on p95 to absorb GC/jit noise but still catch a 10x regression.
    expect(p95).toBeLessThan(75);

    // The auditRepo.recentWebhookLatencies helper should return only finite numbers.
    const recent = auditRepo.recentWebhookLatencies(db, 100);
    expect(recent.length).toBeGreaterThan(0);
    for (const v of recent) expect(Number.isFinite(v)).toBe(true);
  });
});
