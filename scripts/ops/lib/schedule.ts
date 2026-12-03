// R5 — the ops schedule: WHEN deploys and rollbacks are refused (the quiet windows). It is CONFIG,
// not code, because MCX (trading until 23:30 / 23:55 IST) is coming
// (docs/research/2026-12-03-mcx/03-mcx-code-impact.md §3.6).
//
// Sources, later wins:
//   1. the built-in DEFAULT_SCHEDULE (identical to the committed file; a test keeps them equal);
//   2. deploy/ops-schedule.json of the release the tool runs from (or OPS_SCHEDULE_FILE);
//   3. env — shared/ops.env or the process env:
//        OPS_QUIET_WINDOWS="nse-trading@08:40-15:40,weekdays@08:40-24:00"
//
// Quiet window days:
//   nse-trading  a weekday that is not an NSE holiday (the core's calendar + NSE_HOLIDAYS)
//   weekdays     Monday–Friday, holidays included (MCX opens an evening session on many NSE holidays)
//   daily        every day
// Weekend special sessions (budget day, muhurat) are blocked from `leadMin` before their open to
// `trailMin` after their close when specialSessions.block is true.
// A window is [from, to) in IST, HH:MM, with "24:00" allowed as the end. It cannot cross midnight:
// write two windows.
//
// The NSE default is 08:40–15:40 on NSE trading days (Prince's decision). With MCX it becomes about
// 08:40–23:59 on weekdays (add `weekdays@08:40-24:00`), which leaves deploys 00:00–08:40 only. The MCX
// audit proposes a narrower rule (allow MCX hours when MCX is flat); that is Prince's call.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type QuietDays = "nse-trading" | "weekdays" | "daily";
export const QUIET_DAYS: readonly QuietDays[] = ["nse-trading", "weekdays", "daily"];

export interface QuietWindow {
  name: string;
  days: QuietDays;
  /** IST "HH:MM", inclusive. */
  from: string;
  /** IST "HH:MM" (or "24:00"), exclusive. */
  to: string;
}

export interface OpsSchedule {
  quietWindows: QuietWindow[];
  specialSessions: { block: boolean; leadMin: number; trailMin: number };
  /** Where this came from (for logs and `schedule.ts`). */
  source?: string;
}

export const DEFAULT_SCHEDULE: OpsSchedule = {
  quietWindows: [{ name: "NSE equity + F&O", days: "nse-trading", from: "08:40", to: "15:40" }],
  specialSessions: { block: true, leadMin: 35, trailMin: 10 },
};

/** The committed schedule beside this code: deploy/ops-schedule.json of the same release / checkout. */
export const SCHEDULE_FILE = resolve(import.meta.dir, "..", "..", "..", "deploy", "ops-schedule.json");

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function hhmmToMin(v: string, allow24 = false): number {
  if (allow24 && v === "24:00") return 24 * 60;
  const m = HHMM.exec(v);
  if (!m) throw new Error(`not an IST HH:MM time: "${v}"`);
  return Number(m[1]) * 60 + Number(m[2]);
}

function validateWindow(w: QuietWindow): QuietWindow {
  if (!QUIET_DAYS.includes(w.days)) throw new Error(`quiet window "${w.name}": days must be one of ${QUIET_DAYS.join(", ")} (got "${w.days}")`);
  const from = hhmmToMin(w.from);
  const to = hhmmToMin(w.to, true);
  if (to <= from) throw new Error(`quiet window "${w.name}": "to" (${w.to}) must be after "from" (${w.from}); split a window that crosses midnight in two`);
  return w;
}

/** `days@HH:MM-HH:MM[,…]` → windows. */
export function parseQuietWindowsEnv(raw: string): QuietWindow[] {
  const out: QuietWindow[] = [];
  for (const part of raw.split(/[,;]/).map((p) => p.trim()).filter(Boolean)) {
    const m = /^([a-z-]+)@(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(part);
    if (!m) throw new Error(`OPS_QUIET_WINDOWS entry "${part}" is not days@HH:MM-HH:MM`);
    out.push(validateWindow({ name: `${m[1]} ${m[2]}-${m[3]}`, days: m[1] as QuietDays, from: m[2]!, to: m[3]! }));
  }
  if (out.length === 0) throw new Error("OPS_QUIET_WINDOWS is set but empty");
  return out;
}

function validate(s: OpsSchedule): OpsSchedule {
  if (!Array.isArray(s.quietWindows)) throw new Error("quietWindows must be a list");
  s.quietWindows.forEach(validateWindow);
  const ss = s.specialSessions;
  if (!ss || typeof ss.block !== "boolean" || !(ss.leadMin >= 0) || !(ss.trailMin >= 0)) throw new Error("specialSessions needs block (bool), leadMin and trailMin (≥ 0)");
  return s;
}

export function loadSchedule(o: { file?: string; env?: Record<string, string | undefined> } = {}): OpsSchedule {
  const env = o.env ?? process.env;
  const file = o.file ?? env.OPS_SCHEDULE_FILE ?? SCHEDULE_FILE;
  const sources: string[] = [];
  let s: OpsSchedule = structuredClone(DEFAULT_SCHEDULE);
  if (existsSync(file)) {
    let parsed: Partial<OpsSchedule>;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<OpsSchedule>;
    } catch (e) {
      throw new Error(`ops schedule ${file} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
    s = {
      quietWindows: parsed.quietWindows ?? s.quietWindows,
      specialSessions: parsed.specialSessions ?? s.specialSessions,
    };
    sources.push(file);
  } else {
    sources.push("built-in default");
  }
  if (env.OPS_QUIET_WINDOWS?.trim()) {
    s.quietWindows = parseQuietWindowsEnv(env.OPS_QUIET_WINDOWS);
    sources.push("OPS_QUIET_WINDOWS");
  }
  return { ...validate(s), source: sources.join(" + ") };
}

/**
 * loadSchedule, but a broken schedule (a bad OPS_QUIET_WINDOWS, an unreadable file) never blocks a
 * deploy or an --emergency rollback (review-r5 LOW): it falls back to the NSE default and warns.
 */
export function loadScheduleSafe(o: { file?: string; env?: Record<string, string | undefined> } = {}, warn: (msg: string) => void = (m) => process.stderr.write(`${m}\n`)): OpsSchedule {
  try {
    return loadSchedule(o);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    warn(`WARNING: the ops schedule is invalid (${why}); using the built-in NSE default (08:40–15:40 IST on NSE trading days). Fix deploy/ops-schedule.json or OPS_QUIET_WINDOWS.`);
    return { ...structuredClone(DEFAULT_SCHEDULE), source: `built-in NSE default (fallback: ${why})` };
  }
}
