// R5 — the deploy guard's quiet windows are CONFIG, not code (MCX trades until 23:30/23:55 IST; see
// docs/research/2026-12-03-mcx/03-mcx-code-impact.md §3.6): deploy/ops-schedule.json, overridable by
// OPS_QUIET_WINDOWS (shared/ops.env). The default stays NSE: 08:40–15:40 on NSE trading days.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { deployWindow } from "../../scripts/ops/lib/marketGuard.ts";
import { DEFAULT_SCHEDULE, SCHEDULE_FILE, loadSchedule, loadScheduleSafe, parseQuietWindowsEnv } from "../../scripts/ops/lib/schedule.ts";

const REPO = resolve(import.meta.dir, "..", "..");
const ist = (date: string, time: string): Date => new Date(`${date}T${time}+05:30`);
const cal = new TradingCalendar();
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "r5-sched-"));
  dirs.push(d);
  return d;
};

describe("the default schedule (NSE)", () => {
  test("deploy/ops-schedule.json IS the default, and it is NSE-only", () => {
    expect(SCHEDULE_FILE).toBe(join(REPO, "deploy", "ops-schedule.json"));
    const file = JSON.parse(readFileSync(SCHEDULE_FILE, "utf8"));
    expect({ quietWindows: file.quietWindows, specialSessions: file.specialSessions }).toEqual({
      quietWindows: DEFAULT_SCHEDULE.quietWindows,
      specialSessions: DEFAULT_SCHEDULE.specialSessions,
    });
    expect(DEFAULT_SCHEDULE.quietWindows).toEqual([{ name: "NSE equity + F&O", days: "nse-trading", from: "08:40", to: "15:40" }]);
  });

  test("loadSchedule with no file and no env falls back to the default", () => {
    const s = loadSchedule({ file: join(tmp(), "missing.json"), env: {} });
    expect(s.quietWindows).toEqual(DEFAULT_SCHEDULE.quietWindows);
    expect(s.source).toContain("built-in");
  });
});

describe("an MCX-style schedule from the file or the env", () => {
  const MCX = [
    { name: "NSE equity + F&O", days: "nse-trading", from: "08:40", to: "15:40" },
    { name: "MCX", days: "weekdays", from: "08:40", to: "24:00" },
  ];

  test("a file with an MCX window blocks 20:00 on weekdays — including an NSE holiday — but not a Saturday", () => {
    const d = tmp();
    writeFileSync(join(d, "s.json"), JSON.stringify({ ...DEFAULT_SCHEDULE, quietWindows: MCX }));
    const s = loadSchedule({ file: join(d, "s.json"), env: {} });
    const v = deployWindow(ist("2026-12-03", "20:00:00"), cal, { schedule: s });
    expect(v.blocked).toBe(true);
    expect(v.window).toEqual({ from: "08:40", to: "24:00" });
    expect(v.reason).toContain("MCX");
    expect(deployWindow(ist("2026-12-25", "20:00:00"), cal, { schedule: s }).blocked).toBe(true); // NSE holiday, weekday
    expect(deployWindow(ist("2026-12-03", "23:59:59"), cal, { schedule: s }).blocked).toBe(true);
    expect(deployWindow(ist("2026-12-04", "00:10:00"), cal, { schedule: s }).blocked).toBe(false);
    expect(deployWindow(ist("2026-12-05", "20:00:00"), cal, { schedule: s }).blocked).toBe(false); // Saturday
  });

  test("OPS_QUIET_WINDOWS overrides the file", () => {
    const s = loadSchedule({ file: SCHEDULE_FILE, env: { OPS_QUIET_WINDOWS: "nse-trading@08:40-15:40, weekdays@08:40-24:00" } });
    expect(s.quietWindows.map((w) => [w.days, w.from, w.to])).toEqual([
      ["nse-trading", "08:40", "15:40"],
      ["weekdays", "08:40", "24:00"],
    ]);
    expect(s.source).toContain("OPS_QUIET_WINDOWS");
    expect(deployWindow(ist("2026-12-03", "18:00:00"), cal, { schedule: s }).blocked).toBe(true);
  });

  test("a bad window, time or day kind is refused loudly (never silently 'open')", () => {
    expect(() => parseQuietWindowsEnv("nse-trading@8:40-15:40")).toThrow();
    expect(() => parseQuietWindowsEnv("someday@08:40-15:40")).toThrow(/days/);
    expect(() => parseQuietWindowsEnv("weekdays@15:40-08:40")).toThrow(/after/);
    expect(() => loadSchedule({ file: SCHEDULE_FILE, env: { OPS_QUIET_WINDOWS: "weekdays@25:00-26:00" } })).toThrow();
    const d = tmp();
    writeFileSync(join(d, "bad.json"), "{ not json");
    expect(() => loadSchedule({ file: join(d, "bad.json"), env: {} })).toThrow(/bad\.json/);
  });

  test("'daily' windows apply on weekends too", () => {
    const s = loadSchedule({ file: SCHEDULE_FILE, env: { OPS_QUIET_WINDOWS: "daily@00:00-00:10" } });
    expect(deployWindow(ist("2026-12-05", "00:05:00"), cal, { schedule: s }).blocked).toBe(true);
  });
});

describe("loadScheduleSafe: a broken schedule never blocks a deploy / an --emergency rollback", () => {
  test("an invalid OPS_QUIET_WINDOWS falls back to the NSE default, with a warning", () => {
    const warnings: string[] = [];
    const s = loadScheduleSafe({ file: SCHEDULE_FILE, env: { OPS_QUIET_WINDOWS: "weekdays@25:00-26:00" } }, (w) => warnings.push(w));
    expect(s.quietWindows).toEqual(DEFAULT_SCHEDULE.quietWindows);
    expect(warnings.join(" ")).toContain("OPS_QUIET_WINDOWS");
    expect(s.source).toContain("fallback");
  });

  test("an unreadable schedule file falls back too", () => {
    const d = tmp();
    writeFileSync(join(d, "bad.json"), "{");
    const warnings: string[] = [];
    expect(loadScheduleSafe({ file: join(d, "bad.json"), env: {} }, (w) => warnings.push(w)).quietWindows).toEqual(DEFAULT_SCHEDULE.quietWindows);
    expect(warnings).toHaveLength(1);
  });

  test("a valid schedule passes through untouched (no warning)", () => {
    const warnings: string[] = [];
    const s = loadScheduleSafe({ file: SCHEDULE_FILE, env: { OPS_QUIET_WINDOWS: "weekdays@08:40-24:00" } }, (w) => warnings.push(w));
    expect(s.quietWindows[0]!.to).toBe("24:00");
    expect(warnings).toEqual([]);
  });
});
