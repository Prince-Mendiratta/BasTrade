// Batch B1 — Angel One historical candle fetch (ADDITIVE, read-only).
//
// This module adds a `getCandleData` capability on the lean SmartAPI REST path and a thin
// `fetchDayCandles` helper for the one-off backtest replay (docs/plans/2026-06-14-backtest-replay.md).
// It is NOT wired into the production server, the order manager, the webhook, or `decide()`.
// It only READS market data, reusing the existing `SmartApiRest` (headers, JWT auth, and the
// `{status, errorcode}` → `BrokerError` contract — research §8). No live-trading behavior changes.
//
// ── Endpoint / contract source ───────────────────────────────────────────────
// The research doc `docs/research/angelone-smartapi.md` documents auth, orders, LTP, the
// instrument master, and the WebSocket feed — but NOT the historical-candle endpoint. So the
// shape below follows the documented public SmartAPI `getCandleData` contract:
//   POST /rest/secure/angelbroking/historical/v1/getCandleData
//   body: { exchange, symboltoken, interval, fromdate, todate }
//   interval token e.g. "ONE_MINUTE" (others: THREE_MINUTE, FIVE_MINUTE, ... ONE_DAY)
//   date format: "yyyy-MM-dd HH:mm" in IST
//   data: array of [timestamp, open, high, low, close, volume] tuples
// ⚠️ NEEDS LIVE CONFIRMATION (Phase-0): the exact endpoint PATH and interval-token spelling
// are not in our research doc — verify against the SmartAPI portal before a real run. The path
// is isolated as the `CANDLE_DATA_PATH` constant so confirmation is a one-line change.

import type { SmartApiRest } from "./smartApiRest.ts";
import type { InstrumentResolver } from "./instruments.ts";

/**
 * SmartAPI historical-candle endpoint path. ⚠️ Confirm against the live SmartAPI portal
 * (not in the research doc) — isolated here so a correction is a single-constant edit.
 */
export const CANDLE_DATA_PATH = "/rest/secure/angelbroking/historical/v1/getCandleData";

/** SmartAPI candle interval tokens (the ones we care about; the API supports more). */
export type CandleInterval =
  | "ONE_MINUTE"
  | "THREE_MINUTE"
  | "FIVE_MINUTE"
  | "TEN_MINUTE"
  | "FIFTEEN_MINUTE"
  | "THIRTY_MINUTE"
  | "ONE_HOUR"
  | "ONE_DAY";

/** Request body for the SmartAPI getCandleData call. */
export interface CandleDataRequest {
  /** "NSE" | "BSE" (SmartAPI accepts NFO etc. too; equity v1 uses NSE/BSE). */
  exchange: string;
  /** Numeric instrument token as a string, e.g. "2885". */
  symboltoken: string;
  interval: CandleInterval;
  /** IST window start, "yyyy-MM-dd HH:mm". */
  fromdate: string;
  /** IST window end, "yyyy-MM-dd HH:mm". */
  todate: string;
}

/** A parsed OHLCV candle. `timestamp` is the broker's ISO-with-offset string (IST). */
export interface Candle {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** Raw SmartAPI candle row: [timestamp, open, high, low, close, volume]. */
type RawCandleRow = [string, number | string, number | string, number | string, number | string, number | string];

/**
 * Fetch historical OHLCV candles via the SmartAPI getCandleData endpoint.
 *
 * Reuses the existing `SmartApiRest.post` so the required headers, JWT bearer, and the
 * `status:false` → `BrokerError` contract all come for free (research §8). On success the
 * `[ts,o,h,l,c,v]` tuple envelope is parsed into a typed `Candle[]`; numeric fields are
 * coerced defensively (the broker has been observed to return numbers-as-strings).
 */
export async function getCandleData(
  rest: SmartApiRest,
  req: CandleDataRequest,
): Promise<Candle[]> {
  const rows = await rest.post<RawCandleRow[] | null>(CANDLE_DATA_PATH, req);
  if (!rows) return [];
  return rows.map((r) => ({
    timestamp: String(r[0]),
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
    volume: Number(r[5]),
  }));
}

/** Default NSE equity cash session (IST), per the locked v1 trading window. */
const DEFAULT_SESSION_START = "09:15";
const DEFAULT_SESSION_END = "15:30";
const DEFAULT_BUFFER_MINUTES = 0;

export interface FetchDayCandlesArgs {
  rest: SmartApiRest;
  resolver: InstrumentResolver;
  /** Alert ticker, e.g. "RELIANCE" — resolved to its symboltoken/exchange. */
  symbol: string;
  /** Trading day, "yyyy-MM-dd" (IST). */
  date: string;
  /** Candle interval; defaults to ONE_MINUTE. */
  interval?: CandleInterval;
  /** Session start "HH:mm" (IST); defaults to 09:15. */
  sessionStart?: string;
  /** Session end "HH:mm" (IST); defaults to 15:30. */
  sessionEnd?: string;
  /** Symmetric buffer in minutes widening the window on both ends; defaults to 0. */
  bufferMinutes?: number;
}

/**
 * Thin convenience helper for the backtest runner: resolve a symbol to its SmartAPI
 * `symboltoken`/`exchange` via the instrument-master resolver, then fetch that day's candles
 * over the (optionally buffered) trading session. Pure plumbing around `getCandleData` — it
 * adds no trading logic.
 */
export async function fetchDayCandles(args: FetchDayCandlesArgs): Promise<Candle[]> {
  const inst = args.resolver.resolve(args.symbol);
  const interval = args.interval ?? "ONE_MINUTE";
  const buffer = args.bufferMinutes ?? DEFAULT_BUFFER_MINUTES;
  const fromdate = `${args.date} ${shiftHm(args.sessionStart ?? DEFAULT_SESSION_START, -buffer)}`;
  const todate = `${args.date} ${shiftHm(args.sessionEnd ?? DEFAULT_SESSION_END, buffer)}`;
  return getCandleData(args.rest, {
    exchange: inst.exchange,
    symboltoken: inst.symboltoken,
    interval,
    fromdate,
    todate,
  });
}

/** Shift an "HH:mm" clock time by `deltaMinutes` (can be negative), clamped to [00:00, 23:59]. */
function shiftHm(hm: string, deltaMinutes: number): string {
  const [hStr, mStr] = hm.split(":");
  const total = Number(hStr) * 60 + Number(mStr) + deltaMinutes;
  const clamped = Math.max(0, Math.min(23 * 60 + 59, total));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${pad2(h)}:${pad2(m)}`;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}
