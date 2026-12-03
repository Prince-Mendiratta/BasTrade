// In-memory metrics (Task H.4). Counters + gauges aggregated at the process level, exposed
// via GET /api/metrics. Zero deps; the dashboard layer JSON-serialises snapshot() directly.
//
// Counters NEVER decrement. Gauges are set (latest value); counters use named methods so
// emit-sites read clearly (`incWebhook(reason)` rather than `inc("webhooks_total")`).
//
// Snapshot is a defensive copy so a caller can mutate it freely. There is no time-series
// here — Prometheus-style scraping is a Phase 4+ concern; v1 just wants a counter health
// check.

export interface MetricsSnapshot {
  /** Boot timestamp (ISO). Set once on construction; survives test resets via setMetrics. */
  boot_at: string;
  /** Total webhooks handled (every POST /webhook, regardless of decision). */
  webhooks_total: number;
  /** Reason-keyed counters. Includes `placed` for the PLACE branch + every SkipReason. */
  webhooks_by_reason: Record<string, number>;
  /** Number of entry orders successfully placed (no-op on broker failure). */
  orders_placed_total: number;
  /** Errors logged anywhere along the hot path or background loops. */
  errors_total: number;
  /** Gauge: count of active (open+pending) positions at last sync. */
  open_positions: number;
  /** Gauge: realized P&L today (rupees). */
  realized_pnl_today: number;
  /** Gauge: ISO timestamp of the last successful reconcileOnce, or null if never. */
  last_reconcile_at: string | null;
  /**
   * T0b — recorder stats (ticks, raw webhook/order-update), present only when a recorder is
   * registered (RECORDER_ENABLED). Each value is that recorder's stats() at snapshot time.
   */
  recorders?: Record<string, unknown>;
  /** Wave 2 R3a — health sections (session, feeds, scripMaster), present once registered. */
  health?: Record<string, unknown>;
}

export class Metrics {
  private readonly bootAt: string;
  private webhooks = 0;
  private readonly byReason = new Map<string, number>();
  private ordersPlaced = 0;
  private errors = 0;
  private openPositions = 0;
  private realizedPnl = 0;
  private lastReconcileAt: string | null = null;
  private readonly recorders = new Map<string, () => unknown>();
  private readonly healthSections = new Map<string, () => unknown>();

  constructor(now: Date = new Date()) {
    this.bootAt = now.toISOString();
  }

  /** Tick `webhooks_total` and the reason-keyed sub-counter in lockstep. */
  incWebhook(reason: string): void {
    this.webhooks += 1;
    this.byReason.set(reason, (this.byReason.get(reason) ?? 0) + 1);
  }

  incOrderPlaced(): void {
    this.ordersPlaced += 1;
  }
  incError(): void {
    this.errors += 1;
  }
  setOpenPositions(n: number): void {
    this.openPositions = Math.max(0, Math.floor(n));
  }
  setRealizedPnl(rupees: number): void {
    if (Number.isFinite(rupees)) this.realizedPnl = rupees;
  }
  markReconciled(at: Date = new Date()): void {
    this.lastReconcileAt = at.toISOString();
  }

  /** R4 — the last good supervisor pass (ISO), or null (the health model's supervisor_stale). */
  lastReconciledAt(): string | null {
    return this.lastReconcileAt;
  }

  /** T0b — expose a recorder's live stats under `recorders.<name>` in every snapshot. */
  registerRecorder(name: string, stats: () => unknown): void {
    this.recorders.set(name, stats);
  }

  /** R3a — expose a health section under `health.<name>` in every snapshot (latest registration wins). */
  registerHealth(name: string, fn: () => unknown): void {
    this.healthSections.set(name, fn);
  }

  snapshot(): MetricsSnapshot {
    const byReason: Record<string, number> = {};
    for (const [k, v] of this.byReason) byReason[k] = v;
    const recorders = this.recorderStats();
    const health = this.healthStats();
    return {
      ...(recorders ? { recorders } : {}),
      ...(health ? { health } : {}),
      boot_at: this.bootAt,
      webhooks_total: this.webhooks,
      webhooks_by_reason: byReason,
      orders_placed_total: this.ordersPlaced,
      errors_total: this.errors,
      open_positions: this.openPositions,
      realized_pnl_today: this.realizedPnl,
      last_reconcile_at: this.lastReconcileAt,
    };
  }

  private healthStats(): Record<string, unknown> | undefined {
    if (this.healthSections.size === 0) return undefined;
    const out: Record<string, unknown> = {};
    for (const [name, fn] of this.healthSections) {
      try {
        out[name] = fn();
      } catch (e) {
        out[name] = { error: e instanceof Error ? e.message : String(e) };
      }
    }
    return out;
  }

  private recorderStats(): Record<string, unknown> | undefined {
    if (this.recorders.size === 0) return undefined;
    const out: Record<string, unknown> = {};
    for (const [name, fn] of this.recorders) {
      try {
        out[name] = fn();
      } catch (e) {
        out[name] = { error: e instanceof Error ? e.message : String(e) };
      }
    }
    return out;
  }
}

// Module-level singleton — emit-sites use getMetrics().incXxx() and tests reset via setMetrics.
let _metrics: Metrics = new Metrics();

export function getMetrics(): Metrics {
  return _metrics;
}
export function setMetrics(m: Metrics): void {
  _metrics = m;
}
