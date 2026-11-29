// F5 — the trading calendar and the contract-per-date resolver (TDD: written BEFORE impl).
//
// The resolver picks the TRADED contract for each signal date: the near month until `rollDays`
// trading days before its expiry (counting the expiry day as 1), then the next month. It works
// over scrip-master rows (06 §8), plus rule-derived ("synthetic") contracts for months the live
// master no longer lists (expired contracts). Hermetic: a scrip-master fixture, no network.

import { describe, it, expect } from "bun:test";
import {
  isTradingDay,
  monthlyExpiry,
  tradingDaysInRange,
  tradingDaysToExpiry,
} from "../../src/backtest/futuresCalendar.ts";
import {
  contractsFromMaster,
  resolveContract,
  syntheticContracts,
  type BacktestContract,
} from "../../src/backtest/contractResolver.ts";
import type { FuturesMasterRow } from "../../src/broker/futuresContracts.ts";

const HOLIDAYS = ["2026-12-25", "2027-01-26"];

/** The live master's NIFTY rows (06 §8), plus noise the resolver must ignore. */
const MASTER: FuturesMasterRow[] = [
  { token: "54749", symbol: "NIFTY25JAN27FUT", name: "NIFTY", exch_seg: "NFO", instrumenttype: "FUTIDX", expiry: "25JAN2027", lotsize: "65", tick_size: "10.000000", strike: "-1.000000" },
  { token: "58875", symbol: "NIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "65", tick_size: "10.000000", strike: "-1.000000" },
  { token: "67118", symbol: "NIFTY23FEB27FUT", name: "NIFTY", exch_seg: "NFO", instrumenttype: "FUTIDX", expiry: "23FEB2027", lotsize: "65", tick_size: "10.000000", strike: "-1.000000" },
  { token: "58872", symbol: "BANKNIFTY29DEC26FUT", name: "BANKNIFTY", exch_seg: "NFO", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "30", tick_size: "20.000000", strike: "-1.000000" },
  { token: "99926000", symbol: "Nifty 50", name: "NIFTY", exch_seg: "NSE", instrumenttype: "AMXIDX", expiry: "", lotsize: "1", tick_size: "0.000000", strike: "0" },
] as FuturesMasterRow[];

describe("trading calendar", () => {
  it("weekends and listed holidays are not trading days", () => {
    expect(isTradingDay("2026-12-24", HOLIDAYS)).toBe(true); // Thu
    expect(isTradingDay("2026-12-25", HOLIDAYS)).toBe(false); // holiday
    expect(isTradingDay("2026-12-26", HOLIDAYS)).toBe(false); // Sat
    expect(isTradingDay("2026-12-27", HOLIDAYS)).toBe(false); // Sun
  });
  it("lists the trading days of a range", () => {
    expect(tradingDaysInRange("2026-12-23", "2026-12-29", HOLIDAYS)).toEqual([
      "2026-12-23", "2026-12-24", "2026-12-28", "2026-12-29",
    ]);
  });
  it("counts trading days to expiry, the expiry day counting as 1", () => {
    expect(tradingDaysToExpiry("2026-12-29", "2026-12-29", HOLIDAYS)).toBe(1);
    expect(tradingDaysToExpiry("2026-12-28", "2026-12-29", HOLIDAYS)).toBe(2);
    expect(tradingDaysToExpiry("2026-12-24", "2026-12-29", HOLIDAYS)).toBe(3); // skips 25–27
    expect(tradingDaysToExpiry("2026-12-30", "2026-12-29", HOLIDAYS)).toBe(0);
  });
  it("monthly expiry = last Tuesday, or the trading day before it if that is a holiday", () => {
    expect(monthlyExpiry(2026, 11, HOLIDAYS)).toBe("2026-11-24");
    expect(monthlyExpiry(2026, 12, HOLIDAYS)).toBe("2026-12-29");
    expect(monthlyExpiry(2027, 1, HOLIDAYS)).toBe("2027-01-25"); // 26 Jan is Republic Day (06 §8)
    expect(monthlyExpiry(2027, 2, HOLIDAYS)).toBe("2027-02-23");
  });
});

describe("contracts from the scrip master", () => {
  const nifty = contractsFromMaster(MASTER, "NIFTY");
  it("keeps only the underlying's FUTIDX rows, sorted by expiry, tick in rupees", () => {
    expect(nifty.map((c) => c.tradingsymbol)).toEqual(["NIFTY29DEC26FUT", "NIFTY25JAN27FUT", "NIFTY23FEB27FUT"]);
    expect(nifty[0]).toMatchObject({ exchange: "NFO", token: "58875", expiry: "2026-12-29", lotSize: 65, tickSize: 0.1, synthetic: false });
  });
});

describe("resolveContract — the near month until the roll day, then the next", () => {
  const nifty = contractsFromMaster(MASTER, "NIFTY");
  const pick = (date: string, rollDays: number) => resolveContract(nifty, { date, rollDays, holidays: HOLIDAYS });

  it("well before expiry: trade the near month (it is also the front month)", () => {
    const r = pick("2026-12-01", 3)!;
    expect(r.traded.tradingsymbol).toBe("NIFTY29DEC26FUT");
    expect(r.front.tradingsymbol).toBe("NIFTY29DEC26FUT");
    expect(r.rolled).toBe(false);
  });
  it("the day before the roll day still trades the near month", () => {
    expect(pick("2026-12-23", 3)!.traded.tradingsymbol).toBe("NIFTY29DEC26FUT"); // 4 trading days left
  });
  it("on the roll day (3 trading days left, counting expiry) new entries use the next month", () => {
    const r = pick("2026-12-24", 3)!;
    expect(r.traded.tradingsymbol).toBe("NIFTY25JAN27FUT");
    expect(r.front.tradingsymbol).toBe("NIFTY29DEC26FUT"); // NIFTY1! still shows December
    expect(r.rolled).toBe(true);
  });
  it("rollDays 0 never rolls early: expiry day still trades the expiring contract", () => {
    expect(pick("2026-12-29", 0)!.traded.tradingsymbol).toBe("NIFTY29DEC26FUT");
    expect(pick("2026-12-30", 0)!.traded.tradingsymbol).toBe("NIFTY25JAN27FUT"); // after expiry
  });
  it("no contract → null (never guessed)", () => {
    expect(resolveContract(nifty, { date: "2027-03-01", rollDays: 3, holidays: HOLIDAYS })).toBeNull();
    // Rolled, but the master has no next month → null as well.
    expect(resolveContract(nifty.slice(0, 1), { date: "2026-12-24", rollDays: 3, holidays: HOLIDAYS })).toBeNull();
  });
});

describe("synthetic (rule-derived) contracts for expired months", () => {
  const live = contractsFromMaster(MASTER, "NIFTY");
  const synth = syntheticContracts({
    underlying: "NIFTY",
    from: "2026-10-15",
    to: "2026-12-10",
    lotSize: 65,
    tickSize: 0.1,
    holidays: HOLIDAYS,
    existing: live,
  });
  it("adds only the months the master does not list, flagged synthetic with a non-Angel token", () => {
    expect(synth.map((c) => c.expiry)).toEqual(["2026-10-27", "2026-11-24"]);
    for (const c of synth) {
      expect(c.synthetic).toBe(true);
      expect(c.token.startsWith("synthetic:")).toBe(true);
    }
    expect(synth[1]!.tradingsymbol).toBe("NIFTY24NOV26FUT");
  });
  it("resolves November dates to the synthetic November contract", () => {
    const all: BacktestContract[] = [...synth, ...live];
    const r = resolveContract(all, { date: "2026-11-10", rollDays: 3, holidays: HOLIDAYS })!;
    expect(r.traded.tradingsymbol).toBe("NIFTY24NOV26FUT");
    // 19 Nov: 4 trading days left (19, 20, 23, 24) → near; 20 Nov: 3 left → December.
    expect(resolveContract(all, { date: "2026-11-19", rollDays: 3, holidays: HOLIDAYS })!.traded.expiry).toBe("2026-11-24");
    expect(resolveContract(all, { date: "2026-11-20", rollDays: 3, holidays: HOLIDAYS })!.traded.expiry).toBe("2026-12-29");
  });
});

describe("synthetic contracts never duplicate a month the master lists", () => {
  it("even when a missing holiday moves the rule-derived expiry (26 Jan vs the master's 25 Jan)", () => {
    const live = contractsFromMaster(MASTER, "NIFTY");
    const synth = syntheticContracts({ underlying: "NIFTY", from: "2026-11-01", to: "2027-01-10", lotSize: 65, tickSize: 0.1, holidays: [], existing: live });
    // November (expired) and March 2027 (beyond the far month) are added; Dec / Jan / Feb are not.
    expect(synth.map((c) => c.expiry)).toEqual(["2026-11-24", "2027-03-30"]);
  });
});
