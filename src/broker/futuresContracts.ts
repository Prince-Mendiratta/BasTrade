// T0b / F0 — index-futures contracts from the scrip master (OpenAPIScripMaster.json).
//
// Live-file facts (docs/research/2026-11-28-algo/06-futures.md §2.2):
//   exch_seg "NFO", instrumenttype "FUTIDX" (index) / "FUTSTK" (stock), name = underlying,
//   symbol "<NAME><DD><MMM><YY>FUT", expiry "DDMMMYYYY" upper case, lotsize in UNITS,
//   tick_size in PAISE (NIFTY "10.000000" = ₹0.10), strike "-1.000000".
//   NSE test instruments named "0x1NSETEST…" must be filtered out.
// WebSocket 2.0 exchangeType for nse_fo is 2 (§2.6).
//
// Used by the tick recorder (record the near + next NIFTY futures every market day) and the
// live canary's NFO mode. NOT used by the trading path (futures trading is F1–F4).
//
// MCX M3b — generalised to MCX commodity futures so the recorder and the canary can name them:
//   • a futures NAME is a bare NFO underlying ("NIFTY", exactly as before) or an MCX key
//     "MCX:<underlying>" (parseFuturesName);
//   • MCX rows are exch_seg "MCX" + instrumenttype "FUTCOM" — never the NCO rows sharing the name
//     (02 §1.7), never options, never the MCX index future — WebSocket exchangeType 5 (mcx_fo);
//   • every NFO answer is unchanged (pickIndexFutures stays NFO-only; bare names stay NFO).
// The TRADING path resolves MCX contracts through the instrument resolver (instruments.ts, M3a's
// spec-validated master), never through this module.

import type { ScripMasterRow } from "./instruments.ts";

/** A scrip-master row with the extra fields NFO rows carry (all optional on the wire). */
export interface FuturesMasterRow extends ScripMasterRow {
  expiry?: string;
  lotsize?: string;
  instrumenttype?: string;
  strike?: string;
}

/** The futures exchanges this module names, and their WebSocket 2.0 exchangeType (nse_fo 2, mcx_fo 5). */
export type FuturesExchange = "NFO" | "MCX";
export const FUTURES_EXCHANGE_TYPE: Readonly<Record<FuturesExchange, 2 | 5>> = Object.freeze({ NFO: 2, MCX: 5 });

/** The instrument type held per exchange: NFO index futures, MCX commodity futures. */
const HELD_TYPE: Readonly<Record<FuturesExchange, "FUTIDX" | "FUTCOM">> = { NFO: "FUTIDX", MCX: "FUTCOM" };

export interface FutureContract {
  exchange: FuturesExchange;
  /** WebSocket 2.0 exchangeType (nse_fo 2, mcx_fo 5). */
  exchangeType: 2 | 5;
  token: string;
  tradingsymbol: string;
  underlying: string;
  /** ISO date "YYYY-MM-DD" (IST trading date of expiry). */
  expiry: string;
  /** Units per lot. */
  lotSize: number;
  /** Tick in RUPEES (converted from the master's paise). */
  tickSize: number;
  instrumentType: "FUTIDX" | "FUTSTK" | "FUTCOM";
}

/** "NIFTY" → NFO NIFTY (as before); "MCX:CRUDEOIL" → MCX CRUDEOIL. */
export function parseFuturesName(name: string): { exchange: FuturesExchange; underlying: string } {
  return name.startsWith("MCX:") ? { exchange: "MCX", underlying: name.slice(4) } : { exchange: "NFO", underlying: name };
}

/** A held futures row of `exchange` (NFO FUTIDX / MCX FUTCOM), never an exchange test instrument. */
function isHeldFuturesRow(r: FuturesMasterRow, exchange: FuturesExchange): boolean {
  if (r.exch_seg !== exchange || r.instrumenttype !== HELD_TYPE[exchange]) return false;
  return exchange === "NFO" ? !isNseTestRow(r) : !r.name.endsWith("NSETEST");
}

const MONTHS: Record<string, string> = {
  JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06",
  JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12",
};
const EXPIRY_RE = /^(\d{2})([A-Za-z]{3})(\d{4})$/;

/** "29DEC2026" → "2026-12-29"; anything else → null. */
export function parseMasterExpiry(raw: string | undefined): string | null {
  if (!raw) return null;
  const m = EXPIRY_RE.exec(raw.trim());
  if (!m) return null;
  const month = MONTHS[m[2]!.toUpperCase()];
  if (!month) return null;
  return `${m[3]}-${month}-${m[1]}`;
}

/** NSE's test instruments ("0x1NSETEST…") appear in the live master and must never be used. */
export function isNseTestRow(row: ScripMasterRow): boolean {
  return row.name.startsWith("0x1NSETEST") || row.symbol.startsWith("0x1NSETEST");
}

/**
 * Keep only the futures rows for `underlyings` — a few rows instead of the 38 MB master. A bare name
 * keeps its NFO FUTIDX rows (as before); "MCX:<underlying>" keeps its MCX FUTCOM rows.
 */
export function extractFuturesRows(
  rows: readonly ScripMasterRow[],
  underlyings: readonly string[],
): FuturesMasterRow[] {
  const want: Record<FuturesExchange, Set<string>> = { NFO: new Set(), MCX: new Set() };
  for (const n of underlyings) {
    const f = parseFuturesName(n);
    want[f.exchange].add(f.underlying);
  }
  const out: FuturesMasterRow[] = [];
  for (const r of rows as readonly FuturesMasterRow[]) {
    const ex = r.exch_seg === "NFO" || r.exch_seg === "MCX" ? r.exch_seg : null;
    if (ex === null || !want[ex].has(r.name) || !isHeldFuturesRow(r, ex)) continue;
    out.push({ ...r });
  }
  return out;
}

export interface PickFuturesOptions {
  /** MCX M3b — pickFutures only: the exchange. Default "NFO". */
  exchange?: FuturesExchange;
  /** The bare underlying ("NIFTY", "CRUDEOIL"). */
  underlying: string;
  /** Today's IST date "YYYY-MM-DD". A contract still trades on its expiry day. */
  today: string;
  /** How many contracts to return, nearest expiry first. Default 2 (near + next month). */
  count?: number;
}

/**
 * The nearest `count` unexpired NFO index-futures contracts for `underlying`, sorted by expiry.
 * Rows with an unparseable expiry, lot size or tick are skipped (never guessed).
 */
export function pickIndexFutures(
  rows: readonly ScripMasterRow[],
  opts: PickFuturesOptions,
): FutureContract[] {
  return pickFutures(rows, { ...opts, exchange: "NFO" });
}

/**
 * MCX M3b — the nearest `count` unexpired futures contracts of `opts.exchange` (default NFO) for
 * `underlying`, sorted by expiry: NFO FUTIDX or MCX FUTCOM. Rows with an unparseable expiry, lot size
 * or tick are skipped (never guessed). MCX rows are NOT validated against the spec table here (the
 * recorder and canary only name contracts; trading uses the instrument resolver).
 */
export function pickFutures(
  rows: readonly ScripMasterRow[],
  opts: PickFuturesOptions,
): FutureContract[] {
  const exchange = opts.exchange ?? "NFO";
  const count = opts.count ?? 2;
  const out: FutureContract[] = [];
  for (const r of rows as readonly FuturesMasterRow[]) {
    if (r.name !== opts.underlying || !isHeldFuturesRow(r, exchange)) continue;
    const expiry = parseMasterExpiry(r.expiry);
    if (!expiry || expiry < opts.today) continue;
    const lotSize = Number(r.lotsize);
    const tickSize = Number(r.tick_size) / 100;
    if (!Number.isInteger(lotSize) || lotSize <= 0) continue;
    if (!Number.isFinite(tickSize) || tickSize <= 0) continue;
    out.push({
      exchange,
      exchangeType: FUTURES_EXCHANGE_TYPE[exchange],
      token: r.token,
      tradingsymbol: r.symbol,
      underlying: r.name,
      expiry,
      lotSize,
      tickSize,
      instrumentType: HELD_TYPE[exchange],
    });
  }
  out.sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0));
  return out.slice(0, count);
}
