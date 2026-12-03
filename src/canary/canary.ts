// T0b / F0 — the live canary: a far-from-market BUY LIMIT that is placed, modified and
// cancelled, to capture what Angel One really sends back (REST envelopes, the order-book row,
// every order-update WebSocket message, whether our `ordertag` is echoed). Costs ₹0 because
// nothing fills. Prince runs it manually in market hours; tests run it against the mock.
//
// Two modes:
//   equity — 1 share of a configured cheap, liquid NSE stock, LIMIT at ≤ 0.9 × LTP (default
//            exactly 0.9, rounded DOWN to the tick) and never below the stock's lower circuit.
//            The band is read from the FULL quote; if it is missing the canary aborts.
//            Then (Dec 2026, the equity order-type swap) the SL-L probe: once that LIMIT is
//            cancelled and proven closed, ONE SELL STOPLOSS_LIMIT for the 1 share, INTRADAY, its
//            trigger ~3% BELOW a fresh LTP (≥ 2% away, inside the band), limit = trigger − a small
//            gap, read back ("trigger pending"), cancelled, the cancel proven. ACCEPTED / REJECTED
//            (with Angel's message) goes into report.equitySll. INTRADAY because a DELIVERY sell
//            needs holdings: Angel would reject it for that, which says nothing about SL-L.
//   nfo    — 1 lot (qty = lotsize from the scrip master, in UNITS) of the near-month NIFTY
//            future, producttype INTRADAY. A "≤ 0.97 × LTP" limit would be REJECTED, not rest:
//            NSE's Limit Price Protection (LPP) rejects index-futures limit orders more than ±2%
//            from the reference price (the 30-second average trade price). So the NFO canary
//            sits between 1.0% and 1.9% below LTP (default 1.5%, modify to 1.75%), rounded DOWN
//            to the contract tick (tick_size in the master is in paise: 10.000000 → ₹0.10).
//            1.5% is ~₹390 on NIFTY — far enough not to fill in the seconds the order lives,
//            close enough to stay inside LPP. If the market falls fast the reference can sit
//            above LTP and the exchange may still reject: that is harmless and is captured.
//   mcx    — MCX M0: 1 lot of the near-month MCX future (default CRUDEOILM: cash-settled, lotsize
//            10 so units ≠ lots), producttype INTRADAY, in the quantity unit the margin probe
//            settled (--qty-unit units → qty = lotsize; lots → qty = 1; required, no default).
//            Far BUY LIMIT at the bottom of the band (DPR) → modify → cancel, then probe orders,
//            each closed before the next: a far BUY SL-L just under the upper circuit, an off-tick
//            LIMIT and a LIMIT below the lower circuit (never marketable). Two interlocks stop a
//            too-big order BEFORE it is sent: a margin preflight on the exact order, INTRADAY and
//            CARRYFORWARD (more than one lot's margin → refused), and, for --qty-unit units, a
//            qty-1 order first that must be rejected AS a lot-multiple error (anything else:
//            STOP). Fill risk: every order is re-priced from a quote ≤ 10 s old taken right
//            before it, ≥ 2% from LTP; no order in the US-data / EIA blackouts. Window
//            09:15–22:30 IST Mon–Fri; the fixture records the session (day / evening).
//
// Guards (all hard): qty capped at 1 share / exactly 1 lot; refuses outside 09:20–15:00 IST on
// weekdays (MCX: 09:15–22:30); refuses unless the host's public IP is the registered static IP; refuses without
// --confirm-live; auto-cancels on any error or abort (SIGINT); a final order-book check that no
// canary order is still open (one cancel retry, then a loud failure).
//
// Everything written is redacted (session tokens, API key, client code, MPIN) before it hits disk.

import { istDate, nseCalendar } from "../util/calendar.ts";
import { BrokerError, isAmbiguousBrokerError } from "../broker/smartApiRest.ts";
import type { OrderUpdate } from "../broker/types.ts";
import type { Instrument, ScripMasterRow } from "../broker/instruments.ts";
import { roundToTickDirected } from "../broker/tick.ts";
import { pickIndexFutures } from "../broker/futuresContracts.ts";
import { mapOrderUpdate, parseExchangeTime } from "../broker/orderUpdates.ts";
import { redactRawText } from "../observability/rawRecorder.ts";
import { nowUs } from "../observability/trace.ts";
import { chmodSync, writeFileSync } from "node:fs";
import { ensurePrivateDir, PRIVATE_FILE_MODE } from "../observability/ndjsonWriter.ts";
import { join } from "node:path";
import { CanaryRefused } from "./errors.ts";
import {
  MCX_CANARY_WINDOW,
  MCX_DEFAULT_UNDERLYING,
  MCX_MAX_LOT_UNITS,
  MCX_MIN_OFFSET_PCT,
  MCX_POINT_VALUE,
  belowBandPrice,
  isBullion,
  isLotMultipleRejection,
  mcxBlackout,
  isMcxCanaryWindow,
  istTimeOf,
  judgePreflightMargin,
  mcxLimitPrice,
  mcxModifyPrice,
  mcxQtyFor,
  mcxSession,
  mcxStopLossPrices,
  offTickPrice,
  oneLotNotional,
  pickMcxFutures,
  type McxSession,
  type QtyUnit,
} from "./mcx.ts";

export { CanaryRefused };
export const REGISTERED_STATIC_IP = "20.219.30.202";
export type CanaryMode = "equity" | "nfo" | "mcx";
/** MCX probe orders / reads that --mcx-skip can leave out. */
export type McxCheckName = "lot" | "sl" | "tick" | "band" | "positions";
export const MCX_CHECK_NAMES: readonly McxCheckName[] = ["lot", "sl", "tick", "band", "positions"];

/** SmartAPI REST paths the canary calls (research §2/§10). */
export const CANARY_PATHS = {
  quote: "/rest/secure/angelbroking/market/v1/quote/",
  place: "/rest/secure/angelbroking/order/v1/placeOrder",
  modify: "/rest/secure/angelbroking/order/v1/modifyOrder",
  cancel: "/rest/secure/angelbroking/order/v1/cancelOrder",
  orderBook: "/rest/secure/angelbroking/order/v1/getOrderBook",
  /** MCX M0 — read-only. */
  margin: "/rest/secure/angelbroking/margin/v1/batch",
  positions: "/rest/secure/angelbroking/order/v1/getPosition",
  tradeBook: "/rest/secure/angelbroking/order/v1/getTradeBook",
} as const;

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const EQUITY_MAX_FRACTION = 0.9;
/** Equity SL-L probe: trigger this far below LTP (%), never closer than the minimum (fill risk). */
export const EQUITY_SLL_OFFSET_PCT = 3;
const EQUITY_SLL_MIN_OFFSET_PCT = 2;
/** The limit's gap below the trigger (%): the production default eq_stop_limit_gap_pct (orderPolicy.ts). */
const EQUITY_SLL_GAP_PCT = 0.5;
const NFO_MIN_OFFSET_PCT = 1.0;
const NFO_MAX_OFFSET_PCT = 1.9;
/** No sane index-futures lot is bigger than this (NIFTY 65, MIDCPNIFTY 120). */
const NFO_MAX_LOT_UNITS = 1000;
const TERMINAL = new Set(["cancelled", "rejected", "complete"]);
/** Every canary order's tag starts with this. */
export const CANARY_TAG_PREFIX = "BTCANARY";
/** getOrderBook is limited to 1 request/s: a live run waits at least this long per step. */
export const MIN_LIVE_SETTLE_MS = 1000;
/** A quote older than this (by its exchFeedTime) is not trusted. */
const DEFAULT_MAX_QUOTE_AGE_SEC = 60;
/** MCX (review M2): a far order is priced from a quote at most this old. */
const MCX_MAX_QUOTE_AGE_SEC = 10;

/** The run was aborted (SIGINT / SIGTERM / SIGHUP, or an AbortSignal with any reason). */
export class CanaryAborted extends Error {
  constructor(reason: unknown) {
    const why = typeof reason === "string" && reason.length > 0 ? reason : reason instanceof Error ? reason.message : "abort signal";
    super(`aborted (${why})`);
    this.name = "CanaryAborted";
  }
}

function ist(now: Date): Date {
  return new Date(now.getTime() + IST_OFFSET_MS);
}

/** An NSE trading day (the shared calendar: weekends + holidays closed) and 09:20:00 ≤ IST time ≤ 15:00:00. */
export function isCanaryWindow(
  now: Date,
  isTradingDay: (istDate: string) => boolean = (d) => nseCalendar().isTradingDay(d),
): boolean {
  if (!isTradingDay(istDate(now))) return false;
  const d = ist(now);
  const t = d.toISOString().slice(11, 19);
  return t >= "09:20:00" && t <= "15:00:00";
}

export interface LiveGuardDeps {
  confirmLive: boolean;
  now: () => Date;
  publicIp: () => Promise<string>;
  expectedIp?: string;
  /** Picks the window: MCX runs 09:15–22:30 IST Mon–Fri; equity / NFO 09:20–15:00 on NSE days. */
  mode?: CanaryMode;
}

/** --confirm-live first (no network), then the window, then the public-IP check. */
export async function checkLiveGuards(d: LiveGuardDeps): Promise<void> {
  if (!d.confirmLive) {
    throw new CanaryRefused("confirm_live_missing", "live run refused: pass --confirm-live to place a real (far-from-market) order");
  }
  if (d.mode === "mcx") {
    assertMcxOrderTime(d.now());
  } else if (!isCanaryWindow(d.now())) {
    throw new CanaryRefused("outside_window", "refused: the live canary runs only 09:20–15:00 IST on weekdays");
  }
  const expected = d.expectedIp ?? REGISTERED_STATIC_IP;
  let ip: string;
  try {
    ip = (await d.publicIp()).trim();
  } catch (e) {
    throw new CanaryRefused("ip_unknown", `refused: could not determine this host's public IP (${msg(e)}); run it on the VM`);
  }
  if (ip !== expected) {
    throw new CanaryRefused("ip_mismatch", `refused: public IP ${ip} is not the registered static IP ${expected}; run it on the VM`);
  }
}

/** MCX: inside the window and outside every news blackout, else refused. Checked before EVERY MCX order. */
export function assertMcxOrderTime(now: Date): void {
  if (!isMcxCanaryWindow(now)) {
    throw new CanaryRefused(
      "outside_window",
      `refused: the MCX live canary runs only ${MCX_CANARY_WINDOW.open.slice(0, 5)}–${MCX_CANARY_WINDOW.close.slice(0, 5)} IST, Monday to Friday (clear of Angel's MCX square-offs)`,
    );
  }
  const b = mcxBlackout(now);
  if (b) throw new CanaryRefused("news_blackout", `refused: news blackout — ${b}`);
}

function assertPositive(v: number, code: string, what: string): void {
  if (!Number.isFinite(v) || v <= 0) throw new CanaryRefused(code, `refused: ${what} is not a positive number (${v})`);
}

/** Equity BUY LIMIT price: pct × LTP rounded DOWN to the tick; pct ≤ 0.9; ≥ lower circuit. */
export function equityLimitPrice(a: { ltp: number; tick: number; lowerCircuit: number | null | undefined; pct?: number }): number {
  assertPositive(a.ltp, "bad_ltp", "LTP");
  assertPositive(a.tick, "bad_tick", "tick size");
  const pct = a.pct ?? EQUITY_MAX_FRACTION;
  if (!(pct > 0 && pct <= EQUITY_MAX_FRACTION)) {
    throw new CanaryRefused("unsafe_fraction", `refused: equity limit must be ≤ ${EQUITY_MAX_FRACTION} × LTP (got ${pct})`);
  }
  const lc = a.lowerCircuit;
  if (lc === null || lc === undefined || !Number.isFinite(lc) || lc <= 0) {
    throw new CanaryRefused("band_unknown", "refused: the stock's price band (lower circuit) is unknown, so the limit cannot be proven inside it");
  }
  const price = roundToTickDirected(a.ltp * pct, a.tick, "down");
  if (price > a.ltp * EQUITY_MAX_FRACTION + 1e-9) {
    throw new CanaryRefused("unsafe_price", `refused: ${price} is above ${EQUITY_MAX_FRACTION} × LTP`);
  }
  if (price < lc) {
    throw new CanaryRefused(
      "below_band",
      `refused: ${price} (= ${pct} × LTP ${a.ltp}) is below the stock's price band (lower circuit ${lc}); pick a stock with a wider band`,
    );
  }
  return price;
}

/** Lower the equity price by 1% (tick-rounded down), else by one tick; null if no room in the band. */
export function equityModifyPrice(a: { price: number; tick: number; lowerCircuit: number }): number | null {
  const onePct = roundToTickDirected(a.price * 0.99, a.tick, "down");
  if (onePct < a.price && onePct >= a.lowerCircuit) return onePct;
  if (a.price - a.tick <= 0) return null;
  const oneTick = roundToTickDirected(a.price - a.tick, a.tick, "nearest");
  return oneTick < a.price && oneTick >= a.lowerCircuit ? oneTick : null;
}

/**
 * The equity SL-L probe's prices: a SELL stop that cannot trigger in the seconds it lives. Trigger
 * = LTP × (1 − 3%) rounded DOWN to the tick (strictly below LTP, ≥ 2% away); limit = trigger − the
 * gap (0.5% of the trigger rounded UP to the tick, at least one tick). Both must lie inside the
 * stock's band (≥ the lower circuit), else refused: pick a stock with a wider band.
 */
export function equityStopLossPrices(a: { ltp: number; tick: number; lowerCircuit: number | null | undefined }): { trigger: number; limit: number } {
  assertPositive(a.ltp, "bad_ltp", "LTP");
  assertPositive(a.tick, "bad_tick", "tick size");
  const lc = a.lowerCircuit;
  if (lc === null || lc === undefined || !Number.isFinite(lc) || lc <= 0) {
    throw new CanaryRefused("band_unknown", "refused: the stock's price band (lower circuit) is unknown, so the SL-L cannot be proven inside it");
  }
  const trigger = roundToTickDirected(a.ltp * (1 - EQUITY_SLL_OFFSET_PCT / 100), a.tick, "down");
  const gap = Math.max(a.tick, roundToTickDirected(trigger * (EQUITY_SLL_GAP_PCT / 100), a.tick, "up"));
  const limit = roundToTickDirected(trigger - gap, a.tick, "nearest");
  if (!(trigger < a.ltp) || ((a.ltp - trigger) / a.ltp) * 100 < EQUITY_SLL_MIN_OFFSET_PCT - 1e-9) {
    throw new CanaryRefused("fill_risk", `refused: the SL-L trigger ${trigger} is not ≥ ${EQUITY_SLL_MIN_OFFSET_PCT}% below LTP ${a.ltp}`);
  }
  if (trigger < lc || limit < lc || !(limit > 0)) {
    throw new CanaryRefused(
      "below_band",
      `refused: the SL-L (trigger ${trigger}, limit ${limit}) would sit below the stock's price band (lower circuit ${lc}); pick a stock with a wider band`,
    );
  }
  return { trigger, limit };
}

/** NFO BUY LIMIT price: offsetPct below LTP, rounded DOWN; must stay within [1.0%, 1.9%] (LPP). */
export function nfoLimitPrice(a: { ltp: number; tick: number; offsetPct?: number }): number {
  assertPositive(a.ltp, "bad_ltp", "LTP");
  assertPositive(a.tick, "bad_tick", "tick size");
  const off = a.offsetPct ?? 1.5;
  if (!(off >= NFO_MIN_OFFSET_PCT)) {
    throw new CanaryRefused("fill_risk", `refused: NFO offset ${off}% is closer than ${NFO_MIN_OFFSET_PCT}% to LTP (fill risk)`);
  }
  if (!(off <= NFO_MAX_OFFSET_PCT)) {
    throw new CanaryRefused(
      "outside_lpp",
      `refused: NFO offset ${off}% is beyond ${NFO_MAX_OFFSET_PCT}%; NSE LPP rejects index-futures limits more than 2% from the reference price`,
    );
  }
  const price = roundToTickDirected(a.ltp * (1 - off / 100), a.tick, "down");
  const actual = ((a.ltp - price) / a.ltp) * 100;
  if (actual < NFO_MIN_OFFSET_PCT || actual > NFO_MAX_OFFSET_PCT) {
    throw new CanaryRefused("outside_lpp", `refused: rounded price ${price} is ${actual.toFixed(3)}% below LTP, outside [1.0%, 1.9%] (LPP)`);
  }
  return price;
}

/**
 * "BTCANARY" + a letter + IST MMDDHHMMSS — 19 alphanumeric chars (Angel's ordertag limit is 20).
 * E equity, F NFO futures, M the MCX 1-lot order; MCX probe orders pass their own letter
 * (Q qty-1 lot check, S SL-L, T off-tick, B below-band).
 */
export function makeCanaryTag(mode: CanaryMode, now: Date, letter?: string): string {
  const s = ist(now).toISOString(); // YYYY-MM-DDTHH:MM:SS
  const stamp = s.slice(5, 7) + s.slice(8, 10) + s.slice(11, 13) + s.slice(14, 16) + s.slice(17, 19);
  return `BTCANARY${letter ?? (mode === "equity" ? "E" : mode === "nfo" ? "F" : "M")}${stamp}`;
}

/** 1 share for equity; exactly 1 lot (a sane lot) for NFO; for MCX exactly 1 lot in the settled unit. */
export function assertCanaryQty(a: { mode: CanaryMode; qty: number; lotSize?: number; qtyUnit?: QtyUnit | null; freezeQty?: number | null }): void {
  if (a.mode === "equity") {
    if (a.qty !== 1) throw new CanaryRefused("qty_cap", `refused: equity canary qty must be exactly 1 (got ${a.qty})`);
    return;
  }
  if (a.mode === "mcx") {
    if (a.qtyUnit !== "units" && a.qtyUnit !== "lots") {
      throw new CanaryRefused("qty_unit_missing", "refused: MCX mode needs --qty-unit units|lots (run scripts/mcx-margin-probe.ts first; there is no default)");
    }
    const lot = a.lotSize ?? 0;
    if (!Number.isInteger(lot) || lot <= 0 || lot > MCX_MAX_LOT_UNITS) {
      throw new CanaryRefused("lot_unknown", `refused: MCX lot size ${lot} is unknown or implausible`);
    }
    const want = mcxQtyFor(a.qtyUnit, lot);
    if (a.qty !== want) {
      throw new CanaryRefused("qty_cap", `refused: MCX canary qty must be exactly 1 lot = ${want} with --qty-unit ${a.qtyUnit} (got ${a.qty})`);
    }
    if (a.freezeQty !== null && a.freezeQty !== undefined && a.qty > a.freezeQty) {
      throw new CanaryRefused("qty_cap", `refused: qty ${a.qty} is above the contract's freeze quantity ${a.freezeQty}`);
    }
    return;
  }
  const lot = a.lotSize ?? 0;
  if (!Number.isInteger(lot) || lot <= 0 || lot > NFO_MAX_LOT_UNITS) {
    throw new CanaryRefused("lot_unknown", `refused: NFO lot size ${lot} is unknown or implausible`);
  }
  if (a.qty !== lot) throw new CanaryRefused("qty_cap", `refused: NFO canary qty must be exactly 1 lot = ${lot} units (got ${a.qty})`);
}

/** Every leaf key of a JSON value as a sorted dot path (arrays as `[]`). */
export function fieldPaths(v: unknown): string[] {
  const out = new Set<string>();
  const walk = (x: unknown, prefix: string): void => {
    if (Array.isArray(x)) {
      if (x.length === 0) out.add(`${prefix}[]`);
      for (const el of x) {
        if (el !== null && typeof el === "object") walk(el, `${prefix}[]`);
        else out.add(`${prefix}[]`);
      }
      return;
    }
    if (x !== null && typeof x === "object") {
      for (const [k, child] of Object.entries(x as Record<string, unknown>)) {
        const p = prefix ? `${prefix}.${k}` : k;
        if (child !== null && typeof child === "object") walk(child, p);
        else out.add(p);
      }
    }
  };
  walk(v, "");
  return [...out].sort();
}

/** The JSON-stable verdict of mapOrderUpdate on one captured message (pinned in fixtures). */
export function summariseMapOrderUpdate(u: OrderUpdate | null): Record<string, unknown> | null {
  return u === null ? null : (JSON.parse(JSON.stringify(u)) as Record<string, unknown>);
}

// ── the run ──────────────────────────────────────────────────────────────────────────────

export interface RestCapture {
  name?: string;
  path: string;
  request: unknown;
  httpStatus: number | null;
  response: unknown;
  atUs: number;
  error?: string;
}

export interface CanaryRest {
  post<T>(path: string, body: unknown): Promise<T>;
}

export interface OrderUpdateTap {
  start(onMessage: (raw: string, recvTsUs: number) => void): Promise<void>;
  stop(): void;
}

export interface CanaryOptions {
  mode: CanaryMode;
  confirmLive: boolean;
  dryRun: boolean;
  /** Equity: the NSE symbol (e.g. "SBIN"). */
  symbol?: string | undefined;
  /** Equity product. DELIVERY default: a mistaken 1-share fill just sits in holdings. */
  product?: "DELIVERY" | "INTRADAY";
  /** Equity limit as a fraction of LTP (≤ 0.9). */
  equityPct?: number;
  /** Equity: run the SL-L probe after the LIMIT (default true; the move runbook's M0.7 gate needs it). */
  equityStopLimit?: boolean;
  /** NFO underlying (default NIFTY); MCX underlying (default CRUDEOILM). */
  underlying?: string;
  nfoOffsetPct?: number;
  nfoModifyOffsetPct?: number;
  /** Wait after each order step for order-update messages (ms). Default 3000. */
  settleMs?: number;
  /** Fixture root; files go in <outDir>/<IST day>/canary-<mode>-<HHMMSS>.json. */
  outDir: string;
  expectedIp?: string;
  /** Refuse a quote whose exchFeedTime is older than this (s). Default 60. */
  maxQuoteAgeSec?: number;
  /** MCX: the quantity unit the margin probe settled. Required for mcx (no default). */
  qtyUnit?: QtyUnit | null;
  /** MCX: far-LIMIT distance below LTP, % (2–10). Default: two ticks above the lower circuit. */
  mcxOffsetPct?: number;
  /** MCX: SL-L trigger distance above LTP, % (2–10). Default: just under the upper circuit. */
  mcxStopOffsetPct?: number;
  /** MCX: probe orders / reads to leave out. */
  mcxSkip?: readonly McxCheckName[];
  /** MCX: allow a bullion underlying (physically settled; the tender trap). Default false. */
  allowBullion?: boolean;
  /** MCX: ₹ per ₹1 move per lot, when the underlying is not in MCX_POINT_VALUE. */
  pointValue?: number;
  /** MCX: skip contracts expiring within this many days. Default 1. */
  minDaysToExpiry?: number;
}

export interface CanaryDeps {
  rest: CanaryRest;
  /** Filled by the capturing fetch (see io.ts makeCapturingRest). */
  captures: RestCapture[];
  orderUpdates: OrderUpdateTap;
  resolveEquity: (symbol: string) => Instrument;
  futuresRows: () => readonly ScripMasterRow[];
  now: () => Date;
  publicIp: () => Promise<string>;
  /** Values to scrub from everything written or printed. */
  secrets: readonly string[];
  log: (line: string) => void;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type CanaryStatus = "ok" | "refused" | "filled" | "rejected" | "error" | "aborted" | "open_order_remaining";

/**
 * Process exit code for a canary outcome: 0 ok · 1 error · 2 refused · 3 FILLED or an order
 * possibly still open (act now) · 4 rejected (captured; nothing open) · 130 aborted.
 */
export function canaryExitCode(status: CanaryStatus): number {
  switch (status) {
    case "ok":
      return 0;
    case "refused":
      return 2;
    case "filled":
    case "open_order_remaining":
      return 3;
    case "rejected":
      return 4;
    case "aborted":
      return 130;
    default:
      return 1;
  }
}

/** What one probe order did (MCX probes; the equity SL-L probe). */
export interface ProbeCheckResult {
  ordertag: string;
  orderId: string | null;
  request: Record<string, unknown>;
  /**
   * rejected_rest — placeOrder answered status:false (no order); rejected_exchange — accepted, then
   * the order book shows it rejected; accepted_resting — it rested (and was cancelled); filled;
   * unknown — not visible / ambiguous; skipped — not sent (see note).
   */
  outcome: "rejected_rest" | "rejected_exchange" | "accepted_resting" | "filled" | "unknown" | "skipped";
  errorcode?: string;
  message?: string;
  orderStatus?: string;
  text?: string;
  cancelled?: boolean;
  /** The order never rested, or it was cancelled and the final order-book check proved it closed. */
  closed?: boolean;
  note?: string;
}
/** The MCX name of a probe result (unchanged shape). */
export type McxCheckResult = ProbeCheckResult;

/** The equity SL-L probe (the move runbook's M0.7 gate: does Angel accept NSE equity STOPLOSS_LIMIT?). */
export interface EquitySllReport {
  /**
   * ACCEPTED — Angel took the STOPLOSS_LIMIT (it rested, e.g. "trigger pending", or even filled);
   * REJECTED — placeOrder refused it, or the order book shows it rejected (`message` has Angel's
   * words: a rejection for another reason, e.g. margin or the band, says nothing about SL-L);
   * UNPROVEN — not sent (skipped: see `message`), or never visible: run it again.
   */
  verdict: "ACCEPTED" | "REJECTED" | "UNPROVEN";
  /** The order never rested, or its cancel was proven by the final order-book check. */
  closedProven: boolean;
  transactiontype: "SELL";
  product: "INTRADAY";
  ltp: number | null;
  trigger: number | null;
  limit: number | null;
  /** Angel's words: the placeOrder errorcode + message, or the order book's text; or why it was skipped. */
  message: string;
  check: ProbeCheckResult;
}

/** MCX M0 — what the MCX canary settles (each field is a fact the MCX build is waiting for). */
export interface McxCanaryReport {
  underlying: string;
  qtyUnit: QtyUnit;
  lotSize: number;
  pointValue: number;
  freezeQty: number | null;
  session: McxSession;
  /** INTRADAY and CARRYFORWARD margin for the exact order (CARRYFORWARD carries no broker leverage). */
  marginPreflight: {
    qty: number;
    price: number;
    notionalPerLot: number;
    intraday: { totalMarginRequired: number; fraction: number } | null;
    carryforward: { totalMarginRequired: number; fraction: number } | null;
    verdict: "ok" | "refused" | "unavailable";
    note: string;
  } | null;
  checks: { lotMultiple?: McxCheckResult; stopLossLimit?: McxCheckResult; offTick?: McxCheckResult; outOfBand?: McxCheckResult };
  /** symbolname / exchange / quantity / lotsize … of the 1-lot order's order-book row. */
  orderBookRow: Record<string, unknown> | null;
  /**
   * The book's `quantity` against what we sent: as_sent; book_in_lots (book shows sent ÷ lotsize);
   * sent_read_as_lots (book shows sent × lotsize — Angel took our quantity as lots); other.
   */
  quantityEcho: "as_sent" | "book_in_lots" | "sent_read_as_lots" | "other" | null;
  positionRows: Record<string, unknown>[];
  tradeRows: Record<string, unknown>[];
  netqtyNote: string;
}

export interface CanaryReport {
  kind: "bastrade-live-canary";
  version: 1;
  mode: CanaryMode;
  /** MCX: the session the run was in (the MCX canary runs once by day and once after 20:00). */
  session?: { name: McxSession; istTime: string };
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  ordertag: string;
  orderId: string | null;
  instrument: Record<string, unknown> | null;
  quote: {
    ltp: number | null;
    lowerCircuit: number | null;
    upperCircuit: number | null;
    exchFeedTime: unknown;
    ageSec: number | null;
  } | null;
  prices: { place?: number; modify?: number | null };
  /** The fresh quote the modify was priced from. */
  quoteBeforeModify?: { ltp: number; lowerCircuit: number | null; upperCircuit: number | null; exchFeedTime: unknown; ageSec: number };
  steps: RestCapture[];
  orderBookEntries: Record<string, unknown>;
  orderUpdates: { recv_ts_us: number; message: unknown }[];
  observed: {
    placeResponseFields: string[];
    orderBookFields: string[];
    orderUpdateFields: string[];
    ordertagEchoed: { placeResponse: boolean; orderBook: boolean; orderUpdates: boolean };
    mapOrderUpdateResults: (Record<string, unknown> | null)[];
  };
  outcome: { status: CanaryStatus; errors: string[]; warnings: string[]; openCanaryOrdersRemaining: number };
  fixturePath: string;
  mcx?: McxCanaryReport;
  /** Equity: the SL-L probe (absent when it did not run: equityStopLimit false, or the LIMIT step did not end ok). */
  equitySll?: EquitySllReport;
}

type OrderRow = Record<string, unknown>;

/** A REST step failed; keeps the underlying error (a BrokerError says whether the call is ambiguous). */
class StepError extends Error {
  constructor(
    readonly stepName: string,
    readonly inner: unknown,
  ) {
    super(`${stepName} failed: ${msg(inner)}`);
    this.name = "StepError";
  }
}

/** One order this run sent (or tried to): the 1-lot order, or an MCX probe order. */
interface OrderAttempt {
  /** Step-name prefix ("" for the 1-lot order, so its step names are unchanged). */
  prefix: string;
  tag: string;
  orderId: string | null;
  variety: string;
  qty: number;
  /** A terminal state was observed (or verified closed): the final check skips it. */
  settled: boolean;
  /** placeOrder answered a DEFINITE status:false: no order exists unless the book shows one. */
  definitelyNotPlaced: boolean;
  /** After verification: 0 closed, n still open, -1 unknown. */
  remaining: number;
  finalRow: OrderRow | null;
}

const MCX_ROW_FIELDS = [
  "symbolname",
  "exchange",
  "tradingsymbol",
  "symboltoken",
  "quantity",
  "lotsize",
  "producttype",
  "variety",
  "ordertype",
  "instrumenttype",
  "expirydate",
  "orderstatus",
  "status",
  "text",
] as const;

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Run one canary. Never throws: every outcome (including refusals) is in the report. */
export async function runCanary(opts: CanaryOptions, deps: CanaryDeps): Promise<CanaryReport> {
  const startedAt = deps.now();
  const sleep = deps.sleep ?? defaultSleep;
  const settleMs = opts.settleMs ?? 3000;
  const tag = makeCanaryTag(opts.mode, startedAt);
  const log = (line: string): void => deps.log(redactRawText(line, deps.secrets));
  const report: CanaryReport = {
    kind: "bastrade-live-canary",
    version: 1,
    mode: opts.mode,
    ...(opts.mode === "mcx" ? { session: { name: mcxSession(startedAt), istTime: istTimeOf(startedAt) } } : {}),
    dryRun: opts.dryRun,
    startedAt: startedAt.toISOString(),
    finishedAt: "",
    ordertag: tag,
    orderId: null,
    instrument: null,
    quote: null,
    prices: {},
    steps: [],
    orderBookEntries: {},
    orderUpdates: [],
    observed: {
      placeResponseFields: [],
      orderBookFields: [],
      orderUpdateFields: [],
      ordertagEchoed: { placeResponse: false, orderBook: false, orderUpdates: false },
      mapOrderUpdateResults: [],
    },
    outcome: { status: "ok", errors: [], warnings: [], openCanaryOrdersRemaining: 0 },
    fixturePath: "",
  };
  const mcxSkip = new Set<McxCheckName>(opts.mcxSkip ?? []);

  const checkAbort = (): void => {
    if (deps.signal?.aborted) throw new CanaryAborted(deps.signal.reason);
  };

  /** One REST call, labelled in the report (the capturing fetch records the envelope). */
  async function step<T>(name: string, path: string, body: unknown): Promise<T> {
    const from = deps.captures.length;
    try {
      return await deps.rest.post<T>(path, body);
    } catch (e) {
      if (deps.captures.length === from) {
        deps.captures.push({ path, request: body, httpStatus: null, response: null, atUs: nowUs(), error: msg(e) });
      } else {
        deps.captures[deps.captures.length - 1]!.error = msg(e);
      }
      throw new StepError(name, e);
    } finally {
      for (let i = from; i < deps.captures.length; i += 1) {
        deps.captures[i]!.name = name;
        report.steps.push(deps.captures[i]!);
      }
    }
  }

  async function orderBook(name: string): Promise<OrderRow[]> {
    const rows = await step<OrderRow[] | null>(name, CANARY_PATHS.orderBook, {});
    return Array.isArray(rows) ? rows : [];
  }

  const oursFor = (a: OrderAttempt, rows: OrderRow[]): OrderRow[] =>
    rows.filter((r) => (a.orderId !== null && r.orderid === a.orderId) || r.ordertag === a.tag);
  const statusOf = (r: OrderRow | undefined | null): string => String(r?.orderstatus ?? r?.status ?? "").toLowerCase();
  /** C2 — "complete", or ANY filled quantity (a partial fill on a cancelled order is still a position). */
  const isFilled = (r: OrderRow | undefined): boolean => statusOf(r) === "complete" || (num(r?.filledshares) ?? 0) > 0;

  // The 1-lot (or 1-share) order. Its orderId IS report.orderId, so the fixture and every log line
  // keep reading the one field.
  const main: OrderAttempt = {
    prefix: "",
    tag,
    get orderId(): string | null {
      return report.orderId;
    },
    set orderId(v: string | null) {
      report.orderId = v;
    },
    variety: "NORMAL",
    qty: 0,
    settled: false,
    definitelyNotPlaced: false,
    remaining: 0,
    finalRow: null,
  };
  /** Every order this run sent or tried to send, in order. The final check covers each unsettled one. */
  const attempts: OrderAttempt[] = [];
  const ours = (rows: OrderRow[]): OrderRow[] => oursFor(main, rows);

  let wsStarted = false;
  let filledAnnounced = false;
  let exchange = "";
  let tradingsymbol = "";
  let symboltoken = "";
  let producttype = "";
  let qty = 0;
  let tick = 0;
  let firstLc: number | null = null;
  let firstUc: number | null = null;
  /** MCX: the quote the latest order was priced from. */
  let lastMcxQuote: QuoteSnapshot | null = null;

  /** A real position now exists: say so loudly, once, with square-off instructions. Exit code 3. */
  function markFilled(r: OrderRow | undefined, when: string, a: OrderAttempt = main): void {
    if (report.outcome.status !== "open_order_remaining") report.outcome.status = "filled";
    if (filledAnnounced) return;
    filledAnnounced = true;
    const q = a.qty || qty;
    const unit =
      opts.mode === "equity"
        ? `${q} share`
        : opts.mode === "nfo"
          ? `1 lot (${q} units)`
          : `quantity ${q}${opts.qtyUnit === "units" && report.mcx ? ` = ${q / report.mcx.lotSize} lot(s) if units` : " lot(s)"}`;
    log(
      `[canary] !!! ORDER FILLED ${when}: filled ${String(r?.filledshares ?? "?")} of ${q} @ ${String(r?.averageprice ?? "?")} — a REAL ${tradingsymbol} position now exists.`,
    );
    log(
      `[canary] !!! SQUARE IT OFF: Angel One app → Positions → ${tradingsymbol} → Exit (${unit}). ` +
        (producttype === "DELIVERY"
          ? "DELIVERY: the share sits in holdings; sell it whenever you like."
          : opts.mode === "mcx"
            ? "INTRADAY: square off NOW (Angel auto-squares MCX at 23:40, or 23:10 on option-devolvement days, and charges ₹20 + GST)."
            : "INTRADAY: square off NOW (Angel auto-squares later and charges ~₹20 + GST)."),
    );
  }

  try {
    await checkLiveGuards({
      confirmLive: opts.dryRun || opts.confirmLive,
      now: deps.now,
      publicIp: deps.publicIp,
      mode: opts.mode,
      ...(opts.expectedIp !== undefined ? { expectedIp: opts.expectedIp } : {}),
    });
    // C6 — the order book is rate-limited to 1 request/s; a live run must settle ≥ 1 s per step.
    if (!opts.dryRun && settleMs < MIN_LIVE_SETTLE_MS) {
      throw new CanaryRefused("settle_too_short", `refused: --settle-ms must be ≥ ${MIN_LIVE_SETTLE_MS} for a live run (got ${settleMs}); getOrderBook allows 1 request/s`);
    }

    // 1. Instrument + qty.
    if (opts.mode === "equity") {
      if (!opts.symbol) throw new CanaryRefused("symbol_missing", "refused: equity mode needs --symbol");
      let inst: Instrument;
      try {
        inst = deps.resolveEquity(opts.symbol);
      } catch (e) {
        throw new CanaryRefused("unknown_symbol", `refused: ${msg(e)}`);
      }
      exchange = inst.exchange;
      tradingsymbol = inst.tradingsymbol;
      symboltoken = inst.symboltoken;
      tick = inst.tickSize;
      producttype = opts.product ?? "DELIVERY";
      qty = 1;
      assertCanaryQty({ mode: "equity", qty });
      report.instrument = { exchange, tradingsymbol, symboltoken, tickSize: tick };
    } else if (opts.mode === "nfo") {
      const underlying = opts.underlying ?? "NIFTY";
      const today = ist(deps.now()).toISOString().slice(0, 10);
      const c = pickIndexFutures(deps.futuresRows(), { underlying, today, count: 1 })[0];
      if (!c) throw new CanaryRefused("no_contract", `refused: no unexpired ${underlying} FUTIDX contract in the scrip master`);
      exchange = c.exchange;
      tradingsymbol = c.tradingsymbol;
      symboltoken = c.token;
      tick = c.tickSize;
      producttype = "INTRADAY";
      qty = c.lotSize;
      assertCanaryQty({ mode: "nfo", qty, lotSize: c.lotSize });
      report.instrument = { exchange, tradingsymbol, symboltoken, tickSize: tick, lotSize: c.lotSize, expiry: c.expiry };
    } else {
      selectMcxContract();
    }
    main.qty = qty;

    // 2. Quote (LTP + band). C5 — it must be for OUR token and fresh.
    checkAbort();
    const first = await readQuote("quote");
    report.quote = first;
    const ltp = first.ltp;
    const { lowerCircuit, upperCircuit } = first;
    firstLc = lowerCircuit;
    firstUc = upperCircuit;

    // 3. Prices (every guard runs before anything is sent).
    let price: number;
    let modifyPrice: number | null;
    if (opts.mode === "equity") {
      price = equityLimitPrice({ ltp, tick, lowerCircuit, ...(opts.equityPct !== undefined ? { pct: opts.equityPct } : {}) });
      modifyPrice = equityModifyPrice({ price, tick, lowerCircuit: lowerCircuit! });
    } else if (opts.mode === "nfo") {
      price = nfoLimitPrice({ ltp, tick, offsetPct: opts.nfoOffsetPct ?? 1.5 });
      modifyPrice = nfoLimitPrice({ ltp, tick, offsetPct: opts.nfoModifyOffsetPct ?? 1.75 });
      if (lowerCircuit !== null && Math.min(price, modifyPrice) < lowerCircuit) {
        throw new CanaryRefused("below_band", `refused: ${Math.min(price, modifyPrice)} is below the contract's lower band ${lowerCircuit}`);
      }
      if (!(modifyPrice < price)) modifyPrice = null;
    } else {
      // Provisional (for the margin preflight and the log): every MCX order is re-priced from a
      // fresh quote right before it is placed.
      price = mcxLimitPrice({ ltp, tick, lowerCircuit, offsetPct: opts.mcxOffsetPct });
      modifyPrice = mcxModifyPrice({ ltp, tick, lowerCircuit, placed: price });
    }
    report.prices = { place: price, modify: modifyPrice };
    log(
      `[canary] ${opts.mode}: ${tradingsymbol} (${exchange}:${symboltoken}) LTP ${ltp}` +
        (lowerCircuit !== null ? ` band ${lowerCircuit}–${upperCircuit ?? "?"}` : "") +
        ` → BUY LIMIT ${qty} @ ${price} ${producttype}, modify → ${modifyPrice ?? "(skipped)"}, tag ${tag}` +
        (opts.mode === "equity" && opts.equityStopLimit !== false ? "; then the SL-L probe (SELL STOPLOSS_LIMIT 1, INTRADAY, ~3% below LTP)" : ""),
    );

    // C4 — never stack canaries: refuse if an earlier BTCANARY order is still open.
    checkAbort();
    const pre = await orderBook("orderbook_preflight");
    const priorOpen = pre.filter((r) => String(r.ordertag ?? "").startsWith(CANARY_TAG_PREFIX) && !TERMINAL.has(statusOf(r)));
    if (priorOpen.length > 0) {
      throw new CanaryRefused(
        "canary_already_open",
        `refused: ${priorOpen.length} ${CANARY_TAG_PREFIX} order(s) already open (${priorOpen.map((r) => String(r.orderid)).join(", ")}); cancel them in the Angel One app first`,
      );
    }

    // MCX interlock 1 — the margin of the EXACT order must look like ONE lot (read-only).
    if (opts.mode === "mcx") {
      checkAbort();
      await marginPreflight(ltp, price);
    }

    // 4. Order-update listener before placing, so no message is missed.
    checkAbort();
    try {
      await deps.orderUpdates.start((raw, recvTsUs) => {
        let message: unknown = raw;
        try {
          message = JSON.parse(raw);
        } catch {
          /* keep raw text */
        }
        report.orderUpdates.push({ recv_ts_us: recvTsUs, message });
      });
      wsStarted = true;
    } catch (e) {
      report.outcome.warnings.push(`order-update WebSocket did not connect: ${msg(e)} (REST capture continues)`);
      log(`[canary] WARNING: order-update WebSocket did not connect: ${msg(e)}`);
    }

    // MCX interlock 2 — with --qty-unit units, quantity 1 is NOT a whole lot and must not rest.
    // If Angel accepts it, quantity is in LOTS and the 1-lot order (quantity = lotsize) would be
    // lotsize lots: stop before sending it.
    // Review H1: continue ONLY on a rejection that is positively the lot-multiple one.
    if (opts.mode === "mcx" && opts.qtyUnit === "units" && report.mcx!.lotSize > 1) {
      const lp = await freshMcxPrice("lot_");
      const res = await probeOrder("lotMultiple", "lot_", "Q", limitBody(lp, 1), (r) => (report.mcx!.checks.lotMultiple = r));
      if (res.outcome === "filled" || report.outcome.status !== "ok") return report;
      if (res.outcome === "accepted_resting" || res.outcome === "unknown") {
        throw new Error(
          `Angel ACCEPTED quantity 1 on ${tradingsymbol} (lotsize ${report.mcx!.lotSize}): MCX quantity is NOT in units. Read as LOTS, the 1-lot order ` +
            `(quantity ${qty}) would be ${qty} lots, so it was NOT placed; the quantity-1 order was cancelled. Re-run scripts/mcx-margin-probe.ts and use --qty-unit lots if it agrees`,
        );
      }
      if (!isLotMultipleRejection(res)) {
        const why = `${res.errorcode ? `${res.errorcode} ` : ""}${res.message ?? ""} ${res.text ?? ""}`.trim();
        throw new Error(
          `the quantity-1 check was rejected for a reason that is not the lot size ("${why}"), so it proves nothing about the quantity unit — ` +
            `STOPPED before the 1-lot order (quantity ${qty}). Re-run later; if it repeats, tell the lead`,
        );
      }
    }

    // MCX — re-quote and re-price right before the place (review M2): the first quote is seconds old.
    if (opts.mode === "mcx") {
      price = await freshMcxPrice("");
      modifyPrice = mcxModifyPrice({ ltp: lastMcxQuote!.ltp, tick, lowerCircuit: lastMcxQuote!.lowerCircuit ?? firstLc, placed: price });
      report.prices = { place: price, modify: modifyPrice };
    }

    // 5. Place.
    checkAbort();
    attempts.push(main);
    const placed = await step<{ orderid?: string; uniqueorderid?: string }>("place", CANARY_PATHS.place, {
      variety: "NORMAL",
      tradingsymbol,
      symboltoken,
      transactiontype: "BUY",
      exchange,
      ordertype: "LIMIT",
      producttype,
      duration: "DAY",
      price: String(price),
      squareoff: "0",
      stoploss: "0",
      quantity: String(qty),
      ordertag: tag,
    });
    report.orderId = placed?.orderid ? String(placed.orderid) : null;
    log(`[canary] placed order ${report.orderId ?? "(no orderid in response)"}`);
    await sleep(settleMs, deps.signal);
    checkAbort();

    const afterPlace = ours(await orderBook("orderbook_after_place"))[0];
    report.orderBookEntries.afterPlace = afterPlace ?? null;
    if (!report.orderId && afterPlace?.orderid) report.orderId = String(afterPlace.orderid);
    if (isFilled(afterPlace)) {
      // A partial fill leaves the rest working: the finally block cancels the remainder.
      if (TERMINAL.has(statusOf(afterPlace))) main.settled = true;
      markFilled(afterPlace, "right after placing");
      return report;
    }
    if (statusOf(afterPlace) === "rejected") {
      main.settled = true;
      report.outcome.status = "rejected";
      log(`[canary] order REJECTED by the broker/exchange: ${String(afterPlace?.text ?? "")}`);
      return report;
    }

    // 6. Modify (price lower) — priced from a FRESH quote (the first one is seconds old by now),
    //    re-checked for staleness and distance. If the market moved towards the working order,
    //    or the fresh quote is unusable, skip the modify and cancel straight away.
    if (modifyPrice !== null && report.orderId) {
      checkAbort();
      modifyPrice = await freshModifyPrice(price, tick, lowerCircuit);
      report.prices.modify = modifyPrice;
    }
    if (modifyPrice !== null && report.orderId) {
      checkAbort();
      await step("modify", CANARY_PATHS.modify, {
        variety: "NORMAL",
        orderid: report.orderId,
        ordertype: "LIMIT",
        producttype,
        duration: "DAY",
        price: String(modifyPrice),
        quantity: String(qty),
        tradingsymbol,
        symboltoken,
        exchange,
      });
      log(`[canary] modified ${report.orderId} → ${modifyPrice}`);
      await sleep(settleMs, deps.signal);
      checkAbort();
      const afterModify = ours(await orderBook("orderbook_after_modify"))[0];
      report.orderBookEntries.afterModify = afterModify ?? null;
      if (isFilled(afterModify)) {
        if (TERMINAL.has(statusOf(afterModify))) main.settled = true;
        markFilled(afterModify, "after the modify");
        return report;
      }
    } else if (!report.outcome.warnings.some((w) => w.startsWith("modify skipped"))) {
      report.outcome.warnings.push("modify skipped (no room inside the band, or no order id)");
    }

    // 7. Cancel.
    if (report.orderId) {
      checkAbort();
      await step("cancel", CANARY_PATHS.cancel, { variety: "NORMAL", orderid: report.orderId });
      log(`[canary] cancel sent for ${report.orderId}`);
      await sleep(settleMs, deps.signal);
    }

    // MCX — verify the 1-lot order is closed NOW, then run the probe orders one at a time.
    if (opts.mode === "mcx") {
      await verifyClosed(main);
      main.settled = true;
      if (report.outcome.status !== "ok") return report;
      await mcxProbeOrders();
    }

    // Equity — the SL-L probe, only once the LIMIT is proven closed (the move runbook's M0.7 gate).
    if (opts.mode === "equity" && opts.equityStopLimit !== false) {
      await verifyClosed(main);
      main.settled = true;
      if (report.outcome.status !== "ok") return report;
      await equityStopLimitProbe();
    }
  } catch (e) {
    if (e instanceof CanaryRefused) report.outcome.status = "refused";
    else if (e instanceof CanaryAborted) report.outcome.status = "aborted";
    else report.outcome.status = "error";
    report.outcome.errors.push(redactRawText(msg(e), deps.secrets));
    log(`[canary] ${report.outcome.status.toUpperCase()}: ${msg(e)}`);
  } finally {
    // 8. Clean up: whatever happened, no canary order may stay open — and a fill is never "ok".
    for (const a of attempts) {
      if (a.settled) continue;
      await verifyClosed(a);
      a.settled = true;
    }
    // An abort / error mid-probe: the SL-L's closure is what the final check just proved (or not).
    const sllAttempt = report.equitySll ? attempts.find((x) => x.tag === report.equitySll!.check.ordertag) : undefined;
    if (report.equitySll && sllAttempt) report.equitySll.closedProven = sllAttempt.remaining === 0;
    // MCX — read the position and trade books (read-only) once any order went out; skipped on abort.
    if (report.mcx && attempts.length > 0 && !mcxSkip.has("positions") && report.outcome.status !== "aborted") {
      await readPositions();
    }
    if (wsStarted) {
      await sleep(Math.min(settleMs, 500));
      deps.orderUpdates.stop();
    }
    report.finishedAt = deps.now().toISOString();
    summarise();
    writeFixture();
    printSummary();
  }
  return report;

  /** MCX: the contract, the quantity in the settled unit, and the report's mcx block. */
  function selectMcxContract(): void {
    if (opts.qtyUnit !== "units" && opts.qtyUnit !== "lots") {
      throw new CanaryRefused("qty_unit_missing", "refused: MCX mode needs --qty-unit units|lots (run scripts/mcx-margin-probe.ts first; there is no default)");
    }
    if (opts.qtyUnit === "units" && mcxSkip.has("lot")) {
      throw new CanaryRefused(
        "lot_check_required",
        "refused: --mcx-skip lot is not allowed with --qty-unit units — the quantity-1 check is what stops a lots-reading Angel from getting a lotsize× order",
      );
    }
    const underlying = (opts.underlying ?? MCX_DEFAULT_UNDERLYING).toUpperCase();
    if (isBullion(underlying) && !opts.allowBullion) {
      throw new CanaryRefused(
        "bullion",
        `refused: ${underlying} is bullion (physically settled): Angel blocks it before the tender period and liquidates longs on tender day 1. ` +
          "Use CRUDEOILM (cash-settled) for the canary, or pass --allow-bullion",
      );
    }
    const today = ist(deps.now()).toISOString().slice(0, 10);
    const c = pickMcxFutures(deps.futuresRows(), { underlying, today, minDaysToExpiry: opts.minDaysToExpiry ?? 1 })[0];
    if (!c) throw new CanaryRefused("no_contract", `refused: no unexpired MCX ${underlying} future (exch_seg MCX, FUTCOM/FUTIDX) in the scrip master`);
    const pointValue = opts.pointValue ?? MCX_POINT_VALUE[underlying];
    if (!(pointValue !== undefined && Number.isFinite(pointValue) && pointValue > 0)) {
      throw new CanaryRefused("point_value_unknown", `refused: the point value (₹ per ₹1 move per lot) of ${underlying} is not known; pass --point-value from the MCX contract specification`);
    }
    exchange = c.exchange;
    tradingsymbol = c.tradingsymbol;
    symboltoken = c.token;
    tick = c.tickSize;
    producttype = "INTRADAY";
    qty = mcxQtyFor(opts.qtyUnit, c.lotSize);
    assertCanaryQty({ mode: "mcx", qty, lotSize: c.lotSize, qtyUnit: opts.qtyUnit, freezeQty: c.freezeQty });
    report.instrument = {
      exchange,
      tradingsymbol,
      symboltoken,
      tickSize: tick,
      lotSize: c.lotSize,
      expiry: c.expiry,
      freezeQty: c.freezeQty,
      instrumentType: c.instrumentType,
    };
    report.mcx = {
      underlying,
      qtyUnit: opts.qtyUnit,
      lotSize: c.lotSize,
      pointValue,
      freezeQty: c.freezeQty,
      session: report.session!.name,
      marginPreflight: null,
      checks: {},
      orderBookRow: null,
      quantityEcho: null,
      positionRows: [],
      tradeRows: [],
      netqtyNote: "",
    };
  }

  /** A plain far BUY LIMIT body for this contract. */
  function limitBody(price: number, quantity: number): Record<string, unknown> {
    return {
      variety: "NORMAL",
      tradingsymbol,
      symboltoken,
      transactiontype: "BUY",
      exchange,
      ordertype: "LIMIT",
      producttype,
      duration: "DAY",
      price: String(price),
      squareoff: "0",
      stoploss: "0",
      quantity: String(quantity),
    };
  }

  /**
   * MCX interlock 1: margin/v1/batch for the exact order, INTRADAY and CARRYFORWARD. More than one
   * lot's margin in either → refused. CARRYFORWARD carries no broker leverage (a 4× leveraged
   * INTRADAY margin can make ten lots look like one), so with quantity > 1 it must be available.
   */
  async function marginPreflight(ltp: number, price: number): Promise<void> {
    const m = report.mcx!;
    const notional = oneLotNotional(ltp, m.pointValue);
    const one = async (product: "INTRADAY" | "CARRYFORWARD"): Promise<{ total: number | null; note: string }> => {
      try {
        const data = await step<{ totalMarginRequired?: unknown } | null>(`margin_preflight_${product.toLowerCase()}`, CANARY_PATHS.margin, {
          positions: [{ exchange, qty, price, productType: product, token: symboltoken, tradeType: "BUY", orderType: "LIMIT" }],
        });
        const t = num(data?.totalMarginRequired);
        return t !== null && t > 0 ? { total: t, note: "" } : { total: null, note: `no usable totalMarginRequired (${String(data?.totalMarginRequired)})` };
      } catch (e) {
        return { total: null, note: msg(e instanceof StepError ? e.inner : e) };
      }
    };
    const intra = await one("INTRADAY");
    const cf = await one("CARRYFORWARD");
    const judged = (t: number | null) => (t === null ? null : { t, j: judgePreflightMargin({ margin: t, notionalPerLot: notional }) });
    const ji = judged(intra.total);
    const jc = judged(cf.total);
    const mp: NonNullable<McxCanaryReport["marginPreflight"]> = {
      qty,
      price,
      notionalPerLot: notional,
      intraday: ji ? { totalMarginRequired: ji.t, fraction: ji.j.fraction } : null,
      carryforward: jc ? { totalMarginRequired: jc.t, fraction: jc.j.fraction } : null,
      verdict: "ok",
      note: "",
    };
    m.marginPreflight = mp;
    const bad = [ji && !ji.j.ok ? `INTRADAY: ${ji.j.reason}` : null, jc && !jc.j.ok ? `CARRYFORWARD: ${jc.j.reason}` : null].filter((x): x is string => x !== null);
    if (bad.length > 0) {
      mp.verdict = "refused";
      mp.note = bad.join("; ");
      log(`[canary] margin preflight: qty ${qty} → ${mp.note}`);
      throw new CanaryRefused("margin_too_high", `refused: ${mp.note}. Nothing was placed. Re-run scripts/mcx-margin-probe.ts; if it says LOTS, use --qty-unit lots`);
    }
    if (jc === null) {
      mp.verdict = "unavailable";
      mp.note = `CARRYFORWARD margin unavailable (${cf.note})${ji ? `; INTRADAY: ${ji.j.reason}` : `; INTRADAY unavailable (${intra.note})`}`;
      if (qty > 1) {
        throw new CanaryRefused(
          "margin_unavailable",
          `refused: the margin preflight failed — ${mp.note}. With --qty-unit units the quantity (${qty}) is > 1, and the CARRYFORWARD margin (no broker leverage) ` +
            "is what proves it is ONE lot — not placing. Re-run, or run scripts/mcx-margin-probe.ts",
        );
      }
      report.outcome.warnings.push(`margin preflight unavailable (${mp.note}); the quantity is 1, so a misread unit cannot oversize the order — continuing`);
      log(`[canary] WARNING: margin preflight unavailable; quantity 1 — continuing`);
      return;
    }
    mp.note = `CARRYFORWARD: ${jc.j.reason}${ji ? `; INTRADAY: ${ji.j.reason}` : `; INTRADAY unavailable (${intra.note})`}`;
    if (!ji) report.outcome.warnings.push(`INTRADAY margin preflight unavailable (${intra.note}); CARRYFORWARD shows one lot`);
    log(`[canary] margin preflight: qty ${qty} → ${mp.note}`);
  }

  /**
   * MCX (review M2): the window and blackouts re-checked, a fresh quote (≤ 10 s old) for THIS order,
   * and the far LIMIT re-priced from it (≥ 2% below LTP). Refuses (CanaryRefused) otherwise.
   */
  async function freshMcxPrice(prefix: string): Promise<number> {
    checkAbort();
    assertMcxOrderTime(deps.now());
    const q = await readQuote(prefix === "" ? "quote_before_place" : `${prefix}quote`);
    lastMcxQuote = q;
    return mcxLimitPrice({ ltp: q.ltp, tick, lowerCircuit: q.lowerCircuit ?? firstLc, offsetPct: opts.mcxOffsetPct });
  }

  /**
   * One probe order (MCX probes; the equity SL-L): place → book → (rejected | filled | cancel →
   * verify). Every probe order is closed before this returns; on an abort or error the finally block
   * verifies it instead. `store` receives the result first (so an abort still leaves it in the report).
   */
  async function probeOrder(
    key: string,
    prefix: string,
    letter: string,
    body: Record<string, unknown>,
    store: (r: ProbeCheckResult) => void,
  ): Promise<ProbeCheckResult> {
    const ptag = makeCanaryTag(opts.mode, startedAt, letter);
    const a: OrderAttempt = {
      prefix,
      tag: ptag,
      orderId: null,
      variety: String(body.variety ?? "NORMAL"),
      qty: Number(body.quantity),
      settled: false,
      definitelyNotPlaced: false,
      remaining: 0,
      finalRow: null,
    };
    const res: ProbeCheckResult = { ordertag: ptag, orderId: null, request: { ...body, ordertag: ptag }, outcome: "unknown" };
    store(res);
    checkAbort();
    attempts.push(a);
    let restRejected = false;
    try {
      const placed = await step<{ orderid?: string }>(`${prefix}place`, CANARY_PATHS.place, { ...body, ordertag: ptag });
      a.orderId = placed?.orderid ? String(placed.orderid) : null;
    } catch (e) {
      const inner = e instanceof StepError ? e.inner : e;
      res.message = msg(inner);
      if (inner instanceof BrokerError) res.errorcode = inner.errorcode;
      // A DEFINITE status:false means no order exists (one book read confirms); anything else
      // (timeout, transport, AB1004/AB2000…) may have placed it: the verify re-reads, else UNKNOWN.
      restRejected = inner instanceof BrokerError && !isAmbiguousBrokerError(inner);
      a.definitelyNotPlaced = restRejected;
    }
    res.orderId = a.orderId;
    if (restRejected || a.orderId === null) {
      // No order id: the book (by our tag) is the only witness. verifyClosed cancels anything working.
      await verifyClosed(a);
      a.settled = true;
      res.orderId = a.orderId;
      res.closed = a.remaining === 0;
      const fr = a.finalRow;
      if (fr) {
        res.orderStatus = statusOf(fr);
        res.text = String(fr.text ?? "");
        res.outcome = isFilled(fr) ? "filled" : statusOf(fr) === "rejected" ? "rejected_exchange" : "accepted_resting";
        if (res.outcome === "accepted_resting") res.cancelled = a.remaining === 0;
      } else if (restRejected) {
        res.outcome = "rejected_rest";
        log(`[canary] ${key}: rejected at placeOrder${res.errorcode ? ` (${res.errorcode})` : ""}: ${res.message ?? ""}`);
      } else {
        res.outcome = "unknown";
      }
      return res;
    }
    log(`[canary] ${key}: placed ${a.orderId}`);
    await sleep(settleMs, deps.signal);
    checkAbort();
    const row = oursFor(a, await orderBook(`${prefix}orderbook_after_place`))[0];
    if (row) {
      res.orderStatus = statusOf(row);
      res.text = String(row.text ?? "");
    }
    if (isFilled(row)) {
      if (TERMINAL.has(statusOf(row))) a.settled = true;
      res.outcome = "filled";
      res.closed = a.settled;
      markFilled(row, `(the ${key} probe order)`, a);
      return res;
    }
    if (statusOf(row) === "rejected") {
      a.settled = true;
      res.closed = true;
      res.outcome = "rejected_exchange";
      log(`[canary] ${key}: rejected by the broker/exchange: ${res.text}`);
      return res;
    }
    // Working (open / trigger pending / …), or not visible yet: cancel it and verify.
    res.outcome = row ? "accepted_resting" : "unknown";
    checkAbort();
    await step(`${prefix}cancel`, CANARY_PATHS.cancel, { variety: a.variety, orderid: a.orderId });
    log(`[canary] ${key}: ${row ? `accepted (${res.orderStatus})` : "not visible"}; cancel sent for ${a.orderId}`);
    await sleep(settleMs, deps.signal);
    await verifyClosed(a);
    a.settled = true;
    res.cancelled = a.remaining === 0 && report.outcome.status !== "filled";
    res.closed = a.remaining === 0;
    return res;
  }

  /**
   * MCX probe orders after the 1-lot order is closed: SL-L, off-tick, below-band, each closed in turn.
   * Each is priced from its own fresh quote, with the window and blackouts re-checked; if that
   * refuses (too close, stale, blackout), the probe is skipped, not sent.
   */
  async function mcxProbeOrders(): Promise<void> {
    const plan: { k: "sl" | "tick" | "band"; key: keyof McxCanaryReport["checks"]; prefix: string; letter: string }[] = [
      { k: "sl", key: "stopLossLimit", prefix: "sl_", letter: "S" },
      { k: "tick", key: "offTick", prefix: "tick_", letter: "T" },
      { k: "band", key: "outOfBand", prefix: "band_", letter: "B" },
    ];
    for (const p of plan) {
      if (mcxSkip.has(p.k)) continue;
      checkAbort();
      let body: Record<string, unknown>;
      try {
        assertMcxOrderTime(deps.now());
        const q = await readQuote(`${p.prefix}quote`);
        lastMcxQuote = q;
        const lc = q.lowerCircuit ?? firstLc;
        const uc = q.upperCircuit ?? firstUc;
        if (p.k === "sl") {
          const sl = mcxStopLossPrices({ ltp: q.ltp, tick, upperCircuit: uc, offsetPct: opts.mcxStopOffsetPct });
          body = {
            variety: "STOPLOSS",
            tradingsymbol,
            symboltoken,
            transactiontype: "BUY",
            exchange,
            ordertype: "STOPLOSS_LIMIT",
            producttype,
            duration: "DAY",
            price: String(sl.limit),
            triggerprice: String(sl.trigger),
            squareoff: "0",
            stoploss: "0",
            quantity: String(qty),
          };
        } else if (p.k === "tick") {
          body = limitBody(offTickPrice(mcxLimitPrice({ ltp: q.ltp, tick, lowerCircuit: lc, offsetPct: opts.mcxOffsetPct }), tick), qty);
        } else {
          body = limitBody(belowBandPrice({ lowerCircuit: lc, tick }), qty);
        }
      } catch (e) {
        if (!(e instanceof CanaryRefused)) throw e;
        const why = e.message.replace(/^refused: /, "");
        report.mcx!.checks[p.key] = { ordertag: "", orderId: null, request: {}, outcome: "skipped", note: why };
        report.outcome.warnings.push(`${p.key} probe skipped: ${why}`);
        log(`[canary] ${p.key} probe skipped: ${why}`);
        continue;
      }
      await probeOrder(p.key, p.prefix, p.letter, body, (r) => (report.mcx!.checks[p.key] = r));
      if (report.outcome.status !== "ok") return;
    }
  }

  /**
   * Equity — the SL-L probe (see the header). The window is re-checked and the price taken from a
   * fresh quote right before it; if either refuses, the probe is skipped (UNPROVEN, with a warning),
   * never sent. Exactly one order type: STOPLOSS / STOPLOSS_LIMIT, never MARKET.
   */
  async function equityStopLimitProbe(): Promise<void> {
    const sll: EquitySllReport = {
      verdict: "UNPROVEN",
      closedProven: false,
      transactiontype: "SELL",
      product: "INTRADAY",
      ltp: null,
      trigger: null,
      limit: null,
      message: "",
      check: { ordertag: "", orderId: null, request: {}, outcome: "skipped" },
    };
    report.equitySll = sll;
    let body: Record<string, unknown>;
    try {
      checkAbort();
      if (!isCanaryWindow(deps.now())) throw new CanaryRefused("outside_window", "refused: the canary window (09:20–15:00 IST on a trading day) has closed");
      const q = await readQuote("sll_quote");
      const px = equityStopLossPrices({ ltp: q.ltp, tick, lowerCircuit: q.lowerCircuit ?? firstLc });
      sll.ltp = q.ltp;
      sll.trigger = px.trigger;
      sll.limit = px.limit;
      assertCanaryQty({ mode: "equity", qty });
      body = {
        variety: "STOPLOSS",
        tradingsymbol,
        symboltoken,
        transactiontype: "SELL",
        exchange,
        ordertype: "STOPLOSS_LIMIT",
        producttype: "INTRADAY",
        duration: "DAY",
        price: String(px.limit),
        triggerprice: String(px.trigger),
        squareoff: "0",
        stoploss: "0",
        quantity: String(qty),
      };
    } catch (e) {
      if (!(e instanceof CanaryRefused)) throw e;
      const why = e.message.replace(/^refused: /, "");
      sll.check = { ordertag: "", orderId: null, request: {}, outcome: "skipped", note: why };
      sll.message = why;
      report.outcome.warnings.push(`equity SL-L probe skipped (NOT proven): ${why}`);
      log(`[canary] equity SL-L probe skipped (NOT proven): ${why}`);
      return;
    }
    if (body.variety !== "STOPLOSS" || body.ordertype !== "STOPLOSS_LIMIT") throw new Error("internal: the SL-L probe sends STOPLOSS / STOPLOSS_LIMIT only");
    log(`[canary] equity SL-L probe: SELL STOPLOSS_LIMIT ${qty} ${tradingsymbol} INTRADAY, trigger ${sll.trigger} limit ${sll.limit} (LTP ${sll.ltp})`);
    const res = await probeOrder("equity SL-L", "sll_", "S", body, (r) => (sll.check = r));
    sll.closedProven = res.closed === true;
    sll.message = res.outcome === "rejected_rest" ? `${res.errorcode ? `${res.errorcode} ` : ""}${res.message ?? ""}`.trim() : (res.text ?? "");
    if (res.outcome === "rejected_rest" || res.outcome === "rejected_exchange") {
      sll.verdict = "REJECTED";
      report.outcome.warnings.push(`equity SL-L REJECTED by Angel: ${sll.message || "(no message)"}`);
    } else if (res.outcome === "accepted_resting" || res.outcome === "filled") {
      sll.verdict = "ACCEPTED";
    } else {
      sll.verdict = "UNPROVEN";
      report.outcome.warnings.push(`equity SL-L UNPROVEN: the order was not visible in the order book (${res.orderStatus ?? "no row"}); run the canary again`);
    }
    if (!sll.closedProven && sll.verdict !== "REJECTED") {
      log(
        `[canary] !!! the SL-L probe order ${res.orderId ?? "(no id)"} (${res.ordertag}) is NOT proven cancelled — cancel it in the Angel One app NOW: ` +
          `Orders → Pending → ${tradingsymbol} SELL SL (${res.ordertag}) → Cancel.`,
      );
    }
  }

  /** The SL-L probe in one line, for the summary. */
  function describeSll(e: EquitySllReport): string {
    const what = `SELL STOPLOSS_LIMIT ${qty} ${tradingsymbol} INTRADAY, trigger ${e.trigger ?? "?"} limit ${e.limit ?? "?"} (LTP ${e.ltp ?? "?"})`;
    if (e.verdict === "ACCEPTED") {
      const end = e.check.outcome === "filled" ? "FILLED" : e.closedProven ? "cancel proven" : "cancel NOT proven";
      return `SL-L probe: ACCEPTED ("${e.check.orderStatus ?? "?"}"), ${end} — ${what}`;
    }
    if (e.verdict === "REJECTED") return `SL-L probe: REJECTED — ${e.message || "(no message)"} — ${what}`;
    return `SL-L probe: UNPROVEN — ${e.message || e.check.note || e.check.outcome}; run the canary again`;
  }

  /** MCX: getPosition / getTradeBook (read-only), keeping only MCX rows. Never fails the run. */
  async function readPositions(): Promise<void> {
    const m = report.mcx!;
    const mcxOnly = (rows: unknown): Record<string, unknown>[] =>
      (Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []).filter((r) => String(r?.exchange ?? "").toUpperCase() === "MCX");
    try {
      m.positionRows = mcxOnly(await step<unknown>("positions", CANARY_PATHS.positions, {}));
    } catch (e) {
      report.outcome.warnings.push(`getPosition failed: ${msg(e)}`);
    }
    try {
      m.tradeRows = mcxOnly(await step<unknown>("tradebook", CANARY_PATHS.tradeBook, {}));
    } catch (e) {
      report.outcome.warnings.push(`getTradeBook failed: ${msg(e)}`);
    }
    const pos = m.positionRows.find((r) => String(r.symboltoken ?? "") === symboltoken);
    const netqty = num(pos?.netqty);
    // Review L2 — a position on the contract, or a trade of one of our orders, means something
    // filled (ours, or a position the account already had): FILLED, loud, exit 3.
    if (netqty !== null && netqty !== 0) {
      markFilled({ filledshares: netqty, averageprice: pos?.buyavgprice ?? pos?.netprice ?? "?" }, `— getPosition shows netqty ${netqty} on ${tradingsymbol}`);
    }
    const ids = new Set(attempts.map((a) => a.orderId).filter((x): x is string => x !== null));
    const tags = new Set(attempts.map((a) => a.tag));
    const ourTrades = m.tradeRows.filter((r) => ids.has(String(r.orderid ?? "")) || tags.has(String(r.ordertag ?? "")));
    if (ourTrades.length > 0) {
      const t = ourTrades[0]!;
      markFilled({ filledshares: t.fillsize ?? "?", averageprice: t.fillprice ?? "?" }, `— getTradeBook has ${ourTrades.length} trade(s) of our order(s) (${String(t.orderid ?? t.ordertag)})`);
    }
    m.netqtyNote =
      netqty !== null && netqty !== 0
        ? `getPosition netqty ${netqty} for ${tradingsymbol} (lotsize ${m.lotSize}): compare it with the filled quantity — ` +
          (netqty % m.lotSize === 0 ? `${netqty / m.lotSize} lot(s) if netqty is in units, ${netqty} lot(s) if in lots` : "not a multiple of lotsize, so netqty is probably in lots")
        : `no open MCX position for ${tradingsymbol} (nothing filled), so getPosition netqty units cannot be read from a ₹0 canary; ` +
          "the first real MCX fill settles it (research 02 C10)";
  }

  interface QuoteSnapshot {
    ltp: number;
    lowerCircuit: number | null;
    upperCircuit: number | null;
    exchFeedTime: unknown;
    ageSec: number;
  }

  /** One FULL quote for our token. Refuses (CanaryRefused) if it is missing, has no LTP, or is stale. */
  async function readQuote(name: string): Promise<QuoteSnapshot> {
    const q = await step<{ fetched?: Record<string, unknown>[] }>(name, CANARY_PATHS.quote, {
      mode: "FULL",
      exchangeTokens: { [exchange]: [symboltoken] },
    });
    const row = q?.fetched?.find((r) => String(r.symbolToken ?? r.symboltoken ?? "") === symboltoken);
    if (!row) throw new CanaryRefused("quote_missing", `refused: the quote did not include ${exchange}:${symboltoken}`);
    const ltp = num(row.ltp);
    const feedMs = parseExchangeTime(row.exchFeedTime);
    const ageSec = feedMs === undefined ? null : Math.round((deps.now().getTime() - feedMs) / 100) / 10;
    if (ltp === null || ltp <= 0) throw new CanaryRefused("no_ltp", "refused: the quote carried no LTP");
    const maxAge = opts.maxQuoteAgeSec ?? (opts.mode === "mcx" ? MCX_MAX_QUOTE_AGE_SEC : DEFAULT_MAX_QUOTE_AGE_SEC);
    if (ageSec === null) throw new CanaryRefused("quote_time_unknown", "refused: the quote carried no usable exchFeedTime, so its LTP cannot be trusted");
    if (Math.abs(ageSec) > maxAge) {
      throw new CanaryRefused(
        "stale_quote",
        `refused: the quote is ${ageSec}s old (exchFeedTime ${String(row.exchFeedTime)}; limit ${maxAge}s) — stale feed or an illiquid instrument`,
      );
    }
    return { ltp, lowerCircuit: num(row.lowerCircuit), upperCircuit: num(row.upperCircuit), exchFeedTime: row.exchFeedTime ?? null, ageSec };
  }

  /**
   * C5 (addendum) — re-quote and price the modify from the NEW LTP. Returns null (modify skipped,
   * with a warning; the caller cancels) if the fresh quote is unusable, if the market has moved
   * towards the working order, or if no lower price fits inside every guard.
   */
  async function freshModifyPrice(placed: number, tick: number, firstLc: number | null): Promise<number | null> {
    const skip = (why: string): null => {
      report.outcome.warnings.push(`modify skipped: ${why}; cancelling now`);
      log(`[canary] modify skipped: ${why}; cancelling now`);
      return null;
    };
    let fq: QuoteSnapshot;
    try {
      fq = await readQuote("quote_before_modify");
    } catch (e) {
      if (e instanceof CanaryRefused) return skip(`fresh quote unusable (${e.message.replace(/^refused: /, "")})`);
      throw e;
    }
    report.quoteBeforeModify = fq;
    if (opts.mode === "equity") {
      const lc = fq.lowerCircuit ?? firstLc;
      if (lc === null) return skip("price band unknown in the fresh quote");
      const ratio = placed / fq.ltp;
      if (ratio > EQUITY_MAX_FRACTION + 1e-9) return skip(`the market moved towards the order (it is now ${ratio.toFixed(3)} × LTP ${fq.ltp})`);
      const onePct = equityModifyPrice({ price: placed, tick, lowerCircuit: lc });
      if (onePct === null) return skip("no lower price inside the band");
      const cap = roundToTickDirected(fq.ltp * EQUITY_MAX_FRACTION, tick, "down");
      const m = Math.min(onePct, cap);
      if (!(m < placed) || m < lc) return skip("no lower price inside the band and ≤ 0.9 × the fresh LTP");
      return m;
    }
    if (opts.mode === "mcx") {
      const offNow = ((fq.ltp - placed) / fq.ltp) * 100;
      if (offNow < MCX_MIN_OFFSET_PCT) return skip(`the market moved towards the order (it is now ${offNow.toFixed(2)}% below LTP ${fq.ltp})`);
      const m = mcxModifyPrice({ ltp: fq.ltp, tick, lowerCircuit: fq.lowerCircuit ?? firstLc, placed });
      if (m === null) return skip("no lower price inside the band, ≥ 2% below the fresh LTP");
      return m;
    }
    const offNow = ((fq.ltp - placed) / fq.ltp) * 100;
    if (offNow < NFO_MIN_OFFSET_PCT) return skip(`the market moved towards the order (it is now ${offNow.toFixed(2)}% below LTP ${fq.ltp})`);
    let m: number;
    try {
      m = nfoLimitPrice({ ltp: fq.ltp, tick, offsetPct: opts.nfoModifyOffsetPct ?? 1.75 });
    } catch (e) {
      return skip(e instanceof Error ? e.message.replace(/^refused: /, "") : String(e));
    }
    const lc = fq.lowerCircuit ?? firstLc;
    if (lc !== null && m < lc) return skip(`the modify price ${m} is below the lower band ${lc}`);
    if (!(m < placed)) return skip(`the fresh modify price ${m} is not below the working price ${placed}`);
    return m;
  }

  function setRemaining(): void {
    const rs = attempts.map((x) => x.remaining).filter((x) => x !== 0);
    report.outcome.openCanaryOrdersRemaining = rs.includes(-1) ? -1 : rs.reduce((s, x) => s + x, 0);
  }

  /**
   * The final check for one order: no canary order may stay open, and a fill is never "ok".
   * Reads the book, cancels anything of ours still working (by id even when the book does not show
   * it yet), re-reads once, and reports what is still open or cannot be confirmed closed.
   */
  async function verifyClosed(a: OrderAttempt): Promise<void> {
    const n = (s: string): string => `${a.prefix}${s}`;
    const setFinal = (row: OrderRow | null): void => {
      a.finalRow = row;
      if (a === main) report.orderBookEntries.final = row;
    };
    try {
      let rows = oursFor(a, await orderBook(n("orderbook_final")));
      // M1 — the place call threw (Angel may still have accepted it): no orderId and nothing of
      // ours visible. Give the book one more settle and re-read; if still nothing, we cannot know
      // whether an order exists, so say UNKNOWN loudly (exit 3), never a plain "error". A DEFINITE
      // rejection (status:false) needs no re-read: no order exists.
      if (a.orderId === null && rows.length === 0) {
        if (a.definitelyNotPlaced) {
          a.remaining = 0;
          return;
        }
        await sleep(Math.max(settleMs, opts.dryRun ? 0 : MIN_LIVE_SETTLE_MS));
        rows = oursFor(a, await orderBook(n("orderbook_final_reread")));
        if (rows.length === 0) {
          report.outcome.status = "open_order_remaining";
          a.remaining = -1;
          setRemaining();
          log(
            `[canary] !!! the place call failed and no ${a.tag} order is visible in the order book — Angel may still have accepted it. ` +
              `UNKNOWN: check the Angel One order book for ${a.tag} NOW and cancel it if present.`,
          );
          return;
        }
      }
      if (a.orderId === null && rows[0]?.orderid) a.orderId = String(rows[0].orderid);
      const ourRow = a.orderId !== null ? rows.find((r) => r.orderid === a.orderId) : undefined;
      setFinal(ourRow ?? rows[0] ?? null);
      for (const r of rows) if (isFilled(r)) markFilled(r, "during the canary", a);

      // Cancel every one of ours still working, AND (C3) our order by id when the book does not
      // show it at all yet — after an abort/error we cannot assume an invisible order is gone.
      const toCancel = new Map<string, string>();
      for (const r of rows) if (!TERMINAL.has(statusOf(r))) toCancel.set(String(r.orderid), String(r.variety ?? a.variety));
      if (a.orderId !== null && !ourRow) toCancel.set(a.orderId, a.variety);
      if (toCancel.size === 0) {
        a.remaining = 0;
        return;
      }
      for (const [orderid, variety] of toCancel) {
        try {
          await step(n("cleanup_cancel"), CANARY_PATHS.cancel, { variety, orderid });
        } catch (e) {
          report.outcome.errors.push(`cleanup cancel failed for ${orderid}: ${msg(e)}`);
        }
      }
      await sleep(Math.max(settleMs, opts.dryRun ? 0 : MIN_LIVE_SETTLE_MS));
      const rows2 = oursFor(a, await orderBook(n("orderbook_final_recheck")));
      for (const r of rows2) if (isFilled(r)) markFilled(r, "during the cancel", a);
      const stillOpen = rows2.filter((r) => !TERMINAL.has(statusOf(r)));
      const invisible = a.orderId !== null && !rows2.some((r) => r.orderid === a.orderId);
      setFinal(rows2.find((r) => r.orderid === a.orderId) ?? rows2[0] ?? a.finalRow ?? null);
      a.remaining = invisible ? -1 : stillOpen.length;
      setRemaining();
      if (stillOpen.length > 0 || invisible) {
        report.outcome.status = "open_order_remaining";
        if (stillOpen.length > 0) {
          log(`[canary] !!! ${stillOpen.length} canary order(s) STILL OPEN: ${stillOpen.map((r) => String(r.orderid)).join(", ")} — cancel in the Angel One app NOW.`);
        }
        if (invisible) {
          log(`[canary] !!! order ${a.orderId} is not visible in the order book even after a cancel was sent — it cannot be confirmed closed. Check the Angel One order book NOW.`);
        }
      }
    } catch (e) {
      report.outcome.errors.push(`final order-book check failed: ${msg(e)}`);
      report.outcome.status = "open_order_remaining";
      a.remaining = -1;
      setRemaining();
      log(`[canary] !!! could not verify that the canary order is closed (${msg(e)}) — check the Angel One order book NOW.`);
    }
  }

  function summarise(): void {
    const place = report.steps.find((s) => s.name === "place");
    report.observed.placeResponseFields = fieldPaths(place?.response ?? null);
    const ob = (report.orderBookEntries.afterPlace ?? report.orderBookEntries.final ?? null) as OrderRow | null;
    report.observed.orderBookFields = fieldPaths(ob);
    const fields = new Set<string>();
    for (const u of report.orderUpdates) for (const f of fieldPaths(u.message)) fields.add(f);
    report.observed.orderUpdateFields = [...fields].sort();
    report.observed.ordertagEchoed = {
      placeResponse: JSON.stringify(place?.response ?? null).includes(tag),
      orderBook: ob !== null && JSON.stringify(ob).includes(tag),
      orderUpdates: report.orderUpdates.some((u) => JSON.stringify(u.message).includes(tag)),
    };
    report.observed.mapOrderUpdateResults = report.orderUpdates.map((u) => summariseMapOrderUpdate(mapOrderUpdate(u.message)));
    if (report.mcx) {
      const row: OrderRow = {};
      if (ob) for (const k of MCX_ROW_FIELDS) if (k in ob) row[k] = ob[k];
      report.mcx.orderBookRow = ob ? row : null;
      const bookQty = num(ob?.quantity);
      const L = report.mcx.lotSize;
      report.mcx.quantityEcho =
        ob === null
          ? null
          : bookQty === qty
            ? "as_sent"
            : bookQty !== null && bookQty * L === qty
              ? "book_in_lots"
              : bookQty !== null && bookQty === qty * L
                ? "sent_read_as_lots"
                : "other";
    }
  }

  function writeFixture(): void {
    if (report.steps.length === 0) return; // refused before anything was sent: nothing to pin
    try {
      const d = ist(startedAt).toISOString();
      const dir = join(opts.outDir, d.slice(0, 10));
      // R1 — private: 0700 dirs (incl. the out root), 0600 file, whatever the umask.
      ensurePrivateDir(opts.outDir);
      ensurePrivateDir(dir);
      const label = report.session ? `${opts.mode}-${report.session.name}` : opts.mode;
      const path = join(dir, `canary-${label}-${d.slice(11, 19).replace(/:/g, "")}.json`);
      report.fixturePath = path;
      writeFileSync(path, redactRawText(JSON.stringify(report, null, 2), deps.secrets) + "\n", { mode: PRIVATE_FILE_MODE });
      chmodSync(path, PRIVATE_FILE_MODE);
    } catch (e) {
      report.fixturePath = "";
      report.outcome.errors.push(`could not write the fixture: ${msg(e)}`);
    }
  }

  function describeCheck(c: McxCheckResult | undefined): string {
    if (!c) return "(not run)";
    switch (c.outcome) {
      case "rejected_rest":
        return `rejected at placeOrder${c.errorcode ? ` ${c.errorcode}` : ""}: ${c.message ?? ""}`;
      case "rejected_exchange":
        return `rejected by the broker/exchange: ${c.text ?? ""}`;
      case "accepted_resting":
        return `ACCEPTED (${c.orderStatus ?? "?"}), ${c.cancelled ? "cancelled" : "NOT confirmed cancelled"}`;
      case "filled":
        return "FILLED";
      case "skipped":
        return `skipped: ${c.note ?? ""}`;
      default:
        return `unknown (${c.orderStatus ?? "not visible"})${c.cancelled ? ", closed" : ""}`;
    }
  }

  function printSummary(): void {
    const o = report.observed;
    const yn = (b: boolean): string => (b ? "yes" : "no");
    log(`[canary] ${opts.mode}: ${report.outcome.status}` + (report.orderId ? ` (order ${report.orderId})` : ""));
    for (const e of report.outcome.errors) log(`  error: ${e}`);
    for (const w of report.outcome.warnings) log(`  warning: ${w}`);
    log(`[canary] observed fields:`);
    log(`  place response : ${o.placeResponseFields.join(", ") || "(none)"}`);
    log(`  order book row : ${o.orderBookFields.join(", ") || "(none)"}`);
    log(`  order updates  : ${o.orderUpdateFields.join(", ") || "(none)"} [${report.orderUpdates.length} message(s)]`);
    log(`  ordertag echoed: place=${yn(o.ordertagEchoed.placeResponse)} orderbook=${yn(o.ordertagEchoed.orderBook)} ws=${yn(o.ordertagEchoed.orderUpdates)}`);
    const parsed = o.mapOrderUpdateResults.filter((r) => r !== null).length;
    log(`  mapOrderUpdate : understood ${parsed} of ${o.mapOrderUpdateResults.length} message(s) as terminal updates`);
    const m = report.mcx;
    if (m) {
      const mp = m.marginPreflight;
      log(`[canary] MCX ${tradingsymbol}: lotsize ${m.lotSize}, point value ₹${m.pointValue}, --qty-unit ${m.qtyUnit} (qty ${qty}), session ${report.session?.name} ${report.session?.istTime} IST`);
      log(`  margin preflight : ${mp ? `${mp.verdict} — ${mp.note}` : "(not run)"}`);
      if (report.prices.place !== undefined) log(`  1-lot order      : BUY LIMIT ${qty} @ ${report.prices.place} (re-priced from a fresh quote), modify → ${report.prices.modify ?? "(skipped)"}`);
      if (m.qtyUnit === "units") log(`  qty 1 (lot check): ${describeCheck(m.checks.lotMultiple)}`);
      log(`  SL-L             : ${describeCheck(m.checks.stopLossLimit)}`);
      log(`  off-tick price   : ${describeCheck(m.checks.offTick)}`);
      log(`  below the band   : ${describeCheck(m.checks.outOfBand)}`);
      const r = m.orderBookRow;
      log(
        `  order book row   : ${r ? `symbolname=${String(r.symbolname ?? "?")} exchange=${String(r.exchange ?? "?")} quantity=${String(r.quantity ?? "?")} lotsize=${String(r.lotsize ?? "?")} (${m.quantityEcho})` : "(none)"}`,
      );
      if (m.netqtyNote) log(`  getPosition      : ${m.netqtyNote}`);
    }
    if (report.equitySll) log(`[canary] equity ${describeSll(report.equitySll)}`);
    const rem = report.outcome.openCanaryOrdersRemaining;
    log(`  open canary orders remaining: ${rem < 0 ? "UNKNOWN — verify in the Angel One order book" : rem}`);
    if (report.fixturePath) log(`[canary] fixture: ${report.fixturePath}`);
  }
}
