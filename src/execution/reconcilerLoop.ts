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

import { getLogger } from "../observability/logger.ts";
import { getMetrics } from "../observability/metrics.ts";

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

export interface ReconcilerLoopDeps {
  /**
   * One iteration of the reconcile. Production wires this to bootstrap's
   * `wired.reconcileOnce`; tests pass a fake that counts/throws.
   */
  reconcileOnce: () => Promise<void>;
  intervalMs?: number;
  /** Handler called when reconcileOnce throws. Defaults to console.error. */
  onError?: (e: unknown) => void;
}

/**
 * Periodically run a reconcile pass. start()/stop() control the timer; runOnce() fires
 * one out-of-band tick (for boot priming or operator pokes). Multiple overlapping
 * triggers are coalesced — only ONE reconcile ever runs at a time.
 */
export class ReconcilerLoop {
  private readonly intervalMs: number;
  private readonly onError: (e: unknown) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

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
    if (this.timer) return;
    this.timer = setInterval(() => {
      // Skip if the previous tick is still running.
      if (this.running) return;
      void this.tick();
    }, this.intervalMs);
  }

  /** Halt the periodic loop. Any tick already in flight runs to completion. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Run one reconcile pass out-of-band (e.g. boot priming). Coalesces with the periodic
   * loop's in-flight guard: if a reconcile is already running, this call returns without
   * starting a second one (the existing tick's completion still satisfies the call's
   * "give me one fresh pass" intent — the timer continues firing).
   */
  async runOnce(): Promise<void> {
    if (this.running) return;
    await this.tick();
  }

  private async tick(): Promise<void> {
    this.running = true;
    try {
      await this.deps.reconcileOnce();
      getMetrics().markReconciled();
    } catch (e) {
      this.onError(e);
    } finally {
      this.running = false;
    }
  }
}
