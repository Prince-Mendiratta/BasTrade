// Clock health (v2 Batch A). Microsecond traces are only as trustworthy as the VM clock, so at
// boot and hourly we record whether NTP sync is active and the current offset.
//
//   timedatectl show   → NTP=yes|no, NTPSynchronized=yes|no      (systemd; sync status)
//   chronyc -n tracking → "System time : X seconds fast|slow of NTP time", "Leap status : Normal"
//
// offsetUs is SIGNED: system clock minus NTP time (positive = our clock is ahead). Everything
// fails soft — a missing tool, a non-zero exit or a spawn error yields nulls, never a throw.

import { nowUs, SYSTEM_TRACE, type TraceRecorder } from "./trace.ts";
import { getLogger } from "./logger.ts";

/** Warn when the tracer clock has drifted this far from the wall clock (µs). */
export const DRIFT_WARN_US = 5_000;

/** Runs a command; resolves stdout, or null if the tool is unavailable / failed. */
export type CommandRunner = (cmd: string[]) => Promise<string | null>;

export interface ClockHealth {
  checkedAt: string;
  /** Which tool supplied the reading. */
  source: "chrony" | "timedatectl" | "none";
  ntpEnabled: boolean | null;
  ntpSynchronized: boolean | null;
  /** System − NTP, µs (positive = ahead). Null when no offset source is available. */
  offsetUs: number | null;
  error: string | null;
  /**
   * Set by recordClockHealth: wall clock (Date.now) minus the tracer clock (timeOrigin +
   * performance.now), µs. The tracer clock is anchored at process start, so an NTP step
   * after boot shows up here as drift; trace timestamps are biased by about this much.
   */
  driftUs?: number;
}

const RUN_TIMEOUT_MS = 2_000;

/** Default runner: Bun.spawn with a hard timeout. Never throws. */
export const defaultRunner: CommandRunner = async (cmd) => {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => proc.kill(), RUN_TIMEOUT_MS);
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    return code === 0 ? out : null;
  } catch {
    return null; // ENOENT (tool not installed) and friends
  }
};

function yesNo(v: string | undefined): boolean | null {
  if (v === "yes") return true;
  if (v === "no") return false;
  return null;
}

export function parseTimedatectlShow(out: string): { ntpEnabled: boolean | null; ntpSynchronized: boolean | null } {
  const kv = new Map<string, string>();
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  return { ntpEnabled: yesNo(kv.get("NTP")), ntpSynchronized: yesNo(kv.get("NTPSynchronized")) };
}

const CHRONY_SYSTEM_TIME_RE = /^System time\s*:\s*([0-9.]+)\s+seconds\s+(fast|slow)\s+of NTP time/m;
const CHRONY_LEAP_RE = /^Leap status\s*:\s*(.+)$/m;

export function parseChronyTracking(out: string): { offsetUs: number | null; leapNormal: boolean | null } {
  const m = CHRONY_SYSTEM_TIME_RE.exec(out);
  const seconds = m ? Number(m[1]) : NaN;
  const offsetUs = m && Number.isFinite(seconds) ? (m[2] === "fast" ? 1 : -1) * seconds * 1_000_000 : null;
  const leap = CHRONY_LEAP_RE.exec(out);
  return { offsetUs, leapNormal: leap ? leap[1]!.trim() === "Normal" : null };
}

/** Probe NTP sync + offset. Never throws. */
export async function probeClock(run: CommandRunner = defaultRunner): Promise<ClockHealth> {
  const safe = async (cmd: string[]): Promise<string | null> => {
    try {
      return await run(cmd);
    } catch {
      return null;
    }
  };
  const [td, ch] = await Promise.all([safe(["timedatectl", "show"]), safe(["chronyc", "-n", "tracking"])]);
  const tdParsed = td ? parseTimedatectlShow(td) : { ntpEnabled: null, ntpSynchronized: null };
  const chParsed = ch ? parseChronyTracking(ch) : { offsetUs: null, leapNormal: null };
  const hasTd = tdParsed.ntpEnabled !== null || tdParsed.ntpSynchronized !== null;
  const source: ClockHealth["source"] = chParsed.offsetUs !== null ? "chrony" : hasTd ? "timedatectl" : "none";
  return {
    checkedAt: new Date().toISOString(),
    source,
    ntpEnabled: tdParsed.ntpEnabled,
    ntpSynchronized: tdParsed.ntpSynchronized ?? chParsed.leapNormal,
    offsetUs: chParsed.offsetUs,
    error: source === "none" ? "no clock source available (timedatectl/chronyc missing or failed)" : null,
  };
}

let lastHealth: ClockHealth | null = null;

/** The most recent probe result (for /api/metrics), or null if none yet. */
export function getLastClockHealth(): ClockHealth | null {
  return lastHealth;
}

/**
 * Remember `h` (plus the measured drift) and record it as a `clock.health` event on the
 * sys:clock trace. Warns when |drift| > 5 ms. `wallUs` is injectable for tests.
 */
export function recordClockHealth(
  tracer: TraceRecorder,
  h: ClockHealth,
  wallUs: number = Date.now() * 1000,
): ClockHealth {
  const driftUs = Math.round(wallUs - nowUs());
  const stored: ClockHealth = { ...h, driftUs };
  lastHealth = stored;
  if (Math.abs(driftUs) > DRIFT_WARN_US) {
    getLogger().warn("clock_drift", { driftUs, warnAboveUs: DRIFT_WARN_US });
  }
  tracer.record(
    SYSTEM_TRACE.clock,
    "clock.health",
    nowUs(),
    h.offsetUs === null ? null : Math.abs(h.offsetUs),
    {
      source: h.source,
      ntpEnabled: h.ntpEnabled,
      ntpSynchronized: h.ntpSynchronized,
      offsetUs: h.offsetUs,
      driftUs,
      ...(h.error ? { error: h.error } : {}),
    },
  );
  return stored;
}
