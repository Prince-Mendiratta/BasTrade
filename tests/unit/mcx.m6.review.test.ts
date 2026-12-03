// MCX M6 review (APPROVED_WITH_NITS) — written BEFORE the fixes.
//   2. lapseDayOrders: only MCX's lapse time may fail softly (P2, once a day); NSE_FUT's throws as before.
//   3. the four MCX settings columns are in src/store/schema.sql (the source of truth), migrations kept.
//   4. the MCX policy clamps an SL-L so that, after the adapter's tick rounding, |limit − trigger| never
//      exceeds MCX_SL_LIMIT_GAP_MAX_PCT (the adapters would refuse the stop otherwise).

import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { paperOrdersRepo } from "../../src/store/repositories.ts";
import { MCX_SL_LIMIT_GAP_MAX_PCT, assertMcxOrder } from "../../src/broker/orderSpec.ts";
import { roundToTickDirected } from "../../src/broker/tick.ts";
import { DEFAULT_MCX_ORDER_SETTINGS, MCX_STOP_LIMIT_GAP_MAX_PCT, futuresOrderPolicy, mcxOrderPolicy } from "../../src/execution/orderPolicy.ts";
import { MCX_UNDERLYINGS, mcxSpec } from "../../src/market/mcx/index.ts";
import type { OrderSpec } from "../../src/broker/types.ts";
import type { Segment } from "../../src/market/segment.ts";
import { NIFTY_DEC, refOf } from "../helpers/nfo.ts";

const ROOT = join(import.meta.dir, "..", "..");
const ist = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`);
const DATE = "2026-12-07"; // NFO closes 15:45, MCX 23:55

describe("review 2 — lapseDayOrders: a failing MCX lapse time is a P2 (once a day); NFO's is untouched", () => {
  const mcxRef = { exchange: "MCX" as const, token: "576264", tradingsymbol: "CRUDEOIL18DEC26FUT", tickSize: 1, kind: "FUT" as const, lotSize: 100, qtyUnit: "units" as const };
  const facts = (k: { exchange: string }) => (k.exchange === "MCX" ? { lotSize: 100, tickSize: 1, freezeQty: 10_000, qtyUnit: "units" as const } : { lotSize: 65, tickSize: 0.1, freezeQty: 1801 });
  const build = (lapseOf: (seg: Segment, date: string) => string | null, now: { t: Date }) => {
    const db = openDb(":memory:");
    const paper = new PaperBroker({
      db, ltpSource: { getLtp: () => 6000, onTick: () => () => {} }, slippageTicksFor: () => 1, tickSizeFor: () => 0.05, now: () => now.t,
      contractFacts: facts, dayOrderLapseOf: lapseOf,
    });
    return { db, paper };
  };
  const stop = (instrument: OrderSpec["instrument"], qty: number, t: number, l: number): OrderSpec => ({
    purpose: "stop", positionSide: "LONG", symbol: "X", qty, product: "MIS", side: "SELL", kind: "STOPLOSS_LIMIT", triggerPrice: t, limitPrice: l, mode: "paper", instrument,
  });

  it("MCX throws → today's MCX orders are kept, NFO still lapses at ITS close; P2 paper_mcx_lapse_failed once per IST day", async () => {
    const now = { t: ist(DATE, "10:00") };
    const { db, paper } = build((seg) => {
      if (seg === "MCX_FUT") throw new Error("mcx calendar broken");
      return "15:45";
    }, now);
    const nfo = await paper.placeOrder(stop(refOf(NIFTY_DEC), 65, 25_400, 25_300));
    const mcx = await paper.placeOrder(stop(mcxRef, 100, 5945, 5915));
    now.t = ist(DATE, "15:46");
    expect(paper.lapseDayOrders(now.t)).toBe(1);
    expect(paper.lapseDayOrders(now.t)).toBe(0);
    expect(paperOrdersRepo.getById(db, nfo.orderId)!.status).toBe("lapsed");
    expect(paperOrdersRepo.getById(db, mcx.orderId)!.status).toBe("open");
    const p2 = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE reason = 'alert:P2:paper_mcx_lapse_failed'").get()!.n;
    expect(p2).toBe(1);
    // An earlier day's MCX order still lapses (it never needs today's close).
    now.t = ist("2026-12-08", "09:05");
    expect(paper.lapseDayOrders(now.t)).toBe(1);
    expect(paperOrdersRepo.getById(db, mcx.orderId)!.status).toBe("lapsed");
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE reason = 'alert:P2:paper_mcx_lapse_failed'").get()!.n).toBe(2); // a new day, a new P2
    paper.close();
  });

  it("NSE_FUT throws → lapseDayOrders throws, as before M6 (never swallowed)", async () => {
    const now = { t: ist(DATE, "15:46") };
    const { paper } = build((seg) => {
      if (seg === "NSE_FUT") throw new Error("nfo close broken");
      return "23:55";
    }, now);
    expect(() => paper.lapseDayOrders(now.t)).toThrow(/nfo close broken/);
    paper.close();
  });

  it("the default lapse time is the segment profile's (NFO 15:45 on 7 Dec, MCX 23:55)", async () => {
    const now = { t: ist(DATE, "10:00") };
    const db = openDb(":memory:");
    const paper = new PaperBroker({ db, ltpSource: { getLtp: () => 6000, onTick: () => () => {} }, slippageTicksFor: () => 1, tickSizeFor: () => 0.05, now: () => now.t, contractFacts: facts });
    const mcx = await paper.placeOrder(stop(mcxRef, 100, 5945, 5915));
    expect(paper.lapseDayOrders(ist(DATE, "23:54"))).toBe(0);
    expect(paper.lapseDayOrders(ist(DATE, "23:55"))).toBe(1);
    expect(paperOrdersRepo.getById(db, mcx.orderId)!.status).toBe("lapsed");
    paper.close();
  });
});

describe("review 3 — the MCX settings columns are in schema.sql (the source of truth); the migrations stay", () => {
  const cols = ["mcx_entry_limit_buffer_pct", "mcx_exit_limit_buffer_pct", "mcx_stop_limit_gap_pct", "xw_mcx_entry_ttl_s"];
  it("CREATE TABLE settings declares them (REAL, nullable); db.ts still migrates them onto old databases", () => {
    const schema = readFileSync(join(ROOT, "src/store/schema.sql"), "utf8");
    const settings = /CREATE TABLE IF NOT EXISTS settings \(([\s\S]*?)\n\);/.exec(schema)![1]!;
    for (const c of cols) expect(settings).toMatch(new RegExp(`\\n\\s*${c}\\s+REAL,?\\s*(--.*)?\\n`));
    const dbTs = readFileSync(join(ROOT, "src/store/db.ts"), "utf8");
    for (const c of cols) expect(dbTs).toContain(`{ table: "settings", column: "${c}", def: "REAL" }`);
  });
});

describe("review 4 — the MCX SL-L clamp: after tick rounding the gap never exceeds the 2% cap", () => {
  /** What the adapter holds: trigger and limit rounded with the spec's own directions. */
  const held = (s: OrderSpec, tick: number) => ({
    trigger: roundToTickDirected(s.triggerPrice!, tick, s.triggerRounding ?? "nearest"),
    limit: roundToTickDirected(s.limitPrice!, tick, s.limitRounding ?? "nearest"),
  });
  const req = (side: "LONG" | "SHORT", level: number, tick: number) => ({ symbol: "MCX:X1!", qty: 100, product: "MIS" as const, kind: "FUT" as const, exchange: "MCX" as const, positionSide: side, level, tickSize: tick });

  it("the bug: CRUDEOIL, gap 1.99%, level 5944.95 → unclamped limit rounds to 5826 (2.0017% of 5945, refused); clamped → 5827", () => {
    const p = mcxOrderPolicy({ ...DEFAULT_MCX_ORDER_SETTINGS, stopLimitGapPct: 1.99 });
    const s = p.stop(req("LONG", 5944.95, 1));
    expect(held(s, 1)).toEqual({ trigger: 5945, limit: 5827 });
  });

  it("every in-scope MCX tick, both sides, gaps up to the max setting, prices ≥ 20 ticks: the held SL-L passes assertMcxOrder", () => {
    const gaps = [0.5, 1, 1.5, 1.9, MCX_STOP_LIMIT_GAP_MAX_PCT - 0.001];
    for (const u of MCX_UNDERLYINGS) {
      const tick = mcxSpec(u).tick;
      for (const gap of gaps) {
        const p = mcxOrderPolicy({ ...DEFAULT_MCX_ORDER_SETTINGS, stopLimitGapPct: gap });
        for (const mult of [20, 37, 101, 999, 5003, 130_001]) {
          for (const side of ["LONG", "SHORT"] as const) {
            const level = tick * mult + tick * 0.37; // off-tick, as a % level always is
            const s = p.stop(req(side, level, tick));
            const h = held(s, tick);
            const lotSize = mcxSpec(u).lotsizeExpected;
            const spec: OrderSpec = { ...s, qty: lotSize, instrument: { exchange: "MCX", token: "1", tickSize: tick, kind: "FUT", lotSize, qtyUnit: "units" } };
            expect(() => assertMcxOrder(spec, { exchange: "MCX", lotSize, qtyUnit: "units", freezeQty: lotSize * 1000, tickSize: tick }, h)).not.toThrow();
            expect(Math.abs(h.limit - h.trigger)).toBeLessThanOrEqual((h.trigger * MCX_SL_LIMIT_GAP_MAX_PCT) / 100 + 1e-9);
          }
        }
      }
    }
  });

  it("no clamp when it is not needed (the default 0.5% gap is unchanged) or the tick is unknown; NFO's stop ignores the tick", () => {
    const p = mcxOrderPolicy();
    const r = req("LONG", 5944.95, 1);
    expect(p.stop(r).limitPrice).toBe(5944.95 * 0.995);
    const { tickSize: _t, ...noTick } = r;
    expect(p.stop(noTick).limitPrice).toBe(5944.95 * (1 - DEFAULT_MCX_ORDER_SETTINGS.stopLimitGapPct / 100));
    const nfo = { symbol: "NIFTY1!", qty: 65, product: "MIS" as const, kind: "FUT" as const, positionSide: "LONG" as const, level: 25_400 };
    expect(futuresOrderPolicy().stop({ ...nfo, tickSize: 0.1 })).toEqual(futuresOrderPolicy().stop(nfo));
  });
});
