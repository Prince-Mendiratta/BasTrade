// T0b / F0 — the live canary: a far-from-market BUY LIMIT that is placed, modified and
// cancelled, to capture what Angel One really sends back (REST envelopes, the order-book row,
// every order-update WebSocket message, whether our `ordertag` is echoed). Costs ₹0 because
// nothing fills. Prince runs it manually in market hours; tests run it against the mock.
//
// Two modes:
//   equity — 1 share of a configured cheap, liquid NSE stock, LIMIT at ≤ 0.9 × LTP (default
//            exactly 0.9, rounded DOWN to the tick) and never below the stock's lower circuit.
//            The band is read from the FULL quote; if it is missing the canary aborts.
//   nfo    — 1 lot (qty = lotsize from the scrip master, in UNITS) of the near-month NIFTY
//            future, producttype INTRADAY. A "≤ 0.97 × LTP" limit would be REJECTED, not rest:
//            NSE's Limit Price Protection (LPP) rejects index-futures limit orders more than ±2%
//            from the reference price (the 30-second average trade price). So the NFO canary
//            sits between 1.0% and 1.9% below LTP (default 1.5%, modify to 1.75%), rounded DOWN
//            to the contract tick (tick_size in the master is in paise: 10.000000 → ₹0.10).
//            1.5% is ~₹390 on NIFTY — far enough not to fill in the seconds the order lives,
//            close enough to stay inside LPP. If the market falls fast the reference can sit
//            above LTP and the exchange may still reject: that is harmless and is captured.
//
// Guards (all hard): qty capped at 1 share / exactly 1 lot; refuses outside 09:20–15:00 IST on
// weekdays; refuses unless the host's public IP is the registered static IP; refuses without
// --confirm-live; auto-cancels on any error or abort (SIGINT); a final order-book check that no
// canary order is still open (one cancel retry, then a loud failure).
//
// Everything written is redacted (session tokens, API key, client code, MPIN) before it hits disk.

import { istDate, nseCalendar } from "../util/calendar.ts";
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

export const REGISTERED_STATIC_IP = "20.219.30.202";
export type CanaryMode = "equity" | "nfo";

/** SmartAPI REST paths the canary calls (research §2/§10). */
export const CANARY_PATHS = {
  quote: "/rest/secure/angelbroking/market/v1/quote/",
  place: "/rest/secure/angelbroking/order/v1/placeOrder",
  modify: "/rest/secure/angelbroking/order/v1/modifyOrder",
  cancel: "/rest/secure/angelbroking/order/v1/cancelOrder",
  orderBook: "/rest/secure/angelbroking/order/v1/getOrderBook",
} as const;

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const EQUITY_MAX_FRACTION = 0.9;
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

/** A guard said no. `code` is stable for tests and exit handling. */
export class CanaryRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CanaryRefused";
  }
}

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
}

/** --confirm-live first (no network), then the window, then the public-IP check. */
export async function checkLiveGuards(d: LiveGuardDeps): Promise<void> {
  if (!d.confirmLive) {
    throw new CanaryRefused("confirm_live_missing", "live run refused: pass --confirm-live to place a real (far-from-market) order");
  }
  if (!isCanaryWindow(d.now())) {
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

/** "BTCANARY" + E|F + IST MMDDHHMMSS — 19 alphanumeric chars (Angel's ordertag limit is 20). */
export function makeCanaryTag(mode: CanaryMode, now: Date): string {
  const s = ist(now).toISOString(); // YYYY-MM-DDTHH:MM:SS
  const stamp = s.slice(5, 7) + s.slice(8, 10) + s.slice(11, 13) + s.slice(14, 16) + s.slice(17, 19);
  return `BTCANARY${mode === "equity" ? "E" : "F"}${stamp}`;
}

/** 1 share for equity; exactly 1 lot (a sane lot) for NFO. */
export function assertCanaryQty(a: { mode: CanaryMode; qty: number; lotSize?: number }): void {
  if (a.mode === "equity") {
    if (a.qty !== 1) throw new CanaryRefused("qty_cap", `refused: equity canary qty must be exactly 1 (got ${a.qty})`);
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
  /** NFO underlying (default NIFTY). */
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

export interface CanaryReport {
  kind: "bastrade-live-canary";
  version: 1;
  mode: CanaryMode;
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
}

type OrderRow = Record<string, unknown>;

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
      throw new Error(`${name} failed: ${msg(e)}`);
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

  const ours = (rows: OrderRow[]): OrderRow[] =>
    rows.filter((r) => (report.orderId !== null && r.orderid === report.orderId) || r.ordertag === tag);
  const statusOf = (r: OrderRow | undefined): string => String(r?.orderstatus ?? r?.status ?? "").toLowerCase();
  /** C2 — "complete", or ANY filled quantity (a partial fill on a cancelled order is still a position). */
  const isFilled = (r: OrderRow | undefined): boolean => statusOf(r) === "complete" || (num(r?.filledshares) ?? 0) > 0;

  let placeAttempted = false;
  let settled = false; // the order reached a terminal state we observed (filled / rejected / cancelled)
  let wsStarted = false;
  let filledAnnounced = false;
  let exchange = "";
  let tradingsymbol = "";
  let symboltoken = "";
  let producttype = "";
  let qty = 0;

  /** A real position now exists: say so loudly, once, with square-off instructions. Exit code 3. */
  function markFilled(r: OrderRow | undefined, when: string): void {
    if (report.outcome.status !== "open_order_remaining") report.outcome.status = "filled";
    if (filledAnnounced) return;
    filledAnnounced = true;
    const unit = opts.mode === "equity" ? `${qty} share` : `1 lot (${qty} units)`;
    log(
      `[canary] !!! ORDER FILLED ${when}: filled ${String(r?.filledshares ?? "?")} of ${qty} @ ${String(r?.averageprice ?? "?")} — a REAL ${tradingsymbol} position now exists.`,
    );
    log(
      `[canary] !!! SQUARE IT OFF: Angel One app → Positions → ${tradingsymbol} → Exit (${unit}). ` +
        (producttype === "DELIVERY"
          ? "DELIVERY: the share sits in holdings; sell it whenever you like."
          : "INTRADAY: square off NOW (Angel auto-squares later and charges ~₹20 + GST)."),
    );
  }

  try {
    await checkLiveGuards({
      confirmLive: opts.dryRun || opts.confirmLive,
      now: deps.now,
      publicIp: deps.publicIp,
      ...(opts.expectedIp !== undefined ? { expectedIp: opts.expectedIp } : {}),
    });
    // C6 — the order book is rate-limited to 1 request/s; a live run must settle ≥ 1 s per step.
    if (!opts.dryRun && settleMs < MIN_LIVE_SETTLE_MS) {
      throw new CanaryRefused("settle_too_short", `refused: --settle-ms must be ≥ ${MIN_LIVE_SETTLE_MS} for a live run (got ${settleMs}); getOrderBook allows 1 request/s`);
    }

    // 1. Instrument + qty.
    let tick: number;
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
    } else {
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
    }

    // 2. Quote (LTP + band). C5 — it must be for OUR token and fresh.
    checkAbort();
    const first = await readQuote("quote");
    report.quote = first;
    const ltp = first.ltp;
    const { lowerCircuit, upperCircuit } = first;

    // 3. Prices (every guard runs before anything is sent).
    let price: number;
    let modifyPrice: number | null;
    if (opts.mode === "equity") {
      price = equityLimitPrice({ ltp, tick, lowerCircuit, ...(opts.equityPct !== undefined ? { pct: opts.equityPct } : {}) });
      modifyPrice = equityModifyPrice({ price, tick, lowerCircuit: lowerCircuit! });
    } else {
      price = nfoLimitPrice({ ltp, tick, offsetPct: opts.nfoOffsetPct ?? 1.5 });
      modifyPrice = nfoLimitPrice({ ltp, tick, offsetPct: opts.nfoModifyOffsetPct ?? 1.75 });
      if (lowerCircuit !== null && Math.min(price, modifyPrice) < lowerCircuit) {
        throw new CanaryRefused("below_band", `refused: ${Math.min(price, modifyPrice)} is below the contract's lower band ${lowerCircuit}`);
      }
      if (!(modifyPrice < price)) modifyPrice = null;
    }
    report.prices = { place: price, modify: modifyPrice };
    log(
      `[canary] ${opts.mode}: ${tradingsymbol} (${exchange}:${symboltoken}) LTP ${ltp}` +
        (lowerCircuit !== null ? ` band ${lowerCircuit}–${upperCircuit ?? "?"}` : "") +
        ` → BUY LIMIT ${qty} @ ${price} ${producttype}, modify → ${modifyPrice ?? "(skipped)"}, tag ${tag}`,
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

    // 5. Place.
    checkAbort();
    placeAttempted = true;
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
      if (TERMINAL.has(statusOf(afterPlace))) settled = true;
      markFilled(afterPlace, "right after placing");
      return report;
    }
    if (statusOf(afterPlace) === "rejected") {
      settled = true;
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
        if (TERMINAL.has(statusOf(afterModify))) settled = true;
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
  } catch (e) {
    if (e instanceof CanaryRefused) report.outcome.status = "refused";
    else if (e instanceof CanaryAborted) report.outcome.status = "aborted";
    else report.outcome.status = "error";
    report.outcome.errors.push(redactRawText(msg(e), deps.secrets));
    log(`[canary] ${report.outcome.status.toUpperCase()}: ${msg(e)}`);
  } finally {
    // 8. Clean up: whatever happened, no canary order may stay open — and a fill is never "ok".
    if (placeAttempted && !settled) {
      await finalCheck();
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
    const maxAge = opts.maxQuoteAgeSec ?? DEFAULT_MAX_QUOTE_AGE_SEC;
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

  async function finalCheck(): Promise<void> {
    try {
      let rows = ours(await orderBook("orderbook_final"));
      // M1 — the place call threw (Angel may still have accepted it): no orderId and nothing of
      // ours visible. Give the book one more settle and re-read; if still nothing, we cannot know
      // whether an order exists, so say UNKNOWN loudly (exit 3), never a plain "error".
      if (report.orderId === null && rows.length === 0) {
        await sleep(Math.max(settleMs, opts.dryRun ? 0 : MIN_LIVE_SETTLE_MS));
        rows = ours(await orderBook("orderbook_final_reread"));
        if (rows.length === 0) {
          report.outcome.status = "open_order_remaining";
          report.outcome.openCanaryOrdersRemaining = -1;
          log(
            `[canary] !!! the place call failed and no ${tag} order is visible in the order book — Angel may still have accepted it. ` +
              `UNKNOWN: check the Angel One order book for ${tag} NOW and cancel it if present.`,
          );
          return;
        }
      }
      if (report.orderId === null && rows[0]?.orderid) report.orderId = String(rows[0].orderid);
      const ourRow = report.orderId !== null ? rows.find((r) => r.orderid === report.orderId) : undefined;
      report.orderBookEntries.final = ourRow ?? rows[0] ?? null;
      for (const r of rows) if (isFilled(r)) markFilled(r, "during the canary");

      // Cancel every one of ours still working, AND (C3) our order by id when the book does not
      // show it at all yet — after an abort/error we cannot assume an invisible order is gone.
      const toCancel = new Map<string, string>();
      for (const r of rows) if (!TERMINAL.has(statusOf(r))) toCancel.set(String(r.orderid), String(r.variety ?? "NORMAL"));
      if (report.orderId !== null && !ourRow) toCancel.set(report.orderId, "NORMAL");
      if (toCancel.size === 0) return;
      for (const [orderid, variety] of toCancel) {
        try {
          await step("cleanup_cancel", CANARY_PATHS.cancel, { variety, orderid });
        } catch (e) {
          report.outcome.errors.push(`cleanup cancel failed for ${orderid}: ${msg(e)}`);
        }
      }
      await sleep(Math.max(settleMs, opts.dryRun ? 0 : MIN_LIVE_SETTLE_MS));
      const rows2 = ours(await orderBook("orderbook_final_recheck"));
      for (const r of rows2) if (isFilled(r)) markFilled(r, "during the cancel");
      const stillOpen = rows2.filter((r) => !TERMINAL.has(statusOf(r)));
      const invisible = report.orderId !== null && !rows2.some((r) => r.orderid === report.orderId);
      report.orderBookEntries.final = rows2.find((r) => r.orderid === report.orderId) ?? rows2[0] ?? report.orderBookEntries.final ?? null;
      report.outcome.openCanaryOrdersRemaining = invisible ? -1 : stillOpen.length;
      if (stillOpen.length > 0 || invisible) {
        report.outcome.status = "open_order_remaining";
        if (stillOpen.length > 0) {
          log(`[canary] !!! ${stillOpen.length} canary order(s) STILL OPEN: ${stillOpen.map((r) => String(r.orderid)).join(", ")} — cancel in the Angel One app NOW.`);
        }
        if (invisible) {
          log(`[canary] !!! order ${report.orderId} is not visible in the order book even after a cancel was sent — it cannot be confirmed closed. Check the Angel One order book NOW.`);
        }
      }
    } catch (e) {
      report.outcome.errors.push(`final order-book check failed: ${msg(e)}`);
      report.outcome.status = "open_order_remaining";
      report.outcome.openCanaryOrdersRemaining = -1;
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
  }

  function writeFixture(): void {
    if (report.steps.length === 0) return; // refused before anything was sent: nothing to pin
    try {
      const d = ist(startedAt).toISOString();
      const dir = join(opts.outDir, d.slice(0, 10));
      // R1 — private: 0700 dirs (incl. the out root), 0600 file, whatever the umask.
      ensurePrivateDir(opts.outDir);
      ensurePrivateDir(dir);
      const path = join(dir, `canary-${opts.mode}-${d.slice(11, 19).replace(/:/g, "")}.json`);
      report.fixturePath = path;
      writeFileSync(path, redactRawText(JSON.stringify(report, null, 2), deps.secrets) + "\n", { mode: PRIVATE_FILE_MODE });
      chmodSync(path, PRIVATE_FILE_MODE);
    } catch (e) {
      report.fixturePath = "";
      report.outcome.errors.push(`could not write the fixture: ${msg(e)}`);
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
    const rem = report.outcome.openCanaryOrdersRemaining;
    log(`  open canary orders remaining: ${rem < 0 ? "UNKNOWN — verify in the Angel One order book" : rem}`);
    if (report.fixturePath) log(`[canary] fixture: ${report.fixturePath}`);
  }
}
