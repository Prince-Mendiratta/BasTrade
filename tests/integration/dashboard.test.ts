// Task 1.9 — Dashboard auth + JSON API. Written BEFORE implementation (TDD: red → green).
//
// HERMETIC: in-process app (createApp) + MockBroker + in-memory sqlite. No real network.
// The dashboard password + session secret are injected via createApp deps so the test does
// not depend on process env.
//
// Covers:
//   (a) auth: unauth /api/* → 401; correct-password login sets a cookie that grants access;
//       wrong password → 401; logout clears the cookie.
//   (b) symbols CRUD round-trips through the API + validation rejects bad input.
//   (c) settings update persists.
//   (d) kill-switch toggle flips settings.kill_switch.
//   (e) /api/status returns the right shape with seeded state.
//   (f) the EXISTING /api/session + /api/capital routes are now gated (401 without cookie).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { mintCookieValue, SESSION_MAX_AGE_MS } from "../../src/server/auth.ts";
import { settingsRepo, symbolsRepo, dayStateRepo } from "../../src/store/repositories.ts";
import { settledFetch } from "../helpers/settle.ts";

const PASSWORD = "correct horse battery staple";
const SESSION_SECRET = "test-session-secret";
const SECRET = "shared-secret";
const NOW = new Date("2026-05-23T04:30:00.000Z"); // 10:00 IST, inside hours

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

describe("dashboard auth + JSON API", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    broker.setLtp("RELIANCE", 2500);
    fetch = settledFetch(createApp({
      broker,
      db,
      now: () => NOW,
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
    }), db);
  });

  afterEach(() => db.close());

  // ── helpers ─────────────────────────────────────────────────────────────────

  function req(path: string, init?: RequestInit): Promise<Response> {
    return fetch(new Request(`http://localhost${path}`, init));
  }

  /** Log in and return the Set-Cookie header value the server issued. */
  async function login(password = PASSWORD): Promise<string | null> {
    const res = await req("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password }),
    });
    return res.ok ? extractCookie(res) : null;
  }

  /** Extract the `name=value` portion of the Set-Cookie header to send back as Cookie. */
  function extractCookie(res: Response): string | null {
    const setCookie = res.headers.get("set-cookie");
    if (!setCookie) return null;
    const first = setCookie.split(";")[0];
    return first ?? null;
  }

  function authed(cookie: string, path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    return req(path, { ...init, headers });
  }

  function postJson(cookie: string, path: string, body: unknown, method = "POST"): Promise<Response> {
    return authed(cookie, path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  // ── (a) auth ──────────────────────────────────────────────────────────────────

  it("rejects unauthenticated /api/* with 401", async () => {
    for (const path of ["/api/symbols", "/api/settings", "/api/status", "/api/positions", "/api/log"]) {
      const res = await req(path);
      expect(res.status).toBe(401);
    }
  });

  it("does NOT require a cookie for /webhook or /health", async () => {
    const health = await req("/health");
    expect(health.status).toBe(200);

    // /webhook is guarded by its own shared secret, not the cookie. A malformed body reaches the
    // webhook handler (400 invalid_json), proving the cookie middleware did not answer it (401).
    // (R2: a WRONG secret is itself a 401 from the webhook, so it cannot tell the two apart.)
    const wh = await req("/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(wh.status).toBe(400);
    expect(await wh.json()).toEqual({ ok: false, error: "invalid_json" });
  });

  it("login with the correct password sets a cookie that grants access", async () => {
    const res = await req("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(res.status).toBe(200);

    const setCookie = res.headers.get("set-cookie");
    expect(setCookie).toBeTruthy();
    // HttpOnly + SameSite=Strict hardening present; password never echoed.
    expect(setCookie!.toLowerCase()).toContain("httponly");
    expect(setCookie!.toLowerCase()).toContain("samesite=strict");
    const bodyText = await res.text();
    expect(bodyText).not.toContain(PASSWORD);

    const cookie = extractCookie(res)!;
    const status = await authed(cookie, "/api/status");
    expect(status.status).toBe(200);
  });

  it("rejects login with the wrong password (401, no cookie)", async () => {
    const res = await req("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "nope" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("rejects a forged/garbage cookie with 401", async () => {
    const res = await authed("bt_session=forged.value", "/api/status");
    expect(res.status).toBe(401);
  });

  it("C1: rejects an expired cookie (valid signature, old issuedAt) with 401", async () => {
    // Mint a genuinely-signed cookie issued past the max age. The signature is valid, but
    // server-side expiry must still reject it (Max-Age is browser-only; a leaked cookie must
    // not replay forever).
    const expiredIssuedAt = Date.now() - SESSION_MAX_AGE_MS - 5000;
    const expired = mintCookieValue({ password: PASSWORD, sessionSecret: SESSION_SECRET }, expiredIssuedAt);
    const res = await authed(`bt_session=${expired}`, "/api/status");
    expect(res.status).toBe(401);
  });

  it("I1: with an empty SESSION_SECRET, nothing authenticates (fail-closed)", async () => {
    // A separate app whose session secret is empty: login is refused (no cookie minted), and
    // even a cookie 'minted' under the empty secret does not grant access.
    const failClosed = createApp({
      broker,
      db,
      now: () => NOW,
      auth: { password: PASSWORD, sessionSecret: "" },
    }).fetch;

    const loginRes = await failClosed(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    expect(loginRes.status).toBe(401);
    expect(loginRes.headers.get("set-cookie")).toBeNull();

    // A cookie an attacker forges against the empty key must also be rejected.
    const forged = mintCookieValue({ password: PASSWORD, sessionSecret: "" });
    const statusRes = await failClosed(
      new Request("http://localhost/api/status", { headers: { cookie: `bt_session=${forged}` } }),
    );
    expect(statusRes.status).toBe(401);
  });

  it("logout clears the session", async () => {
    const cookie = (await login())!;
    const out = await authed(cookie, "/api/logout", { method: "POST" });
    expect(out.status).toBe(200);
    // The logout response clears the cookie (Max-Age=0 / expired).
    const cleared = out.headers.get("set-cookie");
    expect(cleared).toBeTruthy();
  });

  // ── (b) symbols CRUD ────────────────────────────────────────────────────────

  it("symbols CRUD round-trips through the API", async () => {
    const cookie = (await login())!;

    // GET list (seeded with RELIANCE).
    const list1 = await authed(cookie, "/api/symbols");
    expect(list1.status).toBe(200);
    const body1 = (await list1.json()) as { symbols: { symbol: string }[] };
    expect(body1.symbols.map((s) => s.symbol)).toContain("RELIANCE");

    // POST upsert a new symbol.
    const add = await postJson(cookie, "/api/symbols", {
      symbol: "TCS",
      enabled: true,
      product: "CNC",
      qty: 5,
      slPct: 1.5,
      targetPct: 3.0,
      bandLowerPct: 0,
      bandUpperPct: 25,
    });
    expect(add.status).toBe(200);
    expect(symbolsRepo.get(db, "TCS")?.qty).toBe(5);
    expect(symbolsRepo.get(db, "TCS")?.product).toBe("CNC");

    // Enable/disable toggle.
    const dis = await postJson(cookie, "/api/symbols/TCS/enabled", { enabled: false });
    expect(dis.status).toBe(200);
    expect(symbolsRepo.get(db, "TCS")?.enabled).toBe(false);

    // DELETE.
    const del = await authed(cookie, "/api/symbols/TCS", { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(symbolsRepo.get(db, "TCS")).toBeUndefined();
  });

  it("symbols upsert validation rejects bad input", async () => {
    const cookie = (await login())!;
    const base = {
      symbol: "BADSYM",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 25,
    };

    // qty must be a positive integer.
    expect((await postJson(cookie, "/api/symbols", { ...base, qty: 0 })).status).toBe(400);
    expect((await postJson(cookie, "/api/symbols", { ...base, qty: 1.5 })).status).toBe(400);
    expect((await postJson(cookie, "/api/symbols", { ...base, qty: -3 })).status).toBe(400);
    // pct must be >= 0.
    expect((await postJson(cookie, "/api/symbols", { ...base, slPct: -1 })).status).toBe(400);
    // product must be MIS|CNC.
    expect((await postJson(cookie, "/api/symbols", { ...base, product: "FOO" })).status).toBe(400);
    // empty symbol.
    expect((await postJson(cookie, "/api/symbols", { ...base, symbol: "" })).status).toBe(400);

    // None of the bad inputs created a row.
    expect(symbolsRepo.get(db, "BADSYM")).toBeUndefined();
  });

  // ── (c) settings ──────────────────────────────────────────────────────────────

  it("settings update persists", async () => {
    const cookie = (await login())!;
    const get1 = await authed(cookie, "/api/settings");
    expect(get1.status).toBe(200);

    const upd = await postJson(
      cookie,
      "/api/settings",
      { maxOpenPositions: 3, maxDailyLoss: 7500, tradingStart: "09:30", webhookSecret: "new-secret" },
      "PUT",
    );
    expect(upd.status).toBe(200);

    const s = settingsRepo.get(db);
    expect(s.maxOpenPositions).toBe(3);
    expect(s.maxDailyLoss).toBe(7500);
    expect(s.tradingStart).toBe("09:30");
    expect(s.webhookSecret).toBe("new-secret");
  });

  // ── (d) kill-switch ─────────────────────────────────────────────────────────

  it("kill-switch toggle flips settings.kill_switch", async () => {
    const cookie = (await login())!;
    // armed=false (disarm).
    const off = await postJson(cookie, "/api/kill-switch", { armed: false });
    expect(off.status).toBe(200);
    expect(settingsRepo.get(db).killSwitch).toBe(false);

    // armed=true (arm).
    const on = await postJson(cookie, "/api/kill-switch", { armed: true });
    expect(on.status).toBe(200);
    expect(settingsRepo.get(db).killSwitch).toBe(true);
  });

  // ── (e) /api/status shape ─────────────────────────────────────────────────────

  it("/api/status returns the right shape with seeded state", async () => {
    const cookie = (await login())!;
    const res = await authed(cookie, "/api/status");
    expect(res.status).toBe(200);
    const s = (await res.json()) as Record<string, unknown>;

    // session not yet established (no angel_session row).
    expect(s.sessionValid).toBe(false);
    // capital not confirmed today (seeded day row defaults capital_confirmed = false).
    expect(s.capitalConfirmed).toBe(false);
    // kill switch armed (seeded kill_switch = 1).
    expect(s.killSwitch).toBe(true);
    expect(s.openPositions).toBe(0);
    expect(s.realizedPnl).toBe(0);
    expect(s.maxDailyLoss).toBe(5000);
    expect(s.halted).toBe(false);
    expect(typeof s.marketOpen).toBe("boolean");
    // 10:00 IST is inside 09:15–15:15.
    expect(s.marketOpen).toBe(true);
  });

  it("/api/positions and /api/log return arrays for an authed caller", async () => {
    const cookie = (await login())!;
    const pos = await authed(cookie, "/api/positions");
    expect(pos.status).toBe(200);
    const posBody = (await pos.json()) as { active: unknown[]; closed: unknown[] };
    expect(Array.isArray(posBody.active)).toBe(true);
    expect(Array.isArray(posBody.closed)).toBe(true);

    const log = await authed(cookie, "/api/log?limit=10");
    expect(log.status).toBe(200);
    const logBody = (await log.json()) as { entries: unknown[] };
    expect(Array.isArray(logBody.entries)).toBe(true);
  });

  it("returns clean JSON (not a crash page) when a gated handler throws", async () => {
    // Drop the settings row so settingsRepo.get throws inside /api/status; the gated handler
    // must surface a JSON 500, not Bun's HTML fallback (the dashboard JS parses res.json()).
    db.query("DELETE FROM settings WHERE id = 1").run();
    const cookie = (await login())!;
    const res = await authed(cookie, "/api/status");
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(false);
  });

  // ── (f) existing routes are now gated ─────────────────────────────────────────

  it("gates the existing /api/session and /api/capital behind auth", async () => {
    // Without a cookie → 401 (was previously reachable).
    expect((await req("/api/session", { method: "POST" })).status).toBe(401);
    expect(
      (
        await req("/api/capital", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ amount: 100000 }),
        })
      ).status,
    ).toBe(401);

    // With a cookie → /api/capital works (session is not configured here so it returns 503,
    // but crucially NOT 401 — the auth gate let it through).
    const cookie = (await login())!;
    const cap = await postJson(cookie, "/api/capital", { amount: 100000 });
    expect(cap.status).toBe(200);
    expect(settingsRepo.get(db).totalCapital).toBe(100000);
  });
});
