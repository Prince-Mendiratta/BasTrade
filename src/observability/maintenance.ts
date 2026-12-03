// Observability maintenance (v2 Batch A): clock-health check at start + hourly, and the trace
// retention prune once a day OUTSIDE market hours (16:00 IST by default; also at boot, but
// only when boot itself is outside market hours, so a mid-session restart never runs a large
// DELETE while alerts are arriving). Timers are unref'd and every step fails soft —
// maintenance must never affect trading.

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
  /** Daily prune time, IST "HH:MM". Default "16:00" (after the close). */
  pruneAtIst?: string;
  /** Market window, IST [start, end). No boot-time prune inside it. Default 09:00–16:00. */
  marketWindowIst?: readonly [string, string];
  /** Injected clock (tests). */
  now?: () => Date;
}

export interface Maintenance {
  /** Resolves once the start-up clock check (+ prune, if outside market hours) has run. */
  ready: Promise<void>;
  /** Delay (ms) of the currently scheduled prune, as computed when it was scheduled. */
  nextPruneInMs(): number;
  stop(): void;
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

function istHHMM(now: Date): string {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(11, 16);
}

/** ms from `now` until the next IST wall-clock `hhmm` (a full day if it is exactly now). */
export function msUntilNextIst(hhmm: string, now: Date): number {
  const [h, m] = hhmm.split(":").map(Number);
  const istNow = now.getTime() + IST_OFFSET_MS;
  const dayStart = Math.floor(istNow / DAY_MS) * DAY_MS;
  let target = dayStart + ((h ?? 0) * 60 + (m ?? 0)) * 60_000;
  if (target <= istNow) target += DAY_MS;
  return target - istNow;
}

function unref(t: ReturnType<typeof setTimeout>): void {
  (t as { unref?: () => void }).unref?.();
}

export function startObservabilityMaintenance(deps: MaintenanceDeps): Maintenance {
  const probe = deps.probe ?? (() => probeClock());
  const now = deps.now ?? (() => new Date());
  const pruneAt = deps.pruneAtIst ?? "16:00";
  const [marketStart, marketEnd] = deps.marketWindowIst ?? ["09:00", "16:00"];
  const log = getLogger();
  let stopped = false;
  let pruneTimer: ReturnType<typeof setTimeout> | null = null;
  let nextPruneMs = 0;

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

  function schedulePrune(delayMs?: number): void {
    if (stopped) return;
    nextPruneMs = delayMs ?? msUntilNextIst(pruneAt, now());
    pruneTimer = setTimeout(() => {
      // R4 review round 2 — never a large DELETE during trading, whatever the configured time: a
      // prune that fires inside the market window is deferred to the window's end.
      const hhmm = istHHMM(now());
      if (hhmm >= marketStart && hhmm < marketEnd) {
        log.warn("trace_prune_deferred", { at: hhmm, until: marketEnd });
        schedulePrune(msUntilNextIst(marketEnd, now()));
        return;
      }
      prune();
      schedulePrune();
    }, nextPruneMs);
    unref(pruneTimer);
  }

  const clockTimer = setInterval(() => void checkClock(), deps.clockIntervalMs ?? 3_600_000);
  unref(clockTimer);
  schedulePrune();

  const ready = (async () => {
    const hhmm = istHHMM(now());
    if (hhmm < marketStart || hhmm >= marketEnd) prune();
    await checkClock();
  })();

  return {
    ready,
    nextPruneInMs: () => nextPruneMs,
    stop(): void {
      stopped = true;
      clearInterval(clockTimer);
      if (pruneTimer) clearTimeout(pruneTimer);
    },
  };
}
