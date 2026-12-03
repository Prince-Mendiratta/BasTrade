// Wave 2 R3b — production wiring: wireApp() exposes the square-off watchdog (both lanes, the NSE
// calendar) as `squareOffOnce`, which index.ts runs on every supervisor-loop tick in place of the
// old PaperBroker.runEodSquareOff; and the alert worker gets the NSE calendar's trading-day gate.
// Hermetic: no Angel URL is ever contacted (paper lane only; the live REST base is a dead port).

import { describe, it, expect } from "bun:test";
import { wireApp } from "../../src/bootstrap.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { parseOrdertag } from "../../src/execution/ordertag.ts";
import { angelSessionRepo, auditRepo, dayStateRepo, inboxRepo, positionsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";

const RESOLVER = buildResolver([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000", expiry: "", strike: "-1.000000", lotsize: "1", instrumenttype: "" }]);

function wire(at: number) {
  return wireApp({
    dbPath: ":memory:",
    auth: { password: "pw", sessionSecret: "s".repeat(32) },
    angel: { apiKey: "k", clientCode: "c", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9" },
    resolver: RESOLVER,
    now: () => new Date(at),
    inbox: { autoStart: true },
  });
}

/** Real working paper stop + target (the square-off must PROVE them cancelled from the paper book). */
async function paperLegs(w: ReturnType<typeof wire>): Promise<{ slOrderId: string; targetOrderId: string }> {
  const leg = { positionSide: "LONG" as const, symbol: "RELIANCE", qty: 10, product: "MIS" as const, side: "SELL" as const, mode: "paper" as const };
  const sl = await w.paper.placeOrder({ ...leg, purpose: "stop", kind: "STOPLOSS_MARKET", triggerPrice: 2475 });
  const tg = await w.paper.placeOrder({ ...leg, purpose: "target", kind: "LIMIT", limitPrice: 2550 });
  return { slOrderId: sl.orderId, targetOrderId: tg.orderId };
}

describe("square-off wiring", () => {
  it("squareOffOnce squares off an open PAPER MIS row at 15:00 IST: legs cancelled, one role-Q paper order", async () => {
    const at = Date.parse("2026-11-30T15:00:00.000+05:30");
    const w = wire(at);
    const db = w.db;
    const legs = await paperLegs(w);
    const id = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE", qty: 10, entryPrice: 2500, slPrice: 2475, targetPrice: 2550, product: "MIS",
      openedAt: new Date(Date.parse("2026-11-30T11:00:00.000+05:30")), entryOrderId: "paper-e", ...legs, mode: "paper",
    });
    // Equity order-type swap (review) — an SL-M-protected row is a legacy one: the migration backfills
    // such rows 'market_slm' (a row with no recorded policy now uses the CURRENT setting, limit_sll).
    db.query("UPDATE positions SET order_policy = 'market_slm' WHERE id = ?").run(Number(id));
    const report = await w.squareOffOnce();
    expect(report.placed).toBe(1);
    const all = db.query<{ id: string; status: string; ordertag: string | null; side: string; qty: number; type: string }, []>("SELECT id, status, ordertag, side, qty, type FROM paper_orders").all();
    // R3b review H1 — the legs were PROVEN cancelled (the paper book shows them cancelled).
    expect(all.filter((o) => o.id === legs.slOrderId || o.id === legs.targetOrderId).map((o) => o.status)).toEqual(["cancelled", "cancelled"]);
    const orders = all.filter((o) => o.ordertag !== null);
    expect(orders).toHaveLength(1);
    expect(parseOrdertag(orders[0]!.ordertag!)?.role).toBe("Q");
    expect(orders[0]).toMatchObject({ side: "SELL", qty: 10, type: "MARKET" });
    expect(positionsRepo.getById(db, Number(id))!.slOrderId).toBeNull();
    await w.app.worker.stop(1000);
    w.tracer.stop();
  });

  it("the wired alert worker refuses an entry on an NSE holiday (25 Dec 2026, 10:00 IST)", async () => {
    const at = Date.parse("2026-12-25T10:00:00.000+05:30");
    const w = wire(at);
    const db = w.db;
    settingsRepo.update(db, { killSwitch: true, webhookSecret: "sec", globalPaperMode: true, paperTotalCapital: 1_000_000 });
    symbolsRepo.upsert(db, { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 2, bandUpperPct: 2 });
    dayStateRepo.ensureToday(db, "2026-12-25");
    dayStateRepo.update(db, "2026-12-25", { capitalConfirmed: true });
    angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: new Date(at).toISOString() });
    const res = await w.app.fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: "sec", symbol: "RELIANCE", price: 2500, barTime: "1766637000", action: "BUY" }) }));
    expect(res.status).toBe(200);
    await w.app.worker.idle();
    expect(inboxRepo.listByState(db, ["done"])[0]).toMatchObject({ decision: "SKIP", reason: "outside_hours" });
    await w.app.worker.stop(1000);
    w.tracer.stop();
  });

  it("H2: the square-off runs even when the supervisor pass THROWS (order book outage at 15:00): paper squared off, live holds with a P1", async () => {
    const at = Date.parse("2026-11-30T15:00:00.000+05:30");
    const w = wireApp({
      dbPath: ":memory:",
      auth: { password: "pw", sessionSecret: "s".repeat(32) },
      // A dead REST endpoint: every Angel read / order fails (an outage). Never a real Angel URL.
      angel: { apiKey: "k", clientCode: "c", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9" },
      resolver: RESOLVER,
      now: () => new Date(at),
      inbox: { autoStart: false },
      rest: { orderTimeoutMs: 200, readTimeoutMs: 200, readMinIntervalMs: 0 },
    });
    const db = w.db;
    angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: new Date(at).toISOString() }); // today's session
    const base = { symbol: "RELIANCE", qty: 10, entryPrice: 2500, slPrice: 2475, targetPrice: 2550, product: "MIS" as const, openedAt: new Date(at - 3 * 3600_000) };
    positionsRepo.insertOpen(db, { ...base, entryOrderId: "paper-e", ...(await paperLegs(w)), mode: "paper" });
    const live = positionsRepo.insertOpen(db, { ...base, entryOrderId: "L1", slOrderId: "L2", targetOrderId: "L3", mode: "live" });
    // Equity order-type swap (review) — SL-M-protected rows are legacy ones (backfilled 'market_slm').
    db.query("UPDATE positions SET order_policy = 'market_slm'").run();
    await expect(w.supervisorTick()).rejects.toThrow(); // the supervisor pass failed …
    // … and the square-off still ran: the paper row has its exit, the live row is held (no blind exit) with a P1.
    const paperQ = db.query<{ ordertag: string | null }, []>("SELECT ordertag FROM paper_orders WHERE ordertag IS NOT NULL").all();
    expect(paperQ.map((o) => parseOrdertag(o.ordertag!)?.role)).toEqual(["Q"]);
    expect(positionsRepo.getById(db, Number(live))!.status).toBe("open");
    expect(positionsRepo.getById(db, Number(live))!.slOrderId).toBe("L2");
    // R3b nit N2 — the live round is skipped up front (its book is unreadable): nothing cancelled.
    expect(auditRepo.getAll(db).some((r) => r.reason === "alert:P1:squareoff_book_unreadable")).toBe(true);
    w.tracer.stop();
  });

  it("merge: the live square-off shares the worker's session picture — a DEAD session today (no re-mint coming) is not ready (P1 squareoff_no_session, no live order)", async () => {
    const at = Date.parse("2026-11-30T15:00:00.000+05:30");
    const w = wireApp({
      dbPath: ":memory:",
      auth: { password: "pw", sessionSecret: "s".repeat(32) },
      angel: { apiKey: "k", clientCode: "c", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9" },
      resolver: RESOLVER,
      now: () => new Date(at),
      inbox: { autoStart: false },
      session: { remint: { enabled: false } },
    });
    const db = w.db;
    angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: new Date(at - 3600_000).toISOString() });
    await w.sessionManager.reportAuthError({ code: "AG8001", path: "/x", jwt: "j" }); // the token died; no re-mint will come
    expect(w.sessionManager.unusableReason()).toBe("session_dead");
    const base = { symbol: "RELIANCE", qty: 10, entryPrice: 2500, slPrice: 2475, targetPrice: 2550, product: "MIS" as const, openedAt: new Date(at - 3 * 3600_000) };
    const live = positionsRepo.insertOpen(db, { ...base, entryOrderId: "L1", slOrderId: "L2", targetOrderId: "L3", mode: "live" });
    await w.squareOffOnce();
    expect(auditRepo.getAll(db).some((r) => r.reason === "alert:P1:squareoff_no_session")).toBe(true);
    expect(positionsRepo.getById(db, Number(live))!.slOrderId).toBe("L2"); // nothing cancelled blind
    w.tracer.stop();
  });
});
