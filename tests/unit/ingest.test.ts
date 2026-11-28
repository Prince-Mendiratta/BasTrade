// Batch B3 — Trade-list ingest (TDD: written BEFORE impl).
//
// parseTradeList() turns a TradingView Strategy Tester "List of Trades" CSV export into:
//   (a) normalized BasTrade BUY signals (LONG entries only — the Condition-3 confirmed
//       breakout-retest BUY) as BacktestSignal[], and
//   (b) the strategy's own trades (entry/exit time+price, direction, net P&L) for the baseline.
//
// HERMETIC: parses small synthetic CSV strings — no files, no network.
//
// ── Expected TradingView "List of Trades" columns (tolerant parser) ───────────────────────
// TradingView's export keys each row by a `Type` column whose values are
//   "Entry Long" | "Exit Long" | "Entry Short" | "Exit Short"
// and pairs the entry/exit rows of one round-trip by a `Trade #` column. The columns we read:
//   • Trade #     — round-trip id pairing an Entry row with its Exit row
//   • Type        — Entry/Exit × Long/Short
//   • Date/Time   — IST timestamp of the entry / exit
//   • Price <ccy> — fill price; the header may be "Price INR" / "Price USD" / "Price" — we
//                   match any header STARTING with "Price"
//   • Quantity    — contracts/shares (a.k.a. "Contracts"); used for the strategy baseline P&L
//   • Profit <ccy>/"P&L <ccy>"/"Net P&L <ccy>" — round-trip P&L (present on the EXIT row)
// The parser is tolerant: header matching is case-insensitive and trims whitespace; the exact
// currency suffix is ignored. If a required column is absent it throws a clear error naming it.
//
// Batch B (v2): shorts are now traded, so parseTradeList's DEFAULT is `sides: "both"` (short
// entries become SELL signals — see tests/unit/backtest.shorts.test.ts). These v1 tests pin the
// long-only filter explicitly with `sides: "long"`; their assertions are unchanged.

import { describe, it, expect } from "bun:test";
import { parseTradeList } from "../../src/backtest/ingest.ts";

const SECRET = "shared-secret";

// A minimal synthetic export: two long round-trips + one short round-trip, each as a
// paired Entry/Exit. TradingView orders rows newest-first; we include that to prove the
// parser sorts the emitted signals chronologically.
const CSV = [
  `Trade #,Type,Date/Time,Signal,Price INR,Quantity,Net P&L INR`,
  // Trade 3 (short) — must be DROPPED from BasTrade signals, counted in strategy baseline.
  `3,Exit Short,2026-05-22 14:00:00,Exit,495,10,50`,
  `3,Entry Short,2026-05-22 13:30:00,Short,500,10,`,
  // Trade 2 (long) — newest long, listed before trade 1.
  `2,Exit Long,2026-05-22 12:15:00,TP,612,5,60`,
  `2,Entry Long,2026-05-22 11:00:00,BUY,600,5,`,
  // Trade 1 (long) — oldest.
  `1,Exit Long,2026-05-22 10:30:00,SL,99,10,-10`,
  `1,Entry Long,2026-05-22 10:00:00,BUY,100,10,`,
].join("\n");

describe("parseTradeList — TradingView Strategy Tester export", () => {
  it("emits LONG entries only as chronological BacktestSignals (shorts dropped)", () => {
    const r = parseTradeList(CSV, { secret: SECRET, symbol: "AAA", sides: "long" });

    // Two long entries → two BUY signals; the one short entry is dropped.
    expect(r.signals).toHaveLength(2);
    expect(r.signals.every((s) => s.action === "BUY")).toBe(true);
    expect(r.signals.every((s) => s.symbol === "AAA")).toBe(true);
    expect(r.signals.every((s) => s.secret === SECRET)).toBe(true);

    // Chronologically sorted by entry time (trade 1 before trade 2), regardless of CSV order.
    expect(r.signals[0]!.barTime).toContain("2026-05-22");
    expect(r.signals[0]!.price).toBe(100);
    expect(r.signals[1]!.price).toBe(600);
    const t0 = new Date(r.signals[0]!.barTime).getTime();
    const t1 = new Date(r.signals[1]!.barTime).getTime();
    expect(t1).toBeGreaterThan(t0);
  });

  it("reports how many SHORT round-trips were dropped (long-only)", () => {
    const r = parseTradeList(CSV, { secret: SECRET, symbol: "AAA", sides: "long" });
    expect(r.shortsDropped).toBe(1);
    expect(r.longCount).toBe(2);
  });

  it("captures the strategy's own LONG trades (entry/exit time+price, qty, P&L)", () => {
    const r = parseTradeList(CSV, { secret: SECRET, symbol: "AAA", sides: "long" });
    expect(r.strategyTrades).toHaveLength(2);
    const byEntry = [...r.strategyTrades].sort(
      (a, b) => new Date(a.entryTime).getTime() - new Date(b.entryTime).getTime(),
    );
    const first = byEntry[0]!;
    expect(first.direction).toBe("long");
    expect(first.entryPrice).toBe(100);
    expect(first.exitPrice).toBe(99);
    expect(first.qty).toBe(10);
    expect(first.pnl).toBe(-10);
    const second = byEntry[1]!;
    expect(second.entryPrice).toBe(600);
    expect(second.exitPrice).toBe(612);
    expect(second.pnl).toBe(60);
  });

  it("tolerates a 'Price' header with no currency suffix and a 'Profit' P&L column", () => {
    const csv = [
      `Trade #,Type,Date/Time,Price,Contracts,Profit`,
      `1,Exit Long,2026-05-22 10:30:00,102,5,10`,
      `1,Entry Long,2026-05-22 10:00:00,100,5,`,
    ].join("\n");
    const r = parseTradeList(csv, { secret: SECRET, symbol: "BBB" });
    expect(r.signals).toHaveLength(1);
    expect(r.signals[0]!.price).toBe(100);
    expect(r.strategyTrades[0]!.qty).toBe(5);
    expect(r.strategyTrades[0]!.pnl).toBe(10);
  });

  it("is tolerant of header case/whitespace and quoted thousands-separated numbers", () => {
    const csv = [
      ` trade # , TYPE , date/time , Price USD , Qty , Net P&L USD `,
      `1,Exit Long,2026-05-22 10:30:00,"1,212.50",5,"1,062.50"`,
      `1,Entry Long,2026-05-22 10:00:00,"1,000.00",5,`,
    ].join("\n");
    const r = parseTradeList(csv, { secret: SECRET, symbol: "CCC" });
    expect(r.signals).toHaveLength(1);
    expect(r.signals[0]!.price).toBe(1000);
    expect(r.strategyTrades[0]!.exitPrice).toBe(1212.5);
    expect(r.strategyTrades[0]!.pnl).toBe(1062.5);
  });

  it("throws a clear error when a required column is missing", () => {
    const csv = [`Trade #,Type,Date/Time,Quantity`, `1,Entry Long,2026-05-22 10:00:00,5`].join("\n");
    expect(() => parseTradeList(csv, { secret: SECRET, symbol: "AAA", sides: "long" })).toThrow(/Price/i);
  });

  it("emits an idempotency-distinct barTime per entry (no accidental dedup)", () => {
    const r = parseTradeList(CSV, { secret: SECRET, symbol: "AAA", sides: "long" });
    const keys = new Set(r.signals.map((s) => s.barTime));
    expect(keys.size).toBe(r.signals.length);
  });
});

// ── REAL TradingView export format (the actual file we now have) ──────────────────────────
// The real "List of Trades" export differs from the assumed columns:
//   • a UTF-8 BOM precedes the first header cell;
//   • the id column is "Trade number" (not "Trade #");
//   • the timestamp column is "Date and time" (not "Date/Time");
//   • Type values are lowercase ("Entry long" / "Exit long" / "Entry short" / "Exit short");
//   • the quantity column is "Size (qty)" (not "Quantity"/"Contracts");
//   • the P&L column is "Net PnL INR" (not "Net P&L"/"Profit");
//   • each round-trip lists its EXIT row BEFORE its ENTRY row.
// This slice is copied verbatim from KK_..._NSE_KALYANKJIL_2026-06-15.csv (header + a long
// round-trip, a short round-trip, and the 2026-06-12 long), prefixed with the real ﻿ BOM.
const REAL_HEADER =
  "﻿Trade number,Type,Date and time,Signal,Price INR,Size (qty),Size (value),Net PnL INR,Net PnL %,Favorable excursion INR,Favorable excursion %,Adverse excursion INR,Adverse excursion %,Cumulative PnL INR,Cumulative PnL %";
const REAL_CSV = [
  REAL_HEADER,
  // Trade 1 (long) — exit row listed BEFORE entry row.
  `1,Exit long,2025-05-15 14:30,BUY EXIT,553.15,18,9909,47.7,0.48,87.3,0.88,-3.6,-0.04,47.7,0.05`,
  `1,Entry long,2025-05-15 13:35,BUY,550.5,18,9909,47.7,0.48,87.3,0.88,-3.6,-0.04,47.7,0.05`,
  // Trade 4 (short) — dropped from BasTrade signals, counted in shortsDropped.
  `4,Exit short,2025-05-19 15:25,SELL EXIT,560.85,17,9483.45,-51,-0.54,3.4,0.04,-51,-0.54,-32.2,-0.03`,
  `4,Entry short,2025-05-19 14:45,SELL,557.85,17,9483.45,-51,-0.54,3.4,0.04,-51,-0.54,-32.2,-0.03`,
  // Trade 264 (long) — the 2026-06-12 14:20 @ 342.95 BUY (exit row first).
  `264,Exit long,2026-06-12 15:25,Open,345.2,29,9945.55,65.25,0.66,81.2,0.82,-36.25,-0.36,385.25,0.39`,
  `264,Entry long,2026-06-12 14:20,BUY,342.95,29,9945.55,65.25,0.66,81.2,0.82,-36.25,-0.36,385.25,0.39`,
].join("\n");

describe("parseTradeList — REAL TradingView export columns (BOM, lowercase types, exit-first)", () => {
  it("parses the BOM-prefixed real header and extracts LONG entries (shorts dropped + counted)", () => {
    const r = parseTradeList(REAL_CSV, { secret: SECRET, symbol: "KALYANKJIL", sides: "long" });

    // Two long round-trips → two BUY signals; the one short is dropped.
    expect(r.signals).toHaveLength(2);
    expect(r.longCount).toBe(2);
    expect(r.shortsDropped).toBe(1);
    expect(r.signals.every((s) => s.action === "BUY")).toBe(true);
    expect(r.signals.every((s) => s.symbol === "KALYANKJIL")).toBe(true);
  });

  it("extracts the 2026-06-12 14:20 @ 342.95 BUY from an exit-before-entry pair", () => {
    const r = parseTradeList(REAL_CSV, { secret: SECRET, symbol: "KALYANKJIL", sides: "long" });
    const jun12 = r.signals.find((s) => s.barTime.startsWith("2026-06-12"));
    expect(jun12).toBeDefined();
    expect(jun12!.price).toBe(342.95);
    expect(jun12!.barTime).toBe("2026-06-12T14:20:00+05:30"); // entry leg, IST-normalized
    expect(jun12!.action).toBe("BUY");
  });

  it("reads qty from 'Size (qty)' and net P&L from 'Net PnL INR' for the long baseline", () => {
    const r = parseTradeList(REAL_CSV, { secret: SECRET, symbol: "KALYANKJIL", sides: "long" });
    const t264 = r.strategyTrades.find((t) => t.tradeNo === "264");
    expect(t264).toBeDefined();
    expect(t264!.qty).toBe(29); // Size (qty)
    expect(t264!.pnl).toBe(65.25); // Net PnL INR
    expect(t264!.entryPrice).toBe(342.95);
    expect(t264!.exitPrice).toBe(345.2);
    const t1 = r.strategyTrades.find((t) => t.tradeNo === "1");
    expect(t1!.qty).toBe(18);
    expect(t1!.pnl).toBe(47.7);
  });
});
