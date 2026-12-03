// Wave 2 R4 — the operator side of alerting (no core running):
//   • sendTestMessage (scripts/notify-test.ts): ONE test message; REFUSED on the production instance
//     unless --i-mean-it (BASTRADE_INSTANCE unset = prod), refused when Telegram is not configured;
//   • unitFailedMessage (scripts/notify-unit-failed.ts, the OnFailure unit): what systemd's give-up says;
//   • decideWatchdog (scripts/health-watchdog.ts, the 15 s timer): restart after 3 liveness failures
//     (with a cooldown, never a restart loop), page on readiness failures in market hours (re-paged at
//     most every 10 min), say when it recovers.
// All against LOCAL mocks; the scripts themselves are never run by the tests.

import { describe, it, expect, afterAll, beforeAll } from "bun:test";
import { alertingConfigFromEnv } from "../../src/config.ts";
import { sendTestMessage, unitFailedMessage } from "../../src/notify/oneShot.ts";
import { decideWatchdog, evaluateMaintenance, initialWatchdogState, parseMaintenanceFlag, type WatchdogState } from "../../src/notify/watchdogCheck.ts";
import { startMockHealthchecks, startMockTelegram, type MockHealthchecks, type MockTelegram } from "../helpers/mockAlerting.ts";

const TOKEN = "123456789:AAFakeFakeFakeFakeFakeFakeFakeFake00"; // invented
let tg: MockTelegram;
let hc: MockHealthchecks;
beforeAll(() => {
  tg = startMockTelegram();
  hc = startMockHealthchecks();
});
afterAll(() => {
  tg.stop();
  hc.stop();
});

const cfg = () => alertingConfigFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "42", TELEGRAM_API_BASE: tg.url, HEALTHCHECKS_PING_URL: hc.pingUrl });

describe("sendTestMessage", () => {
  it("refuses the production instance without --i-mean-it (and sends nothing)", async () => {
    const before = tg.requests.length;
    const r = await sendTestMessage({ cfg: cfg(), instance: "prod", iMeanIt: false });
    expect(r.ok).toBe(false);
    expect(r.refused).toMatch(/--i-mean-it/);
    expect(tg.requests.length).toBe(before);
  });

  it("refuses when Telegram is not configured, naming the problem", async () => {
    const r = await sendTestMessage({ cfg: alertingConfigFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN }), instance: "dev", iMeanIt: true });
    expect(r.ok).toBe(false);
    expect(r.refused).toMatch(/TELEGRAM_CHAT_ID/);
  });

  it("dev (or prod with --i-mean-it): exactly one message; --healthchecks also sends one success ping", async () => {
    const before = tg.messages().length;
    const r = await sendTestMessage({ cfg: cfg(), instance: "prod", iMeanIt: true, healthchecks: true });
    expect(r).toMatchObject({ ok: true, telegram: { ok: true }, healthchecks: "ok" });
    expect(tg.messages().length).toBe(before + 1);
    expect(String(tg.messages().at(-1)!.body.text)).toContain("BasTrade test message");
    expect(hc.kinds().at(-1)).toBe("");
  });
});

describe("unitFailedMessage", () => {
  it("names the unit, says it stopped restarting, and what to do", () => {
    const html = unitFailedMessage("bastrade.service", "prod", new Date("2026-12-03T05:40:00.000Z"));
    expect(html.split("\n")[0]).toBe("<b>URGENT</b> · BasTrade P1");
    expect(html).toContain("bastrade.service");
    expect(html).toMatch(/stopped restarting/i);
    expect(html).toMatch(/journalctl -u bastrade/);
    expect(html).toContain("11:10 IST");
    expect(unitFailedMessage("<x>", "dev", new Date())).toContain("&lt;x&gt;");
  });
});

describe("decideWatchdog", () => {
  const T = 1_000_000_000;
  const run = (st: WatchdogState, live: boolean, ready: boolean | null, marketHours: boolean, now: number, reasons: string[] = []) =>
    decideWatchdog(st, { live, ready, reasons, marketHours, now });

  it("restarts after 3 consecutive liveness failures, then not again within the cooldown", () => {
    let st = initialWatchdogState();
    let a = run(st, false, null, true, T);
    expect(a.restart).toBe(false);
    a = run(a.state, false, null, true, T + 15_000);
    expect(a.restart).toBe(false);
    a = run(a.state, false, null, true, T + 30_000);
    expect(a.restart).toBe(true);
    expect(a.page?.kind).toBe("core_unresponsive");
    st = a.state;
    // Still dead right after the restart: no restart loop, but Prince hears it.
    for (let i = 1; i <= 3; i += 1) st = run(st, false, null, true, T + 30_000 + i * 15_000).state;
    a = run(st, false, null, true, T + 30_000 + 4 * 15_000);
    expect(a.restart).toBe(false);
    // After the cooldown it may restart again.
    a = run(a.state, false, null, true, T + 30_000 + 6 * 60_000);
    expect(a.restart).toBe(true);
  });

  it("MED-3: a core someone STOPPED (unit inactive / failed) is never restarted or paged by the watchdog", () => {
    let st = initialWatchdogState();
    for (let i = 0; i < 5; i += 1) {
      const a = decideWatchdog(st, { live: false, ready: null, reasons: [], marketHours: true, now: T + i * 15_000, unitState: "inactive" });
      expect(a.restart).toBe(false);
      expect(a.page).toBeNull();
      st = a.state;
    }
    const failed = decideWatchdog(st, { live: false, ready: null, reasons: [], marketHours: true, now: T + 90_000, unitState: "failed" });
    expect(failed).toMatchObject({ restart: false, page: null }); // OnFailure pages a failed unit
    // Activating (a hung start) still counts.
    let a = decideWatchdog(initialWatchdogState(), { live: false, ready: null, reasons: [], marketHours: true, now: T, unitState: "activating" });
    a = decideWatchdog(a.state, { live: false, ready: null, reasons: [], marketHours: true, now: T + 15_000, unitState: "activating" });
    a = decideWatchdog(a.state, { live: false, ready: null, reasons: [], marketHours: true, now: T + 30_000, unitState: "activating" });
    expect(a.restart).toBe(true);
  });

  it("MED-3: the maintenance flag (restore drill, migration) suspends the watchdog completely", () => {
    let st = initialWatchdogState();
    for (let i = 0; i < 5; i += 1) {
      const a = decideWatchdog(st, { live: false, ready: false, reasons: ["worker_not_started"], marketHours: true, now: T + i * 15_000, unitState: "active", maintenance: true });
      expect(a).toMatchObject({ restart: false, page: null });
      st = a.state;
    }
    expect(st.liveFailures).toBe(0);
  });

  it("the maintenance flag format (key=value lines; a bare reason line from `echo reason > MAINTENANCE` too)", () => {
    const f = parseMaintenanceFlag("reason=deploy 20261203T1300-abc (v2.1)\npid=12345\nstarted=2026-12-03T13:00:00.000Z\nhost=vm1\nuser=prince\ntoken=xyz\n", 0);
    expect(f).toEqual({ reason: "deploy 20261203T1300-abc (v2.1)", pid: 12345, startedMs: Date.parse("2026-12-03T13:00:00.000Z"), host: "vm1" });
    const manual = parseMaintenanceFlag("restore drill by hand\n", 1_000);
    expect(manual).toEqual({ reason: "restore drill by hand", pid: null, startedMs: 1_000, host: null });
  });

  it("a flag whose pid is DEAD on this host is ignored (a kill -9 / OOM / SSH drop left it behind)", () => {
    const flag = { reason: "deploy", pid: 4242, startedMs: T - 60_000, host: "vm1" };
    const dead = evaluateMaintenance(flag, { now: T, hostname: "vm1", isAlive: () => false, maxMin: 30 });
    expect(dead).toMatchObject({ honour: false, deadPid: true });
    const alive = evaluateMaintenance(flag, { now: T, hostname: "vm1", isAlive: () => true, maxMin: 30 });
    expect(alive).toMatchObject({ honour: true, deadPid: false, overdue: false });
    // Another host's pid cannot be checked: honoured.
    expect(evaluateMaintenance({ ...flag, host: "other" }, { now: T, hostname: "vm1", isAlive: () => false, maxMin: 30 })).toMatchObject({ honour: true });
    // A dead-pid flag: the watchdog acts normally (restarts a dead core).
    let st = initialWatchdogState();
    let a = decideWatchdog(st, { live: false, ready: null, reasons: [], marketHours: true, now: T, unitState: "active", maintenance: dead });
    a = decideWatchdog(a.state, { live: false, ready: null, reasons: [], marketHours: true, now: T + 15_000, unitState: "active", maintenance: dead });
    a = decideWatchdog(a.state, { live: false, ready: null, reasons: [], marketHours: true, now: T + 30_000, unitState: "active", maintenance: dead });
    expect(a.restart).toBe(true);
    st = a.state;
    expect(st.liveFailures).toBe(0);
  });

  it("a flag on for more than MAINTENANCE_MAX_MIN pages maintenance_stale (still honoured), re-paged every 10 min; a manual flag too", () => {
    const old = evaluateMaintenance({ reason: "deploy x", pid: 1, startedMs: T - 31 * 60_000, host: null }, { now: T, hostname: "vm1", isAlive: () => true, maxMin: 30 });
    expect(old).toMatchObject({ honour: true, overdue: true, onMin: 31 });
    let a = decideWatchdog(initialWatchdogState(), { live: false, ready: null, reasons: [], marketHours: true, now: T, unitState: "active", maintenance: old });
    expect(a.restart).toBe(false);
    expect(a.page?.kind).toBe("maintenance_stale");
    expect(a.page?.text).toContain("31 min");
    expect(a.page?.text).toContain("deploy x");
    a = decideWatchdog(a.state, { live: false, ready: null, reasons: [], marketHours: true, now: T + 5 * 60_000, unitState: "active", maintenance: old });
    expect(a.page).toBeNull();
    a = decideWatchdog(a.state, { live: false, ready: null, reasons: [], marketHours: true, now: T + 10 * 60_000, unitState: "active", maintenance: old });
    expect(a.page?.kind).toBe("maintenance_stale");
    const manual = evaluateMaintenance({ reason: "by hand", pid: null, startedMs: T - 45 * 60_000, host: null }, { now: T, hostname: "vm1", isAlive: () => false, maxMin: 30 });
    expect(manual).toMatchObject({ honour: true, deadPid: false, overdue: true });
  });

  it("a live answer resets the count", () => {
    let a = run(initialWatchdogState(), false, null, true, T);
    a = run(a.state, false, null, true, T + 15_000);
    a = run(a.state, true, true, true, T + 30_000);
    a = run(a.state, false, null, true, T + 45_000);
    expect(a.restart).toBe(false);
  });

  it("readiness failures page only in market hours, at most every 10 min, and recovery is announced", () => {
    let a = run(initialWatchdogState(), true, false, false, T, ["worker_not_started"]);
    expect(a.page).toBeNull(); // outside market hours
    a = run(a.state, true, false, true, T + 15_000, ["no_session"]);
    expect(a.page?.kind).toBe("core_not_ready");
    expect(a.page?.text).toContain("no_session");
    a = run(a.state, true, false, true, T + 5 * 60_000, ["no_session"]);
    expect(a.page).toBeNull();
    a = run(a.state, true, false, true, T + 11 * 60_000, ["no_session"]);
    expect(a.page?.kind).toBe("core_not_ready");
    a = run(a.state, true, true, true, T + 12 * 60_000);
    expect(a.page?.kind).toBe("core_ready_again");
    a = run(a.state, true, true, true, T + 13 * 60_000);
    expect(a.page).toBeNull();
  });
});
