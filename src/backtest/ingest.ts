// Batch B3.1 — Trade-list ingest (ADDITIVE, read-only; one-off backtest tooling).
//
// Turns a TradingView Strategy Tester "List of Trades" CSV export into the two things the
// backtest needs:
//   (a) normalized BasTrade BUY signals — LONG entries only, since BasTrade takes the
//       confirmed breakout-retest BUY (Condition 3) and is long-only (short trades are
//       dropped and counted) — as the {@link BacktestSignal}[] the B2 replay consumes; and
//   (b) the strategy's OWN long round-trips (entry/exit time+price, qty, net P&L) so the
//       reporter can show a BasTrade-vs-strategy baseline.
//
// It does no I/O (the runner reads the file and hands us the text) and is not wired into the
// production server.
//
// ── TradingView "List of Trades" export columns (TOLERANT parser) ─────────────────────────
// TradingView exports one ROW per leg, keyed by a `Type` column whose value (case-insensitive)
// is one of "Entry long" | "Exit long" | "Entry short" | "Exit short". The entry row and exit
// row of one round-trip share a trade id, and — in the REAL export — the EXIT row is listed
// BEFORE its ENTRY row, so legs are paired by id and identified by `Type`, never by row order.
// Header matching is case-insensitive, whitespace-trimmed, strips a leading UTF-8 BOM, and
// ignores the currency suffix. The logical columns and their accepted header aliases:
//   • Trade #  | Trade number                  — round-trip id (pairs Entry with Exit)
//   • Type                                      — Entry/Exit × long/short (long-only filter)
//   • Date/Time | Date and time                 — IST timestamp of that leg (entry → barTime)
//   • Price[ <ccy>] (e.g. "Price INR")          — fill price
//   • Quantity | Qty | Contracts | Size (qty)   — shares/contracts (strategy baseline only)
//   • [Net ](P&L|PnL|Profit)[ <ccy>]            — round-trip net P&L (carried on the EXIT row);
//                                                  e.g. "Net PnL INR" (the "%" twin is ignored)
// A required column that is absent throws an error naming it, so a mismatched export fails
// loudly.
//
// The aliases above were confirmed against the REAL NSE/KALYANKJIL export (which adds a BOM,
// uses lowercase Type values, and lists the exit leg first). The resolver stays deliberately
// broad; if a future export still fails, the thrown error names the missing logical column.

import type { BacktestSignal } from "./replay.ts";

export type TradeDirection = "long" | "short";

/** One strategy round-trip reconstructed from a paired Entry/Exit. */
export interface StrategyTrade {
  tradeNo: string;
  direction: TradeDirection;
  entryTime: string; // ISO-ish timestamp from the export's Date/Time (entry leg)
  entryPrice: number;
  exitTime: string; // Date/Time of the exit leg
  exitPrice: number;
  qty: number;
  pnl: number; // net P&L for the round-trip (from the exit leg)
}

export interface ParseTradeListOptions {
  /** Webhook shared secret to stamp on each emitted BUY signal (so decide()'s secret gate passes). */
  secret: string;
  /** The instrument symbol these trades belong to (the export has no symbol column). */
  symbol: string;
  /** Optional strategy attribution tag stamped on each signal (metadata only). */
  strategyId?: string | null;
}

/** A SHORT round-trip dropped by the long-only filter, kept only for date-window reporting. */
export interface DroppedShort {
  tradeNo: string;
  /** IST-normalized entry timestamp (empty if the export had no entry leg for the short). */
  entryTime: string;
}

export interface ParseTradeListResult {
  /** LONG entries as BasTrade BUY signals, sorted chronologically by entry time. */
  signals: BacktestSignal[];
  /** The strategy's own LONG round-trips (the BasTrade-vs-strategy baseline). */
  strategyTrades: StrategyTrade[];
  /** Count of LONG round-trips parsed (== signals.length). */
  longCount: number;
  /** Count of SHORT round-trips dropped (long-only v1). */
  shortsDropped: number;
  /**
   * The SHORT round-trips that were dropped, each with its IST entry time — so a multi-day
   * runner can count how many fell inside a date window. `droppedShorts.length === shortsDropped`.
   */
  droppedShorts: DroppedShort[];
}

/** A single export row, decomposed into the logical fields we consume. */
interface LegRow {
  tradeNo: string;
  kind: "entry" | "exit";
  direction: TradeDirection;
  time: string;
  price: number;
  qty: number;
  pnl: number; // 0 on entry rows; the round-trip P&L on exit rows
}

/** Parse a TradingView "List of Trades" CSV export. See the module header for the contract. */
export function parseTradeList(
  csv: string,
  opts: ParseTradeListOptions,
): ParseTradeListResult {
  const rows = parseCsv(csv);
  if (rows.length < 2) {
    throw new Error("parseTradeList: export has no data rows (need a header + at least one trade)");
  }
  const header = rows[0]!;
  const cols = resolveColumns(header);

  const legs: LegRow[] = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.every((c) => c.trim() === "")) continue; // skip blank lines
    const typeRaw = cell(row, cols.type).trim().toLowerCase();
    const parsed = parseType(typeRaw);
    if (!parsed) continue; // unrecognised row type → ignore (tolerant)
    legs.push({
      tradeNo: cell(row, cols.tradeNo).trim(),
      kind: parsed.kind,
      direction: parsed.direction,
      time: cell(row, cols.time).trim(),
      price: parseNum(cell(row, cols.price)),
      qty: cols.qty >= 0 ? parseNum(cell(row, cols.qty)) : Number.NaN,
      pnl: cols.pnl >= 0 ? parseNumOrZero(cell(row, cols.pnl)) : 0,
    });
  }

  // Pair entry+exit legs by trade number.
  const byTrade = new Map<string, { entry?: LegRow; exit?: LegRow; direction: TradeDirection }>();
  for (const leg of legs) {
    const slot = byTrade.get(leg.tradeNo) ?? { direction: leg.direction };
    slot.direction = leg.direction;
    if (leg.kind === "entry") slot.entry = leg;
    else slot.exit = leg;
    byTrade.set(leg.tradeNo, slot);
  }

  const strategyTrades: StrategyTrade[] = [];
  const droppedShorts: DroppedShort[] = [];
  for (const [tradeNo, slot] of byTrade) {
    if (slot.direction === "short") {
      // A short round-trip is counted as dropped once (regardless of which legs are present).
      // Keep its IST entry time so a date-windowed runner can count shorts within [from,to].
      droppedShorts.push({ tradeNo, entryTime: slot.entry ? toIstTimestamp(slot.entry.time) : "" });
      continue;
    }
    const { entry, exit } = slot;
    if (!entry) continue; // an exit with no entry is unusable for the baseline; skip it
    // Timestamps are normalized to an explicit IST offset (B3 fix #1): TradingView Date/Time
    // cells are offset-less, and a naive parse on the UTC production host would shift them 5.5h.
    strategyTrades.push({
      tradeNo,
      direction: "long",
      entryTime: toIstTimestamp(entry.time),
      entryPrice: entry.price,
      exitTime: toIstTimestamp(exit?.time ?? entry.time),
      exitPrice: exit?.price ?? entry.price,
      qty: Number.isFinite(entry.qty) ? entry.qty : exit?.qty ?? 0,
      pnl: exit?.pnl ?? 0,
    });
  }

  // BasTrade signals = the LONG entries, sorted chronologically by entry time. entryTime is
  // already IST-normalized above, so barTime carries an explicit +05:30 and parses identically
  // on any host — critically the UTC production host (otherwise: outside_hours → empty backtest).
  const signals: BacktestSignal[] = strategyTrades
    .slice()
    .sort((a, b) => new Date(a.entryTime).getTime() - new Date(b.entryTime).getTime())
    .map((t) => ({
      secret: opts.secret,
      symbol: opts.symbol,
      price: t.entryPrice,
      barTime: t.entryTime,
      action: "BUY" as const,
      strategyId: opts.strategyId ?? null,
    }));

  return {
    signals,
    strategyTrades,
    longCount: strategyTrades.length,
    shortsDropped: droppedShorts.length,
    droppedShorts,
  };
}

interface ColumnIndex {
  tradeNo: number;
  type: number;
  time: number;
  price: number;
  qty: number; // -1 if absent (optional for signals; needed for a faithful baseline)
  pnl: number; // -1 if absent
}

/** Locate the columns we need by tolerant header matching; throw naming any missing required one. */
function resolveColumns(header: readonly string[]): ColumnIndex {
  // The real export prefixes the first header cell with a UTF-8 BOM (U+FEFF); strip it so the
  // first column ("Trade number") matches. Then trim/lowercase for case-insensitive matching.
  const norm = header.map((h) => h.replace(/^﻿/, "").trim().toLowerCase());
  const find = (pred: (h: string) => boolean): number => norm.findIndex(pred);

  // Trade id: assumed "Trade #" / variants, plus the REAL export's "Trade number".
  const tradeNo = find(
    (h) =>
      h.startsWith("trade #") || h === "trade#" || h === "trade no" || h === "trade number" || h === "#",
  );
  const type = find((h) => h === "type");
  // Timestamp: assumed "Date/Time" / variants, plus the REAL export's "Date and time".
  const time = find(
    (h) =>
      h.startsWith("date/time") || h === "date and time" || h === "date" || h === "time" || h === "datetime",
  );
  const price = find((h) => h === "price" || h.startsWith("price "));
  // Quantity: assumed "Quantity"/"Qty"/"Contracts", plus the REAL export's "Size (qty)".
  const qty = find(
    (h) =>
      h === "quantity" ||
      h === "qty" ||
      h === "contracts" ||
      h === "size (qty)" ||
      h.startsWith("quantity") ||
      h.startsWith("contracts"),
  );
  // Profit / P&L / Net P&L (assumed), plus the REAL export's "Net PnL INR" — with or without a
  // currency suffix. (The "%" columns like "Net PnL %" are excluded: handled by suffix matching.)
  const pnl = find(
    (h) =>
      h === "profit" ||
      h.startsWith("profit") ||
      h === "p&l" ||
      h.startsWith("p&l") ||
      h.startsWith("net p&l") ||
      h.startsWith("net profit") ||
      h === "net pnl" ||
      h.startsWith("net pnl inr") ||
      (h.startsWith("net pnl") && !h.includes("%")) ||
      h === "pnl" ||
      (h.startsWith("pnl") && !h.includes("%")),
  );

  const missing: string[] = [];
  if (tradeNo < 0) missing.push("Trade # / Trade number");
  if (type < 0) missing.push("Type");
  if (time < 0) missing.push("Date/Time / Date and time");
  if (price < 0) missing.push("Price");
  if (missing.length > 0) {
    throw new Error(
      `parseTradeList: missing required column(s): ${missing.join(", ")}. ` +
        `Got header [${header.map((h) => h.replace(/^﻿/, "").trim()).join(", ")}]. ` +
        `Expected a TradingView "List of Trades" export ` +
        `(Trade #/Trade number, Type, Date/Time/Date and time, Price[, Size (qty), Net PnL]).`,
    );
  }
  return { tradeNo, type, time, price, qty, pnl };
}

/** Classify a `Type` cell into {kind, direction}; null if unrecognised. */
function parseType(typeLower: string): { kind: "entry" | "exit"; direction: TradeDirection } | null {
  const isEntry = typeLower.includes("entry");
  const isExit = typeLower.includes("exit");
  const isLong = typeLower.includes("long");
  const isShort = typeLower.includes("short");
  if (!isEntry && !isExit) return null;
  if (!isLong && !isShort) return null;
  return {
    kind: isEntry ? "entry" : "exit",
    direction: isLong ? "long" : "short",
  };
}

function cell(row: readonly string[], idx: number): string {
  return idx >= 0 && idx < row.length ? row[idx]! : "";
}

/**
 * Normalize a trade-list Date/Time cell to an explicit-IST ISO string (B3 fix #1).
 *
 * TradingView "List of Trades" cells are offset-less ("YYYY-MM-DD HH:MM[:SS]"). We stamp an
 * explicit "+05:30" so the value parses to the SAME instant on any host — critically the UTC
 * production host, where a naive parse would read 10:00 IST as 10:00 UTC (= 15:30 IST) and
 * decide() would skip it as outside_hours. A cell that ALREADY has an offset/Z (or epoch
 * seconds) is passed through unchanged.
 */
export function toIstTimestamp(raw: string): string {
  const ts = raw.trim();
  if (ts === "") return ts;
  // Already has a timezone designator (Z / ±HH:MM / ±HHMM / ±HH) or is epoch seconds → leave it.
  if (/[zZ]$|[+-]\d{2}:?\d{2}$|[+-]\d{2}$/.test(ts) || /^\d+$/.test(ts)) return ts;
  const m = ts.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return ts; // unexpected shape → leave as-is (parseTs has its own IST fallback)
  const [, y, mo, d, h, mi, s] = m;
  return `${y}-${mo}-${d}T${h}:${mi}:${s ?? "00"}+05:30`;
}

/** Parse a numeric cell, stripping quotes, thousands separators, currency symbols and spaces. */
function parseNum(raw: string): number {
  const cleaned = raw.replace(/[",\s₹$€£]/g, "");
  if (cleaned === "") return Number.NaN;
  return Number(cleaned);
}

/** Like parseNum but blank/NaN → 0 (for an empty P&L cell on an entry leg). */
function parseNumOrZero(raw: string): number {
  const n = parseNum(raw);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Minimal RFC-4180-ish CSV parser: handles double-quoted fields (with embedded commas and
 * "" escapes) and \n / \r\n line endings. Enough for a TradingView export; no streaming.
 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\r") {
      // swallow; the following \n (if any) closes the row
    } else {
      field += ch;
    }
  }
  // Flush the trailing field/row (file may not end with a newline).
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}
