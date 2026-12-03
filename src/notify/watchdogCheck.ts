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
  /** The last maintenance_stale page (re-paged every repageMs while the flag stays on). */
  lastMaintenancePageAt?: number | null;
}

/**
 * The maintenance flag file (agreed with R5: <root>/shared/MAINTENANCE, <root> = $BASTRADE_ROOT or
 * ~/bastrade; scripts/ops/lib/root.ts). R5's deploy /
 * rollback CLIs write key=value lines (reason=, pid=, started=, host=, user=, token=); a manual
 * `echo reason > MAINTENANCE` is a bare reason line (no pid; its age comes from the file's mtime).
 */
export interface MaintenanceFlag {
  reason: string;
  pid: number | null;
  startedMs: number;
  host: string | null;
}

export function parseMaintenanceFlag(text: string, mtimeMs: number): MaintenanceFlag {
  const kv = new Map<string, string>();
  const bare: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^([a-z]+)=(.*)$/.exec(line);
    if (m) kv.set(m[1]!, m[2]!.trim());
    else bare.push(line);
  }
  const pid = Number(kv.get("pid"));
  const started = Date.parse(kv.get("started") ?? "");
  return {
    reason: (kv.get("reason") ?? bare.join(" ")).slice(0, 200) || "maintenance",
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    startedMs: Number.isFinite(started) ? started : mtimeMs,
    host: kv.get("host") || null,
  };
}

export interface MaintenanceEval {
  /** The flag mutes the watchdog. False when its pid is dead on this host (a leftover). */
  honour: boolean;
  deadPid: boolean;
  /** On for longer than maxMin: page maintenance_stale (the flag is still honoured). */
  overdue: boolean;
  onMin: number;
  reason: string;
  /** MCX M7a — the file exists but could not be read: obeyed, aged by its mtime, and the page says so. */
  unreadable?: boolean;
}

/**
 * Judge a flag: a pid that is not alive ON THIS HOST (process.kill(pid, 0) → ESRCH) means the
 * deploy / rollback that wrote it died (kill -9, OOM, SSH drop): ignore it. Another host's pid cannot
 * be checked: honoured. A flag on longer than maxMin is overdue (paged, still honoured).
 */
export function evaluateMaintenance(flag: MaintenanceFlag, o: { now: number; hostname: string; isAlive: (pid: number) => boolean; maxMin: number }): MaintenanceEval {
  const onMin = Math.max(0, Math.floor((o.now - flag.startedMs) / 60_000));
  const checkable = flag.pid !== null && (flag.host === null || flag.host === o.hostname);
  const deadPid = checkable && !o.isAlive(flag.pid!);
  return { honour: !deadPid, deadPid, overdue: !deadPid && onMin > o.maxMin, onMin, reason: flag.reason };
}

/** The file operations readMaintenanceFile needs (injectable for tests; the script passes node:fs). */
export interface MaintenanceFs {
  exists(path: string): boolean;
  read(path: string): string;
  mtimeMs(path: string): number;
}

/**
 * MCX M7a (carried from R4/R5) — the watchdog's read of the flag file. null = no flag. A readable
 * flag is parsed and judged (evaluateMaintenance). An UNREADABLE one (it exists; reading it throws)
 * is still OBEYED — never restart during a maintenance we cannot read — but never silently: it is
 * aged by its mtime and goes overdue after `maxMin`, exactly like a readable one (maintenance_stale),
 * and the page says it is unreadable. If even its mtime cannot be read its age is unknown: obeyed,
 * not called overdue.
 */
export function readMaintenanceFile(
  path: string,
  o: { now: number; hostname: string; isAlive: (pid: number) => boolean; maxMin: number; fs: MaintenanceFs },
): MaintenanceEval | null {
  if (!o.fs.exists(path)) return null;
  let mtime: number | null;
  try {
    mtime = o.fs.mtimeMs(path);
  } catch {
    mtime = null;
  }
  let text: string;
  try {
    text = o.fs.read(path);
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).slice(0, 120);
    const onMin = mtime === null ? 0 : Math.max(0, Math.floor((o.now - mtime) / 60_000));
    return { honour: true, deadPid: false, overdue: mtime !== null && onMin > o.maxMin, onMin, reason: `unreadable flag file (${why})`, unreadable: true };
  }
  return evaluateMaintenance(parseMaintenanceFlag(text, mtime ?? o.now), o);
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
  /**
   * The maintenance flag (deploy, rollback, first migration): `true` / an honoured flag → no restart
   * and no core page; an overdue one pages maintenance_stale; a dead-pid leftover is ignored.
   */
  maintenance?: boolean | MaintenanceEval | null;
}

export interface WatchdogPage {
  kind: "core_unresponsive" | "core_not_ready" | "core_ready_again" | "maintenance_stale";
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
  const m = p.maintenance;
  const honoured = m === true || (typeof m === "object" && m !== null && m.honour);
  if (honoured) {
    st.liveFailures = 0;
    if (typeof m === "object" && m !== null && m.overdue) {
      const last = st.lastMaintenancePageAt ?? null;
      if (last === null || p.now - last >= repage) {
        st.lastMaintenancePageAt = p.now;
        const text = m.unreadable
          ? `The maintenance flag file has been on for ${m.onMin} min and is UNREADABLE (${m.reason}): the watchdog is muted. If no deploy or migration is running, fix its permissions or remove it.`
          : `The maintenance flag has been on for ${m.onMin} min (${m.reason}): the watchdog is muted. If no deploy or migration is running, remove it.`;
        return { restart: false, page: { kind: "maintenance_stale", urgent: true, text }, state: st };
      }
    }
    return { restart: false, page: null, state: st };
  }
  st.lastMaintenancePageAt = null;
  if (!running) {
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
