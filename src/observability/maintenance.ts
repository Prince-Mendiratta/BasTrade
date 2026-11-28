// Observability maintenance (v2 Batch A): clock-health check at start + hourly, and trace
// retention prune at start + daily. Timers are unref'd (never hold the process open) and
// every step fails soft — maintenance must never affect trading.

import { getLogger } from "./logger.ts";
import { probeClock, recordClockHealth, type ClockHealth } from "./clock.ts";
import type { TraceRecorder } from "./trace.ts";

export interface MaintenanceDeps {
  tracer: TraceRecorder;
  /** Keep trace events for this many days. */
  retentionDays: number;
  /** Clock probe (tests inject a fake). Defaults to probeClock(). */
  probe?: () => Promise<ClockHealth>;
  /** Default 1 hour. */
  clockIntervalMs?: number;
  /** Default 24 hours. */
  pruneIntervalMs?: number;
}

export interface Maintenance {
  /** Resolves once the start-up clock check + prune have run. */
  ready: Promise<void>;
  stop(): void;
}

function unref(t: ReturnType<typeof setInterval>): void {
  (t as { unref?: () => void }).unref?.();
}

export function startObservabilityMaintenance(deps: MaintenanceDeps): Maintenance {
  const probe = deps.probe ?? (() => probeClock());
  const log = getLogger();
  let stopped = false;

  async function checkClock(): Promise<void> {
    if (stopped) return;
    try {
      const h = await probe();
      if (stopped) return;
      recordClockHealth(deps.tracer, h);
      if (h.ntpSynchronized === false) {
        log.warn("clock_not_synchronized", { source: h.source, offsetUs: h.offsetUs });
      } else {
        log.info("clock_health", { source: h.source, ntpSynchronized: h.ntpSynchronized, offsetUs: h.offsetUs });
      }
    } catch (e) {
      log.warn("clock_health_failed", { message: e instanceof Error ? e.message : String(e) });
    }
  }

  function prune(): void {
    if (stopped) return;
    deps.tracer.flush();
    const deleted = deps.tracer.prune(deps.retentionDays);
    log.info("trace_prune", { retentionDays: deps.retentionDays, deleted });
  }

  const clockTimer = setInterval(() => void checkClock(), deps.clockIntervalMs ?? 3_600_000);
  const pruneTimer = setInterval(prune, deps.pruneIntervalMs ?? 86_400_000);
  unref(clockTimer);
  unref(pruneTimer);

  const ready = (async () => {
    prune();
    await checkClock();
  })();

  return {
    ready,
    stop(): void {
      stopped = true;
      clearInterval(clockTimer);
      clearInterval(pruneTimer);
    },
  };
}
