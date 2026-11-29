// Periodic reconciler loop — a thin timer wrapper around reconcileOnce().
//
// Why: the startup reconciler (src/execution/reconciler.ts) brings the DB view in line
// with the broker once on boot. The long-tail safety net is to re-run it on a slow
// interval (default 5 min) so silent drifts (the operator cancels something at the
// broker GUI, an RMS auto-square-off at 3:15, a broker push miss) are caught without
// waiting for a restart. The plan keeps this dead-simple: no new policy here, just a
// timer + a polling guard that mirrors OrderPoller's overlap protection.
//
// Same in-flight guard as OrderPoller: a slow reconcile (DB row count × broker
// listOrders) must NOT have a second tick stacked on top — if a previous tick is
// still running, the next is skipped.
//
// Exceptions from reconcileOnce never crash the loop; they go to onError and the next
// tick still runs.

import { istDate, istMinutes, nseCalendar } from "../util/calendar.ts";
import { getLogger } from "../observability/logger.ts";
import { getMetrics } from "../observability/metrics.ts";

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * v2 Batch A — what one reconcile pass did. Both skips are normal pre-login states, not errors:
 *   "skipped_no_session"    — no angel_session row at all (a DB that has never logged in);
 *   "skipped_stale_session" — the row was minted on an earlier IST day (its JWT is dead; the
 *                             morning login has not happened yet).
 * A plain `void` return (legacy / tests) counts as "ok".
 */
export type ReconcileOutcome = "ok" | "skipped_no_session" | "skipped_stale_session";

const SKIP_REASON: Partial<Record<ReconcileOutcome, string>> = {
  skipped_no_session: "no_session",
  skipped_stale_session: "stale_session",
};

export interface ReconcilerLoopDeps {
  /**
   * One iteration of the reconcile. Production wires this to bootstrap's
   * `wired.reconcileOnce`; tests pass a fake that counts/throws.
   */
  reconcileOnce: () => Promise<ReconcileOutcome | void>;
  intervalMs?: number;
  /**
   * Wave 2 R1b — a time-varying cadence (e.g. 15 s in market hours, 5 min otherwise). When set it
   * replaces `intervalMs`; the next delay is computed after every tick.
   */
  intervalFor?: (now: Date) => number;
  /** Handler called when reconcileOnce throws. Defaults to console.error. */
  onError?: (e: unknown) => void;
}

/**
 * Periodically run a reconcile pass. start()/stop() control the timer; runOnce() fires
 * one out-of-band tick (for boot priming or operator pokes). Multiple overlapping
 * triggers are coalesced — only ONE reconcile ever runs at a time.
 */
/**
 * Wave 2 R1b — the supervisor cadence: every 15 s in NSE market hours (09:00–15:35 IST on an NSE
 * trading day — the shared calendar, R3b), every 5 min otherwise (weekends AND holidays).
 */
export function supervisorInterval(
  now: Date,
  isTradingDay: (istDate: string) => boolean = (d) => nseCalendar().isTradingDay(d),
): number {
  const hhmm = istMinutes(now);
  const market = isTradingDay(istDate(now)) && hhmm >= 9 * 60 && hhmm <= 15 * 60 + 35;
  return market ? 15_000 : 5 * 60_000;
}

export class ReconcilerLoop {
  private readonly intervalMs: number;
  private readonly onError: (e: unknown) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  /** True while in a no-session stretch whose single info note has already been logged. */
  private noSessionNoted = false;

  constructor(private readonly deps: ReconcilerLoopDeps) {
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.onError = deps.onError ?? ((e) => {
      getLogger().error("reconciler_loop_error", {
        message: e instanceof Error ? e.message : String(e),
      });
      getMetrics().incError();
    });
  }

  /** Begin the periodic loop. Idempotent — a second call while running is a no-op. */
  start(): void {
    if (this.retired) return; // R2 review L2 — a drain stopped it: never restarted
    if (this.timer || this.chain) return;
    if (this.deps.intervalFor) {
      this.stopped = false;
      this.scheduleNext();
      return;
    }
    this.timer = setInterval(() => {
      // Skip if the previous tick is still running.
      if (this.running) return;
      void this.tick();
    }, this.intervalMs);
  }

  /** Halt the periodic loop. Any tick already in flight runs to completion. */
  stop(): void {
    this.retired = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.stopped = true;
    if (this.chain) {
      clearTimeout(this.chain);
      this.chain = null;
    }
  }

  /** R1b — run a pass now (a feed reconnected: updates may have been missed). Coalesced. */
  kick(): void {
    if (this.stopped || this.retired) return; // R2 — no new passes once the drain has stopped the loop
    // R1 review 2 (L2) — a kick during a pass is not dropped: the pass reruns once it ends
    // (the reconnect may have happened after that pass took its snapshot).
    if (this.running) {
      this.rerun = true;
      return;
    }
    void this.tick();
  }

  private rerun = false;
  /** R2 review L2 — set by stop(): start() / runOnce() / kick() are refused afterwards. */
  private retired = false;

  private chain: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  private scheduleNext(): void {
    if (this.stopped || !this.deps.intervalFor) return;
    const delay = Math.max(1, this.deps.intervalFor(new Date()));
    this.chain = setTimeout(() => {
      this.chain = null;
      const run = this.running ? Promise.resolve() : this.tick();
      void run.finally(() => this.scheduleNext());
    }, delay);
  }

  /**
   * Run one reconcile pass out-of-band (e.g. boot priming). Coalesces with the periodic
   * loop's in-flight guard: if a reconcile is already running, this call returns without
   * starting a second one (the existing tick's completion still satisfies the call's
   * "give me one fresh pass" intent — the timer continues firing).
   */
  async runOnce(): Promise<void> {
    if (this.retired) return;
    if (this.running) return;
    await this.tick();
  }

  /** Wave 2 R2 — resolves when no pass is running (the SIGTERM drain waits on it). */
  async idle(): Promise<void> {
    while (this.current) await this.current;
  }

  private current: Promise<void> | null = null;

  private tick(): Promise<void> {
    const p = this.tickInner().finally(() => {
      if (this.current === p) this.current = null;
    });
    this.current = p;
    return p;
  }

  private async tickInner(): Promise<void> {
    this.running = true;
    try {
      const outcome = await this.deps.reconcileOnce();
      const skipReason = outcome ? SKIP_REASON[outcome] : undefined;
      if (skipReason) {
        // One quiet info note per no-session stretch — not every 5 minutes, never an error.
        if (!this.noSessionNoted) {
          getLogger().info("reconciler_skipped", { reason: skipReason });
          this.noSessionNoted = true;
        }
        return;
      }
      this.noSessionNoted = false;
      getMetrics().markReconciled();
    } catch (e) {
      this.onError(e);
    } finally {
      this.running = false;
    }
    if (this.rerun && !this.stopped) {
      this.rerun = false;
      await this.tickInner();
    }
  }
}
