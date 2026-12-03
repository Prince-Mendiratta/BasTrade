// Which MCX futures contract a NEW entry trades (MCX batch M3a). Pure: the master, a date and an
// injected trading-day rule in; a contract or an McxError out.
//
// WHY NOT "THE NEAREST UNEXPIRED CONTRACT" (what the NFO resolver does): on 3 Dec 2026 GOLD, GOLDM and
// SILVER's nearest contracts expire on 4 Dec, inside their tender period, and Angel refuses them.
// Angel's commodity risk policy (docs/research/2026-12-03-mcx/02 §1.5, 09 §4.2):
//   • "Contracts would be blocked for trading five days prior to the staggered period."
//   • "Clients are blocked for take fresh position on Tender day till Expiry date. Any Long open position
//     will be liquidated on 1st day of the Tender period." Shorts are liquidated on expiry day.
// MCX's staggered delivery tender period is the last 3 trading days, expiry included (spec PDFs).
//
// THE RULES (per contract, on date D; D on a non-trading day counts as the next trading day):
//   • expired      D after the expiry.
//   • blocked      delivery commodities only: D is within the last (tenderTradingDays + blockDays)
//                  trading days, expiry included — i.e. from `firstBlockedDay`. blockDays defaults to 5
//                  (Angel's "five days", read as TRADING days: the conservative reading; UNVERIFIED,
//                  Angel questions 5/6). Cash-settled crude and natural gas have no block.
//   • roll_window  D is within `rollDays` more trading days before that (cash: before expiry), from
//                  `firstRollDay`. Default 1: a cash contract is never opened on its expiry day, and a
//                  delivery contract is left one day before Angel's block starts.
//   • tradable     otherwise.
// Auto mode picks the `nth` (default 1) tradable contract in expiry order. Explicit mode (the alert
// names the contract, e.g. TradingView `syminfo.current_contract`) resolves exactly that contract and
// REFUSES it unless it is tradable — it never substitutes another month.
//
// Trading days come from the injected `isTradingDay` (M2's MCX calendar). There is deliberately NO
// default: a weekday-only rule would count MCX holidays as trading days and shrink the restricted
// window. Split days (morning closed, evening open, or the reverse) trade, so they count. Expiries are
// read from the master; nothing here computes an expiry.

import { McxError } from "./errors.ts";
import type { McxFutureContract, McxMaster } from "./master.ts";
import { mcxSpec, type McxSpec } from "./specs.ts";
import { parseMcxTvTicker, splitTvContract, stripMcxPrefix } from "./tvTicker.ts";

/** Default roll: leave a contract this many trading days before it is blocked (delivery) or expires (cash). */
export const MCX_DEFAULT_ROLL_DAYS = 1;
/** Default length of Angel's block before the tender period, in trading days ("five days", 02 §1.5). */
export const MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER = 5;

export interface McxWindowOptions {
  /** ISO date (IST) → does MCX trade that day. Required (no default; see the header). */
  isTradingDay: (isoDate: string) => boolean;
  /** Non-negative integer. Default MCX_DEFAULT_ROLL_DAYS. */
  rollDays?: number;
  /** Non-negative integer; delivery commodities only. Default MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER. */
  blockDaysBeforeTender?: number;
}

export interface ResolveMcxOptions extends McxWindowOptions {
  master: McxMaster;
  /**
   * Explicit-contract mode: an Angel tradingsymbol ("GOLDM05JAN27FUT") or a TradingView contract ticker
   * ("GOLDMF2027", optionally "MCX:"-prefixed). Resolved exactly, refused unless tradable.
   */
  contract?: string;
  /** Auto mode: 1 = the front tradable contract (TradingView 1!), 2 = the one after it (2!). Default 1. */
  nth?: 1 | 2;
}

export type McxContractState = "tradable" | "roll_window" | "blocked" | "expired";

export interface McxContractStatus {
  readonly contract: McxFutureContract;
  readonly state: McxContractState;
  /** First day of the staggered delivery tender period (delivery commodities), else null. */
  readonly tenderStart: string | null;
  /** First day Angel blocks fresh positions (delivery commodities), else null. */
  readonly firstBlockedDay: string | null;
  /** First day of the roll window (null when rollDays is 0). */
  readonly firstRollDay: string | null;
}

// ── Date helpers (UTC-midnight arithmetic on ISO dates, as in src/broker/instruments.ts) ──────────

const DAY_MS = 86_400_000;
/** How far the calendar walks look before deciding the trading-day rule is broken. */
const SCAN_LIMIT_DAYS = 400;

function badInput(message: string, details?: Record<string, unknown>): McxError {
  return new McxError("bad_input", `MCX: ${message}`, details);
}

function isoMs(iso: string, what: string): number {
  const t = typeof iso === "string" && /^\d{4}-\d{2}-\d{2}$/.test(iso) ? Date.parse(`${iso}T00:00:00Z`) : NaN;
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== iso) {
    throw badInput(`${what} must be a real YYYY-MM-DD date, got "${String(iso)}"`, { [what]: iso });
  }
  return t;
}

const isoOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The n-th trading day counting back from `expiry` (expiry counted when it trades), n ≥ 1. */
function nthTradingDayBack(expiry: string, n: number, isTradingDay: (d: string) => boolean): string {
  let t = isoMs(expiry, "expiry");
  let count = 0;
  const limit = SCAN_LIMIT_DAYS + n * 7;
  for (let i = 0; i < limit; i++, t -= DAY_MS) {
    const d = isoOf(t);
    if (isTradingDay(d) && ++count === n) return d;
  }
  throw badInput(`isTradingDay found fewer than ${n} trading days in the ${limit} days up to ${expiry}`, { expiry, n });
}

/** `date` if it trades, else the next trading day after it. */
function effectiveTradingDay(date: string, isTradingDay: (d: string) => boolean): string {
  let t = isoMs(date, "date");
  for (let i = 0; i < SCAN_LIMIT_DAYS; i++, t += DAY_MS) {
    const d = isoOf(t);
    if (isTradingDay(d)) return d;
  }
  throw badInput(`isTradingDay found no trading day in the ${SCAN_LIMIT_DAYS} days from ${date}`, { date });
}

function nonNegInt(v: unknown, name: string, dflt: number): number {
  if (v === undefined) return dflt;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw badInput(`${name} must be a non-negative integer, got ${String(v)}`, { [name]: v });
  }
  return v;
}

interface Window {
  isTradingDay: (d: string) => boolean;
  rollDays: number;
  blockDays: number;
}

function windowOf(opts: McxWindowOptions | undefined): Window {
  if (opts === null || typeof opts !== "object") throw badInput("options are required");
  if (typeof opts.isTradingDay !== "function") {
    throw badInput("isTradingDay is required (the MCX trading calendar; there is no default)");
  }
  return {
    isTradingDay: opts.isTradingDay,
    rollDays: nonNegInt(opts.rollDays, "rollDays", MCX_DEFAULT_ROLL_DAYS),
    blockDays: nonNegInt(opts.blockDaysBeforeTender, "blockDaysBeforeTender", MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER),
  };
}

// ── Windows ─────────────────────────────────────────────────────────────────────────────────

function hardWindowDays(spec: McxSpec, blockDays: number): number {
  return spec.settlement === "delivery" ? spec.tenderTradingDays + blockDays : 0;
}

function statusOf(contract: McxFutureContract, date: string, w: Window): McxContractStatus {
  const spec = mcxSpec(contract.underlying);
  const hard = hardWindowDays(spec, w.blockDays);
  const tenderStart =
    spec.settlement === "delivery" ? nthTradingDayBack(contract.expiry, spec.tenderTradingDays, w.isTradingDay) : null;
  const firstBlockedDay = hard > 0 ? nthTradingDayBack(contract.expiry, hard, w.isTradingDay) : null;
  const firstRollDay = w.rollDays > 0 ? nthTradingDayBack(contract.expiry, hard + w.rollDays, w.isTradingDay) : null;
  let state: McxContractState;
  if (isoMs(date, "date") > isoMs(contract.expiry, "expiry")) {
    state = "expired";
  } else {
    const eff = effectiveTradingDay(date, w.isTradingDay);
    if (eff > contract.expiry) state = "expired";
    else if (firstBlockedDay !== null && eff >= firstBlockedDay) state = "blocked";
    else if (firstRollDay !== null && eff >= firstRollDay) state = "roll_window";
    else state = "tradable";
  }
  return Object.freeze({ contract, state, tenderStart, firstBlockedDay, firstRollDay });
}

/**
 * The state of one contract on `date` (IST, YYYY-MM-DD), with its tender, block and roll dates. For
 * dashboards, audit rows and later batches. THROWS McxError("bad_input") on malformed input.
 */
export function mcxContractStatus(contract: McxFutureContract, date: string, opts: McxWindowOptions): McxContractStatus {
  const w = windowOf(opts);
  isoMs(date, "date");
  return statusOf(contract, date, w);
}

/** First day of the contract's staggered delivery tender period, or null for cash-settled contracts. */
export function tenderStartOf(
  contract: Pick<McxFutureContract, "underlying" | "expiry">,
  isTradingDay: (isoDate: string) => boolean,
): string | null {
  const spec = mcxSpec(contract.underlying);
  if (spec.settlement !== "delivery") return null;
  return nthTradingDayBack(contract.expiry, spec.tenderTradingDays, isTradingDay);
}

/** First day Angel blocks fresh positions in the contract, or null for cash-settled contracts. */
export function firstBlockedDayOf(
  contract: Pick<McxFutureContract, "underlying" | "expiry">,
  isTradingDay: (isoDate: string) => boolean,
  blockDaysBeforeTender: number = MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER,
): string | null {
  const spec = mcxSpec(contract.underlying);
  const block = nonNegInt(blockDaysBeforeTender, "blockDaysBeforeTender", MCX_DEFAULT_BLOCK_DAYS_BEFORE_TENDER);
  if (spec.settlement !== "delivery") return null;
  return nthTradingDayBack(contract.expiry, hardWindowDays(spec, block), isTradingDay);
}

// ── Resolution ──────────────────────────────────────────────────────────────────────────────

/** The contract an explicit `contract` string names, among `list` (already validated, one commodity). */
function findExplicit(spec: McxSpec, list: readonly McxFutureContract[], raw: string): McxFutureContract {
  const unknown = (why: string): McxError =>
    new McxError("unknown_contract", `MCX: contract "${raw}" ${why}`, { underlying: spec.underlying, contract: raw });
  const s = typeof raw === "string" ? stripMcxPrefix(raw) : undefined;
  if (s === undefined) throw unknown("is not an MCX contract (prefix must be \"MCX:\" or none)");
  const mismatch = (root: string): McxError =>
    new McxError(
      "underlying_mismatch",
      `MCX: contract "${raw}" belongs to ${root}, not ${spec.underlying}`,
      { underlying: spec.underlying, contract: raw, contractUnderlying: root },
    );

  // Angel tradingsymbol: <NAME><DD><MMM><YY>FUT
  if (s.length > 10 && /^\d{2}[A-Z]{3}\d{2}FUT$/.test(s.slice(-10))) {
    const root = s.slice(0, -10);
    if (root !== spec.underlying) throw mismatch(root);
    const c = list.find((x) => x.tradingsymbol === s);
    if (c === undefined) throw unknown(`is not in the scrip master's MCX ${spec.underlying} futures`);
    return c;
  }

  // TradingView contract ticker: <ROOT><month code><YYYY>
  const k = splitTvContract(s);
  if (k !== undefined) {
    if (k.root !== spec.underlying) throw mismatch(k.root);
    const ym = `${k.year}-${String(k.month).padStart(2, "0")}`;
    const hits = list.filter((x) => x.expiry.slice(0, 7) === ym);
    if (hits.length === 0) throw unknown(`has no ${spec.underlying} contract expiring in ${ym} in the scrip master`);
    if (hits.length > 1) throw unknown(`is ambiguous: ${hits.map((x) => x.tradingsymbol).join(", ")} expire in ${ym}`);
    return hits[0]!;
  }

  throw unknown("is neither an Angel tradingsymbol (<NAME><DD><MMM><YY>FUT) nor a TradingView contract (<ROOT><M><YYYY>)");
}

/**
 * The MCX futures contract a NEW entry on `underlying` (bare Angel name, e.g. "GOLDM") trades on `date`
 * (IST, YYYY-MM-DD). Auto mode: the `nth` tradable contract in expiry order. Explicit mode
 * (`opts.contract`): exactly that contract, refused unless tradable.
 *
 * THROWS McxError: unknown_commodity, bad_input, master_invalid, no_contracts, no_tradable_contract,
 * and in explicit mode unknown_contract, underlying_mismatch, restricted.
 */
export function resolveMcxFuture(underlying: string, date: string, opts: ResolveMcxOptions): McxFutureContract {
  const w = windowOf(opts);
  if (opts.master === null || typeof opts.master !== "object" || typeof opts.master.contracts !== "function") {
    throw badInput("master is required (parseMcxMaster of the scrip master)");
  }
  isoMs(date, "date");
  if (opts.nth !== undefined && opts.nth !== 1 && opts.nth !== 2) {
    throw badInput(`nth must be 1 or 2, got ${String(opts.nth)}`, { nth: opts.nth });
  }
  if (opts.contract !== undefined && opts.nth !== undefined) {
    throw badInput("an explicit contract cannot be combined with nth");
  }

  const spec = mcxSpec(underlying);
  const list = opts.master.contracts(spec.underlying);

  if (opts.contract !== undefined) {
    const c = findExplicit(spec, list, opts.contract);
    const st = statusOf(c, date, w);
    if (st.state !== "tradable") {
      const why =
        st.state === "expired"
          ? `expired on ${c.expiry}`
          : st.state === "blocked"
            ? `is inside Angel's pre-tender/tender block from ${st.firstBlockedDay} (tender from ${st.tenderStart}, expiry ${c.expiry})`
            : `is inside the ${w.rollDays}-trading-day roll window from ${st.firstRollDay} (expiry ${c.expiry})`;
      throw new McxError("restricted", `MCX: ${c.tradingsymbol} ${why} on ${date}; not traded`, {
        underlying: spec.underlying,
        tradingsymbol: c.tradingsymbol,
        date,
        state: st.state,
        expiry: c.expiry,
        tenderStart: st.tenderStart,
        firstBlockedDay: st.firstBlockedDay,
        firstRollDay: st.firstRollDay,
      });
    }
    return c;
  }

  const nth = opts.nth ?? 1;
  let seen = 0;
  for (const c of list) {
    if (statusOf(c, date, w).state === "tradable" && ++seen === nth) return c;
  }
  const states = list.map((c) => `${c.tradingsymbol}: ${statusOf(c, date, w).state}`);
  throw new McxError(
    "no_tradable_contract",
    `MCX: no tradable ${spec.underlying} contract #${nth} on ${date} (${states.join(", ")})`,
    { underlying: spec.underlying, date, nth, states },
  );
}

/**
 * The contract for the ticker an alert carries: a continuous `1!`/`2!` ticker resolves in auto mode
 * (nth 1/2); a single-contract ticker (e.g. `GOLDMF2027`) resolves in explicit mode. THROWS as
 * parseMcxTvTicker and resolveMcxFuture do.
 */
export function resolveMcxTvTicker(
  ticker: string,
  date: string,
  opts: Omit<ResolveMcxOptions, "contract" | "nth">,
): McxFutureContract {
  const t = parseMcxTvTicker(ticker);
  const { contract: _c, nth: _n, ...rest } = opts as ResolveMcxOptions;
  return t.form === "continuous"
    ? resolveMcxFuture(t.underlying, date, { ...rest, nth: t.nth })
    : resolveMcxFuture(t.underlying, date, { ...rest, contract: t.ticker });
}
