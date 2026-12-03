// Wave 2 F2 — review fixes (H1, H2, M1, M2, M3, M5, L1, L2, L4). Written BEFORE the fixes.

import { describe, it, expect } from "bun:test";
import type { Decision } from "../../src/engine/types.ts";
import { NOW, ist, openFut, reason, runFut } from "./../helpers/futures.ts";

function placed(d: Decision) {
  if (d.type !== "PLACE") throw new Error(`expected PLACE, got ${d.type === "SKIP" ? `SKIP ${d.reason}` : d.type}`);
  return d.order;
}

describe("H1 — FUT needs a finite confirmed capital and deployed capital", () => {
  const cases: Array<[string, Parameters<typeof runFut>[0]]> = [
    ["NaN totalCapital", { settings: { totalCapital: NaN } }],
    ["zero totalCapital", { settings: { totalCapital: 0 } }],
    ["negative totalCapital", { settings: { totalCapital: -1 } }],
    ["Infinity totalCapital", { settings: { totalCapital: Infinity } }],
    ["NaN deployedCapital", { day: { deployedCapital: NaN } }],
    ["negative deployedCapital", { day: { deployedCapital: -1 } }],
  ];
  for (const [name, over] of cases) {
    it(name, () => {
      expect(reason(runFut(over))).toBe("insufficient_capital");
    });
  }

  it("zero deployed capital is fine", () => {
    expect(runFut({ day: { deployedCapital: 0 } }).type).toBe("PLACE");
  });
});

describe("H2 — with bandRef spot / chart_contract the traded LTP must sit near the reference", () => {
  const spot = { config: { bandRef: "spot" as const }, signal: { price: 25_600 }, instrument: { underlyingLtp: 25_600 } };

  it("a bad tick on the traded contract (ltp 100) is refused, not sized at ₹65 of risk", () => {
    expect(reason(runFut({ ...spot, market: { ltp: 100 } }))).toBe("outside_price_band");
  });

  it("a wrong-token LTP (BANKNIFTY's 57,000 on the NIFTY contract) is refused", () => {
    expect(reason(runFut({ ...spot, market: { ltp: 57_000 } }))).toBe("outside_price_band");
  });

  it("chart_contract is checked the same way", () => {
    const d = runFut({
      config: { bandRef: "chart_contract" },
      signal: { price: 25_690 },
      instrument: { chartContractLtp: 25_690 },
      market: { ltp: 100 },
    });
    expect(reason(d)).toBe("outside_price_band");
  });

  it("the default basis bound is 2% of the reference, inclusive", () => {
    // 25,600 × 2% = 512 points.
    expect(runFut({ ...spot, market: { ltp: 26_112 } }).type).toBe("PLACE");
    expect(reason(runFut({ ...spot, market: { ltp: 26_112.1 } }))).toBe("outside_price_band");
    expect(runFut({ ...spot, market: { ltp: 25_088 } }).type).toBe("PLACE");
    expect(reason(runFut({ ...spot, market: { ltp: 25_087.9 } }))).toBe("outside_price_band");
  });

  it("futMaxBasisPct overrides the default", () => {
    expect(reason(runFut({ ...spot, market: { ltp: 25_700 }, settings: { futMaxBasisPct: 0.3 } }))).toBe(
      "outside_price_band",
    );
    expect(runFut({ ...spot, market: { ltp: 25_700 }, settings: { futMaxBasisPct: 0.4 } }).type).toBe("PLACE");
  });

  it("an invalid futMaxBasisPct is futures_not_configured", () => {
    for (const v of [0, -1, NaN]) {
      expect(reason(runFut({ ...spot, settings: { futMaxBasisPct: v } }))).toBe("futures_not_configured");
    }
  });

  it("bandRef traded needs no basis check (the band itself bounds the traded LTP)", () => {
    expect(runFut({ settings: { futMaxBasisPct: 0.0001 } }).type).toBe("PLACE");
  });
});

describe("M1 — a future-dated margin figure is not fresh forever", () => {
  it("up to 5 s in the future is tolerated (caller clock ordering)", () => {
    expect(runFut({ instrument: { marginAsOf: NOW.getTime() + 5_000 } }).type).toBe("PLACE");
  });
  it("more than 5 s in the future is margin_unavailable", () => {
    expect(reason(runFut({ instrument: { marginAsOf: NOW.getTime() + 5_001 } }))).toBe("margin_unavailable");
    expect(reason(runFut({ instrument: { marginAsOf: NOW.getTime() + 86_400_000 } }))).toBe("margin_unavailable");
  });
});

describe("M2 — margin per lot must be plausible: 5%–100% of one lot's notional", () => {
  // One lot = 65 × 25,700 = ₹16,70,500.
  it("₹1.50 per lot is refused", () => {
    expect(reason(runFut({ instrument: { marginPerLot: 1.5 } }))).toBe("margin_unavailable");
  });
  it("the per-UNIT figure (₹2,923) mistaken for per-lot is refused", () => {
    expect(reason(runFut({ instrument: { marginPerLot: 2_923 } }))).toBe("margin_unavailable");
  });
  it("more than the whole notional is refused", () => {
    expect(reason(runFut({ instrument: { marginPerLot: 1_670_501 } }))).toBe("margin_unavailable");
  });
  it("the bounds are inclusive", () => {
    expect(runFut({ instrument: { marginPerLot: 83_525 } }).type).toBe("PLACE"); // exactly 5%
    expect(reason(runFut({ instrument: { marginPerLot: 83_524 } }))).toBe("margin_unavailable");
    const full = runFut({
      instrument: { marginPerLot: 1_670_500 }, // exactly 100%
      settings: { futMarginBudget: 2_000_000, totalCapital: 2_000_000 },
    });
    expect(full.type).toBe("PLACE");
  });
});

describe("M3 — an unknown kind never falls into the equity path", () => {
  for (const kind of ["OPT", "fut", "", "EQUITY"]) {
    it(JSON.stringify(kind), () => {
      expect(reason(runFut({ config: { kind: kind as never } }))).toBe("futures_not_configured");
    });
  }
});

describe("M5 — no NRML (carry-forward) entry on the contract's expiry day", () => {
  const expiryDay = (hhmm: string) => ({
    instrument: { expiry: "2026-12-29", marginAsOf: ist(hhmm, "2026-12-29").getTime() },
    market: { now: ist(hhmm, "2026-12-29") },
  });

  it("NRML on expiry day is refused at any time, even before the cut-off", () => {
    expect(reason(runFut({ ...expiryDay("09:15"), config: { product: "NRML" } }))).toBe("expiry_cutoff");
    expect(reason(runFut({ ...expiryDay("10:00"), config: { product: "NRML" } }))).toBe("expiry_cutoff");
  });

  it("MIS on expiry day keeps the cut-off-time rule", () => {
    expect(runFut(expiryDay("10:00")).type).toBe("PLACE");
    expect(reason(runFut(expiryDay("14:31")))).toBe("expiry_cutoff");
  });

  it("NRML the day before expiry is allowed", () => {
    const d = runFut({
      config: { product: "NRML" },
      instrument: { expiry: "2026-12-29", marginAsOf: ist("10:00", "2026-12-28").getTime() },
      market: { now: ist("10:00", "2026-12-28") },
    });
    expect(d.type).toBe("PLACE");
  });
});

describe("L2 — the expiry must be a real calendar date", () => {
  // All in the FUTURE, so only the calendar check (not the expired check) can refuse them.
  for (const expiry of ["2026-13-45", "2027-02-30", "2027-04-31", "2026-12-32", "2027-00-10", "2027-02-29"]) {
    it(expiry, () => {
      expect(reason(runFut({ instrument: { expiry } }))).toBe("contract_unresolved");
    });
  }
  it("a leap day is valid", () => {
    expect(runFut({ instrument: { expiry: "2028-02-29" } }).type).toBe("PLACE");
  });
});

describe("L4 — ₹ figures on the intent are rounded to paise", () => {
  it("capitalCharge: 1,90,000 × 1.10 = 2,09,000.00 exactly (not 209000.00000000003)", () => {
    expect(placed(runFut({ config: { product: "NRML" } })).capitalCharge).toBe(209_000);
  });
  it("riskAtStop rounds to 2 dp", () => {
    // 65 × 25,701.37 × 1% = 16,705.8905 → 16,705.89 (not a half-paisa tie: those are not
    // representable in binary floats, e.g. 16,705.845 is stored as 16,705.844999…).
    const o = placed(runFut({ market: { ltp: 25_701.37 } }));
    expect(o.riskAtStop).toBe(16_705.89);
    // A 1-lot margin of 1,90,000.123 → 1,90,000.12
    expect(placed(runFut({ instrument: { marginPerLot: 190_000.123 } })).capitalCharge).toBe(190_000.12);
  });
});

describe("FUT lockout / one-position still match by underlying", () => {
  it("another NIFTY contract open blocks", () => {
    expect(reason(runFut({ open: [openFut({ symbol: "NIFTY26JAN27FUT" })] }))).toBe("position_exists");
  });
});

describe("EQ band reference — only traded (or absent) is valid for equity", () => {
  const eq = {
    config: { kind: "EQ" as const, symbol: "RELIANCE", qty: 10, bandRef: undefined },
    signal: { symbol: "RELIANCE", price: 2500 },
    market: { ltp: 2500 },
    instrument: { underlyingLtp: 2500, chartContractLtp: 2500 },
  };
  for (const bandRef of ["spot", "chart_contract", "index"] as const) {
    it(`EQ with bandRef ${bandRef} → band_ref_invalid (even with the reference LTPs present)`, () => {
      expect(reason(runFut({ ...eq, config: { ...eq.config, bandRef: bandRef as never } }))).toBe("band_ref_invalid");
    });
  }
  it("EQ with bandRef traded or absent places", () => {
    expect(runFut({ ...eq, config: { ...eq.config, bandRef: "traded" } }).type).toBe("PLACE");
    expect(runFut(eq).type).toBe("PLACE");
  });
  it("runs after invalid_exit_config and before the side switches", () => {
    expect(reason(runFut({ ...eq, config: { ...eq.config, bandRef: "spot", exitMode: "points" } }))).toBe(
      "invalid_exit_config",
    );
    expect(reason(runFut({ ...eq, config: { ...eq.config, bandRef: "spot", allowLong: false } }))).toBe(
      "band_ref_invalid",
    );
  });
  it("FUT keeps futures_not_configured for an unknown bandRef", () => {
    expect(reason(runFut({ config: { bandRef: "index" as never } }))).toBe("futures_not_configured");
  });
});
