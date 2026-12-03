// MCX M0 — the MCX canary's pure parts: contract choice (MCX, never NCO), prices (far LIMIT,
// far SL-L, off-tick, out-of-band), the MCX window and session, quantity guards, and the
// margin-probe verdict that settles whether Angel's MCX `quantity` is in UNITS or LOTS.
//
// Numbers follow docs/research/2026-12-03-mcx/02 §1.3: CRUDEOILM lotsize 10, tick 100 paise (₹1),
// point value ₹10 per ₹1 move per lot, freeze_qty 10000; LTP ≈ 7961 → one lot ≈ ₹79,610 notional.

import { describe, it, expect } from "bun:test";
import { CanaryRefused, assertCanaryQty, checkLiveGuards, makeCanaryTag, REGISTERED_STATIC_IP } from "../../src/canary/canary.ts";
import {
  MCX_MIN_LOT_MARGIN,
  MCX_MIN_OFFSET_PCT,
  MCX_POINT_VALUE,
  PLAUSIBLE_LOT_MARGIN,
  belowBandPrice,
  isLotMultipleRejection,
  mcxBlackout,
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

// Review M2(d) — news blackouts, enforced in code: US data (08:30 New York) and the Wednesday EIA
// crude report (10:30 New York), −15 / +30 min, in IST; an hour earlier in US summer time.
describe("mcxBlackout — US-data and EIA blackouts (IST)", () => {
  it("US winter: 18:45–19:30 every weekday; Wednesday 20:45–21:30 (EIA)", () => {
    expect(mcxBlackout(IST("2026-11-30T18:44:59"))).toBeNull();
    expect(mcxBlackout(IST("2026-11-30T18:45:00"))).toMatch(/US data/);
    expect(mcxBlackout(IST("2026-12-04T19:10:00"))).toMatch(/US data/); // Fri 4 Dec: NFP
    expect(mcxBlackout(IST("2026-11-30T19:30:00"))).toBeNull();
    expect(mcxBlackout(IST("2026-11-30T20:50:00"))).toBeNull(); // Monday: no EIA
    expect(mcxBlackout(IST("2026-12-02T20:45:00"))).toMatch(/EIA/); // Wednesday
    expect(mcxBlackout(IST("2026-12-02T21:29:59"))).toMatch(/EIA/);
    expect(mcxBlackout(IST("2026-12-02T21:30:00"))).toBeNull();
  });
  it("US summer (from Sun 14 Mar 2027): an hour earlier", () => {
    expect(mcxBlackout(IST("2027-03-15T17:50:00"))).toMatch(/US data/);
    expect(mcxBlackout(IST("2027-03-15T18:50:00"))).toBeNull();
    expect(mcxBlackout(IST("2027-03-17T19:50:00"))).toMatch(/EIA/);
    expect(mcxBlackout(IST("2027-03-17T20:50:00"))).toBeNull();
    // Still winter the Friday before the switch.
    expect(mcxBlackout(IST("2027-03-12T18:50:00"))).toMatch(/US data/);
  });
});

describe("checkLiveGuards picks the window by mode", () => {
  const base = { confirmLive: true, publicIp: async () => REGISTERED_STATIC_IP };
  it("mcx at 20:30 IST passes; equity at 20:30 is refused", async () => {
    await checkLiveGuards({ ...base, mode: "mcx", now: () => IST("2026-11-30T20:30:00") });
    const e = await checkLiveGuards({ ...base, mode: "equity", now: () => IST("2026-11-30T20:30:00") }).catch((x) => x);
    expect((e as CanaryRefused).code).toBe("outside_window");
  });
  it("mcx inside a news blackout is refused (news_blackout)", async () => {
    const e = await checkLiveGuards({ ...base, mode: "mcx", now: () => IST("2026-12-04T19:00:00") }).catch((x) => x);
    expect((e as CanaryRefused).code).toBe("news_blackout");
    const w = await checkLiveGuards({ ...base, mode: "mcx", now: () => IST("2026-12-02T21:00:00") }).catch((x) => x);
    expect((w as CanaryRefused).code).toBe("news_blackout");
  });
  it("mcx at 23:00 IST is refused, and the message names the MCX window", async () => {
    const e = await checkLiveGuards({ ...base, mode: "mcx", now: () => IST("2026-11-30T23:00:00") }).catch((x) => x);
    expect((e as CanaryRefused).code).toBe("outside_window");
    expect((e as CanaryRefused).message).toMatch(/MCX/);
    expect((e as CanaryRefused).message).toMatch(/22:30/);
  });
});

// Review M2(c) — at least 2% from LTP; by default as far as the band allows.
describe("mcxLimitPrice — a far BUY LIMIT at the bottom of the band (DPR)", () => {
  const code = (f: () => unknown): string => {
    try {
      f();
      return "none";
    } catch (x) {
      return (x as CanaryRefused).code;
    }
  };
  it("the minimum distance from LTP is 2%", () => {
    expect(MCX_MIN_OFFSET_PCT).toBe(2);
  });
  it("by default: two ticks above the lower circuit (one tick left for the modify)", () => {
    expect(mcxLimitPrice({ ltp: 7961, tick: 1, lowerCircuit: 7584 })).toBe(7586);
    expect(mcxLimitPrice({ ltp: 320.5, tick: 0.1, lowerCircuit: 307.7 })).toBe(307.9);
  });
  it("an explicit offset is used when it is farther from the band floor, else the floor", () => {
    expect(mcxLimitPrice({ ltp: 7961, tick: 1, lowerCircuit: 7584, offsetPct: 2.5 })).toBe(7761);
    // 3.5% → 7682, below the floor 7702 → the floor.
    expect(mcxLimitPrice({ ltp: 7961, tick: 1, lowerCircuit: 7700, offsetPct: 3.5 })).toBe(7702);
  });
  it("refuses (fill_risk) when the band leaves less than 2% below LTP", () => {
    expect(code(() => mcxLimitPrice({ ltp: 7961, tick: 1, lowerCircuit: 7850 }))).toBe("fill_risk");
    // The market sits at its lower circuit: the floor is above LTP.
    expect(code(() => mcxLimitPrice({ ltp: 7584, tick: 1, lowerCircuit: 7584 }))).toBe("fill_risk");
  });
  it("refuses an unknown band, and an offset under 2% or over 10%", () => {
    expect(code(() => mcxLimitPrice({ ltp: 7961, tick: 1, lowerCircuit: null }))).toBe("band_unknown");
    expect(code(() => mcxLimitPrice({ ltp: 7961, tick: 1, lowerCircuit: 7584, offsetPct: 1.5 }))).toBe("fill_risk");
    expect(code(() => mcxLimitPrice({ ltp: 7961, tick: 1, lowerCircuit: 7584, offsetPct: 11 }))).toBe("offset_too_far");
  });
  it("modify: one tick lower, never below one tick above the lower circuit, and still ≥ 2% from the fresh LTP", () => {
    expect(mcxModifyPrice({ ltp: 7961, tick: 1, lowerCircuit: 7584, placed: 7586 })).toBe(7585);
    expect(mcxModifyPrice({ ltp: 7961, tick: 1, lowerCircuit: 7584, placed: 7761 })).toBe(7760);
    expect(mcxModifyPrice({ ltp: 7961, tick: 1, lowerCircuit: 7584, placed: 7585 })).toBeNull(); // no room in the band
    expect(mcxModifyPrice({ ltp: 7700, tick: 1, lowerCircuit: 7500, placed: 7560 })).toBeNull(); // 1.8% from the fresh LTP
  });
});

describe("mcxStopLossPrices — a BUY SL-L far ABOVE the market (cannot trigger)", () => {
  it("by default just under the upper circuit: limit = upper circuit − 1 tick, trigger = limit − gap", () => {
    // gap = max(₹1 tick, 0.1% of 7961 rounded up → 8).
    expect(mcxStopLossPrices({ ltp: 7961, tick: 1, upperCircuit: 8216 })).toEqual({ trigger: 8207, limit: 8215 });
  });
  it("an explicit offset: trigger offset% above LTP rounded UP, limit a gap above, clamped under the band", () => {
    // 7961 × 1.025 = 8160.025 → 8161; + 8 → 8169.
    expect(mcxStopLossPrices({ ltp: 7961, tick: 1, upperCircuit: 8216, offsetPct: 2.5 })).toEqual({ trigger: 8161, limit: 8169 });
    expect(mcxStopLossPrices({ ltp: 7961, tick: 1, upperCircuit: 8150, offsetPct: 2.5 })).toEqual({ trigger: 8141, limit: 8149 });
  });
  it("refuses when the upper band leaves less than 2% headroom for the trigger, or the band is unknown", () => {
    expect(() => mcxStopLossPrices({ ltp: 7961, tick: 1, upperCircuit: 8120 })).toThrow(CanaryRefused);
    expect(() => mcxStopLossPrices({ ltp: 7961, tick: 1, upperCircuit: null })).toThrow(CanaryRefused);
  });
});

// Review H1 — the qty-1 check proves "units" ONLY when the rejection is the lot-multiple one.
describe("isLotMultipleRejection", () => {
  it("matches the lot-size / multiple rejection texts", () => {
    expect(isLotMultipleRejection({ message: "", text: "RMS:Rule: Quantity should be multiple of lot size" })).toBe(true);
    expect(isLotMultipleRejection({ message: "Quantity is not a multiple of the Lot size", text: "" })).toBe(true);
    expect(isLotMultipleRejection({ message: "Invalid lotsize", text: "" })).toBe(true);
  });
  it("matches the texts users report from Angel (research 02 §2, 09 §1)", () => {
    expect(isLotMultipleRejection({ message: "Quantity is not a multiple of lot size" })).toBe(true);
    expect(isLotMultipleRejection({ text: "Quantity should be in multiples of lot size 10" })).toBe(true);
    expect(isLotMultipleRejection({ text: "RMS:Rule: Qty should be multiple of lots" })).toBe(true);
  });
  // Re-review — "multiple" or "lots" alone is not the lot-size rejection.
  it("does not match a tick, a session or a max-lots rejection", () => {
    expect(isLotMultipleRejection({ text: "Price should be multiple of tick size" })).toBe(false);
    expect(isLotMultipleRejection({ message: "Multiple sessions not allowed" })).toBe(false);
    expect(isLotMultipleRejection({ text: "Order exceeds max lots" })).toBe(false);
    expect(isLotMultipleRejection({ text: "Price should be multiple of tick size for lot size 10" })).toBe(false);
  });
  it("does not match any other rejection", () => {
    expect(isLotMultipleRejection({ message: "RMS: order rate exceeded, try again", text: "" })).toBe(false);
    expect(isLotMultipleRejection({ message: "", text: "RMS:Margin Exceeds" })).toBe(false);
    expect(isLotMultipleRejection({ message: "", text: "slot closed" })).toBe(false);
    expect(isLotMultipleRejection({})).toBe(false);
  });
});

describe("off-tick and out-of-band probe prices", () => {
  it("offTickPrice is exactly half a tick off", () => {
    expect(offTickPrice(7586, 1)).toBe(7586.5);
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
  it("UNITS: qty 1 rounded up to one whole lot (qty 20 still costs 2 lots)", () => {
    expect(judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(8800, 8800, 17600) }).qtyUnit).toBe("units");
  });
  // Review M1(a) — an answer that ignores the quantity proves nothing.
  it("inconclusive: the same margin at every quantity (qty ignored)", () => {
    const v = judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(8800, 8800, 8800) });
    expect(v.qtyUnit).toBe("inconclusive");
  });
  it("inconclusive: no conclusive verdict without qty = 2 × lotsize priced at 2 × qty = lotsize", () => {
    expect(judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(8800, null, null) }).qtyUnit).toBe("inconclusive");
    expect(judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(88000, 8800, null) }).qtyUnit).toBe("inconclusive");
  });
  it("a per-underlying lower bound: CRUDEOILM's one-lot margin is at least 8% of notional", () => {
    expect(MCX_MIN_LOT_MARGIN.CRUDEOILM).toBe(0.08);
    // 5.5% passes the generic 4% floor but not CRUDEOILM's 8%.
    expect(judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(4400, null, 8800) }).qtyUnit).toBe("units");
    expect(judgeQtyUnit({ lotSize: 10, notionalPerLot: N, minFraction: 0.08, points: pts(4400, null, 8800) }).qtyUnit).toBe("inconclusive");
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
  it("a non-linear qty = 2 × lotsize makes it inconclusive, and says why", () => {
    const v = judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(8800, null, 8800) });
    expect(v.qtyUnit).toBe("inconclusive");
    expect(v.reasons.join("\n")).toMatch(/not linear/i);
  });
  it("the plausible one-lot band is 4%–45% of one lot's notional", () => {
    expect(PLAUSIBLE_LOT_MARGIN).toEqual({ min: 0.04, max: 0.45 });
  });
});

// Review M1(b) — INTRADAY may carry broker leverage (LOTS truth at 4× leverage looks like UNITS):
// CARRYFORWARD (no broker leverage) must be conclusive, and nothing may disagree with it.
describe("combineVerdicts — CARRYFORWARD decides; nothing may contradict it", () => {
  it("the leverage trap: a leveraged INTRADAY alone reads LOTS as units", () => {
    expect(judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(21890, 2189, 43780) }).qtyUnit).toBe("units");
    expect(judgeQtyUnit({ lotSize: 10, notionalPerLot: N, points: pts(88000, 8800, 176000) }).qtyUnit).toBe("lots");
    expect(combineVerdicts({ INTRADAY: "units", CARRYFORWARD: "lots" })).toBe("inconclusive");
  });
  it("CARRYFORWARD conclusive and INTRADAY agreeing or inconclusive → CARRYFORWARD's verdict", () => {
    expect(combineVerdicts({ INTRADAY: "units", CARRYFORWARD: "units" })).toBe("units");
    expect(combineVerdicts({ INTRADAY: "inconclusive", CARRYFORWARD: "units" })).toBe("units");
    expect(combineVerdicts({ INTRADAY: "lots", CARRYFORWARD: "lots" })).toBe("lots");
  });
  it("CARRYFORWARD inconclusive or not probed → inconclusive, whatever INTRADAY says", () => {
    expect(combineVerdicts({ INTRADAY: "units", CARRYFORWARD: "inconclusive" })).toBe("inconclusive");
    expect(combineVerdicts({ INTRADAY: "units" })).toBe("inconclusive");
    expect(combineVerdicts({})).toBe("inconclusive");
  });
});

describe("judgePreflightMargin — the canary refuses an order that costs more than one lot", () => {
  it("judges each product's margin (the canary prices INTRADAY and CARRYFORWARD)", () => {
    expect(judgePreflightMargin({ margin: 22000, notionalPerLot: N }).ok).toBe(true); // a leveraged INTRADAY…
    expect(judgePreflightMargin({ margin: 88000, notionalPerLot: N }).ok).toBe(false); // …but CARRYFORWARD shows 10 lots
  });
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
