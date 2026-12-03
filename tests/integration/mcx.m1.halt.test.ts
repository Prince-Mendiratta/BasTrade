// MCX M1 — FAIL-SAFE, scoped: a close whose P&L is UNKNOWN because the MCX point value is missing
// halts new entries in that lane's MCX segment for the rest of the IST day (we cannot know whether
// the daily loss limit was breached, so we assume it was). P1 mcx_pnl_unknown_halt names the
// position. NSE / NFO unknown-P&L closes keep today's rule (no halt). Written BEFORE the code.
//
// Plus the review nits: the mcx_point_value_missing text states what is refused in the lane; the
// dashboard's status flags an unknown deployed capital instead of sending Infinity (JSON null); a
// square-off fill of such a row does not also raise the misleading squareoff_fill_no_price.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { PositionSupervisor, type SupervisorAlert } from "../../src/execution/supervisor.ts";
import { auditRepo, dayStateRepo, positionsRepo, segmentHaltRepo, settingsRepo } from "../../src/store/repositories.ts";
import { createApp } from "../../src/server/webhook.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import { settledFetch } from "../helpers/settle.ts";
import { GOLDM_JAN, insertMcxRow } from "../helpers/mcx.ts";

const TODAY = "2026-12-04";
const at = (hhmm: string) => new Date(`${TODAY}T${hhmm}:00.000+05:30`);

let db: Database;
let broker: MockBroker;
let mgr: OrderManager;
beforeEach(() => {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, TODAY);
  broker = new MockBroker();
  broker.setLtp("RELIANCE", 2500);
  mgr = new OrderManager(broker, db, () => at("11:00"), undefined, undefined, { unknownLookup: { sleep: async () => {} } });
});
afterEach(() => db.close());

const audits = (reason: string) => auditRepo.getAll(db).filter((a) => a.reason === reason);
const payloads = (reason: string) => audits(reason).map((a) => JSON.parse(a.payload ?? "{}") as Record<string, unknown>);
const mcxIntent = (mode: "live" | "paper" = "live"): OrderIntent => ({
  symbol: "MCX:GOLDM1!", side: "BUY", qty: 100, product: "MIS", slPct: 1, targetPct: 2, mode,
  instrument: GOLDM_JAN, lots: 1, lotSize: 100, capitalCharge: 90_000, riskAtStop: 13_000, exit: { mode: "pct", sl: 1, target: 2 },
});

describe("a close with unknown P&L (missing MCX point value) halts that lane's MCX segment for the day", () => {
  it("a target fill: closed with P&L NULL, the live MCX segment halted today, P1 mcx_pnl_unknown_halt naming the position", async () => {
    const id = insertMcxRow(db, { mode: "live", rawPointValue: null });
    await mgr.handleOrderUpdate({ orderId: "MCX-T1", status: "FILLED", filledQty: 100, avgPrice: 132_600 });
    expect(positionsRepo.getById(db, id)!.status).toBe("closed");
    expect(segmentHaltRepo.get(db, TODAY, "live", "MCX_FUT")).toMatchObject({ reason: "mcx_pnl_unknown", positionId: id });
    expect(payloads("alert:P1:mcx_pnl_unknown_halt")).toEqual([expect.objectContaining({ positionId: id, symbol: "MCX:GOLDM1!", lane: "live", segment: "MCX_FUT", date: TODAY })]);
    // Scoped: the lane's global halt, the paper lane, tomorrow and the NSE segments are untouched.
    expect(dayStateRepo.get(db, TODAY)!.halted).toBe(false);
    expect(segmentHaltRepo.get(db, TODAY, "paper", "MCX_FUT")).toBeNull();
    expect(segmentHaltRepo.get(db, "2026-12-07", "live", "MCX_FUT")).toBeNull();
    expect(segmentHaltRepo.get(db, TODAY, "live", "NSE_FUT")).toBeNull();
    expect(segmentHaltRepo.get(db, TODAY, "live", "NSE_EQ")).toBeNull();
  });

  it("an external exit (closeOpenRow path) halts the same way; a second unknown close keeps one halt and pages for its own position", async () => {
    const a = insertMcxRow(db, { mode: "paper", rawPointValue: null });
    const b = insertMcxRow(db, { mode: "paper", rawQtyUnit: null, entryOrderId: "E2", slOrderId: "S2", targetOrderId: "T2" });
    expect(await mgr.bookExternalExit(a, { price: 130_100, reason: "manual", cancelLegs: false })).toBe(true);
    expect(await mgr.bookExternalExit(b, { price: 130_100, reason: "manual", cancelLegs: false })).toBe(true);
    expect(segmentHaltRepo.get(db, TODAY, "paper", "MCX_FUT")).toMatchObject({ reason: "mcx_pnl_unknown", positionId: a });
    expect(payloads("alert:P1:mcx_pnl_unknown_halt").map((p) => p.positionId)).toEqual([a, b]);
    expect(dayStateRepo.get(db, TODAY)!.paperHalted).toBe(false);
  });

  it("the halt is enforced: a new MCX entry in the halted lane is refused before anything is reserved; NSE entries are not affected", async () => {
    const id = insertMcxRow(db, { mode: "live", rawPointValue: null });
    await mgr.bookExternalExit(id, { price: 130_100, reason: "manual", cancelLegs: false });
    expect(() => mgr.reserveEntry(mcxIntent("live"))).toThrow(/MCX.*halted/);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM positions WHERE status = 'pending'").get()!.n).toBe(0);
    const eq = await mgr.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });
    expect(positionsRepo.getById(db, eq.positionId)!.status).toBe("pending");
  });

  it("NOT halted: an MCX close with a KNOWN point value; an NFO close whose P&L is unknown for lack of a price (today's rule)", async () => {
    const known = insertMcxRow(db, { mode: "live" });
    await mgr.bookExternalExit(known, { price: 130_100, reason: "manual", cancelLegs: false });
    expect(positionsRepo.getById(db, known)!.status).toBe("closed");
    const nfo = positionsRepo.insertPending(db, {
      symbol: "NIFTY1!", qty: 65, product: "MIS", entryOrderId: "N-E", slPct: 1, targetPct: 2, mode: "live",
      instrument: { kind: "FUT", underlying: "NIFTY", exchange: "NFO", token: "58875", tradingsymbol: "NIFTY29DEC26FUT", expiry: "2026-12-29", lotSize: 65, tickSize: 0.1 },
      capitalCharge: 190_000,
    });
    positionsRepo.promoteToOpen(db, nfo, { entryPrice: 25_700, slPrice: 25_443, targetPrice: 26_214, slOrderId: "N-S", targetOrderId: "N-T", openedAt: at("10:00") });
    await mgr.bookExternalExit(nfo, { price: null, reason: "manual", cancelLegs: false });
    expect(positionsRepo.getById(db, nfo)!.status).toBe("closed");
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM segment_halt").get()!.n).toBe(0);
    expect(audits("alert:P1:mcx_pnl_unknown_halt")).toEqual([]);
  });
});

describe("review nits", () => {
  it("(1) mcx_point_value_missing says what is refused: with no capital charge, EVERY new entry in the lane (insufficient_capital)", async () => {
    const id = insertMcxRow(db, { mode: "live", rawPointValue: null, capitalCharge: null });
    expect(mgr.exitPnl(positionsRepo.getById(db, id)!, 130_100)).toBeNull();
    const msg = String(payloads("alert:P1:mcx_point_value_missing")[0]!.message);
    expect(msg).toMatch(/new entries in the live lane are refused \(insufficient_capital\) until fixed/);
  });

  it("(1) …and with a stored charge, new futures entries (notional_cap), the supervisor's page saying the same", async () => {
    const id = insertMcxRow(db, { mode: "live", rawPointValue: null });
    const alerts: SupervisorAlert[] = [];
    broker.setNetPositions([{ symbol: "MCX:GOLDM1!", qty: 100, product: "MIS", instrument: { exchange: "MCX", token: "578779" } }]);
    await new PositionSupervisor({ db, broker, orderManager: mgr, now: () => at("11:00"), alert: (x) => void alerts.push(x), inTradingWindow: () => true, ordertagEchoVerified: true }).runOnce();
    const p = alerts.find((x) => x.code === "mcx_point_value_missing")!;
    expect(p.payload.positionId).toBe(id);
    expect(String(p.payload.message)).toMatch(/new futures entries in the live lane are refused \(notional_cap\) until fixed/);
  });

  it("(2) /api/status flags an unknown deployed capital (deployedCapitalUnknown: true, value null) instead of sending Infinity", async () => {
    const fetch = settledFetch(
      createApp({ broker, db, now: () => at("11:00"), auth: { password: "pw", sessionSecret: "s".repeat(32) }, inbox: { autoStart: false } }),
      db,
    );
    const login = await fetch(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) }));
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const status = async () => (await (await fetch(new Request("http://localhost/api/status", { headers: { cookie } }))).json()) as Record<string, unknown>;
    expect(await status()).toMatchObject({ deployedCapital: 0, deployedCapitalUnknown: false, paperDeployedCapital: 0, paperDeployedCapitalUnknown: false });
    insertMcxRow(db, { mode: "paper", rawPointValue: null, capitalCharge: null });
    expect(await status()).toMatchObject({ deployedCapital: 0, deployedCapitalUnknown: false, paperDeployedCapital: null, paperDeployedCapitalUnknown: true });
  });

  it("(3) a square-off fill of a row with no point value: mcx_point_value_missing only — no misleading squareoff_fill_no_price", () => {
    const id = insertMcxRow(db, { mode: "live", rawPointValue: null });
    const now = at("15:01").toISOString();
    db.query(
      `INSERT INTO orders (position_id, role, attempt, ordertag, mode, symbol, inst_exchange, inst_token, side, position_side, qty, kind, product, state, broker_order_id, filled_qty, avg_price, created_at, updated_at)
       VALUES (?, 'Q', 0, 'TESTQ0000000001', 'live', 'MCX:GOLDM1!', 'MCX', '578779', 'SELL', 'LONG', 100, 'LIMIT', 'MIS', 'done', 'Q1', 100, 130100, ?, ?)`,
    ).run(id, now, now);
    const closed = (mgr as unknown as { closeSquaredOff(positionId: number, orderId: string | null): boolean }).closeSquaredOff(id, "Q1");
    expect(closed).toBe(true);
    expect(positionsRepo.getById(db, id)!.status).toBe("closed");
    expect(audits("alert:P1:squareoff_fill_no_price")).toEqual([]);
    expect(audits("alert:P1:mcx_point_value_missing")).toHaveLength(1);
    expect(audits("alert:P1:mcx_pnl_unknown_halt")).toHaveLength(1);
  });
});
