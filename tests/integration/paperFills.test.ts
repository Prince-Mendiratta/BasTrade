// Batch B (v2) — two confirmed PaperBroker bugs, both sides. Written BEFORE the fix (TDD).
//
// 1. End-of-day square-off: an EOD force-fill must close the position as exit_reason 'eod' with
//    NO lockout, P&L at the LTP square-off price, and the SIBLING protective order cancelled —
//    and the cancelled sibling must NOT then be "filled" too (no second FILLED update for it).
//    Long = sell out; short = buy back.
// 2. Fill-price model (paper is never kinder than the market):
//    • LIMIT (target) fills AT its limit — never better (v1 filled a long target at limit + slip).
//    • STOPLOSS_MARKET fills adverse relative to the WORSE of trigger and LTP (gap-aware):
//        long  SELL stop: ltp ≤ trigger → min(trigger, ltp) − slip
//        short BUY  stop: ltp ≥ trigger → max(trigger, ltp) + slip

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
// The fill-model tests below pin the paper model of the LEGACY order types (SL-M stops), so they build
// specs with the legacy policy; the limit_sll model is pinned in tests/integration/paperEqLimit.test.ts.
import { MARKET_SLM_LIMIT_POLICY as P } from "../../src/execution/orderPolicy.ts";
import { dayStateRepo, lockoutRepo, paperOrdersRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { LtpSource, OrderUpdate } from "../../src/broker/types.ts";
import type { PositionSide } from "../../src/engine/types.ts";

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
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const SLIP = 0.05;
const NOW = new Date("2026-05-23T04:30:00.000Z"); // 10:00 IST
const EOD = new Date("2026-05-23T09:51:00.000Z"); // 15:21 IST (past trading_end 15:15)
const TODAY = "2026-05-23";
const base = { symbol: "RELIANCE", qty: 10, product: "MIS" as const };

// ── 1. EOD square-off, per side ───────────────────────────────────────────────

describe("paper EOD square-off — exit 'eod', no lockout, sibling cancelled, P&L at LTP", () => {
  let db: Database;
  let ltp: StubLtp;
  let clock: Date;
  let paper: PaperBroker;
  let mgr: OrderManager;
  let updates: OrderUpdate[];

  beforeEach(() => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    dayStateRepo.ensureToday(db, TODAY);
    ltp = makeStubLtp();
    clock = NOW;
    paper = new PaperBroker({ db, ltpSource: ltp, slippageTicksFor: () => 1, tickSizeFor: () => 0.05, now: () => clock });
    mgr = new OrderManager(paper, db, () => clock);
    updates = [];
    paper.onOrderUpdate(async (u) => {
      updates.push(u);
      await mgr.handleOrderUpdate(u);
    });
  });
  afterEach(() => {
    paper.close();
    db.close();
  });

  async function runEod(side: PositionSide, squareOffLtp: number) {
    // Equity order-type swap: a warm feed when the (now LIMIT) entry is placed — it is marketable, so it
    // fills on the next tick at the market ± slippage exactly as the MARKET entry did.
    ltp.setLtp("RELIANCE", 2500);
    await flush();
    await mgr.placeEntry({ symbol: "RELIANCE", side: side === "LONG" ? "BUY" : "SELL", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "paper" });
    ltp.setLtp("RELIANCE", 2500); // entry fills (marketable LIMIT: long 2500.05, short 2499.95 — as MARKET did)
    await flush();
    const pos = db
      .query<{ entry_price: number; sl_order_id: string; target_order_id: string }, []>(
        "SELECT entry_price, sl_order_id, target_order_id FROM positions",
      )
      .get()!;
    ltp.setLtp("RELIANCE", squareOffLtp); // between stop and target → nothing crosses
    await flush();
    updates.length = 0;
    clock = EOD;
    await paper.runEodSquareOff(EOD);
    await flush();
    const row = db
      .query<{ status: string; exit_reason: string; pnl: number; side: string }, []>(
        "SELECT status, exit_reason, pnl, side FROM positions",
      )
      .get()!;
    return { pos, row };
  }

  for (const [side, squareOff] of [["LONG", 2510], ["SHORT", 2490]] as const) {
    it(`${side}: closed 'eod' at the LTP, no lockout, sibling cancelled and NOT also filled`, async () => {
      const { pos, row } = await runEod(side, squareOff);
      expect(row.status).toBe("closed");
      expect(row.side).toBe(side);
      expect(row.exit_reason).toBe("eod");
      const expectedPnl = side === "LONG" ? (squareOff - pos.entry_price) * 10 : (pos.entry_price - squareOff) * 10;
      expect(row.pnl).toBeCloseTo(expectedPnl, 6);
      expect(lockoutRepo.listSymbols(db, TODAY)).toEqual([]);

      // Exactly ONE protective order filled (at the LTP); the other ended cancelled, untouched.
      const sl = paperOrdersRepo.getById(db, pos.sl_order_id)!;
      const tgt = paperOrdersRepo.getById(db, pos.target_order_id)!;
      const statuses = [sl.status, tgt.status].sort();
      expect(statuses).toEqual(["cancelled", "complete"]);
      const filled = sl.status === "complete" ? sl : tgt;
      expect(filled.fillPrice).toBe(squareOff);
      expect(filled.side).toBe(side === "LONG" ? "SELL" : "BUY");
      const cancelled = sl.status === "cancelled" ? sl : tgt;
      expect(cancelled.fillPrice).toBeNull();
      // No FILLED update is emitted for the cancelled sibling.
      expect(updates.filter((u) => u.status === "FILLED").map((u) => u.orderId)).toEqual([filled.id]);

      const day = dayStateRepo.get(db, TODAY)!;
      expect(day.paperRealizedPnl).toBeCloseTo(expectedPnl, 6);
      expect(day.paperDeployedCapital).toBeCloseTo(0, 6);
    });
  }
});

// ── 2. Fill-price model ───────────────────────────────────────────────────────

describe("paper fill model — limits AT the limit, stops adverse and gap-aware", () => {
  let db: Database;
  let ltp: StubLtp;
  let paper: PaperBroker;
  let fills: OrderUpdate[];

  beforeEach(() => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    ltp = makeStubLtp();
    paper = new PaperBroker({ db, ltpSource: ltp, slippageTicksFor: () => 1, tickSizeFor: () => 0.05, now: () => NOW });
    fills = [];
    paper.onOrderUpdate((u) => {
      fills.push(u);
    });
  });
  afterEach(() => {
    paper.close();
    db.close();
  });

  it("LONG target (LIMIT SELL 2550) fills AT 2550 — never better — even when the LTP is above it", async () => {
    await paper.placeOrder(P.target({ ...base, positionSide: "LONG", level: 2550 }));
    ltp.setLtp("RELIANCE", 2549.95);
    await flush();
    expect(fills).toHaveLength(0);
    ltp.setLtp("RELIANCE", 2553);
    await flush();
    expect(fills).toHaveLength(1);
    expect(fills[0]!.avgPrice).toBe(2550);
  });

  it("SHORT target (LIMIT BUY 2450) fills AT 2450 — never better — even when the LTP is below it", async () => {
    await paper.placeOrder(P.target({ ...base, positionSide: "SHORT", level: 2450 }));
    ltp.setLtp("RELIANCE", 2447);
    await flush();
    expect(fills).toHaveLength(1);
    expect(fills[0]!.avgPrice).toBe(2450);
  });

  it("LONG stop (SL-M SELL 2475): at the trigger → trigger − slip; gapped through → LTP − slip", async () => {
    await paper.placeOrder(P.stop({ ...base, positionSide: "LONG", level: 2475 }));
    ltp.setLtp("RELIANCE", 2475);
    await flush();
    expect(fills[0]!.avgPrice).toBeCloseTo(2475 - SLIP, 9);

    await paper.placeOrder(P.stop({ ...base, positionSide: "LONG", level: 2475 }));
    ltp.setLtp("RELIANCE", 2460); // gap-down through the trigger
    await flush();
    expect(fills[1]!.avgPrice).toBeCloseTo(2460 - SLIP, 9);
  });

  it("SHORT stop (SL-M BUY 2525): at the trigger → trigger + slip; gapped through → LTP + slip", async () => {
    await paper.placeOrder(P.stop({ ...base, positionSide: "SHORT", level: 2525 }));
    ltp.setLtp("RELIANCE", 2525);
    await flush();
    expect(fills[0]!.avgPrice).toBeCloseTo(2525 + SLIP, 9);

    await paper.placeOrder(P.stop({ ...base, positionSide: "SHORT", level: 2525 }));
    ltp.setLtp("RELIANCE", 2540); // gap-up through the trigger
    await flush();
    expect(fills[1]!.avgPrice).toBeCloseTo(2540 + SLIP, 9);
  });

  it("SL-Limit (future policy) is bounded by its limit: long fills at max(min(trigger, ltp) − slip, limit)", async () => {
    await paper.placeOrder({ ...P.stop({ ...base, positionSide: "LONG", level: 2475 }), kind: "STOPLOSS_LIMIT", limitPrice: 2470 });
    ltp.setLtp("RELIANCE", 2469); // gapped below the limit → a SELL limit at 2470 cannot fill
    await flush();
    expect(fills).toHaveLength(0);
    ltp.setLtp("RELIANCE", 2471);
    await flush();
    expect(fills[0]!.avgPrice).toBeCloseTo(2471 - SLIP, 9);
  });
});
