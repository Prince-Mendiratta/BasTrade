// F5 — ingest of a TradingView futures "List of Trades" export (TDD: written BEFORE impl).
//
// For NIFTY1! the export's qty column may mean LOTS or UNITS (UNVERIFIED until checked on one real
// file), so the caller must say which. The strategy's own P&L stays the baseline, unchanged.

import { describe, it, expect } from "bun:test";
import { parseFuturesTradeList } from "../../src/backtest/futuresIngest.ts";

const header = "﻿Trade number,Type,Date and time,Signal,Price INR,Size (qty),Net PnL INR,Net PnL %";
const csv = (qty1: string, qty2: string) =>
  [
    header,
    `1,Exit long,2026-12-01 11:30,Close,25800.0,${qty1},6500.00,0.39`,
    `1,Entry long,2026-12-01 10:00,Long,25700.0,${qty1},,`,
    `2,Exit short,2026-12-02 13:00,Close,25650.0,${qty2},-3250.00,-0.19`,
    `2,Entry short,2026-12-02 12:00,Short,25600.0,${qty2},,`,
  ].join("\n");

const lotSizeFor = () => 65;

describe("parseFuturesTradeList — explicit qty unit", () => {
  it("qty-unit lots: 1 → 1 lot = 65 units", () => {
    const r = parseFuturesTradeList(csv("1", "2"), { secret: "s", symbol: "NIFTY1!", qtyUnit: "lots", lotSizeFor });
    expect(r.futuresTrades.map((t) => [t.lots, t.units, t.lotSize])).toEqual([
      [1, 65, 65],
      [2, 130, 65],
    ]);
    expect(r.inconsistentQty).toBe(0);
    expect(r.unitHint).toBe("lots");
  });
  it("qty-unit units: 65 → 1 lot", () => {
    const r = parseFuturesTradeList(csv("65", "130"), { secret: "s", symbol: "NIFTY1!", qtyUnit: "units", lotSizeFor });
    expect(r.futuresTrades.map((t) => [t.lots, t.units])).toEqual([
      [1, 65],
      [2, 130],
    ]);
    expect(r.unitHint).toBe("units");
  });
  it("units that are not a whole number of lots are counted as inconsistent", () => {
    const r = parseFuturesTradeList(csv("50", "65"), { secret: "s", symbol: "NIFTY1!", qtyUnit: "units", lotSizeFor });
    expect(r.inconsistentQty).toBe(1);
    expect(r.futuresTrades[0]!.qtyConsistent).toBe(false);
  });
  it("a lots-labelled file whose qty looks like units is hinted, never silently converted", () => {
    const r = parseFuturesTradeList(csv("65", "130"), { secret: "s", symbol: "NIFTY1!", qtyUnit: "lots", lotSizeFor });
    expect(r.unitHint).toBe("units");
    expect(r.futuresTrades[0]!.lots).toBe(65); // the caller's unit is applied as given
  });
  it("the qty unit is required", () => {
    expect(() =>
      parseFuturesTradeList(csv("1", "1"), { secret: "s", symbol: "NIFTY1!", qtyUnit: undefined as never, lotSizeFor }),
    ).toThrow(/qty unit/i);
  });
  it("an unknown lot size for a trade's date throws (never guessed)", () => {
    expect(() =>
      parseFuturesTradeList(csv("1", "1"), { secret: "s", symbol: "NIFTY1!", qtyUnit: "lots", lotSizeFor: () => undefined }),
    ).toThrow(/lot size/i);
  });
});

describe("parseFuturesTradeList — signals and baseline", () => {
  const r = parseFuturesTradeList(csv("1", "1"), { secret: "s", symbol: "NIFTY1!", qtyUnit: "lots", lotSizeFor });
  it("long → BUY, short → SELL, with the chart price and an IST barTime", () => {
    expect(r.signals.map((s) => [s.action, s.price, s.barTime])).toEqual([
      ["BUY", 25_700, "2026-12-01T10:00:00+05:30"],
      ["SELL", 25_600, "2026-12-02T12:00:00+05:30"],
    ]);
  });
  it("the strategy's own P&L is the baseline, untouched; points per trade are derived", () => {
    expect(r.futuresTrades.map((t) => t.pnl)).toEqual([6500, -3250]);
    expect(r.futuresTrades.map((t) => t.points)).toEqual([100, -50]);
  });
});
