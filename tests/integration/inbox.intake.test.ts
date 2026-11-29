// Wave 2 R2 — durable webhook intake (audit 05 R08, R27; the core part of R14).
//
// The webhook authenticates the alert, commits it ONCE (audit + inbox + key) and answers 200
// "accepted" — before any decide / broker work. Status policy (TradingView resends on a 5xx except
// 504, up to 3 times):
//   413 too large · 400 malformed · 401 wrong secret → nothing stored, no resend
//   200 accepted · 200 duplicate                    → no resend
//   503 DB / settings unavailable                   → nothing stored, resend WANTED
// Business outcomes (a SKIP, a broker rejection) are decided later and never become a 5xx.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { angelSessionRepo, auditRepo, dayStateRepo, inboxRepo, settingsRepo } from "../../src/store/repositories.ts";
import { countCommits } from "../helpers/commitCounter.ts";

const SECRET = "shared-secret";
const PASSWORD = "pw-r2";
const NOW = new Date("2026-05-23T04:30:00.000Z"); // 10:00 IST
const TODAY = "2026-05-23";

function seed(db: Database): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0)`,
  ).run(SECRET);
  db.query(
    `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct)
     VALUES ('RELIANCE', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0)`,
  ).run();
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "jwt", feedToken: "feed", generatedAt: NOW.toISOString() });
}

const alert = (over: Record<string, unknown> = {}) => ({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "b1", action: "BUY", ...over });
const count = (db: Database, sql: string): number => db.query<{ n: number }, []>(sql).get()!.n;

describe("durable intake — POST /webhook", () => {
  let db: Database;
  let broker: MockBroker;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    broker.setLtp("RELIANCE", 2500);
    app = createApp({ broker, db, now: () => NOW, auth: { password: PASSWORD, sessionSecret: "s".repeat(32) } });
  });
  afterEach(async () => {
    await app.worker.stop(1000);
    db.close();
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    app.fetch(new Request("http://localhost/webhook", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }));

  it("200 'accepted' at once: the row is durable and still 'received' — nothing decided or placed on the request", async () => {
    const res = await post(alert());
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json).toEqual({ ok: true, accepted: true, id: 1, traceId: res.headers.get("x-trace-id") });
    // At the moment the 200 is in hand: stored, not decided, no order.
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "received", decision: null, symbol: "RELIANCE", traceId: json.traceId });
    expect(broker.getOrders()).toHaveLength(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM positions")).toBe(0);
    // The worker then decides and places it.
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "done", decision: "PLACE" });
    expect(broker.getOrders().filter((o) => o.purpose === "entry")).toHaveLength(1);
  });

  it("ONE commit per webhook (audit + inbox + key): accepted = 1 commit, duplicate = 1 commit", async () => {
    const c = countCommits(db);
    try {
      await post(alert({ barTime: "c1" }));
      expect(c.count()).toBe(1);
      await app.worker.idle();
      c.reset();
      await post(alert({ barTime: "c1" }));
      expect(c.count()).toBe(1);
    } finally {
      c.restore();
    }
    // The single commit carried the webhook audit row too.
    expect(count(db, "SELECT COUNT(*) AS n FROM audit_log WHERE type = 'webhook'")).toBe(2);
  });

  it("a duplicate is 200 SKIP duplicate with the original inbox id; no second row, no second order", async () => {
    await post(alert());
    await app.worker.idle();
    const res = await post(alert());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, accepted: false, duplicate: true, id: 1, decision: "SKIP", reason: "duplicate" });
    await app.worker.idle();
    expect(inboxRepo.counts(db)).toMatchObject({ done: 1, received: 0 });
    expect(broker.getOrders().filter((o) => o.purpose === "entry")).toHaveLength(1);
    expect(auditRepo.getAll(db).filter((a) => a.reason === "duplicate")).toHaveLength(1);
  });

  it("a wrong secret is 401 with a generic body and stores NOTHING: it cannot burn the real alert's key (R27)", async () => {
    const forged = await post(alert({ secret: "guess" }));
    expect(forged.status).toBe(401);
    expect(await forged.json()).toEqual({ ok: false, error: "unauthorized" });
    expect(count(db, "SELECT COUNT(*) AS n FROM alert_inbox")).toBe(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM idempotency")).toBe(0);
    // The genuine alert with the SAME key is accepted and traded.
    const real = await post(alert());
    expect(((await real.json()) as Record<string, unknown>).accepted).toBe(true);
    await app.worker.idle();
    expect(broker.getOrders().filter((o) => o.purpose === "entry")).toHaveLength(1);
  });

  it("an empty configured secret refuses every alert (fail closed)", async () => {
    settingsRepo.update(db, { webhookSecret: "" });
    const res = await post(alert({ secret: "" }));
    expect(res.status).toBe(401);
    expect(count(db, "SELECT COUNT(*) AS n FROM alert_inbox")).toBe(0);
  });

  it("body-size cap: a declared or actual body over 16 KB is 413, nothing stored", async () => {
    const big = JSON.stringify(alert({ pad: "x".repeat(17 * 1024) }));
    const declared = await post(big);
    expect(declared.status).toBe(413);
    expect(await declared.json()).toEqual({ ok: false, error: "payload_too_large" });
    // Streamed without a content-length: the read bytes are checked.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const streamed = await app.fetch(new Request("http://localhost/webhook", { method: "POST", body: stream }));
    expect(streamed.status).toBe(413);
    expect(count(db, "SELECT COUNT(*) AS n FROM alert_inbox")).toBe(0);
    // A normal alert is far below the cap.
    expect((await post(alert())).status).toBe(200);
  });

  it("malformed JSON / strategyId are 400 with generic codes, nothing stored", async () => {
    const bad = await post("{not json");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ ok: false, error: "invalid_json" });
    const sid = await post(alert({ strategyId: "bad id!" }));
    expect(sid.status).toBe(400);
    expect(await sid.json()).toEqual({ ok: false, error: "invalid_strategy_id" });
    expect(count(db, "SELECT COUNT(*) AS n FROM alert_inbox")).toBe(0);
  });

  it("the DB unavailable → 503 'unavailable' (TradingView resends) and NOTHING is half-written", async () => {
    db.exec("DROP TABLE alert_inbox"); // the insert inside the intake transaction now throws
    const res = await post(alert());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: "unavailable" });
    // The webhook audit row was in the same transaction: rolled back too.
    expect(count(db, "SELECT COUNT(*) AS n FROM audit_log WHERE type = 'webhook'")).toBe(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM idempotency")).toBe(0);
  });

  it("the settings row missing → 503 (the secret cannot be checked; a resend may succeed)", async () => {
    db.exec("DELETE FROM settings");
    const res = await post(alert());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: "unavailable" });
  });

  it("business outcomes never become a 5xx: a SKIP and a broker rejection both answer 200 'accepted'", async () => {
    settingsRepo.update(db, { killSwitch: false });
    const skipped = await post(alert({ barTime: "k1" }));
    expect(skipped.status).toBe(200);
    await app.worker.idle();
    expect(inboxRepo.get(db, 1)).toMatchObject({ state: "done", decision: "SKIP", reason: "kill_switch_off" });

    settingsRepo.update(db, { killSwitch: true });
    const orig = broker.placeOrder.bind(broker);
    broker.placeOrder = async (spec) => {
      if (spec.purpose === "entry") throw new Error("AB1234: broker says <secret internals>");
      return orig(spec);
    };
    const rejected = await post(alert({ barTime: "k2" }));
    expect(rejected.status).toBe(200);
    const body = await rejected.text();
    expect(body).not.toContain("internals");
    await app.worker.idle();
    expect(inboxRepo.get(db, 2)).toMatchObject({ state: "failed", decision: "PLACE", reason: "place_failed" });
    // The broker's text is kept in OUR audit log only.
    expect(auditRepo.getAll(db).some((a) => a.reason?.includes("internals"))).toBe(true);
  });

  it("records the caller's address (first X-Forwarded-For hop) and a REDACTED body on the row", async () => {
    await post(alert(), { "x-forwarded-for": "52.89.214.238, 10.0.0.1" });
    const row = inboxRepo.get(db, 1)!;
    expect(row.sourceIp).toBe("52.89.214.238");
    expect(row.body).not.toContain(SECRET);
    expect(JSON.parse(row.body!)).toMatchObject({ secret: "***", symbol: "RELIANCE" });
  });

  it("GET /api/inbox is session-gated and shows the rows (newest first), the per-state counts and the worker", async () => {
    expect((await app.fetch(new Request("http://localhost/api/inbox"))).status).toBe(401);
    await post(alert({ barTime: "i1" }));
    await post(alert({ barTime: "i2" }));
    await app.worker.idle();
    const login = await app.fetch(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) }));
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const res = await app.fetch(new Request("http://localhost/api/inbox?limit=1", { headers: { cookie } }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { counts: Record<string, number>; rows: { id: number; state: string; reason: string | null; body: string }[]; worker: { started: boolean } };
    expect(json.counts).toEqual({ received: 0, processing: 0, done: 2, failed: 0, stale: 0 });
    expect(json.rows.map((r) => r.id)).toEqual([2]);
    expect(json.rows[0]!).toMatchObject({ state: "done", reason: "position_exists" });
    expect(json.rows[0]!.body).not.toContain(SECRET);
    expect(json.worker.started).toBe(true);
  });
});
