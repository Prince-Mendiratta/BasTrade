// MCX M7a (carried from R4/R5) — the MAINTENANCE flag file as the watchdog reads it
// (readMaintenanceFile in src/notify/watchdogCheck.ts; scripts/health-watchdog.ts calls it).
// An UNREADABLE flag (it exists, but cannot be read) is still OBEYED (never restart during a
// maintenance we cannot read) — but no longer silently: it pages maintenance_stale by its mtime after
// MAINTENANCE_MAX_MIN (30), exactly like a readable one, and the page says the flag is unreadable.

import { describe, it, expect } from "bun:test";
import { decideWatchdog, initialWatchdogState, readMaintenanceFile, type MaintenanceFs } from "../../src/notify/watchdogCheck.ts";

const T = Date.parse("2026-12-03T10:00:00.000Z");
const PATH = "/home/prince/bastrade/shared/MAINTENANCE";

function fs(o: { exists?: boolean; text?: string | Error; mtimeMs?: number | Error }): MaintenanceFs {
  return {
    exists: () => o.exists ?? true,
    read: () => {
      if (o.text instanceof Error) throw o.text;
      return o.text ?? "";
    },
    mtimeMs: () => {
      if (o.mtimeMs instanceof Error) throw o.mtimeMs;
      return o.mtimeMs ?? T;
    },
  };
}
const eacces = () => Object.assign(new Error("EACCES: permission denied, open '/home/prince/bastrade/shared/MAINTENANCE'"), { code: "EACCES" });
const opts = (f: MaintenanceFs) => ({ now: T, hostname: "vm1", isAlive: () => true, maxMin: 30, fs: f });

describe("readMaintenanceFile", () => {
  it("no file → null (the watchdog is not muted)", () => {
    expect(readMaintenanceFile(PATH, opts(fs({ exists: false })))).toBeNull();
  });

  it("a readable flag → evaluated as before (parse + evaluateMaintenance), not marked unreadable", () => {
    const ev = readMaintenanceFile(PATH, opts(fs({ text: "reason=deploy x\npid=42\nhost=vm1\n", mtimeMs: T - 5 * 60_000 })));
    expect(ev).toMatchObject({ honour: true, deadPid: false, overdue: false, onMin: 5, reason: "deploy x" });
    expect(ev!.unreadable ?? false).toBe(false);
  });

  it("UNREADABLE, fresh (10 min by mtime) → obeyed, not overdue, marked unreadable with the error", () => {
    const ev = readMaintenanceFile(PATH, opts(fs({ text: eacces(), mtimeMs: T - 10 * 60_000 })));
    expect(ev).toMatchObject({ honour: true, deadPid: false, overdue: false, onMin: 10, unreadable: true });
    expect(ev!.reason).toMatch(/unreadable/);
    expect(ev!.reason).toMatch(/EACCES/);
  });

  it("UNREADABLE for more than 30 min by mtime → obeyed AND overdue (pages maintenance_stale)", () => {
    const ev = readMaintenanceFile(PATH, opts(fs({ text: eacces(), mtimeMs: T - 31 * 60_000 })));
    expect(ev).toMatchObject({ honour: true, overdue: true, onMin: 31, unreadable: true });
  });

  it("unreadable AND its mtime unreadable → still obeyed; the age is unknown, so it is not called overdue", () => {
    const ev = readMaintenanceFile(PATH, opts(fs({ text: eacces(), mtimeMs: eacces() })));
    expect(ev).toMatchObject({ honour: true, overdue: false, unreadable: true });
  });
});

describe("decideWatchdog with an unreadable flag", () => {
  it("never restarts while it is fresh (live failing), and sends no page", () => {
    const m = readMaintenanceFile(PATH, opts(fs({ text: eacces(), mtimeMs: T - 10 * 60_000 })));
    let st = initialWatchdogState();
    for (let i = 0; i < 5; i++) {
      const d = decideWatchdog(st, { live: false, ready: null, reasons: [], marketHours: true, now: T + i * 15_000, unitState: "active", maintenance: m });
      expect(d.restart).toBe(false);
      expect(d.page).toBeNull();
      st = d.state;
    }
  });

  it("after 30 min: pages maintenance_stale (urgent), saying the flag is UNREADABLE, still no restart; re-paged every 10 min", () => {
    const m = readMaintenanceFile(PATH, opts(fs({ text: eacces(), mtimeMs: T - 31 * 60_000 })));
    let d = decideWatchdog(initialWatchdogState(), { live: false, ready: null, reasons: [], marketHours: true, now: T, unitState: "active", maintenance: m });
    expect(d.restart).toBe(false);
    expect(d.page).toMatchObject({ kind: "maintenance_stale", urgent: true });
    expect(d.page!.text).toMatch(/unreadable/i);
    expect(d.page!.text).toMatch(/31 min/);
    d = decideWatchdog(d.state, { live: false, ready: null, reasons: [], marketHours: true, now: T + 5 * 60_000, unitState: "active", maintenance: m });
    expect(d.page).toBeNull();
    d = decideWatchdog(d.state, { live: false, ready: null, reasons: [], marketHours: true, now: T + 10 * 60_000, unitState: "active", maintenance: m });
    expect(d.page?.kind).toBe("maintenance_stale");
  });

  it("a readable overdue flag's page is unchanged (no 'unreadable' wording)", () => {
    const m = readMaintenanceFile(PATH, opts(fs({ text: "reason=deploy y\n", mtimeMs: T - 40 * 60_000 })));
    const d = decideWatchdog(initialWatchdogState(), { live: true, ready: true, reasons: [], marketHours: true, now: T, unitState: "active", maintenance: m });
    expect(d.page?.kind).toBe("maintenance_stale");
    expect(d.page!.text).not.toMatch(/unreadable/i);
    expect(d.page!.text).toContain("deploy y");
  });
});

describe("scripts/health-watchdog.ts reads the flag through readMaintenanceFile", () => {
  it("the script imports and calls it (no private copy of the unreadable branch)", async () => {
    const src = await Bun.file(new URL("../../scripts/health-watchdog.ts", import.meta.url)).text();
    expect(src).toContain("readMaintenanceFile(");
    expect(src).not.toContain('reason: "unreadable flag"');
  });
});
