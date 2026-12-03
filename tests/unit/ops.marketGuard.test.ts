// R5 — the deploy market-hours guard (Prince's decision: no deploys 08:40–15:40 IST on trading days).
import { describe, expect, test } from "bun:test";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { calendarFromEnv, deployWindow, guardDecision } from "../../scripts/ops/lib/marketGuard.ts";

/** An instant at IST wall-clock `date hh:mm:ss`. */
const ist = (date: string, time: string): Date => new Date(`${date}T${time}+05:30`);
const cal = new TradingCalendar();

describe("deployWindow — regular trading days", () => {
  test("a Thursday mid-session is blocked", () => {
    const v = deployWindow(ist("2026-12-03", "10:00:00"), cal);
    expect(v.blocked).toBe(true);
    expect(v.session).toBe("regular");
    expect(v.window).toEqual({ from: "08:40", to: "15:40" });
    expect(v.istDate).toBe("2026-12-03");
  });

  test("the edges: 08:39:59 open, 08:40:00 blocked, 15:39:59 blocked, 15:40:00 open", () => {
    expect(deployWindow(ist("2026-12-03", "08:39:59"), cal).blocked).toBe(false);
    expect(deployWindow(ist("2026-12-03", "08:40:00"), cal).blocked).toBe(true);
    expect(deployWindow(ist("2026-12-03", "15:39:59"), cal).blocked).toBe(true);
    expect(deployWindow(ist("2026-12-03", "15:40:00"), cal).blocked).toBe(false);
  });

  test("uses the IST date, not the UTC one (00:30 IST is already the next day)", () => {
    // 2026-12-02T19:00Z = 2026-12-03 00:30 IST: a trading day, but outside the window.
    const v = deployWindow(new Date("2026-12-02T19:00:00Z"), cal);
    expect(v.istDate).toBe("2026-12-03");
    expect(v.blocked).toBe(false);
    // 03:10Z = 08:40 IST.
    expect(deployWindow(new Date("2026-12-03T03:10:00Z"), cal).blocked).toBe(true);
  });

  test("evenings and early mornings of a trading day are open", () => {
    expect(deployWindow(ist("2026-12-03", "18:30:00"), cal).blocked).toBe(false);
    expect(deployWindow(ist("2026-12-03", "06:00:00"), cal).blocked).toBe(false);
  });
});

describe("deployWindow — weekends, holidays, special sessions", () => {
  test("a Saturday is open all day", () => {
    const v = deployWindow(ist("2026-12-05", "11:00:00"), cal);
    expect(v.blocked).toBe(false);
    expect(v.session).toBeNull();
  });

  test("an NSE holiday on a weekday is open, and the reason names it", () => {
    const v = deployWindow(ist("2026-12-25", "11:00:00"), cal);
    expect(v.blocked).toBe(false);
    expect(v.reason).toContain("Christmas");
  });

  test("the provisional 2027 Republic Day is treated as a holiday", () => {
    expect(deployWindow(ist("2027-01-26", "11:00:00"), cal).blocked).toBe(false);
  });

  test("NSE_HOLIDAYS from the env adds a holiday (same merge as the core's calendar)", () => {
    const withExtra = calendarFromEnv({ NSE_HOLIDAYS: "2026-12-24, junk" });
    expect(deployWindow(ist("2026-12-24", "11:00:00"), withExtra).blocked).toBe(false);
    expect(deployWindow(ist("2026-12-24", "11:00:00"), calendarFromEnv({})).blocked).toBe(true);
  });

  test("a weekend muhurat session (14:20–15:30) blocks 13:45–15:40", () => {
    expect(deployWindow(ist("2026-11-08", "13:44:59"), cal).blocked).toBe(false);
    const v = deployWindow(ist("2026-11-08", "14:00:00"), cal);
    expect(v.blocked).toBe(true);
    expect(v.session).toBe("muhurat");
    expect(v.window).toEqual({ from: "13:45", to: "15:40" });
    expect(deployWindow(ist("2026-11-08", "15:40:00"), cal).blocked).toBe(false);
  });

  test("a Sunday budget session (09:15–15:30) is blocked like a regular day", () => {
    const v = deployWindow(ist("2026-02-01", "10:00:00"), cal);
    expect(v.blocked).toBe(true);
    expect(v.session).toBe("budget");
  });

  test("special sessions can be left open explicitly", () => {
    expect(deployWindow(ist("2026-11-08", "14:00:00"), cal, { blockSpecialSessions: false }).blocked).toBe(false);
  });

  test("past the calendar's coverage a weekday is treated as a trading day (fail-safe), and says so", () => {
    const v = deployWindow(ist("2027-03-10", "11:00:00"), cal);
    expect(v.blocked).toBe(true);
    expect(v.reason).toContain("coverage");
  });
});

describe("guardDecision", () => {
  const blocked = deployWindow(ist("2026-12-03", "10:00:00"), cal);
  const open = deployWindow(ist("2026-12-03", "18:00:00"), cal);

  test("outside the window: allowed, no override used", () => {
    expect(guardDecision(open, { emergency: false })).toMatchObject({ allow: true, emergencyUsed: false });
    // --emergency outside the window is harmless and not recorded as an override.
    expect(guardDecision(open, { emergency: true, reason: "x" })).toMatchObject({ allow: true, emergencyUsed: false });
  });

  test("inside the window without --emergency: refused, and the message says how to override", () => {
    const d = guardDecision(blocked, { emergency: false });
    expect(d.allow).toBe(false);
    expect(d.message).toContain("08:40");
    expect(d.message).toContain("--emergency");
  });

  test("--emergency needs a non-blank --reason", () => {
    expect(guardDecision(blocked, { emergency: true }).allow).toBe(false);
    expect(guardDecision(blocked, { emergency: true, reason: "   " }).allow).toBe(false);
  });

  test("--emergency with a reason: allowed and flagged as an override", () => {
    const d = guardDecision(blocked, { emergency: true, reason: "naked-stop hotfix" });
    expect(d).toMatchObject({ allow: true, emergencyUsed: true });
    expect(d.message).toContain("naked-stop hotfix");
  });
});
