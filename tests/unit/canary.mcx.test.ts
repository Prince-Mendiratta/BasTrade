// MCX M0 — the MCX canary's pure parts: contract choice (MCX, never NCO), prices (far LIMIT,
// far SL-L, off-tick, out-of-band), the MCX window and session, quantity guards, and the
// margin-probe verdict that settles whether Angel's MCX `quantity` is in UNITS or LOTS.
//
// Numbers follow docs/research/2026-12-03-mcx/02 §1.3: CRUDEOILM lotsize 10, tick 100 paise (₹1),
// point value ₹10 per ₹1 move per lot, freeze_qty 10000; LTP ≈ 7961 → one lot ≈ ₹79,610 notional.

import { describe, it, expect } from "bun:test";
import { CanaryRefused, assertCanaryQty, checkLiveGuards, makeCanaryTag, REGISTERED_STATIC_IP } from "../../src/canary/canary.ts";
import {
  MCX_POINT_VALUE,
  PLAUSIBLE_LOT_MARGIN,
  belowBandPrice,
  combineVerdicts,
  extractMcxFuturesRows,
  isBullion,
  isMcxCanaryWindow,
  judgePreflightMargin,
  judgeQtyUnit,
  mcxLimitPrice,
  mcxModifyPrice,
  mcxQtyFor,
  mcxSession,
  mcxStopLossPrices,
  offTickPrice,
  pickMcxFutures,
  type MarginPoint,
} from "../../src/canary/mcx.ts";
import type { ScripMasterRow } from "../../src/broker/instruments.ts";

const IST = (local: string): Date => new Date(`${local}+05:30`);

const ROWS: (ScripMasterRow & Record<string, string>)[] = [
  // NCO (NSE commodity) shares the name and expires EARLIER — it must never be picked.
  { token: "121745", symbol: "CRUDEOILM17DECFUT", name: "CRUDEOILM", exch_seg: "NCO", tick_size: "100.000000", instrumenttype: "FUTENR", expiry: "17DEC2026", lotsize: "1", strike: "-1.000000" },
  // An MCX option on the same root, expiring earlier — not a future.
  { token: "600001", symbol: "CRUDEOILM16DEC267900CE", name: "CRUDEOILM", exch_seg: "MCX", tick_size: "10.000000", instrumenttype: "OPTFUT", expiry: "16DEC2026", lotsize: "10", strike: "790000.000000" },
  { token: "580378", symbol: "CRUDEOILM19JAN27FUT", name: "CRUDEOILM", exch_seg: "MCX", tick_size: "100.000000", instrumenttype: "FUTCOM", expiry: "19JAN2027", lotsize: "10", strike: "0.000000", freeze_qty: "10000" },
  { token: "576265", symbol: "CRUDEOILM18DEC26FUT", name: "CRUDEOILM", exch_seg: "MCX", tick_size: "100.000000", instrumenttype: "FUTCOM", expiry: "18DEC2026", lotsize: "10", strike: "0.000000", freeze_qty: "10000" },
  { token: "576264", symbol: "CRUDEOIL18DEC26FUT", name: "CRUDEOIL", exch_seg: "MCX", tick_size: "100.000000", instrumenttype: "FUTCOM", expiry: "18DEC2026", lotsize: "100", strike: "0.000000", freeze_qty: "10000" },
  { token: "58875", symbol: "NIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "65", strike: "-1.000000" },
];

describe("extractMcxFuturesRows / pickMcxFutures — MCX futures only, never NCO", () => {
  it("keeps only exch_seg MCX FUTCOM/FUTIDX rows for the asked underlyings", () => {
    const rows = extractMcxFuturesRows(ROWS, ["CRUDEOILM"]);
    expect(rows.map((r) => r.token).sort()).toEqual(["576265", "580378"]);
  });

  it("picks the nearest unexpired MCX contract, with ₹ tick, lot and freeze qty", () => {
    const [c] = pickMcxFutures(ROWS, { underlying: "CRUDEOILM", today: "2026-11-30" });
    expect(c).toEqual({
      exchange: "MCX",
      exchangeType: 5,
      token: "576265",
      tradingsymbol: "CRUDEOILM18DEC26FUT",
      underlying: "CRUDEOILM",
      expiry: "2026-12-18",
      lotSize: 10,
      tickSize: 1,
      freezeQty: 10000,
      instrumentType: "FUTCOM",
    });
  });

  it("a contract still trades on its expiry day; minDaysToExpiry rolls to the next one", () => {
    expect(pickMcxFutures(ROWS, { underlying: "CRUDEOILM", today: "2026-12-18" })[0]?.token).toBe("576265");
    expect(pickMcxFutures(ROWS, { underlying: "CRUDEOILM", today: "2026-12-17", minDaysToExpiry: 2 })[0]?.token).toBe("580378");
    expect(pickMcxFutures(ROWS, { underlying: "CRUDEOILM", today: "2027-01-20" })).toEqual([]);
  });

  it("an unknown underlying finds nothing (no fuzzy match)", () => {
    expect(pickMcxFutures(ROWS, { underlying: "CRUDE", today: "2026-11-30" })).toEqual([]);
  });

  it("bullion (physically settled, tender trap) is recognised", () => {
    for (const u of ["GOLD", "GOLDM", "GOLDPETAL", "SILVER", "SILVERM", "SILVERMIC"]) expect(isBullion(u)).toBe(true);
    for (const u of ["CRUDEOILM", "CRUDEOIL", "NATGASMINI", "NATURALGAS", "COPPER"]) expect(isBullion(u)).toBe(false);
  });

  it("knows the point value of the liquid contracts (₹ per ₹1 move per lot; NOT lotsize)", () => {
    expect(MCX_POINT_VALUE.CRUDEOILM).toBe(10);
    expect(MCX_POINT_VALUE.CRUDEOIL).toBe(100);
    expect(MCX_POINT_VALUE.GOLD).toBe(100);
    expect(MCX_POINT_VALUE.GOLDM).toBe(10);
    expect(MCX_POINT_VALUE.ZINC).toBe(5000);
  });
});

describe("isMcxCanaryWindow (Mon–Fri, 09:15–22:30 IST) and mcxSession", () => {
  it("opens at 09:15 and closes after 22:30 on a weekday (clear of every Angel square-off)", () => {
    expect(isMcxCanaryWindow(IST("2026-11-30T09:14:59"))).toBe(false);
    expect(isMcxCanaryWindow(IST("2026-11-30T09:15:00"))).toBe(true);
    expect(isMcxCanaryWindow(IST("2026-11-30T20:30:00"))).toBe(true);
    expect(isMcxCanaryWindow(IST("2026-11-30T22:30:00"))).toBe(true);
    expect(isMcxCanaryWindow(IST("2026-11-30T22:30:01"))).toBe(false);
    expect(isMcxCanaryWindow(IST("2026-11-30T23:10:00"))).toBe(false);
  });
  it("is closed at weekends", () => {
    expect(isMcxCanaryWindow(IST("2026-11-28T11:00:00"))).toBe(false);
    expect(isMcxCanaryWindow(IST("2026-11-29T20:30:00"))).toBe(false);
  });
  it("day before 17:00 IST, evening from 17:00", () => {
    expect(mcxSession(IST("2026-11-30T16:59:59"))).toBe("day");
    expect(mcxSession(IST("2026-11-30T17:00:00"))).toBe("evening");
    expect(mcxSession(IST("2026-11-30T20:30:00"))).toBe("evening");
  });
});

describe("checkLiveGuards picks the window by mode", () => {
  const base = { confirmLive: true, publicIp: async () => REGISTERED_STATIC_IP };
  it("mcx at 20:30 IST passes; equity at 20:30 is refused", async () => {
    await checkLiveGuards({ ...base, mode: "mcx", now: () => IST("2026-11-30T20:30:00") });
    const e = await checkLiveGuards({ ...base, mode: "equity", now: () => IST("2026-11-30T20:30:00") }).catch((x) => x);
    expect((e as CanaryRefused).code).toBe("outside_window");
  });
  it("mcx at 23:00 IST is refused, and the message names the MCX window", async () => {
    const e = await checkLiveGuards({ ...base, mode: "mcx", now: () => IST("2026-11-30T23:00:00") }).catch((x) => x);
    expect((e as CanaryRefused).code).toBe("outside_window");
    expect((e as CanaryRefused).message).toMatch(/MCX/);
    expect((e as CanaryRefused).message).toMatch(/22:30/);
  });
});

describe("mcxLimitPrice — a far BUY LIMIT inside the band (DPR)", () => {
  it("2.5% below LTP by default, rounded DOWN to the ₹1 tick", () => {
    expect(mcxLimitPrice({ ltp: 7961, tick: 1, lowerCircuit: 7584 })).toBe(7761);
  });
  it("never below the band: clamps to one tick above the lower circuit if still ≥ 1% below LTP", () => {
    expect(mcxLimitPrice({ ltp: 7961, tick: 1, lowerCircuit: 7800 })).toBe(7801);
  });
  it("refuses when the band leaves less than 1% below LTP (fill risk)", () => {
    const e = (() => {
      try {
        mcxLimitPrice({ ltp: 7961, tick: 1, lowerCircuit: 7900 });
      } catch (x) {
        return x;
      }
    })();
    expect(e).toBeInstanceOf(CanaryRefused);
    expect((e as CanaryRefused).code).toBe("fill_risk");
  });
  it("refuses an unknown band, and offsets outside 1.0–3.5%", () => {
    const code = (f: () => unknown): string => {
      try {
        f();
        return "none";
      } catch (x) {
        return (x as CanaryRefused).code;
      }
    };
    expect(code(() => mcxLimitPrice({ ltp: 7961, tick: 1, lowerCircuit: null }))).toBe("band_unknown");
    expect(code(() => mcxLimitPrice({ ltp: 7961, tick: 1, lowerCircuit: 7584, offsetPct: 0.5 }))).toBe("fill_risk");
    expect(code(() => mcxLimitPrice({ ltp: 7961, tick: 1, lowerCircuit: 7584, offsetPct: 5 }))).toBe("outside_dpr");
  });
  it("modify: lower, from the fresh LTP (3% default), inside the band, or null", () => {
    expect(mcxModifyPrice({ ltp: 7961, tick: 1, lowerCircuit: 7584, placed: 7761 })).toBe(7722);
    // The market fell: the fresh 3% price is not below the working price after the band clamp.
    expect(mcxModifyPrice({ ltp: 7900, tick: 1, lowerCircuit: 7760, placed: 7761 })).toBeNull();
  });
});

describe("mcxStopLossPrices — a BUY SL-L far ABOVE the market (cannot trigger)", () => {
  it("trigger 2.5% above LTP rounded UP; limit a small gap above; both inside the upper band", () => {
    // 7961 × 1.025 = 8160.025 → up → 8161; gap max(₹1, 0.1% of 7961 → 8) → 8169.
    expect(mcxStopLossPrices({ ltp: 7961, tick: 1, upperCircuit: 8216 })).toEqual({ trigger: 8161, limit: 8169 });
  });
  it("clamps under the upper circuit when the band is close, if the trigger stays ≥ 1% above LTP", () => {
    expect(mcxStopLossPrices({ ltp: 7961, tick: 1, upperCircuit: 8100 })).toEqual({ trigger: 8091, limit: 8099 });
  });
  it("refuses when the upper band leaves less than 1% headroom, or the band is unknown", () => {
    expect(() => mcxStopLossPrices({ ltp: 7961, tick: 1, upperCircuit: 8040 })).toThrow(CanaryRefused);
    expect(() => mcxStopLossPrices({ ltp: 7961, tick: 1, upperCircuit: null })).toThrow(CanaryRefused);
  });
});

describe("off-tick and out-of-band probe prices", () => {
  it("offTickPrice is exactly half a tick off", () => {
    expect(offTickPrice(7761, 1)).toBe(7761.5);
    expect(offTickPrice(320.5, 0.1)).toBe(320.55);
  });
  it("belowBandPrice is BELOW the lower circuit (a BUY there is never marketable)", () => {
    const p = belowBandPrice({ lowerCircuit: 7584, tick: 1 });
    expect(p).toBe(7508);
    expect(p).toBeLessThan(7584);
    expect(belowBandPrice({ lowerCircuit: 1.05, tick: 0.05 })).toBe(1);
  });
});

describe("assertCanaryQty / mcxQtyFor — exactly one lot in the unit the probe settled", () => {
  it("units → qty = lotsize; lots → qty = 1", () => {
    expect(mcxQtyFor("units", 10)).toBe(10);
    expect(mcxQtyFor("lots", 10)).toBe(1);
    assertCanaryQty({ mode: "mcx", qty: 10, lotSize: 10, qtyUnit: "units" });
    assertCanaryQty({ mode: "mcx", qty: 1, lotSize: 10, qtyUnit: "lots" });
  });
  it("refuses anything else, a missing unit, an implausible lot, or a qty over freeze_qty", () => {
    const code = (a: Parameters<typeof assertCanaryQty>[0]): string => {
      try {
        assertCanaryQty(a);
        return "none";
      } catch (x) {
        return (x as CanaryRefused).code;
      }
    };
    expect(code({ mode: "mcx", qty: 10, lotSize: 10, qtyUnit: "lots" })).toBe("qty_cap");
    expect(code({ mode: "mcx", qty: 20, lotSize: 10, qtyUnit: "units" })).toBe("qty_cap");
    expect(code({ mode: "mcx", qty: 10, lotSize: 10 })).toBe("qty_unit_missing");
    expect(code({ mode: "mcx", qty: 6000, lotSize: 6000, qtyUnit: "units" })).toBe("lot_unknown");
    expect(code({ mode: "mcx", qty: 10, lotSize: 10, qtyUnit: "units", freezeQty: 5 })).toBe("qty_cap");
  });
});

describe("makeCanaryTag — M for MCX, a letter per probe order", () => {
  const NOW = IST("2026-11-30T10:30:00");
  it("19 chars, BTCANARY prefix", () => {
    expect(makeCanaryTag("mcx", NOW)).toBe("BTCANARYM1130103000");
    expect(makeCanaryTag("mcx", NOW, "S")).toBe("BTCANARYS1130103000");
    expect(makeCanaryTag("equity", NOW)).toBe("BTCANARYE1130103000");
    expect(makeCanaryTag("nfo", NOW)).toBe("BTCANARYF1130103000");
  });
});

// ── the margin probe's verdict ─────────────────────────────────────────────────────────────
// One lot of CRUDEOILM ≈ ₹79,610 notional; a real 1-lot margin is ≈ 11% ≈ ₹8,800.
const N = 79_610;
const pts = (m10: number | null, m1: number | null, m20: number | null): MarginPoint[] => [
  { product: "INTRADAY", qty: 10, margin: m10, ...(m10 === null ? { error: "rejected" } : {}) },
  { product: "INTRADAY", qty: 1, margin: m1, ...(m1 === null ? { error: "Quantity should be multiple of lot size" } : {}) },
  { product: "INTRADAY", qty: 20, margin: m20, ...(m20 === null ? { error: "rejected" } : {}) },
];

describe("judgeQtyUnit — units vs lots from margin/v1/batch", () => {
  it("UNITS: qty = lotsize costs one normal lot margin; qty 1 is rejected", () => {
    const v = judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(8800, null, 17600) });
    expect(v.qtyUnit).toBe("units");
    expect(v.reasons.join("\n")).toMatch(/11\.\d%/);
  });
  it("UNITS: qty 1 priced pro-rata (one tenth of a lot)", () => {
    expect(judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(8800, 880, 17600) }).qtyUnit).toBe("units");
  });
  it("UNITS: qty 1 rounded up to one whole lot", () => {
    expect(judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(8800, 8800, 17600) }).qtyUnit).toBe("units");
  });
  it("LOTS: qty 1 costs one lot, qty = lotsize costs lotsize lots (> a whole lot's notional)", () => {
    const v = judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(88000, 8800, 176000) });
    expect(v.qtyUnit).toBe("lots");
    expect(v.reasons.join("\n")).toMatch(/110\.\d%/);
  });
  it("inconclusive: lotsize 1 cannot tell units from lots", () => {
    const v = judgeQtyUnit({ lotSize: 1, notionalPerLot: 1_292_400, points: [{ product: "INTRADAY", qty: 1, margin: 90000 }] });
    expect(v.qtyUnit).toBe("inconclusive");
    expect(v.reasons.join(" ")).toMatch(/lotsize 1/i);
  });
  it("inconclusive: unknown notional, nothing priced, both readings plausible, or non-linear", () => {
    expect(judgeQtyUnit({ lotSize: 10, notionalPerLot: Number.NaN, points: pts(8800, null, 17600) }).qtyUnit).toBe("inconclusive");
    expect(judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(null, null, null) }).qtyUnit).toBe("inconclusive");
    expect(judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(33000, 3300, 66000) }).qtyUnit).toBe("inconclusive");
    expect(judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(8800, 3000, 17600) }).qtyUnit).toBe("inconclusive");
  });
  it("a non-linear qty = 2 × lotsize is flagged in the reasons", () => {
    const v = judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(8800, null, 8800) });
    expect(v.reasons.join("\n")).toMatch(/not linear|non-linear/i);
  });
  it("the plausible one-lot band is 4%–45% of one lot's notional", () => {
    expect(PLAUSIBLE_LOT_MARGIN).toEqual({ min: 0.04, max: 0.45 });
  });
});

describe("combineVerdicts — every conclusive product must agree", () => {
  it("agreeing products → that verdict; a conflict → inconclusive; only inconclusive → inconclusive", () => {
    expect(combineVerdicts(["units", "units"])).toBe("units");
    expect(combineVerdicts(["units", "inconclusive"])).toBe("units");
    expect(combineVerdicts(["units", "lots"])).toBe("inconclusive");
    expect(combineVerdicts(["inconclusive"])).toBe("inconclusive");
    expect(combineVerdicts([])).toBe("inconclusive");
  });
});

describe("judgePreflightMargin — the canary refuses an order that costs more than one lot", () => {
  it("one lot's margin passes; ten lots' margin (qty read as LOTS) is refused", () => {
    const a = judgePreflightMargin({ margin: 8800, notionalPerLot: N });
    expect(a.ok).toBe(true);
    expect(a.fraction).toBeCloseTo(0.1105, 3);
    const b = judgePreflightMargin({ margin: 88000, notionalPerLot: N });
    expect(b.ok).toBe(false);
    expect(b.reason).toMatch(/lots/i);
  });
  it("an unusable margin or notional is not ok", () => {
    expect(judgePreflightMargin({ margin: Number.NaN, notionalPerLot: N }).ok).toBe(false);
    expect(judgePreflightMargin({ margin: 8800, notionalPerLot: 0 }).ok).toBe(false);
  });
});
