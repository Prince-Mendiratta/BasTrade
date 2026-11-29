// T0b / F0 — pick the near- and next-month index futures from scrip-master rows.
//
// Live-file facts (06-futures.md §2.2): NFO rows carry `instrumenttype` FUTIDX/FUTSTK, `expiry`
// "DDMMMYYYY" upper case, `lotsize` in units, `tick_size` in PAISE. NSE test instruments named
// `0x1NSETEST…` must be filtered out.

import { describe, it, expect } from "bun:test";
import {
  extractFuturesRows,
  isNseTestRow,
  parseMasterExpiry,
  pickIndexFutures,
  type FuturesMasterRow,
} from "../../src/broker/futuresContracts.ts";

const ROWS: FuturesMasterRow[] = [
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "10.000000" },
  { token: "99926000", symbol: "Nifty 50", name: "NIFTY", exch_seg: "NSE", tick_size: "0.000000", instrumenttype: "AMXIDX", expiry: "", lotsize: "1" },
  // Deliberately out of order, plus an expired contract.
  { token: "67118", symbol: "NIFTY23FEB27FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", instrumenttype: "FUTIDX", expiry: "23FEB2027", lotsize: "65", strike: "-1.000000" },
  { token: "58875", symbol: "NIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "65", strike: "-1.000000" },
  { token: "54749", symbol: "NIFTY25JAN27FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", instrumenttype: "FUTIDX", expiry: "25JAN2027", lotsize: "65", strike: "-1.000000" },
  { token: "11111", symbol: "NIFTY24NOV26FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", instrumenttype: "FUTIDX", expiry: "24NOV2026", lotsize: "75", strike: "-1.000000" },
  { token: "58872", symbol: "BANKNIFTY29DEC26FUT", name: "BANKNIFTY", exch_seg: "NFO", tick_size: "20.000000", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "30", strike: "-1.000000" },
  // An NIFTY option row must never be picked.
  { token: "40001", symbol: "NIFTY29DEC2626000CE", name: "NIFTY", exch_seg: "NFO", tick_size: "5.000000", instrumenttype: "OPTIDX", expiry: "29DEC2026", lotsize: "65", strike: "2600000.000000" },
  // NSE test instruments.
  { token: "99999", symbol: "0x1NSETEST27NOV2036FUT", name: "0x1NSETEST", exch_seg: "NFO", tick_size: "5.000000", instrumenttype: "FUTSTK", expiry: "27NOV2036", lotsize: "1" },
  { token: "99998", symbol: "0x1NSETESTNIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "5.000000", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "1" },
];

describe("parseMasterExpiry", () => {
  it("parses DDMMMYYYY to an ISO date", () => {
    expect(parseMasterExpiry("29DEC2026")).toBe("2026-12-29");
    expect(parseMasterExpiry("05jan2027")).toBe("2027-01-05");
  });
  it("returns null for blanks and junk", () => {
    expect(parseMasterExpiry("")).toBeNull();
    expect(parseMasterExpiry(undefined)).toBeNull();
    expect(parseMasterExpiry("2026-12-29")).toBeNull();
    expect(parseMasterExpiry("29XYZ2026")).toBeNull();
  });
});

describe("isNseTestRow", () => {
  it("flags 0x1NSETEST rows by name or symbol", () => {
    expect(isNseTestRow(ROWS[8]!)).toBe(true);
    expect(isNseTestRow(ROWS[9]!)).toBe(true);
    expect(isNseTestRow(ROWS[3]!)).toBe(false);
  });
});

describe("pickIndexFutures", () => {
  it("returns the near and next NIFTY futures, sorted by expiry, skipping expired/options/test rows", () => {
    const got = pickIndexFutures(ROWS, { underlying: "NIFTY", today: "2026-11-29" });
    expect(got.map((c) => c.tradingsymbol)).toEqual(["NIFTY29DEC26FUT", "NIFTY25JAN27FUT"]);
    expect(got[0]).toEqual({
      exchange: "NFO",
      exchangeType: 2,
      token: "58875",
      tradingsymbol: "NIFTY29DEC26FUT",
      underlying: "NIFTY",
      expiry: "2026-12-29",
      lotSize: 65,
      tickSize: 0.1,
      instrumentType: "FUTIDX",
    });
  });

  it("still returns a contract on its own expiry day, and rolls the day after", () => {
    expect(pickIndexFutures(ROWS, { underlying: "NIFTY", today: "2026-12-29" })[0]!.token).toBe("58875");
    const after = pickIndexFutures(ROWS, { underlying: "NIFTY", today: "2026-12-30" });
    expect(after.map((c) => c.token)).toEqual(["54749", "67118"]);
  });

  it("honours count and the underlying", () => {
    expect(pickIndexFutures(ROWS, { underlying: "NIFTY", today: "2026-11-29", count: 3 })).toHaveLength(3);
    expect(pickIndexFutures(ROWS, { underlying: "BANKNIFTY", today: "2026-11-29" }).map((c) => c.tickSize)).toEqual([0.2]);
    expect(pickIndexFutures(ROWS, { underlying: "FINNIFTY", today: "2026-11-29" })).toEqual([]);
  });

  it("skips rows with an unparseable lot size or expiry rather than guessing", () => {
    const bad: FuturesMasterRow[] = [
      { token: "1", symbol: "NIFTYXFUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10", instrumenttype: "FUTIDX", expiry: "junk", lotsize: "65" },
      { token: "2", symbol: "NIFTYYFUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "0" },
    ];
    expect(pickIndexFutures(bad, { underlying: "NIFTY", today: "2026-11-29" })).toEqual([]);
  });
});

describe("extractFuturesRows", () => {
  it("keeps only the (small) FUTIDX rows for the wanted underlyings", () => {
    const kept = extractFuturesRows(ROWS, ["NIFTY"]);
    expect(kept.map((r) => r.token).sort()).toEqual(["11111", "54749", "58875", "67118"]);
  });
});
