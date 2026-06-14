// Task J.3 — Reports API (system + strategy P&L + CSV).
//
// Hermetic integration: createApp + MockBroker + in-memory sqlite. Seeds a known set of
// closed positions across two symbols, two strategyIds, and both modes, then asserts:
//   • GET /api/reports/system returns the correct aggregates (and filters by date/mode).
//   • GET /api/reports/strategy returns the right per-group rows (trades, wins/losses,
//     winRate, gross/net P&L, drawdown), and respects mode/symbol/strategyId filters.
//   • ?format=csv returns valid CSV with the right header + row count.
//   • The endpoints are gated by the dashboard session cookie.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";

const SECRET = "shared-secret";
const PASSWORD = "reports-pw";
const SESSION_SECRET = "reports-session";
const NOW = new Date("2026-05-23T10:00:00.000Z");

function seedSettings(db: Database): void {
  db.query(
    `INSERT INTO settings
       (id, kill_switch, max_open_positions, max_daily_loss, total_capital,
        trading_start, trading_end, webhook_secret, global_paper_mode, paper_total_capital)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0, 500000)`,
  ).run(SECRET);
}

/**
 * Insert a closed position row directly. Lets the test build a deterministic fixture without
 * driving the whole webhook lifecycle (which would require 10× the LTP+fill plumbing).
 */
function insertClosed(
  db: Database,
  p: {
    symbol: string;
    qty: number;
    entryPrice: number;
    exitReason: "stop_loss" | "target";
    pnl: number;
    openedAt: string;
    closedAt: string;
    mode: "paper" | "live";
    strategyId: string | null;
  },
): void {
  db.query(
    `INSERT INTO positions
       (symbol, qty, product, entry_price, status, opened_at, closed_at, exit_reason, pnl, mode, strategy_id)
     VALUES (?, ?, 'MIS', ?, 'closed', ?, ?, ?, ?, ?, ?)`,
  ).run(
    p.symbol,
    p.qty,
    p.entryPrice,
    p.openedAt,
    p.closedAt,
    p.exitReason,
    p.pnl,
    p.mode,
    p.strategyId,
  );
}

/**
 * Insert an audit row directly with an EXPLICIT timestamp. The repo's `auditRepo.append`
 * stamps `new Date()` (the real wall clock), which would land outside this fixture's
 * injected-clock date window and make the skip-histogram assertion depend on the real
 * date the suite happens to run. Stamping the fixture's own NOW keeps the test deterministic.
 */
function insertAudit(
  db: Database,
  a: { ts: string; type: string; decision: string | null; reason: string | null },
): void {
  db.query(
    "INSERT INTO audit_log (ts, type, payload, decision, reason, latency_ms) VALUES (?, ?, NULL, ?, ?, NULL)",
  ).run(a.ts, a.type, a.decision, a.reason);
}

describe("Reports API (J.3)", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;
  let cookie: string;

  beforeEach(async () => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seedSettings(db);
    fetch = createApp({
      broker,
      db,
      now: () => NOW,
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
    }).fetch;
    // Login to obtain a session cookie for the gated /api/reports routes.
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

  function authed(path: string): Promise<Response> {
    return fetch(new Request(`http://localhost${path}`, { headers: { cookie } }));
  }

  /**
   * Fixture: 10 closed positions spanning today (2026-05-23). 2 symbols × 2 strategyIds ×
   * mixed modes. Wins are positive pnl, losses negative.
   *
   *   RELIANCE live  strat-A  +500   target
   *   RELIANCE live  strat-A  -250   stop_loss
   *   RELIANCE live  strat-B  +800   target
   *   TCS      live  strat-A  -200   stop_loss
   *   TCS      live  null     +600   target
   *
   *   RELIANCE paper strat-A  +400   target
   *   RELIANCE paper strat-A  -150   stop_loss
   *   TCS      paper strat-B  -300   stop_loss
   *   TCS      paper strat-B  +900   target
   *   TCS      paper null     -100   stop_loss
   */
  function seedFixture(): void {
    const closedAtBase = "2026-05-23T05:30:00.000Z";
    const openedAt = "2026-05-23T05:00:00.000Z";
    const rows: Array<Parameters<typeof insertClosed>[1]> = [
      { symbol: "RELIANCE", qty: 10, entryPrice: 2500, exitReason: "target",    pnl: 500, openedAt, closedAt: closedAtBase, mode: "live",  strategyId: "strat-A" },
      { symbol: "RELIANCE", qty: 10, entryPrice: 2500, exitReason: "stop_loss", pnl: -250, openedAt, closedAt: closedAtBase, mode: "live",  strategyId: "strat-A" },
      { symbol: "RELIANCE", qty: 10, entryPrice: 2500, exitReason: "target",    pnl: 800, openedAt, closedAt: closedAtBase, mode: "live",  strategyId: "strat-B" },
      { symbol: "TCS",      qty: 10, entryPrice: 3500, exitReason: "stop_loss", pnl: -200, openedAt, closedAt: closedAtBase, mode: "live",  strategyId: "strat-A" },
      { symbol: "TCS",      qty: 10, entryPrice: 3500, exitReason: "target",    pnl: 600, openedAt, closedAt: closedAtBase, mode: "live",  strategyId: null },
      { symbol: "RELIANCE", qty: 10, entryPrice: 2500, exitReason: "target",    pnl: 400, openedAt, closedAt: closedAtBase, mode: "paper", strategyId: "strat-A" },
      { symbol: "RELIANCE", qty: 10, entryPrice: 2500, exitReason: "stop_loss", pnl: -150, openedAt, closedAt: closedAtBase, mode: "paper", strategyId: "strat-A" },
      { symbol: "TCS",      qty: 10, entryPrice: 3500, exitReason: "stop_loss", pnl: -300, openedAt, closedAt: closedAtBase, mode: "paper", strategyId: "strat-B" },
      { symbol: "TCS",      qty: 10, entryPrice: 3500, exitReason: "target",    pnl: 900, openedAt, closedAt: closedAtBase, mode: "paper", strategyId: "strat-B" },
      { symbol: "TCS",      qty: 10, entryPrice: 3500, exitReason: "stop_loss", pnl: -100, openedAt, closedAt: closedAtBase, mode: "paper", strategyId: null },
    ];
    for (const row of rows) insertClosed(db, row);
  }

  // ── Strategy report ─────────────────────────────────────────────────────────

  it("strategy report aggregates per (symbol, strategyId, mode); winRate + pnl correct", async () => {
    seedFixture();
    const res = await authed("/api/reports/strategy?from=2026-05-22&to=2026-05-24");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: Array<Record<string, unknown>> };
    expect(Array.isArray(body.rows)).toBe(true);

    // Build a lookup keyed by (symbol|strategyId|mode) → row.
    const lookup = new Map<string, Record<string, unknown>>();
    for (const r of body.rows) {
      lookup.set(`${r.symbol}|${r.strategyId ?? "default"}|${r.mode}`, r);
    }

    // RELIANCE live strat-A: 2 trades, 1 win (+500), 1 loss (-250) → winRate=0.5, gross=+250.
    const relALive = lookup.get("RELIANCE|strat-A|live")!;
    expect(relALive.trades).toBe(2);
    expect(relALive.wins).toBe(1);
    expect(relALive.losses).toBe(1);
    expect(relALive.winRate).toBe(0.5);
    expect(relALive.grossPnl).toBe(250);
    expect(relALive.netPnl).toBe(250);
    expect(relALive.avgWin).toBe(500);
    expect(relALive.avgLoss).toBe(-250);

    // TCS paper strat-B: 2 trades, 1 win (+900), 1 loss (-300) → +600 gross.
    const tcsBPaper = lookup.get("TCS|strat-B|paper")!;
    expect(tcsBPaper.trades).toBe(2);
    expect(tcsBPaper.wins).toBe(1);
    expect(tcsBPaper.losses).toBe(1);
    expect(tcsBPaper.grossPnl).toBe(600);
    expect(tcsBPaper.winRate).toBe(0.5);

    // RELIANCE live strat-B (the +800 target): 1 trade, all wins.
    const relBLive = lookup.get("RELIANCE|strat-B|live")!;
    expect(relBLive.trades).toBe(1);
    expect(relBLive.wins).toBe(1);
    expect(relBLive.losses).toBe(0);
    expect(relBLive.winRate).toBe(1);
    expect(relBLive.grossPnl).toBe(800);

    // null strategyId is bucketed as "default" / null and tracked separately.
    const tcsNullLive = lookup.get("TCS|default|live")!;
    expect(tcsNullLive.trades).toBe(1);
    expect(tcsNullLive.grossPnl).toBe(600);

    const tcsNullPaper = lookup.get("TCS|default|paper")!;
    expect(tcsNullPaper.trades).toBe(1);
    expect(tcsNullPaper.grossPnl).toBe(-100);

    // Total = 10 distinct (symbol, strategy, mode) groups in the fixture.
    expect(body.rows.length).toBe(7);
  });

  it("strategy report filters by mode", async () => {
    seedFixture();
    const res = await authed("/api/reports/strategy?from=2026-05-22&to=2026-05-24&mode=paper");
    const body = (await res.json()) as { rows: Array<{ mode: string }> };
    expect(body.rows.length).toBeGreaterThan(0);
    for (const row of body.rows) expect(row.mode).toBe("paper");
  });

  it("strategy report filters by symbol AND strategyId", async () => {
    seedFixture();
    const res = await authed(
      "/api/reports/strategy?from=2026-05-22&to=2026-05-24&symbol=RELIANCE&strategyId=strat-A",
    );
    const body = (await res.json()) as { rows: Array<{ symbol: string; strategyId: string }> };
    for (const row of body.rows) {
      expect(row.symbol).toBe("RELIANCE");
      expect(row.strategyId).toBe("strat-A");
    }
  });

  it("strategy report computes drawdown over the date range per group", async () => {
    // Two trades, win then loss → drawdown is the loss amount (peak then trough).
    insertClosed(db, {
      symbol: "WIPRO",
      qty: 10,
      entryPrice: 500,
      exitReason: "target",
      pnl: 100,
      openedAt: "2026-05-23T05:00:00.000Z",
      closedAt: "2026-05-23T05:10:00.000Z",
      mode: "live",
      strategyId: "test-dd",
    });
    insertClosed(db, {
      symbol: "WIPRO",
      qty: 10,
      entryPrice: 500,
      exitReason: "stop_loss",
      pnl: -250,
      openedAt: "2026-05-23T05:30:00.000Z",
      closedAt: "2026-05-23T05:40:00.000Z",
      mode: "live",
      strategyId: "test-dd",
    });
    const res = await authed("/api/reports/strategy?from=2026-05-22&to=2026-05-24&symbol=WIPRO");
    const body = (await res.json()) as { rows: Array<{ maxDrawdown: number }> };
    // Peak +100, trough -150 → drawdown 250.
    expect(body.rows[0]!.maxDrawdown).toBe(250);
  });

  it("strategy report excludes OPEN positions from aggregates", async () => {
    // An open position (no exit_reason / no closed_at) must not be counted in P&L aggregates.
    db.query(
      `INSERT INTO positions
         (symbol, qty, product, entry_price, sl_price, target_price, status, opened_at, mode, strategy_id)
       VALUES ('INFY', 10, 'MIS', 1500, 1485, 1530, 'open', '2026-05-23T05:00:00.000Z', 'live', 'strat-A')`,
    ).run();
    const res = await authed("/api/reports/strategy?from=2026-05-22&to=2026-05-24&symbol=INFY");
    const body = (await res.json()) as { rows: Array<Record<string, unknown>> };
    expect(body.rows.length).toBe(0);
  });

  // ── System report ────────────────────────────────────────────────────────────

  it("system report counts orders placed by mode + open-positions snapshot", async () => {
    seedFixture();
    // An open paper position contributes to the snapshot.
    db.query(
      `INSERT INTO positions
         (symbol, qty, product, entry_price, sl_price, target_price, status, opened_at, mode)
       VALUES ('INFY', 10, 'MIS', 1500, 1485, 1530, 'open', '2026-05-23T05:00:00.000Z', 'paper')`,
    ).run();

    const res = await authed("/api/reports/system?from=2026-05-22&to=2026-05-24");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      orders: { placed: { paper: number; live: number }; errors: number };
      openPositionsSnapshot: { paper: number; live: number };
    };
    // 5 closed paper + 1 open paper opened today = 6 paper "orders placed" in the window.
    expect(body.orders.placed.paper).toBe(6);
    expect(body.orders.placed.live).toBe(5);
    expect(body.openPositionsSnapshot.paper).toBe(1);
    expect(body.openPositionsSnapshot.live).toBe(0);
  });

  it("K.4: system report with ?mode=paper filters positions aggregates to paper only", async () => {
    seedFixture();
    const res = await authed("/api/reports/system?from=2026-05-22&to=2026-05-24&mode=paper");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      orders: { placed: { paper: number; live: number } };
      openPositionsSnapshot: { paper: number; live: number };
      filters?: { mode?: string };
      notes?: string[];
    };
    // Paper-only: live counts go to zero in the positions-derived aggregates.
    expect(body.orders.placed.paper).toBe(5);
    expect(body.orders.placed.live).toBe(0);
    expect(body.openPositionsSnapshot.live).toBe(0);
    // Surface that some audit-log-derived fields stay cross-lane (we picked option (a)).
    expect(body.notes).toBeDefined();
    expect(body.notes!.join(" ")).toContain("cross-lane");
  });

  it("K.4: system report with ?mode=live filters positions aggregates to live only", async () => {
    seedFixture();
    const res = await authed("/api/reports/system?from=2026-05-22&to=2026-05-24&mode=live");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      orders: { placed: { paper: number; live: number } };
      openPositionsSnapshot: { paper: number; live: number };
    };
    expect(body.orders.placed.live).toBe(5);
    expect(body.orders.placed.paper).toBe(0);
  });

  it("system report tallies the skip-reason histogram from audit rows", async () => {
    // Seed audit rows that look like skip decisions, stamped inside the queried window
    // (the fixture clock NOW = 2026-05-23, within from=2026-05-22 / to=2026-05-24).
    const ts = NOW.toISOString();
    insertAudit(db, { ts, type: "decision", decision: "SKIP", reason: "duplicate" });
    insertAudit(db, { ts, type: "decision", decision: "SKIP", reason: "duplicate" });
    insertAudit(db, { ts, type: "decision", decision: "SKIP", reason: "bad_secret" });

    const res = await authed("/api/reports/system?from=2026-05-22&to=2026-05-24");
    const body = (await res.json()) as {
      webhooks: { total: number; byReason: Record<string, number> };
    };
    expect(body.webhooks.byReason.duplicate).toBe(2);
    expect(body.webhooks.byReason.bad_secret).toBe(1);
  });

  // ── CSV export ─────────────────────────────────────────────────────────────

  it("strategy report ?format=csv returns valid CSV with header + one row per group", async () => {
    seedFixture();
    const res = await authed("/api/reports/strategy?from=2026-05-22&to=2026-05-24&format=csv");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    const csv = await res.text();
    const lines = csv.trim().split(/\r?\n/);
    // 1 header + 7 rows.
    expect(lines.length).toBe(8);
    expect(lines[0]).toContain("symbol");
    expect(lines[0]).toContain("strategyId");
    expect(lines[0]).toContain("mode");
    expect(lines[0]).toContain("netPnl");
  });

  it("strategy report CSV uses CRLF line terminators (Excel-friendly)", async () => {
    seedFixture();
    const res = await authed("/api/reports/strategy?from=2026-05-22&to=2026-05-24&format=csv");
    const csv = await res.text();
    expect(csv).toContain("\r\n");
  });

  it("system report ?format=csv returns a valid CSV", async () => {
    seedFixture();
    const res = await authed("/api/reports/system?from=2026-05-22&to=2026-05-24&format=csv");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    const csv = await res.text();
    // System report CSV is metric-name, value rows.
    expect(csv).toContain("ordersPlacedPaper");
    expect(csv).toContain("ordersPlacedLive");
  });

  // ── Gating ─────────────────────────────────────────────────────────────────

  it("reports endpoints require a session cookie", async () => {
    const res = await fetch(new Request("http://localhost/api/reports/system"));
    expect(res.status).toBe(401);
  });

  // ── CSV quoting safety ──────────────────────────────────────────────────────

  it("CSV writer safely quotes values containing commas (defensive)", async () => {
    // The strategyId regex rejects commas upstream, but a closed position's symbol or
    // exit-reason field could theoretically pick up odd values from the future; the writer
    // must quote them defensively. Insert a row with a comma-bearing strategyId (bypassing
    // the webhook regex by inserting directly).
    insertClosed(db, {
      symbol: "XYZ",
      qty: 1,
      entryPrice: 100,
      exitReason: "target",
      pnl: 5,
      openedAt: "2026-05-23T05:00:00.000Z",
      closedAt: "2026-05-23T05:10:00.000Z",
      mode: "live",
      strategyId: "comma,inside",
    });
    const res = await authed("/api/reports/strategy?from=2026-05-22&to=2026-05-24&symbol=XYZ&format=csv");
    const csv = await res.text();
    expect(csv).toContain('"comma,inside"');
  });
});
