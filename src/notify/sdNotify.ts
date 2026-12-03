// Wave 2 R4 — OPTIONAL systemd notify support (audit 05 §4.8). Off unless systemd asks for it:
//   • NOTIFY_SOCKET set (Type=notify or NotifyAccess=…): READY=1 once the listener is up;
//   • WATCHDOG_USEC set (WatchdogSec=…): WATCHDOG=1 every WATCHDOG_USEC / 2 FROM THE EVENT LOOP, so a
//     wedged loop stops the pings and systemd restarts the core.
// Bun has no native sd_notify, so this spawns `systemd-notify` (systemd ≥ 246 synchronises with the
// manager, so the short-lived child is not dropped; the unit needs NotifyAccess=all). A missing binary
// or a failed spawn disables it with one log line; it never throws and never blocks.
// Template: deploy/systemd/bastrade.service.d/r4-alerting.conf (WatchdogSec stays commented out until
// Prince opts in; the external bastrade-watchdog timer is the primary watchdog).

import { getLogger, type Logger } from "../observability/logger.ts";

export interface SdNotifyDeps {
  env?: Record<string, string | undefined>;
  spawn?: (args: string[]) => { exited: Promise<number> };
  log?: Logger;
}

export interface SdNotify {
  enabled: boolean;
  /** READY=1 (call once the listener is up). */
  ready(): void;
  /** Start the WATCHDOG=1 pings (no-op without WATCHDOG_USEC). */
  startWatchdog(): void;
  stop(): void;
}

export function sdNotify(deps: SdNotifyDeps = {}): SdNotify {
  const env = deps.env ?? process.env;
  const log = deps.log ?? getLogger();
  const enabled = !!env.NOTIFY_SOCKET;
  const usec = Number(env.WATCHDOG_USEC ?? NaN);
  const spawn = deps.spawn ?? ((args: string[]) => Bun.spawn(args, { stdout: "ignore", stderr: "ignore" }));
  let broken = false;
  let inflight = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const send = (state: string): void => {
    if (!enabled || broken || inflight) return;
    inflight = true;
    try {
      spawn(["systemd-notify", state]).exited.then(
        (code) => {
          inflight = false;
          if (code !== 0) log.warn("sd_notify_failed", { state, code });
        },
        () => {
          inflight = false;
        },
      );
    } catch (e) {
      inflight = false;
      broken = true;
      log.warn("sd_notify_unavailable", { message: e instanceof Error ? e.message : String(e) });
    }
  };
  return {
    enabled,
    ready: () => send("READY=1"),
    startWatchdog() {
      if (!enabled || timer || !Number.isFinite(usec) || usec <= 0) return;
      const every = Math.max(1_000, Math.floor(usec / 1000 / 2));
      timer = setInterval(() => send("WATCHDOG=1"), every);
      (timer as { unref?: () => void }).unref?.();
      log.info("sd_notify_watchdog", { everyMs: every });
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
