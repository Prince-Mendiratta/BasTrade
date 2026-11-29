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

import type { OrderUpdate } from "../broker/types.ts";
import type { Instrument, ScripMasterRow } from "../broker/instruments.ts";
import { roundToTickDirected } from "../broker/tick.ts";
import { pickIndexFutures } from "../broker/futuresContracts.ts";
import { mapOrderUpdate } from "../broker/orderUpdates.ts";
import { redactRawText } from "../observability/rawRecorder.ts";
import { nowUs } from "../observability/trace.ts";
import { mkdirSync, writeFileSync } from "node:fs";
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

/** SIGINT / abort signal. */
export class CanaryAborted extends Error {
  constructor() {
    super("aborted (SIGINT)");
    this.name = "CanaryAborted";
  }
}

function ist(now: Date): Date {
  return new Date(now.getTime() + IST_OFFSET_MS);
}

/** Weekday and 09:20:00 ≤ IST time ≤ 15:00:00. */
export function isCanaryWindow(now: Date): boolean {
  const d = ist(now);
  const dow = d.getUTCDay();
  if (dow === 0 || dow === 6) return false;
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
  quote: { ltp: number | null; lowerCircuit: number | null; upperCircuit: number | null } | null;
  prices: { place?: number; modify?: number | null };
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
    if (deps.signal?.aborted) throw new CanaryAborted();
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

  let placeAttempted = false;
  let settled = false; // the order reached a terminal state we observed (filled / rejected / cancelled)
  let wsStarted = false;
  let exchange = "";
  let tradingsymbol = "";
  let symboltoken = "";
  let producttype = "";
  let qty = 0;

  try {
    await checkLiveGuards({
      confirmLive: opts.dryRun || opts.confirmLive,
      now: deps.now,
      publicIp: deps.publicIp,
      ...(opts.expectedIp !== undefined ? { expectedIp: opts.expectedIp } : {}),
    });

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

    // 2. Quote (LTP + band).
    checkAbort();
    const q = await step<{ fetched?: Record<string, unknown>[] }>("quote", CANARY_PATHS.quote, {
      mode: "FULL",
      exchangeTokens: { [exchange]: [symboltoken] },
    });
    const row = q?.fetched?.find((r) => String(r.symbolToken ?? r.symboltoken ?? "") === symboltoken) ?? q?.fetched?.[0];
    const ltp = num(row?.ltp);
    const lowerCircuit = num(row?.lowerCircuit);
    const upperCircuit = num(row?.upperCircuit);
    report.quote = { ltp, lowerCircuit, upperCircuit };
    if (ltp === null) throw new CanaryRefused("no_ltp", "refused: the quote carried no LTP");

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
    const s1 = statusOf(afterPlace);
    if (s1 === "complete") {
      settled = true;
      report.outcome.status = "filled";
      log(`[canary] !!! ORDER FILLED at ${String(afterPlace?.averageprice ?? "?")} — a real position now exists. Square it off manually (1 ${opts.mode === "equity" ? "share" : "lot"}).`);
      return report;
    }
    if (s1 === "rejected") {
      settled = true;
      report.outcome.status = "rejected";
      log(`[canary] order REJECTED by the broker/exchange: ${String(afterPlace?.text ?? "")}`);
      return report;
    }

    // 6. Modify (price lower).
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
      if (statusOf(afterModify) === "complete") {
        settled = true;
        report.outcome.status = "filled";
        log(`[canary] !!! ORDER FILLED after modify — a real position now exists. Square it off manually.`);
        return report;
      }
    } else {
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
    // 8. Clean up: whatever happened, no canary order may stay open.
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

  async function finalCheck(): Promise<void> {
    try {
      const rows = ours(await orderBook("orderbook_final"));
      report.orderBookEntries.final = rows[0] ?? null;
      let open = rows.filter((r) => !TERMINAL.has(statusOf(r)));
      if (open.length === 0) return;
      // Auto-cancel (error / abort path) or one retry (a cancel that did not take).
      for (const r of open) {
        try {
          await step("cleanup_cancel", CANARY_PATHS.cancel, { variety: String(r.variety ?? "NORMAL"), orderid: String(r.orderid) });
        } catch (e) {
          report.outcome.errors.push(`cleanup cancel failed for ${String(r.orderid)}: ${msg(e)}`);
        }
      }
      await sleep(settleMs);
      open = ours(await orderBook("orderbook_final_recheck")).filter((r) => !TERMINAL.has(statusOf(r)));
      report.outcome.openCanaryOrdersRemaining = open.length;
      if (open.length > 0) {
        report.outcome.status = "open_order_remaining";
        log(
          `[canary] !!! ${open.length} canary order(s) STILL OPEN: ${open.map((r) => String(r.orderid)).join(", ")} — cancel in the Angel One app NOW.`,
        );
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
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `canary-${opts.mode}-${d.slice(11, 19).replace(/:/g, "")}.json`);
      report.fixturePath = path;
      writeFileSync(path, redactRawText(JSON.stringify(report, null, 2), deps.secrets) + "\n");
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
    log(`  open canary orders remaining: ${report.outcome.openCanaryOrdersRemaining}`);
    if (report.fixturePath) log(`[canary] fixture: ${report.fixturePath}`);
  }
}
