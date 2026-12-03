// Review fix (Batch B) — protective and flatten orders route by the POSITION's persisted mode,
// never by a fresh resolveMode read. Written BEFORE the fix (TDD). Based on the reviewer's
// scratch repro (/tmp/review-shorts/t/moderoute.test.ts).
//
// The bug: the entry is placed on the gauntlet's lane (K.3), but the stop / target / flatten
// specs carried no mode, so RoutingBroker re-resolved the lane at fill time. Flipping
// global_paper_mode between entry and fill sent a LIVE position's protective BUYs to PAPER —
// a real short left naked at Angel — and a PAPER position's protective orders to LIVE.

import { describe, it, expect } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { RoutingBroker } from "../../src/broker/routing.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { CURRENT_ORDER_POLICY as P } from "../../src/execution/orderPolicy.ts";
import { dayStateRepo, lockoutRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import type { LtpSource, OrderSpec, PlacedOrder } from "../../src/broker/types.ts";

const NOW = new Date("2026-05-23T04:30:00.000Z");
const TODAY = "2026-05-23";

function seed(db: Database, globalPaper: boolean): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 's', ?)`,
  ).run(globalPaper ? 1 : 0);
  symbolsRepo.upsert(db, {
    symbol: "RELIANCE",
    enabled: true,
    product: "MIS",
    qty: 10,
    slPct: 1,
    targetPct: 2,
    bandLowerPct: 2,
    bandUpperPct: 2,
    paperMode: false,
    allowShort: true,
  });
  dayStateRepo.ensureToday(db, TODAY);
}

/** A MockBroker standing in for the paper lane: mints "paper-" ids like PaperBroker does. */
class PaperIdMock extends MockBroker {
  override async placeOrder(spec: OrderSpec): Promise<PlacedOrder> {
    const r = await super.placeOrder(spec);
    const newId = `paper-${r.orderId}`;
    const internal = (this as unknown as { orders: { id: string }[] }).orders.find((o) => o.id === r.orderId);
    if (internal) internal.id = newId;
    return { ...r, orderId: newId };
  }
}

const purposes = (b: MockBroker): string[] => b.getOrders().map((o) => `${o.purpose}:${o.side}`);

describe("protective + flatten orders follow the POSITION's mode", () => {
  it("LIVE short: global paper flipped ON before the fill → stop + target still go LIVE", async () => {
    const db = openDb(":memory:");
    seed(db, false);
    const live = new MockBroker();
    live.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    const paper = new PaperIdMock();
    const routing = new RoutingBroker({ db, paper, live });
    const om = new OrderManager(routing, db, () => NOW);

    const { entryOrderId } = await om.placeEntry({ symbol: "RELIANCE", side: "SELL", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });
    settingsRepo.update(db, { globalPaperMode: true }); // operator hits "paper everything"
    await om.handleOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 });

    expect(purposes(live)).toEqual(["entry:SELL", "stop:BUY", "target:BUY"]);
    expect(paper.getOrders()).toHaveLength(0);
    const row = db.query<{ mode: string; status: string }, []>("SELECT mode, status FROM positions").get()!;
    expect(row).toEqual({ mode: "live", status: "open" });
    db.close();
  });

  it("PAPER long: global paper flipped OFF before the fill → stop + target still go to PAPER", async () => {
    const db = openDb(":memory:");
    seed(db, true);
    const live = new MockBroker();
    live.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    const paper = new PaperIdMock();
    const routing = new RoutingBroker({ db, paper, live });
    const om = new OrderManager(routing, db, () => NOW);

    const { entryOrderId } = await om.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "paper" });
    expect(entryOrderId.startsWith("paper-")).toBe(true);
    settingsRepo.update(db, { globalPaperMode: false });
    await om.handleOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 });

    expect(purposes(paper)).toEqual(["entry:BUY", "stop:SELL", "target:SELL"]);
    expect(live.getOrders()).toHaveLength(0);
    db.close();
  });

  it("flatten after a failed stop follows the position's mode (LIVE short → BUY flatten on LIVE)", async () => {
    const db = openDb(":memory:");
    seed(db, false);
    const live = new MockBroker();
    live.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    const paper = new PaperIdMock();
    const routing = new RoutingBroker({ db, paper, live });
    const om = new OrderManager(routing, db, () => NOW);

    const { entryOrderId } = await om.placeEntry({ symbol: "RELIANCE", side: "SELL", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" });
    settingsRepo.update(db, { globalPaperMode: true });
    live.failNextStopLoss();
    await om.handleOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 });

    expect(purposes(live)).toEqual(["entry:SELL", "flatten:BUY"]);
    expect(paper.getOrders()).toHaveLength(0);
    db.close();
  });

  it("flatten after a failed stop on a PAPER position stays on PAPER after a flip to live", async () => {
    const db = openDb(":memory:");
    seed(db, true);
    const live = new MockBroker();
    live.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    const paper = new PaperIdMock();
    const routing = new RoutingBroker({ db, paper, live });
    const om = new OrderManager(routing, db, () => NOW);

    const { entryOrderId } = await om.placeEntry({ symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "paper" });
    settingsRepo.update(db, { globalPaperMode: false });
    paper.failNextStopLoss();
    await om.handleOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 });

    expect(purposes(paper)).toEqual(["entry:BUY", "flatten:SELL"]);
    expect(live.getOrders()).toHaveLength(0);
    db.close();
  });

  it("EOD: a PAPER short whose fill arrives after a flip to live keeps its orders in paper, so the EOD buy-back closes it", async () => {
    const db = openDb(":memory:");
    seed(db, true);
    const handlers: ((s: string, p: number) => void | Promise<void>)[] = [];
    const prices = new Map<string, number>();
    const feed: LtpSource & { onTick(h: (s: string, p: number) => void | Promise<void>): () => void } = {
      getLtp: (s) => {
        const p = prices.get(s);
        if (p === undefined) throw new Error("cold");
        return p;
      },
      onTick: (h) => {
        handlers.push(h);
        return () => undefined;
      },
    };
    const tick = async (p: number): Promise<void> => {
      prices.set("RELIANCE", p);
      for (const h of [...handlers]) await h("RELIANCE", p);
    };
    let clock = NOW;
    const paper = new PaperBroker({ db, ltpSource: feed, slippageTicksFor: () => 0, tickSizeFor: () => 0.05, now: () => clock });
    const live = new MockBroker();
    live.setLtp("RELIANCE", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    const routing = new RoutingBroker({ db, paper, live });
    const om = new OrderManager(routing, db, () => clock);
    routing.onOrderUpdate((u) => om.handleOrderUpdate(u));

    // Equity order-type swap: the paper feed is warm when the LIMIT entry is placed, so paper sees it as
    // marketable and fills it at the market (2,500) on the next tick, as before with a MARKET entry.
    prices.set("RELIANCE", 2500);
    await om.placeEntry({ symbol: "RELIANCE", side: "SELL", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "paper" });
    settingsRepo.update(db, { globalPaperMode: false }); // flip to live before the entry fills
    await tick(2500); // paper entry fills → protective BUYs must be placed on PAPER
    expect(live.getOrders()).toHaveLength(0);
    const protective = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM paper_orders WHERE side='BUY' AND status='open'")
      .get()!;
    expect(protective.n).toBe(2);

    clock = new Date("2026-05-23T09:51:00.000Z");
    await paper.runEodSquareOff(clock);
    const row = db.query<{ status: string; exit_reason: string; pnl: number }, []>("SELECT status, exit_reason, pnl FROM positions").get()!;
    expect(row.status).toBe("closed");
    expect(row.exit_reason).toBe("eod");
    expect(row.pnl).toBeCloseTo(0, 9); // bought back at 2500
    expect(lockoutRepo.listSymbols(db, TODAY)).toEqual([]);
    paper.close();
    db.close();
  });
});

describe("order-type policy copies the request's mode onto stop / target / flatten specs", () => {
  const base = { symbol: "RELIANCE", qty: 10, product: "MIS" as const };
  it("stop, target and flatten carry req.mode when given (and omit it when not)", () => {
    expect(P.stop({ ...base, positionSide: "SHORT", level: 2525, mode: "live" }).mode).toBe("live");
    expect(P.target({ ...base, positionSide: "SHORT", level: 2450, mode: "paper" }).mode).toBe("paper");
    expect(P.flatten({ ...base, positionSide: "LONG", mode: "live", quote: () => 2500 }).mode).toBe("live"); // the limit_sll flatten needs a quote
    expect("mode" in P.stop({ ...base, positionSide: "LONG", level: 2475 })).toBe(false);
  });
});
