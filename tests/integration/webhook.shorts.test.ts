// Batch B (v2) — SHORT entries end to end through the webhook, plus the core dashboard API and
// reports. Written BEFORE implementation (TDD: red → green).
//
// HERMETIC: in-process app (createApp) + MockBroker + in-memory sqlite. No real network.
//
//   webhook   — SELL → decide → MockBroker SELL entry → fill → protective BUYs → target / stop
//               exit; `action` is case-insensitive on the wire; a stop-out on the short locks
//               the symbol for BOTH sides; an opposite alert while a position is open is
//               skipped position_exists (both directions); CNC+SELL → short_requires_mis; a
//               short-disabled symbol → side_not_allowed; idempotency key includes the action.
//   dashboard — symbols expose + accept allowLong/allowShort (defaults long ON / short OFF,
//               omitted on update = preserved); a CNC symbol cannot enable short; the sides
//               toggle route; positions carry their side.
//   reports   — strategy rows are split by side (JSON + a CSV `side` column) and a bySide
//               summary (long / short / total) is returned; ?side= filters.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { createApp } from "../../src/server/webhook.ts";
import {
  angelSessionRepo,
  dayStateRepo,
  lockoutRepo,
  symbolsRepo,
} from "../../src/store/repositories.ts";
import type { LtpSource } from "../../src/broker/types.ts";
import { settledFetch } from "../helpers/settle.ts";

const PASSWORD = "shorts-pw";
const SESSION_SECRET = "shorts-session";
const SECRET = "shared-secret";
const NOW = new Date("2026-05-23T04:30:00.000Z"); // 10:00 IST
const TODAY = "2026-05-23";

function seed(db: Database): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0)`,
  ).run(SECRET);
  // RELIANCE: both sides, MIS. SBIN: legacy row (defaults → long only). INFY: CNC long.
  db.query(
    `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct, allow_long, allow_short)
     VALUES ('RELIANCE', 1, 'MIS', 10, 1.0, 2.0, 2.0, 2.0, 1, 1)`,
  ).run();
  db.query(
    `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct)
     VALUES ('SBIN', 1, 'MIS', 5, 1.0, 2.0, 2.0, 2.0)`,
  ).run();
  db.query(
    `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct, band_lower_pct, band_upper_pct, allow_long, allow_short)
     VALUES ('INFY', 1, 'CNC', 5, 1.0, 2.0, 2.0, 2.0, 1, 1)`,
  ).run(); // allow_short=1 on CNC written directly (bypassing the API) to prove the engine gate
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "jwt", feedToken: "feed", generatedAt: NOW.toISOString() });
}

interface Pos {
  id: number;
  status: string;
  side: string;
  exit_reason: string | null;
  pnl: number | null;
}
function positions(db: Database): Pos[] {
  return db.query<Pos, []>("SELECT id, status, side, exit_reason, pnl FROM positions ORDER BY id").all();
}

describe("webhook — SELL opens a SHORT end to end", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    for (const s of ["RELIANCE", "SBIN", "INFY"]) broker.setLtp(s, s === "RELIANCE" ? 2500 : 700);
    fetch = settledFetch(createApp({ broker, db, now: () => NOW, auth: { password: PASSWORD, sessionSecret: SESSION_SECRET } }), db);
  });
  afterEach(() => db.close());

  async function alert(body: Record<string, unknown>): Promise<{ decision: string; reason?: string; entryOrderId?: string }> {
    const res = await fetch(
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "t1", ...body }),
      }),
    );
    return (await res.json()) as { decision: string; reason?: string; entryOrderId?: string };
  }

  it("SELL → SELL entry → fill → protective BUYs → target exit (P&L positive, no lockout)", async () => {
    const r = await alert({ action: "SELL" });
    expect(r.decision).toBe("PLACE");
    const entry = broker.getOrders().find((o) => o.id === r.entryOrderId)!;
    expect(entry).toMatchObject({ side: "SELL", kind: "LIMIT", purpose: "entry" }); // equity order-type swap: a marketable LIMIT (was MARKET)
    expect(positions(db)[0]).toMatchObject({ status: "pending", side: "SHORT" });

    await broker.markFilled(r.entryOrderId!, 2500);
    const stop = broker.getOrders().find((o) => o.purpose === "stop")!;
    const target = broker.getOrders().find((o) => o.purpose === "target")!;
    expect(stop.side).toBe("BUY");
    expect(stop.triggerPrice).toBeCloseTo(2525, 9);
    expect(target.side).toBe("BUY");
    expect(target.limitPrice).toBeCloseTo(2450, 9);

    await broker.markFilled(target.id, 2450);
    expect(positions(db)[0]).toMatchObject({ status: "closed", exit_reason: "target", pnl: 500 });
    expect(broker.getOrders().find((o) => o.id === stop.id)!.status).toBe("CANCELLED");
    expect(lockoutRepo.listSymbols(db, TODAY)).toEqual([]);

    // A target exit may re-enter — on EITHER side.
    expect((await alert({ action: "BUY", barTime: "t2" })).decision).toBe("PLACE");
  });

  it("a stop-out on the SHORT locks the symbol for BOTH sides for the rest of the day", async () => {
    const r = await alert({ action: "SELL" });
    await broker.markFilled(r.entryOrderId!, 2500);
    const stop = broker.getOrders().find((o) => o.purpose === "stop")!;
    await broker.markFilled(stop.id, 2525);
    expect(positions(db)[0]).toMatchObject({ exit_reason: "stop_loss", pnl: -250 });

    expect(await alert({ action: "SELL", barTime: "t2" })).toMatchObject({ decision: "SKIP", reason: "stopped_out_today" });
    expect(await alert({ action: "BUY", barTime: "t3" })).toMatchObject({ decision: "SKIP", reason: "stopped_out_today" });
  });

  it("a stop-out on a LONG also blocks a later SELL on the symbol", async () => {
    const r = await alert({ action: "BUY" });
    await broker.markFilled(r.entryOrderId!, 2500);
    const stop = broker.getOrders().find((o) => o.purpose === "stop")!;
    expect(stop.side).toBe("SELL");
    await broker.markFilled(stop.id, 2475);
    expect(await alert({ action: "SELL", barTime: "t2" })).toMatchObject({ decision: "SKIP", reason: "stopped_out_today" });
  });

  it("an opposite alert while a position is open is ignored (position_exists), both directions", async () => {
    const long = await alert({ action: "BUY" });
    expect(await alert({ action: "SELL", barTime: "t2" })).toMatchObject({ decision: "SKIP", reason: "position_exists" });
    // The long is untouched: still pending, no exit order placed.
    expect(positions(db)).toHaveLength(1);
    expect(broker.getOrders().filter((o) => o.purpose !== "entry")).toHaveLength(0);
    await broker.markFilled(long.entryOrderId!, 2500);
    const target = broker.getOrders().find((o) => o.purpose === "target")!;
    await broker.markFilled(target.id, 2550);

    await alert({ action: "SELL", barTime: "t3" });
    expect(await alert({ action: "BUY", barTime: "t4" })).toMatchObject({ decision: "SKIP", reason: "position_exists" });
  });

  it("action is case-insensitive on the wire ('sell', ' Sell ')", async () => {
    const r = await alert({ action: "sell" });
    expect(r.decision).toBe("PLACE");
    expect(positions(db)[0]!.side).toBe("SHORT");
  });

  it("the idempotency key includes the action: BUY and SELL on the same bar are distinct keys", async () => {
    expect((await alert({ action: "SELL", barTime: "same" })).decision).toBe("PLACE");
    // Same bar, same normalised action → duplicate (case does not create a new key).
    expect(await alert({ action: "sell", barTime: "same" })).toMatchObject({ decision: "SKIP", reason: "duplicate" });
    // Same bar, other action → NOT a duplicate (it reaches the gauntlet: position_exists).
    expect(await alert({ action: "BUY", barTime: "same" })).toMatchObject({ decision: "SKIP", reason: "position_exists" });
  });

  it("an unknown action is bad_action", async () => {
    // v3: EXIT is a real action now (exit_not_enabled on a v2 symbol); "CLOSE" is still unknown.
    expect(await alert({ action: "CLOSE" })).toMatchObject({ decision: "SKIP", reason: "bad_action" });
    expect(await alert({ action: "EXIT", barTime: "t9" })).toMatchObject({ decision: "SKIP", reason: "exit_not_enabled" });
  });

  it("SELL on a CNC symbol → short_requires_mis", async () => {
    expect(await alert({ action: "SELL", symbol: "INFY", price: 700 })).toMatchObject({
      decision: "SKIP",
      reason: "short_requires_mis",
    });
  });

  it("SELL on a symbol with shorts off (legacy default) → side_not_allowed; BUY still trades", async () => {
    expect(await alert({ action: "SELL", symbol: "SBIN", price: 700 })).toMatchObject({
      decision: "SKIP",
      reason: "side_not_allowed",
    });
    expect((await alert({ action: "BUY", symbol: "SBIN", price: 700, barTime: "t2" })).decision).toBe("PLACE");
  });
});

// ── Paper EOD for a LONG (regression pin for the eod-labelling fix) ───────────

interface StubLtp extends LtpSource {
  setLtp(symbol: string, price: number): void;
  onTick(h: (s: string, p: number) => void | Promise<void>): () => void;
}
function makeStubLtp(): StubLtp {
  const map = new Map<string, number>();
  const handlers: ((s: string, p: number) => void | Promise<void>)[] = [];
  return {
    getLtp(s) {
      const p = map.get(s);
      if (p === undefined) throw new Error(`no ltp ${s}`);
      return p;
    },
    setLtp(s, p) {
      map.set(s, p);
      for (const h of [...handlers]) void h(s, p);
    },
    onTick(h) {
      handlers.push(h);
      return () => handlers.splice(handlers.indexOf(h), 1);
    },
  };
}

describe("paper EOD square-off books 'eod' (no lockout) for a LONG too", () => {
  it("long paper position closes 'eod' at LTP with (exit − entry) × qty and no lockout", async () => {
    const db = openDb(":memory:");
    seed(db);
    const ltp = makeStubLtp();
    let clock = NOW;
    const paper = new PaperBroker({ db, ltpSource: ltp, slippageTicksFor: () => 0, tickSizeFor: () => 0.05, now: () => clock });
    const mgr = new OrderManager(paper, db, () => clock);
    paper.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
    // Equity order-type swap: a warm feed when the (now LIMIT) entry is placed → marketable → it fills
    // at the next tick's market price (slippage 0 here), as the MARKET entry did.
    ltp.setLtp("RELIANCE", 2500);
    await new Promise((r) => setTimeout(r, 0));
    await mgr.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "paper" });
    ltp.setLtp("RELIANCE", 2500);
    await new Promise((r) => setTimeout(r, 0));
    ltp.setLtp("RELIANCE", 2510);
    await new Promise((r) => setTimeout(r, 0));
    clock = new Date("2026-05-23T09:51:00.000Z");
    await paper.runEodSquareOff(clock);
    const row = positions(db)[0]!;
    expect(row).toMatchObject({ status: "closed", exit_reason: "eod", side: "LONG" });
    expect(row.pnl).toBeCloseTo(100, 6);
    expect(lockoutRepo.listSymbols(db, TODAY)).toEqual([]);
    paper.close();
    db.close();
  });
});

// ── Dashboard API ─────────────────────────────────────────────────────────────

describe("dashboard API — allowLong / allowShort + side", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;
  let cookie: string;

  beforeEach(async () => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    broker.setLtp("RELIANCE", 2500);
    fetch = settledFetch(createApp({ broker, db, now: () => NOW, auth: { password: PASSWORD, sessionSecret: SESSION_SECRET } }), db);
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

  function api(path: string, method = "GET", body?: unknown): Promise<Response> {
    const init: RequestInit = { method, headers: { cookie, "content-type": "application/json" } };
    if (body !== undefined) init.body = JSON.stringify(body);
    return fetch(new Request(`http://localhost${path}`, init));
  }

  const NEW_SYM = { symbol: "TCS", qty: 2, product: "MIS", slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 };

  it("GET /api/symbols exposes allowLong / allowShort", async () => {
    const { symbols } = (await (await api("/api/symbols")).json()) as { symbols: Record<string, unknown>[] };
    expect(symbols.find((s) => s.symbol === "RELIANCE")).toMatchObject({ allowLong: true, allowShort: true });
    expect(symbols.find((s) => s.symbol === "SBIN")).toMatchObject({ allowLong: true, allowShort: false });
  });

  it("a NEW symbol defaults to long ON / short OFF", async () => {
    expect((await api("/api/symbols", "POST", NEW_SYM)).status).toBe(200);
    expect(symbolsRepo.get(db, "TCS")).toMatchObject({ allowLong: true, allowShort: false });
  });

  it("POST accepts explicit switches; omitting them on an update PRESERVES the stored values", async () => {
    expect((await api("/api/symbols", "POST", { ...NEW_SYM, allowShort: true, allowLong: false })).status).toBe(200);
    expect(symbolsRepo.get(db, "TCS")).toMatchObject({ allowLong: false, allowShort: true });
    expect((await api("/api/symbols", "POST", { ...NEW_SYM, qty: 3 })).status).toBe(200);
    expect(symbolsRepo.get(db, "TCS")).toMatchObject({ qty: 3, allowLong: false, allowShort: true });
  });

  it("rejects allowShort on a CNC symbol (shorts are intraday only), incl. a product flip to CNC", async () => {
    const r1 = await api("/api/symbols", "POST", { ...NEW_SYM, product: "CNC", allowShort: true });
    expect(r1.status).toBe(400);
    expect(((await r1.json()) as { error: string }).error).toMatch(/MIS/);
    // RELIANCE has short ON; flipping it to CNC without turning short off is rejected.
    const r2 = await api("/api/symbols", "POST", { ...NEW_SYM, symbol: "RELIANCE", product: "CNC" });
    expect(r2.status).toBe(400);
    expect(symbolsRepo.get(db, "RELIANCE")!.product).toBe("MIS");
    // …but flipping to CNC while turning short off is fine.
    const r3 = await api("/api/symbols", "POST", { ...NEW_SYM, symbol: "RELIANCE", product: "CNC", allowShort: false });
    expect(r3.status).toBe(200);
  });

  it("rejects non-boolean switches", async () => {
    expect((await api("/api/symbols", "POST", { ...NEW_SYM, allowShort: "yes" })).status).toBe(400);
  });

  it("POST /api/symbols/:symbol/sides toggles one or both switches (validated + audited)", async () => {
    const r = await api("/api/symbols/SBIN/sides", "POST", { allowShort: true });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, symbol: "SBIN", allowLong: true, allowShort: true });
    expect(symbolsRepo.get(db, "SBIN")).toMatchObject({ allowShort: true });
    const audit = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE reason LIKE 'sides_changed%'")
      .get()!;
    expect(audit.n).toBe(1);

    expect((await api("/api/symbols/INFY/sides", "POST", { allowShort: true })).status).toBe(400); // CNC
    expect((await api("/api/symbols/NOPE/sides", "POST", { allowShort: true })).status).toBe(404);
    expect((await api("/api/symbols/SBIN/sides", "POST", {})).status).toBe(400);
    expect((await api("/api/symbols/SBIN/sides", "POST", { allowLong: 1 })).status).toBe(400);
  });

  it("GET /api/positions carries each position's side (active + closed)", async () => {
    const wh = await fetch(
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "p1", action: "SELL" }),
      }),
    );
    const { entryOrderId } = (await wh.json()) as { entryOrderId: string };
    let body = (await (await api("/api/positions")).json()) as { active: { side: string }[]; closed: { side: string }[] };
    expect(body.active[0]!.side).toBe("SHORT");
    await broker.markFilled(entryOrderId, 2500);
    const target = broker.getOrders().find((o) => o.purpose === "target")!;
    await broker.markFilled(target.id, 2450);
    body = (await (await api("/api/positions")).json()) as { active: { side: string }[]; closed: { side: string }[] };
    expect(body.closed[0]!.side).toBe("SHORT");
  });
});

// ── Reports ───────────────────────────────────────────────────────────────────

describe("reports — split by side", () => {
  let db: Database;
  let fetch: (req: Request) => Promise<Response>;
  let cookie: string;

  function insertClosed(symbol: string, side: "LONG" | "SHORT", pnl: number, closedAt: string): void {
    db.query(
      `INSERT INTO positions (symbol, qty, product, entry_price, status, opened_at, closed_at, exit_reason, pnl, mode, side)
       VALUES (?, 10, 'MIS', 2500, 'closed', ?, ?, ?, ?, 'live', ?)`,
    ).run(symbol, "2026-05-23T04:00:00.000Z", closedAt, pnl > 0 ? "target" : "stop_loss", pnl, side);
  }

  beforeEach(async () => {
    db = openDb(":memory:");
    seed(db);
    fetch = settledFetch(createApp({ broker: new MockBroker(), db, now: () => NOW, auth: { password: PASSWORD, sessionSecret: SESSION_SECRET } }), db);
    const login = await fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    insertClosed("RELIANCE", "LONG", 500, "2026-05-23T05:00:00.000Z");
    insertClosed("RELIANCE", "LONG", -250, "2026-05-23T05:10:00.000Z");
    insertClosed("RELIANCE", "SHORT", 500, "2026-05-23T05:20:00.000Z");
    insertClosed("RELIANCE", "SHORT", 300, "2026-05-23T05:30:00.000Z");
    insertClosed("RELIANCE", "SHORT", -250, "2026-05-23T05:40:00.000Z");
  });
  afterEach(() => db.close());

  function get(path: string): Promise<Response> {
    return fetch(new Request(`http://localhost${path}`, { headers: { cookie } }));
  }

  it("strategy rows are grouped per side, with a bySide long / short / total summary", async () => {
    const body = (await (await get("/api/reports/strategy?from=2026-05-23&to=2026-05-23")).json()) as {
      rows: { symbol: string; side: string; trades: number; grossPnl: number; wins: number }[];
      bySide: Record<"long" | "short" | "total", { trades: number; wins: number; losses: number; winRate: number; grossPnl: number }>;
    };
    const long = body.rows.find((r) => r.side === "LONG")!;
    const short = body.rows.find((r) => r.side === "SHORT")!;
    expect(long).toMatchObject({ symbol: "RELIANCE", trades: 2, grossPnl: 250, wins: 1 });
    expect(short).toMatchObject({ symbol: "RELIANCE", trades: 3, grossPnl: 550, wins: 2 });
    expect(body.bySide.long).toMatchObject({ trades: 2, wins: 1, losses: 1, grossPnl: 250 });
    expect(body.bySide.short).toMatchObject({ trades: 3, wins: 2, losses: 1, grossPnl: 550 });
    expect(body.bySide.total).toMatchObject({ trades: 5, wins: 3, losses: 2, grossPnl: 800 });
    expect(body.bySide.total.winRate).toBeCloseTo(0.6, 9);
  });

  it("?side=SHORT filters to the short rows only", async () => {
    const body = (await (await get("/api/reports/strategy?from=2026-05-23&to=2026-05-23&side=SHORT")).json()) as {
      rows: { side: string }[];
      bySide: Record<string, { trades: number }>;
    };
    expect(body.rows.every((r) => r.side === "SHORT")).toBe(true);
    expect(body.bySide.long!.trades).toBe(0);
  });

  it("the CSV gains a side column", async () => {
    const csv = await (await get("/api/reports/strategy?from=2026-05-23&to=2026-05-23&format=csv")).text();
    const [header, ...lines] = csv.trim().split(/\r?\n/);
    const cols = header!.split(",");
    expect(cols).toContain("side");
    const sideIdx = cols.indexOf("side");
    expect(lines.map((l) => l.split(",")[sideIdx]).sort()).toEqual(["LONG", "SHORT"]);
  });
});
