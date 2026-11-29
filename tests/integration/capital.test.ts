// Task 1.8 — Daily capital confirmation + day rollover. Written BEFORE implementation.
//
// Covers:
//   1. POST /api/capital { amount } → settings.total_capital = amount AND
//      day_state(today).capital_confirmed = true; returns success JSON.
//   2. Day rollover: ensureToday on a NEW date yields capital_confirmed=false, halted=false,
//      counters 0, and lockouts are per-date (a new date has none).
//   3. End-to-end: a webhook on a fresh day is skipped `capital_not_confirmed` until
//      /api/capital is called, then proceeds (driven via the injectable `now` clock).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import {
  settingsRepo,
  dayStateRepo,
  lockoutRepo,
  angelSessionRepo,
} from "../../src/store/repositories.ts";
import { settledFetch } from "../helpers/settle.ts";

const SECRET = "shared-secret";
// Dashboard auth (Task 1.9): /api/capital is now gated, so the test logs in first and
// replays the issued session cookie on every /api/capital call.
const PASSWORD = "dash-pw";
const SESSION_SECRET = "dash-session-secret";
// Two consecutive trading days, both at 10:00 IST (04:30 UTC) inside the hours window.
const DAY1 = new Date("2026-05-22T04:30:00.000Z");
const DAY1_DATE = "2026-05-22";
const DAY2 = new Date("2026-05-23T04:30:00.000Z");
const DAY2_DATE = "2026-05-23";

function seed(db: Database): void {
  db.query(
    // J.2 — global_paper_mode=0 keeps live semantics; this test pre-dates per-mode isolation.
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 0, '09:15', '15:15', ?, 0)`,
  ).run(SECRET);
  db.query(
    `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct)
     VALUES ('RELIANCE', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0)`,
  ).run();
  angelSessionRepo.set(db, {
    jwtToken: "test-jwt",
    feedToken: "test-feed",
    generatedAt: DAY1.toISOString(),
  });
}

describe("POST /api/capital + day rollover", () => {
  let db: Database;
  let broker: MockBroker;
  let clock: Date;
  let fetch: (req: Request) => Promise<Response>;
  let cookie: string;

  beforeEach(async () => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    broker.setLtp("RELIANCE", 2500);
    clock = DAY1;
    fetch = settledFetch(createApp({
      broker,
      db,
      now: () => clock,
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
    }), db);
    // Log in once; the issued cookie authorises the gated /api/capital route below.
    const login = await fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  });

  afterEach(() => db.close());

  function postCapital(body: unknown): Promise<Response> {
    return fetch(
      new Request("http://localhost/api/capital", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify(body),
      }),
    );
  }

  function postWebhook(body: unknown): Promise<Response> {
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
    barTime: "1716350900",
    action: "BUY",
  };

  // ── 1. POST /api/capital ──────────────────────────────────────────────────────

  it("sets total_capital AND confirms today's capital", async () => {
    const res = await postCapital({ amount: 500000 });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(true);

    expect(settingsRepo.get(db).totalCapital).toBe(500000);
    const day = dayStateRepo.get(db, DAY1_DATE)!;
    expect(day.capitalConfirmed).toBe(true);
  });

  it("rejects a non-positive / non-numeric amount", async () => {
    const bad = await postCapital({ amount: -1 });
    expect(bad.status).toBe(400);
    const missing = await postCapital({});
    expect(missing.status).toBe(400);
    // Nothing was confirmed.
    expect(dayStateRepo.get(db, DAY1_DATE)?.capitalConfirmed ?? false).toBe(false);
  });

  it("is gated by the dashboard auth middleware (Task 1.9)", async () => {
    // Without a cookie the auth middleware blocks it BEFORE routing → 401.
    const unauth = await fetch(new Request("http://localhost/api/capital", { method: "POST" }));
    expect(unauth.status).toBe(401);
    // With a cookie, a GET is not the (POST-only) capital route → 404 (auth let it through).
    const res = await fetch(
      new Request("http://localhost/api/capital", { method: "GET", headers: { cookie } }),
    );
    expect(res.status).toBe(404);
  });

  // ── K.2: UI mode support ──────────────────────────────────────────────────────
  //
  // The dashboard's capital card now sends {amount, mode}. These tests pin the
  // server-side contract the UI depends on AND assert the served dashboard JS
  // sends the mode field.

  it("K.2: POST /api/capital with mode='paper' updates paper_total_capital only", async () => {
    const r = await postCapital({ amount: 50000, mode: "paper" });
    expect(r.status).toBe(200);
    const s = settingsRepo.get(db);
    expect(s.paperTotalCapital).toBe(50000);
    // Live cap is untouched (seed left it at 0).
    expect(s.totalCapital).toBe(0);
  });

  it("K.2: POST /api/capital with mode='live' updates total_capital only", async () => {
    // Seed a non-zero paper cap so we can assert it stays unchanged.
    settingsRepo.update(db, { paperTotalCapital: 80000 });
    const r = await postCapital({ amount: 750000, mode: "live" });
    expect(r.status).toBe(200);
    const s = settingsRepo.get(db);
    expect(s.totalCapital).toBe(750000);
    expect(s.paperTotalCapital).toBe(80000);
  });

  it("K.2: POST /api/capital with an invalid mode is rejected 400", async () => {
    const r = await postCapital({ amount: 100000, mode: "bogus" });
    expect(r.status).toBe(400);
    const body = (await r.json()) as { ok: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("invalid_mode");
  });

  it("K.2: dashboard app.js posts {amount, mode} (not just {amount})", async () => {
    const res = await fetch(new Request("http://localhost/app.js"));
    expect(res.status).toBe(200);
    const js = await res.text();
    // The confirmCapital handler must send the mode field — guard against a regression to
    // the {amount}-only call which would silently always write the live lane.
    expect(js).toContain("/api/capital");
    expect(js).toMatch(/mode\s*:/);
  });

  it("K.2: index.html exposes a capital-mode selector with paper + live options", async () => {
    const res = await fetch(new Request("http://localhost/"));
    expect(res.status).toBe(200);
    const html = await res.text();
    // The mode selector lives in the capital card on the Home tab. We assert by the
    // selector id so the markup can evolve without churning this test.
    expect(html).toContain('id="capital-mode"');
    expect(html).toContain('value="paper"');
    expect(html).toContain('value="live"');
  });

  // ── 2. Day rollover (repo-level) ───────────────────────────────────────────────

  it("ensureToday on a NEW date is a clean slate; lockouts are per-date", () => {
    // Day 1: confirm capital, take a loss, halt, lock a symbol out.
    dayStateRepo.ensureToday(db, DAY1_DATE);
    dayStateRepo.update(db, DAY1_DATE, {
      capitalConfirmed: true,
      halted: true,
      realizedPnl: -1000,
      deployedCapital: 25000,
      tradesCount: 3,
    });
    lockoutRepo.add(db, DAY1_DATE, "RELIANCE");

    // Day 2: a fresh row is a clean slate.
    const day2 = dayStateRepo.ensureToday(db, DAY2_DATE);
    expect(day2.capitalConfirmed).toBe(false);
    expect(day2.halted).toBe(false);
    expect(day2.realizedPnl).toBe(0);
    expect(day2.deployedCapital).toBe(0);
    expect(day2.tradesCount).toBe(0);

    // Lockouts are per-date: yesterday's lockout does not carry into today.
    expect(lockoutRepo.listSymbols(db, DAY2_DATE)).toEqual([]);
    expect(lockoutRepo.listSymbols(db, DAY1_DATE)).toEqual(["RELIANCE"]);
  });

  // ── 3. End-to-end across the rollover ──────────────────────────────────────────

  it("a webhook on a fresh day is skipped capital_not_confirmed until /api/capital is called", async () => {
    // Day 1: confirm capital, then a webhook proceeds (PLACE).
    await postCapital({ amount: 500000 });
    const day1Res = await postWebhook(alert);
    expect(((await day1Res.json()) as { decision: string }).decision).toBe("PLACE");

    // Drive Day 1's RELIANCE entry to a TARGET exit (closed, no lockout) so the symbol is
    // free again — otherwise the open/pending position would block Day 2 with position_exists.
    const entry = broker.getOrders().find((o) => o.type === "MARKET_BUY" && o.status === "OPEN")!;
    await broker.markFilled(entry.id, 2500);
    const target = broker.getOrders().find((o) => o.type === "TARGET" && o.status === "OPEN")!;
    await broker.markFilled(target.id, 2550);

    // Roll to Day 2: a new date → capital_confirmed defaults false.
    clock = DAY2;
    const day2Skip = await postWebhook({ ...alert, barTime: "1716450900" });
    const skipBody = (await day2Skip.json()) as { decision: string; reason: string };
    expect(skipBody.decision).toBe("SKIP");
    expect(skipBody.reason).toBe("capital_not_confirmed");

    // Confirm Day 2's capital → the webhook now proceeds.
    await postCapital({ amount: 500000 });
    const day2Ok = await postWebhook({ ...alert, barTime: "1716450960" });
    expect(((await day2Ok.json()) as { decision: string }).decision).toBe("PLACE");

    // total_capital persists across the rollover (it lives in settings, not day_state).
    expect(settingsRepo.get(db).totalCapital).toBe(500000);
  });
});
