// Trading rules v3 — the data model (written BEFORE implementation).
//
//   symbols.signal_mode / target_mode (NULL = v2 / v3 default "none"); a v3 EQUITY symbol keeps its
//     stop in points (sl_points) — before v3 points were futures-only.
//   positions.target_mode ('none' = a no-target v3 row), positions.exit_signal (the purpose of the
//     current square-off-style close: 'signal_exit' | 'reversal' | NULL = EOD).
//   alert_inbox.exchange — TradingView {{exchange}} (a "_DLY" feed is refused).
//   getActive — the engine's view of a v3 row: id, strategyId, pending, the opening alert's bar time;
//     a no-target open row reads without the "corrupt row" throw.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { inboxRepo, positionsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { SymbolConfig } from "../../src/engine/types.ts";

const EQ: SymbolConfig = {
  symbol: "RELIANCE",
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 2,
  bandUpperPct: 2,
};

const cols = (db: Database, table: string): string[] => db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((r) => r.name);

describe("v3 store", () => {
  let db: Database;
  beforeEach(() => (db = openDb(":memory:")));
  afterEach(() => db.close());

  it("the columns exist (fresh DB)", () => {
    expect(cols(db, "symbols")).toEqual(expect.arrayContaining(["signal_mode", "target_mode"]));
    expect(cols(db, "positions")).toEqual(expect.arrayContaining(["target_mode", "exit_signal"]));
    expect(cols(db, "alert_inbox")).toContain("exchange");
  });

  it("a v3 equity symbol round-trips signalMode, targetMode and its stop in points", () => {
    symbolsRepo.upsert(db, { ...EQ, signalMode: "v3_long_short_exit", targetMode: "none", slPoints: 25 });
    expect(symbolsRepo.get(db, "RELIANCE")).toMatchObject({ signalMode: "v3_long_short_exit", targetMode: "none", slPoints: 25 });
    expect(symbolsRepo.get(db, "RELIANCE")!.kind).toBeUndefined();
    symbolsRepo.upsert(db, { ...EQ, signalMode: "v3_long_short_exit", targetMode: "fixed", slPoints: 25, targetPoints: 50 });
    expect(symbolsRepo.get(db, "RELIANCE")).toMatchObject({ targetMode: "fixed", targetPoints: 50 });
  });

  it("a v2 equity (re-)save clears the v3 fields, and reads back without them", () => {
    symbolsRepo.upsert(db, { ...EQ, signalMode: "v3_long_short_exit", slPoints: 25 });
    symbolsRepo.upsert(db, EQ);
    const c = symbolsRepo.get(db, "RELIANCE")!;
    expect(c.signalMode).toBeUndefined();
    expect(c.targetMode).toBeUndefined();
    expect(c.slPoints).toBeUndefined();
  });

  it("an unknown stored signal_mode is kept raw (the engine refuses it — never silently read as v2)", () => {
    symbolsRepo.upsert(db, EQ);
    db.query("UPDATE symbols SET signal_mode = 'v9' WHERE symbol = 'RELIANCE'").run();
    // The engine refuses an unknown mode (symbol_not_allowed): the store must not hide it as v2.
    expect(symbolsRepo.get(db, "RELIANCE")!.signalMode as string).toBe("v9");
  });

  it("a no-target v3 position: exit spec { points, noTarget }, readable by getActive with id / strategy / bar time", () => {
    const inbox = inboxRepo.insert(db, {
      traceId: null, idemKey: "RELIANCE:BUY:b1", receivedAt: new Date(), receivedUs: null, sourceIp: null, body: null,
      symbol: "RELIANCE", action: "BUY", barTime: "2026-05-23T04:25:00Z", price: 2500, strategyId: "kk-v9", firedAt: null, exchange: "NSE",
    });
    expect(inboxRepo.get(db, inbox.id)!.exchange).toBe("NSE");
    const id = positionsRepo.insertPending(db, {
      symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, strategyId: "kk-v9", side: "LONG",
      inboxId: inbox.id, exit: { mode: "points", sl: 30, target: 0, noTarget: true },
    });
    expect(positionsRepo.exitSpecOf(db, id)).toEqual({ mode: "points", sl: 30, target: 0, noTarget: true });
    expect(positionsRepo.getById(db, id)!.noTarget).toBe(true);
    const pending = positionsRepo.getActive(db)[0]!;
    expect(pending).toMatchObject({ id, strategyId: "kk-v9", pending: true, signalBarTime: "2026-05-23T04:25:00Z" });
    positionsRepo.promoteToOpen(db, id, { qty: 10, entryPrice: 2500, slPrice: 2470, targetPrice: null, slOrderId: "S1", targetOrderId: null, openedAt: new Date("2026-05-23T04:30:00Z") });
    const open = positionsRepo.getActive(db)[0]!;
    expect(open).toMatchObject({ id, strategyId: "kk-v9", signalBarTime: "2026-05-23T04:25:00Z", slPrice: 2470 });
    expect(open.pending).toBeUndefined();
  });

  it("getActive carries the opening alert's firedAt ({{timenow}}) for the same-bar EXIT tie-break; none → null", () => {
    const inbox = inboxRepo.insert(db, {
      traceId: null, idemKey: "RELIANCE:BUY:b2", receivedAt: new Date(), receivedUs: null, sourceIp: null, body: null,
      symbol: "RELIANCE", action: "BUY", barTime: "2026-05-23T04:25:00Z", price: 2500, strategyId: "s2", firedAt: "2026-05-23T04:25:01Z", exchange: "NSE",
    });
    const withAlert = positionsRepo.insertPending(db, {
      symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, strategyId: "s2", side: "LONG",
      inboxId: inbox.id, exit: { mode: "points", sl: 30, target: 0, noTarget: true },
    });
    const noAlert = positionsRepo.insertPending(db, { symbol: "TCS", qty: 1, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2 });
    const active = positionsRepo.getActive(db);
    expect(active.find((p) => p.id === withAlert)).toMatchObject({ signalBarTime: "2026-05-23T04:25:00Z", signalFiredAt: "2026-05-23T04:25:01Z" });
    expect(active.find((p) => p.id === noAlert)).toMatchObject({ signalBarTime: null, signalFiredAt: null });
    positionsRepo.promoteToOpen(db, withAlert, { qty: 10, entryPrice: 2500, slPrice: 2470, targetPrice: null, slOrderId: "S1", targetOrderId: null, openedAt: new Date("2026-05-23T04:30:00Z") });
    expect(positionsRepo.getActive(db).find((p) => p.id === withAlert)).toMatchObject({ signalFiredAt: "2026-05-23T04:25:01Z" });
  });

  it("an open row with a NULL target that is NOT a no-target row is still refused as corrupt", () => {
    const id = positionsRepo.insertPending(db, { symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2 });
    positionsRepo.promoteToOpen(db, id, { qty: 10, entryPrice: 2500, slPrice: 2475, targetPrice: null, slOrderId: "S1", targetOrderId: null, openedAt: new Date() });
    expect(() => positionsRepo.getActive(db)).toThrow(/target_price/);
  });

  it("the square-off write-ahead records the close's purpose (or clears it for EOD)", () => {
    const id = positionsRepo.insertPending(db, { symbol: "RELIANCE", qty: 10, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2 });
    positionsRepo.setSquaring(db, id, { bumpAttempts: false, exitSignal: "reversal" });
    expect(positionsRepo.getEod(db, id)).toEqual({ state: "squaring", attempts: 0 });
    expect(positionsRepo.getExitSignal(db, id)).toBe("reversal");
    positionsRepo.setSquaring(db, id, { bumpAttempts: true, exitSignal: null });
    expect(positionsRepo.getEod(db, id)).toEqual({ state: "squaring", attempts: 1 });
    expect(positionsRepo.getExitSignal(db, id)).toBeNull();
  });
});
