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
//   5. stopServer       — stop accepting connections; in-flight requests complete.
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
  log?: Logger;
}

export type BootOutcome = "ready" | "fatal";

export async function listenFirstBoot(steps: BootSteps): Promise<BootOutcome> {
  const log = steps.log ?? getLogger();
  const t0 = performance.now();
  steps.listen();
  log.info("boot_listening_first", { ms: Math.round(performance.now() - t0) });
  try {
    await steps.recover();
  } catch (e) {
    if (e instanceof FatalBootError) {
      log.error("boot_recovery_fatal", { message: e.message });
      await steps.onFatal?.(e);
      return "fatal";
    }
    log.error("boot_recovery_error", { message: e instanceof Error ? e.message : String(e) });
  }
  steps.startWorker();
  log.info("boot_worker_started", { ms: Math.round(performance.now() - t0) });
  return "ready";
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
