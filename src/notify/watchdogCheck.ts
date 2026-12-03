// Wave 2 R4 — the on-VM watchdog's decision (scripts/health-watchdog.ts, run by the
// bastrade-watchdog.timer every 15 s; audit 05 §4.6 / §4.8). Pure: the script does the I/O
// (probe /health/live + /health/ready on loopback, restart the unit, send the page, persist state).
//
//   • /health/live fails `failuresToRestart` times in a row (default 3) → restart the core and page.
//     Never a restart loop: within `restartCooldownMs` (default 5 min) of a restart it only pages
//     (at most every `repageMs`).
//   • /health/ready fails during market hours → page with the reasons (at most every `repageMs`,
//     default 10 min); when it is ready again after a page → one "ready again" message.
// The watchdog works when the core is dead: it is the one that notices.

export interface WatchdogState {
  liveFailures: number;
  lastRestartAt: number | null;
  lastPageAt: number | null;
  /** A readiness or liveness page was sent and not yet followed by "ready again". */
  paged: boolean;
}

export interface WatchdogProbe {
  live: boolean;
  /** null when not probed (e.g. live failed). */
  ready: boolean | null;
  reasons: string[];
  marketHours: boolean;
  now: number;
  /**
   * `systemctl is-active <unit>` (R4 review MED-3). Only "active" / "activating" / "reloading" is a
   * core the watchdog may count, restart or page about: a unit someone STOPPED (inactive) is left
   * alone, and a FAILED one is OnFailure's to page. Absent / null = unknown (treated as running).
   */
  unitState?: string | null;
  /** The maintenance flag file exists (restore drill, first migration, …): do nothing at all. */
  maintenance?: boolean;
}

export interface WatchdogPage {
  kind: "core_unresponsive" | "core_not_ready" | "core_ready_again";
  urgent: boolean;
  text: string;
}

export interface WatchdogDecision {
  restart: boolean;
  page: WatchdogPage | null;
  state: WatchdogState;
}

export interface WatchdogOptions {
  failuresToRestart?: number;
  restartCooldownMs?: number;
  repageMs?: number;
}

export function initialWatchdogState(): WatchdogState {
  return { liveFailures: 0, lastRestartAt: null, lastPageAt: null, paged: false };
}

export function decideWatchdog(prev: WatchdogState, p: WatchdogProbe, o: WatchdogOptions = {}): WatchdogDecision {
  const failuresToRestart = o.failuresToRestart ?? 3;
  const cooldown = o.restartCooldownMs ?? 5 * 60_000;
  const repage = o.repageMs ?? 10 * 60_000;
  const st: WatchdogState = { ...prev };
  const canPage = st.lastPageAt === null || p.now - st.lastPageAt >= repage;
  const page = (kind: WatchdogPage["kind"], text: string, urgent = true): WatchdogDecision => {
    st.lastPageAt = p.now;
    st.paged = kind !== "core_ready_again";
    return { restart: false, page: { kind, urgent, text }, state: st };
  };

  // R4 review MED-3 — never act on a core that is meant to be down.
  const running = p.unitState === undefined || p.unitState === null || p.unitState === "active" || p.unitState === "activating" || p.unitState === "reloading";
  if (p.maintenance || !running) {
    st.liveFailures = 0;
    return { restart: false, page: null, state: st };
  }

  if (!p.live) {
    st.liveFailures += 1;
    if (st.liveFailures < failuresToRestart) return { restart: false, page: null, state: st };
    const cooling = st.lastRestartAt !== null && p.now - st.lastRestartAt < cooldown;
    if (!cooling) {
      st.lastRestartAt = p.now;
      const n = st.liveFailures;
      st.liveFailures = 0;
      const d = page("core_unresponsive", `The core did not answer its liveness check ${n} times in a row; the watchdog restarted it.`);
      return { ...d, restart: true };
    }
    if (canPage) return page("core_unresponsive", "The core is still not answering after a restart. Check open positions in the Angel app, then tell Prince.");
    return { restart: false, page: null, state: st };
  }

  st.liveFailures = 0;
  if (p.ready === false && p.marketHours) {
    if (canPage) return page("core_not_ready", `The core is up but NOT ready during market hours: ${p.reasons.join(", ") || "unknown"}.`);
    return { restart: false, page: null, state: st };
  }
  if (p.ready === true && st.paged) return page("core_ready_again", "The core is ready again.", false);
  return { restart: false, page: null, state: st };
}
