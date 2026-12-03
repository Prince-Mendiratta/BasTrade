// Wave 2 R2 — the process lifecycle: a LISTEN-FIRST boot and a bounded, graceful SIGTERM drain
// (audit 05 §4.1 / §4.8, findings R08 + R16). src/index.ts wires the real steps; the tests drive
// the same functions with fakes and with a real core.
//
// Boot (listenFirstBoot):
//   1. listen      — the HTTP listener comes up FIRST. POST /webhook durably accepts alerts into
//                    alert_inbox from this moment (the worker is not running yet), so an alert that
//                    arrives during a slow boot is no longer a 502 / a lost alert.
//   2. recover     — load the scrip master, run the boot supervisor pass (R1: reconcile + tag-sequence
//                    bump + readiness), bring the feeds up. Never re-places anything.
//   3. startWorker — only now: settle 'processing' rows from their positions / intents, then replay
//                    'received' rows in arrival order, subject to MAX_ALERT_AGE_S.
// A FATAL recovery failure (the scrip master cannot be loaded) drains and exits 1 so systemd
// restarts the process; the accepted alerts stay in the inbox for the next boot.
//
// Drain (makeShutdown), one deadline (SHUTDOWN_DRAIN_MS) across the steps:
//   1. worker.stop      — pick no new rows; the current row and every in-flight entry send finish.
//                         The listener keeps ACCEPTING into the inbox meanwhile (replayed next boot).
//   2. stopBackground   — the supervisor loop / poller / maintenance timers (no new passes).
//   3. background idle  — wait for a supervisor pass already running, then for every fill / exit
//                         handler holding a position lock (orderManager.idle).
//   4. stopFeeds        — order-update push client, LTP feed (a later fill is caught at next boot).
//   5. stopServer       — stop accepting NEW connections (`server.stop(false)`). It does NOT wait
//                         for requests on already-open keep-alive connections (Bun keeps serving
//                         those for ~10 s); one cut off before its inbox commit is a Caddy 502,
//                         which TradingView resends, never a lost accepted alert.
//   6. flush            — recorders + the tracer's final synchronous flush.
//   7. closeDb          — WAL checkpoint (TRUNCATE) + close.
//   8. exit             — 0 when everything finished in time, 1 when the deadline cut it short.
// A second signal during the drain is ignored (the drain is already bounded).

import type { Logger } from "../observability/logger.ts";
import { getLogger } from "../observability/logger.ts";

/** Thrown by a recovery step that must not be survived (the process exits 1 after a drain). */
export class FatalBootError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FatalBootError";
  }
}

export interface BootSteps {
  /** Start the HTTP listener (synchronous). */
  listen: () => void;
  /** State recovery. Throw FatalBootError to abort the boot; other throws are logged and survived. */
  recover: () => Promise<void>;
  /** Start the inbox worker (replays the inbox). */
  startWorker: () => void;
  /** Called when recovery failed fatally (index.ts: drain + exit 1). */
  onFatal?: (e: FatalBootError) => void | Promise<void>;
  /**
   * Review M2 — if the worker has not started this long after the listener came up, onNotReady is
   * called ONCE (index.ts: P1 `boot_not_ready`): alerts are being accepted but nothing decides them.
   */
  notReadyAfterMs?: number;
  onNotReady?: (ms: number) => void;
  /** Review L2 — a drain that began during recovery: the worker is not started. */
  shuttingDown?: () => boolean;
  log?: Logger;
}

export type BootOutcome = "ready" | "fatal" | "aborted";

export async function listenFirstBoot(steps: BootSteps): Promise<BootOutcome> {
  const log = steps.log ?? getLogger();
  const t0 = performance.now();
  steps.listen();
  log.info("boot_listening_first", { ms: Math.round(performance.now() - t0) });
  let watchdog: ReturnType<typeof setTimeout> | null = null;
  if (steps.notReadyAfterMs !== undefined && steps.notReadyAfterMs > 0) {
    watchdog = setTimeout(() => {
      watchdog = null;
      const ms = Math.round(performance.now() - t0);
      log.error("boot_not_ready", { ms });
      try {
        steps.onNotReady?.(ms);
      } catch {
        /* an alarm must not break the boot */
      }
    }, steps.notReadyAfterMs);
    (watchdog as { unref?: () => void }).unref?.();
  }
  const clearWatchdog = (): void => {
    if (watchdog) clearTimeout(watchdog);
    watchdog = null;
  };
  try {
    await steps.recover();
  } catch (e) {
    if (e instanceof FatalBootError) {
      clearWatchdog();
      log.error("boot_recovery_fatal", { message: e.message });
      await steps.onFatal?.(e);
      return "fatal";
    }
    // Review L1 — recovery guards its own optional steps (runRecovery); anything that still escapes
    // is unexpected: the safety steps may not have run, so the worker must NOT start.
    clearWatchdog();
    const fatal = new FatalBootError(`unexpected recovery error: ${e instanceof Error ? e.message : String(e)}`);
    log.error("boot_recovery_fatal", { message: fatal.message });
    await steps.onFatal?.(fatal);
    return "fatal";
  }
  clearWatchdog();
  if (steps.shuttingDown?.()) {
    log.info("boot_aborted_by_shutdown", {});
    return "aborted";
  }
  steps.startWorker();
  log.info("boot_worker_started", { ms: Math.round(performance.now() - t0) });
  return "ready";
}

/** A named recovery step. */
export interface RecoveryStep {
  name: string;
  run: () => unknown;
}

export interface RecoverySteps {
  /** The scrip master (fatal when it cannot be loaded at all: the loader already falls back to a stale cache). */
  loadInstruments: () => Promise<void>;
  /** Optional, each guarded: a throw is logged and the step skipped (recorders, maintenance). */
  optional: readonly RecoveryStep[];
  /**
   * The boot supervisor pass (R1: reconcile, tag-sequence bump, re-arm). Run through the supervisor
   * loop's runOnce so the drain waits for it. A broker failure inside the pass is the loop's to log
   * and retry; a THROW out of here is fatal.
   */
  bootPass: () => Promise<void>;
  /** Optional, each guarded (the LTP feed, the order-update push client). */
  feeds: readonly RecoveryStep[];
  /** Safety steps (the OrderPoller fallback, the periodic supervisor loop): a throw is fatal. */
  mandatory: readonly RecoveryStep[];
  /** Review L2 — checked before the boot pass, the feeds and the safety steps. */
  shuttingDown: () => boolean;
  log?: Logger;
  /** R4 review HIGH-1 — P1 sink: a failed optional step pages `boot_optional_step_failed`. */
  alert?: (kind: string, payload: Record<string, unknown>) => void;
}

/**
 * Wave 2 R2 review L1/L2 — the recovery sequence of the listen-first boot. Optional steps can never
 * make the safety steps be skipped; a failing safety step aborts the boot (FatalBootError → drain +
 * exit 1) rather than letting the worker trade unsupervised; a drain that begins meanwhile stops it
 * before it starts anything new ("aborted").
 */
export async function runRecovery(steps: RecoverySteps): Promise<"done" | "aborted"> {
  const log = steps.log ?? getLogger();
  const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  try {
    await steps.loadInstruments();
  } catch (e) {
    throw e instanceof FatalBootError ? e : new FatalBootError(`instrument master: ${message(e)}`);
  }
  const optional = async (list: readonly RecoveryStep[]): Promise<void> => {
    for (const s of list) {
      try {
        await s.run();
      } catch (e) {
        log.error("boot_optional_step_failed", { step: s.name, message: message(e) });
        try {
          steps.alert?.("boot_optional_step_failed", { step: s.name, message: message(e).slice(0, 300) });
        } catch {
          /* an alarm must not break the boot */
        }
      }
    }
  };
  await optional(steps.optional);
  if (steps.shuttingDown()) return "aborted";
  try {
    await steps.bootPass();
  } catch (e) {
    throw new FatalBootError(`boot supervisor pass: ${message(e)}`);
  }
  if (steps.shuttingDown()) return "aborted";
  await optional(steps.feeds);
  if (steps.shuttingDown()) return "aborted";
  for (const s of steps.mandatory) {
    try {
      await s.run();
    } catch (e) {
      throw new FatalBootError(`${s.name}: ${message(e)}`);
    }
  }
  return "done";
}

/**
 * Review L3 — Bun.serve options for the core: the socket refuses (413) a body larger than a small
 * multiple of the webhook cap before it is buffered (the handler's own cap stays the precise one).
 * The dashboard API's JSON bodies are far below it.
 */
export function coreServeOptions(webhookMaxBodyBytes: number): { maxRequestBodySize: number } {
  return { maxRequestBodySize: Math.max(64 * 1024, webhookMaxBodyBytes * 4) };
}

export interface DrainSteps {
  worker: { stop: (timeoutMs: number) => Promise<boolean> };
  /** Stop the periodic background work (supervisor loop, poller, maintenance). Synchronous. */
  stopBackground: () => void;
  /** Resolves once background work already running has finished (a supervisor pass, fill handlers). */
  backgroundIdle: () => Promise<void>;
  stopFeeds: () => void;
  stopServer: () => Promise<void>;
  flush: () => Promise<void>;
  closeDb: () => void;
  exit: (code: number) => void;
  timeoutMs: number;
  log?: Logger;
  /**
   * R4 review HIGH-1 — P1 sink: an in-flight entry / fill handler cut off by the deadline pages
   * `drain_timeout` (raised before the final flush, so the notifier still sends it).
   */
  alert?: (kind: string, payload: Record<string, unknown>) => void;
}

/** Race `p` against the remaining drain time; true when `p` settled in time. */
async function within(p: Promise<unknown>, deadline: number): Promise<boolean> {
  const left = deadline - performance.now();
  if (left <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), left);
  });
  try {
    return await Promise.race([p.then(() => true as const, () => true as const), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Build the SIGTERM/SIGINT handler. Idempotent: the first call drains, later calls return its promise. */
export function makeShutdown(steps: DrainSteps): (signal: string, opts?: { failed?: boolean }) => Promise<void> {
  let running: Promise<void> | null = null;
  return (signal: string, opts: { failed?: boolean } = {}): Promise<void> => {
    if (running) return running;
    running = (async () => {
      const log = steps.log ?? getLogger();
      const t0 = performance.now();
      const deadline = t0 + Math.max(0, steps.timeoutMs);
      log.info("drain_start", { signal, timeoutMs: steps.timeoutMs });
      let clean = true;
      const step = (name: string, fn: () => void): void => {
        try {
          fn();
        } catch (e) {
          clean = false;
          log.error("drain_step_error", { step: name, message: e instanceof Error ? e.message : String(e) });
        }
      };

      const left = (): number => Math.max(0, deadline - performance.now());
      const workerDone = await within(steps.worker.stop(left()), deadline);
      if (!workerDone) log.error("drain_worker_timeout", {});
      step("stopBackground", steps.stopBackground);
      const bgDone = await within(steps.backgroundIdle(), deadline);
      if (!bgDone) log.error("drain_background_timeout", {});
      if (!workerDone || !bgDone) {
        try {
          steps.alert?.("drain_timeout", { signal, worker: !workerDone, background: !bgDone, timeoutMs: steps.timeoutMs });
        } catch {
          /* the drain goes on */
        }
      }
      step("stopFeeds", steps.stopFeeds);
      const serverDone = await within(steps.stopServer(), deadline);
      if (!serverDone) log.warn("drain_server_timeout", {});
      // The final flushes run even past the deadline (they are short and bounded themselves).
      try {
        await steps.flush();
      } catch (e) {
        clean = false;
        log.error("drain_step_error", { step: "flush", message: e instanceof Error ? e.message : String(e) });
      }
      const ok = clean && workerDone && bgDone && opts.failed !== true;
      log.info("drain_done", { ms: Math.round(performance.now() - t0), clean: ok });
      step("closeDb", steps.closeDb);
      steps.exit(ok ? 0 : 1);
    })();
    return running;
  };
}
