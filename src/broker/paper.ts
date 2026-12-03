// PaperBroker — simulates orders against a real LTP feed.
//
// Implements the Broker port. Reads the SAME LtpSource the live system uses (we share the
// live WebSocket feed; paper doesn't subscribe its own). Every paper order is persisted to
// paper_orders so a restart can resume tracking in-flight ones. On every LTP tick the broker
// iterates open paper orders for that symbol and fills any whose trigger/limit has been
// crossed; fills emit OrderUpdate FILLED via the same onOrderUpdate seam AngelBroker uses
// (so OrderManager.handleOrderUpdate runs unchanged for paper).
//
// ── Slippage model ──────────────────────────────────────────────────────────────────────
// Configurable per-symbol "adverse tick offset" (default ₹0.05 = one tick). Adverse meaning
// "worse than the bare price for the trader", to discourage strategies that ignore execution
// cost. Multiplied by the symbol's tick size at fill time. Paper is NEVER kinder than the
// market. Every order type is side-aware (a SHORT enters with a SELL and exits with BUYs):
//   MARKET BUY             avgPrice = ltp + slip                     (fills on the next tick)
//   MARKET SELL            avgPrice = ltp − slip                     (fills on the next tick)
//   STOPLOSS_MARKET SELL   ltp ≤ trigger → min(trigger, ltp) − slip  (a long's stop)
//   STOPLOSS_MARKET BUY    ltp ≥ trigger → max(trigger, ltp) + slip  (a short's stop)
//   LIMIT SELL             ltp ≥ limit   → limit                     (a long's target)
//   LIMIT BUY              ltp ≤ limit   → limit                     (a short's target)
//   STOPLOSS_LIMIT SELL    ltp ≤ trigger AND ltp ≥ limit → max(min(trigger, ltp) − slip, limit)
//   STOPLOSS_LIMIT BUY     ltp ≥ trigger AND ltp ≤ limit → min(max(trigger, ltp) + slip, limit)
//
// Stops are GAP-AWARE: the SL-M fills at the worse of trigger and LTP, then slips further. A tick
// exactly at the trigger fills at trigger ∓ slip; a tick that gapped through it fills at ltp ∓ slip
// (a stop-market order becomes a market order once triggered, so it gets the prevailing price).
// LIMIT orders fill AT their limit — never better, with no slippage either way. That is
// deliberately conservative: a real limit can fill better on a gap, but paper does not assume it.
// (v1 filled a long target at limit + slip — in the trader's favour. Fixed in Batch B.)
// Equity order-type swap (Dec 2026): a LIMIT crossed when placed — the limit_sll entry, flatten or
// square-off — is MARKETABLE: it fills on the next tick that reaches it at the market ± slippage,
// CAPPED at its limit; a tick beyond the limit leaves it working (the entry TTL / exit reprice take
// over). A TARGET is never marketable (review): even one placed after the price already passed it
// fills AT its limit — the "never better than its limit" rule above holds for every target. A LIMIT
// placed on a cold feed rests too. Same optimism caveat as NFO (LOW-8 below): no spread, no depth.
// STOPLOSS_LIMIT (the limit_sll stop, and every futures stop): trigger first, then a LIMIT; a tick
// that gaps THROUGH the limit leaves the order triggered and working, re-evaluated on every later
// tick (the exit watchdog reprices it). Equity prices are simulated at the raw level as in v1 —
// tick rounding is a live-exchange constraint applied by AngelBroker.
//
// ── EOD square-off ──────────────────────────────────────────────────────────────────────
// Wave 2 R3b — NO LONGER WIRED. Paper MIS is squared off by the same watchdog as live
// (src/execution/squareOff.ts) at settings.squareOffTime: its protective orders are CANCELLED and a
// tagged MARKET exit fills on the next tick, booked 'eod' (R25: the old force-fill below could
// book a paper stop-loss, with a lockout). runEodSquareOff is kept only for its legacy unit tests.
//
// (Legacy) runEodSquareOff(now) was called by the reconciler loop (Task I.4 wiring); when the wall
// clock is at or past settings.trading_end, every still-open paper MIS order is force-filled
// at the current LTP (no slippage applied — EOD is at LTP for parity with Angel's MIS auto-
// square-off). The fill emits OrderUpdate FILLED tagged exitReason='eod', so OrderManager
// closes the position with exit_reason='eod' (no lockout) — for a SHORT this force-fills its
// protective BUYs, i.e. the end-of-day buy-back.
//
// ── Futures (NFO) — Wave 2 F3 ───────────────────────────────────────────────────────────
// An NFO spec (spec.instrument.exchange "NFO") is checked exactly like the live adapter does
// (assertNfoOrder: lot multiple, freeze qty, no MARKET / SL-M, SL-L gap) and its prices are rounded
// to the SNAPSHOT's tick with the spec's rounding, so paper holds the prices live would. It is
// filled only by ticks on its contract (the feed labels a contract "NFO:<token>"), and slips by the
// snapshot's tick. A LIMIT crossed when placed (marketable — an entry, flatten or square-off) fills
// at the next tick ± slippage, capped by its limit; a target (never marketable) fills AT its limit.
// F3 review LOW-8 — that marketable fill is OPTIMISTIC: it assumes the LTP ± the symbol's
// paper_slippage_ticks is available (no spread, no depth). Raise paper_slippage_ticks per symbol to
// be more conservative. (The futures backtest report states its own, stricter caveat: no slippage.)
// DAY validity: at the F&O close (eodTimes.nfoCloseTime) every working NFO order LAPSES — status
// 'lapsed', shown as cancelled in the book, never filled, no order update (how Angel reports a
// lapse is UNVERIFIED). An NRML position's stop and target therefore do not survive the night, as
// live; re-arming them at the next open is F7's. lapseDayOrders runs on the supervisor tick and
// before every NFO tick is evaluated (restart catch-up). Equity paper orders are unchanged.
//
// ── MCX commodity futures — MCX M6 ──────────────────────────────────────────────────────
// An MCX spec (spec.instrument.exchange "MCX") takes the NFO path with MCX's checks (assertMcxOrder:
// LIMIT / SL-L only, MIS only, the quantity in the snapshot's unit, below MCX's maximum order size, on
// the tick): keyed by its contract ("MCX:<token>" ticks fill it — never a same-numbered NSE / NFO
// token), rounded to and slipping by the SNAPSHOT's tick, DAY validity. Its DAY orders lapse at THAT
// date's MCX close (23:30 / 23:55; segmentProfile MCX_FUT.dayOrderLapse), not at the NSE / F&O close:
// a paper MCX stop is still working at 15:45 and lapses at the MCX close.
//
// ── Restart durability ──────────────────────────────────────────────────────────────────
// All in-flight orders live in paper_orders. A fresh PaperBroker against the same DB
// continues to fill them on the next tick.

import { randomUUID } from "crypto";
import type { Database } from "bun:sqlite";
import type {
  Broker,
  BrokerOrder,
  BrokerOrderStatus,
  BrokerPosition,
  BrokerTrade,
  ReadOpts,
  OrderId,
  OrderSpec,
  PlacedOrder,
  OrderUpdate,
  OrderUpdateHandler,
  ProtectiveOrderResult,
  TickSource,
} from "./types.ts";
import type { InstrumentKey, Product, QtyUnit } from "../engine/types.ts";
import {
  auditRepo,
  paperOrdersRepo,
  settingsRepo,
  type PaperOrderRecord,
} from "../store/repositories.ts";
import { assertMcxOrder, assertNfoOrder, assertWellFormedSpec, needsLimit, needsTrigger, noteExitAboveFreeze, v1LongSpec } from "./orderSpec.ts";
import { BrokerError } from "./smartApiRest.ts";
import { roundToTickDirected } from "./tick.ts";
import { istDate, istHHMM } from "../util/calendar.ts";
import { isDerivativeExchange, isInstrumentExchange, segmentOf, type Segment } from "../market/segment.ts";
import { getLogger } from "../observability/logger.ts";
import { DAY_ORDER_SEGMENTS, segmentProfile } from "../market/segmentProfile.ts";

/** The feed label of a futures contract ("NFO:58875", MCX M6 — "MCX:576264"; src/broker/feedPlan.ts). */
const CONTRACT_LABEL_RE = /^(NFO|MCX):(\d+)$/;

/** Wave 2 F3 — what the instrument master says about a contract (freeze qty, lot size, tick). */
export interface PaperContractFacts {
  freezeQty?: number;
  lotSize?: number;
  tickSize?: number;
  /** MCX M6 — what the order quantity counts (the master's MCX contract carries it). */
  qtyUnit?: QtyUnit | null;
}

export interface PaperBrokerDeps {
  db: Database;
  /** The same warm tick feed live trading uses — PaperBroker subscribes to it. */
  ltpSource: TickSource;
  /**
   * Per-symbol adverse tick offset (in TICKS — multiplied by tickSizeFor(symbol) at
   * fill time). Default 1 tick.
   */
  slippageTicksFor: (symbol: string) => number;
  /** Per-symbol tick size in rupees. */
  tickSizeFor: (symbol: string) => number;
  /** Injected clock — defaults to () => new Date(). */
  now?: () => Date;
  /**
   * Wave 2 F3 — the master's facts for an NFO contract (bootstrap: resolver.byKey), so paper refuses
   * what live refuses (freeze quantity; a lot size that disagrees). Absent / undefined = unknown: an
   * NFO ENTRY then fails closed (freeze unknown), exactly as on the live adapter.
   */
  contractFacts?: (key: InstrumentKey) => PaperContractFacts | undefined;
  /**
   * MCX M6 review — when a segment's working DAY orders lapse on an IST date (HH:MM, or null = unknown).
   * Default: the segment profile's dayOrderLapse (NFO: nfoCloseTime; MCX: that date's MCX close). Tests
   * inject a failing one.
   */
  dayOrderLapseOf?: (seg: Segment, date: string) => string | null;
}

export class PaperBroker implements Broker {
  private readonly db: Database;
  private ltpSource: TickSource;
  private readonly slippageTicksFor: (symbol: string) => number;
  private readonly tickSizeFor: (symbol: string) => number;
  private readonly now: () => Date;
  private readonly contractFacts: ((key: InstrumentKey) => PaperContractFacts | undefined) | undefined;
  private readonly dayOrderLapseOf: (seg: Segment, date: string) => string | null;
  /** MCX M6 review — the IST date the MCX lapse-time failure was last paged (P2 once a day per process). */
  private mcxLapseFailedOn: string | null = null;
  private readonly orderUpdateHandlers: OrderUpdateHandler[] = [];
  private unsubscribeTick: () => void;

  constructor(deps: PaperBrokerDeps) {
    this.db = deps.db;
    this.ltpSource = deps.ltpSource;
    this.slippageTicksFor = deps.slippageTicksFor;
    this.tickSizeFor = deps.tickSizeFor;
    this.now = deps.now ?? (() => new Date());
    this.contractFacts = deps.contractFacts;
    this.dayOrderLapseOf = deps.dayOrderLapseOf ?? ((seg, date) => segmentProfile(seg).dayOrderLapse(date));

    // Subscribe to ticks. The handler is async (it awaits each order-update fan-out so
    // tests can await a single tick → fill chain deterministically), but onTick callers
    // are not expected to await; the handler's returned promise resolves out-of-band.
    this.unsubscribeTick = this.ltpSource.onTick((symbol, price) => this.onTick(symbol, price));
  }

  /**
   * Swap the TickSource. Production wires this AFTER POST /api/session has minted the
   * daily WS feed (the same upgrade AngelBroker does via setLtpSource): the PaperBroker
   * boots with a null source that throws on getLtp and never emits ticks, and is later
   * upgraded to a real LtpFeed. Safe to call multiple times (e.g. session refresh).
   */
  setLtpSource(src: TickSource): void {
    this.unsubscribeTick();
    this.ltpSource = src;
    this.unsubscribeTick = this.ltpSource.onTick((symbol, price) => this.onTick(symbol, price));
  }

  // ── Broker port: place ────────────────────────────────────────────────────

  /**
   * Batch B — the single placement path: persist the spec as a working paper order. Fills come
   * later from the tick engine (see crossingFillPrice). Returns the raw prices (no tick rounding
   * in the simulator, as in v1).
   */
  async placeOrder(spec: OrderSpec): Promise<PlacedOrder> {
    assertWellFormedSpec(spec);
    // MCX M1 — routed by the spec's SEGMENT: NSE_FUT is today's NFO path; MCX M6 — MCX_FUT takes the
    // same contract-keyed path with MCX's checks (it used to fall onto the equity path and never fill).
    const seg = segmentOf(spec.instrument);
    if (seg === "NSE_FUT" || seg === "MCX_FUT") return this.placeContract(spec);
    // Equity order-type swap — a LIMIT crossed when placed (an equity limit_sll entry, flatten or
    // square-off) is MARKETABLE: it takes the market (± slippage, capped at its limit) on the next
    // tick, as on NFO. A target never is; anything else on a cold feed rests AT its limit.
    const marketable = spec.kind === "LIMIT" ? spec.purpose !== "target" && this.crossedNow(spec.side, spec.limitPrice!, spec.symbol) : null;
    const id = this.allocateId();
    paperOrdersRepo.insert(this.db, {
      id,
      symbol: spec.symbol,
      side: spec.side,
      qty: spec.qty,
      type: spec.kind,
      product: spec.product,
      triggerPrice: spec.triggerPrice ?? null,
      limitPrice: spec.limitPrice ?? null,
      placedAt: this.now(),
      // Wave 2 F1 — paper keeps the instrument key too (NULL for a legacy symbol-only spec).
      exchange: spec.instrument?.exchange ?? null,
      symboltoken: spec.instrument?.token ?? null,
      ordertag: spec.ordertag ?? null,
      ...(marketable !== null ? { marketable } : {}),
    });
    const out: PlacedOrder = { orderId: id };
    if (spec.triggerPrice !== undefined) out.triggerPrice = spec.triggerPrice;
    if (spec.limitPrice !== undefined) out.limitPrice = spec.limitPrice;
    return out;
  }

  /** Wave 2 F3 — check, round to the snapshot tick and store a futures order (NFO; MCX M6 — MCX too). */
  private placeContract(spec: OrderSpec): PlacedOrder {
    const { tick, lotSize, trigger, limit } = this.checkContract(spec);
    const exchange = spec.instrument!.exchange;
    const marketable = spec.kind === "LIMIT" ? spec.purpose !== "target" && this.crossedNow(spec.side, limit!, `${exchange}:${spec.instrument!.token}`) : null;
    const id = this.allocateId();
    const now = this.now();
    paperOrdersRepo.insert(this.db, {
      id,
      symbol: spec.symbol,
      side: spec.side,
      qty: spec.qty,
      type: spec.kind,
      product: spec.product,
      triggerPrice: trigger ?? null,
      limitPrice: limit ?? null,
      placedAt: now,
      exchange,
      symboltoken: spec.instrument!.token,
      ordertag: spec.ordertag ?? null,
      tickSize: tick,
      lotSize,
      validity: "DAY",
      tradeDate: istDate(now),
      marketable,
    });
    const out: PlacedOrder = { orderId: id };
    if (trigger !== undefined) out.triggerPrice = trigger;
    if (limit !== undefined) out.limitPrice = limit;
    return out;
  }

  /** A LIMIT at `limit` is crossed by the feed's current price (marketable). Cold feed → false (resting, fills AT its limit — the pessimistic case). */
  private crossedNow(side: OrderSpec["side"], limit: number, label: string): boolean {
    try {
      const ltp = this.ltpSource.getLtp(label);
      return side === "BUY" ? limit >= ltp : limit <= ltp;
    } catch {
      return false;
    }
  }

  /** The live adapter's NFO (MCX M6 — or MCX) checks + the snapshot-tick rounding. Throws a BrokerError. */
  private checkContract(spec: OrderSpec): { tick: number; lotSize: number; trigger?: number; limit?: number } {
    const ref = spec.instrument!;
    const mcx = ref.exchange === "MCX";
    const facts = this.contractFacts?.({ exchange: ref.exchange, token: ref.token });
    const tick = ref.tickSize ?? facts?.tickSize;
    if (tick === undefined || !(tick > 0)) throw new BrokerError(mcx ? "MCX_TICK_UNKNOWN" : "NFO_TICK_UNKNOWN", `PaperBroker: no tick for ${ref.exchange}:${ref.token}`);
    if (facts?.lotSize !== undefined && ref.lotSize !== undefined && facts.lotSize !== ref.lotSize) {
      throw new BrokerError("INSTRUMENT_MISMATCH", `PaperBroker: ${ref.exchange}:${ref.token} has lot size ${facts.lotSize} in the master, the spec says ${ref.lotSize}`);
    }
    if (mcx && facts?.qtyUnit !== undefined && ref.qtyUnit !== undefined && facts.qtyUnit !== ref.qtyUnit) {
      throw new BrokerError("INSTRUMENT_MISMATCH", `PaperBroker: MCX:${ref.token} counts quantity in ${facts.qtyUnit ?? "an unknown unit"} per the master, the spec says ${ref.qtyUnit}`);
    }
    const trigger = needsTrigger(spec) ? roundToTickDirected(spec.triggerPrice!, tick, spec.triggerRounding ?? "nearest") : undefined;
    const limit = needsLimit(spec) ? roundToTickDirected(spec.limitPrice!, tick, spec.limitRounding ?? "nearest") : undefined;
    if (mcx) {
      const lot = ref.lotSize ?? facts?.lotSize;
      const unit = ref.qtyUnit !== undefined ? ref.qtyUnit : facts?.qtyUnit;
      const mcxFacts: { exchange: string; tickSize: number; lotSize?: number; qtyUnit?: QtyUnit | null; freezeQty?: number } = { exchange: ref.exchange, tickSize: tick };
      if (lot !== undefined) mcxFacts.lotSize = lot;
      if (unit !== undefined) mcxFacts.qtyUnit = unit;
      if (facts?.freezeQty !== undefined) mcxFacts.freezeQty = facts.freezeQty;
      const prices: { trigger?: number; limit?: number } = {};
      if (trigger !== undefined) prices.trigger = trigger;
      if (limit !== undefined) prices.limit = limit;
      if (assertMcxOrder(spec, mcxFacts, prices).exitAboveFreeze) noteExitAboveFreeze(this.db, spec, mcxFacts.freezeQty!);
      const out: { tick: number; lotSize: number; trigger?: number; limit?: number } = { tick, lotSize: lot! };
      if (trigger !== undefined) out.trigger = trigger;
      if (limit !== undefined) out.limit = limit;
      return out;
    }
    const nfoFacts: { lotSize?: number; freezeQty?: number } = {};
    if (ref.lotSize !== undefined) nfoFacts.lotSize = ref.lotSize;
    if (facts?.freezeQty !== undefined) nfoFacts.freezeQty = facts.freezeQty;
    const prices: { trigger?: number; limit?: number } = {};
    if (trigger !== undefined) prices.trigger = trigger;
    if (limit !== undefined) prices.limit = limit;
    // Review LOW-7 — an exit above the freeze is stored as-is (never blocked), paged like live.
    if (assertNfoOrder(spec, nfoFacts, prices).exitAboveFreeze) noteExitAboveFreeze(this.db, spec, nfoFacts.freezeQty!);
    const out: { tick: number; lotSize: number; trigger?: number; limit?: number } = { tick, lotSize: ref.lotSize! };
    if (trigger !== undefined) out.trigger = trigger;
    if (limit !== undefined) out.limit = limit;
    return out;
  }

  /**
   * Wave 2 F3 — lapse every working DAY order whose session is over (an earlier IST trade date, or
   * today's once its segment's close has passed: NFO at nfoCloseTime). Idempotent; returns how many
   * lapsed. No order update is emitted — the lapse shows in the book as cancelled (the supervisor
   * reads it there). MCX M1 — per segment (src/market/segmentProfile.ts DAY_ORDER_SEGMENTS); a segment
   * whose close is not known here (MCX until M2) lapses only earlier days' orders.
   */
  lapseDayOrders(now: Date = this.now()): number {
    const today = istDate(now);
    const hhmm = istHHMM(now);
    let n = 0;
    for (const seg of DAY_ORDER_SEGMENTS) {
      const profile = segmentProfile(seg);
      const close = seg === "MCX_FUT" ? this.mcxLapseTime(today) : this.dayOrderLapseOf(seg, today); // NFO: a throw propagates, as before
      for (const exchange of profile.exchanges) n += this.lapseExpired(today, close !== null && hhmm >= close, exchange);
    }
    return n;
  }

  /**
   * MCX M6 — MCX's close comes from its calendar (M2). Should that throw, today's MCX orders are not
   * lapsed (they lapse before the next day's first tick: an earlier trade date needs no close) and a P2
   * paper_mcx_lapse_failed is paged once per IST day — the NFO lapse never fails with it. Only MCX's
   * failure is caught here; NFO's propagates exactly as before M6.
   */
  private mcxLapseTime(today: string): string | null {
    try {
      return this.dayOrderLapseOf("MCX_FUT", today);
    } catch (e) {
      if (this.mcxLapseFailedOn !== today) {
        this.mcxLapseFailedOn = today;
        const message = e instanceof Error ? e.message : String(e);
        getLogger().warn("paper_mcx_lapse_failed", { date: today, message });
        try {
          auditRepo.append(this.db, "error", JSON.stringify({ date: today, message, effect: "today's paper MCX DAY orders are not lapsed at the close; they lapse before the next day's first tick" }), "P2", "alert:P2:paper_mcx_lapse_failed");
        } catch {
          /* the log line stands */
        }
      }
      return null;
    }
  }

  private lapseExpired(today: string, closed: boolean, exchange: string): number {
    let n = 0;
    for (const o of paperOrdersRepo.listExpiredDay(this.db, today, closed, exchange)) {
      if (!paperOrdersRepo.markLapsed(this.db, o.id)) continue;
      n += 1;
      auditRepo.append(
        this.db,
        "decision",
        JSON.stringify({ orderId: o.id, symbol: o.symbol, token: o.symboltoken, type: o.type, side: o.side, product: o.product, tradeDate: o.tradeDate, ordertag: o.ordertag }),
        "LAPSED",
        `paper_day_lapse:${o.product}`,
      );
    }
    return n;
  }

  // ── v1 LONG conveniences (fixed specs through placeOrder) ─────────────────

  async placeMarketBuy(symbol: string, qty: number, product: Product): Promise<OrderId> {
    return (await this.placeOrder(v1LongSpec.marketBuy(symbol, qty, product))).orderId;
  }

  async placeMarketSell(symbol: string, qty: number, product: Product): Promise<OrderId> {
    return (await this.placeOrder(v1LongSpec.marketSell(symbol, qty, product))).orderId;
  }

  async placeStopLoss(
    symbol: string,
    qty: number,
    triggerPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    const r = await this.placeOrder(v1LongSpec.stopLoss(symbol, qty, triggerPrice, product));
    return { orderId: r.orderId, price: triggerPrice };
  }

  async placeTarget(
    symbol: string,
    qty: number,
    limitPrice: number,
    product: Product,
  ): Promise<ProtectiveOrderResult> {
    const r = await this.placeOrder(v1LongSpec.target(symbol, qty, limitPrice, product));
    return { orderId: r.orderId, price: limitPrice };
  }

  /** Wave 2 R1b — modify a working paper order in place (qty / prices). */
  async modifyOrder(orderId: OrderId, spec: OrderSpec): Promise<PlacedOrder> {
    assertWellFormedSpec(spec);
    const seg = segmentOf(spec.instrument);
    if (seg === "NSE_FUT" || seg === "MCX_FUT") {
      // F3 — the same checks and snapshot-tick rounding as a placement (MCX M6: MCX's checks).
      const { trigger, limit } = this.checkContract(spec);
      if (!paperOrdersRepo.modifyOpen(this.db, orderId, spec.qty, trigger ?? null, limit ?? null)) {
        throw new BrokerError("PAPER_NOT_WORKING", `PaperBroker: cannot modify ${orderId} (not open)`);
      }
      const out: PlacedOrder = { orderId };
      if (trigger !== undefined) out.triggerPrice = trigger;
      if (limit !== undefined) out.limitPrice = limit;
      return out;
    }
    if (!paperOrdersRepo.modifyOpen(this.db, orderId, spec.qty, spec.triggerPrice ?? null, spec.limitPrice ?? null)) {
      throw new BrokerError("PAPER_NOT_WORKING", `PaperBroker: cannot modify ${orderId} (not open)`);
    }
    const out: PlacedOrder = { orderId };
    if (spec.triggerPrice !== undefined) out.triggerPrice = spec.triggerPrice;
    if (spec.limitPrice !== undefined) out.limitPrice = spec.limitPrice;
    return out;
  }

  async cancelOrder(orderId: OrderId): Promise<void> {
    // Idempotent: markCancelled is a no-op on a row already cancelled / complete / unknown.
    paperOrdersRepo.markCancelled(this.db, orderId);
  }

  // ── Broker port: read ─────────────────────────────────────────────────────

  getLtp(symbol: string): number {
    return this.ltpSource.getLtp(symbol);
  }

  /** F3 review MEDIUM-4 — the shared feed's last price regardless of age. */
  getLastLtp(symbol: string): { price: number; ageMs: number } | undefined {
    const src = this.ltpSource as TickSource & { getLastLtp?: (s: string) => { price: number; ageMs: number } | undefined };
    try {
      return src.getLastLtp?.(symbol);
    } catch {
      return undefined;
    }
  }

  /**
   * The paper-broker's view of open BUY positions. We derive this from the `positions`
   * table (rows with mode='paper' AND status='open') so the per-mode RoutingBroker merge
   * shows paper and live positions side by side. Pending paper rows are NOT positions yet.
   */
  async listOpenPositions(_mode?: "paper" | "live", _opts?: ReadOpts): Promise<BrokerPosition[]> {
    interface Row {
      symbol: string;
      qty: number;
      product: string;
      side: string;
      inst_exchange: string | null;
      inst_token: string | null;
    }
    const rows = this.db
      .query<Row, []>(
        "SELECT symbol, qty, product, side, inst_exchange, inst_token FROM positions WHERE status = 'open' AND mode = 'paper' ORDER BY id",
      )
      .all();
    return rows.map((r) => {
      const p: BrokerPosition = { symbol: r.symbol, qty: r.qty, product: r.product as Product };
      if (r.side === "SHORT") p.side = "SHORT"; // Batch B — absent side means LONG
      // F3 — a futures position carries its contract key (equity rows keep the pre-F3 shape). MCX M1 —
      // every derivative exchange (NFO, MCX).
      if (isDerivativeExchange(r.inst_exchange) && r.inst_token) p.instrument = { exchange: r.inst_exchange as "NFO" | "MCX", token: r.inst_token };
      return p;
    });
  }

  /** Map paper_orders to the normalised BrokerOrder shape, status mapped identically to AngelBroker. */
  async listOrders(_mode?: "paper" | "live", _opts?: ReadOpts): Promise<BrokerOrder[]> {
    const rows = paperOrdersRepo.listAll(this.db);
    return rows.map((o) => {
      // F3 — a lapsed DAY order shows as cancelled (as a lapsed live order presumably does; UNVERIFIED).
      const status: BrokerOrderStatus =
        o.status === "complete" ? "complete" : o.status === "cancelled" || o.status === "lapsed" ? "cancelled" : "open";
      const out: BrokerOrder = {
        orderId: o.id,
        symbol: o.symbol,
        qty: o.qty,
        side: o.side,
        status,
      };
      if (o.fillPrice !== null) out.avgPrice = o.fillPrice;
      if (o.symboltoken && isInstrumentExchange(o.exchange)) {
        out.instrument = { exchange: o.exchange, token: o.symboltoken };
      }
      if (o.ordertag !== null) out.ordertag = o.ordertag;
      if (o.triggerPrice !== null) out.triggerPrice = o.triggerPrice;
      if (o.limitPrice !== null) out.limitPrice = o.limitPrice;
      out.filledQty = o.status === "complete" ? o.qty : 0;
      // F3 review HIGH-2 / MEDIUM-5 — Angel's raw wording: a working stop is "trigger pending"
      // until its trigger is hit (an SL-M fills then; an SL-L shows "open" while its limit works).
      const isStop = o.type === "STOPLOSS_LIMIT" || o.type === "STOPLOSS_MARKET";
      out.rawStatus = o.status === "open" && isStop && o.triggeredAt === null ? "trigger pending" : o.status;
      if (isStop && o.status === "open") out.triggered = o.triggeredAt !== null;
      return out;
    });
  }

  /** Wave 2 R1a — the paper trade book: every completed paper order as one execution. */
  async listTrades(_mode?: "paper" | "live", _opts?: ReadOpts): Promise<BrokerTrade[]> {
    return paperOrdersRepo
      .listAll(this.db)
      .filter((o) => o.status === "complete")
      .map((o) => {
        const t: BrokerTrade = { orderId: o.id, symbol: o.symbol, side: o.side, qty: o.qty, product: o.product as Product };
        if (o.fillPrice !== null) t.price = o.fillPrice;
        if (o.ordertag !== null) t.ordertag = o.ordertag;
        return t;
      });
  }

  onOrderUpdate(handler: OrderUpdateHandler): () => void {
    this.orderUpdateHandlers.push(handler);
    return () => {
      const i = this.orderUpdateHandlers.indexOf(handler);
      if (i >= 0) this.orderUpdateHandlers.splice(i, 1);
    };
  }

  /**
   * Mirror of AngelBroker.emitOrderUpdate — the single fan-out point so live and paper
   * paths share the same handler contract. Awaits subscribers (for tests that drive a
   * tick → fill → handle chain synchronously).
   */
  async emitOrderUpdate(update: OrderUpdate): Promise<void> {
    for (const handler of [...this.orderUpdateHandlers]) {
      await handler(update);
    }
  }

  // ── Fill engine: tick → fill ──────────────────────────────────────────────

  /**
   * Driven by every incoming LTP tick. Iterates open paper orders for that symbol and
   * fills any whose trigger/limit the new LTP has crossed. The transition open→complete
   * runs under a one-shot guard (UPDATE ... WHERE status='open'), so a tick that arrives
   * after we already filled an order does NOT re-emit.
   */
  private async onTick(symbol: string, price: number): Promise<void> {
    // F3 — a contract label ("NFO:<token>"; MCX M6 — "MCX:<token>") fills that contract's orders; a DAY
    // order whose session is over lapses first (restart catch-up), so a stale stop never fills on a new day's tick.
    const contract = CONTRACT_LABEL_RE.exec(symbol);
    if (contract) this.lapseDayOrders(this.now());
    const open = contract ? paperOrdersRepo.listOpenByKey(this.db, contract[1]!, contract[2]!) : paperOrdersRepo.listOpen(this.db, symbol);
    for (const order of open) {
      // F3 review MEDIUM-5 — an SL-L's trigger, once hit, is remembered (it is a LIMIT from then on).
      if (order.type === "STOPLOSS_LIMIT" && order.triggeredAt === null && order.triggerPrice !== null) {
        const hit = order.side === "BUY" ? price >= order.triggerPrice : price <= order.triggerPrice;
        if (hit) {
          const at = this.now();
          paperOrdersRepo.markTriggered(this.db, order.id, at);
          order.triggeredAt = at.toISOString();
        }
      }
      const fillPrice = this.crossingFillPrice(order, price);
      if (fillPrice === null) continue;
      await this.executeFill(order, fillPrice);
    }
  }

  /**
   * Returns the fill price (with slippage applied) if `price` crosses `order`, or null if
   * it does not. Side-aware for every order type — see the slippage table in the header.
   */
  private crossingFillPrice(order: PaperOrderRecord, price: number): number | null {
    // F3 — an NFO (MCX M6 — or MCX) order slips by its snapshot's tick (equity: the resolver's tick, as before).
    const contract = order.exchange === "NFO" || order.exchange === "MCX";
    const tickSize = contract && order.tickSize !== null && order.tickSize > 0 ? order.tickSize : this.tickSizeFor(order.symbol);
    const slippage = this.slippageTicksFor(order.symbol) * tickSize;
    const isBuy = order.side === "BUY";
    if (order.type === "MARKET") {
      return isBuy ? price + slippage : price - slippage;
    }
    if (order.type === "STOPLOSS_MARKET") {
      if (order.triggerPrice === null) return null; // corrupt row — skip
      // Gap-aware + adverse: the worse of trigger and LTP, then slip further against the trader.
      if (isBuy) {
        return price >= order.triggerPrice ? Math.max(order.triggerPrice, price) + slippage : null;
      }
      return price <= order.triggerPrice ? Math.min(order.triggerPrice, price) - slippage : null;
    }
    if (order.type === "LIMIT") {
      if (order.limitPrice === null) return null;
      // F3 (+ equity since the order-type swap) — a marketable LIMIT takes the market (± slippage),
      // never worse than its limit.
      if (order.marketable === true) {
        if (isBuy) return price <= order.limitPrice ? Math.min(price + slippage, order.limitPrice) : null;
        return price >= order.limitPrice ? Math.max(price - slippage, order.limitPrice) : null;
      }
      // AT the limit, never better (and no slippage: a limit cannot fill worse than its limit).
      if (isBuy) return price <= order.limitPrice ? order.limitPrice : null;
      return price >= order.limitPrice ? order.limitPrice : null;
    }
    if (order.type === "STOPLOSS_LIMIT") {
      if (order.triggerPrice === null || order.limitPrice === null) return null;
      // F3 review MEDIUM-5 — untriggered: nothing (onTick records the trigger before this runs).
      // Triggered: a LIMIT on the book — it fills on ANY tick that reaches its limit (a bounce back
      // through the trigger included), at the market ∓ slippage, never worse than the limit. On the
      // trigger tick itself this equals the old in-band rule (min/max with the trigger = the LTP).
      if (order.triggeredAt === null) return null;
      if (isBuy) return price <= order.limitPrice ? Math.min(price + slippage, order.limitPrice) : null;
      return price >= order.limitPrice ? Math.max(price - slippage, order.limitPrice) : null;
    }
    return null;
  }

  /** Mark the order filled in DB + emit OrderUpdate FILLED to subscribers. */
  private async executeFill(
    order: PaperOrderRecord,
    fillPrice: number,
    exitReason?: "eod",
  ): Promise<void> {
    // Emit ONLY on a real open → complete transition. The tick and EOD loops work from a snapshot
    // taken before any fill; handling one fill can cancel its OCO sibling (still in the snapshot),
    // which must then NOT be reported as filled too.
    if (!paperOrdersRepo.markFilled(this.db, order.id, fillPrice, this.now())) return;
    const update: OrderUpdate = { orderId: order.id, status: "FILLED", avgPrice: fillPrice };
    if (exitReason !== undefined) update.exitReason = exitReason;
    if (order.ordertag !== null) update.ordertag = order.ordertag; // R1a — echo the client tag
    await this.emitOrderUpdate(update);
  }

  // ── EOD square-off ────────────────────────────────────────────────────────

  /**
   * Force-fill every still-open paper MIS order at the current LTP if `now` is at or past
   * the configured trading_end. Mirrors what Angel does for live MIS at ~15:20 IST. Called
   * by the reconciler loop on its tick (Task I.4 wiring); idempotent: if no order is open
   * the call is a no-op.
   *
   * EOD fills are AT the current LTP — no slippage applied (parity with live MIS auto-
   * square-off, which uses the prevailing LTP), for both sides. The emitted OrderUpdate
   * FILLED matches an SL/target order id and carries exitReason='eod', so OrderManager closes
   * the position via the protective-fill handler as an EOD exit (no lockout). For a SHORT the
   * force-filled orders are its protective BUYs: the end-of-day buy-back.
   */
  /** @deprecated R3b — unwired; the SquareOffWatchdog squares paper MIS off (see the header). */
  async runEodSquareOff(now: Date): Promise<void> {
    if (!this.isAtOrPastEod(now)) return;
    const open = paperOrdersRepo.listOpen(this.db);
    for (const order of open) {
      if (order.product !== "MIS") continue; // EOD square-off applies to INTRADAY only.
      // Use the current LTP (best-effort). If the feed lacks a price for this symbol the
      // fill must NOT happen — leaving the row open is safer than booking a phantom price.
      let ltp: number;
      try {
        ltp = this.ltpSource.getLtp(order.symbol);
      } catch {
        continue;
      }
      // Same emit seam, tagged EOD. The first protective fill closes the position and cancels its
      // sibling; executeFill then skips the sibling (markFilled finds it no longer open).
      await this.executeFill(order, ltp, "eod");
    }
  }

  private isAtOrPastEod(now: Date): boolean {
    const tradingEnd = settingsRepo.get(this.db).tradingEnd; // "HH:MM"
    const hhmm = formatHHMMUtcAsIst(now);
    return hhmm >= tradingEnd;
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private allocateId(): OrderId {
    return `paper-${randomUUID()}`;
  }

  /** Stop subscribing to tick fan-out (test helper / graceful shutdown). */
  close(): void {
    this.unsubscribeTick();
  }
}

/** Format `d` (UTC) as an IST HH:MM string, matching the format of settings.trading_end. */
function formatHHMMUtcAsIst(d: Date): string {
  // IST is UTC+5:30 with no DST. Shift the timestamp and read the UTC HH:MM of the result.
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  const hh = String(ist.getUTCHours()).padStart(2, "0");
  const mm = String(ist.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

