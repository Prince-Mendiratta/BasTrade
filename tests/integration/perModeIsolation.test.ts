// Task J.2 — Per-mode isolated halt + capital (TDD).
//
// Goals:
//   • Trip the paper daily-loss halt → live symbols still trade; paper symbols blocked.
//   • Trip the live halt → paper still trades; live symbol blocked.
//   • Paper capital consumption doesn't reduce live's available budget (and vice versa).
//   • /api/capital with mode='paper' sets paper_total_capital only;
//     mode='live' or default sets total_capital only. Both audited with mode.
//   • tradesCount + deployedCapital bump only the matching mode's columns on fills.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import {
  dayStateRepo,
  settingsRepo,
  symbolsRepo,
  angelSessionRepo,
  positionsRepo,
} from "../../src/store/repositories.ts";

const SECRET = "shared-secret";
const NOW = new Date("2026-05-23T04:30:00.000Z"); // 10:00 IST
const TODAY = "2026-05-23";

function seed(db: Database): void {
  // Global paper OFF so per-symbol paperMode flags pick the lane (mixed live/paper world).
  db.query(
    `INSERT INTO settings
       (id, kill_switch, max_open_positions, max_daily_loss, total_capital,
        trading_start, trading_end, webhook_secret,
        global_paper_mode, paper_total_capital)
     VALUES (1, 1, 10, 5000, 1000000, '09:15', '15:15', ?, 0, 500000)`,
  ).run(SECRET);
  // RELIANCE = LIVE; TCS = PAPER (per-symbol flag). Same prices/qty for symmetry.
  db.query(
    `INSERT INTO symbols
       (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct, paper_mode)
     VALUES ('RELIANCE', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0, 0)`,
  ).run();
  db.query(
    `INSERT INTO symbols
       (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct, paper_mode)
     VALUES ('TCS', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0, 1)`,
  ).run();
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  angelSessionRepo.set(db, {
    jwtToken: "test-jwt",
    feedToken: "test-feed",
    generatedAt: NOW.toISOString(),
  });
}

/**
 * The MockBroker mints "mock-N" order ids; OrderManager derives the position mode from
 * the order-id prefix ("paper-*" → paper, else live). To make this fixture's paper symbol
 * (TCS) actually flow as `mode='paper'`, we wrap MockBroker so TCS orders get a "paper-"
 * prefix. RELIANCE keeps the default numeric prefix → mode='live'. This keeps the test at
 * the webhook-integration layer without standing up the full RoutingBroker + PaperBroker.
 */
class ModeAwareMockBroker extends MockBroker {
  override async placeMarketBuy(symbol: string, qty: number, product: "MIS" | "CNC") {
    const id = await super.placeMarketBuy(symbol, qty, product);
    return this.maybeTagPaper(symbol, id);
  }
  override async placeMarketSell(symbol: string, qty: number, product: "MIS" | "CNC") {
    const id = await super.placeMarketSell(symbol, qty, product);
    return this.maybeTagPaper(symbol, id);
  }
  override async placeStopLoss(
    symbol: string,
    qty: number,
    triggerPrice: number,
    product: "MIS" | "CNC",
  ) {
    const r = await super.placeStopLoss(symbol, qty, triggerPrice, product);
    return { ...r, orderId: this.maybeTagPaper(symbol, r.orderId) };
  }
  override async placeTarget(
    symbol: string,
    qty: number,
    limitPrice: number,
    product: "MIS" | "CNC",
  ) {
    const r = await super.placeTarget(symbol, qty, limitPrice, product);
    return { ...r, orderId: this.maybeTagPaper(symbol, r.orderId) };
  }
  private maybeTagPaper(symbol: string, originalId: string): string {
    if (symbol === "TCS") {
      const newId = `paper-${originalId}`;
      // Rename the internal order so markFilled / cancel work against the new id.
      const internal = (this as unknown as { orders: { id: string }[] }).orders.find(
        (o) => o.id === originalId,
      );
      if (internal) internal.id = newId;
      return newId;
    }
    return originalId;
  }
}

const PASSWORD = "isolation-test-pw";
const SESSION_SECRET = "isolation-test-session";

describe("per-mode isolated halt + capital (J.2)", () => {
  let db: Database;
  let broker: ModeAwareMockBroker;
  let fetch: (req: Request) => Promise<Response>;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new ModeAwareMockBroker();
    seed(db);
    broker.setLtp("RELIANCE", 2500);
    broker.setLtp("TCS", 3500);
    fetch = createApp({
      broker,
      db,
      now: () => NOW,
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
    }).fetch;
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

  async function login(): Promise<string> {
    const r = await fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    return r.headers.get("set-cookie")!.split(";")[0]!;
  }

  function alertFor(symbol: string, barTime = "1716450900") {
    return {
      secret: SECRET,
      symbol,
      price: symbol === "RELIANCE" ? 2500 : 3500,
      barTime,
      action: "BUY",
    };
  }

  it("paper halt blocks paper symbols but lets live symbols trade", async () => {
    // Trip PAPER halt: paperRealizedPnl <= -maxDailyLoss (5000).
    dayStateRepo.update(db, TODAY, { paperHalted: true });

    // TCS = paper → should be blocked by daily_loss_halt.
    const r1 = await post(alertFor("TCS"));
    const b1 = (await r1.json()) as { decision: string; reason?: string };
    expect(b1.decision).toBe("SKIP");
    expect(b1.reason).toBe("daily_loss_halt");

    // RELIANCE = live → should proceed (live halt is unset).
    const r2 = await post(alertFor("RELIANCE"));
    const b2 = (await r2.json()) as { decision: string };
    expect(b2.decision).toBe("PLACE");
  });

  it("live halt blocks live symbols but lets paper symbols trade", async () => {
    dayStateRepo.update(db, TODAY, { halted: true });

    const r1 = await post(alertFor("RELIANCE"));
    const b1 = (await r1.json()) as { decision: string; reason?: string };
    expect(b1.decision).toBe("SKIP");
    expect(b1.reason).toBe("daily_loss_halt");

    const r2 = await post(alertFor("TCS"));
    const b2 = (await r2.json()) as { decision: string };
    expect(b2.decision).toBe("PLACE");
  });

  it("paper capital consumption does not reduce live's budget; paper has its own cap", async () => {
    // Add a second paper symbol so the post-fill capital check (NOT position_exists) gates it.
    db.query(
      `INSERT INTO symbols
         (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct, paper_mode)
       VALUES ('INFY', 1, 'MIS', 10, 1.0, 2.0, 0.0, 50.0, 1)`,
    ).run();
    broker.setLtp("INFY", 1500);

    // TCS paper (cost 35000) + INFY paper (cost 15000) together exceed paper cap of 36000.
    settingsRepo.update(db, { paperTotalCapital: 36000 });

    // Place + fill a TCS paper entry.
    const r1 = await post(alertFor("TCS"));
    expect(((await r1.json()) as { decision: string }).decision).toBe("PLACE");
    await fillLatestEntry(3500);

    // After the fill, paper_deployed_capital = 35000; live deployed = 0.
    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.paperDeployedCapital).toBe(35000);
    expect(day.deployedCapital).toBe(0);
    expect(day.paperTradesCount).toBe(1);
    expect(day.tradesCount).toBe(0);

    // Second paper symbol → blocked: paper has only ₹1000 free (needs ₹15000).
    const r2 = await fetch(
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          secret: SECRET,
          symbol: "INFY",
          price: 1500,
          barTime: "1716450960",
          action: "BUY",
        }),
      }),
    );
    const b2 = (await r2.json()) as { decision: string; reason?: string };
    expect(b2.decision).toBe("SKIP");
    expect(b2.reason).toBe("insufficient_capital");

    // But a RELIANCE live entry STILL has the full ₹1,000,000 available.
    const r3 = await post(alertFor("RELIANCE", "1716450990"));
    const b3 = (await r3.json()) as { decision: string };
    expect(b3.decision).toBe("PLACE");
  });

  it("entry-fill bumps the matching mode's columns only (tradesCount + deployedCapital)", async () => {
    // Place RELIANCE (live) + TCS (paper); fill each.
    await post(alertFor("RELIANCE"));
    await fillLatestEntry(2500);

    let day = dayStateRepo.get(db, TODAY)!;
    expect(day.tradesCount).toBe(1);
    expect(day.deployedCapital).toBe(25000);
    expect(day.paperTradesCount).toBe(0);
    expect(day.paperDeployedCapital).toBe(0);

    await post(alertFor("TCS", "1716450960"));
    await fillLatestEntry(3500);

    day = dayStateRepo.get(db, TODAY)!;
    expect(day.tradesCount).toBe(1);
    expect(day.deployedCapital).toBe(25000);
    expect(day.paperTradesCount).toBe(1);
    expect(day.paperDeployedCapital).toBe(35000);
  });

  it("exit fill (stop-loss) updates the position's mode lane and only that lane", async () => {
    // Place + fill TCS paper; then trigger the stop-loss fill.
    await post(alertFor("TCS"));
    await fillLatestEntry(3500);
    // The pending row is now open. Compute the SL order id and fill it at the SL price.
    const slOrderId = db
      .query<{ sl_order_id: string }, []>(
        "SELECT sl_order_id FROM positions WHERE status='open' ORDER BY id DESC LIMIT 1",
      )
      .get()!.sl_order_id;
    expect(slOrderId).toBeTruthy();
    await broker.markFilled(slOrderId, 3465); // 1% loss → -350

    const day = dayStateRepo.get(db, TODAY)!;
    // Paper lane updated.
    expect(day.paperRealizedPnl).toBeCloseTo(-350, 5);
    expect(day.paperDeployedCapital).toBe(0);
    // Live lane untouched.
    expect(day.realizedPnl).toBe(0);
    expect(day.deployedCapital).toBe(0);
    expect(day.halted).toBe(false);
  });

  it("a big paper loss trips paperHalted ONLY (live remains tradable)", async () => {
    // maxDailyLoss = 5000. Use a wider band so a big loss is allowed by the bands.
    symbolsRepo.upsert(db, {
      symbol: "TCS",
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 20, // 20% loss on ₹3500 × 10 = ₹7000 → trips the ₹5000 halt
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
      paperMode: true,
    });
    await post(alertFor("TCS"));
    await fillLatestEntry(3500);
    const slOrderId = db
      .query<{ sl_order_id: string }, []>(
        "SELECT sl_order_id FROM positions WHERE status='open' ORDER BY id DESC LIMIT 1",
      )
      .get()!.sl_order_id;
    await broker.markFilled(slOrderId, 2800); // -700 × 10 = -7000

    const day = dayStateRepo.get(db, TODAY)!;
    expect(day.paperHalted).toBe(true);
    expect(day.halted).toBe(false);
  });

  // ── /api/capital with mode parameter ────────────────────────────────────

  it("POST /api/capital with mode='paper' sets paper_total_capital only", async () => {
    const cookie = await login();
    const r = await fetch(
      new Request("http://localhost/api/capital", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ amount: 250000, mode: "paper" }),
      }),
    );
    expect(r.status).toBe(200);
    const s = settingsRepo.get(db);
    expect(s.paperTotalCapital).toBe(250000);
    expect(s.totalCapital).toBe(1000000); // unchanged (live cap)

    // Audited with the mode tag.
    const auditRow = db
      .query<{ payload: string | null }, []>(
        "SELECT payload FROM audit_log WHERE decision='CAPITAL' ORDER BY id DESC LIMIT 1",
      )
      .get();
    expect(auditRow?.payload).toContain("paper");
  });

  it("POST /api/capital without mode (or mode='live') sets total_capital only", async () => {
    const cookie = await login();
    const r = await fetch(
      new Request("http://localhost/api/capital", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ amount: 750000 }),
      }),
    );
    expect(r.status).toBe(200);
    const s = settingsRepo.get(db);
    expect(s.totalCapital).toBe(750000);
    expect(s.paperTotalCapital).toBe(500000); // unchanged
  });

  it("POST /api/capital with invalid mode returns 400", async () => {
    const cookie = await login();
    const r = await fetch(
      new Request("http://localhost/api/capital", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ amount: 100000, mode: "garbage" }),
      }),
    );
    expect(r.status).toBe(400);
  });

  // ── helpers ─────────────────────────────────────────────────────────────

  async function fillLatestEntry(price: number): Promise<void> {
    const entries = broker
      .getOrders()
      .filter((o) => o.type === "MARKET_BUY" && o.status === "OPEN");
    const last = entries[entries.length - 1]!;
    await broker.markFilled(last.id, price);
  }
  // Keep an unused-var-free closure for typecheck cleanliness:
  void positionsRepo;
});

// ── K.3 — race between gauntlet evaluation and broker placement ────────────────
//
// Repro: webhook resolves mode at decide-time (lane → live), then before the broker
// physically places the order, an operator (or a concurrent settings PUT) flips
// global_paper_mode → 1. Pre-K.3, RoutingBroker.placeMarketBuy re-resolves mode and
// would route to paper, even though the gauntlet evaluated against the LIVE lane
// (live capital cap, live halt, live counters). Post-K.3, the intent carries the
// mode the gauntlet picked, RoutingBroker honours it, and the order lands LIVE.

describe("K.3 — resolve mode once on the order path", () => {
  it("the order routes to the lane the gauntlet evaluated against, even if global_paper_mode flips before placement", async () => {
    const db = openDb(":memory:");
    seed(db);

    // Two underlying brokers — one routes paper, one routes live. RoutingBroker picks
    // between them. Each broker tags its order ids with its own prefix so the test can
    // unambiguously read back which one the order went to.
    const liveBroker = new MockBroker();
    const paperBroker = new MockBroker();
    paperBroker.setLtp("RELIANCE", 2500);
    liveBroker.setLtp("RELIANCE", 2500);
    // PaperBroker mints "paper-*" order ids in production; emulate that for routing.
    const originalPaperBuy = paperBroker.placeMarketBuy.bind(paperBroker);
    paperBroker.placeMarketBuy = async (s, q, p) => {
      const id = await originalPaperBuy(s, q, p);
      const internal = (paperBroker as unknown as { orders: { id: string }[] }).orders.find(
        (o) => o.id === id,
      );
      const newId = `paper-${id}`;
      if (internal) internal.id = newId;
      return newId;
    };

    // The race: inject a wrapper that flips global_paper_mode IMMEDIATELY before the
    // underlying broker placement. This is the same window an operator's settings PUT
    // could open in production.
    const { RoutingBroker } = await import("../../src/broker/routing.ts");
    const routing = new RoutingBroker({ db, paper: paperBroker, live: liveBroker });
    const originalRoutingBuy = routing.placeMarketBuy.bind(routing);
    routing.placeMarketBuy = (symbol, qty, product, mode) => {
      // Operator flips global paper mode mid-flight (after gauntlet, before placement).
      settingsRepo.update(db, { globalPaperMode: true });
      return originalRoutingBuy(symbol, qty, product, mode);
    };

    const fetch = createApp({
      broker: routing,
      db,
      now: () => NOW,
      auth: { password: PASSWORD, sessionSecret: SESSION_SECRET },
    }).fetch;

    const res = await fetch(
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          secret: SECRET,
          symbol: "RELIANCE",
          price: 2500,
          barTime: "1716450900",
          action: "BUY",
        }),
      }),
    );
    const body = (await res.json()) as { decision: string; entryOrderId?: string };
    expect(body.decision).toBe("PLACE");
    // The order must land on LIVE — i.e. the order id does NOT carry the paper- prefix.
    expect(body.entryOrderId).toBeDefined();
    expect(body.entryOrderId!.startsWith("paper-")).toBe(false);

    // The persisted position row mirrors the routing decision.
    const row = db
      .query<{ mode: string }, []>("SELECT mode FROM positions ORDER BY id DESC LIMIT 1")
      .get()!;
    expect(row.mode).toBe("live");

    db.close();
  });
});
