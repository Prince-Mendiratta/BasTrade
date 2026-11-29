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

import type { ScripMasterRow } from "./instruments.ts";

/** A scrip-master row with the extra fields NFO rows carry (all optional on the wire). */
export interface FuturesMasterRow extends ScripMasterRow {
  expiry?: string;
  lotsize?: string;
  instrumenttype?: string;
  strike?: string;
}

export interface FutureContract {
  exchange: "NFO";
  /** WebSocket 2.0 exchangeType (nse_fo). */
  exchangeType: 2;
  token: string;
  tradingsymbol: string;
  underlying: string;
  /** ISO date "YYYY-MM-DD" (IST trading date of expiry). */
  expiry: string;
  /** Units per lot. */
  lotSize: number;
  /** Tick in RUPEES (converted from the master's paise). */
  tickSize: number;
  instrumentType: "FUTIDX" | "FUTSTK";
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

/** Keep only the FUTIDX rows for `underlyings` — a few rows instead of the 38 MB master. */
export function extractFuturesRows(
  rows: readonly ScripMasterRow[],
  underlyings: readonly string[],
): FuturesMasterRow[] {
  const want = new Set(underlyings);
  const out: FuturesMasterRow[] = [];
  for (const r of rows as readonly FuturesMasterRow[]) {
    if (r.exch_seg !== "NFO" || r.instrumenttype !== "FUTIDX") continue;
    if (!want.has(r.name) || isNseTestRow(r)) continue;
    out.push({ ...r });
  }
  return out;
}

export interface PickFuturesOptions {
  underlying: string;
  /** Today's IST date "YYYY-MM-DD". A contract still trades on its expiry day. */
  today: string;
  /** How many contracts to return, nearest expiry first. Default 2 (near + next month). */
  count?: number;
}

/**
 * The nearest `count` unexpired index-futures contracts for `underlying`, sorted by expiry.
 * Rows with an unparseable expiry, lot size or tick are skipped (never guessed).
 */
export function pickIndexFutures(
  rows: readonly ScripMasterRow[],
  opts: PickFuturesOptions,
): FutureContract[] {
  const count = opts.count ?? 2;
  const out: FutureContract[] = [];
  for (const r of rows as readonly FuturesMasterRow[]) {
    if (r.exch_seg !== "NFO" || r.instrumenttype !== "FUTIDX") continue;
    if (r.name !== opts.underlying || isNseTestRow(r)) continue;
    const expiry = parseMasterExpiry(r.expiry);
    if (!expiry || expiry < opts.today) continue;
    const lotSize = Number(r.lotsize);
    const tickSize = Number(r.tick_size) / 100;
    if (!Number.isInteger(lotSize) || lotSize <= 0) continue;
    if (!Number.isFinite(tickSize) || tickSize <= 0) continue;
    out.push({
      exchange: "NFO",
      exchangeType: 2,
      token: r.token,
      tradingsymbol: r.symbol,
      underlying: r.name,
      expiry,
      lotSize,
      tickSize,
      instrumentType: "FUTIDX",
    });
  }
  out.sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0));
  return out.slice(0, count);
}
