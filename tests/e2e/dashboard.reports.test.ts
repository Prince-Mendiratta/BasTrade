// Task J.4 — Dashboard Reports tab + promote-to-live confirm UX.
//
// Pragmatic HERMETIC e2e (no headless browser): we assert (1) the served HTML contains the
// Reports-tab markup + the mode pill + the global-paper banner element, (2) the served
// app.js targets the new endpoints, and (3) the full API flow round-trips end-to-end:
//   • GET /api/reports/system?format=csv returns text/csv,
//   • POST /api/symbols/:symbol/mode promotes a clean symbol to live,
//   • POST /api/symbols/:symbol/mode with an open position is rejected 409 (audit logged).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import {
  symbolsRepo,
  positionsRepo,
} from "../../src/store/repositories.ts";

const PASSWORD = "reports-ui-pw";
const SESSION_SECRET = "reports-ui-session";
const NOW = new Date("2026-05-23T04:30:00.000Z");

function seed(db: Database): void {
  db.query(
    `INSERT INTO settings
       (id, kill_switch, max_open_positions, max_daily_loss, total_capital,
        trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 'shared-secret', 0)`,
  ).run();
}

describe("dashboard Reports tab + promote-to-live (J.4)", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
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

  async function login(): Promise<string> {
    const r = await req("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    return r.headers.get("set-cookie")!.split(";")[0]!;
  }

  // ── (1) Served HTML carries the Reports + Symbols-tab Mode pill markup ─────

  it("serves the dashboard HTML with the Reports tab + symbols-mode pill + paper banner", async () => {
    const res = await req("/");
    expect(res.status).toBe(200);
    const html = await res.text();

    // Reports tab + sub-views.
    expect(html).toContain('data-tab="reports"');
    expect(html).toContain('id="section-reports"');
    expect(html).toContain('data-report-view="system"');
    expect(html).toContain('data-report-view="strategy"');

    // Filter controls.
    expect(html).toContain('id="reports-from"');
    expect(html).toContain('id="reports-to"');
    expect(html).toContain('id="reports-mode"');
    expect(html).toContain('id="reports-symbol"');
    expect(html).toContain('id="reports-strategy-id"');

    // CSV download controls.
    expect(html).toContain('id="reports-csv-system"');
    expect(html).toContain('id="reports-csv-strategy"');

    // Symbols-tab mode pill column header.
    expect(html.toLowerCase()).toContain("mode</th>");

    // Promote-to-live confirm modal.
    expect(html).toContain('id="mode-confirm-modal"');

    // Global-paper banner element.
    expect(html).toContain('id="global-paper-banner"');
  });

  // ── (2) Served JS references the new endpoints ──────────────────────────────

  it("served app.js references the J.4 endpoints", async () => {
    const res = await req("/app.js");
    expect(res.status).toBe(200);
    const js = await res.text();
    for (const endpoint of [
      "/api/reports/system",
      "/api/reports/strategy",
      "/api/symbols/", // promote-to-live: POST /api/symbols/:symbol/mode
      "/api/settings",
    ]) {
      expect(js).toContain(endpoint);
    }
    // The promote-to-live action path suffix.
    expect(js).toContain("/mode");
  });

  // ── (3) /api/reports/system?format=csv round-trips ──────────────────────────

  it("authenticated GET /api/reports/system?format=csv returns text/csv", async () => {
    const cookie = await login();
    const r = await req("/api/reports/system?from=2026-05-20&to=2026-05-24&format=csv", {
      headers: { cookie },
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/csv");
    const body = await r.text();
    expect(body.length).toBeGreaterThan(0);
    expect(body).toContain("metric");
  });

  // ── (4) Promote-to-live success (clean symbol, no open positions) ──────────

  it("POST /api/symbols/RELIANCE/mode { mode: 'live' } promotes a paper symbol with no positions", async () => {
    symbolsRepo.upsert(db, {
      symbol: "RELIANCE",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
      paperMode: true,
    });
    const cookie = await login();
    const r = await req("/api/symbols/RELIANCE/mode", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ mode: "live" }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { ok: boolean; mode: string };
    expect(body.ok).toBe(true);
    expect(body.mode).toBe("live");
    expect(symbolsRepo.get(db, "RELIANCE")?.paperMode).toBe(false);

    // An audit row of type 'decision' with reason 'mode_changed:paper->live' is present.
    const audit = db
      .query<{ reason: string | null }, []>(
        "SELECT reason FROM audit_log WHERE reason LIKE 'mode_changed:%' ORDER BY id DESC LIMIT 1",
      )
      .get();
    expect(audit?.reason).toBe("mode_changed:paper->live");
  });

  it("POST .../mode { mode: 'paper' } switches a live symbol back to paper", async () => {
    symbolsRepo.upsert(db, {
      symbol: "TCS",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
      paperMode: false,
    });
    const cookie = await login();
    const r = await req("/api/symbols/TCS/mode", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ mode: "paper" }),
    });
    expect(r.status).toBe(200);
    expect(symbolsRepo.get(db, "TCS")?.paperMode).toBe(true);

    const audit = db
      .query<{ reason: string | null }, []>(
        "SELECT reason FROM audit_log WHERE reason LIKE 'mode_changed:%' ORDER BY id DESC LIMIT 1",
      )
      .get();
    expect(audit?.reason).toBe("mode_changed:live->paper");
  });

  // ── (5) Promote-to-live blocked with an open position (409 + audit) ────────

  it("POST .../mode is rejected 409 when an open position exists; mode stays put", async () => {
    symbolsRepo.upsert(db, {
      symbol: "RELIANCE",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
      paperMode: true,
    });
    // Seed an open paper position so canChangeMode rejects.
    positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      product: "MIS",
      openedAt: new Date(),
      entryOrderId: "paper-x",
      slOrderId: "paper-y",
      targetOrderId: "paper-z",
      mode: "paper",
    });

    const cookie = await login();
    const r = await req("/api/symbols/RELIANCE/mode", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ mode: "live" }),
    });
    expect(r.status).toBe(409);
    const body = (await r.json()) as { ok: boolean; reason?: string };
    expect(body.ok).toBe(false);
    expect(body.reason).toBe("open_position");

    // The symbol stays paper.
    expect(symbolsRepo.get(db, "RELIANCE")?.paperMode).toBe(true);

    // An audit row reflects the rejection.
    const audit = db
      .query<{ reason: string | null }, []>(
        "SELECT reason FROM audit_log WHERE reason LIKE 'mode_change_rejected:%' ORDER BY id DESC LIMIT 1",
      )
      .get();
    expect(audit?.reason).toBe("mode_change_rejected:open_position");
  });

  // ── (6) Bad-mode + unknown-symbol → 400 / 404 ──────────────────────────────

  it("POST .../mode with an invalid mode returns 400", async () => {
    symbolsRepo.upsert(db, {
      symbol: "INFY",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
      paperMode: false,
    });
    const cookie = await login();
    const r = await req("/api/symbols/INFY/mode", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ mode: "garbage" }),
    });
    expect(r.status).toBe(400);
  });

  it("POST .../mode for an unknown symbol returns 404", async () => {
    const cookie = await login();
    const r = await req("/api/symbols/UNKNOWN/mode", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ mode: "live" }),
    });
    expect(r.status).toBe(404);
  });

  // ── (7) Gating ─────────────────────────────────────────────────────────────

  it("the mode-change endpoint requires authentication", async () => {
    const r = await req("/api/symbols/X/mode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "live" }),
    });
    expect(r.status).toBe(401);
  });

  it("served styles.css contains styles for the mode pill + modal + paper banner", async () => {
    const res = await req("/styles.css");
    expect(res.status).toBe(200);
    const css = await res.text();
    expect(css).toContain("mode-pill");
    expect(css).toContain("global-paper-banner");
    expect(css).toContain("mode-confirm-modal");
  });
});
