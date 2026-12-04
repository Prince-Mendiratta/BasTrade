// OrderManager — the position lifecycle / OCO heart of the system.
//
// (see docs/specs/design-spec.md §4 component 4 + §7 step 14: MARKET BUY → on fill F →
// SL-M at F·(1−sl%) and LIMIT target at F·(1+target%) as an OCO pair; on a stop-loss exit
// lock the symbol out for the day, a target exit does not; track day P&L + deployed capital.)
//
// ── Event-driven fills ───────────────────────────────────────────────────────────────
// The old design faked the fill synchronously at the warm LTP. That is gone. Now:
//
//   placeEntry(intent)          → places the MARKET BUY and persists a `pending` position
//                                 row carrying the entry order id AND the protective
//                                 percentages, so the protective levels are derivable on
//                                 fill even after a restart (no reliance on in-memory state).
//   handleOrderUpdate(update)   → the SINGLE event sink. The broker pushes order updates
//                                 (MockBroker.markFilled in tests; the WSOrderUpdates feed
//                                 in production — Task 1.12) via Broker.onOrderUpdate, which
//                                 the webhook wires to this handler. On a FILLED update we
//                                 dispatch by which order it was:
//                                   • a pending ENTRY  → open the position (real avgPrice as
//                                     entry_price), place protective SL + target, bump
//                                     deployedCapital + tradesCount.
//                                   • an open SL/target → close the position, cancel the OCO
//                                     sibling, realise P&L, (SL only) add the day-lockout,
//                                     decrement deployedCapital, add P&L, maybe halt the day.
//
// ── Money-safety policies (review items C1 + C2 + I4) ──────────────────────────────────
// C1 — never leave a naked filled position. On an entry fill we place protective orders
//      BEFORE committing the open. The stop-loss is MANDATORY: if placeStopLoss throws, we
//      FLATTEN the just-filled long (market SELL) and record it closed (protect_failed) +
//      a loud audit error — we do NOT leave it open and unprotected. If the SL succeeds but
//      placeTarget throws, the position IS protected (it has its SL), so we keep it open and
//      write a loud audit error (target missing) — no flatten.
// C2 — money DB writes are atomic. The multi-table mutations (promote+day_state on a fill,
//      and close+day_state+lockout on an exit) run inside a single db.transaction so a crash
//      mid-way cannot leak capital or drop a lockout. Broker network calls (cancelOrder,
//      placeMarketSell) stay OUTSIDE the transaction — they are best-effort + idempotent.
// I4 — a FILLED entry update with no usable avgPrice cannot be priced/protected, so we
//      flatten it and write a loud audit error rather than silently leaving it naked.
//
// Persistence + snake_case mapping go through the repositories (the one place row-mapping
// lives). The pure decision engine (decide) is untouched.
//
// ── Batch B: long AND short, and the order-type seam ─────────────────────────────────
// A position has a side (positions.side). intent.side BUY opens a LONG, SELL opens a SHORT.
// Every side-dependent number comes from src/engine/side.ts (protective levels, P&L sign);
// every broker order comes from the injected OrderTypePolicy (src/execution/orderPolicy.ts)
// and is placed via Broker.placeOrder. This class never names an order type or a transaction
// side, so swapping MARKET → LIMIT / SL-M → SL-Limit is a policy change with no edits here.
// (Equity did swap in Dec 2026 — limit_sll by default, market_slm for rollback. The one thing this
// class adds: each row records the equity policy its entry used and every later order of the row is
// built with it — policyOf — so a switch never changes how an open position is handled.)
// Shared by both sides, unchanged: capital (qty × fill deployed on fill, released on exit),
// the per-lane daily-loss halt, and the per-SYMBOL stop-loss lockout (a stopped-out short
// locks the symbol for both sides).

import type { Database } from "bun:sqlite";
import type { Broker, BrokerOrder, BrokerOrderStatus, OrderId, OrderSpec, OrderUpdate, PlacedOrder } from "../broker/types.ts";
import type { ContractKind, ContractSnapshot, InstrumentExchange, InstrumentKey, OrderIntent, PositionSide, Product } from "../engine/types.ts";
import { equitySnapshot, type InstrumentResolver } from "../broker/instruments.ts";
import { positionSideFor, protectiveLevels, realizedPnl } from "../engine/side.ts";
import { CURRENT_ORDER_POLICY, type EquityOrderPolicyName, type OrderTypePolicy } from "./orderPolicy.ts";
import { buildOrdertag, parseOrdertag, roleForPurpose, type OrderRole } from "./ordertag.ts";
import { BrokerError, isAmbiguousBrokerError } from "../broker/smartApiRest.ts";
import { isGatewayTokenRejection } from "../broker/authErrors.ts";
import { UnknownOrderResolver, type Resolution, type UnresolvedReason } from "./orderResolver.ts";
import { istDate } from "../util/calendar.ts";
import { istYYMMDD } from "./ordertag.ts";
import { MCX_PNL_UNKNOWN_HALT, POINT_VALUE_MISSING, pointValueMissingKey, pointValueMissingMessage, pointValueOf, segmentOf } from "../market/segment.ts";
import { profileOf } from "../market/segmentProfile.ts";
import { lockoutKeyFor } from "../engine/futures.ts";
import type { ExitReason, OrderIntentRecord, PositionMode, PositionRecord } from "../store/repositories.ts";
import {
  positionsRepo,
  dayStateRepo,
  lockoutRepo,
  settingsRepo,
  auditRepo,
  ordersRepo,
  exitWatchRepo,
  segmentHaltRepo,
} from "../store/repositories.ts";
import { getTracer, nowUs, type Trace, type TraceRecorder } from "../observability/trace.ts";
import { currentTraceId, mark, runWithTrace } from "../observability/traceContext.ts";

/**
 * PaperBroker mints order ids prefixed with "paper-"; live brokers (Angel SmartAPI) use
 * opaque numeric strings. We use the prefix to tag the resulting position row with its
 * routing mode so paper and live P&L stay isolated. Batch J.2 will plumb `mode` through
 * an explicit OrderIntent field; until then this prefix-derivation is the source of truth
 * (idempotent — both paths converge on the same answer).
 */
const PAPER_ORDER_ID_PREFIX = "paper-";
function modeFromOrderId(orderId: OrderId): PositionMode {
  return orderId.startsWith(PAPER_ORDER_ID_PREFIX) ? "paper" : "live";
}

/** Wave 2 R1a — what happened to one broker call whose intent was committed first. */
type SendOutcome =
  | { kind: "placed"; placed: PlacedOrder }
  | { kind: "failed"; error: unknown }
  | { kind: "unknown"; error: unknown };

/** Options of one follow-up placement. */
interface SendOpts {
  /** Override the role derived from the spec's purpose (X: an excess flatten). */
  role?: OrderRole;
  /** The held quantity to guard against when the DB does not have it yet (a pending row's fill). */
  held?: number;
  /**
   * Role X only — the entry's CUMULATIVE executed quantity: X is guarded against
   * entryFilled − pos.qty − ΣX (see excessCapacity). Absent → an X is refused (fail closed).
   */
  entryFilled?: number;
  /**
   * R3a+R3b merge L-1 — epoch ms (the manager's clock) past which no session-error wait may run: the
   * square-off passes its segment's deadline so the M1 re-place wait never crosses it.
   */
  waitUntil?: number;
}

/**
 * R3a+R3b merge M-1 — a re-send re-check is TRI-STATE: held (re-send), not_held (a POSITIVE read
 * shows it gone → ResendRefusedError), unreadable (the read failed → an ordinary failure, so the
 * caller re-arms — the exit is definitely not at the broker in either case).
 */
export type ResendCheck = "held" | "not_held" | "unreadable";

/** R1a — a follow-up's final outcome, after any lookup / single re-place. */
type FollowUpOutcome =
  /** `executed` — the order was found already COMPLETE (an executed stop / target), at that price. */
  | { kind: "placed"; placed: PlacedOrder; intentId: number; executed?: { avgPrice: number } }
  | { kind: "failed"; error: unknown }
  | { kind: "unresolved"; reason: UnresolvedReason; error: Error };

/** R1b — an update that carries executed quantity (worth buffering until it can be matched). */
function isFillBearing(u: OrderUpdate): boolean {
  return u.status === "FILLED" || (u.filledQty ?? 0) > 0;
}

/**
 * A found protective / flatten order as a follow-up outcome: working → adopt it; COMPLETE → it
 * already executed (`executed`, so the caller books the exit — never treats it as a live leg);
 * rejected / cancelled → failed. An executed order without a price cannot be booked → evidence.
 */
function foundOutcome(
  r: Extract<Resolution, { kind: "found" }>,
  intentId: number,
  tag: string,
  purpose: OrderSpec["purpose"],
): FollowUpOutcome {
  if (r.status === "rejected" || r.status === "cancelled") {
    return { kind: "failed", error: new Error(`${tag} found ${r.status} at the broker`) };
  }
  const placed: PlacedOrder = { orderId: r.orderId };
  if (r.triggerPrice !== undefined) placed.triggerPrice = r.triggerPrice;
  if (r.limitPrice !== undefined) placed.limitPrice = r.limitPrice;
  // A flatten that already executed simply did its job (its fill settles the row later).
  if (r.status === "complete" && (purpose === "stop" || purpose === "target")) {
    if (r.avgPrice === undefined) {
      return { kind: "unresolved", reason: "evidence", error: new Error(`${tag} already executed (no price)`) };
    }
    return { kind: "placed", placed, intentId, executed: { avgPrice: r.avgPrice } };
  }
  return { kind: "placed", placed, intentId };
}

/** A found order that can still become (or already is) a position leg. */
function isWorking(status: BrokerOrderStatus): boolean {
  return status === "open" || status === "complete";
}

/** The attempt char of one of our tags (0 if unparseable — trace attrs only). */
function parseAttempt(ordertag: string): number {
  return parseOrdertag(ordertag)?.attempt ?? 0;
}

/**
 * Wave 2 R3b — what one square-off round did for a position (SquareOffWatchdog):
 *   closed           the row is closed (this round, or before it)
 *   skipped          not ours to square off (not MIS) or the attempts already ran out
 *   working          a square-off order is already working (its fill closes the row)
 *   placed           the square-off order was sent (role Q, through the exit-capacity guard)
 *   leg_filled       a stop / target executed while we cancelled it: booked as THAT exit
 *   cancel_unproven  a leg's cancel is not proven: nothing sent (the guard would refuse anyway)
 *   unresolved       an ambiguous outcome (or the guard refused): P1, the next round resolves it
 *   failed           the broker definitely refused the square-off
 *   gave_up          the attempts ran out: the stop is re-armed (P1)
 */
export type SquareOffOutcome =
  | { kind: "closed" }
  | { kind: "skipped"; why: string }
  | { kind: "working" }
  | { kind: "placed"; orderId: OrderId; qty: number }
  | { kind: "leg_filled"; exitReason: "stop_loss" | "target" }
  | { kind: "cancel_unproven"; orderId: OrderId; leg?: "stop" | "target" | "entry" | "leg"; possiblyGone?: boolean }
  /** R3b nit N2 — the order book could not be read at the start of the round: nothing was done. */
  | { kind: "book_unreadable" }
  | { kind: "unresolved"; reason: string }
  | { kind: "failed"; message: string }
  | { kind: "gave_up"; rearmed: number }
  /** v3 (review L4) — a signal close found the broker FLAT (closed by hand): nothing sent, the legs untouched (P1). */
  | { kind: "broker_flat" }
  /** v3 — the position was a still-working entry: cancelled (proven) with nothing filled, closed 'unfilled'. */
  | { kind: "entry_cancelled" }
  /** v3 — the position's entry is not at the broker yet as far as we know (no order id): try again later. */
  | { kind: "entry_unresolved" };

export interface PlaceEntryResult {
  entryOrderId: OrderId;
  /** The id of the persisted `pending` positions row. */
  positionId: number;
}

/** Wave 2 R2 — options for reserving an entry. */
export interface ReserveEntryOptions {
  /** The capital the entry reserves (equity: qty x the gauntlet's LTP). Default: qty x warm LTP. */
  capitalCharge?: number | null;
  /** The alert_inbox row the entry comes from. */
  inboxId?: number | null;
  /** Wave 2 F4 — FUT: the LTP the gauntlet sized the entry at (the pending row's entry estimate). */
  entryEstimate?: number | null;
}

/** Wave 2 R2 — a committed (write-ahead) entry that has not been sent yet. */
export interface EntryReservation {
  positionId: number;
  intentId: number;
  ordertag: string;
  spec: OrderSpec;
  side: PositionSide;
}

/** Optional collaborators (Wave 2). Every field is optional so v1 call sites stay valid. */
export interface OrderManagerOptions {
  /**
   * F1 — the instrument source used to snapshot an EQUITY entry's contract when the intent does
   * not carry one. Absent → positions are written without a snapshot and every order stays on
   * the legacy symbol-resolved path (v1 behaviour).
   */
  instruments?: InstrumentResolver;
  /**
   * F3 review HIGH-1 — accept carry-forward (NRML) FUTURES entries. Default false: reserveEntry
   * refuses them in both lanes until F7 (overnight protection) sets this.
   */
  futCarryEnabled?: boolean;
  /**
   * R1a — how an `unknown` order is looked up (see UnknownOrderResolver). Defaults: 3 order-book
   * reads at 0 s, 2.5 s, 2.5 s, real sleeps. Tests inject a no-wait sleep.
   */
  unknownLookup?: {
    sleep?: (ms: number) => Promise<void>;
    delaysMs?: readonly number[];
    /** R1a review H1 — defaults to config ORDERTAG_ECHO_VERIFIED (false). */
    ordertagEchoVerified?: boolean;
    evidenceRecheckMs?: number;
  };
  /**
   * R1b — the unmatched-update buffer: a fill for an order whose row / intent cannot be matched
   * yet (pushed before the REST response) waits here and is retried whenever an order id becomes
   * known. Bounded (oldest dropped, audited) and time-limited (expired, audited).
   */
  unmatched?: { ttlMs?: number; max?: number };
  /**
   * R3b review H1 — how long a cancel is confirmed against the order book (re-read delays, ms) and
   * the sleep used (default: unknownLookup.sleep, else a real sleep). Default [250, 750].
   */
  cancelConfirm?: { delaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> };
  /**
   * R1b — TEST-ONLY fault injection: called at named crash points; a hook that throws
   * SimulatedCrash aborts the flow there, as a SIGKILL would (drills K3–K12). Absent in production.
   */
  fault?: (point: string) => void;
  /**
   * R3a review M1 — resolves true once the Angel session is usable again (a re-mint landed), waiting
   * at most `timeoutMs`. With it, a follow-up (stop / target / flatten) rejected with a SESSION error
   * — proven not placed: the gateway refused the token — is re-placed ONCE (attempt bumped) instead of
   * failing (a failed stop flattens the position). Absent → v1 behaviour.
   */
  awaitSessionUsable?: (timeoutMs: number) => Promise<boolean>;
  /**
   * Trading rules v3 — called (never awaited, never throws into the caller) whenever an exit of a
   * position SETTLED: the row closed, or one of its square-off-style closes (role Q) ended. The alert
   * worker uses it to wake a reversal waiting for its close, at once. Absent → nothing.
   */
  onExitSettled?: (positionId: number) => void;
}

/** R3a review M1 — how long a follow-up waits for the re-mint before giving up (then: the old path). */
const SESSION_RETRY_WAIT_MS = 10_000;
/**
 * R3b review L7 — a follow-up proven absent at the broker and NOT re-sent because the re-check
 * found the position no longer held (e.g. the trader closed it by hand). Not a reason to re-arm.
 */
export class ResendRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResendRefusedError";
  }
}

/** R1b — thrown by a test fault hook to simulate the process dying at a named point. */
export class SimulatedCrash extends Error {
  constructor(readonly point: string) {
    super(`simulated crash at ${point}`);
    this.name = "SimulatedCrash";
  }
}

const DEFAULT_UNMATCHED_TTL_MS = 60_000;
/** R3b review H1 — re-reads of the order book after an acknowledged cancel. */
const DEFAULT_CANCEL_CONFIRM_DELAYS_MS: readonly number[] = [250, 750];
const DEFAULT_UNMATCHED_MAX = 256;

/** Where an order update belongs (see route). */
type UpdateTarget =
  | { kind: "entry"; positionId: number }
  | { kind: "protective"; positionId: number }
  /** R1 review — a fill of one of the position's OTHER exit orders (a superseded leg, a flatten). */
  | { kind: "exitfill"; positionId: number; intentId: number }
  /** R1 review (F3) — an entry fill that arrives after its row was flattened and closed. */
  | { kind: "lateentry"; positionId: number }
  | { kind: "ignore" };

/**
 * R1a — thrown by placeEntry when the entry's outcome stayed unknown after the lookup. The
 * position row is LEFT `pending` (it occupies the symbol) and the intent `unknown`, for the R1b
 * supervisor; the entry is never re-sent.
 */
export class OrderOutcomeUnknownError extends Error {
  constructor(
    readonly ordertag: string,
    detail: string,
  ) {
    super(`entry outcome unknown (ordertag ${ordertag}); not re-sent, held pending for reconciliation: ${detail}`);
    this.name = "OrderOutcomeUnknownError";
  }
}

/** F3 review HIGH-2 — the outcome of one gap-through step (checkGappedStop). */
export type GapStep =
  | { kind: "none" }
  | { kind: "watching" }
  | { kind: "no_price" }
  | { kind: "blocked" }
  | { kind: "flattening" }
  | { kind: "closed" }
  | { kind: "repriced"; attempt: number; ok: boolean }
  | { kind: "flattening_sent"; orderId: OrderId; qty: number; why: string; attempt: number }
  | { kind: "cancel_unproven"; orderId: OrderId; why: string }
  | { kind: "unresolved"; reason: string; why: string }
  | { kind: "flatten_failed"; message: string; rearmed: number; attempt: number }
  | { kind: "exhausted"; flattens: number; repriced: boolean }
  /** The stop's order was read from the book and is not working (or nothing is held): nothing to do here. */
  | { kind: "not_working"; status: string | null }
  | { kind: "unpriceable"; message: string };

/** Round 3 — gap flattens per position before the stop is simply kept (THE TRADER'S DECISION). */
export const DEFAULT_STOP_FLATTEN_ATTEMPTS = 3;

/** F3 review HIGH-3 — the outcome of one exit-reprice step (repriceExit). */
export type ExitStep = { kind: "none" } | { kind: "no_price" } | { kind: "exhausted"; reprices: number } | { kind: "repriced"; attempt: number; ok: boolean };

/** Role char → the word used in audit reasons. */
const ROLE_NAME: Record<OrderRole, string> = { E: "entry", S: "stop", T: "target", F: "flatten", Q: "squareoff", X: "excess", R: "roll_exit", N: "roll_entry" };

export class OrderManager {
  private readonly resolver: UnknownOrderResolver;
  /** R1b — per-position serialisation: one fill/exit handling at a time per position. */
  private readonly locks = new Map<number, Promise<void>>();
  /** R1b — fills that could not be matched to a row yet. */
  private unmatched: { update: OrderUpdate; at: number }[] = [];
  private draining = false;

  constructor(
    private readonly broker: Broker,
    private readonly db: Database,
    /** Injected clock so opened_at/closed_at and the dated day_state/lockout are deterministic. */
    private readonly now: () => Date = () => new Date(),
    /** Batch B — which broker order types to use. The ONLY place order types are chosen. */
    private readonly policy: OrderTypePolicy = CURRENT_ORDER_POLICY,
    /** v2 Batch A — tracer used to resume an alert's trace on asynchronous order updates. */
    private readonly tracer: TraceRecorder = getTracer(),
    private readonly opts: OrderManagerOptions = {},
  ) {
    this.resolver = new UnknownOrderResolver({
      broker,
      db,
      now,
      ...(opts.unknownLookup?.sleep !== undefined ? { sleep: opts.unknownLookup.sleep } : {}),
      ...(opts.unknownLookup?.delaysMs !== undefined ? { delaysMs: opts.unknownLookup.delaysMs } : {}),
      ...(opts.unknownLookup?.ordertagEchoVerified !== undefined ? { ordertagEchoVerified: opts.unknownLookup.ordertagEchoVerified } : {}),
      ...(opts.unknownLookup?.evidenceRecheckMs !== undefined ? { evidenceRecheckMs: opts.unknownLookup.evidenceRecheckMs } : {}),
      // L2 — a legacy row without a tick snapshot: the instrument source's real tick.
      ...(opts.instruments ? { tickSizeFor: (symbol: string) => this.tickOf(symbol) } : {}),
    });
  }

  /**
   * Place the entry and persist its `pending` position row (carrying the protective percentages,
   * so the fill handler derives SL/target from the real fill price even after a restart). The
   * fill arrives later via handleOrderUpdate.
   *
   * Wave 2 R1a — WRITE-AHEAD. The pending row (no entry order id yet) and the entry's `orders`
   * intent (with its ordertag, which embeds the row id) are committed in one transaction BEFORE
   * the broker call. A crash or a lost response mid-POST therefore leaves a record that can be
   * matched to the broker's order by tag. Outcomes:
   *   ack                → intent 'placed'; the row gets the entry order id.
   *   definite failure   → intent 'failed'; the row becomes 'failed' (never at the broker); throws.
   *   ambiguous outcome  → intent 'unknown'; resolved by tag (see resolveUnknownEntry). An entry
   *                        is NEVER re-sent.
   */
  async placeEntry(intent: OrderIntent, opts: ReserveEntryOptions = {}): Promise<PlaceEntryResult> {
    return this.sendEntry(this.reserveEntry(intent, opts));
  }

  /**
   * Wave 2 R2 — the synchronous half of placeEntry: build the entry spec and commit the write-ahead
   * `pending` row (with its capital charge) + the entry intent in ONE transaction. No broker call.
   * The alert worker runs this INSIDE its own transaction (nested → a savepoint) together with the
   * inbox row's `processing` mark, so "decide + reserve" is one commit; a later alert then sees
   * this entry in the one-per-symbol, max-open and capital gates before its broker call returns.
   */
  reserveEntry(intent: OrderIntent, opts: ReserveEntryOptions = {}): EntryReservation {
    // MCX M1 — FAIL-SAFE: a lane whose MCX segment is halted today (a close of unknown P&L) takes no new
    // MCX entry (defence in depth; M4 / M5 SKIP before this). Only MCX can be halted: NSE reads nothing.
    if (intent.instrument && segmentOf(intent.instrument) === "MCX_FUT") {
      const halt = segmentHaltRepo.get(this.db, this.today(), intent.mode ?? "live", "MCX_FUT");
      if (halt) throw new Error(`reserveEntry: ${intent.symbol} — the ${intent.mode ?? "live"} lane's MCX segment is halted today (${halt.reason}, position ${halt.positionId}); refused`);
    }
    const side = positionSideFor(intent.side);
    // F3 review HIGH-1 — carry-forward futures are off until F7 (defence in depth behind decide()).
    if (intent.instrument?.kind === "FUT" && intent.product === "NRML" && this.opts.futCarryEnabled !== true) {
      throw new Error(`reserveEntry: ${intent.symbol} is a carry-forward (NRML) future — disabled until overnight protection (F7); refused`);
    }
    // F4 (review L3) — a points-mode exit is placed from the PERSISTED exit spec + the snapshot tick.
    if (intent.exit !== undefined && intent.exit.mode !== "pct" && intent.exit.mode !== "points") {
      throw new Error(`reserveEntry: ${intent.symbol} has an unknown exit mode ${String(intent.exit.mode)}; refused`);
    }
    // F1 — the contract this position will trade, frozen now and stored on the row.
    const instrument = intent.instrument ?? this.equitySnapshotFor(intent.symbol);
    // Equity order-type swap — the equity policy this entry uses, decided ONCE here and recorded on
    // the row: every later order of the position is built with it (a switch never touches it).
    const orderPolicy = isFutKey(instrument) ? undefined : this.currentEquityPolicy();
    // K.3 — forward the gauntlet-resolved lane (spec.mode) so RoutingBroker doesn't re-resolve
    // under a possibly-flipped global_paper_mode. modeFromOrderId(entryOrderId) below MUST
    // agree with intent.mode: the intent's mode chose the broker, and that broker's order-id
    // prefix is what modeFromOrderId reads. If they disagreed, paper P&L could leak to live.
    const spec = this.policyFor(instrument, orderPolicy).entry({
      symbol: intent.symbol,
      qty: intent.qty,
      product: intent.product,
      positionSide: side,
      ...(intent.mode !== undefined ? { mode: intent.mode } : {}),
      // Lazy: only a LIMIT-entry policy reads it (warm in-memory LTP; throws if cold).
      quote: () => this.broker.getLtp(intent.symbol),
    });
    withInstrument(spec, instrument);
    // R2 — the reservation: qty x the warm LTP unless the caller (the worker) passes the figure
    // the gauntlet used. Unknown (cold LTP) → null, which counts 0 until the fill.
    // F3 — a FUT intent carries its margin charge (an EQ intent never has the key: unchanged).
    let capitalCharge = opts.capitalCharge ?? intent.capitalCharge ?? null;
    if (capitalCharge === null) {
      try {
        const ltp = this.broker.getLtp(intent.symbol);
        capitalCharge = Number.isFinite(ltp) ? intent.qty * ltp : null;
      } catch {
        capitalCharge = null;
      }
    }

    // Write-ahead: the pending row + the entry intent, atomically, before anything is sent.
    // The row's mode is the gauntlet's lane; it is re-confirmed from the order id on the ack.
    const traceId = currentTraceId();
    const { positionId, intentId, ordertag } = this.db.transaction(() => {
      const id = positionsRepo.insertPending(this.db, {
        symbol: intent.symbol,
        qty: intent.qty,
        product: intent.product,
        entryOrderId: null,
        slPct: intent.slPct,
        targetPct: intent.targetPct,
        mode: intent.mode ?? "live",
        // J.1 — carry the optional strategy attribution onto positions.strategy_id. Absent
        // (or null) means "default" bucket in the Reports tab.
        strategyId: intent.strategyId ?? null,
        side,
        // v2 Batch A — async events (fill, protective orders, exits) resume this trace.
        traceId,
        instrument,
        capitalCharge,
        inboxId: opts.inboxId ?? null,
        ...(orderPolicy !== undefined ? { orderPolicy } : {}),
        // F4 — FUT only: the risk at stop, the entry estimate and the exit spec (equity rows unchanged).
        ...(instrument?.kind === "FUT"
          ? {
              riskAtStop: intent.riskAtStop ?? null,
              entryEstimate: opts.entryEstimate ?? this.contractQuote(instrument) ?? null,
              exit: intent.exit ?? { mode: "pct" as const, sl: intent.slPct, target: intent.targetPct },
            }
          : // v3 — an EQUITY intent with an exit spec (a points stop, maybe no target) persists it too.
            intent.exit !== undefined
            ? { exit: intent.exit }
            : {}),
      });
      return { positionId: id, ...this.writeIntent(id, "E", spec, 0) };
    })();
    mark("order.intent", { ordertag, role: "E", attempt: 0, positionId, mode: spec.mode ?? null });
    return { positionId, intentId, ordertag, spec, side };
  }

  /**
   * Wave 2 R2 — the asynchronous half of placeEntry: send a reserved entry and see its outcome
   * through (ack → adopt; definite failure → row 'failed', throws; ambiguous → looked up by tag,
   * never re-sent; unresolved → throws OrderOutcomeUnknownError with the row left pending).
   */
  async sendEntry(reservation: EntryReservation): Promise<PlaceEntryResult> {
    const { positionId, intentId, ordertag, spec, side } = reservation;
    this.fault("before_send.E");
    mark("broker.sent", () => specAttrs(spec)); // lazy: built inside mark()'s try

    const out = await this.dispatch(intentId, spec);
    if (out.kind === "placed") {
      const entryOrderId = out.placed.orderId;
      mark("broker.ack", { purpose: "entry", orderId: entryOrderId, side: spec.side, positionSide: side, ordertag });
      this.fault("entry.after_ack");
      this.adoptEntry(positionId, intentId, entryOrderId);
      mark("position.pending", { positionId, side, mode: spec.mode ?? null });
      // R1b — a fill that arrived before this ack (and had no tag to match by) is waiting.
      await this.drainUnmatched();
      return { entryOrderId, positionId };
    }
    if (out.kind === "failed") {
      mark("broker.error", { purpose: "entry", ordertag, message: errMsg(out.error) });
      positionsRepo.markEntryFailed(this.db, positionId, this.now());
      throw out.error;
    }

    // Ambiguous: look the entry up by its tag. An entry is NEVER re-sent — by now the alert is
    // seconds old, and a duplicate entry is worse than a missed one (audit §4.2.1 rule 2).
    const r = await this.resolveIntent(intentId);
    if (r.kind === "found" && isWorking(r.status)) {
      this.adoptEntry(positionId, intentId, r.orderId);
      mark("position.pending", { positionId, side, mode: spec.mode ?? null, adopted: true });
      // R1b — already (partly) filled in the book: its push update may have been missed while
      // the outcome was unknown, so protect it now. Idempotent with a late update (locked).
      if (r.status === "complete" || (r.filledQty ?? 0) > 0) {
        await this.processEntryFill(positionId, r.avgPrice, r.filledQty, r.status === "complete" ? "FILLED" : "OPEN");
      }
      await this.drainUnmatched();
      return { entryOrderId: r.orderId, positionId };
    }
    if (r.kind === "unresolved") {
      // Left `pending` with no entry id: it keeps the symbol occupied until it is reconciled.
      throw new OrderOutcomeUnknownError(ordertag, r.detail);
    }
    // Proven absent, or found already rejected/cancelled: it never became a position.
    positionsRepo.markEntryFailed(this.db, positionId, this.now());
    throw new BrokerError(
      "ORDER_NOT_PLACED",
      r.kind === "absent"
        ? `entry ${ordertag} proven absent at the broker after an ambiguous outcome; not re-sent`
        : `entry ${ordertag} found ${r.status} at the broker`,
    );
  }

  /**
   * R1a — resolve one `unknown` intent by its ordertag and settle the row: found → 'placed' (or
   * 'failed' if the broker shows it rejected/cancelled); absent → 'failed' (via 'absent');
   * unresolved → stays 'unknown'. Marks `order.resolved` and audits every non-adoption loudly.
   */
  private async resolveIntent(
    intentId: number,
    opts: { delaysMs?: readonly number[]; book?: readonly BrokerOrder[] } = {},
  ): Promise<Resolution> {
    const intent = ordersRepo.getById(this.db, intentId)!;
    const r = await this.resolver.resolve(intent, opts);
    const at = this.now();
    const name = ROLE_NAME[intent.role];
    const ctx = { positionId: intent.positionId, ordertag: intent.ordertag, role: intent.role, symbol: intent.symbol, qty: intent.qty };
    if (r.kind === "found") {
      if (isWorking(r.status)) {
        ordersRepo.markPlaced(this.db, intentId, r.orderId, at, r.via);
        auditRepo.append(this.db, "order", JSON.stringify({ ...ctx, orderId: r.orderId, via: r.via }), "ADOPT", `${name}_unknown_found`);
      } else {
        ordersRepo.markFailed(this.db, intentId, `found ${r.status} at the broker`, at, r.via, r.orderId);
        if (intent.state === "placed") ordersRepo.markDone(this.db, intentId, at, `found ${r.status}`);
        auditRepo.append(this.db, "error", JSON.stringify({ ...ctx, orderId: r.orderId, status: r.status }), null, `${name}_unknown_found_${r.status}`);
      }
      mark("order.resolved", { ordertag: intent.ordertag, role: intent.role, outcome: "found", via: r.via, orderId: r.orderId, status: r.status });
    } else if (r.kind === "absent") {
      ordersRepo.markFailed(this.db, intentId, "proven_absent", at, "absent");
      auditRepo.append(this.db, "error", JSON.stringify(ctx), null, `${name}_unknown_absent`);
      mark("order.resolved", { ordertag: intent.ordertag, role: intent.role, outcome: "absent" });
    } else {
      ordersRepo.noteUnresolved(this.db, intentId, `${r.reason}: ${r.detail}`, at);
      const word = r.reason === "evidence" ? "evidence" : "unresolved";
      auditRepo.append(this.db, "error", JSON.stringify({ ...ctx, reason: r.reason, detail: r.detail }), null, `${name}_unknown_${word}`);
      mark("order.resolved", { ordertag: intent.ordertag, role: intent.role, outcome: "unresolved", reason: r.reason, detail: r.detail });
    }
    return r;
  }

  /**
   * R1a — place a follow-up (stop / target / flatten) and see an ambiguous outcome through:
   * found → adopted as placed; proven absent → re-placed ONCE with the attempt char bumped (when
   * `replaceOnce`), whose own ambiguous outcome is looked up but never re-placed again; a found-
   * rejected order or an exhausted re-place → failed; lookups that prove nothing → unresolved.
   */
  private async placeFollowUp(
    positionId: number,
    spec: OrderSpec,
    sentStage: string,
    replaceOnce: boolean,
    extra: Record<string, unknown> = {},
    /** Called right before a re-send; false → do not re-send (e.g. the quantity is already gone). */
    beforeReplace?: () => Promise<ResendCheck>,
    opts: SendOpts = {},
  ): Promise<FollowUpOutcome> {
    let out = await this.sendFollowUp(positionId, spec, sentStage, extra, opts);
    let canReplace = replaceOnce;
    // R3a review M1 — a GATEWAY token rejection (401 / AG8001-3, the same set as the entry re-queue) is
    // a definite "not placed": wait (boundedly) for the re-mint, then re-place ONCE through the same
    // one-re-place budget. AB1010 / AB1011 (post-gateway) keep R1's existing path.
    if (out.kind === "failed" && canReplace && this.opts.awaitSessionUsable && isGatewayTokenRejection(out.error)) {
      canReplace = false;
      const tag = out.ordertag;
      mark("order.session_retry", { ordertag: tag, purpose: spec.purpose });
      let ready = false;
      // L-1 — never wait past the caller's deadline (the square-off's): no time left → no re-place.
      const waitMs = Math.min(SESSION_RETRY_WAIT_MS, opts.waitUntil !== undefined ? opts.waitUntil - this.now().getTime() : SESSION_RETRY_WAIT_MS);
      try {
        ready = waitMs > 0 ? await this.opts.awaitSessionUsable(waitMs) : false;
      } catch {
        ready = false;
      }
      auditRepo.append(
        this.db,
        "error",
        JSON.stringify({ positionId, ordertag: tag, purpose: spec.purpose, sessionUsable: ready }),
        null,
        `${spec.purpose}_session_error${ready ? "_replaced" : "_not_replaced"}`,
      );
      if (ready) {
        // The merge with R3b — a refused re-check is R3b's ResendRefusedError (e.g. the square-off then
        // reports "not held" instead of re-arming a stop against a flat position), never the token error.
        const verdict = beforeReplace ? await beforeReplace() : "held";
        if (verdict === "not_held") {
          return { kind: "failed", error: new ResendRefusedError(`${tag} rejected for its token; not re-sent (re-check: not held)`) };
        }
        if (verdict === "unreadable") return { kind: "failed", error: new Error(`${tag} rejected for its token; not re-sent (re-check unreadable)`) };
        out = await this.sendFollowUp(positionId, spec, sentStage, { ...extra, replaces: tag, after: "session_error" }, opts);
      }
    }
    while (out.kind === "unknown" || out.kind === "refused") {
      // GUARD — refused: another exit may still be working; never "failed" (that would flatten).
      if (out.kind === "refused") return { kind: "unresolved", reason: "capacity", error: out.error };
      const tag = out.ordertag;
      const r = await this.resolveIntent(out.intentId);
      if (r.kind === "found") return foundOutcome(r, out.intentId, tag, spec.purpose);
      if (r.kind === "unresolved") {
        return { kind: "unresolved", reason: r.reason, error: new Error(`${tag} outcome unknown (${r.reason}): ${r.detail}`) };
      }
      if (!canReplace) return { kind: "failed", error: new Error(`${tag} proven absent at the broker`) };
      canReplace = false;
      const verdict = beforeReplace ? await beforeReplace() : "held";
      if (verdict === "not_held") {
        return { kind: "failed", error: new ResendRefusedError(`${tag} proven absent; not re-sent (re-check: not held)`) };
      }
      if (verdict === "unreadable") return { kind: "failed", error: new Error(`${tag} proven absent; not re-sent (re-check unreadable)`) };
      out = await this.sendFollowUp(positionId, spec, sentStage, { ...extra, replaces: tag }, opts);
    }
    return out;
  }

  /**
   * Record the entry's broker order id on the write-ahead row. Phase 4: the row's routing mode is
   * (re)derived from the broker's order-id prefix — paper rows MUST be `mode='paper'` so paper P&L
   * cannot pollute live P&L.
   */
  private adoptEntry(positionId: number, intentId: number, entryOrderId: OrderId): void {
    const mode = modeFromOrderId(entryOrderId);
    const at = this.now();
    this.db.transaction(() => {
      ordersRepo.markPlaced(this.db, intentId, entryOrderId, at); // no-op if adopted by tag
      positionsRepo.attachEntryOrder(this.db, positionId, entryOrderId, mode);
      ordersRepo.setMode(this.db, intentId, mode);
    })();
  }

  /**
   * Wave 2 R1a — commit the `orders` intent for `spec` (state 'intent') and stamp its ordertag on
   * the spec. MUST run before the broker call. The tag embeds the position id and the attempt.
   */
  private writeIntent(positionId: number, role: OrderRole, spec: OrderSpec, attempt?: number): { intentId: number; ordertag: string } {
    const at = this.now();
    const n = attempt ?? ordersRepo.nextAttempt(this.db, positionId, role, istYYMMDD(at));
    const ordertag = buildOrdertag({ at, role, seq: positionId, attempt: n });
    spec.ordertag = ordertag;
    const intentId = ordersRepo.insertIntent(this.db, {
      positionId,
      role,
      attempt: n,
      ordertag,
      mode: spec.mode ?? "live",
      symbol: spec.symbol,
      instrument: spec.instrument ?? null,
      side: spec.side,
      positionSide: spec.positionSide,
      qty: spec.qty,
      kind: spec.kind,
      product: spec.product,
      triggerPrice: spec.triggerPrice ?? null,
      limitPrice: spec.limitPrice ?? null,
      traceId: currentTraceId(),
      at,
    });
    return { intentId, ordertag };
  }

  /**
   * Wave 2 R1a — send a spec whose intent is already committed. Ambiguous error (timeout / reset /
   * unreadable / 5xx) → intent 'unknown'; any other error → 'failed'. Never retries.
   *
   * On an ack the CALLER records 'placed' inside the transaction it commits anyway (entry: with
   * the entry id; stop/target: with the promote-to-open), so the ack costs no extra commit (each
   * commit is an fsync on the production DB). Safe: the write-AHEAD is the intent row; a crash
   * before 'placed' is recorded leaves it 'intent', which the tag lookup resolves.
   */
  private async dispatch(intentId: number, spec: OrderSpec): Promise<SendOutcome> {
    try {
      const placed = await this.broker.placeOrder(spec);
      return { kind: "placed", placed };
    } catch (e) {
      if (isAmbiguousBrokerError(e)) {
        ordersRepo.markUnknown(this.db, intentId, errMsg(e), this.now());
        mark("order.unknown", { ordertag: spec.ordertag ?? null, purpose: spec.purpose, code: (e as BrokerError).errorcode, message: errMsg(e) });
        return { kind: "unknown", error: e };
      }
      ordersRepo.markFailed(this.db, intentId, errMsg(e), this.now());
      return { kind: "failed", error: e };
    }
  }

  /**
   * Write the intent for a follow-up order (stop / target / flatten) of `positionId`, mark it,
   * and send it. The spec's lane is the POSITION's mode (set by the caller).
   */
  private async sendFollowUp(
    positionId: number,
    spec: OrderSpec,
    sentStage: string,
    extra: Record<string, unknown> = {},
    opts: SendOpts = {},
  ): Promise<(SendOutcome | { kind: "refused"; error: Error }) & { ordertag: string; intentId: number }> {
    const role = opts.role ?? roleForPurpose(spec.purpose);
    // R1 review (GUARD) — no exit-side order may exceed what the position can still close.
    if (role !== "E") {
      const pos = positionsRepo.getById(this.db, positionId);
      // Role X (an excess flatten) has its OWN bound: what the entry executed beyond the
      // position's quantity and beyond every earlier X. It never shares the S/T/F slots.
      const cap = !pos
        ? 0
        : role === "X"
          ? opts.entryFilled !== undefined ? this.excessCapacity(pos, opts.entryFilled) : 0
          : this.exitCapacity(pos, role, opts.held !== undefined ? { held: opts.held } : {});
      if (spec.qty > cap) {
        auditRepo.append(
          this.db,
          "error",
          JSON.stringify({ positionId, role, qty: spec.qty, capacity: cap, held: opts.held ?? (pos ? this.heldQty(pos) : null) }),
          "P1",
          "alert:P1:exit_capacity_refused",
        );
        mark("exit.capacity.refused", { positionId, role, qty: spec.qty, capacity: cap });
        return { kind: "refused", error: new Error(`exit capacity: ${role} ${spec.qty} > ${cap}`), ordertag: "", intentId: -1 };
      }
    }
    const { intentId, ordertag } = this.writeIntent(positionId, role, spec);
    mark("order.intent", { ordertag, role, attempt: parseAttempt(ordertag), positionId, mode: spec.mode ?? null });
    this.fault(`before_send.${role}`);
    mark(sentStage, () => ({ ...specAttrs(spec), ...extra })); // lazy: a throw cannot skip the order
    return { ...(await this.dispatch(intentId, spec)), ordertag, intentId };
  }

  /**
   * The single order-update sink (wire to Broker.onOrderUpdate). Only FILLED updates do
   * work; OPEN/CANCELLED/REJECTED are ignored. Dispatches a fill to the entry handler or
   * the exit handler based on which order the id belongs to. A fill for an order we no
   * longer track (already-handled, unknown) is a safe no-op — this keeps OCO idempotent.
   */
  async handleOrderUpdate(update: OrderUpdate): Promise<void> {
    // v2 Batch A — resume the alert's trace via the position this order belongs to (any
    // status, any leg), mark the update (at socket-receipt time when known), then run the
    // existing handling inside that trace so marks, audit rows and logs all carry its id.
    //
    // R1a hardening — the prelude is observability only. If any of it throws (the link lookup
    // hits SQLITE_BUSY, the recorder is broken, …) the fill is STILL handled, just untraced:
    // dropping it would leave a filled position without its stop.
    let trace: Trace | null = null;
    try {
      const link = positionsRepo.traceLinkForOrderId(this.db, update.orderId);
      if (link?.traceId) {
        const t = this.tracer.resume(link.traceId);
        trace = t;
        const rxUs = update.receivedAtUs ?? nowUs();
        t.markAt("order.update", rxUs, {
          orderId: update.orderId,
          status: update.status,
          leg: link.leg,
          positionSide: link.side,
          positionId: link.positionId,
          ...(update.exitReason !== undefined ? { exitReason: update.exitReason } : {}),
          ...(update.avgPrice !== undefined ? { avgPrice: update.avgPrice } : {}),
          ...(update.exchangeTimeMs !== undefined ? { exchangeTimeMs: update.exchangeTimeMs } : {}),
        });
        if (update.exchangeTimeMs !== undefined) {
          t.measure("order.exchange_lag", rxUs - update.exchangeTimeMs * 1000, { leg: link.leg });
        }
      }
    } catch {
      /* tracing failure — handled below without (or with the partially set up) trace */
    }
    if (!trace) await this.applyOrderUpdate(update);
    else {
      const t = trace;
      await runWithTrace(t, () => this.applyOrderUpdate(update));
    }
    // R1b — handling this update may have made a buffered one matchable (an id became known).
    await this.drainUnmatched();
  }

  /**
   * R1b — route an update to its position and handle it, or buffer it when it is a fill that
   * cannot be matched yet. Throws if the handling throws (so a caller's guard does not mark it
   * handled).
   */
  private async applyOrderUpdate(update: OrderUpdate): Promise<void> {
    this.purgeUnmatched();
    const target = this.route(update);
    if (target === null) {
      if (isFillBearing(update)) this.bufferUnmatched(update);
      return;
    }
    await this.applyTo(target, update);
  }

  /**
   * R1b — which position an update belongs to: by the entry / protective order id, else by its
   * ordertag (or a known broker id) through the orders intents. An entry update whose tag matches
   * a write-ahead row still waiting for its REST response ADOPTS the order id from the update.
   * Returns null when nothing matches yet.
   */
  private route(update: OrderUpdate): UpdateTarget | null {
    const byEntry = positionsRepo.getByEntryOrderId(this.db, update.orderId);
    if (byEntry) {
      if (byEntry.status === "pending" || byEntry.status === "open") return { kind: "entry", positionId: byEntry.id };
      // F3 — the rest of an entry that was flattened: never ignored.
      if (byEntry.status === "closed" && isFillBearing(update)) return { kind: "lateentry", positionId: byEntry.id };
      return { kind: "ignore" };
    }
    const byProtective = positionsRepo.getOpenByProtectiveOrderId(this.db, update.orderId);
    if (byProtective) return { kind: "protective", positionId: byProtective.id };

    const intent =
      (update.ordertag !== undefined ? ordersRepo.getByOrdertag(this.db, update.ordertag) : undefined) ??
      ordersRepo.getByBrokerOrderId(this.db, update.orderId);
    if (!intent || intent.positionId === null) return null;
    const pos = positionsRepo.getById(this.db, intent.positionId);
    if (!pos) return null;
    if (intent.role === "E") {
      if (pos.status === "pending" && this.entryOrderIdOf(pos.id) === null) {
        // Matched by tag before the REST response: the update proves the order exists.
        this.adoptEntry(pos.id, intent.id, update.orderId);
        mark("order.adopted", { ordertag: intent.ordertag, orderId: update.orderId, via: "update" });
        return { kind: "entry", positionId: pos.id };
      }
      return pos.status === "pending" || pos.status === "open" ? { kind: "entry", positionId: pos.id } : { kind: "ignore" };
    }
    // A protective leg's update before its position was promoted (or a stale leg): wait / ignore.
    if (pos.status === "pending" && (intent.role === "S" || intent.role === "T")) return null;
    // R1 review (F2) — a superseded leg / a flatten of a live position executed: its fill counts.
    // Round 3 — a gap flatten (F) that ENDS unfilled (rejected / cancelled) is acted on too, never ignored.
    const gapF = intent.role === "F" && update.status !== "OPEN" && exitWatchRepo.gap(this.db, pos.id).state === "flattening";
    if ((pos.status === "open" || pos.status === "pending") && (isFillBearing(update) || (intent.role === "Q" && update.status !== "OPEN") || gapF)) {
      // R3b — a square-off that ends unfilled (rejected / cancelled) is marked done at once, so
      // the next round may try again.
      return { kind: "exitfill", positionId: pos.id, intentId: intent.id };
    }
    return { kind: "ignore" };
  }

  private entryOrderIdOf(positionId: number): string | null {
    return (
      this.db.query<{ e: string | null }, [number]>("SELECT entry_order_id AS e FROM positions WHERE id = ?").get(positionId)?.e ??
      null
    );
  }

  private async applyTo(target: UpdateTarget, update: OrderUpdate): Promise<void> {
    if (target.kind === "ignore") return;
    if (target.kind === "exitfill") {
      await this.withLock(target.positionId, () => this.otherExitFill(target.positionId, target.intentId, update));
      return;
    }
    if (target.kind === "lateentry") {
      await this.withLock(target.positionId, () => this.lateEntryFill(target.positionId, update));
      return;
    }
    if (target.kind === "entry") {
      if (update.status === "REJECTED") return;
      await this.withLock(target.positionId, () =>
        this.entryFillEvent(target.positionId, update.avgPrice, update.filledQty, update.status),
      );
      return;
    }
    if (update.status !== "FILLED") {
      // R1 — a protective leg partly executed (still working, or cancelled after a part filled):
      // shrink the OTHER leg to what is still held, so it can never close more than we have.
      if ((update.status === "OPEN" || update.status === "CANCELLED") && (update.filledQty ?? 0) > 0) {
        await this.withLock(target.positionId, () =>
          this.partialExit(target.positionId, update.orderId, update.filledQty!, update.avgPrice ?? null),
        );
      }
      return;
    }
    await this.withLock(target.positionId, async () => {
      // Re-read under the lock: a concurrent delivery may already have closed it.
      const pos = positionsRepo.getById(this.db, target.positionId);
      if (!pos || pos.status !== "open" || (pos.slOrderId !== update.orderId && pos.targetOrderId !== update.orderId)) return;
      const exitFill = update.avgPrice;
      if (exitFill === undefined || !Number.isFinite(exitFill)) {
        // An unpriceable protective fill cannot yield a P&L; record loudly and bail (the
        // supervisor squares the books). Leaving it un-closed is safer than booking a wrong P&L.
        auditRepo.append(
          this.db,
          "error",
          JSON.stringify({ orderId: update.orderId, positionId: pos.id }),
          null,
          "protective_fill_no_price",
        );
        return;
      }
      await this.onProtectiveFilled(pos, update.orderId, exitFill, update.exitReason === "eod");
    });
  }

  /**
   * R1b — the idempotent entry-fill handler (call under the position lock). `filledQty` is the
   * CUMULATIVE executed quantity (absent on a FILLED = the whole order). A pending row opens with
   * what filled; an open row grows when more has filled; anything else is a no-op, so duplicate
   * and late deliveries are harmless.
   */
  private async entryFillEvent(
    positionId: number,
    avgPrice: number | undefined,
    filledQty: number | undefined,
    status: OrderUpdate["status"],
  ): Promise<void> {
    const pos = positionsRepo.getById(this.db, positionId);
    if (!pos) return;
    const filled = status === "FILLED" ? (filledQty ?? pos.entryQty) : (filledQty ?? 0);
    if (!(filled > 0)) return;
    if (pos.status === "pending") {
      let price = avgPrice !== undefined && Number.isFinite(avgPrice) && avgPrice > 0 ? avgPrice : undefined;
      // R1 review (F4) — an update without a usable price: look it up (book, then trade book)
      // before concluding the fill cannot be protected.
      if (price === undefined) price = await this.lookupEntryPrice(pos);
      if (price === undefined) {
        // I4: a filled entry we cannot price → cannot protect. Flatten it and shout, rather
        // than silently leaving a naked, unpriced position on the books.
        await this.flattenUnpriceableEntry({ ...pos, qty: filled });
        return;
      }
      await this.onEntryFilled(pos, price, filled);
      return;
    }
    if (pos.status === "open" && filled > pos.qty) {
      await this.growPosition(pos, avgPrice ?? pos.entryPrice ?? 0, filled);
    }
  }

  /** R1 review (F4) — the entry's average price from the order book, else the trade book. */
  private async lookupEntryPrice(pos: PositionRecord): Promise<number | undefined> {
    const id = this.entryOrderIdOf(pos.id);
    if (!id) return undefined;
    try {
      const o = (await this.broker.listOrders(pos.mode, { timeoutMs: 2000 })).find((x) => x.orderId === id);
      if (o?.avgPrice !== undefined && o.avgPrice > 0) return o.avgPrice;
    } catch {
      /* try the trade book */
    }
    try {
      const t = (await this.broker.listTrades?.(pos.mode, { timeoutMs: 2000 })) ?? [];
      const mine = t.filter((x) => x.orderId === id && x.price !== undefined && x.price > 0);
      if (mine.length > 0) return mine.reduce((v, x) => v + x.qty * x.price!, 0) / mine.reduce((n, x) => n + x.qty, 0);
    } catch {
      /* no price */
    }
    return undefined;
  }

  /**
   * R1 review (F2) — a fill of one of the position's exit orders that is NOT a current leg (a
   * superseded stop/target, a flatten): record it on its intent (held shrinks), mark it done when
   * terminal, and fit the current legs to what is still held. Call under the position lock.
   */
  private async otherExitFill(positionId: number, intentId: number, update: OrderUpdate): Promise<void> {
    const intent = ordersRepo.getById(this.db, intentId);
    const pos = positionsRepo.getById(this.db, positionId);
    if (!intent || !pos) return;
    const filled = update.status === "FILLED" ? (update.filledQty ?? intent.qty) : (update.filledQty ?? 0);
    if (filled > intent.filledQty) ordersRepo.recordLegFill(this.db, intent.id, filled, update.avgPrice ?? null, this.now());
    if (update.status !== "OPEN") ordersRepo.markDone(this.db, intent.id, this.now(), `exit order ${update.status.toLowerCase()}`);
    if (intent.role === "X") return; // an excess flatten is outside the position's quantity
    // R3b — our end-of-day square-off: once it has closed everything held, the row is booked 'eod'.
    if (intent.role === "Q") {
      const closed = this.closeSquaredOff(pos.id, intent.brokerOrderId ?? update.orderId);
      // v3 (review HIGH-1) — a SIGNAL close the exchange ended without closing (rejected / cancelled
      // after the ack): never naked — the stop is re-armed now, P1; and a waiting reversal wakes.
      if (!closed && update.status !== "OPEN") {
        await this.afterSignalCloseEnded(pos.id, `the close order ended ${update.status.toLowerCase()} at the exchange`);
        this.exitSettled(pos.id);
      }
      return;
    }
    // F3 review HIGH-2 — the flatten of a gapped-through stop: a stop-loss once nothing is held.
    if (intent.role === "F" && exitWatchRepo.gap(this.db, pos.id).state === "flattening") {
      if (this.closeGapFlattened(pos.id, intent.brokerOrderId ?? update.orderId)) return;
      // Round 3 — it ended unfilled (rejected / cancelled): never wait for a pass — re-arm now.
      if (update.status === "REJECTED" || update.status === "CANCELLED") {
        const out = await this.settleGapFlatten(positionsRepo.getById(this.db, pos.id)!, DEFAULT_STOP_FLATTEN_ATTEMPTS);
        if (out && out.kind === "flatten_failed") {
          auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, intentId, status: update.status, rearmed: out.rearmed, message: out.message }), "P1", "alert:P1:stop_gap_flatten_failed");
        }
      }
      return;
    }
    auditRepo.append(this.db, "error", JSON.stringify({ positionId, intentId, role: intent.role, filled }), "P1", "alert:P1:superseded_exit_filled");
    if (pos.status === "open") await this.resizeLegsToHeld(positionsRepo.getById(this.db, positionId)!, null);
  }

  /**
   * R1 review (F3) — more of an entry filled AFTER its row was flattened and closed (the cancel
   * lost the race): flatten that extra too, tagged (role X), and shout. Never ignored.
   */
  private async lateEntryFill(positionId: number, update: OrderUpdate): Promise<void> {
    const pos = positionsRepo.getById(this.db, positionId);
    if (!pos || pos.status !== "closed") return;
    const entry = ordersRepo.latestForRole(this.db, positionId, "E");
    const cumulative = update.status === "FILLED" ? (update.filledQty ?? pos.entryQty) : (update.filledQty ?? 0);
    const flattened = pos.qty + this.excessCommitted(positionId);
    const extra = cumulative - flattened;
    if (extra <= 0) return;
    let spec: OrderSpec;
    try {
      spec = withInstrument(
        this.policyOf(pos).flatten({ symbol: pos.symbol, qty: extra, product: pos.product, positionSide: pos.side, mode: pos.mode, ...(update.avgPrice ? { refPrice: update.avgPrice } : {}) }),
        pos.instrument,
      );
    } catch (e) {
      // Review MEDIUM-4 — a futures flatten with no price at all (never the entry fill): page it.
      auditRepo.append(this.db, "error", JSON.stringify({ positionId, cumulative, flattened, extra, message: errMsg(e) }), "P1", "alert:P1:late_entry_fill_unflattened");
      return;
    }
    const out = await this.placeFollowUp(pos.id, spec, "flatten.sent", false, { why: "late_entry_fill" }, undefined, { role: "X", entryFilled: cumulative });
    if (out.kind === "placed") ordersRepo.markPlaced(this.db, out.intentId, out.placed.orderId, this.now());
    auditRepo.append(
      this.db,
      "error",
      JSON.stringify({ positionId, entryIntent: entry?.ordertag ?? null, cumulative, flattened, extra, placed: out.kind === "placed" }),
      "P1",
      "alert:P1:late_entry_fill_flattened",
    );
  }

  /**
   * R1 review (GUARD) — how much an exit-side order of `role` may still add for `pos`:
   *   held − Σ unfilled flatten/square-off − (the role's own OCO slot: Σ unfilled stops for S,
   *   Σ unfilled targets for T, the larger of the two for a flatten).
   * Working = intent / unknown / placed (unknown counts — conservative). One stop and one target
   * may coexist (an OCO pair); a flatten next to a working stop may not.
   */
  /**
   * R1 re-verify addendum — Σ quantity already committed to the position's role-X excess
   * flattens: a working / unknown / not-yet-sent X counts in FULL (it will, or may, sell all of it);
   * a done X by what it executed; a failed X (definitely never at the broker) not at all.
   */
  excessCommitted(positionId: number): number {
    let n = 0;
    for (const i of ordersRepo.listForPosition(this.db, positionId)) {
      if (i.role !== "X") continue;
      if (i.state === "intent" || i.state === "unknown" || i.state === "placed") n += i.qty;
      else if (i.state === "done") n += i.filledQty;
    }
    return n;
  }

  /**
   * R1 re-verify addendum — how much a NEW role-X order may still sell: the entry's cumulative
   * executed qty − what the position itself holds (its legs protect / closed that) − ΣX committed.
   */
  excessCapacity(pos: PositionRecord, entryFilled: number): number {
    return entryFilled - pos.qty - this.excessCommitted(pos.id);
  }

  exitCapacity(pos: PositionRecord, role: OrderRole, opts: { held?: number; exclude?: number } = {}): number {
    const held = opts.held ?? this.heldQty(pos);
    let S = 0, T = 0, F = 0;
    for (const i of ordersRepo.listForPosition(this.db, pos.id)) {
      if (i.id === opts.exclude) continue;
      if (i.state !== "intent" && i.state !== "unknown" && i.state !== "placed") continue;
      const left = Math.max(0, i.qty - i.filledQty);
      if (i.role === "S") S += left;
      else if (i.role === "T") T += left;
      else if (i.role === "F" || i.role === "Q") F += left;
    }
    const slot = role === "S" ? S : role === "T" ? T : Math.max(S, T);
    return held - F - slot;
  }

  /**
   * R1b — protect an entry fill the push feed never delivered (the supervisor's R01 path, or an
   * order adopted from the book already filled). Same idempotent handler as an update.
   */
  async processEntryFill(
    positionId: number,
    avgPrice: number | undefined,
    filledQty?: number,
    status: OrderUpdate["status"] = "FILLED",
  ): Promise<void> {
    await this.withLock(positionId, () => this.entryFillEvent(positionId, avgPrice, filledQty, status));
    await this.drainUnmatched();
  }

  /**
   * Wave 2 R2 — resolves once no fill / exit handling holds a position lock (the SIGTERM drain
   * waits on this before the feeds and the DB are closed). New work started meanwhile is awaited too.
   */
  async idle(): Promise<void> {
    while (this.locks.size > 0) {
      await Promise.allSettled([...this.locks.values()]);
    }
  }

  /** R1b — run `fn` with the position's lock held (FIFO per position; released on throw). */
  private async withLock<T>(positionId: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(positionId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const chained = prev.then(() => mine);
    this.locks.set(positionId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(positionId) === chained) this.locks.delete(positionId);
    }
  }

  // ── R1b — unmatched-update buffer ─────────────────────────────────────────────────

  /** How many fills are waiting to be matched (observability / tests). */
  unmatchedCount(): number {
    return this.unmatched.length;
  }

  private bufferUnmatched(update: OrderUpdate): void {
    const max = this.opts.unmatched?.max ?? DEFAULT_UNMATCHED_MAX;
    this.unmatched.push({ update, at: this.now().getTime() });
    mark("order.update.buffered", { orderId: update.orderId, ordertag: update.ordertag ?? null });
    while (this.unmatched.length > max) {
      const dropped = this.unmatched.shift()!;
      auditRepo.append(this.db, "error", JSON.stringify(dropped.update), null, "order_update_unmatched_dropped");
    }
  }

  private purgeUnmatched(): void {
    const ttl = this.opts.unmatched?.ttlMs ?? DEFAULT_UNMATCHED_TTL_MS;
    const now = this.now().getTime();
    const keep: { update: OrderUpdate; at: number }[] = [];
    for (const e of this.unmatched) {
      if (now - e.at > ttl) {
        // The supervisor's order-book pass is the backstop for whatever this was.
        auditRepo.append(this.db, "error", JSON.stringify(e.update), null, "order_update_unmatched_expired");
      } else keep.push(e);
    }
    this.unmatched = keep;
  }

  /** Retry every buffered fill; handle (and drop) the ones that now match. Never re-entrant. */
  private async drainUnmatched(): Promise<void> {
    if (this.draining || this.unmatched.length === 0) return;
    this.draining = true;
    try {
      this.purgeUnmatched();
      for (const e of [...this.unmatched]) {
        const target = this.route(e.update);
        if (target === null) continue;
        try {
          await this.applyTo(target, e.update);
        } catch (err) {
          if (err instanceof SimulatedCrash) throw err;
          // R1 review 2 (L1) — kept for the next drain (and the supervisor), loudly.
          auditRepo.append(this.db, "error", JSON.stringify({ update: e.update, message: errMsg(err) }), null, `order_update_drain_failed: ${errMsg(err)}`);
          continue;
        }
        this.unmatched = this.unmatched.filter((x) => x !== e);
      }
    } finally {
      this.draining = false;
    }
  }

  /** R1b — the test-only crash hook (no-op in production). */
  private fault(point: string): void {
    this.opts.fault?.(point);
  }

  /**
   * Entry fill: place protective orders, then atomically open the position + bump day state.
   *
   * Order is deliberate (C1): place the MANDATORY stop-loss FIRST. Only once a position is
   * protected (or flattened) do we commit anything. The DB mutations (promote + day_state)
   * run in one transaction (C2).
   */
  private async onEntryFilled(original: PositionRecord, fillPrice: number, filledQty: number = original.qty): Promise<void> {
    // R1b — protect exactly what FILLED (a partial fill opens with its filled part and grows).
    const pos: PositionRecord = { ...original, qty: filledQty };
    // Derive protective levels from the PERSISTED pcts (restart-safe). A pending row always
    // has them (insertPending writes them); a null means a corrupt row → flatten + shout.
    if (pos.slPct === null || pos.targetPct === null) {
      auditRepo.append(
        this.db,
        "error",
        JSON.stringify({ positionId: pos.id, symbol: pos.symbol }),
        null,
        "pending_missing_pcts",
      );
      await this.flatten(pos, fillPrice, "pending_missing_pcts");
      return;
    }

    // LONG: stop below / target above the fill. SHORT: stop above / target below (side.ts).
    // F4 (L3) — a points-mode row derives its levels from its persisted exit spec + the snapshot tick.
    let levels: { slLevel: number; targetLevel: number };
    try {
      levels = this.levelsOf(pos, fillPrice);
    } catch (e) {
      auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, symbol: pos.symbol, fillPrice, message: errMsg(e) }), null, "exit_levels_invalid");
      await this.flatten(pos, fillPrice, "exit_levels_invalid");
      return;
    }
    const { slLevel, targetLevel } = levels;
    // Route every protective order by the POSITION's persisted mode — never a fresh lookup — so
    // a global_paper_mode flip between entry and fill cannot move a live position's protection
    // to paper (leaving it naked at the broker) or a paper position's protection to live.
    const leg = {
      symbol: pos.symbol,
      qty: pos.qty,
      product: pos.product,
      positionSide: pos.side,
      mode: pos.mode,
    };

    // 1. Mandatory stop-loss FIRST. If it fails, we must NOT leave a naked position → flatten.
    // R1a — an ambiguous stop is looked up by tag; proven absent → re-placed once. If the broker
    // shows EVIDENCE that our quantity is already gone (the stop may have executed), we neither
    // flatten (that would open a reverse position) nor re-place: the row is held `pending`.
    let sl: { orderId: OrderId; price: number; intentId: number } | null = null;
    let held: string | null = null;
    /** R1a review C1 — the stop was found already EXECUTED: open, then book the stop exit. */
    let slExecuted: number | null = null;
    let heldReason: string | null = null;
    try {
      // The spec is built INSIDE the try (a policy throw must still take the flatten path);
      // mark() never throws, so the sent-mark cannot trip it.
      const slSpec = withInstrument(this.policyOf(pos).stop({ ...leg, level: slLevel }), pos.instrument);
      // R1b — adopt-first: a stop this position already placed (before a crash) is reused.
      const out = await this.adoptOrPlace(pos, slSpec, "protect.sl.sent");
      if (out.kind === "unresolved") {
        // R1 review 2 (H3) — not proven either way: HOLD, never flatten blind (a live stop plus a
        // flatten can open a reverse position). The supervisor re-examines the pending row.
        held = errMsg(out.error);
        heldReason = out.reason;
      } else if (out.kind !== "placed") throw out.error;
      else {
        sl = { orderId: out.placed.orderId, price: heldStopPrice(out.placed, slLevel), intentId: out.intentId };
        if (out.executed) slExecuted = out.executed.avgPrice;
      }
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e;
      mark("protect.sl.error", { message: errMsg(e) });
      auditRepo.append(
        this.db,
        "error",
        JSON.stringify({ positionId: pos.id, symbol: pos.symbol, qty: pos.qty, fillPrice }),
        null,
        `stop_loss_place_failed: ${errMsg(e)}`,
      );
      // R1 review 2 (H3) — a stop whose outcome stayed unknown may be LIVE: cancel it BEFORE the exit.
      await this.sweepUnknownLegs(pos, ["S"], null);
      await this.flatten(pos, fillPrice, "stop_loss_place_failed");
      return;
    }
    if (sl === null) {
      // R1a review H4 — the stop is held because the broker shows our quantity gone (re-checked).
      // Loud: the supervisor re-examines this pending row on its next pass.
      mark("protect.sl.held", { positionId: pos.id, message: held ?? "no stop" });
      // Once per stop intent per day (the supervisor re-examines the row every pass).
      const sIntent = ordersRepo.latestForRole(this.db, pos.id, "S");
      const seenKey = `seen:stop_hold:${sIntent?.ordertag ?? pos.id}:${this.today()}`;
      if (!this.db.query<{ id: number }, [string]>("SELECT id FROM audit_log WHERE reason = ? LIMIT 1").get(seenKey)) {
        auditRepo.append(this.db, "decision", null, "SEEN", seenKey);
        auditRepo.append(
          this.db,
          "error",
          JSON.stringify({ positionId: pos.id, symbol: pos.symbol, qty: pos.qty, reason: held }),
          "P1",
          heldReason === "evidence" ? "alert:P1:stop_evidence_hold" : "alert:P1:stop_unresolved_hold",
        );
      }
      return;
    }
    // Outside the try: nothing but a failed placeStopLoss may take the flatten path.
    mark("protect.sl.ack", { orderId: sl.orderId, price: sl.price, positionSide: pos.side });
    this.fault("fill.after_sl_ack");

    // 2. Target. If it fails, the position is STILL protected by its SL → keep it open and
    //    shout (do not flatten). We persist with the target order id/price absent.
    let target: { orderId: OrderId; price: number; intentId: number } | null = null;
    let targetExecuted: number | null = null;
    // v3 — a no-target row places its stop only (profit is taken by the EXIT alert).
    if (slExecuted === null && pos.noTarget !== true) try {
      const targetSpec = withInstrument(this.policyOf(pos).target({ ...leg, level: targetLevel }), pos.instrument);
      const out = await this.adoptOrPlace(pos, targetSpec, "protect.target.sent");
      if (out.kind !== "placed") throw out.error;
      target = { orderId: out.placed.orderId, price: heldTargetPrice(out.placed, targetLevel), intentId: out.intentId };
      if (out.executed) targetExecuted = out.executed.avgPrice;
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e;
      mark("protect.target.error", { message: errMsg(e) });
      auditRepo.append(
        this.db,
        "error",
        JSON.stringify({ positionId: pos.id, symbol: pos.symbol, slOrderId: sl.orderId }),
        null,
        `target_place_failed: ${errMsg(e)}`,
      );
      // target stays null → open WITH sl, no target.
    }
    // Outside the try: a tracing problem must not be mistaken for a failed target.
    if (target) mark("protect.target.ack", { orderId: target.orderId, price: target.price, positionSide: pos.side });
    this.fault("fill.after_target_ack");

    // 3. Atomic DB commit (C2): promote pending → open + bump deployedCapital/tradesCount.
    const openedAt = this.now();
    const today = this.today();
    const slPrice = sl.price;
    const slOrderId = sl.orderId;
    const targetPrice = target?.price ?? null;
    const targetOrderId = target?.orderId ?? null;
    const qty = pos.qty;
    const positionId = pos.id;

    const mode = pos.mode;
    const slIntentId = sl.intentId;
    const targetIntentId = target?.intentId ?? null;
    this.db.transaction(() => {
      // R1a — the protective intents' acks are recorded in the same commit as the open.
      ordersRepo.markPlaced(this.db, slIntentId, slOrderId, openedAt);
      if (targetIntentId !== null && targetOrderId !== null) {
        ordersRepo.markPlaced(this.db, targetIntentId, targetOrderId, openedAt);
      }
      positionsRepo.promoteToOpen(this.db, positionId, {
        qty,
        entryPrice: fillPrice,
        slPrice,
        targetPrice,
        slOrderId,
        targetOrderId,
        openedAt,
      });
      const day = dayStateRepo.ensureToday(this.db, today);
      // J.2 — write to the lane that matches this position's mode. Paper fills never
      // touch live counters and vice versa, so a paper-only halt cannot stall live and
      // paper capital cannot eat into live's deployed budget.
      if (mode === "paper") {
        dayStateRepo.update(this.db, today, {
          paperDeployedCapital: day.paperDeployedCapital + this.notional(pos, qty * fillPrice),
          paperTradesCount: day.paperTradesCount + 1,
        });
      } else {
        dayStateRepo.update(this.db, today, {
          deployedCapital: day.deployedCapital + this.notional(pos, qty * fillPrice),
          tradesCount: day.tradesCount + 1,
        });
      }
    })();
    mark("position.opened", { positionId, side: pos.side, mode, entryPrice: fillPrice, slOrderId, targetOrderId });
    // R1a review C1 — a leg found already executed is an EXIT that happened: book it now (the
    // OCO sibling is cancelled, a stop writes the lockout). Never left open with a stray sibling.
    const executed =
      slExecuted !== null ? { id: slOrderId, px: slExecuted } : targetExecuted !== null && targetOrderId !== null ? { id: targetOrderId, px: targetExecuted } : null;
    if (executed) {
      const opened = positionsRepo.getById(this.db, positionId);
      if (opened && opened.status === "open") await this.onProtectiveFilled(opened, executed.id, executed.px);
    }
  }

  // ── R1b — the PositionSupervisor's levers (each serialised on the position lock) ─────────

  /** Adopt an entry order the supervisor found by tag (a crash lost its REST response). */
  adoptEntryOrder(positionId: number, intentId: number, orderId: OrderId): void {
    this.adoptEntry(positionId, intentId, orderId);
  }

  /** The entry is proven never to have reached the broker: intent + position 'failed', audited. */
  failEntry(positionId: number, intentId: number, why: string): void {
    const at = this.now();
    this.db.transaction(() => {
      ordersRepo.markFailed(this.db, intentId, why, at, "absent");
      positionsRepo.markEntryFailed(this.db, positionId, at);
    })();
    auditRepo.append(this.db, "error", JSON.stringify({ positionId, intentId, why }), null, "entry_unknown_absent");
  }

  /** R1 — a protective leg partly executed while nobody was listening: shrink the other leg. */
  async recordPartialExit(positionId: number, orderId: OrderId, filled: number, avgPrice: number | null): Promise<void> {
    await this.withLock(positionId, () => this.partialExit(positionId, orderId, filled, avgPrice));
  }

  /** A protective leg filled while nobody was listening (R06): book it exactly as a live fill. */
  async bookProtectiveFill(positionId: number, orderId: OrderId, avgPrice: number): Promise<boolean> {
    return this.withLock(positionId, async () => {
      const pos = positionsRepo.getById(this.db, positionId);
      if (!pos || pos.status !== "open" || (pos.slOrderId !== orderId && pos.targetOrderId !== orderId)) return false;
      await this.onProtectiveFilled(pos, orderId, avgPrice);
      return true;
    });
  }

  /**
   * Re-arm a missing stop and/or target on an OPEN position the broker still holds — adopting a
   * tagged working order of this position first. A stop that cannot be re-armed → flatten (never
   * naked); a target that cannot → audit only. Returns how many legs are now (re)armed.
   */
  async rearm(
    positionId: number,
    legs: { stop: boolean; target: boolean },
    /**
     * `snapshotAt` — when the caller's view (`book`) was read. v3: a leg the row got SINCE then (the
     * order manager re-arms a failed signal close itself, under the lock) is already re-armed: the
     * caller's stale "missing" verdict must not stack a second one (the guard would refuse it, P1).
     */
    opts: { book?: readonly BrokerOrder[]; snapshotAt?: Date } = {},
  ): Promise<{ rearmed: number; flattened: boolean; held: string | null }> {
    return this.withLock(positionId, async () => {
      const pos = positionsRepo.getById(this.db, positionId);
      // A close (role Q: the square-off, or a v3 EXIT / reversal) or a gap flatten that went IN FLIGHT
      // since the caller decided owns this row's protection now: a stop or target next to it would only
      // be refused by the exit-capacity guard (P1 noise). The caller's verdict predates the lock — the
      // supervisor can judge a row naked in the gap between a round's proven stop cancel and its exit
      // order. If that exit later fails, its failure path re-arms (or the next pass sees it naked).
      if (this.squareOffInFlight(positionId) || this.gapFlattenInFlight(positionId)) return { rearmed: 0, flattened: false, held: null };
      const since = (id: string | null | undefined): boolean => {
        if (!id || !opts.snapshotAt) return false;
        const i = ordersRepo.getByBrokerOrderId(this.db, id);
        return !!i && (i.state === "placed" || i.state === "intent" || i.state === "unknown") && Date.parse(i.createdAt) > opts.snapshotAt.getTime();
      };
      const wanted = { stop: legs.stop && !since(pos?.slOrderId), target: legs.target && !since(pos?.targetOrderId) };
      if (!wanted.stop && !wanted.target) return { rearmed: 0, flattened: false, held: null };
      return this.rearmUnlocked(pos, wanted, opts);
    });
  }

  /** `rearm` without taking the position lock (the caller holds it). */
  private async rearmUnlocked(
    pos: PositionRecord | null | undefined,
    legs: { stop: boolean; target: boolean },
    opts: { book?: readonly BrokerOrder[] } = {},
  ): Promise<{ rearmed: number; flattened: boolean; held: string | null }> {
    {
      const res = { rearmed: 0, flattened: false, held: null as string | null };
      if (!pos || pos.status !== "open" || pos.entryPrice === null) return res;
      // R1 review 2 (C2) — size every new leg from what is still HELD after partial exits.
      const held = this.heldQty(pos);
      if (held <= 0) return res;
      const leg = { symbol: pos.symbol, qty: held, product: pos.product, positionSide: pos.side, mode: pos.mode };
      let levels: { slLevel: number; targetLevel: number } | null = null;
      try {
        levels = pos.slPct !== null && pos.targetPct !== null ? this.levelsOf(pos, pos.entryPrice) : null;
      } catch {
        levels = null;
      }
      if (legs.stop) {
        const level = pos.slPrice ?? levels?.slLevel;
        let out: FollowUpOutcome;
        try {
          if (level === undefined) throw new Error("no stop level");
          out = await this.adoptOrPlace(pos, withInstrument(this.policyOf(pos).stop({ ...leg, level }), pos.instrument), "protect.sl.sent", opts.book);
        } catch (e) {
          if (e instanceof SimulatedCrash) throw e;
          out = { kind: "failed", error: e };
        }
        if (out.kind === "placed" && !out.executed) {
          const price = heldStopPrice(out.placed, level!);
          const intentId = out.intentId;
          const orderId = out.placed.orderId;
          this.db.transaction(() => {
            ordersRepo.markPlaced(this.db, intentId, orderId, this.now());
            positionsRepo.setLegs(this.db, pos.id, { slOrderId: orderId, slPrice: price });
          })();
          mark("protect.sl.rearmed", { positionId: pos.id, orderId });
          res.rearmed += 1;
        } else if (out.kind === "placed" && out.executed) {
          // The stop we find already executed: book that exit (lockout, sibling cancelled).
          positionsRepo.setLegs(this.db, pos.id, { slOrderId: out.placed.orderId });
          const now = positionsRepo.getById(this.db, pos.id)!;
          await this.onProtectiveFilled(now, out.placed.orderId, out.executed.avgPrice);
          return res;
        } else if (out.kind === "unresolved") {
          // R1 review 2 (H3) — not proven either way: HOLD (P1), never flatten blind — a live
          // stop plus a flatten could open a reverse position.
          res.held = errMsg(out.error);
          return res;
        } else if (out.kind === "failed") {
          auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id }), null, `rearm_stop_failed: ${errMsg(out.error)}`);
          await this.flattenOpenPosition(pos, "rearm_failed");
          res.flattened = true;
          return res;
        }
      }
      if (legs.target && pos.noTarget !== true) {
        const level = pos.targetPrice ?? levels?.targetLevel;
        try {
          if (level === undefined) throw new Error("no target level");
          const out = await this.adoptOrPlace(pos, withInstrument(this.policyOf(pos).target({ ...leg, level }), pos.instrument), "protect.target.sent", opts.book);
          if (out.kind !== "placed") throw out.error;
          const price = heldTargetPrice(out.placed, level);
          const intentId = out.intentId;
          const orderId = out.placed.orderId;
          this.db.transaction(() => {
            ordersRepo.markPlaced(this.db, intentId, orderId, this.now());
            positionsRepo.setLegs(this.db, pos.id, { targetOrderId: orderId, targetPrice: price });
          })();
          res.rearmed += 1;
        } catch (e) {
          if (e instanceof SimulatedCrash) throw e;
          auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id }), null, `rearm_target_failed: ${errMsg(e)}`);
        }
      }
      return res;
    }
  }

  /**
   * R1 review 2 (H1) — shrink any WORKING leg that could close more than is held (an oversized
   * stop left by a failed partial-exit resize, say). `book` is the pass's order-book snapshot.
   * A resize that fails keeps the leg (P1) — never two stops, never a blind cancel.
   */
  async fitLegs(positionId: number, book: readonly BrokerOrder[]): Promise<number> {
    return this.withLock(positionId, async () => {
      const pos = positionsRepo.getById(this.db, positionId);
      if (!pos || pos.status !== "open") return 0;
      const held = this.heldQty(pos);
      let fitted = 0;
      for (const [role, id] of [["S", pos.slOrderId], ["T", pos.targetOrderId]] as const) {
        if (!id) continue;
        const o = book.find((x) => x.orderId === id);
        if (!o || o.status !== "open") continue;
        const left = o.qty - (o.filledQty ?? 0);
        if (left <= held) continue;
        const level = role === "S" ? pos.slPrice : pos.targetPrice;
        if (level === null) continue;
        // The broker's order qty includes what this leg already executed.
        const newQty = held + (o.filledQty ?? 0);
        const base = { symbol: pos.symbol, qty: newQty, product: pos.product, positionSide: pos.side, mode: pos.mode };
        const spec = withInstrument(role === "S" ? this.policyOf(pos).stop({ ...base, level }) : this.policyOf(pos).target({ ...base, level }), pos.instrument);
        try {
          if (!this.broker.modifyOrder) throw new Error("broker cannot modify orders");
          await this.broker.modifyOrder(id, spec);
          const intent = ordersRepo.getByBrokerOrderId(this.db, id);
          if (intent) ordersRepo.setQty(this.db, intent.id, newQty, this.now());
          fitted += 1;
        } catch (e) {
          if (e instanceof SimulatedCrash) throw e;
          auditRepo.append(this.db, "error", JSON.stringify({ positionId, orderId: id, left, held, message: errMsg(e) }), "P1", "alert:P1:leg_oversized");
        }
      }
      return fitted;
    });
  }

  /**
   * The broker no longer holds an OPEN position (a manual / RMS exit). Cancel its still-working
   * DB legs (read under the lock — never a stale snapshot's list), close the row, release its
   * capital and book the P&L (the remainder at `price` plus any executed partial exits).
   */
  async bookExternalExit(
    positionId: number,
    exit: { price: number | null; reason: "manual" | "eod"; cancelLegs?: boolean },
  ): Promise<boolean> {
    return this.withLock(positionId, async () => {
      const pos = positionsRepo.getById(this.db, positionId);
      if (!pos || pos.status !== "open") return false;
      for (const id of exit.cancelLegs === false ? [] : [pos.slOrderId, pos.targetOrderId]) {
        if (!id) continue;
        try {
          await this.broker.cancelOrder(id, { variety: id === pos.slOrderId ? "STOPLOSS" : "NORMAL" });
        } catch (e) {
          mark("oco.cancel.error", { orderId: id, message: errMsg(e) });
        }
      }
      this.closeOpenRow(pos, exit.reason, this.exitPnl(pos, exit.price), null);
      return true;
    });
  }

  /** R1 review 2 (C2) — what a position still holds: the filled entry minus executed exit legs. */
  heldQty(pos: PositionRecord): number {
    return pos.qty - ordersRepo.exitedQty(this.db, pos.id);
  }

  /**
   * P&L of a position closed with its remainder exited at `remainderPrice` (null = unknown →
   * null, unless nothing remains): the remainder plus every executed partial exit.
   */
  exitPnl(pos: PositionRecord, remainderPrice: number | null): number | null {
    if (pos.entryPrice === null) return null;
    const held = this.heldQty(pos);
    if (held > 0 && remainderPrice === null) return null;
    // MCX M1 — × the contract's point value (absent = 1: EQ / NFO unchanged). FAIL-SAFE: unknown (an
    // MCX row without its pair) → the P&L is unknown (null), never computed with a guessed 1.
    const pv = pointValueOf(pos.instrument);
    if (pv === null) {
      this.notePointValueMissing(pos, "exit P&L");
      return null;
    }
    const legs = ordersRepo.exitFills(this.db, pos.id).reduce((v, f) => v + realizedPnl(pos.side, pos.entryPrice!, f.avgPrice, f.qty, pv), 0);
    return (held > 0 ? realizedPnl(pos.side, pos.entryPrice, remainderPrice!, held, pv) : 0) + legs;
  }

  /**
   * R1 re-verify N2 — cancel an OPEN row's legs (flat at the broker but uncorroborated for too
   * long). Proven-cancelled legs are marked done and their pointers cleared, so the next pass either
   * closes the row (still flat, nothing working) or re-arms it (the broker does hold it).
   */
  async cancelLegs(positionId: number): Promise<void> {
    await this.withLock(positionId, async () => {
      const pos = positionsRepo.getById(this.db, positionId);
      if (!pos || pos.status !== "open") return;
      for (const [id, kind] of [[pos.slOrderId, "stop"], [pos.targetOrderId, "target"]] as const) {
        if (!id) continue;
        const gone = await this.cancelProven(id, kind === "stop" ? "STOPLOSS" : "NORMAL", pos.mode);
        if (!gone.proven) continue;
        const intent = ordersRepo.getByBrokerOrderId(this.db, id);
        if (intent) {
          if (gone.filledQty !== undefined && gone.filledQty > intent.filledQty) {
            ordersRepo.recordLegFill(this.db, intent.id, gone.filledQty, gone.avgPrice ?? null, this.now());
          }
          ordersRepo.markDone(this.db, intent.id, this.now(), "cancelled: flat at the broker");
        }
        positionsRepo.clearLeg(this.db, pos.id, kind);
      }
    });
  }

  /**
   * R1 re-verify N1(b) — the naked deadline: a held position has had NO working stop for too
   * long. An unknown stop that matches a working order by shape is ADOPTED (it was protected after
   * all); unknown legs with no shape match in `book` are proven absent (the broker still holds the
   * qty, so they did not execute); then the position is flattened through the guard. P1.
   */
  async deadlineFlatten(positionId: number, filled: number, book: readonly BrokerOrder[]): Promise<void> {
    await this.withLock(positionId, async () => {
      const pos = positionsRepo.getById(this.db, positionId);
      if (!pos || (pos.status !== "open" && pos.status !== "pending")) return;
      for (const i of ordersRepo.listForPosition(this.db, pos.id).filter((x) => (x.role === "S" || x.role === "T") && x.state === "unknown")) {
        const m = this.resolver.shapeMatches(i, book).filter((o) => o.status === "open");
        if (m.length === 1 && i.role === "S" && pos.status === "open") {
          ordersRepo.markPlaced(this.db, i.id, m[0]!.orderId, this.now(), "shape");
          positionsRepo.setLegs(this.db, pos.id, { slOrderId: m[0]!.orderId });
          auditRepo.append(this.db, "error", JSON.stringify({ positionId, ordertag: i.ordertag, orderId: m[0]!.orderId }), "P1", "alert:P1:naked_deadline_stop_adopted");
          return;
        }
        // R1 final nit — never "absent" on ONE snapshot: every read of the protective schedule must
        // show no order of its shape (else it stays unknown and the guard keeps counting it).
        if (this.resolver.shapeMatches(i, book).length === 0 && (await this.resolver.shapeAbsentOverSchedule(i))) {
          ordersRepo.markFailed(this.db, i.id, "absent by shape at the naked deadline (full read schedule)", this.now(), "absent");
        }
      }
      auditRepo.append(this.db, "error", JSON.stringify({ positionId, filled, status: pos.status }), "P1", "alert:P1:naked_deadline_flatten");
      if (pos.status === "open") {
        await this.flattenOpenPosition(pos, "naked_deadline");
        return;
      }
      const price = (await this.lookupEntryPrice(pos)) ?? 0;
      await this.flatten({ ...pos, qty: filled }, price, "naked_deadline");
    });
  }

  /**
   * R1 final (G1b) — the supervisor closed `positionId` 'manual' (flat at the broker) but the
   * broker shows its quantity held again: re-open the row (the close's day-state money math is
   * reversed), keep any leg still working in `book`, and re-arm the rest through the guard.
   */
  async reopenHeld(
    positionId: number,
    book: readonly BrokerOrder[],
    /** When `book` was read: a leg whose intent was finished AFTER it (e.g. cancelled) is not working. */
    snapshotAt?: Date,
  ): Promise<{ reopened: boolean; rearmed: number; held: string | null; flattened: boolean }> {
    const res = { reopened: false, rearmed: 0, held: null as string | null, flattened: false };
    const legs = await this.withLock(positionId, async () => {
      const pos = positionsRepo.getById(this.db, positionId);
      if (!pos || pos.status !== "closed") return null;
      const row = this.db
        .query<{ p: number | null; d: number | null }, [number]>("SELECT pnl AS p, close_deployed_delta AS d FROM positions WHERE id = ?")
        .get(positionId);
      const pnl = row?.p ?? null;
      // Reverse exactly what the close subtracted (it clamps at 0); a legacy close: the cost.
      const cost = row?.d ?? this.notional(pos, (pos.entryPrice ?? 0) * pos.qty);
      const today = this.today();
      const at = this.now();
      let ok = false;
      // R1 last pass (1a) — working = open in the snapshot AND (re-read now, under the lock) not
      // finished since the snapshot was taken.
      const working = (id: OrderId | null): boolean => {
        if (!id || !book.some((o) => o.orderId === id && o.status === "open")) return false;
        const it = ordersRepo.getByBrokerOrderId(this.db, id);
        if (it && (it.state === "done" || it.state === "failed") && snapshotAt && Date.parse(it.updatedAt) > snapshotAt.getTime()) return false;
        return true;
      };
      this.db.transaction(() => {
        ok = positionsRepo.reopen(this.db, positionId);
        if (!ok) return;
        for (const id of [pos.slOrderId, pos.targetOrderId]) {
          if (!working(id)) continue;
          const intent = ordersRepo.getByBrokerOrderId(this.db, id!);
          if (intent) ordersRepo.revive(this.db, intent.id, at);
        }
        const day = dayStateRepo.ensureToday(this.db, today);
        if (pos.mode === "paper") {
          dayStateRepo.update(this.db, today, { paperDeployedCapital: day.paperDeployedCapital + cost, paperRealizedPnl: day.paperRealizedPnl - (pnl ?? 0) });
        } else {
          dayStateRepo.update(this.db, today, { deployedCapital: day.deployedCapital + cost, realizedPnl: day.realizedPnl - (pnl ?? 0) });
        }
      })();
      if (!ok) return null;
      mark("position.reopened", { positionId, pnlReversed: pnl });
      return { stop: !working(pos.slOrderId), target: !working(pos.targetOrderId) };
    });
    if (!legs) return res;
    res.reopened = true;
    if (legs.stop || legs.target) {
      const r = await this.rearm(positionId, legs, { book });
      res.rearmed = r.rearmed;
      res.held = r.held;
      res.flattened = r.flattened;
    }
    return res;
  }

  /** Flatten a position nobody owns (orphan policy "flatten"): a tagged exit on an 'orphan' row. */
  // ── Wave 2 R3b — the end-of-day square-off (SquareOffWatchdog drives it) ─────────────

  /**
   * One square-off round for an OPEN MIS position, under its lock. Earlier square-off orders are
   * settled first (a working one → nothing new; one that filled while nobody listened is booked).
   * Otherwise, write-ahead `eod_state='squaring'` (so the supervisor does not re-arm the legs we
   * are about to cancel), sweep unknown legs, cancel the target, then the stop — each PROVEN gone
   * (a leg that executed meanwhile is booked as that exit, with its lockout) — and send ONE
   * policy `flatten` for the HELD quantity as role Q, through sendFollowUp: the exit-capacity guard
   * applies, so nothing can ever sell more than is held. Bounded: after `maxAttempts` rounds the
   * stop is re-armed and the caller pages P1.
   *
   * Trading rules v3 — `signal` reuses this exact round to close a position on an EXIT alert
   * ('signal_exit') or for the close half of a reversal ('reversal'): any product (a CNC long too),
   * no EOD attempt bookkeeping, and its fill books exit_reason = the signal (no lockout). Everything
   * else — the readable book, earlier closes settled first, cancels PROVEN before ONE flatten of the
   * held qty, the guard, the stop re-armed on a failed round — is the square-off's.
   */
  async squareOffPosition(
    positionId: number,
    opts: { maxAttempts: number; /** L-1 — epoch ms: no session wait past it. */ deadlineAt?: number; /** v3 — the close's purpose. */ signal?: "signal_exit" | "reversal" },
  ): Promise<SquareOffOutcome> {
    return this.withLock(positionId, async () => {
      let pos = positionsRepo.getById(this.db, positionId);
      if (!pos || pos.status !== "open") return { kind: "closed" };
      const signal = opts.signal;
      if (signal === undefined && pos.product !== "MIS") return { kind: "skipped", why: `product ${pos.product}` };
      const eod = positionsRepo.getEod(this.db, positionId);
      if (signal === undefined && eod.state === "gave_up") return { kind: "skipped", why: "gave_up" };

      // 0. R3b nit N2 — one readable order book at the START of the round, or no round at all: an
      //    outage mid-way could otherwise cancel legs we can no longer confirm.
      try {
        await this.broker.listOrders(pos.mode, { timeoutMs: 2000 });
      } catch {
        return { kind: "book_unreadable" };
      }

      // 1. Earlier square-off orders of this row (another process, an earlier round).
      const earlier = await this.settleSquareOffs(pos);
      if (earlier === "closed") return { kind: "closed" };
      if (earlier === "working") return { kind: "working" };
      if (earlier === "unresolved") return { kind: "unresolved", reason: "an earlier square-off is unresolved" };

      // 2. Bounded rounds (the EOD square-off's; a v3 signal close is one round per alert).
      if (signal === undefined && eod.attempts >= opts.maxAttempts) {
        positionsRepo.setEodState(this.db, positionId, "gave_up");
        const fresh = positionsRepo.getById(this.db, positionId)!;
        let rearmed = 0;
        if (fresh.status === "open" && this.heldQty(fresh) > 0) {
          // Never leave it naked: re-arm the stop (and target) the round cancelled, through the guard.
          rearmed = (await this.rearmUnlocked(fresh, { stop: !fresh.slOrderId, target: !fresh.targetOrderId })).rearmed;
        }
        return { kind: "gave_up", rearmed };
      }

      // 2b. Review MEDIUM-4 — the exit must be PRICEABLE before any leg is cancelled: a futures
      //     flatten is never priced off the entry fill, so with no live / last price at all this round
      //     sends nothing and keeps the stop (P1; the next round tries again).
      try {
        this.policyOf(pos).flatten({ symbol: pos.symbol, qty: this.heldQty(pos), product: pos.product, positionSide: pos.side, mode: pos.mode });
      } catch (e) {
        auditRepo.append(this.db, "error", JSON.stringify({ positionId, message: errMsg(e) }), "P1", "alert:P1:squareoff_unpriced");
        return { kind: "failed", message: `square-off not priceable: ${errMsg(e)}` };
      }

      // 2c. v3 (review L4) — a SIGNAL close first checks the broker still holds the position, BEFORE any
      //     leg is touched: the trader may have closed it by hand in the Angel app, and an exit would
      //     then open a reverse position. A readable book that shows it gone (positions, plus holdings
      //     for a carried CNC long) → nothing sent, the legs left as they are, P1; the supervisor's
      //     two-pass corroborated-flat rule settles the row. An unreadable read (or Angel's data:null)
      //     is UNKNOWN, never flat: the normal close runs.
      if (signal !== undefined && (await this.brokerHolds(pos)) === "not_held") {
        auditRepo.append(this.db, "error", JSON.stringify({ positionId, symbol: pos.symbol, side: pos.side, product: pos.product, qty: this.heldQty(pos), signal }), "P1", "alert:P1:exit_broker_flat");
        return { kind: "broker_flat" };
      }

      // 3. Write-ahead: from here the row is being squared off (v3: and for what purpose).
      positionsRepo.setSquaring(this.db, positionId, { bumpAttempts: signal === undefined, exitSignal: signal ?? null });

      // 3b. R3b fix — never go into Angel's cut-off with a working MIS entry: an entry remainder
      //     still working on this OPEN row is cancelled (proven) first; whatever it filled
      //     meanwhile grows the row (and its legs), and is squared off below with the rest.
      if (pos.qty < pos.entryQty) {
        const entryId = this.entryOrderIdOf(pos.id);
        const o = entryId ? await this.readOrder(pos.mode, entryId) : undefined;
        if (entryId && (!o || o.status === "open")) {
          const gone = await this.cancelProven(entryId, "NORMAL", pos.mode);
          if (!gone.proven) return { kind: "cancel_unproven", orderId: entryId, leg: "entry", ...(gone.ackedUnconfirmed ? { possiblyGone: true } : {}) };
          this.markEntryDone(pos.id, "cancelled for the end-of-day square-off");
          auditRepo.append(this.db, "order", JSON.stringify({ positionId, entryOrderId: entryId, filled: gone.filledQty ?? null }), "CANCEL", "squareoff_entry_cancelled");
          if (gone.filledQty !== undefined && gone.filledQty > pos.qty) await this.entryFillEvent(pos.id, gone.avgPrice, gone.filledQty, "CANCELLED");
          pos = positionsRepo.getById(this.db, positionId)!;
          if (pos.status !== "open") return { kind: "closed" };
        }
      }

      // 4. Unknown legs may be live: find and cancel them first (R1's rules), then any other
      //    working stop / target of ours that is not a current leg.
      await this.sweepUnknownLegs(pos, ["S", "T"], null);
      for (const i of ordersRepo.listForPosition(this.db, pos.id)) {
        if ((i.role !== "S" && i.role !== "T") || i.state !== "placed" || !i.brokerOrderId) continue;
        if (i.brokerOrderId === pos.slOrderId || i.brokerOrderId === pos.targetOrderId) continue;
        const gone = await this.cancelProven(i.brokerOrderId, i.role === "S" ? "STOPLOSS" : "NORMAL", pos.mode);
        if (gone.filledQty !== undefined && gone.filledQty > i.filledQty) ordersRepo.recordLegFill(this.db, i.id, gone.filledQty, gone.avgPrice ?? null, this.now());
        if (!gone.proven) return { kind: "cancel_unproven", orderId: i.brokerOrderId, leg: "leg", ...(gone.ackedUnconfirmed ? { possiblyGone: true } : {}) };
        ordersRepo.markDone(this.db, i.id, this.now(), "cancelled for the end-of-day square-off (non-current leg)");
      }

      // 5. The target, then the stop (the stop protects to the last moment).
      for (const kind of ["target", "stop"] as const) {
        pos = positionsRepo.getById(this.db, positionId)!;
        if (pos.status !== "open") return { kind: "closed" };
        const legId = kind === "stop" ? pos.slOrderId : pos.targetOrderId;
        if (!legId) continue;
        const intent = ordersRepo.getByBrokerOrderId(this.db, legId);
        const gone = await this.cancelProven(legId, kind === "stop" ? "STOPLOSS" : "NORMAL", pos.mode);
        const legQty = intent?.qty ?? this.heldQty(pos);
        if (gone.filledQty !== undefined && gone.filledQty >= legQty && gone.avgPrice !== undefined) {
          // It EXECUTED before the cancel landed: book that exit exactly as its fill would (a stop
          // keeps its lockout). Nothing else is sent.
          if (intent && gone.filledQty > intent.filledQty) ordersRepo.recordLegFill(this.db, intent.id, gone.filledQty, gone.avgPrice, this.now());
          await this.onProtectiveFilled(pos, legId, gone.avgPrice);
          positionsRepo.setEodState(this.db, positionId, "done");
          return { kind: "leg_filled", exitReason: kind === "stop" ? "stop_loss" : "target" };
        }
        if (intent && gone.filledQty !== undefined && gone.filledQty > intent.filledQty) {
          ordersRepo.recordLegFill(this.db, intent.id, gone.filledQty, gone.avgPrice ?? null, this.now());
        }
        // R3b nit N2 — acked but unconfirmable: the leg may already be gone. It stays counted (no
        // second exit); the next READABLE pass re-checks it first (the supervisor re-arms a stop it
        // finds terminal; the next round carries on with the exit).
        if (!gone.proven) return { kind: "cancel_unproven", orderId: legId, leg: kind, ...(gone.ackedUnconfirmed ? { possiblyGone: true } : {}) };
        if (intent) ordersRepo.markDone(this.db, intent.id, this.now(), "cancelled for the end-of-day square-off");
        positionsRepo.clearLeg(this.db, positionId, kind);
      }

      // 6. Exit exactly what is still HELD (partial exits already closed the rest).
      pos = positionsRepo.getById(this.db, positionId)!;
      const held = this.heldQty(pos);
      if (held <= 0) {
        this.closeSquaredOff(positionId, null);
        return { kind: "closed" };
      }
      let spec: OrderSpec;
      try {
        spec = withInstrument(
          this.policyOf(pos).flatten({ symbol: pos.symbol, qty: held, product: pos.product, positionSide: pos.side, mode: pos.mode, ...(pos.entryPrice ? { refPrice: pos.entryPrice } : {}) }),
          pos.instrument,
        );
      } catch (e) {
        // The price vanished between the probe and now: never leave the legs cancelled — re-arm.
        await this.rearmAfterFailedRound(positionId);
        auditRepo.append(this.db, "error", JSON.stringify({ positionId, qty: held, message: errMsg(e) }), "P1", "alert:P1:squareoff_unpriced");
        return { kind: "failed", message: `square-off not priceable: ${errMsg(e)}` };
      }
      const snap = pos;
      const out = await this.placeFollowUp(pos.id, spec, "squareoff.sent", true, { why: signal ?? "eod" }, () => this.resendFlattenCheck(snap), {
        role: "Q",
        ...(opts.deadlineAt !== undefined ? { waitUntil: opts.deadlineAt } : {}),
      });
      if (out.kind === "placed") {
        ordersRepo.markPlaced(this.db, out.intentId, out.placed.orderId, this.now());
        auditRepo.append(this.db, "order", JSON.stringify({ positionId, qty: held, orderId: out.placed.orderId, ...(signal ? { signal } : {}) }), "SQUAREOFF", signal ? "signal_close_sent" : "squareoff_sent");
        return { kind: "placed", orderId: out.placed.orderId, qty: held };
      }
      // R3b fix — NO naked window between rounds: a failed or unknown exit re-arms the stop NOW,
      // through the guard (an unknown exit still counts there, so a stop is refused while the exit
      // may be in flight — the position then has "an exit in flight" instead). The next round
      // repeats cancel → exit.
      if (out.kind === "failed" && out.error instanceof ResendRefusedError) {
        // Not held any more (proven absent + the re-check found nothing of this product held): no
        // stop against a flat position. The supervisor settles the row from the broker.
        auditRepo.append(this.db, "error", JSON.stringify({ positionId, qty: held }), "P1", "alert:P1:squareoff_not_held");
        return { kind: "failed", message: errMsg(out.error) };
      }
      await this.rearmAfterFailedRound(positionId);
      if (out.kind === "unresolved") return { kind: "unresolved", reason: `${out.reason}: ${errMsg(out.error)}` };
      auditRepo.append(this.db, "error", JSON.stringify({ positionId, qty: held, message: errMsg(out.error) }), null, "squareoff_failed");
      return { kind: "failed", message: errMsg(out.error) };
    });
  }

  /**
   * F2 — could a square-off round price this OPEN row's exit right now? Exactly step 2b's probe, with
   * no lock and nothing sent (a MARKET flatten always can; a LIMIT flatten needs its contract's live
   * or last LTP — the last one pages the once-a-day flatten_priced_stale the round itself would).
   * The watchdog asks it only right after boot, while the feed may not have ticked yet.
   */
  squareOffPriceable(positionId: number): boolean {
    const pos = positionsRepo.getById(this.db, positionId);
    if (!pos || pos.status !== "open") return true; // not ours to answer: the round decides
    try {
      this.policyOf(pos).flatten({ symbol: pos.symbol, qty: this.heldQty(pos), product: pos.product, positionSide: pos.side, mode: pos.mode });
      return true;
    } catch {
      return false;
    }
  }

  /** Re-arm the stop of a held row whose square-off round did not get an exit working (under the lock). */
  private async rearmAfterFailedRound(positionId: number): Promise<void> {
    const pos = positionsRepo.getById(this.db, positionId);
    if (!pos || pos.status !== "open" || pos.slOrderId || this.heldQty(pos) <= 0) return;
    const r = await this.rearmUnlocked(pos, { stop: true, target: false });
    auditRepo.append(this.db, "error", JSON.stringify({ positionId, rearmed: r.rearmed, held: r.held, flattened: r.flattened }), "P1", r.rearmed > 0 ? "alert:P1:squareoff_stop_rearmed" : "alert:P1:squareoff_stop_not_rearmed");
  }

  /**
   * R3b fix — a PENDING MIS row at the square-off (its entry still working, or part-filled with
   * the fill not seen yet): cancel the entry (proven) under the lock. Nothing filled → closed
   * 'unfilled' (its reservation released). Part-filled → the fill is processed (the row opens,
   * protected) and the caller squares it off in the same run.
   */
  async squareOffPending(positionId: number): Promise<"closed" | "opened" | "unproven" | "unresolved" | "skipped"> {
    return this.withLock(positionId, async () => {
      const pos = positionsRepo.getById(this.db, positionId);
      if (!pos) return "closed";
      if (pos.status === "open") return "opened";
      if (pos.status !== "pending") return "closed";
      if (pos.product !== "MIS") return "skipped";
      return this.cancelPendingEntryUnlocked(pos, "cancelled for the end-of-day square-off", "squareoff_entry_cancelled");
    });
  }

  /**
   * Cancel a PENDING row's working entry (proven), under the lock. Nothing filled → closed
   * 'unfilled'; part-filled → the fill is processed (the row opens, protected).
   */
  private async cancelPendingEntryUnlocked(pos: PositionRecord, note: string, auditReason: string): Promise<"closed" | "opened" | "unproven" | "unresolved"> {
    const positionId = pos.id;
    const entryId = this.entryOrderIdOf(positionId);
    if (!entryId) return "unresolved"; // the entry's outcome is R1's (the supervisor resolves it by tag)
    const gone = await this.cancelProven(entryId, "NORMAL", pos.mode);
    if (!gone.proven) return "unproven";
    this.markEntryDone(positionId, note);
    const filled = gone.filledQty ?? 0;
    auditRepo.append(this.db, "order", JSON.stringify({ positionId, entryOrderId: entryId, filled }), "CANCEL", auditReason);
    if (filled > 0) {
      await this.entryFillEvent(positionId, gone.avgPrice, filled, "CANCELLED");
      return positionsRepo.getById(this.db, positionId)!.status === "open" ? "opened" : "closed";
    }
    this.db
      .query("UPDATE positions SET status = 'closed', exit_reason = 'unfilled', pnl = NULL, closed_at = ? WHERE id = ? AND status = 'pending'")
      .run(this.now().toISOString(), positionId);
    mark("position.closed", { positionId, side: pos.side, mode: pos.mode, exitReason: "unfilled", pnl: null });
    return "closed";
  }

  /** The entry intent is no longer working at the broker. */
  private markEntryDone(positionId: number, note: string): void {
    const e = ordersRepo.latestForRole(this.db, positionId, "E");
    if (e) ordersRepo.markDone(this.db, e.id, this.now(), note);
  }

  /**
   * R3b — the supervisor saw a square-off order of `positionId` executed (its push missed): record
   * the CUMULATIVE fill and book the row 'eod' once nothing is held.
   */
  async recordSquareOffFill(positionId: number, intentId: number, filled: number, avgPrice: number | null, terminal: boolean): Promise<void> {
    await this.withLock(positionId, async () => {
      const i = ordersRepo.getById(this.db, intentId);
      if (!i || i.role !== "Q") return;
      if (filled > i.filledQty) ordersRepo.recordLegFill(this.db, i.id, filled, avgPrice, this.now());
      if (terminal) ordersRepo.markDone(this.db, i.id, this.now(), "square-off terminal (book)");
      const closed = this.closeSquaredOff(positionId, i.brokerOrderId);
      // v3 (review HIGH-1) — the same as the push path: a signal close the book shows ended unfilled.
      if (!closed && terminal) {
        await this.afterSignalCloseEnded(positionId, "the close order ended unfilled (order book)");
        this.exitSettled(positionId);
      }
    });
  }

  /** R3b — is this row being squared off (eod_state 'squaring')? */
  isSquaringOff(positionId: number): boolean {
    return positionsRepo.getEod(this.db, positionId).state === "squaring";
  }

  /**
   * R3b review M1 — does the square-off OWN this row's protection right now? Only while it is
   * 'squaring' AND something protects it: an exit in flight (a role-Q intent that is not finished)
   * or a stop pointer. Squaring with neither is NAKED: the supervisor must treat it like any other
   * held row (re-arm, naked deadline).
   */
  squareOffOwnsProtection(positionId: number, book?: ReadonlyMap<OrderId, BrokerOrder>): boolean {
    // F3 review HIGH-2 — the exit watchdog's flatten of a gapped-through stop owns it the same way.
    if (this.gapFlattenInFlight(positionId, book)) return true;
    if (!this.isSquaringOff(positionId)) return false;
    const pos = positionsRepo.getById(this.db, positionId);
    if (this.squareOffInFlight(positionId)) return true;
    if (!pos?.slOrderId) return false;
    // R3b nit N2 — with a snapshot, the stop protects only if the book shows it WORKING (a stop
    // whose cancel was acked during an outage may be gone: re-checked, re-armed by the caller).
    return book === undefined || book.get(pos.slOrderId)?.status === "open";
  }

  /** A role-Q exit of this row that may still execute (intent / unknown / placed, not fully filled). */
  private squareOffInFlight(positionId: number): boolean {
    return ordersRepo
      .listForPosition(this.db, positionId)
      .some((i) => i.role === "Q" && (i.state === "intent" || i.state === "unknown" || i.state === "placed") && i.filledQty < i.qty);
  }

  /**
   * R3b review M2 — after the square-off gives up (Angel's cut-off passed mid-square-off): a held
   * row with no stop and no exit in flight gets its stop re-armed NOW, through the guard — Angel's
   * RMS must not be the only backstop. Returns whether a stop was placed.
   */
  async ensureStopAfterSquareOff(positionId: number): Promise<boolean> {
    return this.withLock(positionId, async () => {
      const pos = positionsRepo.getById(this.db, positionId);
      if (!pos || pos.status !== "open" || pos.slOrderId || this.heldQty(pos) <= 0 || this.squareOffInFlight(positionId)) return false;
      const r = await this.rearmUnlocked(pos, { stop: true, target: false });
      auditRepo.append(this.db, "error", JSON.stringify({ positionId, rearmed: r.rearmed, held: r.held }), "P1", r.rearmed > 0 ? "alert:P1:squareoff_missed_stop_rearmed" : "alert:P1:squareoff_missed_stop_not_rearmed");
      return r.rearmed > 0;
    });
  }

  // ── Trading rules v3 — the signal close (an EXIT alert / the close half of a reversal) ───────

  /**
   * Close an OPEN position for an EXIT alert ('signal_exit') or a reversal ('reversal'): ONE round
   * of the square-off machinery (squareOffPosition with `signal`) — cancels PROVEN before a single
   * flatten of the held qty through the exit-capacity guard; a failed round re-arms the stop. The
   * close is CONFIRMED only when the row is booked closed (its fill), never by this call's return.
   */
  async closeOnSignal(positionId: number, purpose: "signal_exit" | "reversal"): Promise<SquareOffOutcome> {
    // After the order-types batch an entry can still be a WORKING LIMIT: cancel it (proven) first,
    // under the lock. Nothing filled → closed 'unfilled'; part-filled → the row opens protected with
    // what filled, and the round below closes exactly that.
    const pending = await this.withLock(positionId, async () => {
      const pos = positionsRepo.getById(this.db, positionId);
      if (!pos || pos.status !== "pending") return null;
      return this.cancelPendingEntryUnlocked(pos, `cancelled for the ${purpose === "signal_exit" ? "EXIT" : "reversal"} alert`, purpose === "signal_exit" ? "exit_entry_cancelled" : "reversal_entry_cancelled");
    });
    if (pending === "closed") {
      this.exitSettled(positionId);
      return { kind: "entry_cancelled" };
    }
    if (pending === "unproven") {
      const e = ordersRepo.latestForRole(this.db, positionId, "E");
      return { kind: "cancel_unproven", orderId: e?.brokerOrderId ?? "", leg: "entry" };
    }
    if (pending === "unresolved") return { kind: "entry_unresolved" };
    return this.squareOffPosition(positionId, { maxAttempts: 1, signal: purpose });
  }

  /** v3 — a square-off-style close (role Q) of this row may still execute (intent / unknown / placed). */
  closeInFlight(positionId: number): boolean {
    return this.squareOffInFlight(positionId);
  }

  /**
   * v3 — a signal close ENDED without closing the row (refused, rejected after the ack, a cancel
   * not proven, …). Never naked: under the lock, an open row with no close in flight gets its stop
   * (and a target, unless it has none) re-armed through the guard where missing, and stops being
   * squared off for the signal (the supervisor and the EOD square-off own it again). A close still
   * in flight is left alone (it may yet execute). Returns what the row has now.
   */
  async endFailedSignalClose(positionId: number): Promise<{ open: boolean; inFlight: boolean; stop: boolean; rearmed: number }> {
    return this.withLock(positionId, () => this.endFailedSignalCloseUnlocked(positionId));
  }

  /** `endFailedSignalClose` without taking the lock (the caller holds it). */
  private async endFailedSignalCloseUnlocked(positionId: number): Promise<{ open: boolean; inFlight: boolean; stop: boolean; rearmed: number }> {
    const pos = positionsRepo.getById(this.db, positionId);
    if (!pos || pos.status !== "open") return { open: false, inFlight: false, stop: false, rearmed: 0 };
    if (this.squareOffInFlight(positionId)) return { open: true, inFlight: true, stop: !!pos.slOrderId, rearmed: 0 };
    let rearmed = 0;
    if (this.heldQty(pos) > 0 && (!pos.slOrderId || !pos.targetOrderId)) {
      rearmed = (await this.rearmUnlocked(pos, { stop: !pos.slOrderId, target: !pos.targetOrderId })).rearmed;
    }
    positionsRepo.endSignalClose(this.db, positionId);
    const now = positionsRepo.getById(this.db, positionId);
    return { open: now?.status === "open", inFlight: false, stop: !!now?.slOrderId, rearmed };
  }

  /** v3 (review HIGH-1) — when this process last paged a signal close that ended unfilled, per position. */
  private readonly signalCloseFailedAt = new Map<number, number>();

  /** v3 — did a signal close of `positionId` end unfilled (and get paged) at or after `sinceMs`? */
  signalCloseFailedSince(positionId: number, sinceMs: number): boolean {
    return (this.signalCloseFailedAt.get(positionId) ?? -Infinity) >= sinceMs;
  }

  /**
   * v3 (review HIGH-1) — a SIGNAL close (exit_signal set) ended without closing the row, AFTER the
   * exchange acked it (rejected / cancelled; the push or the order book says so). Call under the lock.
   * Whatever the alert row's state (an EXIT row is already done; a reversal row may be gone), the row
   * is never left naked: the stop (and a target, if it has one) is re-armed now through the guard, the
   * row stops being squared off, and the trader is paged P1 exit_close_failed / reverse_close_failed.
   * A close still in flight (another Q) is left alone; an EOD square-off (no exit_signal) is not ours.
   */
  private async afterSignalCloseEnded(positionId: number, why: string): Promise<void> {
    const signal = positionsRepo.getExitSignal(this.db, positionId);
    if (signal === null) return;
    const pos = positionsRepo.getById(this.db, positionId);
    if (!pos || pos.status !== "open" || this.squareOffInFlight(positionId)) return;
    const r = await this.endFailedSignalCloseUnlocked(positionId);
    this.signalCloseFailedAt.set(positionId, this.now().getTime());
    auditRepo.append(
      this.db,
      "error",
      JSON.stringify({ positionId, symbol: pos.symbol, side: pos.side, signal, why, stop: r.stop, rearmed: r.rearmed }),
      "P1",
      signal === "signal_exit" ? "alert:P1:exit_close_failed" : "alert:P1:reverse_close_failed",
    );
  }

  /**
   * v3 (review MED-3) — settle this row's earlier close from the ORDER BOOK (a fill whose push was
   * missed): working → "working"; executed → booked ("closed"); ended unfilled → handled as above
   * ("ended"). Never sends anything (settleSquareOffs never re-sends).
   */
  async settleSignalClose(positionId: number): Promise<"closed" | "working" | "unresolved" | "ended"> {
    return this.withLock(positionId, async () => {
      const pos = positionsRepo.getById(this.db, positionId);
      if (!pos || pos.status !== "open") return "closed";
      const out = await this.settleSquareOffs(pos);
      if (out === "none") {
        await this.afterSignalCloseEnded(positionId, "the close order ended unfilled (order book)");
        return "ended";
      }
      return out;
    });
  }

  /**
   * v3 (review L4) — does the broker still hold this row's quantity (its product, side, contract)?
   * Positions are read with nullIsUnreadable (Angel's data:null is NOT an empty book); a CNC long also
   * counts its HOLDINGS (a long carried from an earlier day is not in today's position book). Any read
   * that fails → "unknown" (the caller closes as normal; it never skips on an unreadable book).
   */
  private async brokerHolds(pos: PositionRecord): Promise<"held" | "not_held" | "unknown"> {
    const need = this.heldQty(pos);
    const same = (p: { symbol: string; instrument?: { exchange: string; token: string } }) =>
      p.instrument && pos.instrument ? p.instrument.exchange === pos.instrument.exchange && p.instrument.token === pos.instrument.token : p.symbol === pos.symbol;
    let held: number;
    try {
      const net = await this.broker.listOpenPositions(pos.mode, { timeoutMs: 2000, nullIsUnreadable: true });
      held = net.filter((p) => same(p) && !p.holdingSale && (p.side ?? "LONG") === pos.side && p.product === pos.product).reduce((n, p) => n + p.qty, 0);
    } catch {
      return "unknown";
    }
    if (held >= need) return "held";
    if (pos.product === "CNC" && pos.side === "LONG") {
      if (!this.broker.listHoldings) return "unknown";
      try {
        const holdings = await this.broker.listHoldings(pos.mode, { timeoutMs: 2000 });
        held += holdings.filter((h) => same(h) && (h.side ?? "LONG") === "LONG").reduce((n, h) => n + h.qty, 0);
      } catch {
        return "unknown";
      }
      if (held >= need) return "held";
    }
    return "not_held";
  }

  /**
   * The row's earlier square-off orders (call under the lock): unknown ones are resolved by tag;
   * placed ones are read back (a fill nobody pushed is recorded). Returns whether one is still
   * working, the row got closed, or an outcome is still unknown.
   */
  private async settleSquareOffs(pos: PositionRecord): Promise<"none" | "working" | "closed" | "unresolved"> {
    let working = false;
    let unresolved = false;
    for (const i of ordersRepo.listForPosition(this.db, pos.id).filter((x) => x.role === "Q")) {
      if (i.state === "intent" || i.state === "unknown") {
        const r = await this.resolveIntent(i.id);
        if (r.kind === "unresolved") {
          unresolved = true;
          continue;
        }
      }
      const now = ordersRepo.getById(this.db, i.id)!;
      if (now.state !== "placed" || !now.brokerOrderId) continue;
      const o = await this.readOrder(pos.mode, now.brokerOrderId);
      if (!o) {
        working = true; // not visible this read: count it as working (never send a second exit)
        continue;
      }
      const filled = o.status === "complete" ? (o.filledQty ?? now.qty) : (o.filledQty ?? 0);
      if (filled > now.filledQty) ordersRepo.recordLegFill(this.db, now.id, filled, o.avgPrice ?? null, this.now());
      if (o.status === "open") working = true;
      else ordersRepo.markDone(this.db, now.id, this.now(), `square-off ${o.status}`);
    }
    if (this.closeSquaredOff(pos.id, null)) return "closed";
    if (unresolved) return "unresolved";
    return working ? "working" : "none";
  }

  /**
   * Close a squared-off row once nothing is held: exit_reason 'eod' (no lockout), P&L from every
   * executed exit leg (null + P1 when one of them has no price). Returns true when it closed.
   */
  private closeSquaredOff(positionId: number, orderId: OrderId | null): boolean {
    const pos = positionsRepo.getById(this.db, positionId);
    if (!pos || pos.status !== "open" || this.heldQty(pos) > 0) return false;
    const priced = ordersRepo.exitFills(this.db, pos.id).reduce((n, f) => n + f.qty, 0);
    const pnl = priced === ordersRepo.exitedQty(this.db, pos.id) ? this.exitPnl(pos, null) : null;
    // MCX M1 — a missing point value has its own P1 (mcx_point_value_missing): not a "no price" fill.
    if (pnl === null && pointValueOf(pos.instrument) !== null) auditRepo.append(this.db, "error", JSON.stringify({ positionId }), "P1", "alert:P1:squareoff_fill_no_price");
    const qId = orderId ?? ordersRepo.latestForRole(this.db, pos.id, "Q")?.brokerOrderId ?? null;
    // v3 — a close for an EXIT alert / a reversal books that purpose (no lockout either way).
    const signal = positionsRepo.getExitSignal(this.db, positionId);
    this.closeOpenRow(pos, signal ?? "eod", pnl, qId);
    positionsRepo.setEodState(this.db, positionId, "done");
    auditRepo.append(this.db, "order", JSON.stringify({ positionId, symbol: pos.symbol, pnl, orderId: qId, ...(signal ? { signal } : {}) }), "SQUAREOFF", signal ? "signal_close_closed" : "squareoff_closed");
    return true;
  }

  async flattenOrphan(o: { symbol: string; side: PositionSide; qty: number; product: Product; mode: PositionMode; instrument?: InstrumentKey }): Promise<OrderId | null> {
    const id = positionsRepo.insertOrphan(this.db, { ...o, at: this.now() });
    let spec: OrderSpec;
    try {
      // F3 — an NFO orphan is flattened with the futures policy (a quote of its contract, if warm).
      spec = this.policyFor(o.instrument ?? null).flatten({ symbol: o.symbol, qty: o.qty, product: o.product, positionSide: o.side, mode: o.mode });
    } catch (e) {
      auditRepo.append(this.db, "error", JSON.stringify({ ...o, positionId: id }), null, `orphan_flatten_failed: ${errMsg(e)}`);
      return null;
    }
    if (o.instrument) spec.instrument = { ...o.instrument };
    const out = await this.placeFollowUp(id, spec, "flatten.sent", false, { why: "orphan_position" });
    if (out.kind !== "placed") {
      auditRepo.append(this.db, "error", JSON.stringify({ ...o, positionId: id }), null, `orphan_flatten_failed: ${errMsg(out.error)}`);
      return null;
    }
    ordersRepo.markPlaced(this.db, out.intentId, out.placed.orderId, this.now());
    positionsRepo.setFlattenOrder(this.db, id, out.placed.orderId);
    return out.placed.orderId;
  }

  /**
   * Take a position nobody owns under protection (orphan policy "protect"): a row that "filled" at
   * the current LTP, protected at the symbol's SL% / target% exactly like an entry fill.
   */
  async protectOrphan(
    o: { symbol: string; side: PositionSide; qty: number; product: Product; mode: PositionMode },
    ltp: number,
    pcts: { slPct: number; targetPct: number },
  ): Promise<number> {
    const id = positionsRepo.insertPending(this.db, {
      symbol: o.symbol,
      qty: o.qty,
      product: o.product,
      entryOrderId: null,
      slPct: pcts.slPct,
      targetPct: pcts.targetPct,
      mode: o.mode,
      side: o.side,
      traceId: null,
      instrument: this.equitySnapshotFor(o.symbol),
      // Review — an adopted orphan is protected with the CURRENT equity policy, recorded like an entry's.
      ...(this.currentEquityPolicy() !== undefined ? { orderPolicy: this.currentEquityPolicy()! } : {}),
    });
    auditRepo.append(this.db, "order", JSON.stringify({ ...o, positionId: id, ltp }), "ADOPT", "orphan_position_protected");
    await this.processEntryFill(id, ltp, o.qty);
    return id;
  }

  /**
   * An OPEN position whose stop cannot be re-armed: cancel its working target, flatten the whole
   * quantity (tagged), close the row protect_failed (settled later from the flatten's fill) and
   * release its capital. Call under the position lock.
   */
  private async flattenOpenPosition(pos: PositionRecord, why: string): Promise<void> {
    // R1 review 2 (H3) — an unknown stop may be live: find and cancel it BEFORE sending an exit.
    await this.sweepUnknownLegs(pos, ["S", "T"], null);
    // R1 last pass (3) — and any other working (placed) stop / target of ours that is not a current
    // leg (a resurrected late arrival): cancelled before the exit too.
    for (const i of ordersRepo.listForPosition(this.db, pos.id)) {
      if ((i.role !== "S" && i.role !== "T") || i.state !== "placed" || !i.brokerOrderId) continue;
      if (i.brokerOrderId === pos.slOrderId || i.brokerOrderId === pos.targetOrderId) continue;
      const gone = await this.cancelProven(i.brokerOrderId, i.role === "S" ? "STOPLOSS" : "NORMAL", pos.mode);
      if (gone.filledQty !== undefined && gone.filledQty > i.filledQty) ordersRepo.recordLegFill(this.db, i.id, gone.filledQty, gone.avgPrice ?? null, this.now());
      if (gone.proven) ordersRepo.markDone(this.db, i.id, this.now(), "cancelled before a flatten (non-current leg)");
    }
    for (const [id, variety] of [[pos.targetOrderId, "NORMAL"], [pos.slOrderId, "STOPLOSS"]] as const) {
      if (!id) continue;
      const gone = await this.cancelProven(id, variety, pos.mode);
      const intent = ordersRepo.getByBrokerOrderId(this.db, id);
      if (intent) {
        if (gone.filledQty !== undefined && gone.filledQty > intent.filledQty) {
          ordersRepo.recordLegFill(this.db, intent.id, gone.filledQty, gone.avgPrice ?? null, this.now());
        }
        if (gone.proven) ordersRepo.markDone(this.db, intent.id, this.now(), "cancelled before a flatten");
      }
    }
    // R1 review 2 (C2) — exit only what is still HELD (partial exits already sold the rest).
    const held = this.heldQty(pos);
    let flattenOrderId: OrderId | null = null;
    if (held > 0) {
      try {
        const spec = withInstrument(
          this.policyOf(pos).flatten({ symbol: pos.symbol, qty: held, product: pos.product, positionSide: pos.side, mode: pos.mode, ...(pos.entryPrice ? { refPrice: pos.entryPrice } : {}) }),
          pos.instrument,
        );
        const out = await this.placeFollowUp(pos.id, spec, "flatten.sent", true, { why }, () => this.resendFlattenCheck(pos));
        if (out.kind !== "placed") throw out.error;
        ordersRepo.markPlaced(this.db, out.intentId, out.placed.orderId, this.now());
        flattenOrderId = out.placed.orderId;
      } catch (e) {
        if (e instanceof SimulatedCrash) throw e;
        auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, why }), null, `flatten_sell_failed: ${errMsg(e)}`);
      }
      if (flattenOrderId === null) {
        // R1 review (part 1, H3) — NEVER close a row the broker still holds because its flatten
        // failed: keep it open (the supervisor keeps trying to protect it) and shout.
        auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, held, why }), "P1", "alert:P1:flatten_failed_held");
        return;
      }
    }
    // P&L settles later from the flatten's fill (remainder) plus the executed partial exits.
    this.closeOpenRow(pos, "protect_failed", held > 0 ? null : this.exitPnl(pos, null), flattenOrderId);
  }

  /** Close an OPEN row (any exit we did not see as a leg fill): capital, P&L + halt when known. */
  private closeOpenRow(pos: PositionRecord, reason: ExitReason, pnl: number | null, flattenOrderId: OrderId | null): void {
    const today = this.today();
    const cost = this.notional(pos, (pos.entryPrice ?? 0) * pos.qty);
    const maxDailyLoss = settingsRepo.get(this.db).maxDailyLoss;
    const closedAt = this.now();
    this.db.transaction(() => {
      positionsRepo.closeOpen(this.db, pos.id, reason, pnl, closedAt, flattenOrderId);
      positionsRepo.markEodDoneIfSquaring(this.db, pos.id); // R3b nit N1
      ordersRepo.markExitsDone(this.db, pos.id, closedAt);
      this.haltMcxIfValueUnknown(pos, today, closedAt);
      const day = dayStateRepo.ensureToday(this.db, today);
      // G1b — remember what this close really subtracts (clamped at 0) for a possible re-open.
      const deployedBefore = pos.mode === "paper" ? day.paperDeployedCapital : day.deployedCapital;
      this.db.query("UPDATE positions SET close_deployed_delta = ? WHERE id = ?").run(deployedBefore - Math.max(0, deployedBefore - cost), pos.id);
      if (pos.mode === "paper") {
        const p = day.paperRealizedPnl + (pnl ?? 0);
        dayStateRepo.update(this.db, today, {
          paperDeployedCapital: Math.max(0, day.paperDeployedCapital - cost),
          paperRealizedPnl: p,
          paperHalted: day.paperHalted || (pnl !== null && maxDailyLoss > 0 && p <= -maxDailyLoss),
        });
      } else {
        const p = day.realizedPnl + (pnl ?? 0);
        dayStateRepo.update(this.db, today, {
          deployedCapital: Math.max(0, day.deployedCapital - cost),
          realizedPnl: p,
          halted: day.halted || (pnl !== null && maxDailyLoss > 0 && p <= -maxDailyLoss),
        });
      }
    })();
    mark("position.closed", { positionId: pos.id, side: pos.side, mode: pos.mode, exitReason: reason, pnl });
    this.exitSettled(pos.id);
  }

  /** v3 — tell the alert worker an exit of this position settled (never throws, never awaited). */
  private exitSettled(positionId: number): void {
    try {
      this.opts.onExitSettled?.(positionId);
    } catch {
      /* a notification must never change the outcome */
    }
  }

  /**
   * R1a review H3 — never leave a stray protective order. For each of the position's legs (by
   * role) whose latest intent is still `unknown`, look it up by tag once more: working → cancel
   * it; not found / unreadable → a P1 audit, and it stays `unknown` (the supervisor's watch list:
   * its orphan pass cancels it as soon as the book shows it).
   */
  private async sweepUnknownLegs(pos: PositionRecord, roles: readonly OrderRole[], except: OrderId | null): Promise<void> {
    const unknowns = ordersRepo.listForPosition(this.db, pos.id).filter((i) => roles.includes(i.role) && i.state === "unknown");
    for (const intent of unknowns) {
      const role = intent.role;
      // R1 review (F6) — the full read schedule before concluding anything about a possibly-live leg.
      const r = await this.resolveIntent(intent.id);
      if (r.kind === "found" && r.orderId !== except) {
        if (r.status === "open") {
          try {
            await this.broker.cancelOrder(r.orderId, { variety: intent.kind.startsWith("STOPLOSS") ? "STOPLOSS" : "NORMAL" });
            ordersRepo.markDone(this.db, intent.id, this.now(), "cancelled as a stray");
            auditRepo.append(this.db, "order", JSON.stringify({ positionId: pos.id, ordertag: intent.ordertag, orderId: r.orderId }), "CANCEL", "stray_order_cancelled");
            mark("stray.cancelled", { ordertag: intent.ordertag, orderId: r.orderId });
          } catch (e) {
            auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, ordertag: intent.ordertag, orderId: r.orderId, message: errMsg(e) }), "P1", "alert:P1:stray_order_cancel_failed");
          }
        }
        continue;
      }
      if (r.kind === "unresolved" || r.kind === "absent") {
        if (r.kind === "unresolved") {
          auditRepo.append(
            this.db,
            "error",
            JSON.stringify({ positionId: pos.id, ordertag: intent.ordertag, role, reason: r.reason }),
            "P1",
            "alert:P1:stray_order_watch",
          );
        }
      }
    }
  }

  /** R1a review M1 — re-send a flatten only if the broker STILL holds the position (re-read now). */
  private async resendFlattenCheck(pos: PositionRecord): Promise<ResendCheck> {
    let holds = false;
    let readable = true;
    try {
      const net = await this.broker.listOpenPositions(pos.mode, { timeoutMs: 2000 });
      // R1 review (part 1, M4) — the same contract: by token when both sides carry one.
      const same = (p: { symbol: string; instrument?: { exchange: string; token: string } }) =>
        p.instrument && pos.instrument
          ? p.instrument.exchange === pos.instrument.exchange && p.instrument.token === pos.instrument.token
          : p.symbol === pos.symbol;
      // R3b review L7 — the row's PRODUCT only: the trader's own CNC shares are not our MIS position.
      const held = net
        .filter((p) => same(p) && !p.holdingSale && (p.side ?? "LONG") === pos.side && p.product === pos.product)
        .reduce((n, p) => n + p.qty, 0);
      holds = held >= this.heldQty(pos);
    } catch {
      // Cannot prove it is still held → no second exit. M-1: but NOT "not held" either — the caller
      // must treat it as an ordinary failure (re-arm), never as a flat position.
      holds = false;
      readable = false;
    }
    auditRepo.append(
      this.db,
      "error",
      JSON.stringify({ positionId: pos.id, symbol: pos.symbol, qty: pos.qty, resent: holds, readable }),
      "P1",
      holds ? "alert:P1:flatten_resent" : readable ? "alert:P1:flatten_absent_not_resent" : "alert:P1:flatten_recheck_unreadable",
    );
    return holds ? "held" : readable ? "not_held" : "unreadable";
  }

  /**
   * R1b — adopt-first placement of a protective leg. If this position already has a live attempt
   * of the leg (an `intent` / `unknown` / `placed` row — e.g. placed just before a crash), look it
   * up by tag first: still working → adopt it (no second stop); already executed → evidence (the
   * caller must not flatten); rejected / cancelled / absent → place a fresh attempt. Otherwise
   * place normally (R1a placeFollowUp: unknown → lookup, absent → re-placed once).
   */
  private async adoptOrPlace(
    pos: PositionRecord,
    spec: OrderSpec,
    sentStage: string,
    book?: readonly BrokerOrder[],
  ): Promise<FollowUpOutcome> {
    const role = roleForPurpose(spec.purpose);
    // R1 last pass — prefer the newest attempt that may still be WORKING (e.g. a resurrected late
    // stop) over a newer one that definitely failed; else the newest attempt.
    const all = ordersRepo.listForPosition(this.db, pos.id).filter((i) => i.role === role);
    const prior =
      [...all].reverse().find((i) => i.state === "intent" || i.state === "unknown" || i.state === "placed") ??
      ordersRepo.latestForRole(this.db, pos.id, role);
    if (prior && (prior.state === "intent" || prior.state === "unknown" || prior.state === "placed")) {
      if (prior.state === "intent") {
        ordersRepo.markUnknown(this.db, prior.id, "in flight when the process stopped", this.now());
      }
      // R1 review (part 1, H1) — a placed prior with a KNOWN broker id is judged by that id: the
      // pass snapshot shows it working → adopt; terminal → a fresh attempt. Missing from one read
      // is never proof: the full read schedule runs before "absent" may allow a fresh attempt.
      let r: Resolution | null = null;
      if (book && prior.brokerOrderId) {
        const o = book.find((x) => x.orderId === prior.brokerOrderId);
        if (o && o.status !== "open" && o.status !== "complete") {
          ordersRepo.markDone(this.db, prior.id, this.now(), `found ${o.status}`);
        } else if (o) {
          const found: Resolution = { kind: "found", via: "orderbook", orderId: o.orderId, status: o.status };
          if (o.triggerPrice !== undefined) found.triggerPrice = o.triggerPrice;
          if (o.limitPrice !== undefined) found.limitPrice = o.limitPrice;
          if (o.avgPrice !== undefined) found.avgPrice = o.avgPrice;
          if (o.filledQty !== undefined) found.filledQty = o.filledQty;
          r = found;
        } else {
          r = await this.resolveIntent(prior.id); // the full schedule
        }
      } else {
        r = await this.resolveIntent(prior.id, book ? { book } : {});
      }
      if (r?.kind === "found") {
        if (r.status === "open" || r.status === "complete") {
          mark("order.adopted", { ordertag: prior.ordertag, orderId: r.orderId, via: r.via, role, status: r.status });
          return foundOutcome(r, prior.id, prior.ordertag, spec.purpose);
        }
        ordersRepo.markDone(this.db, prior.id, this.now(), `found ${r.status}`); // → a fresh attempt
      } else if (r?.kind === "unresolved") {
        return { kind: "unresolved", reason: r.reason, error: new Error(`${prior.ordertag} outcome unknown: ${r.detail}`) };
      } else if (r?.kind === "absent" && prior.state === "placed") {
        ordersRepo.markDone(this.db, prior.id, this.now(), "absent after the full read schedule");
      }
    }
    return this.placeFollowUp(pos.id, spec, sentStage, true, {}, undefined, { held: this.heldQty(pos) });
  }

  /**
   * R1 — partial EXIT: protective leg `orderId` has executed `filled` (cumulative) of an OPEN
   * position. The other leg is MODIFIED down to the quantity still held. A stop that cannot be
   * modified is cancelled and re-placed at the held size (P1); a target that cannot is cancelled
   * (the stop still covers the rest). Call under the position lock.
   */
  private async partialExit(positionId: number, orderId: OrderId, filled: number, avgPrice: number | null): Promise<void> {
    const pos = positionsRepo.getById(this.db, positionId);
    if (!pos || pos.status !== "open") return;
    const leg = ordersRepo.getByBrokerOrderId(this.db, orderId);
    if (!leg || leg.positionId !== pos.id || filled <= leg.filledQty) return; // duplicate / stale / not ours
    ordersRepo.recordLegFill(this.db, leg.id, filled, avgPrice, this.now());
    mark("partial.exit", { positionId, orderId, filled, held: this.heldQty(pos) });
    await this.resizeLegsToHeld(positionsRepo.getById(this.db, pos.id)!, orderId);
  }

  /**
   * R1 review (F1/F2/F5) — make every CURRENT leg of `pos` close at most what is still held.
   * A modify sets the leg's TOTAL quantity, so the wanted total is `leg.filled + held` (F5; Angel's
   * modify-quantity semantics are a canary item). The executed leg `except` is left alone.
   *   modify ok                        → the intent follows (qty)
   *   modify TIMEOUT (ambiguous)       → re-read the order: already at the wanted qty → done;
   *                                      else keep the old leg, P1 (the supervisor fits it)
   *   modify rejected                  → cancel; replace ONLY once the cancel is proven (acked, or
   *                                      a by-id read shows it terminal), recording the old leg's
   *                                      FINAL fill first and sizing the new leg from held (F2);
   *                                      unproven → keep the old leg, P1 — never two working legs
   */
  private async resizeLegsToHeld(pos: PositionRecord, except: OrderId | null): Promise<void> {
    for (const kind of ["stop", "target"] as const) {
      const current = positionsRepo.getById(this.db, pos.id)!;
      if (current.status !== "open") return;
      const legId = kind === "stop" ? current.slOrderId : current.targetOrderId;
      const level = kind === "stop" ? current.slPrice : current.targetPrice;
      // Every leg is fitted, the one that just executed too: another leg's fill (recorded while
      // resizing, F2) can leave it oversized. Its wanted total includes its own fills.
      void except;
      if (!legId || level === null) continue;
      const intent = ordersRepo.getByBrokerOrderId(this.db, legId);
      const held = this.heldQty(current);
      if (held <= 0) return; // fully executed: the FILLED update closes the row
      const legFilled = intent?.filledQty ?? 0;
      const want = legFilled + held;
      if (intent && intent.qty <= want) continue; // already within what is held
      const spec = this.legSpec(current, kind, want, level);
      try {
        if (!this.broker.modifyOrder) throw new Error("broker cannot modify orders");
        await this.broker.modifyOrder(legId, spec);
        if (intent) ordersRepo.setQty(this.db, intent.id, want, this.now());
        continue;
      } catch (e) {
        if (e instanceof SimulatedCrash) throw e;
        mark("partial.exit.modify_error", { positionId: pos.id, legId, message: errMsg(e) });
        if (isAmbiguousBrokerError(e)) {
          const now = await this.readOrder(current.mode, legId);
          if (now && now.qty === want) {
            if (intent) ordersRepo.setQty(this.db, intent.id, want, this.now());
            continue; // F1: the modify had landed
          }
          auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, legId, want, message: errMsg(e) }), "P1", "alert:P1:partial_exit_modify_unknown");
          continue;
        }
      }
      // A definite rejection: replace the leg — but only once it is PROVEN gone.
      const gone = await this.cancelProven(legId, kind === "stop" ? "STOPLOSS" : "NORMAL", current.mode);
      if (!gone.proven) {
        auditRepo.append(
          this.db,
          "error",
          JSON.stringify({ positionId: pos.id, legId, want }),
          "P1",
          kind === "stop" ? "alert:P1:partial_exit_stop_oversized" : "alert:P1:partial_exit_target_oversized",
        );
        continue; // never two working legs: the supervisor fits the old one
      }
      if (intent) {
        if (gone.filledQty !== undefined && gone.filledQty > intent.filledQty) {
          ordersRepo.recordLegFill(this.db, intent.id, gone.filledQty, gone.avgPrice ?? null, this.now()); // F2
        }
        ordersRepo.markDone(this.db, intent.id, this.now(), "cancelled for a resize");
      }
      positionsRepo.clearLeg(this.db, pos.id, kind);
      const after = positionsRepo.getById(this.db, pos.id)!;
      const remaining = this.heldQty(after);
      if (remaining <= 0) return;
      const fresh = this.legSpec(after, kind, remaining, level);
      const out = await this.placeFollowUp(pos.id, fresh, kind === "target" ? "protect.target.sent" : "protect.sl.sent", true);
      if (out.kind === "placed") {
        const intentId = out.intentId;
        const newId = out.placed.orderId;
        const legs = kind === "target"
          ? { targetOrderId: newId, targetPrice: heldTargetPrice(out.placed, level) }
          : { slOrderId: newId, slPrice: heldStopPrice(out.placed, level) };
        this.db.transaction(() => {
          ordersRepo.markPlaced(this.db, intentId, newId, this.now());
          positionsRepo.setLegs(this.db, pos.id, legs);
        })();
        auditRepo.append(
          this.db,
          "error",
          JSON.stringify({ positionId: pos.id, old: legId, new: newId, remaining }),
          "P1",
          kind === "target" ? "alert:P1:partial_exit_target_replaced" : "alert:P1:partial_exit_stop_replaced",
        );
        continue;
      }
      if (kind === "target") {
        // The target could not be re-placed: the remaining quantity is still covered by the stop.
        auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, remaining, message: errMsg(out.error) }), "P1", "alert:P1:partial_exit_target_missing");
        continue;
      }
      if (out.kind === "unresolved") {
        // H3 — the re-placed stop may be live: hold (the exit sweep / supervisor resolves it).
        auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, remaining, message: errMsg(out.error) }), "P1", "alert:P1:partial_exit_stop_unresolved");
        continue;
      }
      auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, remaining, message: errMsg(out.error) }), "P1", "alert:P1:partial_exit_unprotected");
      await this.flattenOpenPosition(positionsRepo.getById(this.db, pos.id)!, "partial_exit_stop_replace_failed");
      return;
    }
  }

  /** One order from the lane's book (a ~2 s read), or undefined. */
  private async readOrder(lane: PositionMode, orderId: OrderId): Promise<BrokerOrder | undefined> {
    try {
      return (await this.broker.listOrders(lane, { timeoutMs: 2000 })).find((x) => x.orderId === orderId);
    } catch {
      return undefined;
    }
  }

  /** A stop / target spec for `pos` at `level` and `qty` (the position's lane and contract). */
  private legSpec(pos: PositionRecord, kind: "stop" | "target", qty: number, level: number): OrderSpec {
    const base = { symbol: pos.symbol, qty, product: pos.product, positionSide: pos.side, mode: pos.mode, level };
    return withInstrument(kind === "stop" ? this.policyOf(pos).stop(base) : this.policyOf(pos).target(base), pos.instrument);
  }

  /**
   * R1 review 2 (H1) — cancel `orderId` and report whether it is PROVEN no longer working.
   *
   * R3b review H1 — PROVEN means the order book SHOWS it terminal (cancelled / rejected /
   * complete). An acknowledged cancel is NOT proof: Angel's ack only means the request was
   * accepted — the order can sit in "cancel pending" (normalised to "open") and still fill. After
   * an ack (or an unreadable book) the book is re-read with a short backoff (`cancelConfirm`; the
   * REST client's read limiter paces the reads). Still working → unproven: the caller keeps the leg
   * (the guard keeps counting it, it keeps protecting). The final executed qty is returned either way.
   */
  private async cancelProven(
    orderId: OrderId,
    variety: "NORMAL" | "STOPLOSS",
    lane: PositionMode,
  ): Promise<{ proven: boolean; filledQty?: number; avgPrice?: number; ackedUnconfirmed?: boolean }> {
    let acked = false;
    try {
      await this.broker.cancelOrder(orderId, { variety });
      acked = true;
    } catch (e) {
      mark("oco.cancel.error", { orderId, message: errMsg(e) });
    }
    // Read it back either way: the final fill of the old leg matters (F2).
    let o = await this.readOrder(lane, orderId);
    if (!acked && o?.status === "open") {
      // Still working after a failed cancel: one more try (a transient reject / reset).
      try {
        await this.broker.cancelOrder(orderId, { variety });
        acked = true;
      } catch (e) {
        mark("oco.cancel.error", { orderId, message: errMsg(e), retry: true });
      }
      o = await this.readOrder(lane, orderId);
    }
    if (acked || o === undefined) {
      const sleep = this.opts.cancelConfirm?.sleep ?? this.opts.unknownLookup?.sleep ?? ((ms: number) => Bun.sleep(ms));
      for (const d of this.opts.cancelConfirm?.delaysMs ?? DEFAULT_CANCEL_CONFIRM_DELAYS_MS) {
        if (o !== undefined && o.status !== "open") break;
        await sleep(d);
        o = await this.readOrder(lane, orderId);
      }
    }
    const proven = o !== undefined && o.status !== "open";
    if (acked && !proven) mark("oco.cancel.pending", { orderId, status: o?.status ?? "unreadable" });
    const out: { proven: boolean; filledQty?: number; avgPrice?: number; ackedUnconfirmed?: boolean } = { proven };
    // R3b nit N2 — acked, but the book could not be read afterwards: the order may well be gone.
    if (acked && o === undefined) out.ackedUnconfirmed = true;
    if (o?.filledQty !== undefined) out.filledQty = o.filledQty;
    if (o?.avgPrice !== undefined) out.avgPrice = o.avgPrice;
    return out;
  }

  /**
   * R1b — a later (partial) entry fill grew an OPEN position from pos.qty to `filled`. The stop
   * and target are MODIFIED to the new quantity (never a second stop). If the stop cannot be
   * grown, the extra quantity is unprotected → flatten exactly that extra (never naked) and keep
   * the position at its protected size. A target that cannot be grown is only audited.
   */
  private async growPosition(pos: PositionRecord, avgPrice: number, entryFilled: number): Promise<void> {
    // R1 re-verify addendum (C) — quantity an earlier X already sells / sold is NOT ours to grow
    // into, nor to sell again: the position may grow to entryFilled − ΣX, by what is left.
    const filled = entryFilled - this.excessCommitted(pos.id);
    const extra = filled - pos.qty;
    if (extra <= 0) return;
    const leg = { symbol: pos.symbol, qty: filled, product: pos.product, positionSide: pos.side, mode: pos.mode };
    const modify = async (orderId: OrderId | null, spec: OrderSpec): Promise<void> => {
      if (orderId === null) throw new Error("no working order to grow");
      if (!this.broker.modifyOrder) throw new Error("broker cannot modify orders");
      await this.broker.modifyOrder(orderId, spec);
    };
    try {
      if (pos.slPrice === null) throw new Error("open position without a stop price");
      // GUARD — a GROWING modify must fit what will be held after this fill.
      const si0 = pos.slOrderId ? ordersRepo.getByBrokerOrderId(this.db, pos.slOrderId) : undefined;
      const heldAfter = filled - ordersRepo.exitedQty(this.db, pos.id);
      const cap = this.exitCapacity(pos, "S", { held: heldAfter, ...(si0 ? { exclude: si0.id } : {}) });
      if (filled - (si0?.filledQty ?? 0) > cap) {
        auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, filled, capacity: cap }), "P1", "alert:P1:exit_capacity_refused");
        throw new Error(`exit capacity: stop growth to ${filled} > ${cap}`);
      }
      await modify(pos.slOrderId, withInstrument(this.policyOf(pos).stop({ ...leg, level: pos.slPrice }), pos.instrument));
      const si = pos.slOrderId ? ordersRepo.getByBrokerOrderId(this.db, pos.slOrderId) : undefined;
      if (si) ordersRepo.setQty(this.db, si.id, filled, this.now()); // R1 review 2: intent follows the modify
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e;
      auditRepo.append(
        this.db,
        "error",
        JSON.stringify({ positionId: pos.id, held: pos.qty, filled, extra }),
        null,
        `partial_fill_growth_unprotected: ${errMsg(e)}`,
      );
      mark("partial.grow.error", { positionId: pos.id, extra, message: errMsg(e) });
      try {
        const flat = withInstrument(
          this.policyOf(pos).flatten({ symbol: pos.symbol, qty: extra, product: pos.product, positionSide: pos.side, mode: pos.mode, refPrice: avgPrice }),
          pos.instrument,
        );
        // Role X: the extra is NOT part of the position's quantity (held math / guard exclude it).
        const out = await this.placeFollowUp(pos.id, flat, "flatten.sent", false, { why: "partial_fill_growth_unprotected" }, undefined, { role: "X", entryFilled });
        if (out.kind === "placed") ordersRepo.markPlaced(this.db, out.intentId, out.placed.orderId, this.now());
        else throw out.error;
      } catch (e2) {
        if (e2 instanceof SimulatedCrash) throw e2;
        auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, extra }), null, `partial_fill_extra_flatten_failed: ${errMsg(e2)}`);
      }
      return;
    }
    if (pos.targetOrderId !== null && pos.targetPrice !== null) {
      try {
        await modify(pos.targetOrderId, withInstrument(this.policyOf(pos).target({ ...leg, level: pos.targetPrice }), pos.instrument));
        const ti = ordersRepo.getByBrokerOrderId(this.db, pos.targetOrderId);
        if (ti) ordersRepo.setQty(this.db, ti.id, filled, this.now());
      } catch (e) {
        if (e instanceof SimulatedCrash) throw e;
        auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, filled }), null, `partial_fill_target_not_grown: ${errMsg(e)}`);
      }
    }
    const today = this.today();
    const before = this.notional(pos, pos.qty * (pos.entryPrice ?? avgPrice));
    const after = this.notional(pos, filled * avgPrice);
    this.db.transaction(() => {
      positionsRepo.growFill(this.db, pos.id, filled, avgPrice);
      const day = dayStateRepo.ensureToday(this.db, today);
      if (pos.mode === "paper") {
        dayStateRepo.update(this.db, today, { paperDeployedCapital: day.paperDeployedCapital + after - before });
      } else {
        dayStateRepo.update(this.db, today, { deployedCapital: day.deployedCapital + after - before });
      }
    })();
    mark("position.grown", { positionId: pos.id, from: pos.qty, to: filled, avgPrice });
  }

  /**
   * Protective (SL or target) fill: cancel the OCO sibling (network, outside the tx), then
   * atomically close the position + apply the day-state money math + (SL only) the lockout.
   */
  private async onProtectiveFilled(
    pos: PositionRecord,
    filledOrderId: OrderId,
    exitFill: number,
    eod: boolean = false,
  ): Promise<void> {
    if (pos.entryPrice === null) {
      // An open row must have an entry price; a null is a corrupt row → shout, do not book.
      auditRepo.append(
        this.db,
        "error",
        JSON.stringify({ positionId: pos.id, filledOrderId }),
        null,
        "open_position_null_entry",
      );
      return;
    }

    const isStopOrder = filledOrderId === pos.slOrderId;
    // Batch B — an end-of-day square-off force-fill (PaperBroker tags it) is booked as 'eod'
    // with NO lockout, whichever protective order happened to be force-filled.
    const exitReason = eod ? "eod" : isStopOrder ? "stop_loss" : "target";
    const isStopLoss = exitReason === "stop_loss";
    const siblingOrderId = isStopOrder ? pos.targetOrderId : pos.slOrderId;

    // LONG: (exit − entry) × qty. SHORT: (entry − exit) × qty (side.ts).
    // R1 — the other leg may have executed part of the position earlier (a partial exit): this
    // fill closes the rest, and the P&L counts both parts.
    // R1 review 2 (M3) — every OTHER exit attempt's executed part counts (a replaced stop too);
    // this order's cumulative fill is the rest of the held quantity.
    const others = ordersRepo.exitFills(this.db, pos.id).filter((f) => f.brokerOrderId !== filledOrderId);
    const otherFilled = others.reduce((n, f) => n + f.qty, 0);
    const entry = pos.entryPrice;
    // MCX M1 — × the point value (absent = 1: EQ / NFO unchanged). FAIL-SAFE: unknown → the close is
    // booked with NO P&L (NULL): the day's P&L and halt are left untouched (as for any unknown P&L,
    // closeOpenRow), and P1 mcx_point_value_missing asks a human to book it.
    const pv = pointValueOf(pos.instrument);
    if (pv === null) this.notePointValueMissing(pos, "exit fill");
    const pnl: number | null =
      pv === null
        ? null
        : realizedPnl(pos.side, entry, exitFill, pos.qty - otherFilled, pv) +
          others.reduce((v, f) => v + realizedPnl(pos.side, entry, f.avgPrice, f.qty, pv), 0);
    const cost = this.notional(pos, pos.entryPrice * pos.qty);
    const closedAt = this.now();
    const today = this.today();

    this.fault("exit.after_fill");
    // 1. OCO: cancel the sibling protective order (NETWORK — kept OUTSIDE the tx; idempotent,
    //    best-effort). Guard the race where the sibling is already gone (also-filled/cancelled).
    if (siblingOrderId) {
      mark("oco.cancel.sent", { orderId: siblingOrderId });
      try {
        await this.broker.cancelOrder(siblingOrderId);
        mark("oco.cancel.ack", { orderId: siblingOrderId });
      } catch (e) {
        // sibling already terminal — nothing to do; the DB close below is the source of truth.
        mark("oco.cancel.error", { orderId: siblingOrderId, message: errMsg(e) });
      }
    }

    // R1a review H3 — a leg whose placement outcome stayed unknown may be live: find + cancel it.
    await this.sweepUnknownLegs(pos, ["S", "T"], filledOrderId);
    this.fault("exit.after_cancel");
    // 2. Atomic DB commit (C2): close + free capital + add P&L + maybe halt + (SL) lockout.
    const settings = settingsRepo.get(this.db);
    const positionId = pos.id;
    const symbol = pos.symbol;
    const mode = pos.mode;
    this.db.transaction(() => {
      positionsRepo.close(this.db, positionId, exitReason, pnl, closedAt);
      positionsRepo.markEodDoneIfSquaring(this.db, positionId); // R3b nit N1
      ordersRepo.markExitsDone(this.db, positionId, closedAt); // the legs are no longer working
      this.haltMcxIfValueUnknown(pos, today, closedAt);
      const day = dayStateRepo.ensureToday(this.db, today);
      // J.2 — branch on the position's mode so paper and live each maintain their own halt
      // + deployed-capital ledger. maxDailyLoss is a single threshold but is evaluated
      // independently per lane: a -₹X paper run-down trips paperHalted only; a -₹X live
      // run-down trips halted only. The single cap is fine for v1 — a per-lane cap is a
      // configuration concern operators can add later via the settings repo if needed.
      if (mode === "paper") {
        const newPnl = day.paperRealizedPnl + (pnl ?? 0);
        const halted =
          day.paperHalted || (pnl !== null && settings.maxDailyLoss > 0 && newPnl <= -settings.maxDailyLoss);
        dayStateRepo.update(this.db, today, {
          paperDeployedCapital: day.paperDeployedCapital - cost,
          paperRealizedPnl: newPnl,
          paperHalted: halted,
        });
      } else {
        const newRealizedPnl = day.realizedPnl + (pnl ?? 0);
        const halted =
          day.halted || (pnl !== null && settings.maxDailyLoss > 0 && newRealizedPnl <= -settings.maxDailyLoss);
        dayStateRepo.update(this.db, today, {
          deployedCapital: day.deployedCapital - cost,
          realizedPnl: newRealizedPnl,
          halted,
        });
      }
      // Re-entry lockout — stop-loss exits only (a target exit may re-enter, §6).
      //
      // K.5 (doc-only) — IMPORTANT: day_lockout is keyed `(date, symbol)` with NO mode
      // column. Cross-lane spillage on a mid-day mode flip is INTENTIONAL and fail-safe:
      // a paper SL today bars the symbol from BOTH paper AND live re-entries for the rest
      // of the day, and vice versa. The worst case is blocking a trade you wanted to
      // place — never leaking money or losing the lockout when an operator promotes a
      // symbol to live after a paper SL. The promote-to-live modal surfaces this to the
      // operator. To change to per-lane lockout, add a `mode` column to day_lockout,
      // migrate, and have decide() read the lane-specific list — that's a future-batch
      // change (out of scope for Batch K; see plan §K-out-of-scope).
      if (isStopLoss) {
        this.lockOut(today, pos);
      }
    })();
    mark("position.closed", { positionId, side: pos.side, mode: pos.mode, exitReason, exitPrice: exitFill, pnl });
    this.exitSettled(positionId);
  }

  /**
   * Flatten a just-filled (priced) entry that we could not protect: close the qty with the
   * policy's flatten order (v1: market SELL for a long; market BUY for a short),
   * then atomically close the row `protect_failed`. The flatten SELL is a network call kept
   * outside the close tx; if it ALSO fails we still mark the row closed protect_failed (the
   * reconciler is the backstop) and shout extra-loudly — the worst outcome is a flat-but-
   * recorded position, never a silently-naked one.
   */
  private async flatten(original: PositionRecord, fillPrice: number, why: string): Promise<void> {
    // R1 review (F3) — a PARTLY filled entry is cancelled first, and the FINAL filled quantity is
    // flattened. If the cancel loses the race, later entry fills are flattened as they arrive
    // (lateEntryFill) — never ignored.
    let pos = original;
    const entryId = this.entryOrderIdOf(pos.id);
    if (entryId && pos.qty < pos.entryQty) {
      const gone = await this.cancelProven(entryId, "NORMAL", pos.mode);
      if (gone.filledQty !== undefined && gone.filledQty > pos.qty) pos = { ...pos, qty: gone.filledQty };
      mark("entry.cancelled_for_flatten", { positionId: pos.id, proven: gone.proven, filled: pos.qty });
    }
    const closedAt = this.now();
    let flattenOrderId: OrderId | null = null;
    let flattenIntentId: number | null = null;
    let refused = false;
    try {
      const flattenSpec = withInstrument(
        this.policyOf(pos).flatten({
          symbol: pos.symbol,
          qty: pos.qty,
          product: pos.product,
          positionSide: pos.side,
          mode: pos.mode, // the position's lane, never a fresh lookup
          ...(fillPrice > 0 ? { refPrice: fillPrice } : {}),
        }),
        pos.instrument, // the position's contract, never a fresh symbol lookup
      );
      // Adopted if found by tag. R1a review M1: proven absent while the broker still holds the
      // position → re-sent ONCE (attempt bumped), after re-checking the net position.
      const flatPos = pos;
      const out = await this.placeFollowUp(pos.id, flattenSpec, "flatten.sent", true, { why }, () => this.resendFlattenCheck(flatPos), { held: pos.qty });
      if (out.kind === "unresolved" && out.reason === "capacity") refused = true;
      if (out.kind !== "placed") throw out.error;
      flattenOrderId = out.placed.orderId;
      flattenIntentId = out.intentId;
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e;
      mark("flatten.error", { message: errMsg(e) });
      auditRepo.append(
        this.db,
        "error",
        JSON.stringify({ positionId: pos.id, symbol: pos.symbol, qty: pos.qty, why }),
        null,
        `flatten_sell_failed: ${errMsg(e)}`,
      );
    }
    if (refused) {
      // GUARD — another exit (an unresolved stop) may still be working: a flatten next to it could
      // open a reverse position. Hold the row (pending, P1) for the supervisor.
      auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, qty: pos.qty, why }), "P1", "alert:P1:flatten_refused_hold");
      return;
    }
    if (flattenOrderId === null && (await this.brokerMayHold(pos)) && original.status === "pending") {
      // R1 final (L3) — the flatten failed (definitely, or unresolved) while the broker holds the
      // quantity (or we cannot tell): closing the row would contradict H3. HOLD it pending, P1; the
      // supervisor's next pass re-protects it (or the naked deadline flattens it again).
      auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, qty: pos.qty, why }), "P1", "alert:P1:flatten_failed_hold");
      mark("flatten.failed_hold", { positionId: pos.id, why });
      return;
    }
    if (flattenOrderId !== null) mark("flatten.ack", { orderId: flattenOrderId, positionSide: pos.side });
    // Record the position closed (protect_failed) regardless of the SELL outcome so it never
    // lingers as an unprotected `pending`/`open` row. Only touches a still-`pending` row.
    // Persist the flatten order id so the reconciler settles THIS row from THIS order's fill.
    this.db.transaction(() => {
      if (flattenIntentId !== null && flattenOrderId !== null) {
        ordersRepo.markPlaced(this.db, flattenIntentId, flattenOrderId, closedAt);
      }
      positionsRepo.closeUnprotected(this.db, pos.id, fillPrice, closedAt, flattenOrderId, pos.qty);
      ordersRepo.markExitsDone(this.db, pos.id, closedAt);
      this.haltMcxIfValueUnknown(pos, this.today(), closedAt);
    })();
    auditRepo.append(
      this.db,
      "order",
      JSON.stringify({ positionId: pos.id, symbol: pos.symbol, qty: pos.qty, side: pos.side, fillPrice, why }),
      "FLATTEN",
      "protect_failed",
    );
    mark("position.closed", { positionId: pos.id, side: pos.side, mode: pos.mode, exitReason: "protect_failed", why });
  }

  /**
   * I4: a filled entry with no usable avgPrice. We cannot price it (so cannot set a stop),
   * cannot book P&L. Flatten on a best-effort basis and shout. We pass entry_price = 0 to the
   * close (price unknown); the reconciler corrects it from the broker trade book later.
   */
  private async flattenUnpriceableEntry(pos: PositionRecord): Promise<void> {
    auditRepo.append(
      this.db,
      "error",
      JSON.stringify({ positionId: pos.id, symbol: pos.symbol, qty: pos.qty }),
      null,
      "entry_fill_no_price",
    );
    // Decided (lead, R1 follow-up): exiting beats protecting at a guessed price — flatten, loudly.
    auditRepo.append(
      this.db,
      "error",
      JSON.stringify({
        positionId: pos.id,
        symbol: pos.symbol,
        qty: pos.qty,
        reason: "filled entry with no usable price",
        checked: ["the order update (avgPrice missing or 0)", "the order book (averageprice)", "the trade book (fillprice)"],
      }),
      "P1",
      "alert:P1:entry_unpriced_flattened",
    );
    await this.flatten(pos, 0, "entry_fill_no_price");
  }

  /**
   * F1 — the equity snapshot for `symbol` from the injected instrument source, or null (no source,
   * or the symbol is unknown to it — the broker then fails the order exactly as v1 did).
   */
  private equitySnapshotFor(symbol: string): ContractSnapshot | null {
    const src = this.opts.instruments;
    if (!src) return null;
    try {
      return equitySnapshot(symbol, src.resolve(symbol));
    } catch {
      return null;
    }
  }

  /** R1 final (L3) — does the broker (still) hold `pos`'s quantity? Unreadable → true (assume so). */
  private async brokerMayHold(pos: PositionRecord): Promise<boolean> {
    try {
      const net = await this.broker.listOpenPositions(pos.mode, { timeoutMs: 2000 });
      const held = net
        .filter((p) => p.symbol === pos.symbol && !p.holdingSale && (p.side ?? "LONG") === pos.side)
        .reduce((n, p) => n + p.qty, 0);
      return held >= pos.qty;
    } catch {
      return true;
    }
  }

  /**
   * R1 final (L4) — settle an `unknown` intent from the supervisor pass snapshot (one read: tag,
   * trade book, net check). Used for role X, which no other flow re-examines.
   */
  async resolveUnknownIntent(intentId: number, book: readonly BrokerOrder[]): Promise<Resolution["kind"]> {
    const intent = ordersRepo.getById(this.db, intentId);
    if (!intent || intent.state !== "unknown") return "unresolved";
    const run = async () => (await this.resolveIntent(intentId, { book })).kind;
    return intent.positionId !== null ? this.withLock(intent.positionId, run) : run();
  }

  /** R1 final (L2) — the instrument source's tick for `symbol` (undefined: no source / unknown). */
  // ── F3 review HIGH-2 / HIGH-3 / MEDIUM-6 — the exit watchdog's steps (src/execution/exitWatchdog.ts
  //    decides WHEN; these run under the position lock and decide nothing about time) ─────────────

  /**
   * F4 (review L3) — a position's protective levels from its fill. A row with a persisted POINTS exit
   * spec: protectiveLevels(side, fill, spec, the snapshot tick) — never slPct / targetPct. Anything
   * else: the legacy % form, byte for byte. Throws on an unusable spec (the caller fails closed).
   */
  private levelsOf(pos: PositionRecord, fill: number): { slLevel: number; targetLevel: number } {
    // v3 — an EQUITY row may carry a persisted exit spec too (a points stop, maybe no target). A row
    // without one (every pre-v3 equity row) reads null and keeps the legacy % form, byte for byte.
    const exit = positionsRepo.exitSpecOf(this.db, pos.id);
    if (exit && (exit.mode === "points" || exit.noTarget === true)) return protectiveLevels(pos.side, fill, exit, pos.instrument?.tickSize ?? this.tickOf(pos.symbol));
    return protectiveLevels(pos.side, fill, pos.slPct!, pos.targetPct!);
  }

  /**
   * F4 — what a position adds to / frees from the legacy day_state "deployed" counter. A FUTURES
   * position holds its MARGIN (capital_charge), counted from the rows (positionsRepo.deployedCapital);
   * its notional never enters the counter. Equity: the notional, exactly as before.
   */
  private notional(pos: PositionRecord, amount: number): number {
    return pos.instrument?.kind === "FUT" ? 0 : amount;
  }

  /**
   * F4 (review M4) — the day lockout after a stop-loss: the symbol, and for a FUTURE its UNDERLYING
   * too, so every config on that index (another chart, the next contract) is locked out today.
   */
  private lockOut(today: string, pos: PositionRecord): void {
    lockoutRepo.add(this.db, today, pos.symbol);
    // F4 review low 3 — the underlying under its namespaced key (never a bare name).
    // MCX M7 — an MCX contract locks FUT:MCX:<u> (M4's key; the engine honours it and the legacy FUT:<u>);
    // NFO keeps FUT:<u>.
    if (pos.instrument?.kind === "FUT" && pos.instrument.underlying) lockoutRepo.add(this.db, today, lockoutKeyFor(pos.instrument.underlying, pos.instrument.exchange));
  }

  /** F4 — the warm LTP of a futures contract by its feed label, or null. */
  private contractQuote(instrument: ContractSnapshot): number | null {
    try {
      const q = this.broker.getLtp(`${instrument.exchange}:${instrument.token}`);
      return Number.isFinite(q) && q > 0 ? q : null;
    } catch {
      return null;
    }
  }

  /** The FRESH quote of a position's own contract (FUT: its feed label; EQ: the symbol), or undefined. */
  private freshQuote(pos: PositionRecord): number | undefined {
    const i = pos.instrument;
    // MCX M1 — any futures segment (NFO, MCX) quotes its contract's key label.
    const label = i && segmentOf(i) !== "NSE_EQ" ? `${i.exchange}:${i.token}` : pos.symbol;
    try {
      const q = this.broker.getLtp(label);
      return Number.isFinite(q) && q > 0 ? q : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * HIGH-2 — one step of the SL-L gap-through rule for an open position (kind-agnostic: any stop
   * placed as STOPLOSS_LIMIT; an SL-M is never touched). The LTP beyond the trigger for
   * ≥ gapThroughS while the stop is working → modify its limit to the policy's marketable exit
   * price (≤ maxAttempts times, each re-arming the clock); exhausted, or a limit the exchange's SL-L
   * gap cap cannot reach, or a policy with no LIMIT exit → gapFlatten. `blocked` (SmartAPI's entry
   * block, live) → nothing is sent.
   */
  async checkGappedStop(
    positionId: number,
    opts: { gapThroughS: number; maxAttempts: number; blocked?: boolean; flattenAttempts?: number },
  ): Promise<GapStep> {
    return this.withLock(positionId, async () => {
      let pos = positionsRepo.getById(this.db, positionId);
      if (!pos || pos.status !== "open") return { kind: "none" };
      let st = exitWatchRepo.gap(this.db, positionId);
      // Round 3 — an escalation in progress is settled from the BOOK every pass: a flatten still
      // working → wait; it ended unfilled → the stop is re-armed now; a stop is back → the normal
      // cycle resumes on it; nothing was ever sent (a crash) → the flatten is sent now.
      if (st.state === "flattening") {
        if (opts.blocked) return { kind: "blocked" };
        const settled = await this.settleGapFlatten(pos, opts.flattenAttempts ?? DEFAULT_STOP_FLATTEN_ATTEMPTS);
        if (settled !== null) return settled;
        pos = positionsRepo.getById(this.db, positionId)!;
        st = exitWatchRepo.gap(this.db, positionId);
      }
      if (!pos.slOrderId || pos.slPrice === null) return { kind: "none" };
      const intent = ordersRepo.getByBrokerOrderId(this.db, pos.slOrderId);
      if (!intent || intent.kind !== "STOPLOSS_LIMIT") return { kind: "none" };
      const q = this.freshQuote(pos);
      if (q === undefined) return { kind: "no_price" };
      const beyond = pos.side === "SHORT" ? q >= pos.slPrice : q <= pos.slPrice;
      const now = this.now();
      if (!beyond) {
        if (st.seenAt) exitWatchRepo.setGapSeen(this.db, positionId, null);
        return { kind: "none" };
      }
      if (!st.seenAt) {
        exitWatchRepo.setGapSeen(this.db, positionId, now);
        return { kind: "watching" };
      }
      if (now.getTime() - Date.parse(st.seenAt) < opts.gapThroughS * 1000) return { kind: "watching" };
      if (opts.blocked) return { kind: "blocked" };
      const o = await this.readOrder(pos.mode, pos.slOrderId);
      if (!o || o.status !== "open" || this.heldQty(pos) <= 0) return { kind: "not_working", status: o?.status ?? null }; // the fill handler / supervisor own it

      const leg = { symbol: pos.symbol, qty: intent.qty, product: pos.product, positionSide: pos.side, mode: pos.mode };
      let exit: OrderSpec | undefined;
      try {
        exit = this.policyOf(pos).flatten(leg);
      } catch {
        exit = undefined;
      }
      const limit = exit?.kind === "LIMIT" ? exit.limitPrice : undefined;
      const reachable = limit !== undefined && this.withinSlLimitGap(pos, pos.slPrice, limit);
      const exhausted = st.flattens >= (opts.flattenAttempts ?? DEFAULT_STOP_FLATTEN_ATTEMPTS);
      if (exhausted) return this.repriceKeptStop(pos, intent, exit, limit, st.flattens, now);
      if (reachable && st.reprices < opts.maxAttempts) {
        const base = this.policyOf(pos).stop({ ...leg, level: pos.slPrice });
        const spec = withInstrument({ ...base, limitPrice: limit, ...(exit!.limitRounding ? { limitRounding: exit!.limitRounding } : {}) }, pos.instrument);
        let error: string | null = null;
        try {
          if (!this.broker.modifyOrder) throw new Error("the broker cannot modify orders");
          const placed = await this.broker.modifyOrder(pos.slOrderId, spec);
          exitWatchRepo.markRepriced(this.db, intent.id, placed.limitPrice ?? limit, now);
        } catch (e) {
          error = errMsg(e);
        }
        const attempt = exitWatchRepo.bumpStopReprices(this.db, positionId, now);
        auditRepo.append(
          this.db,
          error === null ? "order" : "error",
          JSON.stringify({ positionId, orderId: pos.slOrderId, attempt, trigger: pos.slPrice, quote: q, limit, error }),
          "REPRICE",
          error === null ? "stop_repriced" : "stop_reprice_failed",
        );
        return { kind: "repriced", attempt, ok: error === null };
      }
      return this.gapFlatten(pos, q, limit === undefined ? "no_limit_exit" : reachable ? "attempts_exhausted" : "gap_cap");
    });
  }

  /**
   * Review nit 2 — the flattens are used up: the stop is KEPT, and its limit is still repriced with a
   * MODIFY only (a modify can never double-exit; it lets the stop fill if the market comes back):
   * the marketable exit price, clamped inside the exchange's SL-L gap cap; at most once per
   * gap-through window (the clock restarts on each modify), and only when it moves the limit by at
   * least a tick. No further flatten. Under the lock.
   */
  private async repriceKeptStop(
    pos: PositionRecord,
    intent: OrderIntentRecord,
    exit: OrderSpec | undefined,
    limit: number | undefined,
    flattens: number,
    now: Date,
  ): Promise<GapStep> {
    if (limit === undefined || pos.slPrice === null || !pos.slOrderId || !this.broker.modifyOrder) return { kind: "exhausted", flattens, repriced: false };
    const kept = this.clampToSlLimitGap(pos, pos.slPrice, limit, intent.side);
    const tick = pos.instrument?.tickSize && pos.instrument.tickSize > 0 ? pos.instrument.tickSize : 0.05;
    if (intent.limitPrice !== null && Math.abs(kept - intent.limitPrice) < tick) return { kind: "exhausted", flattens, repriced: false };
    const leg = { symbol: pos.symbol, qty: intent.qty, product: pos.product, positionSide: pos.side, mode: pos.mode };
    const base = this.policyOf(pos).stop({ ...leg, level: pos.slPrice });
    const spec = withInstrument({ ...base, limitPrice: kept, ...(exit?.limitRounding ? { limitRounding: exit.limitRounding } : {}) }, pos.instrument);
    let error: string | null = null;
    try {
      const placed = await this.broker.modifyOrder(pos.slOrderId, spec);
      exitWatchRepo.markRepriced(this.db, intent.id, placed.limitPrice ?? kept, now);
    } catch (e) {
      error = errMsg(e);
    }
    const attempt = exitWatchRepo.bumpStopReprices(this.db, pos.id, now);
    auditRepo.append(
      this.db,
      error === null ? "order" : "error",
      JSON.stringify({ positionId: pos.id, orderId: pos.slOrderId, attempt, trigger: pos.slPrice, limit: kept, wanted: limit, error }),
      "REPRICE",
      error === null ? "stop_repriced_kept" : "stop_reprice_failed",
    );
    return { kind: "exhausted", flattens, repriced: error === null };
  }

  /**
   * The nearest limit to `limit` the exchange's SL-L gap cap allows. MCX M1 — the cap is the position's
   * SEGMENT's (NFO: 2%; equity: none known; MCX M6: MCX_SL_LIMIT_GAP_MAX_PCT, 2%, UNVERIFIED).
   */
  private clampToSlLimitGap(pos: PositionRecord, trigger: number, limit: number, side: "BUY" | "SELL"): number {
    const cap = this.slLimitGapCap(pos);
    if (cap === null) return limit;
    const tick = pos.instrument!.tickSize > 0 ? pos.instrument!.tickSize : 0;
    const room = (trigger * cap) / 100 - tick;
    return side === "SELL" ? Math.max(limit, trigger - room) : Math.min(limit, trigger + room);
  }

  /** The exchange's SL-L gap cap (NFO: ≤ 2% of the trigger, one tick of rounding margin). Equity: no cap known. */
  private withinSlLimitGap(pos: PositionRecord, trigger: number, limit: number): boolean {
    const cap = this.slLimitGapCap(pos);
    if (cap === null) return true;
    const tick = pos.instrument!.tickSize > 0 ? pos.instrument!.tickSize : 0;
    return Math.abs(limit - trigger) + tick <= (trigger * cap) / 100;
  }

  /**
   * MCX M1 — FAIL-SAFE: a ₹ computation was refused because the position's point value is unknown (an
   * MCX row without its pair). P1 mcx_point_value_missing, once per position (the same marker the
   * supervisor and the square-off use).
   */
  private notePointValueMissing(pos: PositionRecord, where: string): void {
    const seen = `seen:${pointValueMissingKey(pos.id)}`;
    if (this.db.query<{ id: number }, [string]>("SELECT id FROM audit_log WHERE reason = ? LIMIT 1").get(seen)) return;
    const charge = this.db.query<{ c: number | null }, [number]>("SELECT capital_charge AS c FROM positions WHERE id = ?").get(pos.id)?.c ?? null;
    const payload = {
      positionId: pos.id, symbol: pos.symbol, mode: pos.mode, status: pos.status, where,
      instrument: pos.instrument ? `${pos.instrument.exchange}:${pos.instrument.token}` : null,
      pointValue: pos.instrument?.pointValue ?? null, qtyUnit: pos.instrument?.qtyUnit ?? null,
      message: pointValueMissingMessage(pos.mode, charge !== null),
    };
    auditRepo.append(this.db, "decision", JSON.stringify(payload), "SEEN", seen);
    auditRepo.append(this.db, "error", JSON.stringify(payload), "P1", `alert:P1:${POINT_VALUE_MISSING}`);
  }

  /**
   * MCX M1 — FAIL-SAFE, scoped (lead decision, 3 Dec 2026): a position CLOSING with its P&L unknown
   * because its MCX point value is missing — we cannot know whether the daily loss limit was breached,
   * so assume it was: halt new entries in this lane's MCX segment for the rest of the IST day, and page
   * P1 mcx_pnl_unknown_halt naming the position (once per position). Inside the close's transaction.
   * Any other unknown-P&L close (NSE / NFO, or a known MCX value) keeps today's rule: no halt.
   */
  private haltMcxIfValueUnknown(pos: PositionRecord, today: string, at: Date): void {
    if (!pos.instrument || segmentOf(pos.instrument) !== "MCX_FUT" || pointValueOf(pos.instrument) !== null) return;
    segmentHaltRepo.set(this.db, today, pos.mode, "MCX_FUT", "mcx_pnl_unknown", pos.id, at);
    const seen = `seen:${MCX_PNL_UNKNOWN_HALT}:${pos.id}`;
    if (this.db.query<{ id: number }, [string]>("SELECT id FROM audit_log WHERE reason = ? LIMIT 1").get(seen)) return;
    const payload = {
      positionId: pos.id, symbol: pos.symbol, lane: pos.mode, segment: "MCX_FUT", date: today,
      instrument: `${pos.instrument.exchange}:${pos.instrument.token}`,
      message: `closed with its P&L UNKNOWN (no ₹ per point): the daily loss limit may have been breached, so new MCX entries in the ${pos.mode} lane are halted for the rest of ${today} — book its P&L by hand`,
    };
    auditRepo.append(this.db, "decision", JSON.stringify(payload), "SEEN", seen);
    auditRepo.append(this.db, "error", JSON.stringify(payload), "P1", `alert:P1:${MCX_PNL_UNKNOWN_HALT}`);
  }

  /** The position's segment's SL-L gap cap (%), or null — always null without a stored contract. */
  private slLimitGapCap(pos: PositionRecord): number | null {
    return pos.instrument ? profileOf(pos.instrument).slLimitGapMaxPct : null;
  }

  /**
   * HIGH-2 — a gapped-through stop that repricing could not fill: price the exit FIRST (round 3: an
   * unpriceable exit cancels nothing), then cancel the target, then the stop (both proven; a leg that
   * executed meanwhile is booked as its own fill), then ONE LIMIT flatten (role F) of what is held
   * (sendGapFlatten). Its fill books a STOP-LOSS (lockout) — see closeGapFlattened. Under the lock.
   */
  private async gapFlatten(pos: PositionRecord, quote: number, why: string): Promise<GapStep> {
    try {
      this.policyOf(pos).flatten({ symbol: pos.symbol, qty: this.heldQty(pos), product: pos.product, positionSide: pos.side, mode: pos.mode });
    } catch (e) {
      return { kind: "unpriceable", message: errMsg(e) };
    }
    exitWatchRepo.setGapState(this.db, pos.id, "flattening");
    exitWatchRepo.setFlattenIntent(this.db, pos.id, null);
    for (const kind of ["target", "stop"] as const) {
      const cur = positionsRepo.getById(this.db, pos.id)!;
      if (cur.status !== "open") return { kind: "closed" };
      const legId = kind === "stop" ? cur.slOrderId : cur.targetOrderId;
      if (!legId) continue;
      const intent = ordersRepo.getByBrokerOrderId(this.db, legId);
      const gone = await this.cancelProven(legId, kind === "stop" ? "STOPLOSS" : "NORMAL", cur.mode);
      const legQty = intent?.qty ?? this.heldQty(cur);
      if (gone.filledQty !== undefined && gone.filledQty >= legQty && gone.avgPrice !== undefined) {
        if (intent && gone.filledQty > intent.filledQty) ordersRepo.recordLegFill(this.db, intent.id, gone.filledQty, gone.avgPrice, this.now());
        await this.onProtectiveFilled(cur, legId, gone.avgPrice);
        exitWatchRepo.setGapState(this.db, pos.id, "done");
        return { kind: "closed" };
      }
      if (intent && gone.filledQty !== undefined && gone.filledQty > intent.filledQty) {
        ordersRepo.recordLegFill(this.db, intent.id, gone.filledQty, gone.avgPrice ?? null, this.now());
      }
      if (!gone.proven) {
        // Not proven gone: it stays counted (never a second exit). Back to the normal cycle; the
        // supervisor re-checks the leg and the next tick re-detects the gap.
        exitWatchRepo.resetGap(this.db, pos.id);
        return { kind: "cancel_unproven", orderId: legId, why };
      }
      if (intent) ordersRepo.markDone(this.db, intent.id, this.now(), `cancelled: stop gapped through (${why})`);
      positionsRepo.clearLeg(this.db, pos.id, kind);
    }
    return this.sendGapFlatten(positionsRepo.getById(this.db, pos.id)!, `${why} @ ${quote}`);
  }

  /**
   * Round 3 — send the escalation's flatten (role F) of what is held, through the guard, and check
   * the book once at once: an order the exchange already rejected re-arms the stop now. Under the lock.
   */
  private async sendGapFlatten(cur: PositionRecord, why: string): Promise<GapStep> {
    this.fault("gap.before_flatten");
    const held = this.heldQty(cur);
    if (held <= 0) {
      this.closeGapFlattened(cur.id, null);
      return { kind: "closed" };
    }
    const attempt = exitWatchRepo.bumpFlattens(this.db, cur.id);
    let spec: OrderSpec;
    try {
      spec = withInstrument(this.policyOf(cur).flatten({ symbol: cur.symbol, qty: held, product: cur.product, positionSide: cur.side, mode: cur.mode }), cur.instrument);
    } catch (e) {
      return this.gapFlattenEnded(cur, `${why}; no price: ${errMsg(e)}`, attempt);
    }
    const snap = cur;
    const out = await this.placeFollowUp(cur.id, spec, "flatten.sent", true, { why: "stop_gapped_through" }, () => this.resendFlattenCheck(snap), { role: "F" });
    const f = ordersRepo.latestForRole(this.db, cur.id, "F");
    if (f) exitWatchRepo.setFlattenIntent(this.db, cur.id, f.id);
    if (out.kind === "placed") {
      ordersRepo.markPlaced(this.db, out.intentId, out.placed.orderId, this.now());
      auditRepo.append(this.db, "order", JSON.stringify({ positionId: cur.id, qty: held, orderId: out.placed.orderId, attempt, why }), "FLATTEN", "stop_gap_flatten_sent");
      // Verify once: an exchange reject (LPP, RMS) shows in the book at once — never wait a pass naked.
      const o = await this.readOrder(cur.mode, out.placed.orderId);
      if (o && o.status !== "open" && (o.filledQty ?? (o.status === "complete" ? held : 0)) < held) {
        const intent = ordersRepo.getById(this.db, out.intentId)!;
        if ((o.filledQty ?? 0) > intent.filledQty) ordersRepo.recordLegFill(this.db, intent.id, o.filledQty!, o.avgPrice ?? null, this.now());
        ordersRepo.markDone(this.db, intent.id, this.now(), `gap flatten ${o.status}`);
        return this.gapFlattenEnded(positionsRepo.getById(this.db, cur.id)!, `${why}; flatten ${o.status}`, attempt);
      }
      return { kind: "flattening_sent", orderId: out.placed.orderId, qty: held, why, attempt };
    }
    // Unknown: it may be live — it counts as working (the guard refuses a stop next to it) until resolved.
    if (out.kind === "unresolved") return { kind: "unresolved", reason: `${out.reason}: ${errMsg(out.error)}`, why };
    return this.gapFlattenEnded(cur, `${why}; ${errMsg(out.error)}`, attempt);
  }

  /**
   * Round 3 — settle an escalation in progress from the book (under the lock). Returns the step, or
   * null when the row is back to the normal cycle (a stop is working again).
   */
  private async settleGapFlatten(pos: PositionRecord, flattenAttempts: number): Promise<GapStep | null> {
    const st = exitWatchRepo.gap(this.db, pos.id);
    // The escalation's flatten: the recorded one, else one of this row still working in the DB (a
    // crash between its write-ahead and the recording).
    let f =
      (st.flattenIntent !== null ? ordersRepo.getById(this.db, st.flattenIntent) : undefined) ??
      ordersRepo
        .listForPosition(this.db, pos.id)
        .filter((i) => i.role === "F" && (i.state === "intent" || i.state === "unknown" || i.state === "placed") && i.filledQty < i.qty)
        .at(-1);
    if (f && st.flattenIntent === null) exitWatchRepo.setFlattenIntent(this.db, pos.id, f.id);
    if (f && (f.state === "intent" || f.state === "unknown")) {
      const r = await this.resolveIntent(f.id);
      if (r.kind === "unresolved") return { kind: "flattening" };
      f = ordersRepo.getById(this.db, f.id) ?? f;
    }
    if (f && f.state === "placed" && f.brokerOrderId) {
      const o = await this.readOrder(pos.mode, f.brokerOrderId);
      if (!o) return { kind: "flattening" }; // unreadable: still counted as working
      const filled = o.status === "complete" ? (o.filledQty ?? f.qty) : (o.filledQty ?? 0);
      if (filled > f.filledQty) ordersRepo.recordLegFill(this.db, f.id, filled, o.avgPrice ?? null, this.now());
      if (o.status === "open") return { kind: "flattening" };
      ordersRepo.markDone(this.db, f.id, this.now(), `gap flatten ${o.status}`);
    }
    if (this.closeGapFlattened(pos.id, f?.brokerOrderId ?? null)) return { kind: "closed" };
    const cur = positionsRepo.getById(this.db, pos.id)!;
    if (cur.status !== "open") return { kind: "closed" };
    if (cur.slOrderId) {
      // A stop is back (the supervisor re-armed it, or a crash came before its cancel): resume the
      // normal cycle on it — it is repriced / escalated again like any gapped SL-L.
      exitWatchRepo.resetGap(this.db, pos.id);
      return null;
    }
    if (!f) {
      // The escalation never sent its flatten (a crash after the cancels): send it now.
      if (st.flattens >= flattenAttempts) return this.gapFlattenEnded(cur, "flatten attempts exhausted before a restart", st.flattens);
      return this.sendGapFlatten(cur, "resumed after a restart");
    }
    // The flatten ended unfilled (rejected / cancelled): re-arm now; a fresh cycle may escalate again.
    return this.gapFlattenEnded(cur, `flatten ${f.state}`, st.flattens);
  }

  /** Round 3 — an escalation that did not close the row: re-arm the stop (and target) now, back to the normal cycle. */
  private async gapFlattenEnded(pos: PositionRecord, message: string, attempt: number): Promise<GapStep> {
    exitWatchRepo.resetGap(this.db, pos.id);
    const cur = positionsRepo.getById(this.db, pos.id)!;
    if (cur.status !== "open") return { kind: "closed" };
    const r = cur.slOrderId && cur.targetOrderId ? { rearmed: 0 } : await this.rearmUnlocked(cur, { stop: !cur.slOrderId, target: !cur.targetOrderId });
    return { kind: "flatten_failed", message, rearmed: r.rearmed, attempt };
  }

  /** A gap flatten closed everything held: book a STOP-LOSS (with its lockout). */
  private closeGapFlattened(positionId: number, orderId: OrderId | null): boolean {
    const pos = positionsRepo.getById(this.db, positionId);
    if (!pos || pos.status !== "open" || this.heldQty(pos) > 0) return false;
    const priced = ordersRepo.exitFills(this.db, pos.id).reduce((n, f) => n + f.qty, 0);
    const pnl = priced === ordersRepo.exitedQty(this.db, pos.id) ? this.exitPnl(pos, null) : null;
    this.closeOpenRow(pos, "stop_loss", pnl, orderId);
    this.lockOut(this.today(), pos);
    exitWatchRepo.setGapState(this.db, positionId, "done");
    auditRepo.append(this.db, "order", JSON.stringify({ positionId, symbol: pos.symbol, pnl, orderId }), "EXIT", "stop_gap_flatten_closed");
    return true;
  }

  /**
   * Review nit 3 — under the lock: settle this row's gap flatten(s) that the supervisor's book shows
   * terminal and under-filled (record what filled, mark done), so the exit-capacity guard lets the
   * supervisor re-arm the stop. A no-op outside an escalation. The supervisor calls it before
   * squareOffOwnsProtection.
   */
  async settleGapFlattenFromBook(positionId: number, book: ReadonlyMap<OrderId, BrokerOrder>): Promise<void> {
    if (exitWatchRepo.gap(this.db, positionId).state !== "flattening") return;
    await this.withLock(positionId, async () => {
      if (exitWatchRepo.gap(this.db, positionId).state !== "flattening") return;
      for (const i of ordersRepo.listForPosition(this.db, positionId)) {
        if (i.role !== "F" || i.state !== "placed" || !i.brokerOrderId || i.filledQty >= i.qty) continue;
        const o = book.get(i.brokerOrderId);
        if (!o || o.status === "open") continue;
        const filled = o.status === "complete" ? (o.filledQty ?? i.qty) : (o.filledQty ?? 0);
        if (filled > i.filledQty) ordersRepo.recordLegFill(this.db, i.id, filled, o.avgPrice ?? null, this.now());
        if (filled < i.qty) ordersRepo.markDone(this.db, i.id, this.now(), `gap flatten ${o.status} (book)`);
      }
    });
  }

  /**
   * HIGH-2 / round 3 — a gap flatten of this row is working (the supervisor must not re-arm next to
   * it). With the supervisor's book snapshot, a flatten the book shows TERMINAL and under-filled is
   * NOT in flight (as for a square-off) — the row is then naked and handled like any other.
   */
  private gapFlattenInFlight(positionId: number, book?: ReadonlyMap<OrderId, BrokerOrder>): boolean {
    if (exitWatchRepo.gap(this.db, positionId).state !== "flattening") return false;
    let inFlight = false;
    for (const i of ordersRepo.listForPosition(this.db, positionId)) {
      if (i.role !== "F" || i.filledQty >= i.qty) continue;
      if (i.state === "intent" || i.state === "unknown") {
        inFlight = true;
        continue;
      }
      if (i.state !== "placed") continue;
      const o = book && i.brokerOrderId ? book.get(i.brokerOrderId) : undefined;
      // Pure (review nit 3): the book's terminal, under-filled flatten is simply not in flight; the
      // write that settles it is settleGapFlattenFromBook, a locked step the supervisor runs first.
      if (o && o.status !== "open" && (o.status === "complete" ? (o.filledQty ?? i.qty) : (o.filledQty ?? 0)) < i.qty) continue;
      inFlight = true;
    }
    return inFlight;
  }

  /**
   * HIGH-3 — one step for a working exit LIMIT (role Q or F) of an open position: no longer
   * marketable against the FRESH quote for ≥ afterS (since it was placed / last repriced) → modify
   * it to the policy's marketable exit price, at most maxAttempts times (then "exhausted"). The
   * caller enforces the live deadline margin and SmartAPI's block.
   */
  async repriceExit(positionId: number, intentId: number, opts: { afterS: number; maxAttempts: number }): Promise<ExitStep> {
    return this.withLock(positionId, async () => {
      const pos = positionsRepo.getById(this.db, positionId);
      const intent = ordersRepo.getById(this.db, intentId);
      if (!pos || pos.status !== "open" || !intent || intent.positionId !== positionId) return { kind: "none" };
      if ((intent.role !== "Q" && intent.role !== "F") || intent.kind !== "LIMIT" || intent.state !== "placed" || !intent.brokerOrderId) return { kind: "none" };
      if (intent.filledQty >= intent.qty) return { kind: "none" };
      const st = exitWatchRepo.reprice(this.db, intentId);
      const now = this.now();
      if (now.getTime() - Date.parse(st.repricedAt ?? intent.createdAt) < opts.afterS * 1000) return { kind: "none" };
      const q = this.freshQuote(pos);
      if (q === undefined || intent.limitPrice === null) return { kind: "no_price" };
      const marketable = intent.side === "SELL" ? intent.limitPrice <= q : intent.limitPrice >= q;
      if (marketable) return { kind: "none" };
      if (st.reprices >= opts.maxAttempts) return { kind: "exhausted", reprices: st.reprices };
      const o = await this.readOrder(pos.mode, intent.brokerOrderId);
      if (!o || o.status !== "open") return { kind: "none" };
      let spec: OrderSpec;
      try {
        spec = withInstrument(this.policyOf(pos).flatten({ symbol: pos.symbol, qty: intent.qty, product: pos.product, positionSide: pos.side, mode: pos.mode }), pos.instrument);
      } catch {
        return { kind: "no_price" };
      }
      if (spec.kind !== "LIMIT" || !this.broker.modifyOrder) return { kind: "none" };
      let error: string | null = null;
      try {
        const placed = await this.broker.modifyOrder(intent.brokerOrderId, spec);
        exitWatchRepo.markRepriced(this.db, intentId, placed.limitPrice ?? spec.limitPrice ?? null, now);
      } catch (e) {
        error = errMsg(e);
        exitWatchRepo.markRepriced(this.db, intentId, null, now);
      }
      auditRepo.append(
        this.db,
        error === null ? "order" : "error",
        JSON.stringify({ positionId, intentId, role: intent.role, orderId: intent.brokerOrderId, from: intent.limitPrice, to: spec.limitPrice, quote: q, error }),
        "REPRICE",
        error === null ? "exit_repriced" : "exit_reprice_failed",
      );
      return { kind: "repriced", attempt: st.reprices + 1, ok: error === null };
    });
  }

  /**
   * MEDIUM-6 (+ the equity order-type swap) — a LIMIT entry (futures, or equity limit_sll) still working
   * past its TTL: cancel it (proven). A pending row that filled nothing closes 'unfilled' (its
   * reservation released); whatever filled is kept and protected (the fill path opens / grows the
   * row). An open row's working remainder is cancelled the same way. A MARKET entry (legacy equity)
   * is never expired. Kind-agnostic: the watchdog picks the TTL (futEntryTtlS / eqEntryTtlS).
   */
  async expireEntry(positionId: number): Promise<"closed" | "opened" | "kept" | "unproven" | "unresolved" | "skipped"> {
    return this.withLock(positionId, async () => {
      const pos = positionsRepo.getById(this.db, positionId);
      if (!pos) return "skipped";
      const e = ordersRepo.latestForRole(this.db, positionId, "E");
      if (!e || e.kind !== "LIMIT") return "skipped";
      if (pos.status === "pending") return this.cancelPendingEntryUnlocked(pos, "entry TTL expired", "entry_ttl_cancelled");
      if (pos.status !== "open" || pos.qty >= pos.entryQty) return "skipped";
      const entryId = this.entryOrderIdOf(positionId);
      if (!entryId) return "unresolved";
      const o = await this.readOrder(pos.mode, entryId);
      if (o && o.status !== "open") {
        this.markEntryDone(positionId, `entry ${o.status}`);
        return "kept";
      }
      const gone = await this.cancelProven(entryId, "NORMAL", pos.mode);
      if (!gone.proven) return "unproven";
      this.markEntryDone(positionId, "remainder cancelled: entry TTL expired");
      auditRepo.append(this.db, "order", JSON.stringify({ positionId, entryOrderId: entryId, filled: gone.filledQty ?? null, kept: pos.qty }), "CANCEL", "entry_ttl_remainder_cancelled");
      if (gone.filledQty !== undefined && gone.filledQty > pos.qty) await this.entryFillEvent(pos.id, gone.avgPrice, gone.filledQty, "CANCELLED");
      return "kept";
    });
  }

  /**
   * Equity order-type swap — the policy every later order of `pos` is built with: the equity policy its
   * ENTRY used (positions.order_policy), so switching settings.eq_order_policy never changes how an
   * open position is protected or closed. A NULL row predates the swap: it was opened MARKET / SL-M.
   * FUT rows route to the futures policy regardless.
   */
  private policyOf(pos: { instrument: ContractSnapshot | null; orderPolicy?: EquityOrderPolicyName | null }): OrderTypePolicy {
    // Review — a row with NO recorded policy uses the CURRENT setting (fail toward the order types NSE
    // accepts). Rows from before the swap were backfilled 'market_slm' by the column migration.
    return this.policyFor(pos.instrument, pos.orderPolicy ?? undefined);
  }

  /** The equity policy a NEW entry uses now (a switchable policy), else undefined (a plain test policy). */
  private currentEquityPolicy(): EquityOrderPolicyName | undefined {
    try {
      return this.policy.equityVariant?.();
    } catch {
      return undefined;
    }
  }

  /**
   * Wave 2 F3 — the order-type policy as seen by ONE contract. A futures contract (kind FUT, or an NFO
   * key such as an orphan's): every request carries kind "FUT", and the entry / flatten / roll legs
   * quote THAT contract's warm LTP by its feed label ("NFO:<token>") — never the alert symbol, which is
   * not a contract. Equity (or no contract): every request carries `orderPolicy` (when given — absent
   * = the current setting), and a flatten is quoted off the symbol's own feed label.
   */
  private policyFor(
    instrument: { exchange: string; token: string; kind?: ContractKind; tickSize?: number } | null | undefined,
    orderPolicy?: EquityOrderPolicyName,
  ): OrderTypePolicy {
    const p = this.policy;
    // Review — the tick, so a marketable LIMIT is at least one tick through the quote (the snapshot's,
    // else the instrument source's for an equity symbol; unknown → the % buffer alone).
    const tickOf = (r: { symbol: string }): { tickSize?: number } => {
      const t = instrument?.tickSize ?? (isFutKey(instrument) ? undefined : this.tickOf(r.symbol));
      return t !== undefined && t > 0 ? { tickSize: t } : {};
    };
    if (!isFutKey(instrument)) {
      const op = orderPolicy !== undefined ? { orderPolicy } : {};
      return {
        name: p.name,
        entry: (r) => p.entry({ ...r, ...op, ...tickOf(r) }),
        stop: (r) => p.stop({ ...r, ...op }),
        target: (r) => p.target({ ...r, ...op }),
        // A LIMIT flatten (limit_sll) is priced off the symbol's LIVE quote, then its LAST one (paged);
        // a MARKET flatten never reads it.
        flatten: (r) => p.flatten({ ...r, ...op, ...tickOf(r), quote: r.quote ?? this.exitQuote(r.symbol, r) }),
      };
    }
    // MCX M1 — the contract view also tells the policy the exchange (MCX M6: the MCX policy; a policy
    // without one refuses it — it must never fall onto the equity policy).
    const exchange = instrument!.exchange as InstrumentExchange;
    const label = `${instrument!.exchange}:${instrument!.token}`;
    const quote = (): number => this.broker.getLtp(label);
    const view: OrderTypePolicy = {
      name: p.name,
      entry: (r) => p.entry({ ...r, kind: "FUT", exchange, ...tickOf(r), quote }),
      // MCX M6 review — the tick too, so the MCX policy can keep the tick-rounded SL-L gap within the cap
      // (NFO's stop never reads it: its spec is unchanged).
      stop: (r) => p.stop({ ...r, kind: "FUT", exchange, ...tickOf(r) }),
      target: (r) => p.target({ ...r, kind: "FUT", exchange }),
      flatten: (r) => p.flatten({ ...r, kind: "FUT", exchange, ...tickOf(r), quote: this.exitQuote(label, r) }),
    };
    if (p.rollExit) view.rollExit = (r) => p.rollExit!({ ...r, kind: "FUT", exchange, ...tickOf(r), quote: r.quote ?? this.exitQuote(label, r) });
    if (p.rollEntry) view.rollEntry = (r) => p.rollEntry!({ ...r, kind: "FUT", exchange, ...tickOf(r), quote: r.quote ?? quote });
    return view;
  }

  /**
   * Review MEDIUM-4 — an EXIT's quote by feed label: the live LTP; on a stale feed the LAST LTP
   * regardless of age (P1 flatten_priced_stale, once per label per IST day), never the entry fill;
   * with no price at all it throws (the caller's failure path keeps the stop).
   */
  private exitQuote(label: string, r: { symbol: string; qty: number }): () => number {
    return () => {
      try {
        return this.broker.getLtp(label);
      } catch (e) {
        const last = this.broker.getLastLtp?.(label);
        if (!last || !Number.isFinite(last.price) || last.price <= 0) throw e;
        // Once per contract per IST day (the square-off prices its exit twice: a probe, then the order).
        const seen = `seen:flatten_priced_stale:${label}:${this.today()}`;
        if (!this.db.query<{ id: number }, [string]>("SELECT id FROM audit_log WHERE reason = ? LIMIT 1").get(seen)) {
          auditRepo.append(this.db, "decision", null, "SEEN", seen);
          auditRepo.append(
            this.db,
            "error",
            JSON.stringify({ symbol: r.symbol, label, qty: r.qty, price: last.price, ageMs: last.ageMs, why: errMsg(e) }),
            "P1",
            "alert:P1:flatten_priced_stale",
          );
        }
        return last.price;
      }
    };
  }

  tickOf(symbol: string): number | undefined {
    try {
      return this.opts.instruments?.resolve(symbol).tickSize;
    } catch {
      return undefined;
    }
  }

  /** Today's date (YYYY-MM-DD) from the injected clock. */
  /** R24 — the IST trading date (00:00–05:30 IST is already today; the UTC date is not). */
  private today(): string {
    return istDate(this.now());
  }
}

/**
 * The stop level the broker HOLDS (tick-rounded by the live adapter): the trigger for a
 * stop-type order; the limit if a policy ever protects with a plain limit; else the raw level.
 */
function heldStopPrice(placed: PlacedOrder, rawLevel: number): number {
  return placed.triggerPrice ?? placed.limitPrice ?? rawLevel;
}

/** The target level the broker HOLDS: the limit for a limit order; else trigger; else raw. */
function heldTargetPrice(placed: PlacedOrder, rawLevel: number): number {
  return placed.limitPrice ?? placed.triggerPrice ?? rawLevel;
}

/**
 * v2 Batch A — the trace attrs of a broker order: what it is for, which way it trades, which
 * way the position faces, its order kind and its routing lane.
 */
function specAttrs(spec: OrderSpec): Record<string, unknown> {
  return {
    purpose: spec.purpose,
    symbol: spec.symbol,
    qty: spec.qty,
    product: spec.product,
    side: spec.side,
    positionSide: spec.positionSide,
    kind: spec.kind,
    mode: spec.mode ?? null,
    ...(spec.ordertag !== undefined ? { ordertag: spec.ordertag } : {}),
    ...(spec.instrument !== undefined ? { instrument: `${spec.instrument.exchange}:${spec.instrument.token}` } : {}),
    ...(spec.triggerPrice !== undefined ? { trigger: spec.triggerPrice } : {}),
    ...(spec.limitPrice !== undefined ? { limit: spec.limitPrice } : {}),
  };
}

/**
 * A futures contract — routed to the futures policy (the contract view). MCX M1: by SEGMENT — any
 * futures segment (NSE_FUT: kind FUT or an NFO key such as an orphan's; MCX_FUT); NSE equity (or no
 * instrument) gets the equity view with its recorded policy.
 */
function isFutKey(instrument: { exchange: string; kind?: ContractKind } | null | undefined): boolean {
  return !!instrument && segmentOf(instrument) !== "NSE_EQ";
}

/**
 * F1 — stamp the contract key on a policy-built spec (the policy chooses order TYPES only; the
 * identity is the position's). A null snapshot leaves the spec on the legacy symbol path.
 */
function withInstrument(spec: OrderSpec, instrument: ContractSnapshot | null): OrderSpec {
  // R1a review LOW — the stored tradingsymbol + tick ride along, so a scrip-master miss (byKey)
  // can never fail both the stop and the flatten of a position we already hold.
  if (instrument) {
    spec.instrument = {
      exchange: instrument.exchange,
      token: instrument.token,
      tradingsymbol: instrument.tradingsymbol,
      tickSize: instrument.tickSize,
    };
    // F3 — a futures contract also carries its kind and lot size (the adapters lot-check the qty);
    // equity specs keep the pre-F3 shape byte for byte.
    if (instrument.kind === "FUT") {
      spec.instrument.kind = "FUT";
      spec.instrument.lotSize = instrument.lotSize;
      // MCX M6 — the quantity unit rides along (assertMcxOrder checks the quantity in it); absent on
      // every NSE / NFO snapshot, so their specs stay byte-identical.
      if (instrument.qtyUnit !== undefined) spec.instrument.qtyUnit = instrument.qtyUnit;
    }
  }
  return spec;
}

/** Compact error message for an audit reason string. */
function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
