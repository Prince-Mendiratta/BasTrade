// F3 review HIGH-2 / HIGH-3 / MEDIUM-6 — the EXIT watchdog, run on every supervisor-loop tick (both
// lanes). It decides WHEN; the OrderManager steps (checkGappedStop / repriceExit / expireEntry) run
// under the position lock and go through the usual guards.
//
//   1. LIMIT entry TTL (MEDIUM-6; equity since the Dec 2026 order-type swap). A LIMIT entry still
//      working after its TTL — futEntryTtlS for a future, eqEntryTtlS for an equity limit_sll entry —
//      is cancelled (proven): nothing filled → closed 'unfilled' (the reservation is released);
//      part-filled → the filled quantity is kept and protected, the remainder cancelled. A MARKET
//      entry (legacy equity) is never expired.
//   2. Stop gap-through (HIGH-2). Angel shows a triggered SL-L as plain "open", so a stop the market
//      gapped through looks like a working stop. When the contract's LTP has stayed beyond an SL-L's
//      trigger for stopGapThroughS, its limit is modified to the policy's marketable exit price (the
//      quote ∓ the exit buffer, inside the exchange's 2% SL-L gap), at most stopRepriceAttempts times;
//      then the target and the stop are cancelled (proven) and ONE LIMIT flatten goes out — P1
//      stop_gapped_through — booked as a stop-loss (lockout) when it fills. Kind-agnostic: any SL-L
//      stop (equity limit_sll too); an SL-M (legacy equity) is never touched.
//   3. Exit reprice (HIGH-3). A working square-off (Q) or flatten (F) LIMIT that the market has left
//      behind (no longer marketable) for exitRepriceAfterS is modified to the fresh quote ∓ the exit
//      buffer, at most exitRepriceAttempts times; then P1 exit_reprice_exhausted (once).
//   LIVE never modifies or sends inside SmartAPI's 15:15–15:20 order-entry block, and never reprices a
//   square-off within deadlineMarginS of its segment's deadline (Angel's RMS owns it then). MCX M1 —
//   both are asked of the ROW's segment profile (src/market/segmentProfile.ts; byte-identical for NSE):
//   NSE's block never holds an MCX row, and a segment with no square-off window here (MCX until M2)
//   counts as past its deadline (no reprice).
//
// CADENCE (review, the equity order-type swap). tick() runs all three on the supervisor loop (15 s in
// market hours). Step 2 ALSO runs alone on a fast timer (startFastStops, DEFAULT_FAST_STOPS_MS = 2 s):
// under SL-M a gapped stop exited at once; under SL-L this watchdog is the exit, so it must notice in
// seconds — a gap is seen within 2 s, repriced once it is stopGapThroughS old (~5–7 s), each further
// reprice ~5–7 s later, the flatten after the last (~20–28 s). The fast pass reads the in-memory LTP and
// calls REST only when it acts; a row mid-escalation ('flattening' — settling it reads the book every
// pass) is left to the 15 s tick, as are the entry TTL (effectively TTL + up to 15 s) and the exit
// reprice (up to afterS + 15 s).
//
// THE SETTINGS ARE THE TRADER'S DECISION (defaults are proposals): the gap-through seconds, the
// reprice attempts and the entry TTL.

import type { Database } from "bun:sqlite";
import { auditRepo, ordersRepo, positionsRepo, settingsRepo, type PositionMode } from "../store/repositories.ts";
import { getLogger } from "../observability/logger.ts";
import { hhmmMinutes, istDate, istMidnight } from "../util/calendar.ts";
import { DEFAULT_SQUAREOFF_DEADLINE_MARGIN_S } from "./eodTimes.ts";
import { profileOf } from "../market/segmentProfile.ts";
import { segmentOf } from "../market/segment.ts";
import { supervisorInterval } from "./reconcilerLoop.ts";

/** supervisorInterval's market-hours value (its off-hours one is 5 min). */
const MARKET_SUPERVISOR_MS = 15_000;
import { DEFAULT_STOP_FLATTEN_ATTEMPTS, type GapStep, type OrderManager } from "./orderManager.ts";
import type { SupervisorAlert } from "./supervisor.ts";

/** Proposed default — THE TRADER DECIDES: an equity LIMIT entry still working after 30 s is cancelled. */
export const DEFAULT_EQ_ENTRY_TTL_S = 30;
/** Review — the stop gap-through step's own timer (ms): a gapped SL-L is seen within 2 s. */
export const DEFAULT_FAST_STOPS_MS = 2_000;
/** Off-hours cadence of the fast pass (the supervisor's own): nothing trades, so nothing gaps. */
export const FAST_STOPS_OFF_HOURS_MS = 5 * 60_000;

/**
 * The fast pass's cadence: 2 s in the supervisor's market window (a trading day, 09:00–15:35 IST),
 * else 5 min — a 2 s timer around the clock would also cut every idle stretch of a skip-idle sim
 * (src/sim/skipClock.ts jumps only up to the earliest pending timer) into 2 s slices.
 * MCX M7 — the same union as the supervisor's: also the MCX session while MCX is supervised.
 */
export function fastStopsInterval(now: Date, isTradingDay?: (istDate: string) => boolean, mcxSupervised?: () => boolean): number {
  return supervisorInterval(now, isTradingDay, mcxSupervised) === MARKET_SUPERVISOR_MS ? DEFAULT_FAST_STOPS_MS : FAST_STOPS_OFF_HOURS_MS;
}
/**
 * Review nit — a fast pass that READ the book and found nothing to do for a stop (its order is not
 * working, or a kept stop's limit cannot move) waits these delays before reading again for the same
 * stop (the last repeats): it must not take Angel's ~1/s order-book slot every 2 s, overnight included.
 * Reset when the outcome or the stop's order id changes.
 */
export const FAST_STOPS_BACKOFF_MS: readonly number[] = Object.freeze([10_000, 30_000]);

export interface ExitWatchdogSettings {
  /** The LTP must stay beyond an SL-L's trigger this long before its limit is repriced. */
  stopGapThroughS: number;
  /** Limit reprices of a gapped-through stop before it is cancelled and flattened. */
  stopRepriceAttempts: number;
  /**
   * Round 3 — gap flattens per position. A flatten that ends unfilled re-arms the stop at once (a new
   * cycle may escalate again); once these are used the stop is simply kept (P1 stop_gap_flatten_exhausted).
   */
  stopFlattenAttempts: number;
  /** A Q / F exit LIMIT left behind by the market this long (since placed / last repriced) is repriced. */
  exitRepriceAfterS: number;
  /** Reprices of one exit LIMIT before P1 exit_reprice_exhausted. */
  exitRepriceAttempts: number;
  /** A futures LIMIT entry still working this long after it was placed is cancelled. */
  futEntryTtlS: number;
  /** MCX M6 — the same for an MCX LIMIT entry (its own setting; the trader decides). */
  mcxEntryTtlS: number;
  /** An equity LIMIT entry (limit_sll) still working this long after it was placed is cancelled. */
  eqEntryTtlS: number;
  /** LIVE: no square-off reprice within this many seconds of the segment's deadline. */
  deadlineMarginS: number;
}

/** Proposed defaults — THE TRADER DECIDES (gap-through 5 s, 3 + 3 reprices, entry TTLs 30 s). */
export const DEFAULT_EXIT_WATCHDOG_SETTINGS: Readonly<ExitWatchdogSettings> = Object.freeze({
  stopGapThroughS: 5,
  stopRepriceAttempts: 3,
  stopFlattenAttempts: DEFAULT_STOP_FLATTEN_ATTEMPTS,
  exitRepriceAfterS: 5,
  exitRepriceAttempts: 3,
  futEntryTtlS: 30,
  mcxEntryTtlS: 30,
  eqEntryTtlS: DEFAULT_EQ_ENTRY_TTL_S,
  deadlineMarginS: DEFAULT_SQUAREOFF_DEADLINE_MARGIN_S,
});

export interface ExitWatchdogDeps {
  db: Database;
  orderManager: OrderManager;
  now: () => Date;
  /** Default both lanes. */
  lanes?: readonly PositionMode[];
  settings?: Partial<ExitWatchdogSettings> | (() => Partial<ExitWatchdogSettings>);
  /** Default: an `alert:<level>:<code>` audit row + a log line. */
  alert?: (a: SupervisorAlert) => void;
  /** LIVE orders need a usable Angel session; false → the live lane is skipped this tick. Default true. */
  liveReady?: () => boolean;
}

export interface ExitWatchdogReport {
  entriesExpired: number;
  stopsRepriced: number;
  stopsFlattened: number;
  exitsRepriced: number;
}

export class ExitWatchdog {
  private readonly db: Database;
  private readonly mgr: OrderManager;
  private readonly now: () => Date;
  private readonly lanes: readonly PositionMode[];
  private readonly settingsOf: () => ExitWatchdogSettings;
  private readonly alertSink: (a: SupervisorAlert) => void;
  private readonly liveReady: () => boolean;

  constructor(deps: ExitWatchdogDeps) {
    this.db = deps.db;
    this.mgr = deps.orderManager;
    this.now = deps.now;
    this.lanes = deps.lanes ?? ["live", "paper"];
    const s = deps.settings;
    this.settingsOf = () => ({ ...DEFAULT_EXIT_WATCHDOG_SETTINGS, ...(typeof s === "function" ? s() : (s ?? {})) });
    this.alertSink = deps.alert ?? defaultAlert(deps.db);
    this.liveReady = deps.liveReady ?? (() => true);
  }

  /** One pass. Never throws for a row (P1 exit_watchdog_error instead) — except a drill's SimulatedCrash. */
  async tick(): Promise<ExitWatchdogReport> {
    const report: ExitWatchdogReport = { entriesExpired: 0, stopsRepriced: 0, stopsFlattened: 0, exitsRepriced: 0 };
    const s = this.settingsOf();
    for (const lane of this.lanes) {
      if (lane === "live" && !this.safeLiveReady()) continue;
      // MCX M1 — per ROW: inside its segment's order-entry block (NSE: SmartAPI's 15:15–15:20), live only.
      const at = this.now();
      const blocked: Blocked = (row) => lane === "live" && profileOf({ kind: row.kind, exchange: row.exchange }).inOrderBlock(at);
      for (const step of [() => this.entries(lane, s, report), () => this.stops(lane, s, blocked, report), () => this.exits(lane, s, blocked, report)]) {
        try {
          await step();
        } catch (e) {
          if (e instanceof Error && e.name === "SimulatedCrash") throw e;
          this.alert("P1", "exit_watchdog_error", { lane, message: e instanceof Error ? e.message : String(e) });
        }
      }
    }
    return report;
  }

  /**
   * Review — step 2 (stop gap-through) ALONE, both lanes: the fast timer's pass. Rows mid-escalation
   * are skipped (the 15 s tick settles them). Throws only a drill's SimulatedCrash.
   */
  async tickStops(): Promise<ExitWatchdogReport> {
    const report: ExitWatchdogReport = { entriesExpired: 0, stopsRepriced: 0, stopsFlattened: 0, exitsRepriced: 0 };
    const s = this.settingsOf();
    for (const lane of this.lanes) {
      if (lane === "live" && !this.safeLiveReady()) continue;
      // MCX M1 — per ROW: inside its segment's order-entry block, live only (as tick()).
      const at = this.now();
      const blocked: Blocked = (row) => lane === "live" && profileOf({ kind: row.kind, exchange: row.exchange }).inOrderBlock(at);
      try {
        await this.stops(lane, s, blocked, report, true);
      } catch (e) {
        if (e instanceof Error && e.name === "SimulatedCrash") throw e;
        this.alertOnce(`exit_watchdog_fast_error:${lane}:${istDate(this.now())}`, "P1", "exit_watchdog_error", { lane, fast: true, message: e instanceof Error ? e.message : String(e) });
      }
    }
    return report;
  }

  /** Review nit — per position: the stop it read for, the outcome, the backoff step and when to read again. */
  private readonly fastBackoff = new Map<number, { lane: PositionMode; sl: string | null; key: string; step: number; nextAt: number }>();
  private fastTimer: ReturnType<typeof setTimeout> | null = null;
  private fastPass: Promise<void> | null = null;
  private fastStarted = false;
  private fastRetired = false;

  /**
   * Review — run tickStops repeatedly, the next pass `interval` after the previous one ENDS (never
   * overlapping). `interval` may be a function of now (production: fastStopsInterval — 2 s in market
   * hours, 5 min otherwise, so nights, holidays and a skip-idle sim's idle stretches are not cut into
   * 2 s slices). Idempotent; never after stopFastStops.
   */
  startFastStops(interval: number | ((now: Date) => number) = DEFAULT_FAST_STOPS_MS): void {
    if (this.fastStarted || this.fastRetired) return;
    this.fastStarted = true;
    const delay = (): number => {
      const ms = typeof interval === "function" ? interval(this.now()) : interval;
      return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_FAST_STOPS_MS;
    };
    const schedule = (): void => {
      if (this.fastRetired) return;
      this.fastTimer = setTimeout(() => {
        this.fastTimer = null;
        if (this.fastRetired) return;
        this.fastPass = this.tickStops()
          .then(() => undefined)
          .catch((e) => {
            this.alertOnce(`exit_watchdog_fast_error:${istDate(this.now())}`, "P1", "exit_watchdog_error", { fast: true, message: e instanceof Error ? e.message : String(e) });
          })
          .finally(() => {
            this.fastPass = null;
            schedule();
          });
      }, delay());
    };
    schedule();
  }

  /** Stop the fast timer for good (the drain). A pass in flight runs to completion (idleFastStops). */
  stopFastStops(): void {
    this.fastRetired = true;
    if (this.fastTimer) clearTimeout(this.fastTimer);
    this.fastTimer = null;
  }

  /** Resolves once no fast pass is in flight. */
  async idleFastStops(): Promise<void> {
    while (this.fastPass) await this.fastPass;
  }

  /** 1. LIMIT entries past their TTL (pending rows, and open rows with a working remainder); FUT and equity. */
  private async entries(lane: PositionMode, s: ExitWatchdogSettings, report: ExitWatchdogReport): Promise<void> {
    const rows = this.db
      .query<{ id: number; kind: string | null; exchange: string | null }, [string]>(
        `SELECT id, inst_kind AS kind, inst_exchange AS exchange FROM positions WHERE mode = ?
           AND (status = 'pending' OR (status = 'open' AND qty < COALESCE(entry_qty, qty))) ORDER BY id`,
      )
      .all(lane);
    for (const { id, kind, exchange } of rows) {
      const e = ordersRepo.latestForRole(this.db, id, "E");
      if (!e || e.kind !== "LIMIT" || e.state !== "placed") continue;
      // MCX M1 — by the row's SEGMENT: NSE equity uses the equity TTL, NFO the futures one (MCX M6: MCX its own).
      const seg = segmentOf({ kind, exchange });
      const ttlS = seg === "NSE_EQ" ? s.eqEntryTtlS : seg === "MCX_FUT" ? s.mcxEntryTtlS : s.futEntryTtlS;
      if (this.now().getTime() - Date.parse(e.createdAt) < ttlS * 1000) continue;
      const out = await this.mgr.expireEntry(id);
      if (out === "closed" || out === "opened" || out === "kept") report.entriesExpired += 1;
      if (out === "unproven") this.alert("P1", "entry_ttl_cancel_unproven", { positionId: id, lane });
    }
  }

  /**
   * 2. Open rows whose current stop is an SL-L — and every row mid-escalation (it may have no stop at
   * all). `fast` (the 2 s timer): the SL-L rows only, never a row mid-escalation.
   */
  private async stops(lane: PositionMode, s: ExitWatchdogSettings, blocked: Blocked, report: ExitWatchdogReport, fast = false): Promise<void> {
    const rows = this.db
      .query<{ id: number; sl: string | null; kind: string | null; exchange: string | null }, [string]>(
        fast
          ? `SELECT p.id, p.sl_order_id AS sl, p.inst_kind AS kind, p.inst_exchange AS exchange FROM positions p JOIN orders o ON o.broker_order_id = p.sl_order_id
              WHERE p.status = 'open' AND p.mode = ? AND o.kind = 'STOPLOSS_LIMIT' AND COALESCE(p.stop_gap_state, '') <> 'flattening' ORDER BY p.id`
          : `SELECT p.id, p.sl_order_id AS sl, p.inst_kind AS kind, p.inst_exchange AS exchange FROM positions p LEFT JOIN orders o ON o.broker_order_id = p.sl_order_id
              WHERE p.status = 'open' AND p.mode = ? AND (o.kind = 'STOPLOSS_LIMIT' OR p.stop_gap_state = 'flattening') ORDER BY p.id`,
      )
      .all(lane);
    // Forget this lane's rows that left the list (closed, no SL-L any more, mid-escalation).
    if (fast) for (const [id, b] of this.fastBackoff) if (b.lane === lane && !rows.some((r) => r.id === id)) this.fastBackoff.delete(id);
    for (const row of rows) {
      const { id, sl } = row;
      const nowMs = this.now().getTime();
      const b = fast ? this.fastBackoff.get(id) : undefined;
      if (b && b.sl === sl && nowMs < b.nextAt) continue; // backed off: the last read found nothing to do
      const out = await this.mgr.checkGappedStop(id, { gapThroughS: s.stopGapThroughS, maxAttempts: s.stopRepriceAttempts, flattenAttempts: s.stopFlattenAttempts, blocked: blocked(row) });
      if (fast) this.noteFastOutcome(id, lane, sl, out, nowMs);
      this.recordGap(id, lane, out, report);
    }
  }

  /**
   * Review nit — a read that found nothing to do (the stop's order is not working, or a kept stop's
   * limit cannot move) backs the fast pass off for this stop: 10 s, then 30 s, …; anything else (or a
   * different stop / outcome) resets it.
   */
  private noteFastOutcome(id: number, lane: PositionMode, sl: string | null, out: GapStep, nowMs: number): void {
    const idle = out.kind === "not_working" || (out.kind === "exhausted" && !out.repriced);
    if (!idle) {
      this.fastBackoff.delete(id);
      return;
    }
    const key = out.kind === "not_working" ? `not_working:${out.status ?? "unreadable"}` : "exhausted";
    const prev = this.fastBackoff.get(id);
    const step = prev && prev.sl === sl && prev.key === key ? Math.min(prev.step + 1, FAST_STOPS_BACKOFF_MS.length - 1) : 0;
    this.fastBackoff.set(id, { lane, sl, key, step, nextAt: nowMs + FAST_STOPS_BACKOFF_MS[step]! });
  }

  private recordGap(positionId: number, lane: PositionMode, out: GapStep, report: ExitWatchdogReport): void {
    const pos = positionsRepo.getById(this.db, positionId);
    const base = { positionId, symbol: pos?.symbol ?? null, side: pos?.side ?? null, lane };
    switch (out.kind) {
      case "repriced":
        report.stopsRepriced += 1;
        return;
      case "flattening_sent":
        report.stopsFlattened += 1;
        this.alert("P1", "stop_gapped_through", { ...base, why: out.why, flattenOrderId: out.orderId, qty: out.qty, attempt: out.attempt });
        return;
      case "cancel_unproven":
        this.alert("P1", "stop_gapped_through", { ...base, why: out.why, cancelUnproven: out.orderId });
        return;
      case "unresolved":
        this.alert("P1", "stop_gapped_through", { ...base, why: out.why, unresolved: out.reason });
        return;
      case "flatten_failed":
        // Round 3 — a P1 per failed flatten attempt; the stop has been re-armed (rearmed = legs placed).
        this.alert("P1", "stop_gap_flatten_failed", { ...base, attempt: out.attempt, message: out.message, rearmed: out.rearmed });
        return;
      case "exhausted":
        this.alertOnce(`stop_gap_flatten_exhausted:${positionId}:${istDate(this.now())}`, "P1", "stop_gap_flatten_exhausted", {
          ...base,
          flattens: out.flattens,
          message:
            "every gap flatten failed: the stop is KEPT and its limit is still repriced (modify only), but it may not fill — the position is effectively unprotected: act by hand (docs/runbooks/exit-watchdog.md)",
        });
        return;
      case "unpriceable":
        this.alertOnce(`stop_gap_unpriceable:${positionId}:${istDate(this.now())}`, "P1", "stop_gap_unpriceable", { ...base, message: out.message });
        return;
      default:
        return;
    }
  }

  /** 3. Working Q / F exit LIMITs of open rows. */
  private async exits(lane: PositionMode, s: ExitWatchdogSettings, blocked: Blocked, report: ExitWatchdogReport): Promise<void> {
    const rows = this.db
      .query<{ pid: number; iid: number; role: string; kind: string | null; exchange: string | null }, [string]>(
        `SELECT p.id AS pid, o.id AS iid, o.role AS role, p.inst_kind AS kind, p.inst_exchange AS exchange FROM positions p JOIN orders o ON o.position_id = p.id
          WHERE p.status = 'open' AND p.mode = ? AND o.role IN ('Q', 'F') AND o.kind = 'LIMIT' AND o.state = 'placed'
            AND COALESCE(o.filled_qty, 0) < o.qty ORDER BY o.id`,
      )
      .all(lane);
    for (const r of rows) {
      if (blocked(r)) continue;
      if (lane === "live" && r.role === "Q" && this.pastDeadlineMargin(r.pid, s.deadlineMarginS)) continue;
      const out = await this.mgr.repriceExit(r.pid, r.iid, { afterS: s.exitRepriceAfterS, maxAttempts: s.exitRepriceAttempts });
      if (out.kind === "repriced") report.exitsRepriced += 1;
      if (out.kind === "exhausted") {
        const pos = positionsRepo.getById(this.db, r.pid);
        this.alertOnce(`exit_reprice_exhausted:${r.iid}`, "P1", "exit_reprice_exhausted", { positionId: r.pid, intentId: r.iid, role: r.role, symbol: pos?.symbol ?? null, lane, reprices: out.reprices });
      }
    }
  }

  /** LIVE square-off: at / past (deadline − margin) of the row's segment today (R3's rule). */
  private pastDeadlineMargin(positionId: number, marginS: number): boolean {
    const pos = positionsRepo.getById(this.db, positionId);
    if (!pos) return true;
    const now = this.now();
    const date = istDate(now);
    // MCX M1 — the row's segment (NSE: exactly today's FUT / EQ windows). No window known → past it.
    const profile = profileOf(pos.instrument);
    const w = profile.squareOffWindow(date, { settings: settingsRepo.get(this.db), expiryToday: profile.futures && pos.instrument?.expiry === date });
    if (!w) return true;
    const deadline = istMidnight(date).getTime() + (hhmmMinutes(w.deadline) ?? 0) * 60_000;
    return now.getTime() >= deadline - marginS * 1000;
  }

  private safeLiveReady(): boolean {
    try {
      return this.liveReady();
    } catch {
      return false;
    }
  }

  private alert(level: SupervisorAlert["level"], code: string, payload: Record<string, unknown>): void {
    try {
      this.alertSink({ level, code, payload });
    } catch {
      /* an alert sink must not stop the watchdog */
    }
  }

  private alertOnce(key: string, level: SupervisorAlert["level"], code: string, payload: Record<string, unknown>): void {
    const seen = this.db.query<{ id: number }, [string]>("SELECT id FROM audit_log WHERE reason = ? LIMIT 1").get(`seen:${key}`);
    if (seen) return;
    auditRepo.append(this.db, "decision", JSON.stringify(payload), "SEEN", `seen:${key}`);
    this.alert(level, code, payload);
  }
}

/** Is this row inside its segment's order-entry block right now (live only)? */
type Blocked = (row: { kind: string | null; exchange: string | null }) => boolean;

function defaultAlert(db: Database): (a: SupervisorAlert) => void {
  return (a) => {
    getLogger().warn("exit_watchdog_alert", { level: a.level, code: a.code, ...a.payload });
    auditRepo.append(db, "error", JSON.stringify(a.payload), a.level, `alert:${a.level}:${a.code}`);
  };
}
