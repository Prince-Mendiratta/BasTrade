// Wave 2 R1a / F1 — instrument identity seam (written BEFORE implementation; TDD red → green).
//
//   • byKey({exchange, token}) — the lookup every follow-up order uses (never re-resolve a symbol).
//   • NFO FUTIDX rows are held when "NFO" is requested; the 0x1NSETEST exchange test rows are
//     filtered out of every index; tick_size is converted from PAISE; lot size and expiry parsed.
//   • resolveFuture(underlying, onDate, rollDays) — near contract, rolled to the next one when
//     the near contract is within `rollDays` trading days of its expiry (expiry day included).
//   • EQ resolve(symbol) is unchanged (same 4-field shape) — no behaviour change for equity.
//
// Fixture rows are copied from a real OpenAPIScripMaster.json (field names included).

import { describe, it, expect } from "bun:test";
import { buildResolver, instrumentKeyString, type ScripMasterRow } from "../../src/broker/instruments.ts";

const row = (
  r: Partial<ScripMasterRow> & Pick<ScripMasterRow, "token" | "symbol" | "name" | "exch_seg" | "tick_size">,
): ScripMasterRow => ({ expiry: "", strike: "-1.000000", lotsize: "1", instrumenttype: "", ...r });

const FIXTURE: ScripMasterRow[] = [
  row({ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "10.000000" }),
  row({ token: "3045", symbol: "SBIN-EQ", name: "SBIN", exch_seg: "NSE", tick_size: "5.000000" }),
  // Exchange test rows — never tradeable, filtered from every index.
  row({ token: "14762", symbol: "061NSETEST-EQ", name: "061NSETEST", exch_seg: "NSE", tick_size: "5.000000" }),
  row({
    token: "70001", symbol: "011NSETEST27NOV36FUT", name: "011NSETEST", exch_seg: "NFO", tick_size: "5.000000",
    expiry: "27NOV2036", lotsize: "1", instrumenttype: "FUTSTK",
  }),
  row({
    token: "70002", symbol: "NIFTYTEST27NOV36FUT", name: "021NSETEST", exch_seg: "NFO", tick_size: "5.000000",
    expiry: "27NOV2036", lotsize: "1", instrumenttype: "FUTIDX",
  }),
  // NIFTY index futures: three serial months (one already expired on the test dates).
  row({
    token: "61471", symbol: "NIFTY23NOV26FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000",
    expiry: "23NOV2026", lotsize: "65", instrumenttype: "FUTIDX",
  }),
  row({
    token: "54749", symbol: "NIFTY25JAN27FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000",
    expiry: "25JAN2027", lotsize: "65", instrumenttype: "FUTIDX",
  }),
  row({
    token: "58875", symbol: "NIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000",
    expiry: "29DEC2026", lotsize: "65", instrumenttype: "FUTIDX",
  }),
  row({
    token: "58880", symbol: "BANKNIFTY29DEC26FUT", name: "BANKNIFTY", exch_seg: "NFO", tick_size: "20.000000",
    expiry: "29DEC2026", lotsize: "30", instrumenttype: "FUTIDX",
  }),
  // Not held: an index option and a stock future.
  row({
    token: "40001", symbol: "NIFTY29DEC2626000CE", name: "NIFTY", exch_seg: "NFO", tick_size: "5.000000",
    expiry: "29DEC2026", lotsize: "65", instrumenttype: "OPTIDX", strike: "2600000.000000",
  }),
  row({
    token: "40002", symbol: "RELIANCE29DEC26FUT", name: "RELIANCE", exch_seg: "NFO", tick_size: "10.000000",
    expiry: "29DEC2026", lotsize: "500", instrumenttype: "FUTSTK",
  }),
  // Malformed FUTIDX rows (lot size / tick / expiry unusable) are skipped, never guessed.
  row({
    token: "40003", symbol: "BADLOT29DEC26FUT", name: "BADLOT", exch_seg: "NFO", tick_size: "5.000000",
    expiry: "29DEC2026", lotsize: "0", instrumenttype: "FUTIDX",
  }),
  row({
    token: "40004", symbol: "BADEXP29DEC26FUT", name: "BADEXP", exch_seg: "NFO", tick_size: "5.000000",
    expiry: "", lotsize: "25", instrumenttype: "FUTIDX",
  }),
  row({
    token: "40005", symbol: "BADTICK29DEC26FUT", name: "BADTICK", exch_seg: "NFO", tick_size: "0",
    expiry: "29DEC2026", lotsize: "25", instrumenttype: "FUTIDX",
  }),
];

const WITH_NFO = ["NSE", "NFO"] as const;

describe("instrument keys", () => {
  it("stringify as EXCHANGE:token", () => {
    expect(instrumentKeyString({ exchange: "NFO", token: "58875" })).toBe("NFO:58875");
    expect(instrumentKeyString({ exchange: "NSE", token: "2885" })).toBe("NSE:2885");
  });
});

describe("buildResolver — equity is unchanged", () => {
  it("resolve(symbol) keeps the v1 four-field shape (tick converted from paise)", () => {
    const r = buildResolver(FIXTURE, WITH_NFO);
    expect(r.resolve("RELIANCE")).toEqual({
      tradingsymbol: "RELIANCE-EQ",
      symboltoken: "2885",
      tickSize: 0.1,
      exchange: "NSE",
    });
  });

  it("resolve(symbol) never returns a future, even with NFO held", () => {
    const r = buildResolver(FIXTURE, WITH_NFO);
    expect(r.resolve("RELIANCE").symboltoken).toBe("2885");
    expect(() => r.resolve("NIFTY")).toThrow();
  });

  it("filters the exchange NSETEST rows", () => {
    const r = buildResolver(FIXTURE, WITH_NFO);
    expect(() => r.resolve("061NSETEST")).toThrow();
    expect(() => r.byKey({ exchange: "NSE", token: "14762" })).toThrow();
    expect(() => r.byKey({ exchange: "NFO", token: "70001" })).toThrow();
    expect(() => r.byKey({ exchange: "NFO", token: "70002" })).toThrow();
    expect(() => r.resolveFuture("021NSETEST", "2026-11-29", 0)).toThrow();
  });
});

describe("buildResolver.byKey", () => {
  it("returns the EQ contract for an NSE key (kind, underlying, lot 1, tick in rupees)", () => {
    const r = buildResolver(FIXTURE);
    expect(r.byKey({ exchange: "NSE", token: "3045" })).toEqual({
      tradingsymbol: "SBIN-EQ",
      symboltoken: "3045",
      tickSize: 0.05,
      exchange: "NSE",
      kind: "EQ",
      underlying: "SBIN",
      lotSize: 1,
    });
  });

  it("returns an NFO future by key once NFO is held", () => {
    const r = buildResolver(FIXTURE, WITH_NFO);
    expect(r.byKey({ exchange: "NFO", token: "58875" })).toEqual({
      tradingsymbol: "NIFTY29DEC26FUT",
      symboltoken: "58875",
      tickSize: 0.1, // "10.000000" paise
      exchange: "NFO",
      kind: "FUT",
      underlying: "NIFTY",
      expiry: "2026-12-29",
      lotSize: 65,
      instrumentType: "FUTIDX",
    });
    expect(r.byKey({ exchange: "NFO", token: "58880" }).tickSize).toBe(0.2);
  });

  it("does not hold NFO rows unless NFO is requested (default exchanges = NSE)", () => {
    const r = buildResolver(FIXTURE);
    expect(() => r.byKey({ exchange: "NFO", token: "58875" })).toThrow();
  });

  it("an NSE token never resolves an NFO contract (tokens are unique only within an exchange)", () => {
    const r = buildResolver(FIXTURE, WITH_NFO);
    expect(() => r.byKey({ exchange: "NSE", token: "58875" })).toThrow();
  });

  it("does not hold options, stock futures or malformed FUTIDX rows", () => {
    const r = buildResolver(FIXTURE, WITH_NFO);
    for (const token of ["40001", "40002", "40003", "40004", "40005"]) {
      expect(() => r.byKey({ exchange: "NFO", token })).toThrow();
    }
  });
});

describe("buildResolver.resolveFuture", () => {
  const r = buildResolver(FIXTURE, WITH_NFO);

  it("takes the nearest unexpired contract", () => {
    expect(r.resolveFuture("NIFTY", "2026-11-29", 0).tradingsymbol).toBe("NIFTY29DEC26FUT");
    // Before the November expiry, November is the near month.
    expect(r.resolveFuture("NIFTY", "2026-11-20", 0).tradingsymbol).toBe("NIFTY23NOV26FUT");
  });

  it("the near contract is still selected ON its expiry day", () => {
    expect(r.resolveFuture("NIFTY", "2026-12-29", 0).tradingsymbol).toBe("NIFTY29DEC26FUT");
  });

  it("rolls to the next contract inside the last `rollDays` trading days (expiry day counts)", () => {
    // Mon 28 Dec + Tue 29 Dec = 2 trading days left.
    expect(r.resolveFuture("NIFTY", "2026-12-28", 2).tradingsymbol).toBe("NIFTY25JAN27FUT");
    expect(r.resolveFuture("NIFTY", "2026-12-28", 1).tradingsymbol).toBe("NIFTY29DEC26FUT");
    expect(r.resolveFuture("NIFTY", "2026-12-29", 1).tradingsymbol).toBe("NIFTY25JAN27FUT");
  });

  it("skips weekends when counting trading days (an injected weekdays-only calendar)", () => {
    // Fri 25 Dec .. Tue 29 Dec: Fri, Mon, Tue = 3 trading days (Sat/Sun skipped).
    // R3b — the DEFAULT is now the NSE calendar (25 Dec is a holiday); weekdays-only is injected.
    const isTradingDay = (d: string): boolean => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay());
    expect(r.resolveFuture("NIFTY", "2026-12-25", 3, { isTradingDay }).tradingsymbol).toBe("NIFTY25JAN27FUT");
    expect(r.resolveFuture("NIFTY", "2026-12-25", 2, { isTradingDay }).tradingsymbol).toBe("NIFTY29DEC26FUT");
  });

  it("R3b — the default counts with the NSE calendar: 25 Dec 2026 is a holiday", () => {
    // From 24 Dec: Thu 24, Mon 28, Tue 29 = 3 (weekdays-only would say 4).
    expect(r.resolveFuture("NIFTY", "2026-12-24", 3).tradingsymbol).toBe("NIFTY25JAN27FUT");
    expect(r.resolveFuture("NIFTY", "2026-12-24", 2).tradingsymbol).toBe("NIFTY29DEC26FUT");
  });

  it("accepts a holiday calendar", () => {
    // With Mon 28 Dec a holiday, only Fri + Tue remain → rollDays 2 rolls.
    const isTradingDay = (d: string): boolean => d !== "2026-12-28" && ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay());
    expect(r.resolveFuture("NIFTY", "2026-12-25", 2, { isTradingDay }).tradingsymbol).toBe("NIFTY25JAN27FUT");
  });

  it("returns lot size and expiry with the contract", () => {
    const c = r.resolveFuture("BANKNIFTY", "2026-12-01", 0);
    expect(c).toMatchObject({ kind: "FUT", lotSize: 30, expiry: "2026-12-29", exchange: "NFO", symboltoken: "58880" });
  });

  it("throws (fails closed) for an unknown underlying, no live contract, or no next contract to roll to", () => {
    expect(() => r.resolveFuture("NOPE", "2026-11-29", 0)).toThrow();
    expect(() => r.resolveFuture("NIFTY", "2027-02-01", 0)).toThrow();
    // BANKNIFTY has only the December contract in the fixture: a roll has nowhere to go.
    expect(() => r.resolveFuture("BANKNIFTY", "2026-12-29", 1)).toThrow();
  });

  it("rejects a bad date or rollDays", () => {
    expect(() => r.resolveFuture("NIFTY", "29-11-2026", 0)).toThrow();
    expect(() => r.resolveFuture("NIFTY", "2026-11-29", -1)).toThrow();
    expect(() => r.resolveFuture("NIFTY", "2026-11-29", 1.5)).toThrow();
  });
});
