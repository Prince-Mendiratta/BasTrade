// Wave 2 F3 — the PaperBroker for index futures (07 §3.3 "Paper broker", §2.5 "Paper DAY expiry").
// Written BEFORE the implementation.
//
//   • NFO paper orders are keyed by instrument: a tick on "NFO:<token>" (the feed's label for a
//     contract) fills them; a tick for the alert symbol or another contract does not.
//   • The snapshot's tick drives both the price rounding (as the live adapter rounds) and the
//     slippage; the same lot / freeze / order-type checks as live run before anything is stored.
//   • A marketable LIMIT (crossed when placed) fills at the next tick's price ± one tick, capped by
//     its limit; a resting LIMIT (a target) fills AT its limit, as for equity.
//   • DAY validity: at the F&O close every working NFO order LAPSES (status 'lapsed', shown as
//     cancelled in the book, no fill, no order update) — an NRML position's stop and target do not
//     survive the night, exactly as live. Re-arming is F7's job. A restart catches up.
//   • Equity paper orders are untouched (no rounding, by-symbol ticks, never lapse).

import { describe, it, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { CURRENT_ORDER_POLICY } from "../../src/execution/orderPolicy.ts";
import { paperOrdersRepo, positionsRepo } from "../../src/store/repositories.ts";
import type { OrderSpec, OrderUpdate, TickHandler, TickSource } from "../../src/broker/types.ts";
import { FINNIFTY_DEC, NIFTY_DEC, NIFTY_JAN, nfoResolver, refOf } from "../helpers/nfo.ts";

const P = CURRENT_ORDER_POLICY;
const K = "NFO:58875"; // the feed label of NIFTY29DEC26FUT
/** IST HH:MM on a date → Date. */
const ist = (hhmm: string, date = "2026-12-01") => new Date(`${date}T${hhmm}:00+05:30`);

class Ticks implements TickSource {
  readonly px = new Map<string, number>();
  private handlers: TickHandler[] = [];
  getLtp(label: string): number {
    const p = this.px.get(label);
    if (p === undefined) throw new Error(`no LTP for ${label}`);
    return p;
  }
  onTick(h: TickHandler): () => void {
    this.handlers.push(h);
    return () => (this.handlers = this.handlers.filter((x) => x !== h));
  }
  async emit(label: string, price: number): Promise<void> {
    this.px.set(label, price);
    for (const h of this.handlers) await h(label, price);
  }
}

let db: Database;
let ticks: Ticks;
let clock: Date;
let paper: PaperBroker;
let updates: OrderUpdate[];

beforeEach(() => {
  db = openDb(":memory:");
  ticks = new Ticks();
  clock = ist("10:00");
  updates = [];
  const resolver = nfoResolver();
  paper = new PaperBroker({
    db,
    ltpSource: ticks,
    slippageTicksFor: () => 1,
    tickSizeFor: () => 0.05, // the equity fallback — NFO must use the snapshot's ₹0.10 instead
    now: () => clock,
    contractFacts: (key) => {
      try {
        return resolver.byKey(key);
      } catch {
        return undefined;
      }
    },
  });
  paper.onOrderUpdate((u) => {
    updates.push(u);
  });
});

const req = { symbol: "NIFTY1!", product: "MIS" as const, kind: "FUT" as const, mode: "paper" as const };
const ref = (s = NIFTY_DEC) => refOf(s);
const entry = (qty = 65, side: "LONG" | "SHORT" = "LONG", product: "MIS" | "NRML" = "MIS"): OrderSpec => ({
  ...P.entry({ ...req, product, qty, positionSide: side, quote: () => ticks.getLtp(K) }),
  instrument: ref(),
});

describe("F3 paper — NFO placement mirrors the live adapter", () => {
  it("stores the key, the snapshot tick and lot size, DAY validity and the IST trade date; prices tick-rounded", async () => {
    ticks.px.set(K, 25_700.03);
    const out = await paper.placeOrder(entry(130));
    expect(out.limitPrice).toBe(25_751.4); // 25,700.03 × 1.002 = 25,751.43 → down to ₹0.10
    const o = paperOrdersRepo.getById(db, out.orderId)!;
    expect(o).toMatchObject({
      exchange: "NFO", symboltoken: "58875", qty: 130, type: "LIMIT", limitPrice: 25_751.4,
      tickSize: 0.1, lotSize: 65, validity: "DAY", tradeDate: "2026-12-01", marketable: true,
    });
    const stop = await paper.placeOrder({ ...P.stop({ ...req, qty: 65, positionSide: "LONG", level: 25_443.099 }), instrument: ref() });
    expect(stop).toMatchObject({ triggerPrice: 25_443.1, limitPrice: 25_315.8 });
  });

  it("refuses what live refuses — nothing is stored", async () => {
    ticks.px.set(K, 25_700);
    const codes: string[] = [];
    const tryPlace = async (s: OrderSpec) => {
      try {
        await paper.placeOrder(s);
      } catch (e) {
        codes.push((e as { errorcode?: string }).errorcode ?? String(e));
      }
    };
    await tryPlace(entry(64));
    await tryPlace(entry(28 * 65));
    await tryPlace({ ...entry(), kind: "MARKET", limitPrice: undefined, limitRounding: undefined });
    await tryPlace({ ...P.stop({ ...req, qty: 65, positionSide: "LONG", level: 25_400 }), kind: "STOPLOSS_MARKET", limitPrice: undefined, instrument: ref() });
    await tryPlace({ ...P.entry({ ...req, symbol: "FINNIFTY1!", qty: 60, positionSide: "LONG", quote: () => 24_000 }), instrument: ref(FINNIFTY_DEC) });
    await tryPlace({ ...entry(), instrument: { exchange: "NFO", token: "58875" } }); // no lot size on the spec
    expect(codes).toEqual(["NFO_LOT_MULTIPLE", "NFO_FREEZE_QTY", "NFO_ORDER_TYPE", "NFO_ORDER_TYPE", "NFO_FREEZE_UNKNOWN", "NFO_LOT_UNKNOWN"]);
    expect(paperOrdersRepo.listAll(db)).toHaveLength(0);
  });
});

describe("F3 paper — ticks by instrument key; fills at the snapshot tick", () => {
  it("a marketable LIMIT BUY fills on the contract's next tick at LTP + 1 tick (₹0.10), capped by its limit", async () => {
    ticks.px.set(K, 25_700);
    const { orderId } = await paper.placeOrder(entry());
    await ticks.emit("NIFTY1!", 25_700); // the alert symbol is not a feed label for a contract
    await ticks.emit("NFO:54749", 25_790); // the NEXT contract does not fill the near one
    expect(updates).toHaveLength(0);
    await ticks.emit(K, 25_705);
    expect(updates).toEqual([{ orderId, status: "FILLED", avgPrice: 25_705.1 }]);
  });

  it("a marketable LIMIT whose tick jumped past it fills AT the limit (never worse)", async () => {
    ticks.px.set(K, 25_700);
    await paper.placeOrder(entry());
    await ticks.emit(K, 25_751.4);
    expect(updates[0]!.avgPrice).toBe(25_751.4);
  });

  it("a resting target LIMIT SELL fills AT its limit; an SL-L SELL fills at min(trigger, LTP) − 1 tick, floored by its limit", async () => {
    ticks.px.set(K, 25_700);
    const t = await paper.placeOrder({ ...P.target({ ...req, qty: 65, positionSide: "LONG", level: 26_214.102 }), instrument: ref() });
    expect(paperOrdersRepo.getById(db, t.orderId)!.marketable).toBe(false);
    await ticks.emit(K, 26_230);
    expect(updates.at(-1)).toMatchObject({ orderId: t.orderId, avgPrice: 26_214.1 });
    const s = await paper.placeOrder({ ...P.stop({ ...req, qty: 65, positionSide: "LONG", level: 25_443.099 }), instrument: ref() });
    await ticks.emit(K, 25_440);
    expect(updates.at(-1)).toMatchObject({ orderId: s.orderId, avgPrice: 25_439.9 });
  });

  it("an SL-L gapped THROUGH its limit stays working (re-evaluated on later ticks)", async () => {
    ticks.px.set(K, 25_700);
    const s = await paper.placeOrder({ ...P.stop({ ...req, qty: 65, positionSide: "LONG", level: 25_443.099 }), instrument: ref() });
    await ticks.emit(K, 25_300); // below the 25,315.8 limit
    expect(updates).toHaveLength(0);
    await ticks.emit(K, 25_320);
    expect(updates[0]).toMatchObject({ orderId: s.orderId, avgPrice: 25_320 - 0.1 });
  });

  it("an equity order is untouched: by-symbol ticks, raw prices, the resolver's tick for slippage", async () => {
    const { orderId } = await paper.placeOrder({ purpose: "stop", positionSide: "LONG", symbol: "RELIANCE", qty: 10, product: "MIS", side: "SELL", kind: "STOPLOSS_MARKET", triggerPrice: 2475.123, instrument: { exchange: "NSE", token: "2885" } });
    const o = paperOrdersRepo.getById(db, orderId)!;
    expect(o).toMatchObject({ triggerPrice: 2475.123, tickSize: null, lotSize: null, validity: null, tradeDate: null, marketable: null });
    await ticks.emit("NSE:2885", 2400); // a key label never fills an equity order
    expect(updates).toHaveLength(0);
    await ticks.emit("RELIANCE", 2470);
    expect(updates[0]!.avgPrice).toBeCloseTo(2470 - 0.05, 9);
  });

  it("the order book and positions carry the NFO key", async () => {
    ticks.px.set(K, 25_700);
    const { orderId } = await paper.placeOrder(entry());
    expect((await paper.listOrders()).find((o) => o.orderId === orderId)).toMatchObject({ symbol: "NIFTY1!", instrument: { exchange: "NFO", token: "58875" }, status: "open" });
    const id = positionsRepo.insertPending(db, { symbol: "NIFTY1!", qty: 65, product: "MIS", entryOrderId: orderId, slPct: 1, targetPct: 2, mode: "paper", instrument: NIFTY_DEC });
    db.query("UPDATE positions SET status = 'open' WHERE id = ?").run(id);
    expect(await paper.listOpenPositions()).toEqual([{ symbol: "NIFTY1!", qty: 65, product: "MIS", instrument: { exchange: "NFO", token: "58875" } }]);
  });
});

describe("F3 paper — DAY lapse of NFO orders at the F&O close (NRML protection does not survive the night)", () => {
  async function nrmlLegs(): Promise<{ stop: string; target: string }> {
    ticks.px.set(K, 25_700);
    const leg = { ...req, product: "NRML" as const, qty: 65, positionSide: "LONG" as const };
    const stop = (await paper.placeOrder({ ...P.stop({ ...leg, level: 25_443.1 }), instrument: ref() })).orderId;
    const target = (await paper.placeOrder({ ...P.target({ ...leg, level: 26_214.1 }), instrument: ref() })).orderId;
    return { stop, target };
  }

  it("nothing lapses before the close (15:30 IST before 7 Dec 2026)", async () => {
    await nrmlLegs();
    clock = ist("15:29");
    expect(paper.lapseDayOrders(clock)).toBe(0);
    expect(paperOrdersRepo.listOpen(db)).toHaveLength(2);
  });

  it("at the close both legs lapse: book shows cancelled, no fill, no update, an audit row each; later ticks do nothing", async () => {
    const { stop, target } = await nrmlLegs();
    clock = ist("15:30");
    expect(paper.lapseDayOrders(clock)).toBe(2);
    expect(paperOrdersRepo.getById(db, stop)!.status).toBe("lapsed");
    const book = await paper.listOrders();
    expect(book.map((o) => o.status)).toEqual(["cancelled", "cancelled"]);
    expect(updates).toHaveLength(0);
    const audits = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE reason LIKE 'paper_day_lapse%'").get()!.n;
    expect(audits).toBe(2);
    await ticks.emit(K, 25_000);
    await ticks.emit(K, 27_000);
    expect(updates).toHaveLength(0);
    expect(paper.lapseDayOrders(ist("15:40"))).toBe(0); // idempotent
    expect(paperOrdersRepo.getById(db, target)!.status).toBe("lapsed");
  });

  it("from 7 Dec 2026 the F&O session ends at 15:45", async () => {
    clock = ist("10:00", "2026-12-08");
    await nrmlLegs();
    expect(paper.lapseDayOrders(ist("15:35", "2026-12-08"))).toBe(0);
    expect(paper.lapseDayOrders(ist("15:45", "2026-12-08"))).toBe(2);
  });

  it("a restart the next morning catches up: yesterday's DAY orders lapse at once (before any tick can fill them)", async () => {
    const { stop } = await nrmlLegs();
    clock = ist("09:00", "2026-12-02");
    await ticks.emit(K, 25_000); // the first tick of the day lapses first, then evaluates
    expect(updates).toHaveLength(0);
    expect(paperOrdersRepo.getById(db, stop)!.status).toBe("lapsed");
  });

  it("an order placed for the next contract or after the lapse is unaffected; equity CNC orders never lapse", async () => {
    await paper.placeOrder({ purpose: "stop", positionSide: "LONG", symbol: "RELIANCE", qty: 10, product: "CNC", side: "SELL", kind: "STOPLOSS_MARKET", triggerPrice: 2475, instrument: { exchange: "NSE", token: "2885" } });
    clock = ist("15:31");
    await nrmlLegs(); // placed after the close today (e.g. a re-arm attempt): a DAY order already past its session, lapses at once
    expect(paper.lapseDayOrders(clock)).toBe(2);
    clock = ist("09:20", "2026-12-02");
    await paper.placeOrder({ ...P.target({ ...req, product: "NRML", qty: 65, positionSide: "LONG", level: 26_500 }), instrument: ref(NIFTY_JAN) });
    expect(paper.lapseDayOrders(clock)).toBe(0);
    const open = paperOrdersRepo.listOpen(db).map((o) => o.symbol);
    expect(open.sort()).toEqual(["NIFTY1!", "RELIANCE"]);
  });
});

describe("F3 review LOW-8 — paper marketable fills take the symbol's paper slippage (in ticks)", () => {
  it("paperSlippageTicks 3 → a marketable NIFTY BUY fills at LTP + 3 × ₹0.10 (capped by its limit)", async () => {
    const db2 = openDb(":memory:");
    const t2 = new Ticks();
    const p2 = new PaperBroker({ db: db2, ltpSource: t2, slippageTicksFor: (s) => (s === "NIFTY1!" ? 3 : 1), tickSizeFor: () => 0.05, now: () => clock, contractFacts: (k) => nfoResolver().byKey(k) });
    const ups: OrderUpdate[] = [];
    p2.onOrderUpdate((u) => void ups.push(u));
    t2.px.set(K, 25_700);
    await p2.placeOrder({ ...P.entry({ ...req, qty: 65, positionSide: "LONG", quote: () => 25_700 }), instrument: ref() });
    await t2.emit(K, 25_700);
    expect(ups[0]!.avgPrice).toBeCloseTo(25_700.3, 9);
  });
});
