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
// ── Expected TradingView "List of Trades" export columns (TOLERANT parser) ────────────────
// TradingView exports one ROW per leg, keyed by a `Type` column whose value is one of
//   "Entry Long" | "Exit Long" | "Entry Short" | "Exit Short"
// The entry row and exit row of one round-trip share a `Trade #`. Columns we read (header
// matching is case-insensitive, whitespace-trimmed, and ignores the currency suffix):
//   • Trade #                      — round-trip id (pairs an Entry row with its Exit row)
//   • Type                         — Entry/Exit × Long/Short (drives long-only filtering)
//   • Date/Time                    — IST timestamp of that leg (entry → signal barTime)
//   • Price[ <ccy>]                — fill price; header may be "Price", "Price INR", "Price USD"
//   • Quantity / Contracts / Qty   — shares/contracts (strategy baseline only)
//   • [Net ]P&L|Profit[ <ccy>]     — round-trip net P&L (carried on the EXIT row)
// A required column that is absent throws an error naming it, so a mismatched export fails
// loudly (the real export is the confirmation — flag clearly if the columns differ).
//
// ⚠️ CONFIRM AGAINST THE REAL EXPORT: TradingView occasionally renames headers (e.g. "Profit"
// vs "Net Profit", "Contracts" vs "Quantity") and the timestamp formatting depends on the
// chart's session/timezone. The header resolver below is deliberately broad; if a real export
// still fails, the thrown error names the missing logical column to fix.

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

export interface ParseTradeListResult {
  /** LONG entries as BasTrade BUY signals, sorted chronologically by entry time. */
  signals: BacktestSignal[];
  /** The strategy's own LONG round-trips (the BasTrade-vs-strategy baseline). */
  strategyTrades: StrategyTrade[];
  /** Count of LONG round-trips parsed (== signals.length). */
  longCount: number;
  /** Count of SHORT round-trips dropped (long-only v1). */
  shortsDropped: number;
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
  let shortsDropped = 0;
  for (const [tradeNo, slot] of byTrade) {
    if (slot.direction === "short") {
      // A short round-trip is counted as dropped once (regardless of which legs are present).
      shortsDropped++;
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
    shortsDropped,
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
  const norm = header.map((h) => h.trim().toLowerCase());
  const find = (pred: (h: string) => boolean): number => norm.findIndex(pred);

  const tradeNo = find((h) => h.startsWith("trade #") || h === "trade#" || h === "trade no" || h === "#");
  const type = find((h) => h === "type");
  const time = find((h) => h.startsWith("date/time") || h === "date" || h === "time" || h === "datetime");
  const price = find((h) => h === "price" || h.startsWith("price "));
  const qty = find(
    (h) => h === "quantity" || h === "qty" || h === "contracts" || h.startsWith("quantity") || h.startsWith("contracts"),
  );
  // Profit / P&L / Net P&L, with or without a currency suffix.
  const pnl = find(
    (h) =>
      h === "profit" ||
      h.startsWith("profit") ||
      h === "p&l" ||
      h.startsWith("p&l") ||
      h.startsWith("net p&l") ||
      h.startsWith("net profit"),
  );

  const missing: string[] = [];
  if (tradeNo < 0) missing.push("Trade #");
  if (type < 0) missing.push("Type");
  if (time < 0) missing.push("Date/Time");
  if (price < 0) missing.push("Price");
  if (missing.length > 0) {
    throw new Error(
      `parseTradeList: missing required column(s): ${missing.join(", ")}. ` +
        `Got header [${header.map((h) => h.trim()).join(", ")}]. ` +
        `Expected a TradingView "List of Trades" export (Trade #, Type, Date/Time, Price[, Quantity, Net P&L]).`,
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
