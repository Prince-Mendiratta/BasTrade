// Wave 2 R3b — production wiring: wireApp() exposes the square-off watchdog (both lanes, the NSE
// calendar) as `squareOffOnce`, which index.ts runs on every supervisor-loop tick in place of the
// old PaperBroker.runEodSquareOff; and the alert worker gets the NSE calendar's trading-day gate.
// Hermetic: no Angel URL is ever contacted (paper lane only; the live REST base is a dead port).

import { describe, it, expect } from "bun:test";
import { wireApp } from "../../src/bootstrap.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { parseOrdertag } from "../../src/execution/ordertag.ts";
import { angelSessionRepo, dayStateRepo, inboxRepo, positionsRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";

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

describe("square-off wiring", () => {
  it("squareOffOnce squares off an open PAPER MIS row at 15:00 IST: legs cancelled, one role-Q paper order", async () => {
    const at = Date.parse("2026-11-30T15:00:00.000+05:30");
    const w = wire(at);
    const db = w.db;
    const id = positionsRepo.insertOpen(db, {
      symbol: "RELIANCE", qty: 10, entryPrice: 2500, slPrice: 2475, targetPrice: 2550, product: "MIS",
      openedAt: new Date(Date.parse("2026-11-30T11:00:00.000+05:30")), entryOrderId: "paper-e", slOrderId: "paper-s", targetOrderId: "paper-t", mode: "paper",
    });
    const report = await w.squareOffOnce();
    expect(report.placed).toBe(1);
    const orders = db.query<{ ordertag: string | null; side: string; qty: number; type: string }, []>("SELECT ordertag, side, qty, type FROM paper_orders").all();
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
});
