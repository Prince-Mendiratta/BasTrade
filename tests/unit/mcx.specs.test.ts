// MCX M3a — the per-commodity contract spec table (src/market/mcx/specs.ts).
//
// The table is the reviewed source of truth for what Angel's scrip master does NOT carry: the rupee
// point value (per lot AND per unit of order quantity — never a bare `pointValue`, which M1's snapshot
// defines per qty unit), the settlement type and the tender period. Every value
// is pinned here so an accidental edit fails loudly; the master test cross-checks the Angel-side
// numbers (lotsize, tick, freeze_qty) against real rows.

import { describe, it, expect } from "bun:test";
import {
  MCX_SPECS,
  MCX_SPEC_UNVERIFIED,
  MCX_UNDERLYINGS,
  McxError,
  isMcxUnderlying,
  mcxSpec,
  type McxUnderlying,
  type McxUnit,
} from "../../src/market/mcx/index.ts";

const IN_SCOPE = [
  "CRUDEOIL", "CRUDEOILM", "NATURALGAS", "NATGASMINI",
  "GOLD", "GOLDM", "GOLDPETAL", "SILVER", "SILVERM", "SILVERMIC",
  "COPPER", "ZINC", "ZINCMINI", "ALUMINIUM", "ALUMINI", "LEAD", "LEADMINI", "NICKEL",
] as const;

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof McxError ? e.code : `not an McxError: ${String(e)}`;
  }
  return undefined;
}

describe("MCX spec table — coverage", () => {
  it("covers every in-scope commodity (energy, bullion, base metals)", () => {
    expect([...MCX_UNDERLYINGS].sort()).toEqual([...IN_SCOPE].sort());
    for (const u of IN_SCOPE) expect(isMcxUnderlying(u)).toBe(true);
  });

  it("leaves agri, other gold/silver variants and MCX index futures out", () => {
    for (const u of ["COTTON", "COTTONOIL", "MENTHAOIL", "CARDAMOM", "KAPAS", "SUNOIL", "GOLDTEN", "GOLDGUINEA", "SILVER100", "MCXBULLDEX", "MCXMETLDEX", "ELECDMBL", "STEELREBAR"]) {
      expect(isMcxUnderlying(u)).toBe(false);
    }
  });

  it("mcxSpec throws unknown_commodity for anything outside the table (fail closed)", () => {
    expect(codeOf(() => mcxSpec("WHEAT"))).toBe("unknown_commodity");
    expect(codeOf(() => mcxSpec("COTTON"))).toBe("unknown_commodity");
    expect(codeOf(() => mcxSpec("crudeoil"))).toBe("unknown_commodity");
    expect(codeOf(() => mcxSpec("MCX:CRUDEOIL"))).toBe("unknown_commodity");
    expect(codeOf(() => mcxSpec(""))).toBe("unknown_commodity");
    // Prototype keys must not leak through a plain-object lookup.
    expect(codeOf(() => mcxSpec("toString"))).toBe("unknown_commodity");
    expect(codeOf(() => mcxSpec("__proto__"))).toBe("unknown_commodity");
  });

  it("mcxSpec returns the table entry for a known commodity", () => {
    expect(mcxSpec("GOLDM")).toBe(MCX_SPECS.GOLDM);
    expect(mcxSpec("GOLDM").underlying).toBe("GOLDM");
  });

  it("the table, the underlying list and the entries are frozen", () => {
    expect(Object.isFrozen(MCX_SPECS)).toBe(true);
    expect(Object.isFrozen(MCX_UNDERLYINGS)).toBe(true);
    for (const u of MCX_UNDERLYINGS) {
      expect(Object.isFrozen(MCX_SPECS[u])).toBe(true);
      expect(Object.isFrozen(MCX_SPECS[u].sources)).toBe(true);
    }
  });
});

describe("MCX spec table — point value", () => {
  it("per lot: GOLDM ₹10, GOLD ₹100, ZINC ₹5,000 (lotsize is NOT the multiplier)", () => {
    expect(mcxSpec("GOLDM").pointValuePerLot).toBe(10);
    expect(mcxSpec("GOLDM").lotsizeExpected).toBe(100);
    expect(mcxSpec("GOLD").pointValuePerLot).toBe(100);
    expect(mcxSpec("GOLD").lotsizeExpected).toBe(1);
    expect(mcxSpec("ZINC").pointValuePerLot).toBe(5000);
    expect(mcxSpec("ZINC").lotsizeExpected).toBe(5);
  });

  it("no spec carries a bare `pointValue` (M1's snapshot field means per qty unit)", () => {
    for (const u of MCX_UNDERLYINGS) expect(Object.keys(MCX_SPECS[u])).not.toContain("pointValue");
  });

  it("pointValuePerQtyUnit = pointValuePerLot ÷ lotsize: the multiplier for Angel's order quantity", () => {
    expect(mcxSpec("GOLDM").pointValuePerQtyUnit).toBe(0.1);
    expect(mcxSpec("GOLD").pointValuePerQtyUnit).toBe(100);
    expect(mcxSpec("ZINC").pointValuePerQtyUnit).toBe(1000);
    expect(mcxSpec("CRUDEOIL").pointValuePerQtyUnit).toBe(1);
    expect(mcxSpec("NATURALGAS").pointValuePerQtyUnit).toBe(1);
  });

  it("worked P&L: 1 lot GOLDM up ₹50 is ₹500 by lots and by broker quantity", () => {
    const s = mcxSpec("GOLDM");
    const lots = 1;
    const qty = lots * s.lotsizeExpected; // what Angel's order `quantity` carries (qtyUnit "units")
    expect(s.qtyUnit).toBe("units");
    expect(50 * lots * s.pointValuePerLot).toBe(500);
    expect(50 * qty * s.pointValuePerQtyUnit).toBeCloseTo(500, 9);
    // The trap the table exists for: Δprice × qty would book ₹5,000.
    expect(50 * qty).toBe(5000);
  });
});

describe("MCX spec table — settlement and tender", () => {
  it("crude oil and natural gas (and minis) are cash-settled with no tender period", () => {
    for (const u of ["CRUDEOIL", "CRUDEOILM", "NATURALGAS", "NATGASMINI"] as const) {
      expect(MCX_SPECS[u].settlement).toBe("cash");
      expect(MCX_SPECS[u].tenderTradingDays).toBe(0);
      expect(MCX_SPECS[u].group).toBe("energy");
    }
  });

  it("bullion and base metals are compulsory delivery with a 3-trading-day staggered tender period", () => {
    for (const u of MCX_UNDERLYINGS) {
      if (MCX_SPECS[u].group === "energy") continue;
      expect(MCX_SPECS[u].settlement).toBe("delivery");
      expect(MCX_SPECS[u].tenderTradingDays).toBe(3);
    }
  });
});

// [lotsize, lotsize unit, tick (paise), freeze_qty, point value per lot, max lots per order]
const PINNED: Record<McxUnderlying, [number, McxUnit, number, number, number, number]> = {
  CRUDEOIL: [100, "bbl", 100, 10000, 100, 100],
  CRUDEOILM: [10, "bbl", 100, 10000, 10, 1000],
  NATURALGAS: [1250, "mmBtu", 10, 60000, 1250, 48],
  NATGASMINI: [250, "mmBtu", 10, 60000, 250, 240],
  GOLD: [1, "kg", 100, 10, 100, 10],
  GOLDM: [100, "g", 100, 10000, 10, 100],
  GOLDPETAL: [1, "g", 100, 10000, 1, 10000],
  SILVER: [30, "kg", 100, 600, 30, 20],
  SILVERM: [5, "kg", 100, 600, 5, 120],
  SILVERMIC: [1, "kg", 100, 600, 1, 600],
  COPPER: [2500, "kg", 5, 70000, 2500, 28],
  ZINC: [5, "t", 5, 100, 5000, 20],
  ZINCMINI: [1, "t", 5, 100, 1000, 100],
  ALUMINIUM: [5, "t", 5, 150, 5000, 30],
  ALUMINI: [1, "t", 5, 150, 1000, 150],
  LEAD: [5, "t", 5, 100, 5000, 20],
  LEADMINI: [1, "t", 5, 100, 1000, 100],
  NICKEL: [250, "kg", 10, 24000, 250, 96],
};

describe("MCX spec table — pinned values", () => {
  for (const u of MCX_UNDERLYINGS) {
    it(`${u}`, () => {
      const s = MCX_SPECS[u];
      const [lot, unit, tickPaise, freeze, pv, maxLots] = PINNED[u];
      expect([s.lotsizeExpected, s.lotsizeUnit, s.tickPaise, s.freezeQtyExpected, s.pointValuePerLot, s.maxLotsPerOrder]).toEqual([
        lot, unit, tickPaise, freeze, pv, maxLots,
      ]);
      expect(s.tick).toBe(tickPaise / 100);
    });
  }
});

describe("MCX spec table — internal consistency (every entry)", () => {
  const GRAMS: Record<string, number> = { g: 1, kg: 1000, t: 1_000_000 };
  const base = (m: { qty: number; unit: string }): [string, number] =>
    m.unit in GRAMS ? ["mass", m.qty * GRAMS[m.unit]!] : [m.unit, m.qty];

  for (const u of MCX_UNDERLYINGS) {
    it(`${u}: lotsize, point value, max order and tick agree with the MCX spec`, () => {
      const s = MCX_SPECS[u];
      const [tuDim, tuQty] = base(s.tradingUnit);
      const [qDim, qQty] = base(s.quotation);
      const [lDim, lQty] = base({ qty: s.lotsizeExpected, unit: s.lotsizeUnit });
      const [mDim, mQty] = base(s.maxOrder);
      const [fDim, fQty] = base({ qty: s.freezeQtyExpected, unit: s.lotsizeUnit });
      // Angel's lotsize, in its unit, is exactly one MCX trading unit (one lot).
      expect([lDim, lQty]).toEqual([tuDim, tuQty]);
      // Point value = trading unit ÷ quotation unit, and TradingView's pointvalue agrees.
      expect(qDim).toBe(tuDim);
      expect(tuQty / qQty).toBe(s.pointValuePerLot);
      expect(s.tvPointValuePerLot).toBe(s.pointValuePerLot);
      // freeze_qty (lotsize units) is MCX's maximum order size, a whole number of lots.
      expect([fDim, fQty]).toEqual([mDim, mQty]);
      expect(s.freezeQtyExpected % s.lotsizeExpected).toBe(0);
      expect(s.maxLotsPerOrder).toBe(s.freezeQtyExpected / s.lotsizeExpected);
      // Tick is a positive whole number of paise.
      expect(Number.isInteger(s.tickPaise) && s.tickPaise > 0).toBe(true);
      expect(s.pointValuePerQtyUnit * s.lotsizeExpected).toBe(s.pointValuePerLot);
      expect(s.qtyUnit).toBe("units");
    });

    it(`${u}: cites the MCX contract specification, Angel's master and TradingView`, () => {
      const kinds = MCX_SPECS[u].sources.map((x) => x.kind);
      expect(kinds).toContain("mcx_spec");
      expect(kinds).toContain("angel_master");
      expect(kinds).toContain("tradingview");
      for (const src of MCX_SPECS[u].sources) expect(src.ref.length).toBeGreaterThan(10);
      for (const src of MCX_SPECS[u].sources.filter((x) => x.kind === "mcx_spec")) {
        expect(src.ref.startsWith("https://www.mcxindia.com/")).toBe(true);
      }
    });
  }

  it("GOLDM and GOLDPETAL cite the PDFs that govern their listed contracts, with no text-layer caveat", () => {
    expect(MCX_SPECS.GOLDM.sources.some((x) => x.ref.includes("gold-mini-august-2026-contract-onwards"))).toBe(true);
    expect(MCX_SPECS.GOLDPETAL.sources.some((x) => x.ref.includes("gold-petal-july-2026-contract-onwards"))).toBe(true);
    for (const u of ["GOLDM", "GOLDPETAL"] as const) {
      expect(MCX_SPECS[u].notes.some((n) => /text layer/i.test(n))).toBe(false);
      expect(MCX_SPECS[u].sources.some((x) => /may-2026|december-2025/.test(x.ref))).toBe(false);
    }
  });

  it("later 'onwards' specs that govern listed contracts are cited too", () => {
    const cites = (u: McxUnderlying, frag: string) => MCX_SPECS[u].sources.some((x) => x.ref.includes(frag));
    expect(cites("CRUDEOIL", "crude-oil-march-2027-contract-onwards")).toBe(true);
    expect(cites("CRUDEOILM", "crude-oil-mini-march-2027-contract-onwards")).toBe(true);
    expect(cites("COPPER", "copper-july-2027-contracts-onwards")).toBe(true);
    expect(cites("ALUMINIUM", "aluminium-january-2027-contracts-onwards")).toBe(true);
    expect(cites("ALUMINI", "aluminium-mini-january-2027-contracts-onwards")).toBe(true);
  });

  it("lists the open (UNVERIFIED) items that gate live MCX trading", () => {
    const items = MCX_SPEC_UNVERIFIED.map((x) => x.item);
    expect(items).toContain("qtyUnit");
    expect(items).toContain("freezeQtyExpected");
    for (const x of MCX_SPEC_UNVERIFIED) {
      expect(x.why.length).toBeGreaterThan(10);
      expect(x.settle.length).toBeGreaterThan(5);
    }
  });
});

// The last listed expiry per commodity in the 3 Dec 2026 master; every spec governing a contract up to
// it was read. A later contract (a new launch, or a new spec) fails closed in the resolver.
const REVIEWED_THROUGH: Record<McxUnderlying, string> = {
  CRUDEOIL: "2028-03-20", CRUDEOILM: "2028-03-20", NATURALGAS: "2027-05-25", NATGASMINI: "2027-05-25",
  GOLD: "2027-10-05", GOLDM: "2027-05-05", GOLDPETAL: "2027-05-31", SILVER: "2027-09-03", SILVERM: "2027-11-30",
  SILVERMIC: "2027-08-31", COPPER: "2027-09-30", ZINC: "2027-09-30", ZINCMINI: "2027-09-30", ALUMINIUM: "2027-09-30",
  ALUMINI: "2027-09-30", LEAD: "2027-04-30", LEADMINI: "2027-04-30", NICKEL: "2027-04-21",
};

describe("MCX spec table — reviewed through", () => {
  for (const u of MCX_UNDERLYINGS) {
    it(`${u} is reviewed through ${REVIEWED_THROUGH[u]}`, () => {
      expect(MCX_SPECS[u].reviewedThroughExpiry).toBe(REVIEWED_THROUGH[u]);
    });
  }
});
