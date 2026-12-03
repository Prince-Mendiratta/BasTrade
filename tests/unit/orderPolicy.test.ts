// Batch B (v2) — the ORDER-TYPE POLICY seam.
// Written BEFORE implementation (TDD: red → green).
//
// Every broker order the system places (entry, stop, target, flatten / square-off) is built by
// ONE policy object keyed by (purpose, position side). The LEGACY policy (MARKET_SLM_LIMIT_POLICY —
// the current policy until the Dec 2026 equity order-type swap, and the "market_slm" rollback since)
// must reproduce v1 exactly for longs — MARKET entry, STOPLOSS_MARKET (SL-M) stop, LIMIT target,
// MARKET flatten, nearest-tick rounding — and mirror it for shorts (SELL entry, BUY protective
// orders). The new default (limit_sll) is pinned in tests/unit/orderPolicy.equity.test.ts.
//
// The second half proves the seam is real: a DIFFERENT policy (LIMIT entry + SL-Limit stop) is
// injected into the UNCHANGED OrderManager and drives different broker orders. That is the
// "NSE algo MARKET ban" swap: a policy change only, with no engine or order-manager edits.

import { describe, it, expect } from "bun:test";
import {
  CURRENT_ORDER_POLICY,
  MARKET_SLM_LIMIT_POLICY,
  type OrderTypePolicy,
} from "../../src/execution/orderPolicy.ts";
import type { OrderSpec } from "../../src/broker/types.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { openDb } from "../../src/store/db.ts";
import { dayStateRepo, settingsRepo } from "../../src/store/repositories.ts";

const base = { symbol: "RELIANCE", qty: 10, product: "MIS" as const };

describe("MARKET_SLM_LIMIT_POLICY (legacy) — LONG reproduces v1 exactly", () => {
  const p = MARKET_SLM_LIMIT_POLICY;

  it("entry = MARKET BUY, no prices, carries the gauntlet lane", () => {
    expect(p.entry({ ...base, positionSide: "LONG", mode: "live" })).toEqual({
      purpose: "entry",
      positionSide: "LONG",
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      side: "BUY",
      kind: "MARKET",
      mode: "live",
    });
  });

  it("entry does not consult the quote (MARKET needs no reference price)", () => {
    let called = 0;
    p.entry({ ...base, positionSide: "LONG", quote: () => (called++, 2500) });
    expect(called).toBe(0);
  });

  it("stop = STOPLOSS_MARKET SELL at the raw level, nearest-tick rounding", () => {
    expect(p.stop({ ...base, positionSide: "LONG", level: 2475.123 })).toEqual({
      purpose: "stop",
      positionSide: "LONG",
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      side: "SELL",
      kind: "STOPLOSS_MARKET",
      triggerPrice: 2475.123,
      triggerRounding: "nearest",
    });
  });

  it("target = LIMIT SELL at the raw level, nearest-tick rounding", () => {
    expect(p.target({ ...base, positionSide: "LONG", level: 2550.4 })).toEqual({
      purpose: "target",
      positionSide: "LONG",
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      side: "SELL",
      kind: "LIMIT",
      limitPrice: 2550.4,
      limitRounding: "nearest",
    });
  });

  it("flatten = MARKET SELL", () => {
    expect(p.flatten({ ...base, positionSide: "LONG" })).toEqual({
      purpose: "flatten",
      positionSide: "LONG",
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      side: "SELL",
      kind: "MARKET",
    });
  });
});

describe("MARKET_SLM_LIMIT_POLICY (legacy) — SHORT mirrors it", () => {
  const p = MARKET_SLM_LIMIT_POLICY;

  it("entry = MARKET SELL", () => {
    const s = p.entry({ ...base, positionSide: "SHORT", mode: "paper" });
    expect(s.side).toBe("SELL");
    expect(s.kind).toBe("MARKET");
    expect(s.purpose).toBe("entry");
    expect(s.mode).toBe("paper");
    expect(s.triggerPrice).toBeUndefined();
    expect(s.limitPrice).toBeUndefined();
  });

  it("stop = STOPLOSS_MARKET BUY, rounded DOWN (toward the fill — never wider than the configured SL)", () => {
    const s = p.stop({ ...base, positionSide: "SHORT", level: 2525.03 });
    expect(s).toMatchObject({ side: "BUY", kind: "STOPLOSS_MARKET", triggerPrice: 2525.03, triggerRounding: "down" });
    expect(s.limitPrice).toBeUndefined();
  });

  it("target = LIMIT BUY, rounded UP (toward the fill — never deeper than the configured target)", () => {
    const s = p.target({ ...base, positionSide: "SHORT", level: 2449.97 });
    expect(s).toMatchObject({ side: "BUY", kind: "LIMIT", limitPrice: 2449.97, limitRounding: "up" });
    expect(s.triggerPrice).toBeUndefined();
  });

  it("flatten (and therefore square-off) = MARKET BUY", () => {
    const s = p.flatten({ ...base, positionSide: "SHORT" });
    expect(s).toMatchObject({ side: "BUY", kind: "MARKET", purpose: "flatten" });
  });
});

describe("the seam — a swapped policy changes broker orders with NO OrderManager edits", () => {
  // A hypothetical post-ban policy: marketable LIMIT entry 0.5% through the quote, SL-Limit stop
  // with a 0.5% limit buffer. Defined entirely here, outside src/, to prove the seam.
  const LIMIT_POLICY: OrderTypePolicy = {
    name: "test-limit-sl-limit",
    entry: (r) => {
      const ref = r.quote!();
      const limit = r.positionSide === "LONG" ? ref * 1.005 : ref * 0.995;
      return {
        ...MARKET_SLM_LIMIT_POLICY.entry(r),
        kind: "LIMIT",
        limitPrice: limit,
      };
    },
    stop: (r) => {
      const s = MARKET_SLM_LIMIT_POLICY.stop(r);
      const lim = r.positionSide === "LONG" ? r.level * 0.995 : r.level * 1.005;
      return { ...s, kind: "STOPLOSS_LIMIT", limitPrice: lim };
    },
    target: MARKET_SLM_LIMIT_POLICY.target,
    flatten: MARKET_SLM_LIMIT_POLICY.flatten,
  };

  it("OrderManager places a LIMIT entry and an SL-Limit stop when handed the swapped policy", async () => {
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    const now = new Date("2026-05-23T04:30:00.000Z");
    dayStateRepo.ensureToday(db, "2026-05-23");
    const broker = new MockBroker();
    broker.setLtp("RELIANCE", 2000);
    const mgr = new OrderManager(broker, db, () => now, LIMIT_POLICY);
    broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));

    const { entryOrderId } = await mgr.placeEntry({
      symbol: "RELIANCE",
      side: "SELL",
      qty: 10,
      product: "MIS",
      slPct: 1,
      targetPct: 2,
    });
    const entry = broker.getOrders().find((o) => o.id === entryOrderId)!;
    expect(entry.kind).toBe("LIMIT");
    expect(entry.side).toBe("SELL");
    expect(entry.limitPrice).toBeCloseTo(1990, 9);

    await broker.markFilled(entryOrderId, 2000);
    const stop = broker.getOrders().find((o) => o.purpose === "stop")!;
    expect(stop.kind).toBe("STOPLOSS_LIMIT");
    expect(stop.side).toBe("BUY");
    expect(stop.triggerPrice).toBeCloseTo(2020, 9);
    expect(stop.limitPrice).toBeCloseTo(2030.1, 9);
    db.close();
  });

  it("every spec the current policy emits is a well-formed OrderSpec (prices where the kind needs them)", () => {
    const specs: OrderSpec[] = [];
    for (const positionSide of ["LONG", "SHORT"] as const) {
      // Both equity policies the switch offers (the limit_sll default needs a live quote).
      for (const orderPolicy of ["limit_sll", "market_slm"] as const) {
        specs.push(CURRENT_ORDER_POLICY.entry({ ...base, positionSide, orderPolicy, quote: () => 100 }));
        specs.push(CURRENT_ORDER_POLICY.stop({ ...base, positionSide, orderPolicy, level: 100 }));
        specs.push(CURRENT_ORDER_POLICY.target({ ...base, positionSide, orderPolicy, level: 100 }));
        specs.push(CURRENT_ORDER_POLICY.flatten({ ...base, positionSide, orderPolicy, quote: () => 100 }));
      }
    }
    for (const s of specs) {
      const needsTrigger = s.kind === "STOPLOSS_MARKET" || s.kind === "STOPLOSS_LIMIT";
      const needsLimit = s.kind === "LIMIT" || s.kind === "STOPLOSS_LIMIT";
      expect(s.triggerPrice !== undefined).toBe(needsTrigger);
      expect(s.limitPrice !== undefined).toBe(needsLimit);
    }
  });
});
