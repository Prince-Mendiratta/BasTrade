// Wave 2 F6 — the dashboard's read views for futures (src/server/futuresView.ts + its routes).
//
// HERMETIC: in-process createApp + MockBroker + in-memory sqlite; the NFO resolver is the shared
// fixture. Covers:
//   • protectionOf — the protection badge's state, by priority (pure);
//   • GET /api/positions — FUT rows carry contract, lots, margin held, LTP-based points / ₹ P&L and
//     the protection state; the legacy keys stay (the old dashboard still reads them);
//   • GET /api/futures-quote — lot size, contract, LTP and the margin per lot for the symbol editor;
//   • GET /api/status — today's futures margin budget and the margin held per lane;
//   • GET /api/reports/futures — closed FUT trades by underlying and contract;
//   • marginHealth — the margin cache's freshness for the health panel (pure).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { settingsRepo, dayStateRepo, futuresSettingsRepo, lockoutRepo } from "../../src/store/repositories.ts";
import { MarginCache } from "../../src/broker/marginCache.ts";
import { protectionOf, marginHealth, type ProtectionInput } from "../../src/server/futuresView.ts";
import { settledFetch } from "../helpers/settle.ts";
import { NIFTY_DEC, nfoResolver } from "../helpers/nfo.ts";

const PASSWORD = "pw";
const NOW = new Date("2026-12-01T04:30:00.000Z"); // 10:00 IST

const base: ProtectionInput = {
  status: "open",
  slOrderId: "SL1",
  nakedSince: null,
  stopGapSeenAt: null,
  stopReprices: 0,
  stopGapState: null,
  stopGapFlattens: 0,
  eodState: null,
  exits: [],
  openedAt: null,
};
const limits = { stopFlattenAttempts: 3, exitRepriceAttempts: 3 };

describe("protectionOf", () => {
  it("a working stop with nothing else going on", () => {
    expect(protectionOf(base, limits)).toMatchObject({ state: "stop_working" });
  });
  it("a pending entry is not protected yet", () => {
    expect(protectionOf({ ...base, status: "pending", slOrderId: null }, limits)).toMatchObject({ state: "entry_working" });
  });
  it("the market past the stop: the gap watch is repricing", () => {
    expect(protectionOf({ ...base, stopGapSeenAt: "2026-12-01T04:29:00Z", stopReprices: 2 }, limits)).toMatchObject({ state: "gap_repricing", stopReprices: 2 });
  });
  it("a flatten / square-off working → exit in flight", () => {
    expect(protectionOf({ ...base, stopGapState: "flattening" }, limits)).toMatchObject({ state: "exit_in_flight", reason: "gap_flatten" });
    expect(protectionOf({ ...base, eodState: "squaring" }, limits)).toMatchObject({ state: "exit_in_flight", reason: "square_off" });
    expect(protectionOf({ ...base, exits: [{ role: "F", reprices: 1 }] }, limits)).toMatchObject({ state: "exit_in_flight" });
  });
  it("every gap flatten used, an exit repriced out, or the square-off gave up → act by hand", () => {
    expect(protectionOf({ ...base, stopGapFlattens: 3 }, limits)).toMatchObject({ state: "act_by_hand", reason: "stop_gap_flatten_exhausted" });
    expect(protectionOf({ ...base, exits: [{ role: "Q", reprices: 3 }] }, limits)).toMatchObject({ state: "act_by_hand", reason: "exit_reprice_exhausted" });
    expect(protectionOf({ ...base, eodState: "gave_up" }, limits)).toMatchObject({ state: "act_by_hand", reason: "squareoff_gave_up" });
  });
  it("no working stop on an open row → unprotected", () => {
    expect(protectionOf({ ...base, slOrderId: null }, limits)).toMatchObject({ state: "unprotected" });
    expect(protectionOf({ ...base, nakedSince: "2026-12-01T04:29:00Z" }, limits)).toMatchObject({ state: "unprotected" });
  });
  it("says since when: no stop since naked_since, the gap watch since stop_gap_seen_at, else null", () => {
    expect(protectionOf({ ...base, nakedSince: "2026-12-01T04:29:00Z" }, limits).since).toBe("2026-12-01T04:29:00Z");
    // No naked_since recorded: fall back to the open time (never an unknown start).
    expect(protectionOf({ ...base, slOrderId: null, openedAt: "2026-12-01T04:00:00Z" }, limits).since).toBe("2026-12-01T04:00:00Z");
    expect(protectionOf({ ...base, slOrderId: null, openedAt: null }, limits).since).toBeNull();
    expect(protectionOf({ ...base, stopGapSeenAt: "2026-12-01T04:28:00Z", stopReprices: 1 }, limits).since).toBe("2026-12-01T04:28:00Z");
    expect(protectionOf(base, limits).since).toBeNull();
  });
  it("act by hand outranks everything else", () => {
    expect(protectionOf({ ...base, stopGapFlattens: 3, eodState: "squaring", slOrderId: null }, limits).state).toBe("act_by_hand");
  });
});

describe("marginHealth", () => {
  it("reports each contract's quote age against the max age; no quote = missing", () => {
    const now = Date.parse("2026-12-01T04:30:00Z");
    const h = marginHealth({
      contracts: [NIFTY_DEC, { ...NIFTY_DEC, token: "1", tradingsymbol: "NIFTY25JAN27FUT", expiry: "2027-01-25" }],
      quote: (c) => (c.token === NIFTY_DEC.token ? { perLot: 190_000, asOf: now - 120_000, source: "angel" } : undefined),
      nowMs: now,
      maxAgeS: 600,
      fallbackPct: 15,
    });
    expect(h.maxAgeS).toBe(600);
    expect(h.fallbackPct).toBe(15);
    expect(h.contracts[0]).toMatchObject({ contract: "NIFTY29DEC26FUT", underlying: "NIFTY", lotSize: 65, perLot: 190_000, ageS: 120, fresh: true });
    expect(h.contracts[1]).toMatchObject({ contract: "NIFTY25JAN27FUT", perLot: null, ageS: null, fresh: false });
  });
});

describe("F6 dashboard futures routes", () => {
  let db: Database;
  let broker: MockBroker;
  let fetch: (req: Request) => Promise<Response>;
  let cookie = "";
  let margins: MarginCache;

  function insertFut(over: Record<string, unknown> = {}): number {
    const row = {
      symbol: "NIFTY1!", qty: 130, entry_price: 25_700, sl_price: 25_443, target_price: 26_214, product: "MIS", status: "open",
      opened_at: "2026-12-01T04:00:00.000Z", mode: "paper", side: "LONG", sl_order_id: "SL1", target_order_id: "T1",
      inst_kind: "FUT", inst_underlying: "NIFTY", inst_exchange: "NFO", inst_token: "58875", inst_tradingsymbol: "NIFTY29DEC26FUT",
      inst_expiry: "2026-12-29", inst_lot_size: 65, inst_tick_size: 0.1, capital_charge: 380_000, risk_at_stop: 33_410,
      ...over,
    };
    const cols = Object.keys(row);
    db.query(`INSERT INTO positions (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...(Object.values(row) as (string | number | null)[]));
    return db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM positions").get()!.id;
  }

  beforeEach(async () => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    settingsRepo.update(db, { webhookSecret: "sec" });
    dayStateRepo.ensureToday(db, "2026-12-01");
    broker = new MockBroker();
    margins = new MarginCache({
      source: { marginForOneLot: async () => 190_000 },
      now: () => NOW.getTime(),
      contracts: () => [NIFTY_DEC],
      alert: () => {},
      refreshMs: 0,
    });
    fetch = settledFetch(
      createApp({ broker, db, now: () => NOW, auth: { password: PASSWORD, sessionSecret: "s".repeat(32) }, instruments: nfoResolver(), futures: { margins }, inbox: { autoStart: false } }),
      db,
    );
    const res = await fetch(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) }));
    cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  });
  afterEach(() => db.close());

  const get = (path: string) => fetch(new Request(`http://localhost${path}`, { headers: { cookie } }));

  it("GET /api/positions — a FUT row carries contract, lots, margin held, P&L in points and ₹, and its protection", async () => {
    insertFut();
    broker.setLtp("NFO:58875", 25_800);
    const body = (await (await get("/api/positions")).json()) as { active: Record<string, unknown>[] };
    expect(body.active).toHaveLength(1);
    expect(body.active[0]).toMatchObject({
      // the legacy keys stay
      symbol: "NIFTY1!", qty: 130, entryPrice: 25_700, slPrice: 25_443, targetPrice: 26_214, product: "MIS", side: "LONG",
      // F6
      id: expect.any(Number), status: "open", mode: "paper", kind: "FUT", underlying: "NIFTY", contract: "NIFTY29DEC26FUT",
      expiry: "2026-12-29", lotSize: 65, lots: 2, capitalCharge: 380_000, riskAtStop: 33_410, ltp: 25_800,
      pnlPoints: 100, pnlRupees: 13_000,
      protection: { state: "stop_working" },
    });
  });

  it("GET /api/positions — a PAPER row with no stop order (naked_since is live-supervisor only) reports since = its open time", async () => {
    insertFut({ mode: "paper", sl_order_id: null, opened_at: "2026-12-01T04:20:00.000Z" });
    const body = (await (await get("/api/positions")).json()) as { active: Record<string, unknown>[] };
    expect(body.active[0]).toMatchObject({ mode: "paper", protection: { state: "unprotected", reason: "no_working_stop", since: "2026-12-01T04:20:00.000Z" } });
  });

  it("GET /api/positions — a SHORT's points are entry − LTP; no LTP → null P&L; the gap watch and the exhausted flatten show", async () => {
    insertFut({ side: "SHORT", sl_price: 25_957, target_price: 25_186, stop_gap_seen_at: "2026-12-01T04:29:00Z", stop_reprices: 1 });
    insertFut({ symbol: "BNF1!", inst_underlying: "BANKNIFTY", inst_token: "58872", inst_tradingsymbol: "BANKNIFTY29DEC26FUT", inst_lot_size: 30, qty: 30, stop_gap_flattens: 3 });
    broker.setLtp("NFO:58875", 25_650);
    const body = (await (await get("/api/positions")).json()) as { active: Record<string, unknown>[] };
    expect(body.active[0]).toMatchObject({ side: "SHORT", pnlPoints: 50, pnlRupees: 6_500, protection: { state: "gap_repricing" } });
    expect(body.active[1]).toMatchObject({ lots: 1, ltp: null, pnlPoints: null, pnlRupees: null, protection: { state: "act_by_hand", reason: "stop_gap_flatten_exhausted" } });
  });

  it("GET /api/positions — a working Q exit repriced to the limit → act by hand; closed FUT rows carry points", async () => {
    const id = insertFut();
    db.query(
      `INSERT INTO orders (position_id, role, attempt, ordertag, mode, symbol, side, position_side, qty, kind, product, state, reprices, created_at, updated_at)
       VALUES (?, 'Q', 0, 'tagQ1', 'paper', 'NIFTY1!', 'SELL', 'LONG', 130, 'LIMIT', 'MIS', 'placed', 3, 'x', 'x')`,
    ).run(id);
    insertFut({ status: "closed", closed_at: "2026-12-01T05:00:00.000Z", exit_reason: "stop_loss", pnl: -33_410 });
    const body = (await (await get("/api/positions")).json()) as { active: Record<string, unknown>[]; closed: Record<string, unknown>[] };
    expect(body.active[0]).toMatchObject({ protection: { state: "act_by_hand", reason: "exit_reprice_exhausted" } });
    expect(body.closed[0]).toMatchObject({ kind: "FUT", contract: "NIFTY29DEC26FUT", lots: 2, mode: "paper", pnlPoints: -257, exitReason: "stop_loss" });
  });

  it("GET /api/futures-quote — the contract, lot size, LTP and the cached margin per lot", async () => {
    await margins.refresh();
    broker.setLtp("NFO:58875", 25_700);
    const res = await get("/api/futures-quote?underlying=NIFTY&rollDays=0");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      contract: { tradingsymbol: "NIFTY29DEC26FUT", expiry: "2026-12-29", lotSize: 65, tickSize: 0.1 },
      ltp: 25_700,
      margin: { perLot: 190_000, source: "angel", asOf: NOW.toISOString() },
      spotSupported: true,
    });
  });

  it("GET /api/futures-quote — no LTP / no quote → nulls with the fallback %; unknown underlying → 404; bad input → 400", async () => {
    const q = (await (await get("/api/futures-quote?underlying=NIFTY")).json()) as Record<string, unknown>;
    expect(q).toMatchObject({ ok: true, ltp: null, margin: null, fallbackPct: 15 });
    expect((await get("/api/futures-quote?underlying=FOO")).status).toBe(404);
    expect((await get("/api/futures-quote?underlying=nifty%20;drop")).status).toBe(400);
    expect((await get("/api/futures-quote?underlying=NIFTY&rollDays=99")).status).toBe(400);
  });

  it("GET /api/status — today's futures margin budget and the FUT margin held per lane; the lockout keys come through", async () => {
    dayStateRepo.setFutMarginBudget(db, "2026-12-01", 500_000);
    insertFut();
    insertFut({ mode: "live", capital_charge: 190_000, symbol: "X1!" });
    lockoutRepo.add(db, "2026-12-01", "FUT:NIFTY");
    const s = (await (await get("/api/status")).json()) as Record<string, unknown>;
    expect(s.futMarginBudget).toBe(500_000);
    expect(s.futMarginUsed).toEqual({ paper: 380_000, live: 190_000 });
    expect(s.stoppedOutToday).toEqual(["FUT:NIFTY"]);
  });

  it("GET /api/reports/futures — closed FUT trades by underlying and contract", async () => {
    insertFut({ status: "closed", closed_at: "2026-12-01T05:00:00.000Z", exit_reason: "stop_loss", pnl: -33_410 });
    insertFut({ status: "closed", closed_at: "2026-12-01T06:00:00.000Z", exit_reason: "target", pnl: 66_820 });
    insertFut({ status: "closed", closed_at: "2026-12-01T06:00:00.000Z", exit_reason: "target", pnl: 3_000, inst_underlying: "BANKNIFTY", inst_tradingsymbol: "BANKNIFTY29DEC26FUT", inst_lot_size: 30, qty: 30 });
    // An equity row never shows up here.
    insertFut({ status: "closed", closed_at: "2026-12-01T06:00:00.000Z", exit_reason: "target", pnl: 10, inst_kind: "EQ", symbol: "SBIN" });
    const r = (await (await get("/api/reports/futures?from=2026-12-01&to=2026-12-01")).json()) as {
      rows: Record<string, unknown>[];
      byUnderlying: Record<string, unknown>[];
    };
    expect(r.rows).toHaveLength(2);
    expect(r.rows.find((x) => x.contract === "NIFTY29DEC26FUT")).toMatchObject({
      underlying: "NIFTY", expiry: "2026-12-29", mode: "paper", trades: 2, wins: 1, losses: 1, lots: 4, grossPnl: 33_410, pointsPnl: 257,
    });
    expect(r.byUnderlying).toEqual([
      expect.objectContaining({ underlying: "BANKNIFTY", trades: 1, grossPnl: 3_000 }),
      expect.objectContaining({ underlying: "NIFTY", trades: 2, grossPnl: 33_410 }),
    ]);
  });

  it("the stored futures settings still validate through the existing route (sanity)", async () => {
    futuresSettingsRepo.update(db, { futLeverageCap: 3 });
    const s = (await (await get("/api/futures-settings")).json()) as { settings: Record<string, unknown> };
    expect(s.settings.futLeverageCap).toBe(3);
  });
});

describe("F6 /api/metrics health.margins (production wiring)", () => {
  it("lists each enabled FUT symbol's active contract with its quote freshness", async () => {
    const { wireApp } = await import("../../src/bootstrap.ts");
    const { symbolsRepo } = await import("../../src/store/repositories.ts");
    const w = wireApp({
      dbPath: ":memory:",
      auth: { password: "pw", sessionSecret: "s".repeat(32) },
      // No Angel is ever reached: no session → the margin cache makes no call.
      angel: { apiKey: "k", clientCode: "c", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9" },
      resolver: nfoResolver(),
      now: () => NOW,
      futMarginFallbackPct: null,
    });
    symbolsRepo.upsert(w.db, { symbol: "NIFTY1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, kind: "FUT", underlying: "NIFTY", lots: 1, bandRef: "traded" });
    const f = settledFetch(w.app, w.db);
    const login = await f(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) }));
    const c = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const m = (await (await f(new Request("http://localhost/api/metrics", { headers: { cookie: c } }))).json()) as { health: { margins: MarginHealthBody } };
    expect(m.health.margins).toMatchObject({ maxAgeS: 600, fallbackPct: null, contracts: [{ contract: "NIFTY29DEC26FUT", perLot: null, fresh: false }] });
    await w.app.worker.stop(1000);
    w.tracer.stop();
  });
});

type MarginHealthBody = { maxAgeS: number; fallbackPct: number | null; contracts: { contract: string; perLot: number | null; fresh: boolean }[] };
