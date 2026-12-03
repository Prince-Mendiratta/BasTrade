// MCX M7a — the reviewedThroughExpiry warning (carried from the M3a review). Pure: master, calendar
// and date in; findings out.
//
// The spec table vouches only for contracts expiring on or before each commodity's
// `reviewedThroughExpiry`; the resolver calls a later contract "unreviewed" and NEVER picks it. So
// the day the contract it WOULD pick (were the review gate not there) lies past that date, the
// commodity stops trading — silently, as no_tradable_contract SKIPs. This finds that day ahead of
// time, over the next N trading days:
//   • the stop day is today (or already passed) → P1 mcx_review_expired;
//   • it is 1..N trading days ahead              → P2 mcx_review_expiring.
// Both name the commodity, the contract and the remedy: re-review the contract terms in
// src/market/mcx/specs.ts and move reviewedThroughExpiry.
//
// "Today" on a non-trading day counts as the next trading day (as the resolver counts it).

import type { SymbolConfig } from "../../engine/types.ts";
import type { McxMaster } from "./master.ts";
import { mcxContractStatus, type McxTradingCalendar, type McxWindowOptions } from "./resolve.ts";
import { isMcxUnderlying, mcxSpec, type McxUnderlying } from "./specs.ts";
import { parseMcxTvTicker } from "./tvTicker.ts";

/** How many trading days ahead the P2 warns. */
export const MCX_REVIEW_HORIZON_TRADING_DAYS = 10;

/** The remedy, in one line (the Telegram detail line is cut at 160 characters). */
export const MCX_REVIEW_FIX = "re-review the contract terms in src/market/mcx/specs.ts and move reviewedThroughExpiry; tell Prince";

export interface McxWatchedUnderlying {
  underlying: McxUnderlying;
  /** The pick a symbol trades: 1 = the front contract (`1!`), 2 = the next (`2!`). */
  nth: 1 | 2;
}

/**
 * The ENABLED MCX underlyings of the symbol configs: a TradingView MCX ticker (`MCX:NICKEL1!`,
 * `NICKEL2!`, a single contract) gives its underlying (and nth); otherwise a FUT config whose
 * `underlying` is an MCX commodity (nth 1). NFO futures and equity are not MCX. One entry per
 * underlying (the largest nth), sorted.
 */
export function mcxWatchedUnderlyings(configs: readonly Pick<SymbolConfig, "symbol" | "enabled" | "kind" | "underlying">[]): McxWatchedUnderlying[] {
  const out = new Map<McxUnderlying, 1 | 2>();
  const add = (u: McxUnderlying, nth: 1 | 2) => out.set(u, Math.max(out.get(u) ?? 1, nth) as 1 | 2);
  for (const c of configs) {
    if (!c.enabled) continue;
    let parsed: ReturnType<typeof parseMcxTvTicker> | null = null;
    try {
      parsed = parseMcxTvTicker(c.symbol);
    } catch {
      parsed = null;
    }
    if (parsed) add(parsed.underlying, parsed.form === "continuous" ? parsed.nth : 1);
    else if (c.kind === "FUT" && typeof c.underlying === "string" && isMcxUnderlying(c.underlying)) add(c.underlying, 1);
  }
  return [...out.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([underlying, nth]) => ({ underlying, nth }));
}

interface FindingBase {
  underlying: McxUnderlying;
  /** The contract the resolver would pick, past the review. */
  contract: string;
  expiry: string;
  reviewedThroughExpiry: string;
  /** The first trading day the commodity cannot trade (the stop day). */
  date: string;
  /** What happens, naming the commodity (≤ 160 chars). */
  why: string;
  /** The remedy (≤ 160 chars). */
  fix: string;
}

export type McxReviewFinding =
  | (FindingBase & { kind: "mcx_review_expired"; level: "P1" })
  | (FindingBase & { kind: "mcx_review_expiring"; level: "P2"; tradingDaysLeft: number });

export interface McxReviewInput {
  watched: readonly McxWatchedUnderlying[];
  master: McxMaster;
  /** IST YYYY-MM-DD. */
  today: string;
  calendar: McxTradingCalendar;
  /** Default MCX_REVIEW_HORIZON_TRADING_DAYS. */
  horizonTradingDays?: number;
  /** The resolver's window options in use (roll / block days); the calendar is `calendar`. */
  window?: Omit<McxWindowOptions, "calendar">;
}

const DAY_MS = 86_400_000;
const addDay = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** `today` if it trades, then the following trading days: up to 1 + horizon dates (fewer when the calendar has no data). */
function tradingDays(today: string, horizon: number, cal: McxTradingCalendar): string[] {
  const trades = (d: string) => {
    const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
    return wd !== 0 && wd !== 6 && cal.isTradingDay(d) === true;
  };
  const out: string[] = [];
  let d = today;
  for (let i = 0; i < 400 && out.length < horizon + 1; i++, d = addDay(d, 1)) if (trades(d)) out.push(d);
  return out;
}

/** The contract the resolver would pick on trading day `d` if the review gate were not there; `reviewed` false = past the review. */
function pickIgnoringReview(u: McxUnderlying, nth: 1 | 2, d: string, i: McxReviewInput): { tradingsymbol: string; expiry: string; reviewed: boolean } | null {
  const opts: McxWindowOptions = { ...(i.window ?? {}), calendar: i.calendar };
  let seen = 0;
  for (const c of i.master.contracts(u)) {
    const st = mcxContractStatus(c, d, opts);
    const ok =
      st.state === "tradable" ||
      (st.state === "unreviewed" && !(st.firstBlockedDay !== null && d >= st.firstBlockedDay) && !(st.firstRollDay !== null && d >= st.firstRollDay));
    if (ok && ++seen === nth) return { tradingsymbol: c.tradingsymbol, expiry: c.expiry, reviewed: st.state === "tradable" };
  }
  return null;
}

/**
 * The findings for every watched underlying. Never throws for one underlying: its failure (no
 * contracts in the master, a broken calendar) is listed in `errors` and the others are still checked.
 */
export function mcxReviewFindings(i: McxReviewInput): { findings: McxReviewFinding[]; errors: { underlying: string; message: string }[] } {
  const findings: McxReviewFinding[] = [];
  const errors: { underlying: string; message: string }[] = [];
  const horizon = i.horizonTradingDays ?? MCX_REVIEW_HORIZON_TRADING_DAYS;
  const days = tradingDays(i.today, horizon, i.calendar);
  // Index 0 is "today" only when today trades; otherwise the first day is already 1 trading day on.
  const todayTrades = days[0] === i.today;
  for (const w of i.watched) {
    try {
      const reviewedThroughExpiry = mcxSpec(w.underlying).reviewedThroughExpiry;
      for (let k = 0; k < days.length; k++) {
        const d = days[k]!;
        const p = pickIgnoringReview(w.underlying, w.nth, d, i);
        if (!p || p.reviewed) continue;
        const left = todayTrades ? k : k + 1;
        const base: FindingBase = {
          underlying: w.underlying,
          contract: p.tradingsymbol,
          expiry: p.expiry,
          reviewedThroughExpiry,
          date: d,
          why: "",
          fix: MCX_REVIEW_FIX,
        };
        // A non-trading today whose next trading day is the stop day: no session is left before it.
        if (left === 0 || (!todayTrades && k === 0)) {
          findings.push({
            ...base,
            kind: "mcx_review_expired",
            level: "P1",
            why: `${w.underlying} has stopped taking new entries from ${d}: its contract ${p.tradingsymbol} expires after the reviewed date ${reviewedThroughExpiry}`.slice(0, 160),
          });
        } else {
          findings.push({
            ...base,
            kind: "mcx_review_expiring",
            level: "P2",
            tradingDaysLeft: left,
            why: `${w.underlying} stops taking new entries on ${d} (${left} trading day${left === 1 ? "" : "s"}): ${p.tradingsymbol} expires after the reviewed ${reviewedThroughExpiry}`.slice(0, 160),
          });
        }
        break;
      }
    } catch (e) {
      errors.push({ underlying: w.underlying, message: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  }
  return { findings, errors };
}
