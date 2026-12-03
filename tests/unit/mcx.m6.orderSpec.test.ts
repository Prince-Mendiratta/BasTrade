// MCX M6 — assertMcxOrder: what an MCX order must be before EITHER adapter sends or stores it.
// Written BEFORE the code. Facts: docs/research/2026-12-03-mcx/02-angel-tradingview-mcx.md §2 (order
// payload, quantity = lots × lotsize, DAY only), 09-mcx.md §6 (MCX refuses algo MARKET / IOC; SL-M is
// a market order at trigger), 02 §1.6 (freeze_qty = MCX's maximum order size, UNVERIFIED semantics).
//
//   MCX_EXCHANGE          the spec / contract is not on MCX (a wiring bug)
//   MCX_ORDER_TYPE        MARKET / STOPLOSS_MARKET (only LIMIT and STOPLOSS_LIMIT go out)
//   MCX_PRODUCT           anything but MIS (INTRADAY): carry-forward (NRML) stays hard-disabled
//   MCX_LOT_UNKNOWN       no lot size
//   MCX_QTY_UNIT_UNKNOWN  no known quantity unit (the ONE place: the snapshot's qtyUnit; UNVERIFIED)
//   MCX_LOT_MULTIPLE      qty not a positive multiple of one lot's broker quantity
//   MCX_FREEZE_UNKNOWN    an entry with no freeze quantity (fail closed; an exit goes out)
//   MCX_FREEZE_QTY        an entry at or above freezeQty (one order must stay BELOW MCX's maximum)
//   MCX_TICK_UNKNOWN      no tick to check the price against
//   MCX_TICK              a price off the contract tick
//   MCX_SL_LIMIT_SIDE     an SL-L limit on the wrong side of its trigger
//   MCX_SL_LIMIT_GAP      an SL-L limit further than MCX_SL_LIMIT_GAP_MAX_PCT from its trigger

import { describe, it, expect } from "bun:test";
import { MCX_SL_LIMIT_GAP_MAX_PCT, assertMcxOrder, mcxQtyPerLot, type McxContractFacts } from "../../src/broker/orderSpec.ts";
import type { OrderSpec } from "../../src/broker/types.ts";

/** CRUDEOIL18DEC26FUT: lotsize 100 bbl, ₹1 tick, freeze_qty 10000 (= 100 lots, MCX's maximum). */
const CRUDE: McxContractFacts = { exchange: "MCX", lotSize: 100, qtyUnit: "units", freezeQty: 10_000, tickSize: 1 };
const ref = { exchange: "MCX" as const, token: "576264", tradingsymbol: "CRUDEOIL18DEC26FUT", tickSize: 1, kind: "FUT" as const, lotSize: 100, qtyUnit: "units" as const };
const spec = (over: Partial<OrderSpec> = {}): OrderSpec => ({
  purpose: "entry", positionSide: "LONG", symbol: "MCX:CRUDEOIL1!", qty: 100, product: "MIS", side: "BUY", kind: "LIMIT", limitPrice: 6012, instrument: ref, ...over,
});
const code = (f: () => unknown): string | null => {
  try {
    f();
    return null;
  } catch (e) {
    return (e as { errorcode?: string }).errorcode ?? `threw: ${String(e)}`;
  }
};

describe("assertMcxOrder — accepted shapes", () => {
  it("a 1-lot CRUDEOIL LIMIT entry (quantity 100 = 1 × lotsize) passes; so do 2 and 99 lots", () => {
    for (const lots of [1, 2, 99]) {
      expect(assertMcxOrder(spec({ qty: lots * 100 }), CRUDE, { limit: 6012 })).toEqual({ exitAboveFreeze: false });
    }
  });

  it("an SL-L stop (SELL, limit below the trigger inside the gap) and a LIMIT target / flatten pass, both sides", () => {
    expect(code(() => assertMcxOrder(spec({ purpose: "stop", side: "SELL", kind: "STOPLOSS_LIMIT", triggerPrice: 5945, limitPrice: 5915 }), CRUDE, { trigger: 5945, limit: 5915 }))).toBeNull();
    expect(code(() => assertMcxOrder(spec({ purpose: "stop", positionSide: "SHORT", side: "BUY", kind: "STOPLOSS_LIMIT", triggerPrice: 6065, limitPrice: 6095 }), CRUDE, { trigger: 6065, limit: 6095 }))).toBeNull();
    expect(code(() => assertMcxOrder(spec({ purpose: "target", side: "SELL", limitPrice: 6125 }), CRUDE, { limit: 6125 }))).toBeNull();
    expect(code(() => assertMcxOrder(spec({ purpose: "flatten", side: "SELL", limitPrice: 5990 }), CRUDE, { limit: 5990 }))).toBeNull();
  });

  it("a sub-rupee tick (NATURALGAS ₹0.10) passes on a tick multiple despite float noise (0.1 × 3 ≠ 0.3)", () => {
    const ng: McxContractFacts = { exchange: "MCX", lotSize: 1250, qtyUnit: "units", freezeQty: 60_000, tickSize: 0.1 };
    expect(code(() => assertMcxOrder(spec({ qty: 1250, limitPrice: 300.3 }), ng, { limit: 0.1 * 3003 }))).toBeNull();
    expect(code(() => assertMcxOrder(spec({ qty: 1250, limitPrice: 300.35 }), ng, { limit: 300.35 }))).toBe("MCX_TICK");
  });
});

describe("assertMcxOrder — refusals (nothing is sent or stored)", () => {
  it("MCX_ORDER_TYPE: MARKET and STOPLOSS_MARKET, for every purpose", () => {
    for (const purpose of ["entry", "stop", "target", "flatten"] as const) {
      expect(code(() => assertMcxOrder(spec({ purpose, kind: "MARKET", limitPrice: undefined }), CRUDE, {}))).toBe("MCX_ORDER_TYPE");
      expect(code(() => assertMcxOrder(spec({ purpose, kind: "STOPLOSS_MARKET", triggerPrice: 5945, limitPrice: undefined }), CRUDE, { trigger: 5945 }))).toBe("MCX_ORDER_TYPE");
    }
  });

  it("MCX_EXCHANGE: the contract or the spec's key is not MCX", () => {
    expect(code(() => assertMcxOrder(spec(), { ...CRUDE, exchange: "NFO" }, { limit: 6012 }))).toBe("MCX_EXCHANGE");
    expect(code(() => assertMcxOrder(spec({ instrument: { ...ref, exchange: "NFO" } }), CRUDE, { limit: 6012 }))).toBe("MCX_EXCHANGE");
    expect(code(() => assertMcxOrder(spec({ instrument: undefined }), CRUDE, { limit: 6012 }))).toBe("MCX_EXCHANGE");
  });

  it("MCX_PRODUCT: INTRADAY only — NRML (carry-forward) and CNC are refused for every purpose", () => {
    for (const product of ["NRML", "CNC"] as const) {
      expect(code(() => assertMcxOrder(spec({ product }), CRUDE, { limit: 6012 }))).toBe("MCX_PRODUCT");
      expect(code(() => assertMcxOrder(spec({ product, purpose: "flatten", side: "SELL" }), CRUDE, { limit: 6012 }))).toBe("MCX_PRODUCT");
    }
  });

  it("MCX_LOT_UNKNOWN / MCX_QTY_UNIT_UNKNOWN: no lot size, or no known quantity unit (never assumed)", () => {
    expect(code(() => assertMcxOrder(spec(), { ...CRUDE, lotSize: undefined }, { limit: 6012 }))).toBe("MCX_LOT_UNKNOWN");
    expect(code(() => assertMcxOrder(spec(), { ...CRUDE, lotSize: 0 }, { limit: 6012 }))).toBe("MCX_LOT_UNKNOWN");
    expect(code(() => assertMcxOrder(spec(), { ...CRUDE, qtyUnit: undefined }, { limit: 6012 }))).toBe("MCX_QTY_UNIT_UNKNOWN");
    expect(code(() => assertMcxOrder(spec(), { ...CRUDE, qtyUnit: null }, { limit: 6012 }))).toBe("MCX_QTY_UNIT_UNKNOWN");
    // An exit of a held position too: an unknown unit means the quantity itself is unknown.
    expect(code(() => assertMcxOrder(spec({ purpose: "flatten", side: "SELL" }), { ...CRUDE, qtyUnit: undefined }, { limit: 6012 }))).toBe("MCX_QTY_UNIT_UNKNOWN");
  });

  it("MCX_LOT_MULTIPLE: quantity in UNITS must be a whole number of lots (1 lot of CRUDEOIL is 100, not 1)", () => {
    expect(code(() => assertMcxOrder(spec({ qty: 1 }), CRUDE, { limit: 6012 }))).toBe("MCX_LOT_MULTIPLE");
    expect(code(() => assertMcxOrder(spec({ qty: 150 }), CRUDE, { limit: 6012 }))).toBe("MCX_LOT_MULTIPLE");
    expect(code(() => assertMcxOrder(spec({ purpose: "stop", side: "SELL", kind: "STOPLOSS_LIMIT", qty: 50, triggerPrice: 5945, limitPrice: 5915 }), CRUDE, { trigger: 5945, limit: 5915 }))).toBe("MCX_LOT_MULTIPLE");
  });

  it("MCX_FREEZE_QTY: an entry at or above freezeQty (100 lots of CRUDEOIL = 10000) is refused; 99 lots pass", () => {
    expect(code(() => assertMcxOrder(spec({ qty: 10_000 }), CRUDE, { limit: 6012 }))).toBe("MCX_FREEZE_QTY");
    expect(code(() => assertMcxOrder(spec({ qty: 9_900 }), CRUDE, { limit: 6012 }))).toBeNull();
  });

  it("an EXIT at or above the freeze goes out (never blocked locally) and is flagged for the P1", () => {
    expect(assertMcxOrder(spec({ purpose: "flatten", side: "SELL", qty: 10_000 }), CRUDE, { limit: 6012 })).toEqual({ exitAboveFreeze: true });
  });

  it("MCX_FREEZE_UNKNOWN: an entry with no freeze quantity fails closed; an exit of a held position goes out", () => {
    expect(code(() => assertMcxOrder(spec(), { ...CRUDE, freezeQty: undefined }, { limit: 6012 }))).toBe("MCX_FREEZE_UNKNOWN");
    expect(assertMcxOrder(spec({ purpose: "flatten", side: "SELL" }), { ...CRUDE, freezeQty: undefined }, { limit: 6012 })).toEqual({ exitAboveFreeze: false });
  });

  it("MCX_TICK_UNKNOWN / MCX_TICK: the price must sit on the contract tick (₹1 for CRUDEOIL)", () => {
    expect(code(() => assertMcxOrder(spec(), { ...CRUDE, tickSize: undefined }, { limit: 6012 }))).toBe("MCX_TICK_UNKNOWN");
    expect(code(() => assertMcxOrder(spec({ limitPrice: 6012.5 }), CRUDE, { limit: 6012.5 }))).toBe("MCX_TICK");
    expect(code(() => assertMcxOrder(spec({ purpose: "stop", side: "SELL", kind: "STOPLOSS_LIMIT", triggerPrice: 5945.5, limitPrice: 5915 }), CRUDE, { trigger: 5945.5, limit: 5915 }))).toBe("MCX_TICK");
    expect(code(() => assertMcxOrder(spec({ limitPrice: 0 }), CRUDE, { limit: 0 }))).toBe("MCX_TICK");
  });

  it("MCX_SL_LIMIT_SIDE / MCX_SL_LIMIT_GAP: the SL-L limit on the fill side of its trigger, within the cap", () => {
    expect(MCX_SL_LIMIT_GAP_MAX_PCT).toBe(2);
    const stop = (trigger: number, limit: number, side: "BUY" | "SELL" = "SELL") =>
      code(() => assertMcxOrder(spec({ purpose: "stop", side, kind: "STOPLOSS_LIMIT", triggerPrice: trigger, limitPrice: limit }), CRUDE, { trigger, limit }));
    expect(stop(5945, 5950)).toBe("MCX_SL_LIMIT_SIDE");
    expect(stop(6065, 6060, "BUY")).toBe("MCX_SL_LIMIT_SIDE");
    expect(stop(6000, 5880)).toBeNull(); // exactly 2%
    expect(stop(6000, 5879)).toBe("MCX_SL_LIMIT_GAP");
    expect(stop(6000, 6121, "BUY")).toBe("MCX_SL_LIMIT_GAP");
  });
});

describe("mcxQtyPerLot — THE ONE place the MCX quantity unit is read (UNVERIFIED until the canary)", () => {
  it("units → the master's lotsize (CRUDEOIL 100, GOLDM 100, ZINC 5); lots → 1; unknown → null", () => {
    expect(mcxQtyPerLot({ lotSize: 100, qtyUnit: "units" })).toBe(100);
    expect(mcxQtyPerLot({ lotSize: 5, qtyUnit: "units" })).toBe(5);
    expect(mcxQtyPerLot({ lotSize: 100, qtyUnit: "lots" })).toBe(1);
    expect(mcxQtyPerLot({ lotSize: 100, qtyUnit: undefined })).toBeNull();
    expect(mcxQtyPerLot({ lotSize: 100, qtyUnit: null })).toBeNull();
  });

  it("were Angel to count MCX quantity in LOTS, the same 1-lot order is quantity 1 (and 100 is refused above the freeze in lots)", () => {
    const lots: McxContractFacts = { ...CRUDE, qtyUnit: "lots" };
    expect(code(() => assertMcxOrder(spec({ qty: 1 }), lots, { limit: 6012 }))).toBeNull();
    expect(code(() => assertMcxOrder(spec({ qty: 100 }), lots, { limit: 6012 }))).toBe("MCX_FREEZE_QTY"); // 100 lots ≥ MCX's 100-lot maximum
  });
});
