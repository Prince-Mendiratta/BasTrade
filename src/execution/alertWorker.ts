// Wave 2 R2 — the serial "decide + reserve" alert worker (audit 05 §4.1, findings R08 + R12).
//
// The webhook only authenticates an alert and commits it to `alert_inbox` (one transaction), then
// answers 200 "accepted". THIS worker turns inbox rows into decisions and entries:
//
//   received ──(stale?)──────────────────────────────► stale        (SKIP 'stale', no order)
//      │ ──(not ready: live lane / cold LTP at boot)──► received     (held, retried, still subject
//      │                                                              to staleness)
//      │ ──decide() SKIP──────────────────────────────► done         (decision SKIP + reason)
//      └──decide() PLACE──► [ONE commit: pending position + entry intent + capital charge +
//                            inbox 'processing'] ──► broker call ──► done (ack) | failed
//                                                               └──► processing (ambiguous: the
//                                                                    R1 resolver / supervisor
//                                                                    settles it by ordertag)
//
// SERIAL: one row at a time, in arrival (id) order. The decide + reserve step is synchronous from
// the inputs read to the commit, so no other alert can interleave: the next row sees this entry
// as a pending position (one-per-symbol, max-open) and its capital charge (the capital cap). The
// broker call itself runs OUTSIDE that step, so a slow Angel round trip does not hold up the
// other symbols' alerts (it is tracked, so the SIGTERM drain waits for it).
//
// CRASH SAFETY: a row is either still 'received' (nothing was reserved: re-deciding it is safe) or
// 'processing' with its position + write-ahead entry intent committed. A 'processing' row is
// NEVER re-decided or re-placed: it is settled from its position, whose entry R1 resolves by
// ordertag (boot supervisor pass). See resolveProcessing().
//
// The engine stays pure: this module assembles decide()'s inputs (as the webhook used to).
//
// TRADING RULES v3 (docs/specs/trading-decisions-v3-signals.md) — two more decisions:
//   EXIT     → close the position: OrderManager.closeOnSignal (the square-off's cancel-proven →
//              flatten round) runs as a tracked task OFF the serial step; the row is then done
//              (decision EXIT). An EXIT is honoured even past MAX_ALERT_AGE_S (closing reduces risk).
//   REVERSE  → TWO PHASES. Phase 1 closes the position exactly like an EXIT; the row stays 'received',
//              held 'reverse_closing'. Phase 2 starts only once the close is CONFIRMED — the row is
//              booked closed (OrderManager.onExitSettled wakes the row at once) — by deciding the SAME
//              alert again: now flat, the full entry gauntlet runs (lockout after a stop that won the
//              race, staleness, caps, …) and a PLACE goes through the normal reserve + send. A close
//              that fails or stays unresolved: no new side, the stop kept / re-armed, P1
//              reverse_close_failed, the row SKIPs reverse_close_failed. Never doubled: the new entry is
//              reserved only from a decision that saw the symbol FLAT.
// A crash mid-close leaves the row 'received': re-decided on boot, the close round first settles the
// earlier close by its tag (never a second exit).
//
// MCX M5 (docs/research/2026-12-03-mcx/03 §3.7–§3.8) — the row's symbol is its CONFIG KEY ("MCX:<ticker>"
// for an MCX alert, else the bare ticker; src/market/alertExchange.ts). Before anything else:
//   • no fall-back: a key and the alert's exchange must agree on "MCX or not" (keyMatchesAlert), else
//     SKIP symbol_not_allowed — a non-MCX alert never reaches an MCX row;
//   • the calendar gate is the SYMBOL's segment, after its config lookup: NSE / NFO the NSE calendar
//     (as before), MCX M2's MCX day (an evening-only day trades; an MCX holiday SKIPs outside_hours).
// An MCX symbol is then decided with its own inputs: the contract M3b's MCX resolver picks (roll window,
// Angel's pre-tender block) priced by its label "MCX:<token>", M4's noEntryFrom, market.mcxDay (M2's
// times of the date), and the MCX settings (the `mcx.settings` seam; absent = MCX OFF → every MCX entry
// SKIPs segment_disabled). A live entry's readiness is asked on the contract's label, as for NFO.

import type { Database } from "bun:sqlite";
import type { Broker } from "../broker/types.ts";
import { decide } from "../engine/decide.ts";
import type { CloseTarget, DayState, EngineSettings, InstrumentContext, MarketContext, McxSettings, OrderIntent, PositionSide, Signal, SymbolConfig } from "../engine/types.ts";
import { snapshotOf, type InstrumentResolver } from "../broker/instruments.ts";
import { isDelayedExchange } from "../engine/signals.ts";
import { symbolSegment } from "../engine/futures.ts";
import { isMcxConfigKey, keyMatchesAlert } from "../market/alertExchange.ts";
import { mcxResolverCalendar, resolveMcxEntry, type McxEntryContract } from "../broker/mcxInstruments.ts";
import { mcxCalendar, type McxCalendar } from "../util/mcxCalendar.ts";
import { DEFAULT_MCX_EOD_OFFSETS, mcxDayTimes, type McxDayTimes, type McxEodOffsets } from "../util/segmentTimes.ts";
import { feedLabel, SPOT_INDEX_TOKENS } from "../broker/feedPlan.ts";
import type { MarginCache } from "../broker/marginCache.ts";
import {
  OrderManager,
  OrderOutcomeUnknownError,
  SimulatedCrash,
  type EntryReservation,
  type SquareOffOutcome,
} from "./orderManager.ts";
import {
  angelSessionRepo,
  auditRepo,
  dayStateRepo,
  futuresSettingsRepo,
  inboxRepo,
  lockoutRepo,
  positionsRepo,
  settingsRepo,
  symbolsRepo,
  type InboxRecord,
  type PositionMode,
} from "../store/repositories.ts";
import { isGatewayTokenRejection } from "../broker/authErrors.ts";
import { getLogger } from "../observability/logger.ts";
import { istDate, nseCalendar } from "../util/calendar.ts";
import { getMetrics } from "../observability/metrics.ts";
import { nowUs, type Trace, type TraceRecorder } from "../observability/trace.ts";
import { runWithTrace } from "../observability/traceContext.ts";
import { guardTrace, resumeTraceSafe } from "../observability/traceGuard.ts";
import { paperCapitalStanding } from "./standingCapital.ts";

/**
 * R1 re-verify addendum — the live-entry readiness answer: true / false (legacy), or the reason
 * live entries are refused ("no_session" / "session_stale" / "tag_sequence_unverified").
 */
export type LiveReadiness = boolean | { ready: true } | { ready: false; reason: string };

/** Default staleness bound (seconds): MAX_ALERT_AGE_S. The trader's decision (runbook). */
export const DEFAULT_MAX_ALERT_AGE_S = 60;
/** How often a held row is retried. */
export const DEFAULT_HOLD_RETRY_MS = 1000;
/**
 * v3 (review MED-3) — a reversal waiting for its close re-reads the order book this often: a fill
 * whose push was missed is booked well inside MAX_ALERT_AGE_S (the supervisor alone takes 30–45 s).
 */
export const DEFAULT_REVERSE_SETTLE_MS = 3000;

/** A firedAt further than this from our clock is not a delivery lag (wrong clock): ignored. */
const FIRED_AT_PLAUSIBLE_MS = 3_600_000;
/** Review N2 — this many consecutive firedAt-only stale rows raise P1 fired_at_skew (once a day). */
const FIRED_AT_SKEW_P1_AFTER = 3;

/**
 * Review F2(a) — what an entry reserves against its lane's capital: the engine's own figure when it
 * sized one (FUT: lots x marginPerLot x (1 + buffer)), else the equity notional qty x LTP.
 */
export function reservationCharge(order: OrderIntent, ltp: number): number {
  return typeof order.capitalCharge === "number" && Number.isFinite(order.capitalCharge) ? order.capitalCharge : order.qty * ltp;
}

export interface AlertWorkerDeps {
  db: Database;
  broker: Broker;
  orderManager: OrderManager;
  now: () => Date;
  tracer: TraceRecorder;
  /**
   * R1 — live entries wait for today's session + the verified tag sequence (held, not refused).
   * R3a — called with the alert's symbol: production also requires a fresh tick for it and the
   * order-update stream. A reason starting "ltp_" is per symbol (never reused for the rest of a pass).
   */
  ensureLiveEntriesReady?: (symbol?: string) => Promise<LiveReadiness>;
  /** R1 re-verify N1(a) — while required and not verified, LIVE entries are skipped. */
  ordertagEcho?: { required: boolean; verified: boolean };
  /** MAX_ALERT_AGE_S: a row older than this (since receipt, or since TradingView fired it) is stale. */
  maxAlertAgeS?: number;
  /** Retry cadence for held rows (ms). */
  holdRetryMs?: number;
  /**
   * For this long after start(), an alert that would be skipped ONLY because the LTP is still cold
   * (the feeds are coming up after a restart) is held and retried instead. 0 disables.
   */
  ltpWarmupMs?: number;
  /**
   * R3a — a LIVE alert that fails only because there is no fresh LTP (a feed reconnecting, a token
   * being re-minted) is HELD ('ltp_unhealthy', bounded by MAX_ALERT_AGE_S) instead of skipped
   * outside_price_band. Paper is unaffected. Production on; default off.
   */
  holdLiveOnMissingLtp?: boolean;
  /**
   * R3a review — AUTH_REQUEUE_ENTRY: an entry rejected at the gateway for its token (definitive, see
   * isGatewayTokenRejection) re-queues its inbox row ONCE instead of failing it. Default off here;
   * production on.
   */
  authRequeueEntry?: boolean;
  /** TEST-ONLY crash hook (drills). Throwing SimulatedCrash kills the worker at that point. */
  fault?: (point: string) => void;
  /** v3 (review MED-3) — order-book re-read cadence of a waiting reversal (ms). Default 3000. */
  reverseSettleMs?: number;
  /**
   * R3b — the NSE calendar: an alert on a non-trading IST day (a holiday, a weekend, a read-only
   * special session) SKIPs `outside_hours`. Production wires src/util/calendar.ts; absent = no check.
   */
  isTradingDay?: (istDate: string) => boolean;
  /**
   * Wave 2 F4 — index futures. The instrument source (resolveFuture picks the contract a new entry
   * trades) and the margin-per-lot cache (a MEMORY read — refreshed off the hot path). Absent → a FUT
   * symbol has no snapshot and decide() SKIPs contract_unresolved (the safe state).
   */
  futures?: { resolver?: Pick<InstrumentResolver, "resolveFuture" | "resolveMcxFuture" | "mcxMaster">; margins?: MarginCache };
  /** MCX M5 — the MCX segment's inputs (see McxWorkerDeps). Absent = the process MCX calendar, M2's
   *  default offsets, and MCX OFF. */
  mcx?: McxWorkerDeps;
}

/**
 * MCX M5 — what the worker reads for an MCX symbol. Every member is optional and re-read per alert.
 */
export interface McxWorkerDeps {
  /** M2's MCX calendar. Default: the process one, mcxCalendar() (built-in data + the MCX_* overrides). */
  calendar?: () => McxCalendar;
  /** The trader's MCX offsets (a day's entry window, M2). Default DEFAULT_MCX_EOD_OFFSETS. */
  offsets?: () => Readonly<McxEodOffsets>;
  /**
   * The MCX segment settings decide() reads (M4's McxSettings: mcxEnabled, mcxMarginBudget, …). Absent
   * (or throwing) = none = MCX OFF: every MCX entry SKIPs segment_disabled. M7 wires the stored ones.
   */
  settings?: () => McxSettings;
}

/** MCX M5 — the McxSettings keys taken from the seam (nothing else can leak into the engine settings). */
const MCX_SETTING_KEYS = ["mcxEnabled", "mcxEntryStart", "mcxLastEntry", "mcxMarginBudget", "mcxMaxBasisPct"] as const;

/** Wave 2 F4 — the stored futures RISK settings decide() reads (the policy / watchdog ones are not its). */
const FUT_RISK_KEYS = [
  "futLeverageCap", "maxRiskPerTrade", "riskBudgetMode", "futLastEntry", "futExpiryCutoff",
  "futCarryMarginBufferPct", "futOvernightGapPct", "futMarginMaxAgeS", "futMaxBasisPct",
] as const;

/** What processing one row ended in (for the pass loop). */
type RowOutcome = "finished" | "held" | "reserved" | "closing";

/** v3 — a close decision (EXIT, or the close half of a REVERSE). */
type CloseDecision = { type: "EXIT"; close: CloseTarget } | { type: "REVERSE"; close: CloseTarget; to: PositionSide };

/** The P1 audit rows (once per IST day per kind), as the webhook wrote them before R2. */
function p1Once(db: Database, now: Date, kind: string, payload: Record<string, unknown>): void {
  const seen = `seen:${kind}:${istDateOf(now)}`;
  if (db.query<{ id: number }, [string]>("SELECT id FROM audit_log WHERE reason = ? LIMIT 1").get(seen)) return;
  auditRepo.append(db, "decision", null, "SEEN", seen);
  auditRepo.append(db, "error", JSON.stringify(payload), "P1", `alert:P1:${kind}`);
}

function istDateOf(d: Date): string {
  return istDate(d);
}

function firedAtMs(raw: string | null): number | undefined {
  if (!raw) return undefined;
  if (/^\d{13}$/.test(raw)) return Number(raw);
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : undefined;
}

function isClosedDb(e: unknown): boolean {
  return /closed database/i.test(errMsg(e));
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The inbox row was no longer 'received' at reserve time: the whole reservation is rolled back. */
class InboxRowTaken extends Error {
  constructor(readonly id: number) {
    super(`inbox row ${id} is no longer 'received'`);
  }
}

export class AlertWorker {
  private readonly db: Database;
  private readonly maxAgeMs: number;
  private readonly holdRetryMs: number;
  private readonly ltpWarmupMs: number;
  private started = false;
  private stopping = false;
  private crashed = false;
  private startedAtMono = 0;
  /** A pass is scheduled (macrotask) but not started yet. */
  private scheduled = false;
  private again = false;
  private pass: Promise<void> | null = null;
  /** In-flight entry sends (the drain waits for them). */
  private readonly sends = new Set<Promise<void>>();
  /** Inbox ids whose send is in flight in THIS process (not resolved from the DB meanwhile). */
  private readonly inFlightIds = new Set<number>();
  /** Held row id → monotonic ms before which it is not retried. */
  private readonly heldUntil = new Map<number, number>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * A "not ready" answer seen earlier in THIS pass: later live rows of the pass are held with it
   * without asking again (each ask may cost two rate-limited broker reads). Reset every pass.
   */
  private passNotReady: string | null = null;
  /** Review N2 — consecutive rows stale on firedAt alone (receipt fresh). */
  private firedOnlyStale = 0;
  /** v3 — inbox ids whose signal close is running in THIS process (skipped by the pass, symbol blocked). */
  private readonly closingIds = new Set<number>();
  /**
   * v3 — reversal rows that already sent their close: inbox id → the position it closes, when the
   * close started (epoch ms, the manager's clock) and when the order book was last read for it
   * (performance.now()).
   */
  private readonly reverseTried = new Map<number, { posId: number; startedAt: number; settledAt: number }>();
  /** v3 (review MED-3) — how often a waiting reversal re-reads the order book for its close (ms). */
  private readonly reverseSettleMs: number;
  /** v3 — position id → the reversal row waiting for its close to settle. */
  private readonly reverseWaits = new Map<number, number>();

  constructor(private readonly deps: AlertWorkerDeps) {
    this.db = deps.db;
    this.maxAgeMs = Math.max(1, deps.maxAlertAgeS ?? DEFAULT_MAX_ALERT_AGE_S) * 1000;
    this.holdRetryMs = Math.max(10, deps.holdRetryMs ?? DEFAULT_HOLD_RETRY_MS);
    this.ltpWarmupMs = Math.max(0, deps.ltpWarmupMs ?? 0);
    this.reverseSettleMs = Math.max(10, deps.reverseSettleMs ?? DEFAULT_REVERSE_SETTLE_MS);
  }

  /** Whether start() has run (the listen-first boot starts the worker only after recovery). */
  isStarted(): boolean {
    return this.started;
  }

  /** Begin processing: settle crashed 'processing' rows, then replay every 'received' row. */
  start(): void {
    if (this.started || this.stopping) return;
    this.started = true;
    this.startedAtMono = performance.now();
    this.notify();
  }

  /** A new row was committed (or something changed): schedule a pass on a LATER macrotask. */
  notify(): void {
    if (!this.started || this.stopping || this.scheduled) return;
    this.scheduled = true;
    // Never on the webhook's stack: the 200 goes out before any decide work starts.
    setImmediate(() => {
      this.scheduled = false;
      this.kick();
    });
  }

  /**
   * v3 — an exit of `positionId` settled (closed, or its close ended): a reversal waiting on it is
   * re-decided at once (OrderManager.onExitSettled). Cheap and never throws.
   */
  exitSettled(positionId: number): void {
    const rowId = this.reverseWaits.get(positionId);
    if (rowId !== undefined) this.heldUntil.delete(rowId);
    this.notify();
  }

  /** Resolves once nothing is scheduled, running or in flight (held rows waiting do not count). */

  /**
   * Wave 2 F4 — the futures inputs of a FUT symbol, from MEMORY only (the hot path): the contract a
   * new entry trades (resolveFuture: the roll days, the NSE calendar), its LTP by feed label, the band
   * reference LTP (spot → the NSE index; chart_contract → the nearest contract) and the margin per lot
   * (the cache; the paper-only fallback when configured). Anything missing stays absent: decide()
   * fails closed on it (contract_unresolved / band_ref_unavailable / margin_unavailable).
   */
  private futuresSnapshot(
    cfg: SymbolConfig,
    lane: PositionMode,
    today: string,
  ): { ltp: number; label: string | null; instrument?: InstrumentContext; marginSource?: "angel" | "fallback" } {
    const resolver = this.deps.futures?.resolver;
    const underlying = cfg.underlying ?? cfg.symbol;
    const cal = this.deps.isTradingDay ? { isTradingDay: this.deps.isTradingDay } : {};
    let contract;
    try {
      if (!resolver?.resolveFuture) return { ltp: NaN, label: null };
      contract = snapshotOf(resolver.resolveFuture(underlying, today, cfg.rollDaysBeforeExpiry ?? 0, cal));
    } catch {
      return { ltp: NaN, label: null };
    }
    const label = feedLabel(contract);
    const read = (l: string): number | undefined => {
      try {
        const v = this.deps.broker.getLtp(l);
        return Number.isFinite(v) && v > 0 ? v : undefined;
      } catch {
        return undefined;
      }
    };
    const ltp = read(label) ?? NaN;
    const instrument: InstrumentContext = { ...contract };
    if (cfg.bandRef === "spot") {
      const t = SPOT_INDEX_TOKENS[underlying];
      const v = t ? read(feedLabel({ exchange: "NSE", token: t })) : undefined;
      if (v !== undefined) instrument.underlyingLtp = v;
    } else if (cfg.bandRef === "chart_contract") {
      try {
        const near = resolver.resolveFuture!(underlying, today, 0, cal);
        const v = read(feedLabel({ exchange: near.exchange, token: near.symboltoken }));
        if (v !== undefined) instrument.chartContractLtp = v;
      } catch {
        /* no nearest contract: the reference stays missing (band_ref_unavailable) */
      }
    }
    const q = this.deps.futures?.margins?.quoteFor(contract, lane, ltp);
    if (q) {
      instrument.marginPerLot = q.perLot;
      instrument.marginAsOf = q.asOf;
    }
    return { ltp, label, instrument, ...(q ? { marginSource: q.source } : {}) };
  }

  /**
   * Wave 2 F4 — the stored futures risk settings + the margin budget in force today (configured keys
   * only). Simple-UX: today's confirmed budget, else the standing one (dayStateRepo.effectiveFutMarginBudget).
   */
  private futuresRiskSettings(today: string): Partial<EngineSettings> {
    const stored = futuresSettingsRepo.get(this.deps.db);
    const out: Record<string, unknown> = {};
    for (const k of FUT_RISK_KEYS) if (stored[k] !== undefined) out[k] = stored[k];
    const budget = dayStateRepo.effectiveFutMarginBudget(this.deps.db, today);
    if (budget !== null) out.futMarginBudget = budget;
    return out as Partial<EngineSettings>;
  }

  /** MCX M5 — the process (or injected) MCX calendar. */
  private mcxCal(): McxCalendar {
    return this.deps.mcx?.calendar?.() ?? mcxCalendar();
  }

  /**
   * MCX M5 — M2's MCX times of IST `date` (mcxDayTimes with the trader's offsets): the calendar gate of an
   * MCX symbol and decide()'s market.mcxDay (M4's McxDayContext is a structural subset). null = MCX does
   * not trade that day — or the calendar failed (fail closed: outside_hours). Memory only.
   */
  private mcxDay(date: string): McxDayTimes | null {
    try {
      const mcx = this.mcxCal();
      return mcxDayTimes(date, this.deps.mcx?.offsets?.() ?? DEFAULT_MCX_EOD_OFFSETS, undefined, {
        get nse() {
          return nseCalendar();
        },
        mcx,
      });
    } catch {
      return null;
    }
  }

  /** MCX M5 — the MCX segment settings from the seam, McxSettings keys only; absent / throwing = {} (MCX OFF). */
  private mcxSettings(): Partial<EngineSettings> {
    let stored: McxSettings | undefined;
    try {
      stored = this.deps.mcx?.settings?.();
    } catch {
      return {};
    }
    const out: Record<string, unknown> = {};
    for (const k of MCX_SETTING_KEYS) if (stored?.[k] !== undefined) out[k] = stored[k];
    return out as Partial<EngineSettings>;
  }

  /**
   * MCX M5 — the futures inputs of an MCX symbol, from MEMORY only (the hot path): the contract a new
   * entry trades (M3b's resolveMcxFuture on M2's calendar: roll days, Angel's pre-tender block, nth /
   * explicit contract from the key's TradingView ticker) with M4's noEntryFrom, its LTP by "MCX:<token>",
   * the chart contract's LTP (bandRef chart_contract; "spot" is refused by decide() for MCX) and the
   * margin per lot (the cache). Anything missing stays absent: decide() fails closed on it. Production's
   * resolver has no MCX until M7 (TRADED_EXCHANGES): no snapshot → contract_unresolved, after the
   * segment_disabled gate.
   */
  private mcxFuturesSnapshot(
    cfg: SymbolConfig,
    lane: PositionMode,
    today: string,
  ): { ltp: number; label: string | null; instrument?: InstrumentContext; marginSource?: "angel" | "fallback" } {
    const resolver = this.deps.futures?.resolver;
    let entry: McxEntryContract;
    try {
      if (!resolver?.resolveMcxFuture) return { ltp: NaN, label: null };
      entry = resolveMcxEntry(resolver, cfg, today, mcxResolverCalendar(this.mcxCal()));
    } catch {
      return { ltp: NaN, label: null };
    }
    const contract = snapshotOf(entry.contract);
    const label = feedLabel(contract);
    const read = (l: string): number | undefined => {
      try {
        const v = this.deps.broker.getLtp(l);
        return Number.isFinite(v) && v > 0 ? v : undefined;
      } catch {
        return undefined;
      }
    };
    const ltp = read(label) ?? NaN;
    const instrument: InstrumentContext = { ...contract, noEntryFrom: entry.noEntryFrom };
    if (cfg.bandRef === "chart_contract" && entry.chart) {
      const v = read(feedLabel({ exchange: entry.chart.exchange, token: entry.chart.symboltoken }));
      if (v !== undefined) instrument.chartContractLtp = v;
    }
    const q = this.deps.futures?.margins?.quoteFor(contract, lane, ltp);
    if (q) {
      instrument.marginPerLot = q.perLot;
      instrument.marginAsOf = q.asOf;
    }
    return { ltp, label, instrument, ...(q ? { marginSource: q.source } : {}) };
  }

  async idle(): Promise<void> {
    for (;;) {
      if (this.scheduled) {
        await new Promise<void>((r) => setImmediate(r));
        continue;
      }
      if (this.pass) {
        await this.pass;
        continue;
      }
      if (this.sends.size > 0) {
        await Promise.allSettled([...this.sends]);
        continue;
      }
      return;
    }
  }

  /** In-flight entry sends right now (observability / drain). */
  inFlight(): number {
    return this.sends.size;
  }

  /**
   * The SIGTERM drain: pick no new rows, let the current row and every in-flight entry send finish
   * (bounded by `timeoutMs`). Rows still 'received' stay in the inbox for the next boot's replay.
   * Returns true when everything finished in time.
   */
  async stop(timeoutMs: number): Promise<boolean> {
    this.stopping = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<false>((r) => {
      timer = setTimeout(() => r(false), Math.max(0, timeoutMs));
    });
    const drained = (async () => {
      for (;;) {
        if (this.pass) {
          await this.pass;
          continue;
        }
        if (this.sends.size > 0) {
          await Promise.allSettled([...this.sends]);
          continue;
        }
        return true as const;
      }
    })();
    const ok = await Promise.race([drained, timeout]);
    if (timer) clearTimeout(timer);
    return ok;
  }

  private kick(): void {
    if (!this.started || this.stopping) return;
    this.again = true;
    if (this.pass) return;
    this.pass = (async () => {
      try {
        while (this.again && !this.stopping) {
          this.again = false;
          await this.runPass();
        }
      } finally {
        this.pass = null;
      }
    })();
  }

  private crash(): void {
    // A SimulatedCrash (drills): the process is "dead" — stop touching the DB entirely.
    this.crashed = true;
    this.stopping = true;
  }

  private async runPass(): Promise<void> {
    // Review F4 — rows still waiting on R1 to settle their entry are re-checked on the retry timer
    // (and the supervisor notifies the worker after every pass), so they settle promptly.
    let unresolved = 0;
    try {
      unresolved = this.resolveProcessing();
    } catch (e) {
      if (isClosedDb(e)) {
        this.stopping = true;
        return;
      }
      getLogger().error("inbox_resolve_error", { message: errMsg(e) });
    }
    let rows: InboxRecord[];
    try {
      rows = inboxRepo.listByState(this.db, ["received"]);
    } catch (e) {
      if (isClosedDb(e)) {
        // The DB was closed under us (shutdown / a test teardown): nothing more to do, ever.
        this.stopping = true;
        return;
      }
      getLogger().error("inbox_read_error", { message: errMsg(e) });
      this.scheduleRetry();
      return;
    }
    this.passNotReady = null;
    const blocked = new Set<string>(); // symbols with an earlier row still waiting (keep arrival order)
    let held = 0;
    for (const row of rows) {
      if (this.stopping) return;
      const until = this.heldUntil.get(row.id);
      if (blocked.has(row.symbol) || this.closingIds.has(row.id) || (until !== undefined && performance.now() < until)) {
        blocked.add(row.symbol);
        held += 1;
        continue;
      }
      let outcome: RowOutcome;
      try {
        outcome = await this.processRow(row);
      } catch (e) {
        if (e instanceof SimulatedCrash) {
          this.crash();
          return;
        }
        if (e instanceof InboxRowTaken) {
          getLogger().warn("inbox_row_taken", { id: row.id });
          continue;
        }
        // Unexpected (e.g. the DB is failing): keep the row 'received' and retry it later; the
        // staleness rule bounds how long a broken row can keep being retried.
        getLogger().error("inbox_process_error", { id: row.id, message: errMsg(e) });
        outcome = "held";
      }
      if (this.crashed) return;
      if (outcome === "held") {
        this.heldUntil.set(row.id, performance.now() + this.holdRetryMs);
        blocked.add(row.symbol);
        held += 1;
      } else if (outcome === "closing") {
        // v3 — its close runs as a tracked task (which holds or finishes the row); later rows of the
        // symbol wait for it.
        this.heldUntil.delete(row.id);
        blocked.add(row.symbol);
      } else {
        this.heldUntil.delete(row.id);
        this.forgetReverse(row.id);
      }
    }
    if (held > 0 || unresolved > 0) this.scheduleRetry();
  }

  /** v3 — drop a finished row's reversal bookkeeping. */
  private forgetReverse(rowId: number): void {
    const pos = this.reverseTried.get(rowId)?.posId;
    this.reverseTried.delete(rowId);
    if (pos !== undefined && this.reverseWaits.get(pos) === rowId) this.reverseWaits.delete(pos);
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.stopping) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.notify();
    }, this.holdRetryMs);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }

  /**
   * Settle 'processing' rows from their positions (never by re-deciding or re-placing):
   *   position failed (entry proven not at the broker)   → failed
   *   position has its entry order id (adopted / acked)  → done
   *   still pending without an entry id                  → stays processing (R1's resolver and the
   *                                                        supervisor settle the entry by ordertag)
   */
  private resolveProcessing(): number {
    const at = this.deps.now();
    let unresolved = 0;
    for (const row of inboxRepo.listByState(this.db, ["processing"])) {
      if (this.inFlightIds.has(row.id)) continue;
      const pos =
        (row.positionId !== null ? positionsRepo.getById(this.db, row.positionId) : undefined) ??
        positionsRepo.getByInboxId(this.db, row.id);
      if (!pos) {
        inboxRepo.finish(this.db, row.id, { state: "failed", decision: "PLACE", reason: "reservation_missing", at });
        auditRepo.append(this.db, "error", JSON.stringify({ inboxId: row.id }), null, "inbox_reservation_missing");
        continue;
      }
      const entryOrderId = this.db
        .query<{ e: string | null }, [number]>("SELECT entry_order_id AS e FROM positions WHERE id = ?")
        .get(pos.id)?.e ?? null;
      if (pos.status === "failed") {
        inboxRepo.finish(this.db, row.id, { state: "failed", decision: "PLACE", reason: "entry_failed", at, mode: pos.mode });
      } else if (entryOrderId !== null) {
        inboxRepo.finish(this.db, row.id, { state: "done", decision: "PLACE", reason: null, at, entryOrderId, mode: pos.mode });
      } else {
        unresolved += 1;
        if (row.reason !== "entry_unresolved") inboxRepo.note(this.db, row.id, "entry_unresolved", at);
      }
    }
    return unresolved;
  }

  private async processRow(row: InboxRecord): Promise<RowOutcome> {
    const trace = guardTrace(resumeTraceSafe(this.deps.tracer, row.traceId));
    return runWithTrace(trace, () => this.processRowTraced(row, trace));
  }

  private async processRowTraced(row: InboxRecord, trace: Trace): Promise<RowOutcome> {
    const { db, broker, now } = this.deps;
    const log = getLogger();
    const metrics = getMetrics();
    const nowDate = now();
    const ageMs = nowDate.getTime() - Date.parse(row.receivedAt);
    trace.mark("inbox.picked", { id: row.id, ageMs: Number.isFinite(ageMs) ? ageMs : null, attempts: row.attempts, held: row.heldReason });
    const sinceReceiptMs = (): number | null => (row.receivedUs !== null ? (nowUs() - row.receivedUs) / 1000 : null);

    // ── staleness (the trader's MAX_ALERT_AGE_S): checked when the row is picked AND again right
    // before the reservation (review F3: the readiness await can take seconds) ────────────────────
    const staleNow = (at: Date): boolean => {
      const age = at.getTime() - Date.parse(row.receivedAt);
      const fired = firedAtMs(row.firedAt);
      const firedAge = fired !== undefined ? at.getTime() - fired : undefined;
      const firedStale = firedAge !== undefined && Math.abs(firedAge) <= FIRED_AT_PLAUSIBLE_MS && firedAge > this.maxAgeMs;
      const receiptStale = !Number.isFinite(age) || age > this.maxAgeMs;
      if (!receiptStale && !firedStale) {
        if (fired !== undefined) this.firedOnlyStale = 0;
        return false;
      }
      const payload = JSON.stringify({
        inboxId: row.id,
        symbol: row.symbol,
        ageS: Number.isFinite(age) ? Math.round(age / 1000) : null,
        firedAgeS: firedAge !== undefined ? Math.round(firedAge / 1000) : null,
        maxAgeS: this.maxAgeMs / 1000,
        heldReason: row.heldReason,
      });
      db.transaction(() => {
        inboxRepo.finish(db, row.id, { state: "stale", decision: "SKIP", reason: "stale", at });
        auditRepo.append(db, "decision", payload, "SKIP", "stale");
        auditRepo.append(db, "error", payload, "P2", "alert:P2:alert_stale");
        // Review N2 — fresh by OUR receipt but stale by TradingView's fire time, repeatedly: our
        // clock (or TradingView's queue) is off, and every alert is being dropped. P1, once a day.
        if (!receiptStale && firedStale) {
          this.firedOnlyStale += 1;
          if (this.firedOnlyStale >= FIRED_AT_SKEW_P1_AFTER) p1Once(db, at, "fired_at_skew", { inboxId: row.id, firedAgeS: Math.round((firedAge ?? 0) / 1000), consecutive: this.firedOnlyStale });
        }
      })();
      trace.setOutcome("SKIP", "stale");
      trace.mark("inbox.done", { id: row.id, state: "stale", decision: "SKIP", reason: "stale" });
      metrics.incWebhook("stale");
      log.warn("inbox_stale", { id: row.id, symbol: row.symbol, firedOnly: !receiptStale });
      return true;
    };
    // v3 — a late EXIT is still honoured (closing reduces risk): no staleness bound on an EXIT row
    // itself. (Its HOLD on a pending entry is bounded below; a reversal's new side stays bounded.)
    const isExit = row.action === "EXIT";
    // Review HIGH-1 — a reversal whose close is still working (or ended unfilled, not yet settled) is
    // NEVER stale-finished here: its close must settle first (booked → the staleness applies to the new
    // side; failed → reverse_close_failed). Once the position is closed, the bound applies as usual.
    const tried = this.reverseTried.get(row.id);
    const closeOpen = tried !== undefined && positionsRepo.getById(db, tried.posId)?.status === "open";
    if (!isExit && !closeOpen && staleNow(nowDate)) return "finished";

    const skip = (reason: string, mode: PositionMode | null = null): RowOutcome => {
      db.transaction(() => {
        inboxRepo.finish(db, row.id, { state: "done", decision: "SKIP", reason, at: nowDate, mode });
        auditRepo.append(db, "decision", row.body, "SKIP", reason, sinceReceiptMs());
      })();
      trace.setOutcome("SKIP", reason);
      trace.mark("inbox.done", { id: row.id, state: "done", decision: "SKIP", reason });
      metrics.incWebhook(reason);
      log.info("webhook_decision", { symbol: row.symbol, reason });
      return "finished";
    };
    const hold = (reason: string): RowOutcome => {
      // The first hold is audited; the retries are not (no audit spam while waiting).
      if (row.heldReason !== reason) auditRepo.append(db, "decision", row.body, "HOLD", reason);
      inboxRepo.hold(db, row.id, reason, nowDate);
      trace.mark("inbox.held", { id: row.id, reason });
      return "held";
    };

    // ── MCX M5: no fall-back across exchanges. The webhook keys an MCX alert "MCX:<ticker>" and every
    // other alert by its bare ticker; a non-MCX alert whose ticker is literally "MCX:…" (or a row keyed
    // before M5) would otherwise reach the other exchange's row: refused, never re-keyed. ──
    if (!keyMatchesAlert(row.symbol, row.exchange)) {
      trace.mark("exchange.gate", { ok: false, exchange: row.exchange });
      return skip("symbol_not_allowed");
    }

    // ── R3b + MCX M5: the calendar of the SYMBOL's segment, after its config lookup (before the session
    // gate: no no_session P1 on a holiday). NSE / NFO: the NSE calendar, exactly as before. MCX: M2's MCX
    // day — an evening-only day (an NSE holiday) trades; an MCX holiday SKIPs outside_hours. ──
    const calCfg = symbolsRepo.get(db, row.symbol);
    const mcxSymbol = calCfg !== undefined ? symbolSegment(calCfg) === "MCX_FUT" : isMcxConfigKey(row.symbol);
    if (mcxSymbol) {
      if (this.mcxDay(istDate(nowDate)) === null) {
        trace.mark("calendar.gate", { ok: false, date: istDate(nowDate), segment: "MCX_FUT" });
        return skip("outside_hours");
      }
    } else if (this.deps.isTradingDay && !this.deps.isTradingDay(istDate(nowDate))) {
      trace.mark("calendar.gate", { ok: false, date: istDate(nowDate) });
      return skip("outside_hours");
    }

    // ── session gate (as before R2: no session row at all → SKIP no_session, P1 once a day) ──
    const hasSession = angelSessionRepo.get(db) !== undefined;
    trace.mark("session.gate", { ok: hasSession });
    if (!hasSession) {
      try {
        p1Once(db, nowDate, "live_refused_session_stale", { symbol: row.symbol, reason: "no_session" });
      } catch {
        /* an alert write must not change the outcome */
      }
      return skip("no_session");
    }

    /**
     * Assemble the engine inputs and decide — synchronous from the first read to the return. MCX M5
     * review: the FIRST decide reuses the calendar gate's symbol row (read in the same synchronous run,
     * no await between); a decide made again after the readiness await re-reads it (fresh).
     */
    let cfgFromGate: SymbolConfig | undefined | null = calCfg;
    const evaluate = () => {
      const settings = settingsRepo.get(db);
      const symbolConfig = cfgFromGate !== null ? cfgFromGate : symbolsRepo.get(db, row.symbol);
      cfgFromGate = null;
      const at = now();
      const today = istDate(at); // R24 — the IST trading date
      const isFut = symbolConfig?.kind === "FUT";
      // MCX M5 — an MCX symbol (its config key's exchange): its own contract, day and settings.
      const isMcx = symbolConfig !== undefined && symbolSegment(symbolConfig) === "MCX_FUT";
      // F4 — a future is priced by its CONTRACT's feed label (the alert symbol is not a contract).
      const futLane: PositionMode = settings.globalPaperMode || symbolConfig?.paperMode === true ? "paper" : "live";
      const fut = isFut ? (isMcx ? this.mcxFuturesSnapshot(symbolConfig!, futLane, today) : this.futuresSnapshot(symbolConfig!, futLane, today)) : null;
      let ltp: number;
      if (fut) {
        ltp = fut.ltp;
      } else {
        try {
          ltp = broker.getLtp(row.symbol);
        } catch {
          // Cold feed / unknown symbol: never fabricate a price (decide() fails safe on NaN).
          ltp = NaN;
        }
      }
      const market: MarketContext = fut?.instrument ? { ltp, now: at, instrument: fut.instrument } : { ltp, now: at };
      // MCX M5 — M4 reads the date's MCX times for an MCX symbol only (null = MCX closed: outside_hours).
      if (isMcx) market.mcxDay = this.mcxDay(today);
      // A read on the hot path; the INSERT only on the day's first alert (no extra commit per alert).
      const persistedDay = dayStateRepo.get(db, today) ?? dayStateRepo.ensureToday(db, today);
      // J.2 — per-mode isolation, resolved from the same settings + symbolConfig snapshot the engine sees.
      const mode: PositionMode = settings.globalPaperMode || symbolConfig?.paperMode === true ? "paper" : "live";
      // R2 — deployed capital is DERIVED from the lane's pending + open positions (their capital
      // charge), not the day_state counter, which restarts at 0 each day (a CNC position carried
      // overnight would drop out) and never counted entries that have not filled yet.
      const deployed = positionsRepo.deployedCapital(db, mode);
      const day: DayState =
        mode === "paper"
          ? {
              ...persistedDay,
              // Simple-UX — the paper lane's capital is confirmed automatically by a saved paper capital
              // (no morning form for paper). The shared day flag is never written here: live still needs
              // today's confirmation (the trader's rule), and decide()'s gate is unchanged.
              capitalConfirmed: persistedDay.capitalConfirmed || paperCapitalStanding(settings),
              realizedPnl: persistedDay.paperRealizedPnl,
              deployedCapital: deployed,
              tradesCount: persistedDay.paperTradesCount,
              halted: persistedDay.paperHalted,
              stoppedOutToday: lockoutRepo.listSymbols(db, today),
            }
          : { ...persistedDay, deployedCapital: deployed, stoppedOutToday: lockoutRepo.listSymbols(db, today) };
      const laneSettings = mode === "paper" ? { ...settings, totalCapital: settings.paperTotalCapital } : settings;
      // F4 — a FUT symbol also reads the stored futures risk settings and TODAY's confirmed margin
      // budget (absent → futures_not_configured). Equity reads exactly what it read before.
      // MCX M5 — an MCX symbol also reads the MCX segment settings (absent = MCX OFF: segment_disabled).
      const effectiveSettings: EngineSettings = isMcx
        ? { ...laneSettings, ...this.futuresRiskSettings(today), ...this.mcxSettings() }
        : isFut
          ? { ...laneSettings, ...this.futuresRiskSettings(today) }
          : laneSettings;
      // The secret was verified (constant time) at intake, before the row existed; the stored body
      // is redacted, so the verified secret is supplied here.
      const signal: Signal = {
        secret: settings.webhookSecret,
        symbol: row.symbol,
        price: row.price,
        barTime: row.barTime,
        action: row.action as Signal["action"],
        strategyId: row.strategyId,
        firedAt: row.firedAt,
        exchange: row.exchange,
      };
      // Active positions (open AND pending, incl. entries reserved by earlier rows of this worker).
      const openPositions = positionsRepo.getActive(db);
      const ltpAgeUs = broker.getLtpAgeUs?.(fut?.label ?? row.symbol);
      trace.mark("engine.inputs", { mode, ltp: Number.isFinite(ltp) ? ltp : null, ltpAgeUs: ltpAgeUs ?? null, deployed, ...(fut ? { contract: fut.label, margin: fut.instrument?.marginPerLot ?? null, marginSource: fut.marginSource ?? null } : {}), ...(isMcx ? { segment: "MCX_FUT", mcxDay: market.mcxDay ? market.mcxDay.date : null } : {}) });
      if (ltpAgeUs !== undefined) trace.measure("ltp.tick_age", ltpAgeUs, { symbol: row.symbol });
      trace.mark("decide.start");
      const decision = decide(signal, market, symbolConfig, effectiveSettings, openPositions, day);
      trace.mark("decide.end", { decision: decision.type, reason: decision.type === "SKIP" ? decision.reason : null });
      if (isFut && decision.type === "SKIP" && decision.reason === "margin_unavailable") {
        try {
          p1Once(db, at, "fut_margin_unavailable", { symbol: row.symbol, mode, contract: fut?.label ?? null, marginAsOf: fut?.instrument?.marginAsOf ?? null });
        } catch {
          /* an alert write must not change the outcome */
        }
      }
      return { decision, ltp, mode, label: fut?.label ?? null, marginFallback: fut?.marginSource === "fallback" ? { perLot: fut.instrument?.marginPerLot ?? null, contract: fut.label } : null };
    };

    try {
      settingsRepo.get(db);
    } catch (e) {
      // A missing settings row (misconfiguration): not a trading skip — the row fails loudly.
      trace.setOutcome("ERROR", "settings_missing");
      db.transaction(() => {
        inboxRepo.finish(db, row.id, { state: "failed", decision: null, reason: "settings_missing", at: nowDate });
        auditRepo.append(db, "error", null, null, "settings_missing", sinceReceiptMs());
      })();
      trace.mark("inbox.done", { id: row.id, state: "failed", reason: "settings_missing" });
      metrics.incError();
      log.error("webhook_settings_missing", { message: errMsg(e) });
      return "finished";
    }

    type Step =
      | { kind: "outcome"; outcome: RowOutcome }
      | { kind: "needReady"; label: string | null }
      | { kind: "reserved"; reservation: EntryReservation }
      | { kind: "close"; decision: CloseDecision; mode: PositionMode };
    /**
     * Decide and (on PLACE) reserve as ONE IMMEDIATE transaction (review N1): the write lock is taken
     * BEFORE the inputs are read, so no other connection / process can commit an entry between the
     * gauntlet's reads and the reservation. `checkReady`: a live PLACE first leaves to await R1's
     * readiness (async, so outside any transaction) and comes back with checkReady=false.
     */
    const decideAndReserve = (checkReady: boolean): Step =>
      db.transaction((): Step => {
        const ev = evaluate();
        // v3 — a close (EXIT / a reversal's close half): nothing is reserved here; the close runs
        // after this commit, off the serial step.
        if (ev.decision.type === "EXIT" || ev.decision.type === "REVERSE") return { kind: "close", decision: ev.decision, mode: ev.mode };
        if (ev.decision.type === "SKIP") {
          // v3 — a delayed chart: refused, and the trader is paged (once a day).
          if (ev.decision.reason === "delayed_data_alert") {
            try {
              p1Once(db, nowDate, "delayed_data_alert", { symbol: row.symbol, exchange: row.exchange, inboxId: row.id });
            } catch {
              /* an alert write must not change the outcome */
            }
          }
          // v3 — an EXIT / reversal while the entry has not filled: wait for it (bounded).
          if (ev.decision.reason === "position_pending") {
            const ageMs = nowDate.getTime() - Date.parse(row.receivedAt);
            if (Number.isFinite(ageMs) && ageMs <= this.maxAgeMs) return { kind: "outcome", outcome: hold("position_pending") };
            if (isExit) {
              try {
                p1Once(db, nowDate, "exit_position_pending", { symbol: row.symbol, inboxId: row.id });
              } catch {
                /* an alert write must not change the outcome */
              }
            }
          }
          // Right after a restart the LTP feed may still be connecting: an alert that fails ONLY on
          // the cold price waits (bounded by the warm-up window and the staleness rule).
          if (
            ev.decision.reason === "outside_price_band" &&
            !Number.isFinite(ev.ltp) &&
            performance.now() - this.startedAtMono < this.ltpWarmupMs
          ) {
            return { kind: "outcome", outcome: hold("ltp_cold") };
          }
          if (
            this.deps.holdLiveOnMissingLtp &&
            ev.mode === "live" &&
            ev.decision.reason === "outside_price_band" &&
            !Number.isFinite(ev.ltp)
          ) {
            return { kind: "outcome", outcome: hold("ltp_unhealthy") };
          }
          return { kind: "outcome", outcome: skip(ev.decision.reason, ev.mode) };
        }
        const order = ev.decision.order;
        const isLive = (order.mode ?? "live") === "live";
        // F4 review — defence in depth: the flagged fallback margin is PAPER-only (MarginCache.quoteFor
        // never hands it to live). Should a fallback figure ever reach a non-paper entry, refuse it.
        if (ev.marginFallback && order.mode !== "paper") {
          try {
            p1Once(db, nowDate, "fut_margin_fallback_live_blocked", { symbol: row.symbol, mode: order.mode ?? "live", contract: ev.marginFallback.contract });
          } catch {
            /* an alert write must not change the outcome */
          }
          return { kind: "outcome", outcome: skip("margin_unavailable", ev.mode) };
        }
        // R1 re-verify N1(a) — LIVE entries wait for a VERIFIED ordertag echo (the canary flips it).
        if (this.deps.ordertagEcho?.required && !this.deps.ordertagEcho.verified && isLive) {
          try {
            p1Once(db, nowDate, "live_blocked_echo_unverified", { symbol: row.symbol });
          } catch {
            /* an alert write must not change the outcome */
          }
          log.warn("webhook_decision", { symbol: row.symbol, reason: "live_blocked_echo_unverified" });
          return { kind: "outcome", outcome: skip("live_blocked_echo_unverified", "live") };
        }
        if (checkReady && isLive && this.deps.ensureLiveEntriesReady) return { kind: "needReady", label: ev.label };
        const at = now();
        const r = this.deps.orderManager.reserveEntry(order, {
          capitalCharge: reservationCharge(order, ev.ltp),
          inboxId: row.id,
          ...(order.instrument?.kind === "FUT" && Number.isFinite(ev.ltp) ? { entryEstimate: ev.ltp } : {}),
        });
        // Defensive: the row must still be 'received' (one worker per DB); otherwise roll it ALL back.
        if (!inboxRepo.markProcessing(db, row.id, { positionId: r.positionId, mode: order.mode ?? "live", at })) {
          throw new InboxRowTaken(row.id);
        }
        auditRepo.append(db, "decision", row.body, "PLACE", null);
        // Lead's decision 1 — a PAPER futures entry sized on the flagged fallback margin says so.
        if (ev.marginFallback) {
          auditRepo.append(
            db,
            "decision",
            JSON.stringify({ symbol: row.symbol, lane: ev.mode, contract: ev.marginFallback.contract, marginPerLot: ev.marginFallback.perLot, fallbackPct: this.deps.futures?.margins?.fallbackPct ?? null, positionId: r.positionId, note: "PAPER: margin sized by the flagged fallback (no Angel margin quote) — not Angel's figure" }),
            "MARGIN_FALLBACK",
            "fut_margin_fallback",
          );
        }
        return { kind: "reserved", reservation: r };
      }).immediate();

    let step = decideAndReserve(true);
    if (step.kind === "close") return this.startClose(row, step.decision, step.mode, trace, sinceReceiptMs);
    if (step.kind === "needReady") {
      // R1 — live readiness (today's session + the tag sequence past every tag the broker saw today).
      // Not ready → HELD (retried) rather than refused: R2's answer to R1's boot 503. NOTE: this await
      // blocks the serial queue (rows are decided one at a time); the not-ready answer is reused for
      // the rest of the pass, and once verified the check is a cheap in-memory hit.
      let reason: string | null = this.passNotReady;
      if (reason === null) {
        try {
          // F4 — a future's fresh-tick check is on its CONTRACT's label.
          const r = await this.deps.ensureLiveEntriesReady!(step.label ?? row.symbol);
          reason = r === true ? null : r === false ? "tag_sequence_unverified" : r.ready ? null : r.reason;
        } catch {
          reason = "tag_sequence_unverified";
        }
      }
      if (reason !== null) {
        // R3a — a per-symbol reason (a stale tick) must not hold the other symbols' rows of this pass.
        if (!reason.startsWith("ltp_")) this.passNotReady = reason;
        if (reason === "session_stale" || reason === "no_session") {
          try {
            p1Once(db, nowDate, "live_refused_session_stale", { symbol: row.symbol, reason });
          } catch {
            /* an alert write must not change the outcome */
          }
        }
        log.warn("webhook_place_held", { symbol: row.symbol, reason });
        return hold(reason);
      }
      if (this.stopping) return "held";
      // Review F3 — the await may have taken seconds: re-apply the staleness bound, then decide again
      // on fresh inputs inside the IMMEDIATE transaction that also reserves.
      if (staleNow(now())) return "finished";
      step = decideAndReserve(false);
    }
    if (step.kind === "outcome") return step.outcome;
    if (step.kind === "needReady") return "held"; // unreachable (checkReady=false)
    if (step.kind === "close") return this.startClose(row, step.decision, step.mode, trace, sinceReceiptMs);
    const reservation = step.reservation;
    this.deps.fault?.("inbox.after_reserve");

    this.inFlightIds.add(row.id);
    const send = this.send(row, reservation, sinceReceiptMs, trace).finally(() => {
      this.inFlightIds.delete(row.id);
      this.sends.delete(send);
    });
    this.sends.add(send);
    return "reserved";
  }

  // ── Trading rules v3 — the signal close (EXIT / a reversal's close half) ────────────────────

  /**
   * Start the close of a decided EXIT / REVERSE (synchronous part, on the serial step). A reversal
   * that already sent its close and is decided REVERSE again either waits (the close is still in
   * flight) or has FAILED (its close ended without closing the row): never a second close for it.
   */
  private startClose(row: InboxRecord, d: CloseDecision, mode: PositionMode, trace: Trace, sinceReceiptMs: () => number | null): RowOutcome {
    const { db } = this.deps;
    const om = this.deps.orderManager;
    const posId = d.close.positionId;
    const tried = this.reverseTried.get(row.id);
    if (d.type === "REVERSE" && tried?.posId === posId) {
      if (om.closeInFlight(posId)) {
        // Review MED-3 — re-read the order book every few seconds: a fill whose push was missed is
        // booked from the book (never a second exit: settleSquareOffs never sends).
        if (performance.now() - tried.settledAt < this.reverseSettleMs) return this.holdReverse(row, posId, trace);
        tried.settledAt = performance.now();
        this.closingIds.add(row.id);
        const task = this.settleClose(row, posId, trace).finally(() => {
          this.closingIds.delete(row.id);
          this.sends.delete(task);
          this.notify();
        });
        this.sends.add(task);
        return "closing";
      }
      // The close ended without closing (rejected / cancelled after the ack): phase 2 never runs. The
      // order manager already re-armed the stop and paged (review HIGH-1) — no second P1.
      this.closingIds.add(row.id);
      const paged = om.signalCloseFailedSince(posId, tried.startedAt);
      const task = this.closeFailed(row, d, mode, "the close ended without closing the position", trace, sinceReceiptMs, !paged).finally(() => {
        this.closingIds.delete(row.id);
        this.sends.delete(task);
        this.notify();
      });
      this.sends.add(task);
      return "closing";
    }
    auditRepo.append(db, "decision", JSON.stringify({ inboxId: row.id, symbol: row.symbol, action: row.action, positionId: posId, side: d.close.side, ...(d.type === "REVERSE" ? { to: d.to } : {}) }), d.type, d.type === "EXIT" ? "exit_close_start" : "reverse_close_start");
    // v3 (review) — a DELAYED chart's EXIT (or reversal close) is still honoured: closing reduces risk.
    if (isDelayedExchange(row.exchange)) {
      auditRepo.append(db, "error", JSON.stringify({ inboxId: row.id, symbol: row.symbol, action: row.action, exchange: row.exchange, positionId: posId }), "P2", "alert:P2:delayed_data_exit");
    }
    trace.mark("signal.close.start", { id: row.id, decision: d.type, positionId: posId, side: d.close.side });
    this.closingIds.add(row.id);
    const task = this.runClose(row, d, mode, trace, sinceReceiptMs).finally(() => {
      this.closingIds.delete(row.id);
      this.sends.delete(task);
      this.notify();
    });
    this.sends.add(task);
    return "closing";
  }

  /** The broker half of a signal close (a tracked task: the SIGTERM drain waits for it). */
  private async runClose(row: InboxRecord, d: CloseDecision, mode: PositionMode, trace: Trace, sinceReceiptMs: () => number | null): Promise<void> {
    const { db, now } = this.deps;
    const om = this.deps.orderManager;
    const posId = d.close.positionId;
    // Registered BEFORE the round: a fill that settles the close while the round is returning wakes
    // this row (see the check after the hold below).
    if (d.type === "REVERSE") this.reverseWaits.set(posId, row.id);
    const startedAt = now().getTime();
    let out: SquareOffOutcome;
    try {
      out = await om.closeOnSignal(posId, d.type === "EXIT" ? "signal_exit" : "reversal");
    } catch (e) {
      if (e instanceof SimulatedCrash || this.crashed) {
        this.crash();
        return;
      }
      out = { kind: "failed", message: errMsg(e) };
    }
    if (this.crashed) return;
    trace.mark("signal.close.round", { id: row.id, positionId: posId, outcome: out.kind });
    if (d.type === "REVERSE") {
      this.reverseTried.set(row.id, { posId, startedAt, settledAt: performance.now() });
      this.reverseWaits.set(posId, row.id);
    }
    // Review L4 — the broker was already flat (closed by hand): nothing was sent and no leg touched (P1
    // from the order manager; the supervisor settles the row); the alert ends here (no new side).
    if (out.kind === "broker_flat") {
      try {
        db.transaction(() => {
          inboxRepo.finish(db, row.id, { state: "done", decision: "SKIP", reason: "exit_broker_flat", at: now(), mode });
          auditRepo.append(db, "decision", row.body, "SKIP", "exit_broker_flat", sinceReceiptMs());
        })();
      } catch (e) {
        getLogger().error("inbox_close_finish_error", { id: row.id, message: errMsg(e) });
      }
      this.forgetReverse(row.id);
      trace.setOutcome("SKIP", "exit_broker_flat");
      trace.mark("inbox.done", { id: row.id, state: "done", decision: "SKIP", reason: "exit_broker_flat", positionId: posId });
      getMetrics().incWebhook("exit_broker_flat");
      return;
    }
    // The position's entry is not known at the broker yet (no order id): wait for it, bounded by
    // MAX_ALERT_AGE_S (an EXIT then gives up with P1 exit_position_pending).
    if (out.kind === "entry_unresolved") {
      this.reverseTried.delete(row.id);
      const ageMs = now().getTime() - Date.parse(row.receivedAt);
      try {
        if (Number.isFinite(ageMs) && ageMs <= this.maxAgeMs) {
          const current = inboxRepo.get(db, row.id);
          if (current?.heldReason !== "position_pending") auditRepo.append(db, "decision", row.body, "HOLD", "position_pending");
          inboxRepo.hold(db, row.id, "position_pending", now());
          this.heldUntil.set(row.id, performance.now() + this.holdRetryMs);
          this.scheduleRetry();
          trace.mark("inbox.held", { id: row.id, reason: "position_pending", positionId: posId });
          return;
        }
        db.transaction(() => {
          inboxRepo.finish(db, row.id, { state: "done", decision: "SKIP", reason: "position_pending", at: now(), mode });
          auditRepo.append(db, "decision", row.body, "SKIP", "position_pending", sinceReceiptMs());
        })();
        if (d.type === "EXIT") p1Once(db, now(), "exit_position_pending", { symbol: row.symbol, inboxId: row.id, positionId: posId });
      } catch (e) {
        getLogger().error("inbox_close_finish_error", { id: row.id, message: errMsg(e) });
      }
      this.forgetReverse(row.id);
      trace.setOutcome("SKIP", "position_pending");
      trace.mark("inbox.done", { id: row.id, state: "done", decision: "SKIP", reason: "position_pending", positionId: posId });
      return;
    }
    // A still-working entry was cancelled with nothing filled (closed 'unfilled'): an EXIT is done; a
    // reversal is now flat and decides its new side at once.
    if (out.kind === "entry_cancelled" && d.type === "EXIT") {
      try {
        db.transaction(() => {
          inboxRepo.finish(db, row.id, { state: "done", decision: "EXIT", reason: "entry_cancelled", at: now(), mode });
          auditRepo.append(db, "decision", row.body, "EXIT", "entry_cancelled", sinceReceiptMs());
        })();
      } catch (e) {
        getLogger().error("inbox_close_finish_error", { id: row.id, message: errMsg(e) });
      }
      trace.setOutcome("EXIT", "entry_cancelled");
      trace.mark("inbox.done", { id: row.id, state: "done", decision: "EXIT", reason: "entry_cancelled", positionId: posId });
      getMetrics().incWebhook("exit");
      return;
    }
    const sent = out.kind === "placed" || out.kind === "working";
    const settled = out.kind === "closed" || out.kind === "leg_filled" || out.kind === "entry_cancelled";
    if (!sent && !settled) {
      await this.closeFailed(row, d, mode, out.kind === "failed" ? out.message : out.kind, trace, sinceReceiptMs);
      return;
    }
    try {
      if (d.type === "EXIT") {
        // Already closed (a stop / target that executed while its cancel was in flight, or an
        // earlier close that just settled): the EXIT found nothing to close (rule 4: no double exit).
        const reason = settled ? "exit_no_position" : null;
        const decision = settled ? "SKIP" : "EXIT";
        db.transaction(() => {
          inboxRepo.finish(db, row.id, { state: "done", decision, reason, at: now(), mode });
          auditRepo.append(db, "decision", row.body, decision, reason ?? "exit_close_sent", sinceReceiptMs());
        })();
        trace.setOutcome(decision, reason);
        trace.mark("inbox.done", { id: row.id, state: "done", decision, reason, positionId: posId });
        getMetrics().incWebhook(reason ?? "exit");
        getLogger().info("webhook_decision", { symbol: row.symbol, reason: reason ?? "exit", positionId: posId });
        return;
      }
      // REVERSE — phase 2 waits for the CONFIRMED close (the row booked closed). Already settled:
      // decide again at once; otherwise hold until onExitSettled wakes the row.
      if (settled) {
        this.heldUntil.delete(row.id);
        trace.mark("signal.close.confirmed", { id: row.id, positionId: posId, outcome: out.kind });
      } else {
        this.holdReverse(row, posId, trace);
        // The close may have been booked while this round returned: then decide again at once.
        if (positionsRepo.getById(db, posId)?.status === "open") {
          this.heldUntil.set(row.id, performance.now() + this.holdRetryMs);
          this.scheduleRetry();
        } else {
          this.heldUntil.delete(row.id);
        }
      }
    } catch (e) {
      getLogger().error("inbox_close_finish_error", { id: row.id, message: errMsg(e) });
    }
  }

  /**
   * Review MED-3 — a waiting reversal re-reads the order book for its close (a missed fill push). The
   * row stays held; a booked close wakes it through onExitSettled, an ended one fails it next pass.
   */
  private async settleClose(row: InboxRecord, posId: number, trace: Trace): Promise<void> {
    let out: string;
    try {
      out = await this.deps.orderManager.settleSignalClose(posId);
    } catch (e) {
      if (e instanceof SimulatedCrash) {
        this.crash();
        return;
      }
      out = `error: ${errMsg(e)}`;
    }
    if (this.crashed) return;
    trace.mark("signal.close.settled", { id: row.id, positionId: posId, outcome: out });
    if (out === "working" || out === "unresolved" || out.startsWith("error")) {
      this.holdReverse(row, posId, trace);
      this.heldUntil.set(row.id, performance.now() + this.holdRetryMs);
      this.scheduleRetry();
    } else {
      this.heldUntil.delete(row.id); // closed (booked) or ended: decide again now
    }
  }

  /** A reversal row waiting for its close to settle: held 'reverse_closing' (audited once). */
  private holdReverse(row: InboxRecord, positionId: number, trace: Trace): RowOutcome {
    const { db, now } = this.deps;
    const current = inboxRepo.get(db, row.id);
    if (current?.heldReason !== "reverse_closing") auditRepo.append(db, "decision", row.body, "HOLD", "reverse_closing");
    inboxRepo.hold(db, row.id, "reverse_closing", now());
    this.reverseWaits.set(positionId, row.id);
    trace.mark("inbox.held", { id: row.id, reason: "reverse_closing", positionId });
    return "held";
  }

  /**
   * A signal close that did not close the position: never leave it naked (the stop kept or
   * re-armed — OrderManager.endFailedSignalClose), P1, and the row ends WITHOUT the new side.
   */
  private async closeFailed(row: InboxRecord, d: CloseDecision, mode: PositionMode, why: string, trace: Trace, sinceReceiptMs: () => number | null, page = true): Promise<void> {
    const { db, now } = this.deps;
    const posId = d.close.positionId;
    let after: Awaited<ReturnType<OrderManager["endFailedSignalClose"]>> | null = null;
    try {
      after = await this.deps.orderManager.endFailedSignalClose(posId);
    } catch (e) {
      if (e instanceof SimulatedCrash) {
        this.crash();
        return;
      }
      getLogger().error("signal_close_protect_error", { positionId: posId, message: errMsg(e) });
    }
    if (this.crashed) return;
    const kind = d.type === "EXIT" ? "exit_close_failed" : "reverse_close_failed";
    const payload = JSON.stringify({ inboxId: row.id, symbol: row.symbol, positionId: posId, side: d.close.side, why, open: after?.open ?? null, stop: after?.stop ?? null, rearmed: after?.rearmed ?? null, closeInFlight: after?.inFlight ?? null });
    try {
      db.transaction(() => {
        // EXIT: the alert was acted on and failed; REVERSE: nothing of it happened (no new side).
        if (d.type === "EXIT") inboxRepo.finish(db, row.id, { state: "failed", decision: "EXIT", reason: kind, at: now(), mode });
        else inboxRepo.finish(db, row.id, { state: "done", decision: "SKIP", reason: kind, at: now(), mode });
        auditRepo.append(db, "decision", row.body, d.type === "EXIT" ? "EXIT" : "SKIP", kind, sinceReceiptMs());
        // Literal reasons (R4's alert catalogue scans for them; both are labelled in trader-labels.ts).
        // Not again when the order manager already paged this failed close (review HIGH-1).
        if (page) auditRepo.append(db, "error", payload, "P1", d.type === "EXIT" ? "alert:P1:exit_close_failed" : "alert:P1:reverse_close_failed");
      })();
    } catch (e) {
      getLogger().error("inbox_close_finish_error", { id: row.id, message: errMsg(e) });
    }
    this.forgetReverse(row.id);
    trace.setOutcome(d.type === "EXIT" ? "EXIT" : "SKIP", kind);
    trace.mark("inbox.done", { id: row.id, state: d.type === "EXIT" ? "failed" : "done", decision: d.type === "EXIT" ? "EXIT" : "SKIP", reason: kind, positionId: posId });
    getMetrics().incWebhook(kind);
    getMetrics().incError();
    getLogger().error("webhook_signal_close_failed", { symbol: row.symbol, positionId: posId, kind, why });
  }

  /** The broker half of a reserved entry (outside the serial decide + reserve step). */
  private async send(row: InboxRecord, r: EntryReservation, sinceReceiptMs: () => number | null, trace: Trace): Promise<void> {
    const { db, now } = this.deps;
    const log = getLogger();
    const metrics = getMetrics();
    try {
      const { entryOrderId } = await this.deps.orderManager.sendEntry(r);
      if (this.crashed) return;
      db.transaction(() => {
        inboxRepo.finish(db, row.id, { state: "done", decision: "PLACE", reason: null, at: now(), entryOrderId });
        auditRepo.append(db, "order", JSON.stringify({ inboxId: row.id, symbol: r.spec.symbol, qty: r.spec.qty, side: r.spec.side, mode: r.spec.mode ?? null, entryOrderId }), "PLACE", null, sinceReceiptMs());
      })();
      trace.setOutcome("PLACE", null);
      trace.mark("inbox.done", { id: row.id, state: "done", decision: "PLACE", entryOrderId });
      metrics.incWebhook("placed");
      metrics.incOrderPlaced();
      log.info("webhook_decision", { symbol: row.symbol, reason: "placed", entryOrderId });
    } catch (e) {
      if (e instanceof SimulatedCrash || this.crashed) {
        this.crash();
        return;
      }
      const message = errMsg(e);
      try {
        // Review F5 — classify from the POSITION, whatever the exception: only a row the order manager
        // marked 'failed' (the entry definitely never reached the broker) fails the alert. The broker's
        // text stays in OUR audit log only; it is never returned to a caller.
        const pos = positionsRepo.getById(db, r.positionId);
        const entryOrderId = db.query<{ e: string | null }, [number]>("SELECT entry_order_id AS e FROM positions WHERE id = ?").get(r.positionId)?.e ?? null;
        // R3a review — a gateway token rejection: the entry never reached the exchange. Re-queue the
        // SAME row once (the worker re-decides it from scratch after the re-mint), in one transaction.
        if (pos?.status === "failed" && this.deps.authRequeueEntry && isGatewayTokenRejection(e)) {
          const requeued = db.transaction(() => {
            if (!inboxRepo.requeueAfterAuth(db, row.id, now())) return false;
            const payload = JSON.stringify({ inboxId: row.id, symbol: row.symbol, positionId: r.positionId, ordertag: r.ordertag, code: (e as { errorcode?: string }).errorcode });
            auditRepo.append(db, "decision", payload, "HOLD", "entry_auth_requeued", sinceReceiptMs());
            auditRepo.append(db, "error", payload, "P2", "alert:P2:entry_auth_requeued");
            return true;
          })();
          if (requeued) {
            trace.mark("inbox.auth_requeued", { id: row.id, ordertag: r.ordertag });
            log.warn("webhook_entry_auth_requeued", { symbol: row.symbol, message });
            this.heldUntil.set(row.id, performance.now() + this.holdRetryMs);
            this.scheduleRetry();
            metrics.incError();
            return;
          }
        }
        if (pos?.status === "failed") {
          db.transaction(() => {
            inboxRepo.finish(db, row.id, { state: "failed", decision: "PLACE", reason: "place_failed", at: now() });
            auditRepo.append(db, "error", null, null, `place_failed: ${message}`, sinceReceiptMs());
          })();
          trace.setOutcome("ERROR", "place_failed");
          trace.mark("inbox.done", { id: row.id, state: "failed", reason: "place_failed" });
        } else if (entryOrderId !== null) {
          // At the broker and recorded: the alert is placed, whatever went wrong after.
          db.transaction(() => {
            inboxRepo.finish(db, row.id, { state: "done", decision: "PLACE", reason: null, at: now(), entryOrderId });
            auditRepo.append(db, "error", JSON.stringify({ inboxId: row.id, entryOrderId }), null, `place_after_ack_error: ${message}`, sinceReceiptMs());
          })();
          trace.setOutcome("PLACE", null);
          trace.mark("inbox.done", { id: row.id, state: "done", decision: "PLACE", entryOrderId });
        } else {
          // It may be at the broker: held 'processing' (never re-sent); the supervisor settles it by tag.
          inboxRepo.note(db, row.id, "entry_unresolved", now());
          const why = e instanceof OrderOutcomeUnknownError ? "place_unresolved" : "place_unresolved_error";
          auditRepo.append(db, "error", JSON.stringify({ inboxId: row.id, ordertag: r.ordertag }), null, `${why}: ${message}`, sinceReceiptMs());
          trace.setOutcome("ERROR", "entry_unresolved");
          trace.mark("inbox.unresolved", { id: row.id, ordertag: r.ordertag });
        }
      } catch (e2) {
        log.error("inbox_finish_error", { id: row.id, message: errMsg(e2) });
      }
      metrics.incError();
      log.error("webhook_place_failed", { symbol: row.symbol, message });
    }
  }
}
