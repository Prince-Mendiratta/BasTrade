// MCX M9a — MCX historical candles for the backtest: fetch planning (pure) and a chunked, paced
// fetcher around an injected transport (the runner passes getCandleData; tests pass a fake).
//
// Facts (docs/research/2026-12-03-mcx/02-angel-tradingview-mcx.md §6, §2.3, §9):
//   • getCandleData takes exchange "MCX" with the same intervals as NSE.
//   • ONE_MINUTE requests are capped at 8,000 rows ("restricted to 8000 records"), so one request
//     covers about 9 MCX trading days of 09:00–23:55 (≈ 895 bars), not the documented 30. One user
//     saw a 2,000-row cap: the cap is a parameter (--max-rows-per-request), and a response that
//     looks cut is refused, never silently used.
//   • There is NO history for expired contracts: an expired (or master-less) contract is refused
//     without a request — use recorded candles.
//   • Rate-limit 403s (AB1021) are common: every request is paced, with one retry after a pause.
//
// The MCX session per date (open/close: 09:00–23:30 or 23:55 by US DST, 17:00 opens on evening-only
// holidays, a 17:00 close on morning-only ones) is a parameter (`sessionOf`): the CLI passes M2's MCX
// calendar with the run's overrides (mcxRun.ts:mcxDayTimesFor).

import type { Candle, CandleDataRequest, CandleInterval } from "../broker/candles.ts";
import type { DayCandleFetch } from "./multiday.ts";
import type { McxBacktestContract } from "./mcxContracts.ts";
import type { McxContractDayFetch } from "./mcxReplay.ts";

/** Angel's ONE_MINUTE row cap per getCandleData request (02 §6 [M12]). */
export const MCX_MAX_ROWS_PER_REQUEST = 8000;
/** The refusal for an expired contract (02 §6: no history for expired F&O contracts). */
export const MCX_EXPIRED_HISTORY = "no history for expired MCX contracts: use recorded data";
/** A response whose first / last bar is this many minutes inside the session is treated as cut. */
export const TRUNCATION_SLACK_MIN = 30;

/** One date's MCX session, IST "HH:MM". */
export interface McxSession {
  open: string;
  close: string;
}
/** The session of a date, or null when MCX is closed. */
export type McxSessionOf = (date: string) => McxSession | null;

const INTERVAL_MIN: Record<CandleInterval, number> = {
  ONE_MINUTE: 1,
  THREE_MINUTE: 3,
  FIVE_MINUTE: 5,
  TEN_MINUTE: 10,
  FIFTEEN_MINUTE: 15,
  THIRTY_MINUTE: 30,
  ONE_HOUR: 60,
  ONE_DAY: 1440,
};

const hm = (s: string): number => {
  const [h = "0", m = "0"] = s.split(":");
  return Number(h) * 60 + Number(m);
};

/** Bars a session can return at `interval`, both ends counted (an upper bound). */
export function sessionRows(s: McxSession, interval: CandleInterval = "ONE_MINUTE"): number {
  if (interval === "ONE_DAY") return 1;
  return Math.floor((hm(s.close) - hm(s.open)) / INTERVAL_MIN[interval]) + 1;
}

/** One getCandleData request: [fromdate, todate] and the needed dates it serves. */
export interface McxFetchWindow {
  /** "YYYY-MM-DD HH:mm" IST: the first date's open. */
  fromdate: string;
  /** "YYYY-MM-DD HH:mm" IST: the last date's close. */
  todate: string;
  /** The needed dates inside the window, ascending. */
  dates: string[];
  /** Upper bound on the rows the window returns: every session day in it, needed or not. */
  plannedRows: number;
}

export interface McxFetchPlan {
  windows: McxFetchWindow[];
  /** Needed dates with no MCX session (never fetched). */
  closed: string[];
}

export interface PlanMcxFetchesOptions {
  /** The dates whose candles are needed (any order; duplicates ignored). */
  dates: readonly string[];
  sessionOf: McxSessionOf;
  interval?: CandleInterval;
  /** Rows per request; default 8,000. */
  maxRows?: number;
}

const DAY_MS = 86_400_000;
const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

/**
 * Pack the needed dates into as few requests as possible, each spanning whole sessions and
 * returning at most `maxRows` rows. A window from date A to date B also returns every session day
 * between them, so those count too: sparse dates split into separate windows. Pure.
 */
export function planMcxFetches(o: PlanMcxFetchesOptions): McxFetchPlan {
  const maxRows = o.maxRows ?? MCX_MAX_ROWS_PER_REQUEST;
  const interval = o.interval ?? "ONE_MINUTE";
  const rowsOf = (d: string): number => {
    const s = o.sessionOf(d);
    return s ? sessionRows(s, interval) : 0;
  };
  const sorted = [...new Set(o.dates)].sort();
  const closed = sorted.filter((d) => o.sessionOf(d) === null);
  const open = sorted.filter((d) => o.sessionOf(d) !== null);

  const windows: McxFetchWindow[] = [];
  let cur: { start: string; last: string; dates: string[]; rows: number } | null = null;
  const flush = () => {
    if (!cur) return;
    windows.push({
      fromdate: `${cur.start} ${o.sessionOf(cur.start)!.open}`,
      todate: `${cur.last} ${o.sessionOf(cur.last)!.close}`,
      dates: cur.dates,
      plannedRows: cur.rows,
    });
  };
  for (const d of open) {
    const one = rowsOf(d);
    if (one > maxRows) {
      throw new RangeError(`planMcxFetches: --max-rows-per-request ${maxRows} is smaller than one MCX session (${d}: ${one} rows)`);
    }
    if (cur) {
      let rows = cur.rows;
      for (let x = nextDay(cur.last); x <= d; x = nextDay(x)) rows += rowsOf(x);
      if (rows <= maxRows) {
        cur.dates.push(d);
        cur.rows = rows;
        cur.last = d;
        continue;
      }
      flush();
    }
    cur = { start: d, last: d, dates: [d], rows: one };
  }
  flush();
  return { windows, closed };
}

// ── The fetcher ───────────────────────────────────────────────────────────────────────────────

export interface FetchMcxCandlesOptions {
  contract: McxBacktestContract;
  dates: readonly string[];
  sessionOf: McxSessionOf;
  /** Today's IST date: a contract that expired before it has no Angel history. */
  asOf: string;
  /** One getCandleData call (the runner: getCandleData(rest, req)). */
  fetchWindow: (req: CandleDataRequest) => Promise<Candle[]>;
  interval?: CandleInterval;
  maxRows?: number;
  /** Pause before every request (rate limit). Default 1,500 ms. */
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Log hook: one call per window with the rows received, or the error. */
  onWindow?: (w: McxFetchWindow, result: { rows: number } | { error: string }) => void;
}

const IST_MS = 330 * 60_000;

function parseTs(ts: string): number {
  if (/^\d+$/.test(ts)) return Number(ts) * 1000;
  if (/[zZ]$|[+-]\d{2}:?\d{2}$|[+-]\d{2}$/.test(ts.trim())) return Date.parse(ts);
  const m = ts.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return Date.parse(ts);
  const [, y, mo, d, h, mi, s] = m;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), s ? Number(s) : 0) - IST_MS;
}
const istDate = (ms: number) => new Date(ms + IST_MS).toISOString().slice(0, 10);
const istMin = (ms: number) => {
  const d = new Date(ms + IST_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * `date`'s bars only, inside its session, sorted by time (review LOW-5: recorded files get the same
 * treatment as Angel's responses). A closed date keeps nothing.
 */
export function trimToSession(candles: readonly Candle[], date: string, sessionOf: McxSessionOf): Candle[] {
  const s = sessionOf(date);
  if (!s) return [];
  const lo = hm(s.open);
  const hi = hm(s.close);
  return candles
    .map((c) => ({ c, ms: parseTs(c.timestamp) }))
    .filter(({ ms }) => Number.isFinite(ms) && istDate(ms) === date && istMin(ms) >= lo && istMin(ms) <= hi)
    .sort((a, b) => a.ms - b.ms)
    .map(({ c }) => c);
}

/**
 * Fetch `contract`'s candles for `dates` in as few paced requests as the row cap allows, split per
 * IST date and trimmed to each date's session. Never throws for data problems: every date gets a
 * DayCandleFetch (an error says why), so the runner logs and continues.
 */
export async function fetchMcxCandles(o: FetchMcxCandlesOptions): Promise<Map<string, DayCandleFetch>> {
  const out = new Map<string, DayCandleFetch>();
  const dates = [...new Set(o.dates)].sort();
  const k = o.contract;
  if (k.synthetic || k.expiry < o.asOf) {
    const why = k.synthetic ? "not in the live scrip master" : `expired ${k.expiry}`;
    const error = `${k.tradingsymbol} (${why}): ${MCX_EXPIRED_HISTORY} (--recorded-dir)`;
    for (const d of dates) out.set(d, { ok: false, error });
    return out;
  }
  const interval = o.interval ?? "ONE_MINUTE";
  const maxRows = o.maxRows ?? MCX_MAX_ROWS_PER_REQUEST;
  const delayMs = o.delayMs ?? 1500;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const plan = planMcxFetches({ dates, sessionOf: o.sessionOf, interval, maxRows });
  for (const d of plan.closed) out.set(d, { ok: false, error: `no MCX session on ${d} (closed)` });

  for (const w of plan.windows) {
    const req: CandleDataRequest = { exchange: "MCX", symboltoken: k.symboltoken, interval, fromdate: w.fromdate, todate: w.todate };
    let candles: Candle[] | null = null;
    let error = "";
    for (let attempt = 0; attempt < 2 && candles === null; attempt++) {
      if (attempt === 1) await sleep(Math.max(delayMs, 2000));
      else if (delayMs > 0) await sleep(delayMs);
      try {
        candles = await o.fetchWindow(req);
      } catch (e) {
        error = errMsg(e);
      }
    }
    const span = `${w.fromdate} → ${w.todate}`;
    const failAll = (msg: string) => {
      for (const d of w.dates) out.set(d, { ok: false, error: msg });
      o.onWindow?.(w, { error: msg });
    };
    if (candles === null) {
      failAll(`${k.tradingsymbol} candle fetch failed (${span}): ${error}`);
      continue;
    }
    if (candles.length >= maxRows) {
      failAll(
        `${k.tradingsymbol} (${span}): the response hit the ${maxRows}-row cap and may be truncated; lower --max-rows-per-request`,
      );
      continue;
    }

    // Split per IST date, keeping only bars inside that date's session.
    const byDate = new Map<string, Candle[]>();
    const kept: { ms: number; date: string }[] = [];
    for (const c of candles.slice().sort((a, b) => parseTs(a.timestamp) - parseTs(b.timestamp))) {
      const ms = parseTs(c.timestamp);
      const date = istDate(ms);
      const s = o.sessionOf(date);
      const min = istMin(ms);
      if (!s || min < hm(s.open) || min > hm(s.close)) continue;
      (byDate.get(date) ?? byDate.set(date, []).get(date)!).push(c);
      kept.push({ ms, date });
    }

    // A response that stops (or starts) well inside a session was cut: distrust that date and every
    // needed date beyond it in the window.
    const suspect = new Set<string>();
    const first = kept[0];
    const last = kept[kept.length - 1];
    if (last) {
      const s = o.sessionOf(last.date)!;
      if (istMin(last.ms) < hm(s.close) - TRUNCATION_SLACK_MIN) for (const d of w.dates) if (d >= last.date) suspect.add(d);
    }
    if (first) {
      const s = o.sessionOf(first.date)!;
      if (istMin(first.ms) > hm(s.open) + TRUNCATION_SLACK_MIN) for (const d of w.dates) if (d <= first.date) suspect.add(d);
    }
    for (const d of w.dates) {
      if (suspect.has(d)) {
        out.set(d, {
          ok: false,
          error: `${k.tradingsymbol} ${d}: possibly truncated response (${candles.length} rows for ${span} stop or start mid-session); lower --max-rows-per-request`,
        });
        continue;
      }
      const day = byDate.get(d);
      out.set(d, day && day.length > 0 ? { ok: true, candles: day } : { ok: false, error: "0 candles" });
    }
    o.onWindow?.(w, { rows: candles.length });
  }
  return out;
}

// ── The replay's candle source ────────────────────────────────────────────────────────────────

export interface McxCandleSourceOptions {
  /** Angel candles already fetched (fetchMcxCandles, already trimmed), by contract and date; undefined = not fetched. */
  live: (c: McxBacktestContract, date: string) => DayCandleFetch | undefined;
  /** Our own recorded candles, if any (trimmed to the date's session here). */
  fetchRecorded?: (c: McxBacktestContract, date: string) => DayCandleFetch;
  /** The date's MCX session (the same calendar the fetch planner uses). */
  sessionOf: McxSessionOf;
}

/** The source chain: Angel (live contract) → recorded. MCX has no spot series to fall back on. */
export function makeMcxCandleSource(o: McxCandleSourceOptions) {
  return (c: McxBacktestContract, date: string): McxContractDayFetch => {
    const errors: string[] = [];
    const usable = (f: DayCandleFetch | undefined): f is { ok: true; candles: readonly Candle[] } =>
      f !== undefined && f.ok && f.candles.length > 0;
    const live = o.live(c, date);
    if (usable(live)) return { ok: true, candles: live.candles, source: "live_contract" };
    errors.push(`live: ${live === undefined ? "not fetched" : live.ok ? "0 candles" : live.error}`);
    if (o.fetchRecorded) {
      const raw = o.fetchRecorded(c, date);
      const rec: DayCandleFetch = raw.ok ? { ok: true, candles: trimToSession(raw.candles, date, o.sessionOf) } : raw;
      if (usable(rec)) return { ok: true, candles: rec.candles, source: "recorded" };
      errors.push(`recorded: ${rec.ok ? "0 candles in the session" : rec.error}`);
    }
    return { ok: false, error: errors.join("; ") };
  };
}
