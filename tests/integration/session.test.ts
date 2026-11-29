// Task 1.5 — TOTP daily session: generateSession + POST /api/session + the webhook
// session gate. Written BEFORE implementation (TDD: red → green).
//
// HERMETIC: a local Bun.serve mock SmartAPI login endpoint returns the documented
// loginByPassword envelope; a separate mock serves placeOrder so the webhook can be
// exercised. No real credentials / network.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { generateSession } from "../../src/broker/session.ts";
import { angelSessionRepo, dayStateRepo } from "../../src/store/repositories.ts";
import { settledFetch } from "../helpers/settle.ts";

const SECRET = "shared-secret";
const TODAY = "2026-05-23";

// ── Mock SmartAPI login server ────────────────────────────────────────────────

interface CapturedLogin {
  path: string;
  body: Record<string, unknown>;
}

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
const captured: CapturedLogin[] = [];
let loginResponder: (body: Record<string, unknown>) => unknown;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }
      captured.push({ path: url.pathname, body });
      return Response.json(loginResponder(body));
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

const loginSuccess = {
  status: true,
  message: "SUCCESS",
  errorcode: "",
  data: {
    jwtToken: "jwt-abc",
    refreshToken: "refresh-xyz",
    feedToken: "feed-123",
  },
};

function makeRest(): SmartApiRest {
  return new SmartApiRest({ baseUrl, apiKey: "test-api-key", getJwt: () => "" });
}

describe("generateSession", () => {
  beforeEach(() => {
    captured.length = 0;
    loginResponder = () => loginSuccess;
  });

  it("calls loginByPassword with clientcode/password/totp and returns jwt+feed tokens", async () => {
    const rest = makeRest();
    const session = await generateSession(rest, "C123", "1234", "987654");
    expect(session.jwtToken).toBe("jwt-abc");
    expect(session.feedToken).toBe("feed-123");

    expect(captured.length).toBe(1);
    const { path, body } = captured[0]!;
    expect(path).toContain("loginByPassword");
    expect(body.clientcode).toBe("C123");
    expect(body.password).toBe("1234");
    expect(body.totp).toBe("987654");
  });

  it("throws BrokerError on a status:false login envelope", async () => {
    loginResponder = () => ({
      status: false,
      message: "Invalid totp",
      errorcode: "AB1050",
      data: null,
    });
    const rest = makeRest();
    await expect(generateSession(rest, "C123", "1234", "000000")).rejects.toThrow();
  });
});

// ── App-level: /api/session route + webhook session gate ──────────────────────

// Dashboard auth (Task 1.9): /api/session is now gated, so the test logs in and replays
// the issued session cookie on every /api/session call.
const PASSWORD = "dash-pw";
const SESSION_SECRET = "dash-session-secret";

describe("POST /api/session + session gate", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;
  let cookie: string;

  /** A POST /api/session request carrying the dashboard session cookie. */
  function postSession(): Promise<Response> {
    return fetch(
      new Request("http://localhost/api/session", { method: "POST", headers: { cookie } }),
    );
  }

  function seed(): void {
    db.query(
      // J.2 — global_paper_mode=0 keeps live semantics; this test pre-dates per-mode isolation.
      `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
       VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0)`,
    ).run(SECRET);
    db.query(
      `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct)
       VALUES ('RELIANCE', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0)`,
    ).run();
    dayStateRepo.ensureToday(db, TODAY);
    dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  }

  beforeEach(async () => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed();
    broker.setLtp("RELIANCE", 2500);
    captured.length = 0;
    loginResponder = () => loginSuccess;
    fetch = settledFetch(createApp({
      broker,
      db,
      now: () => new Date("2026-05-23T04:30:00.000Z"),
      sessionRest: makeRest(),
      totpProvider: () => "987654",
      sessionCredentials: { clientCode: "C123", mpin: "1234" },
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

  afterEach(() => db.close());

  const validAlert = {
    secret: SECRET,
    symbol: "RELIANCE",
    price: 2500,
    barTime: "1716450900",
    action: "BUY",
  };

  function postWebhook(body: unknown): Promise<Response> {
    return fetch(
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  it("POST /api/session logs in and stores jwt+feed tokens", async () => {
    const res = await postSession();
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(true);

    const stored = angelSessionRepo.get(db);
    expect(stored?.jwtToken).toBe("jwt-abc");
    expect(stored?.feedToken).toBe("feed-123");
    expect(stored?.generatedAt).toBeDefined();

    // The login was sent with the current TOTP.
    expect(captured[0]!.body.totp).toBe("987654");
  });

  it("POST /api/session returns failure JSON on a login error", async () => {
    loginResponder = () => ({ status: false, message: "Invalid totp", errorcode: "AB1050", data: null });
    const res = await postSession();
    const json = (await res.json()) as { ok: boolean; error?: string };
    expect(json.ok).toBe(false);
    expect(angelSessionRepo.get(db)).toBeUndefined();
  });

  it("webhook refuses to trade with reason no_session when angel_session is empty", async () => {
    const res = await postWebhook(validAlert);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { decision: string; reason: string };
    expect(json.decision).toBe("SKIP");
    expect(json.reason).toBe("no_session");

    // No order was placed.
    expect(broker.getOrders().filter((o) => o.type === "MARKET_BUY").length).toBe(0);

    // Audited as a decision skip with reason no_session.
    const row = db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE type='decision' AND reason='no_session'",
      )
      .get();
    expect(row!.n).toBe(1);
  });

  it("webhook trades after a session is established via /api/session", async () => {
    await postSession();
    const res = await postWebhook(validAlert);
    const json = (await res.json()) as { decision: string };
    expect(json.decision).toBe("PLACE");
    expect(broker.getOrders().filter((o) => o.type === "MARKET_BUY").length).toBe(1);
  });
});
