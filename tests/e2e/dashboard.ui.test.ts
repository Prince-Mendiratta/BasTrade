// Task 1.10 — Dashboard UI (static control panel). Pragmatic, HERMETIC e2e: NO headless
// browser dependency. We assert (1) the app serves the dashboard HTML/JS/CSS with the six
// §9 section markers + key controls, (2) the served JS references the correct API endpoints,
// and (3) the full operator flow works end-to-end over fetch with the session cookie
// (login → status → toggle kill-switch → add a symbol → confirm capital).
//
// NOTE: a real browser-driven UI test (clicking buttons, asserting DOM state) is deferred to
// Phase 3. This test guards the contract the static UI depends on: the markup is served and
// the JS targets endpoints that actually exist and behave as the API tests assert.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { settingsRepo, symbolsRepo, dayStateRepo } from "../../src/store/repositories.ts";

const PASSWORD = "ui-test-password";
const SESSION_SECRET = "ui-test-session-secret";
const SECRET = "shared-secret";
const NOW = new Date("2026-05-23T04:30:00.000Z"); // 10:00 IST

function seed(db: Database): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret)
     VALUES (1, 1, 5, 5000, 1000000, '09:15', '15:15', ?)`,
  ).run(SECRET);
  db.query(
    `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct)
     VALUES ('RELIANCE', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0)`,
  ).run();
  dayStateRepo.ensureToday(db, "2026-05-23");
}

describe("dashboard UI (static control panel)", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    broker.setLtp("RELIANCE", 2500);
    fetch = createApp({
      broker,
      db,
      now: () => NOW,
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
    }).fetch;
  });

  afterEach(() => db.close());

  function req(path: string, init?: RequestInit): Promise<Response> {
    return fetch(new Request(`http://localhost${path}`, init));
  }

  // ── (1) the app serves the dashboard HTML at GET / ─────────────────────────

  it("serves the dashboard HTML at GET / with the six section markers + key controls", async () => {
    const res = await req("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();

    // Login screen present (shown when unauthenticated).
    expect(html).toContain('id="login-section"');
    expect(html).toContain('id="password"');

    // The six §9 sections, by stable id markers.
    expect(html).toContain('id="section-home"');
    expect(html).toContain('id="section-symbols"');
    expect(html).toContain('id="section-positions"');
    expect(html).toContain('id="section-settings"');
    expect(html).toContain('id="section-setup"');
    expect(html).toContain('id="section-backtest"');

    // Key Home controls.
    expect(html).toContain('id="kill-switch-toggle"');
    expect(html).toContain('id="generate-session"');
    expect(html).toContain('id="confirm-capital"');

    // Symbols table + add control.
    expect(html).toContain('id="symbols-table"');
    expect(html).toContain('id="add-symbol"');

    // Backtest is clearly a Phase-2 placeholder.
    expect(html.toLowerCase()).toContain("coming soon");

    // References the JS + CSS assets.
    expect(html).toContain("app.js");
    expect(html).toContain("styles.css");
  });

  // ── (2) the served JS targets the correct API endpoints ────────────────────

  it("serves app.js referencing the correct API endpoints", async () => {
    const res = await req("/app.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    const js = await res.text();

    for (const endpoint of [
      "/api/login",
      "/api/logout",
      "/api/status",
      "/api/kill-switch",
      "/api/session",
      "/api/capital",
      "/api/symbols",
      "/api/settings",
      "/api/positions",
      "/api/log",
    ]) {
      expect(js).toContain(endpoint);
    }
  });

  it("serves styles.css", async () => {
    const res = await req("/styles.css");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/css");
    expect((await res.text()).length).toBeGreaterThan(0);
  });

  // ── (3) the full operator flow over fetch (the UI's wiring, exercised) ──────

  it("supports the full operator flow: login → status → kill-switch → add symbol → capital", async () => {
    // 1. Login.
    const login = await req("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const auth = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("cookie", cookie);
      return req(path, { ...init, headers });
    };
    const postJson = (path: string, body: unknown, method = "POST") =>
      auth(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    // 2. Status.
    const status = await auth("/api/status");
    expect(status.status).toBe(200);
    const s = (await status.json()) as { killSwitch: boolean; capitalConfirmed: boolean };
    expect(s.killSwitch).toBe(true);
    expect(s.capitalConfirmed).toBe(false);

    // 3. Toggle the kill-switch off.
    const ks = await postJson("/api/kill-switch", { armed: false });
    expect(ks.status).toBe(200);
    expect(settingsRepo.get(db).killSwitch).toBe(false);

    // 4. Add a symbol.
    const add = await postJson("/api/symbols", {
      symbol: "INFY",
      enabled: true,
      product: "MIS",
      qty: 8,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 25,
    });
    expect(add.status).toBe(200);
    expect(symbolsRepo.get(db, "INFY")?.qty).toBe(8);

    // 5. Confirm today's capital.
    const cap = await postJson("/api/capital", { amount: 250000 });
    expect(cap.status).toBe(200);
    expect(settingsRepo.get(db).totalCapital).toBe(250000);
    expect(dayStateRepo.get(db, "2026-05-23")?.capitalConfirmed).toBe(true);
  });

  // ── unauthenticated UI still serves the shell (login lives client-side) ─────

  it("serves the dashboard shell even without a cookie (the login form is in it)", async () => {
    const res = await req("/");
    expect(res.status).toBe(200);
  });
});
