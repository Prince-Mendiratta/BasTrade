// R5 — the ops schedule: WHEN deploys are refused, and when the backup / restore-drill timers fire.
// It is CONFIG, not code, because MCX (trading until 23:30 / 23:55 IST) is coming
// (docs/research/2026-12-03-mcx/03-mcx-code-impact.md §3.6).
//
// Sources, later wins:
//   1. the built-in DEFAULT_SCHEDULE (identical to the committed file; a test keeps them equal);
//   2. deploy/ops-schedule.json of the release the tool runs from (or OPS_SCHEDULE_FILE);
//   3. env — shared/ops.env or the process env:
//        OPS_QUIET_WINDOWS="nse-trading@08:40-15:40,weekdays@08:40-24:00"
//        OPS_BACKUP_TIMES="00:30,08:15"
//        OPS_RESTORE_DRILL="1 07:30"          (day of month, IST time)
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
  /** IST "HH:MM" times of the nightly backup timer. */
  backupTimes: string[];
  /** The monthly restore drill: day of month + IST "HH:MM". */
  restoreDrill: { dayOfMonth: number; time: string };
  /** Where this came from (for logs and `schedule.ts --print`). */
  source?: string;
}

export const DEFAULT_SCHEDULE: OpsSchedule = {
  quietWindows: [{ name: "NSE equity + F&O", days: "nse-trading", from: "08:40", to: "15:40" }],
  specialSessions: { block: true, leadMin: 35, trailMin: 10 },
  backupTimes: ["00:30", "08:15"],
  restoreDrill: { dayOfMonth: 1, time: "07:30" },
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
  if (!Array.isArray(s.backupTimes) || s.backupTimes.length === 0) throw new Error("backupTimes needs at least one HH:MM");
  s.backupTimes.forEach((t) => hhmmToMin(t));
  if (!Number.isInteger(s.restoreDrill?.dayOfMonth) || s.restoreDrill.dayOfMonth < 1 || s.restoreDrill.dayOfMonth > 28) throw new Error("restoreDrill.dayOfMonth must be 1–28");
  hhmmToMin(s.restoreDrill.time);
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
      backupTimes: parsed.backupTimes ?? s.backupTimes,
      restoreDrill: parsed.restoreDrill ?? s.restoreDrill,
    };
    sources.push(file);
  } else {
    sources.push("built-in default");
  }
  if (env.OPS_QUIET_WINDOWS?.trim()) {
    s.quietWindows = parseQuietWindowsEnv(env.OPS_QUIET_WINDOWS);
    sources.push("OPS_QUIET_WINDOWS");
  }
  if (env.OPS_BACKUP_TIMES?.trim()) {
    s.backupTimes = env.OPS_BACKUP_TIMES.split(",").map((t) => t.trim()).filter(Boolean);
    sources.push("OPS_BACKUP_TIMES");
  }
  if (env.OPS_RESTORE_DRILL?.trim()) {
    const m = /^(\d{1,2})\s+(\d{2}:\d{2})$/.exec(env.OPS_RESTORE_DRILL.trim());
    if (!m) throw new Error(`OPS_RESTORE_DRILL must be "<day of month> HH:MM" (got "${env.OPS_RESTORE_DRILL}")`);
    s.restoreDrill = { dayOfMonth: Number(m[1]), time: m[2]! };
    sources.push("OPS_RESTORE_DRILL");
  }
  return { ...validate(s), source: sources.join(" + ") };
}

/**
 * systemd drop-ins that put the schedule's times on the timers (install them under
 * /etc/systemd/system/, then daemon-reload). The committed timer templates carry the defaults.
 */
export function renderTimerDropins(s: OpsSchedule): Record<string, string> {
  const head = `# Rendered by scripts/ops/schedule.ts from ${s.source ?? "the ops schedule"}. Do not edit by hand.\n`;
  const backup = s.backupTimes.map((t) => `OnCalendar=*-*-* ${t}:00 Asia/Kolkata\n`).join("");
  const day = String(s.restoreDrill.dayOfMonth).padStart(2, "0");
  return {
    "bastrade-backup.timer.d/schedule.conf": `${head}[Timer]\nOnCalendar=\n${backup}`,
    "bastrade-restore-drill.timer.d/schedule.conf": `${head}[Timer]\nOnCalendar=\nOnCalendar=*-*-${day} ${s.restoreDrill.time}:00 Asia/Kolkata\n`,
  };
}
