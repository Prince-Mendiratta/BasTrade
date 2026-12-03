// Wave 2 F2 — kind-aware gates for index futures (pure engine).
// Written BEFORE implementation (TDD: red → green).
//
// FUT gauntlet (EQ is unchanged — see decide.futures.golden.test.ts):
//    1 bad_secret · 2 bad_action · 4 symbol_not_allowed ·
//   4c futures_not_configured · 4d invalid_exit_config · 4e contract_unresolved ·
//   4a short_requires_mis (EQ only) · 4b side_not_allowed · 5 stopped_out_today (by underlying) ·
//    6 capital_not_confirmed · 7 kill_switch_off · 8 outside_hours (FUT: ends at the earlier of
//      tradingEnd and futLastEntry) · 8a expiry_cutoff · 9 position_exists (by underlying) ·
//   10 max_positions · 11 daily_loss_halt · 12 band (band_ref_unavailable, outside_price_band) ·
//   13 FUT leverage gates (decide.futures.leverage.test.ts)

import { describe, it, expect } from "bun:test";
import type { Decision, EngineSettings, SymbolConfig } from "../../src/engine/types.ts";
import {
  NIFTY_DEC_SNAPSHOT,
  futSettings,
  ist,
  openEq,
  openFut,
  reason,
  runFut,
} from "./../helpers/futures.ts";

function placed(d: Decision) {
  if (d.type !== "PLACE") throw new Error(`expected PLACE, got ${d.type === "SKIP" ? `SKIP ${d.reason}` : d.type}`);
  return d.order;
}

describe("FUT happy path", () => {
  it("PLACEs 1 lot of NIFTY (65 units) with the contract snapshot and the exit spec", () => {
    expect(runFut()).toStrictEqual({
      type: "PLACE",
      order: {
        symbol: "NIFTY1!",
        side: "BUY",
        qty: 65,
        product: "MIS",
        slPct: 1,
        targetPct: 2,
        strategyId: null,
        mode: "live",
        instrument: NIFTY_DEC_SNAPSHOT,
        lots: 1,
        lotSize: 65,
        capitalCharge: 190_000,
        riskAtStop: 16_705,
        exit: { mode: "pct", sl: 1, target: 2 },
      },
    });
  });

  it("qty = lots × lotSize; symbolConfig.qty is ignored for FUT", () => {
    // 3 lots: margin 5.7L, notional 50.1L, ₹50,115 at the stop — the limits are raised to fit.
    const o = placed(
      runFut({
        config: { lots: 3, qty: 999 },
        settings: { futMarginBudget: 600_000, maxRiskPerTrade: 60_000, maxDailyLoss: 60_000, futLeverageCap: 6 },
      }),
    );
    expect(o.qty).toBe(195);
    expect(o.lots).toBe(3);
  });

  it("the instrument on the intent is the ContractSnapshot only (no market fields)", () => {
    const o = placed(runFut());
    expect(o.instrument).toStrictEqual(NIFTY_DEC_SNAPSHOT);
    expect(Object.keys(o.instrument!)).not.toContain("marginPerLot");
    expect(Object.keys(o.instrument!)).not.toContain("underlyingLtp");
  });

  it("points mode carries the points on the exit spec", () => {
    const o = placed(runFut({ config: { exitMode: "points", slPoints: 60, targetPoints: 120 } }));
    expect(o.exit).toStrictEqual({ mode: "points", sl: 60, target: 120 });
  });

  it("NRML (carry-forward) places with the product NRML", () => {
    expect(placed(runFut({ config: { product: "NRML" } })).product).toBe("NRML");
  });

  it("paper mode is stamped exactly as for equity", () => {
    expect(placed(runFut({ settings: { globalPaperMode: true } })).mode).toBe("paper");
  });
});

describe("futures_not_configured — futures are OFF until every required setting is set", () => {
  const required: Array<keyof EngineSettings> = [
    "futLeverageCap",
    "maxRiskPerTrade",
    "futMarginBudget",
    "futLastEntry",
    "futExpiryCutoff",
  ];
  for (const key of required) {
    it(`missing ${String(key)}`, () => {
      expect(reason(runFut({ settings: { [key]: undefined } }))).toBe("futures_not_configured");
    });
  }

  it("a default Settings object (no futures fields at all) skips", () => {
    const bare: Partial<EngineSettings> = {};
    for (const k of Object.keys(futSettings) as Array<keyof EngineSettings>) {
      if (k.startsWith("fut") || k === "maxRiskPerTrade" || k === "riskBudgetMode") (bare as Record<string, undefined>)[k] = undefined;
    }
    expect(reason(runFut({ settings: bare }))).toBe("futures_not_configured");
  });

  const invalid: Array<[string, Partial<EngineSettings>]> = [
    ["zero leverage cap", { futLeverageCap: 0 }],
    ["NaN leverage cap", { futLeverageCap: NaN }],
    ["zero max risk per trade", { maxRiskPerTrade: 0 }],
    ["negative margin budget", { futMarginBudget: -1 }],
    ["malformed last entry", { futLastEntry: "3pm" }],
    ["out-of-range last entry", { futLastEntry: "25:00" }],
    ["malformed expiry cut-off", { futExpiryCutoff: "" }],
    ["unknown risk budget mode", { riskBudgetMode: "weekly" as never }],
    ["risk budget on (default) but no daily loss limit", { riskBudgetMode: undefined, maxDailyLoss: 0 }],
    ["negative margin max age", { futMarginMaxAgeS: -5 }],
  ];
  for (const [name, settings] of invalid) {
    it(name, () => {
      expect(reason(runFut({ settings }))).toBe("futures_not_configured");
    });
  }

  it("risk budget off does not need a daily loss limit", () => {
    expect(runFut({ settings: { riskBudgetMode: "off", maxDailyLoss: 0 } }).type).toBe("PLACE");
  });

  describe("NRML (carry-forward) also needs the carry buffer and the overnight gap allowance", () => {
    for (const key of ["futCarryMarginBufferPct", "futOvernightGapPct"] as const) {
      it(`missing ${key}`, () => {
        expect(reason(runFut({ config: { product: "NRML" }, settings: { [key]: undefined } }))).toBe(
          "futures_not_configured",
        );
      });
      it(`negative ${key}`, () => {
        expect(reason(runFut({ config: { product: "NRML" }, settings: { [key]: -1 } }))).toBe(
          "futures_not_configured",
        );
      });
      it(`MIS does not need ${key}`, () => {
        expect(runFut({ settings: { [key]: undefined } }).type).toBe("PLACE");
      });
    }
  });

  const badSymbol: Array<[string, Partial<SymbolConfig>]> = [
    ["no lots", { lots: undefined }],
    ["zero lots", { lots: 0 }],
    ["fractional lots", { lots: 1.5 }],
    ["negative lots", { lots: -1 }],
    ["CNC is not a futures product", { product: "CNC" }],
    ["no band reference (the signal chart is undecided)", { bandRef: undefined }],
    ["unknown band reference", { bandRef: "index" as never }],
  ];
  for (const [name, config] of badSymbol) {
    it(name, () => {
      expect(reason(runFut({ config }))).toBe("futures_not_configured");
    });
  }

  it("is checked AFTER the symbol gate", () => {
    expect(reason(runFut({ config: { enabled: false, lots: 0 } }))).toBe("symbol_not_allowed");
  });
});

describe("invalid_exit_config", () => {
  const cases: Array<[string, Partial<SymbolConfig>]> = [
    ["pct with a zero stop", { slPct: 0 }],
    ["pct with a NaN target", { targetPct: NaN }],
    ["points with no stop points", { exitMode: "points", targetPoints: 120 }],
    ["points with no target points", { exitMode: "points", slPoints: 60 }],
    ["points with a negative stop", { exitMode: "points", slPoints: -60, targetPoints: 120 }],
    ["unknown exit mode", { exitMode: "atr" as never }],
  ];
  for (const [name, config] of cases) {
    it(name, () => {
      expect(reason(runFut({ config }))).toBe("invalid_exit_config");
    });
  }

  it("runs after futures_not_configured", () => {
    expect(reason(runFut({ config: { slPct: 0, lots: 0 } }))).toBe("futures_not_configured");
  });

  it("an EQ symbol in points mode is refused until the order manager reads the exit spec", () => {
    const d = runFut({
      config: { kind: "EQ", symbol: "RELIANCE", exitMode: "points", slPoints: 10, targetPoints: 20, bandRef: undefined },
      signal: { symbol: "RELIANCE", price: 2500 },
      market: { ltp: 2500 },
    });
    expect(reason(d)).toBe("invalid_exit_config");
  });
});

describe("contract_unresolved — fail closed on a missing or invalid snapshot", () => {
  const cases: Array<[string, Parameters<typeof runFut>[0]]> = [
    ["no instrument", { instrument: null }],
    ["zero lot size", { instrument: { lotSize: 0 } }],
    ["fractional lot size", { instrument: { lotSize: 32.5 } }],
    ["zero tick", { instrument: { tickSize: 0 } }],
    ["NaN tick", { instrument: { tickSize: NaN } }],
    ["the snapshot is an equity contract", { instrument: { kind: "EQ" } }],
    ["the snapshot is on a different underlying", { instrument: { underlying: "BANKNIFTY" } }],
    ["not an NFO contract", { instrument: { exchange: "NSE" } }],
    ["no expiry", { instrument: { expiry: undefined } }],
    ["malformed expiry", { instrument: { expiry: "29-12-2026" } }],
    ["an already-expired contract", { instrument: { expiry: "2026-11-24" } }],
    ["no token", { instrument: { token: "" } }],
  ];
  for (const [name, over] of cases) {
    it(name, () => {
      expect(reason(runFut(over))).toBe("contract_unresolved");
    });
  }

  it("runs after invalid_exit_config and before the side switches", () => {
    expect(reason(runFut({ instrument: null, config: { slPct: 0 } }))).toBe("invalid_exit_config");
    expect(reason(runFut({ instrument: null, config: { allowShort: false }, signal: { action: "SELL" } }))).toBe(
      "contract_unresolved",
    );
  });

  it("the underlying defaults to the symbol when the config leaves it out", () => {
    const d = runFut({ config: { symbol: "NIFTY", underlying: undefined }, signal: { symbol: "NIFTY" } });
    expect(d.type).toBe("PLACE");
  });
});

describe("shorts: the MIS-only rule is EQ only", () => {
  it("a FUT short PLACEs under MIS", () => {
    const o = placed(runFut({ signal: { action: "SELL" } }));
    expect(o.side).toBe("SELL");
    expect(o.qty).toBe(65);
  });

  it("a FUT short PLACEs under NRML (carry-forward)", () => {
    expect(placed(runFut({ signal: { action: "SELL" }, config: { product: "NRML" } })).side).toBe("SELL");
  });

  it("a FUT short still needs allowShort (absent = off)", () => {
    expect(reason(runFut({ signal: { action: "SELL" }, config: { allowShort: undefined } }))).toBe("side_not_allowed");
  });

  it("a FUT long still honours allowLong=false", () => {
    expect(reason(runFut({ config: { allowLong: false } }))).toBe("side_not_allowed");
  });
});

describe("lockout and one position, matched by UNDERLYING", () => {
  it("a stop-out recorded against the underlying locks the alert symbol", () => {
    // F4 review low 3 — the underlying's lockout key is namespaced: "FUT:NIFTY".
    expect(reason(runFut({ day: { stoppedOutToday: ["FUT:NIFTY"] } }))).toBe("stopped_out_today");
  });

  it("a stop-out recorded against the alert symbol also locks (either key)", () => {
    expect(reason(runFut({ day: { stoppedOutToday: ["NIFTY1!"] } }))).toBe("stopped_out_today");
  });

  it("another underlying's stop-out does not lock", () => {
    expect(runFut({ day: { stoppedOutToday: ["FUT:BANKNIFTY"] } }).type).toBe("PLACE");
  });

  it("an open position on the same underlying (another contract / symbol) blocks", () => {
    const other = openFut({ symbol: "NIFTY29DEC26FUT" });
    expect(reason(runFut({ open: [other] }))).toBe("position_exists");
  });

  it("an open position under the same alert symbol blocks, either side", () => {
    expect(reason(runFut({ open: [openFut({ side: "SHORT" })] }))).toBe("position_exists");
  });

  it("an open equity position does not block a future", () => {
    expect(runFut({ open: [openEq("RELIANCE", { capitalCharge: 25_000, riskAtStop: 250 })] }).type).toBe("PLACE");
  });

  it("the global max-open cap is SHARED with equity", () => {
    const eq = (s: string) => openEq(s, { riskAtStop: 250 });
    expect(reason(runFut({ settings: { maxOpenPositions: 2 }, open: [eq("TCS"), eq("INFY")] }))).toBe("max_positions");
  });
});

describe("hours: FUT last entry and the expiry-day cut-off", () => {
  it("a FUT entry after futLastEntry is outside hours (equity would still trade)", () => {
    expect(reason(runFut({ market: { now: ist("15:01") } }))).toBe("outside_hours");
  });

  it("futLastEntry is inclusive", () => {
    // The margin figure must be fresh at 15:00 too (the base fixture fetched it at 09:59).
    const d = runFut({ market: { now: ist("15:00") }, instrument: { marginAsOf: ist("14:59").getTime() } });
    expect(d.type).toBe("PLACE");
  });

  it("the FUT window never extends past tradingEnd", () => {
    expect(reason(runFut({ settings: { futLastEntry: "15:25" }, market: { now: ist("15:16") } }))).toBe(
      "outside_hours",
    );
  });

  it("tradingStart still applies", () => {
    expect(reason(runFut({ market: { now: ist("09:14") } }))).toBe("outside_hours");
  });

  it("expiry day, past the cut-off → expiry_cutoff", () => {
    const d = runFut({
      instrument: { expiry: "2026-12-29" },
      market: { now: ist("14:31", "2026-12-29") },
      day: { date: "2026-12-29" },
    });
    expect(reason(d)).toBe("expiry_cutoff");
  });

  it("expiry day, at the cut-off (inclusive) → PLACE", () => {
    const d = runFut({
      instrument: { expiry: "2026-12-29", marginAsOf: ist("14:29", "2026-12-29").getTime() },
      market: { now: ist("14:30", "2026-12-29") },
    });
    expect(d.type).toBe("PLACE");
  });

  it("the day before expiry, late → PLACE (the cut-off is expiry-day only)", () => {
    const d = runFut({
      instrument: { expiry: "2026-12-29", marginAsOf: ist("14:50", "2026-12-28").getTime() },
      market: { now: ist("14:55", "2026-12-28") },
    });
    expect(d.type).toBe("PLACE");
  });

  it("the expiry day is taken in IST, not UTC", () => {
    // 29 Dec 00:30 IST is still 28 Dec in UTC; 14:31 IST on the 29th is the cut-off case. Here:
    // 28 Dec 23:59 IST (well outside hours anyway) must not be treated as expiry day.
    const d = runFut({
      instrument: { expiry: "2026-12-29" },
      settings: { tradingEnd: "23:59", futLastEntry: "23:59", futExpiryCutoff: "00:00" },
      market: { now: ist("23:59", "2026-12-28") },
    });
    expect(reason(d)).not.toBe("expiry_cutoff");
  });

  it("outside_hours wins over expiry_cutoff", () => {
    const d = runFut({ market: { now: ist("15:05", "2026-12-29") } });
    expect(reason(d)).toBe("outside_hours");
  });
});

describe("band guard against bandRef", () => {
  it("traded: compares the alert price with the traded contract's LTP", () => {
    expect(runFut({ market: { ltp: 25_957 } }).type).toBe("PLACE"); // +1% edge
    expect(reason(runFut({ market: { ltp: 25_958 } }))).toBe("outside_price_band");
  });

  it("spot: compares with the underlying index LTP", () => {
    // Alert from the spot chart at 25,600; traded contract trades at a 100-point premium.
    const d = runFut({
      config: { bandRef: "spot" },
      signal: { price: 25_600 },
      instrument: { underlyingLtp: 25_610 },
      market: { ltp: 25_710 },
    });
    expect(d.type).toBe("PLACE");
    const far = runFut({ config: { bandRef: "spot" }, signal: { price: 25_600 }, instrument: { underlyingLtp: 25_900 } });
    expect(reason(far)).toBe("outside_price_band");
  });

  it("chart_contract: compares with the LTP of the contract the chart shows", () => {
    const d = runFut({
      config: { bandRef: "chart_contract" },
      signal: { price: 25_690 },
      instrument: { chartContractLtp: 25_695 },
      market: { ltp: 25_800 },
    });
    expect(d.type).toBe("PLACE");
    const far = runFut({ config: { bandRef: "chart_contract" }, instrument: { chartContractLtp: 26_000 } });
    expect(reason(far)).toBe("outside_price_band");
  });

  it("spot with no underlying LTP → band_ref_unavailable (fail closed)", () => {
    expect(reason(runFut({ config: { bandRef: "spot" }, instrument: { underlyingLtp: undefined } }))).toBe(
      "band_ref_unavailable",
    );
    expect(reason(runFut({ config: { bandRef: "spot" }, instrument: { underlyingLtp: NaN } }))).toBe(
      "band_ref_unavailable",
    );
  });

  it("chart_contract with no chart LTP → band_ref_unavailable (fail closed)", () => {
    expect(
      reason(runFut({ config: { bandRef: "chart_contract" }, instrument: { chartContractLtp: undefined } })),
    ).toBe("band_ref_unavailable");
  });

  it("the traded LTP must still be valid even when the band uses another reference (it sizes the trade)", () => {
    expect(reason(runFut({ config: { bandRef: "spot" }, signal: { price: 25_600 }, market: { ltp: NaN } }))).toBe(
      "outside_price_band",
    );
    expect(reason(runFut({ market: { ltp: 0 }, signal: { price: 0 } }))).toBe("outside_price_band");
  });

  it("runs after daily_loss_halt", () => {
    expect(reason(runFut({ day: { halted: true }, instrument: { underlyingLtp: undefined }, config: { bandRef: "spot" } }))).toBe(
      "daily_loss_halt",
    );
  });
});

describe("FUT precedence across the existing gates is unchanged", () => {
  it("bad_secret first", () => {
    expect(reason(runFut({ signal: { secret: "x" }, instrument: null, settings: { futLeverageCap: undefined } }))).toBe("bad_secret");
  });
  it("capital_not_confirmed / kill switch before hours", () => {
    expect(reason(runFut({ day: { capitalConfirmed: false }, market: { now: ist("15:30") } }))).toBe("capital_not_confirmed");
    expect(reason(runFut({ settings: { killSwitch: false }, market: { now: ist("15:30") } }))).toBe("kill_switch_off");
  });
});
