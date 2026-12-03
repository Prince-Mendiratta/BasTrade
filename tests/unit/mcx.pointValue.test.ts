// MCX M1 — quantity unit and point value through the engine (03 §3.9; 10 §4.1 "The multiplier").
// Written BEFORE the code.
//
// On MCX Angel's `lotsize` is NOT the rupee multiplier (02 §1.4): GOLDM lotsize 100 (grams) at
// ₹10 per ₹1 move per lot; ZINC lotsize 5 (tonnes) at ₹5,000 per ₹1 move per lot. A snapshot
// therefore carries:
//   • qtyUnit   — what the broker quantity counts ("units" = lots × lotSize, as on NFO; or "lots");
//   • pointValue — ₹ of P&L per 1.0 price move per ONE UNIT OF ORDER QUANTITY — NOT per lot (that is
//                  M3a's `pointValuePerLot`): GOLDM 10 / 100 = 0.1; GOLD 100 / 1 = 100; ZINC 5000 / 5 = 1000;
//                  CRUDEOIL 100 / 100 = 1. Using the per-lot value would be a 100× error on GOLDM.
// P&L = Δprice × qty × pointValue; notional = price × qty × pointValue; risk = stop × qty × pointValue.
// An absent pointValue / qtyUnit is 1 / units, and pointValue = 1 must change NOTHING.

import { describe, it, expect } from "bun:test";
import { realizedPnl } from "../../src/engine/side.ts";
import { openRiskOf, sizeFutures, snapshotOf } from "../../src/engine/futures.ts";
import { snapshotOf as contractSnapshotOf, type Contract } from "../../src/broker/instruments.ts";
import type { InstrumentContext, OpenPosition, PositionSide } from "../../src/engine/types.ts";
import { NIFTY_DEC, NOW, futConfig, futSettings, openFut, reason, runFut } from "../helpers/futures.ts";

/** GOLDM: 1 lot = 100 g, quoted per 10 g → ₹10 per ₹1 move per lot. Angel lotsize 100. */
const GOLDM: InstrumentContext = {
  exchange: "MCX",
  token: "578779",
  kind: "FUT",
  underlying: "GOLDM",
  tradingsymbol: "GOLDM05JAN27FUT",
  expiry: "2027-01-05",
  lotSize: 100,
  tickSize: 1,
  qtyUnit: "units",
  pointValue: 0.1,
  marginPerLot: 90_000,
  marginAsOf: NOW.getTime() - 60_000,
};
/** ZINC: 1 lot = 5 t, quoted per kg → ₹5,000 per ₹1 move per lot. Angel lotsize 5. */
const ZINC: InstrumentContext = {
  exchange: "MCX",
  token: "581719",
  kind: "FUT",
  underlying: "ZINC",
  tradingsymbol: "ZINC31DEC26FUT",
  expiry: "2026-12-31",
  lotSize: 5,
  tickSize: 0.05,
  qtyUnit: "units",
  pointValue: 1000,
  marginPerLot: 180_000,
  marginAsOf: NOW.getTime() - 60_000,
};

const SIDES: readonly PositionSide[] = ["LONG", "SHORT"];

describe("MCX M1 — realizedPnl × pointValue", () => {
  it("GOLDM: 1 lot (qty 100) moving ₹100 is ₹1,000 (10 per point per lot), not ₹10,000", () => {
    expect(realizedPnl("LONG", 130_000, 130_100, 100, 0.1)).toBe(1_000);
    expect(realizedPnl("SHORT", 130_000, 130_100, 100, 0.1)).toBe(-1_000);
    expect(realizedPnl("LONG", 130_000, 129_950, 200, 0.1)).toBe(-1_000); // 2 lots, −₹50
    expect(realizedPnl("SHORT", 130_000, 129_950, 200, 0.1)).toBe(1_000);
  });

  it("GOLD: 1 lot (qty 1, lotsize 1 kg quoted per 10 g) moving ₹100 is ₹10,000 (pointValue 100 per unit), not ₹100", () => {
    expect(realizedPnl("LONG", 1_300_000, 1_300_100, 1, 100)).toBe(10_000);
    expect(realizedPnl("SHORT", 1_300_000, 1_300_100, 1, 100)).toBe(-10_000);
  });

  it("the per-LOT value would be wrong: GOLDM with 10 (per lot) books ₹1,00,000 for +₹100 — 100× the truth", () => {
    expect(realizedPnl("LONG", 130_000, 130_100, 100, 10)).toBe(100_000);
    expect(realizedPnl("LONG", 130_000, 130_100, 100, 0.1)).toBe(1_000); // per unit of order quantity: right
  });

  it("ZINC: 1 lot (qty 5) moving ₹1 is ₹5,000 (5,000 per point per lot), not ₹5", () => {
    expect(realizedPnl("LONG", 280, 281, 5, 1000)).toBe(5_000);
    expect(realizedPnl("SHORT", 280, 281, 5, 1000)).toBe(-5_000);
    expect(realizedPnl("LONG", 280, 281, 10, 1000)).toBe(10_000); // 2 lots
  });

  it("a fractional move is booked to the paise (one ZINC tick of ₹0.05 on 1 lot = ₹250)", () => {
    expect(realizedPnl("LONG", 280, 280.05, 5, 1000)).toBe(250);
    expect(realizedPnl("LONG", 280, 281.35, 5, 1000)).toBe(6_750);
    expect(realizedPnl("SHORT", 129_999, 130_000, 100, 0.1)).toBe(-10);
  });

  it("pointValue = 1 (and absent) changes NOTHING: bit-identical to (exit − entry) × qty on a grid", () => {
    const prices = [0.05, 99.95, 2500, 2512.35, 25_700.1, 130_000];
    const qtys = [1, 7, 65, 100, 1800];
    for (const side of SIDES) {
      for (const entry of prices) {
        for (const exit of prices) {
          for (const qty of qtys) {
            const legacy = side === "SHORT" ? (entry - exit) * qty : (exit - entry) * qty;
            expect(Object.is(realizedPnl(side, entry, exit, qty), legacy)).toBe(true);
            expect(Object.is(realizedPnl(side, entry, exit, qty, 1), legacy)).toBe(true);
          }
        }
      }
    }
  });
});

describe("MCX M1 — sizeFutures with qtyUnit and pointValue", () => {
  const mcxConfig = { ...futConfig, symbol: "MCX:GOLDM1!", underlying: "GOLDM", lots: 1 };
  const pct1 = { mode: "pct" as const, sl: 1, target: 2 };

  it("GOLDM 1 lot @ ₹1,30,000: qty 100 units, notional ₹13,00,000, 1% stop = ₹13,000 at risk", () => {
    const s = sizeFutures(mcxConfig, futSettings, GOLDM, 130_000, pct1);
    expect(s).toMatchObject({ lots: 1, lotSize: 100, units: 100, notional: 1_300_000, lotNotional: 1_300_000, riskAtStop: 13_000, capitalCharge: 90_000 });
  });

  it("ZINC 1 lot @ ₹280: qty 5 units, notional ₹14,00,000, 1% stop = ₹14,000 at risk (10's worked example)", () => {
    const s = sizeFutures({ ...mcxConfig, symbol: "MCX:ZINC1!", underlying: "ZINC" }, futSettings, ZINC, 280, pct1);
    expect(s).toMatchObject({ lots: 1, lotSize: 5, units: 5, lotNotional: 1_400_000, riskAtStop: 14_000 });
    expect(s.notional).toBeCloseTo(1_400_000, 6);
  });

  it("points exits are price points (only the ₹ views take the multiplier): GOLDM 200 points = ₹2,000 per lot", () => {
    const s = sizeFutures({ ...mcxConfig, lots: 2 }, futSettings, GOLDM, 130_000, { mode: "points", sl: 200, target: 400 });
    expect(s).toMatchObject({ units: 200, riskAtStop: 4_000 });
  });

  it("qtyUnit 'lots' (quantity counts lots; pointValue per LOT) sizes the same ₹ as 'units'", () => {
    const inLots: InstrumentContext = { ...GOLDM, qtyUnit: "lots", pointValue: 10 };
    const a = sizeFutures({ ...mcxConfig, lots: 3 }, futSettings, inLots, 130_000, pct1);
    const b = sizeFutures({ ...mcxConfig, lots: 3 }, futSettings, GOLDM, 130_000, pct1);
    expect(a.units).toBe(3); // the broker quantity is 3 (lots)
    expect(b.units).toBe(300); // the broker quantity is 300 (grams)
    expect(a.notional).toBe(b.notional);
    expect(a.lotNotional).toBe(b.lotNotional);
    expect(a.riskAtStop).toBe(b.riskAtStop);
    expect(a.capitalCharge).toBe(b.capitalCharge);
  });

  it("pointValue = 1 / qtyUnit 'units' (explicit) is deep-equal to the NFO sizing without them", () => {
    for (const ltp of [25_700, 25_700.1, 19_999.95]) {
      for (const exit of [pct1, { mode: "points" as const, sl: 120, target: 240 }]) {
        for (const product of ["MIS", "NRML"] as const) {
          const cfg = { ...futConfig, product, lots: 3 };
          const plain = sizeFutures(cfg, futSettings, NIFTY_DEC, ltp, exit);
          const explicit = sizeFutures(cfg, futSettings, { ...NIFTY_DEC, qtyUnit: "units", pointValue: 1 }, ltp, exit);
          expect(explicit).toEqual(plain);
        }
      }
    }
  });
});

describe("MCX M1 — open-position risk and the notional cap take the multiplier", () => {
  const openGoldm = (over: Partial<OpenPosition> = {}): OpenPosition => ({
    symbol: "MCX:GOLDM1!",
    qty: 100,
    entryPrice: 130_000,
    slPrice: 128_700,
    targetPrice: 132_600,
    product: "MIS",
    openedAt: NOW,
    side: "LONG",
    underlying: "GOLDM",
    kind: "FUT",
    lotSize: 100,
    capitalCharge: 90_000,
    pointValue: 0.1,
    ...over,
  });

  it("openRiskOf: qty × |entry − stop| × pointValue (₹13,000, not ₹1,30,000); a stored riskAtStop still wins", () => {
    expect(openRiskOf(openGoldm())).toBe(13_000);
    expect(openRiskOf(openGoldm({ riskAtStop: 12_345 }))).toBe(12_345);
    // pointValue absent: exactly as before.
    expect(openRiskOf(openFut({ riskAtStop: undefined }))).toBe(65 * (25_600 - 25_344));
  });

  it("the risk budget counts an open MCX row at its ₹ risk: ₹13,000 fits ₹50,000; ₹1,30,000 would not", () => {
    // A loose leverage cap isolates the budget. NIFTY risk 65 × 257 = 16,705; + 13,000 open = 29,705 ≤ 50,000.
    expect(reason(runFut({ open: [openGoldm()], settings: { futLeverageCap: 100 } }))).toBe("PLACE");
    // ₹25,000 already lost today: 25,000 + 16,705 alone fits, but + the MCX row's 13,000 is 54,705 > 50,000.
    expect(reason(runFut({ open: [], settings: { futLeverageCap: 100 }, day: { realizedPnl: -25_000 } }))).toBe("PLACE");
    expect(reason(runFut({ open: [openGoldm()], settings: { futLeverageCap: 100 }, day: { realizedPnl: -25_000 } }))).toBe("risk_budget");
  });

  it("the notional cap values an open MCX row at qty × entry × pointValue (₹13 lakh, not ₹1.3 crore)", () => {
    // Cap 3 × ₹10L = ₹30L; NIFTY 65 × 25,700 = ₹16.7L + GOLDM ₹13L = ₹29.7L → PLACE.
    expect(reason(runFut({ open: [openGoldm({ riskAtStop: 13_000 })], settings: { futLeverageCap: 3 } }))).toBe("PLACE");
    // At cap 2 (₹20L) the same book is over: notional_cap — the open MCX notional is counted.
    expect(reason(runFut({ open: [openGoldm({ riskAtStop: 13_000 })], settings: { futLeverageCap: 2 } }))).toBe("notional_cap");
  });

  it("pointValue = 1 on an open NFO row changes nothing (same gate verdicts as without it)", () => {
    for (const cap of [1, 1.5, 2, 3]) {
      for (const risk of [undefined, 16_640]) {
        const a = runFut({ open: [openFut({ riskAtStop: risk })], settings: { futLeverageCap: cap } });
        const b = runFut({ open: [openFut({ riskAtStop: risk, pointValue: 1 })], settings: { futLeverageCap: cap } });
        expect(b).toEqual(a);
      }
    }
  });
});

describe("MCX M1 — FAIL-SAFE: an unknown point value refuses every ₹ computation (never defaults to 1)", () => {
  const unknownMcx: InstrumentContext = { ...GOLDM, qtyUnit: undefined, pointValue: undefined } as InstrumentContext;
  delete (unknownMcx as { qtyUnit?: unknown }).qtyUnit;
  delete (unknownMcx as { pointValue?: unknown }).pointValue;

  it("sizeFutures: an MCX contract with no point value sizes NOTHING (every ₹ figure NaN), so the first gate refuses", () => {
    const s = sizeFutures({ ...futConfig, symbol: "MCX:GOLDM1!", underlying: "GOLDM", lots: 1 }, futSettings, unknownMcx, 130_000, { mode: "pct", sl: 1, target: 2 });
    for (const v of [s.units, s.notional, s.lotNotional, s.riskAtStop, s.capitalCharge]) expect(Number.isNaN(v)).toBe(true);
    // A contract marked unusable (pointValue null) the same — even on NFO: decide() SKIPs margin_unavailable.
    expect(reason(runFut({ instrument: { pointValue: null } }))).toBe("margin_unavailable");
    expect(reason(runFut({ instrument: { qtyUnit: null } }))).toBe("margin_unavailable");
  });

  it("an open position whose point value is unknown: its risk is unknown (risk_budget) and its notional too (notional_cap)", () => {
    const unknownOpen = (over: Partial<OpenPosition> = {}): OpenPosition => ({ ...openFut(), symbol: "MCX:GOLDM1!", underlying: "GOLDM", qty: 100, entryPrice: 130_000, slPrice: 128_700, pointValue: null, ...over });
    expect(openRiskOf(unknownOpen({ riskAtStop: undefined }))).toBeNull();
    expect(openRiskOf(unknownOpen({ riskAtStop: 13_000 }))).toBeNull(); // a stored ₹ figure is not trusted either
    expect(reason(runFut({ open: [unknownOpen()], settings: { futLeverageCap: 1000 } }))).toBe("notional_cap");
    expect(reason(runFut({ open: [unknownOpen()], settings: { futLeverageCap: 1000, riskBudgetMode: "off" } }))).toBe("notional_cap");
  });
});

describe("MCX M1 — the snapshot carries qtyUnit / pointValue end to end", () => {
  it("a resolved Contract → its snapshot passes pointValue PER QTY UNIT through unchanged (GOLDM 0.1, GOLD 100, ZINC 1000, CRUDEOIL 1)", () => {
    const c = (underlying: string, lotSize: number, pointValue: number): Contract => ({
      tradingsymbol: `${underlying}05JAN27FUT`, symboltoken: "1", tickSize: 1, exchange: "MCX", kind: "FUT", underlying, expiry: "2027-01-05", lotSize, qtyUnit: "units", pointValue,
    });
    expect(contractSnapshotOf(c("GOLDM", 100, 0.1)).pointValue).toBe(0.1);
    expect(contractSnapshotOf(c("GOLD", 1, 100)).pointValue).toBe(100);
    expect(contractSnapshotOf(c("ZINC", 5, 1000)).pointValue).toBe(1000);
    expect(contractSnapshotOf(c("CRUDEOIL", 100, 1)).pointValue).toBe(1);
    expect(contractSnapshotOf(c("GOLDM", 100, 0.1)).qtyUnit).toBe("units");
    // An NFO contract has neither: its snapshot is unchanged.
    const nfo = contractSnapshotOf({ tradingsymbol: "NIFTY29DEC26FUT", symboltoken: "58875", tickSize: 0.1, exchange: "NFO", kind: "FUT", underlying: "NIFTY", expiry: "2026-12-29", lotSize: 65 });
    expect("pointValue" in nfo || "qtyUnit" in nfo).toBe(false);
  });

  it("snapshotOf copies them when present and adds nothing when absent (NFO snapshots unchanged)", () => {
    const s = snapshotOf(GOLDM);
    expect(s).toEqual({
      exchange: "MCX", token: "578779", kind: "FUT", underlying: "GOLDM", tradingsymbol: "GOLDM05JAN27FUT",
      expiry: "2027-01-05", lotSize: 100, tickSize: 1, qtyUnit: "units", pointValue: 0.1,
    });
    const n = snapshotOf(NIFTY_DEC);
    expect("qtyUnit" in n).toBe(false);
    expect("pointValue" in n).toBe(false);
  });

  it("decide(): an NFO contract with pointValue 1 / qtyUnit units decides exactly as without them", () => {
    const opens = [[], [openFut()], [openFut({ riskAtStop: undefined, capitalCharge: 100_000 })]];
    for (const open of opens) {
      for (const action of ["BUY", "SELL"] as const) {
        for (const ltp of [25_700, 25_640.5]) {
          const plain = runFut({ open, signal: { action }, market: { ltp } });
          const explicit = runFut({ open, signal: { action }, market: { ltp }, instrument: { qtyUnit: "units", pointValue: 1 } });
          expect(explicit.type).toBe(plain.type);
          if (plain.type === "PLACE" && explicit.type === "PLACE") {
            const { instrument: pi, ...pRest } = plain.order;
            const { instrument: ei, ...eRest } = explicit.order;
            expect(eRest).toEqual(pRest); // qty, lots, capitalCharge, riskAtStop, exit, mode … identical
            expect(ei).toEqual({ ...pi!, qtyUnit: "units", pointValue: 1 });
          } else {
            expect(explicit).toEqual(plain);
          }
        }
      }
    }
  });
});
