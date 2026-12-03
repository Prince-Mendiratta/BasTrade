// MCX M7 (Part A) — the process-level schedules on the UNION of the sessions while MCX is supervised.
// Written BEFORE the code. 03 §3.3 "the union view", §3.6, §3.11; M6 / M7a hand-offs.
//
//   • the supervisor cadence: 15 s in NSE hours (09:00–15:35 on an NSE day, unchanged) AND, while MCX is
//     supervised, from 15 min before the MCX open to 5 min after the MCX close; 5 min otherwise;
//   • the order-types fast stop pass follows it (2 s / 5 min);
//   • the SessionManager's day: an MCX day (extraSession) extends the auto-mint / no-session window to the
//     MCX close; on an evening-only day (NSE holiday) the auto-mint is at MCX open − 15 and the no-session
//     page at MCX open + 10 (09:10's analogue); nothing for an NSE holiday without MCX (unchanged);
//   • the capital page (R4's monitor): the same union day.
// MCX off (no extra session, not supervised) = exactly today, by construction and by these tests.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { supervisorInterval } from "../../src/execution/reconcilerLoop.ts";
import { fastStopsInterval } from "../../src/execution/exitWatchdog.ts";
import { SessionManager } from "../../src/broker/sessionManager.ts";
import { HealthMonitor } from "../../src/notify/monitor.ts";
import type { HealthModel } from "../../src/notify/health.ts";
import { angelSessionRepo, dayStateRepo, futuresSettingsRepo, settingsRepo, symbolsRepo, type AngelSession } from "../../src/store/repositories.ts";
import { McxCalendar, setMcxCalendarForTests } from "../../src/util/mcxCalendar.ts";
import { mcxSessionWhenSupervised } from "../../src/execution/mcxLive.ts";

const ist = (date: string, hhmm: string, ss = "00") => new Date(`${date}T${hhmm}:${ss}.000+05:30`);
const DAY = "2026-12-04"; // Fri: NSE trading day; MCX 09:00–23:55
const XMAS = "2026-12-25"; // NSE and MCX closed
const GURU_NANAK = "2026-11-24"; // NSE holiday; MCX evening only (17:00–23:55)
const nseDay = (d: string) => {
  const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
  return wd !== 0 && wd !== 6 && d !== XMAS && d !== GURU_NANAK;
};

beforeEach(() => setMcxCalendarForTests(new McxCalendar()));
afterEach(() => setMcxCalendarForTests(null));

describe("supervisorInterval / fastStopsInterval — the union cadence", () => {
  const on = () => true;
  const off = () => false;

  it("MCX not supervised: exactly today (15 s 09:00–15:35 on an NSE day, else 5 min)", () => {
    for (const [d, t, ms] of [[DAY, "09:00", 15_000], [DAY, "15:35", 15_000], [DAY, "15:36", 300_000], [DAY, "20:00", 300_000], [GURU_NANAK, "20:00", 300_000]] as const) {
      expect(supervisorInterval(ist(d, t), nseDay, off)).toBe(ms);
      expect(supervisorInterval(ist(d, t), nseDay)).toBe(ms); // the old 2-argument call
    }
  });

  it("MCX supervised: 15 s through the MCX evening (15:36, 20:00, 23:55, 00:00:30), 5 min after close + 5 (00:02)", () => {
    for (const t of ["15:36", "20:00", "23:55"]) expect(supervisorInterval(ist(DAY, t), nseDay, on)).toBe(15_000);
    expect(supervisorInterval(ist("2026-12-05", "00:00", "30"), nseDay, on)).toBe(15_000);
    expect(supervisorInterval(ist("2026-12-05", "00:02"), nseDay, on)).toBe(300_000);
  });

  it("MCX supervised, 15 min before the MCX open: 08:44 → 5 min, 08:45 → 15 s", () => {
    expect(supervisorInterval(ist(DAY, "08:44"), nseDay, on)).toBe(300_000);
    expect(supervisorInterval(ist(DAY, "08:45"), nseDay, on)).toBe(15_000);
  });

  it("an evening-only day (NSE holiday): 5 min until 16:45, then 15 s; a closed day (Christmas): 5 min", () => {
    expect(supervisorInterval(ist(GURU_NANAK, "10:00"), nseDay, on)).toBe(300_000);
    expect(supervisorInterval(ist(GURU_NANAK, "16:44"), nseDay, on)).toBe(300_000);
    expect(supervisorInterval(ist(GURU_NANAK, "16:45"), nseDay, on)).toBe(15_000);
    expect(supervisorInterval(ist(XMAS, "20:00"), nseDay, on)).toBe(300_000);
  });

  it("a throwing 'supervised' read is NOT supervised (never a throw out of the timer)", () => {
    expect(supervisorInterval(ist(DAY, "20:00"), nseDay, () => { throw new Error("db closed"); })).toBe(300_000);
  });

  it("the fast stop pass: 2 s wherever the supervisor is at 15 s, else 5 min", () => {
    expect(fastStopsInterval(ist(DAY, "20:00"), nseDay, on)).toBe(2_000);
    expect(fastStopsInterval(ist(DAY, "20:00"), nseDay, off)).toBe(300_000);
    expect(fastStopsInterval(ist(DAY, "20:00"), nseDay)).toBe(300_000);
    expect(fastStopsInterval(ist(DAY, "10:00"), nseDay)).toBe(2_000);
  });
});

describe("mcxSessionWhenSupervised(db) — the MCX day the session / capital schedules add", () => {
  let db: Database;
  beforeEach(() => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
  });
  afterEach(() => db.close());

  it("MCX off and nothing held: null on every day", () => {
    const f = mcxSessionWhenSupervised(db);
    expect(f(DAY)).toBeNull();
    expect(f(GURU_NANAK)).toBeNull();
  });
  it("MCX on: the day's first open and last close (null when MCX is closed)", () => {
    futuresSettingsRepo.update(db, { mcxEnabled: true });
    const f = mcxSessionWhenSupervised(db);
    expect(f(DAY)).toEqual({ open: "09:00", close: "23:55" });
    expect(f(GURU_NANAK)).toEqual({ open: "17:00", close: "23:55" });
    expect(f(XMAS)).toBeNull();
  });
});

describe("SessionManager on the union day", () => {
  let db: Database;
  let clock: Date;
  let logins: number;
  let alerts: string[];
  beforeEach(() => {
    db = openDb(":memory:");
    logins = 0;
    alerts = [];
  });
  afterEach(() => db.close());

  const mk = (extra?: (d: string) => { open: string; close: string } | null) =>
    new SessionManager({
      db,
      now: () => clock,
      login: async (): Promise<AngelSession> => {
        logins += 1;
        const s = { jwtToken: `j${logins}`, feedToken: "f", generatedAt: clock.toISOString() };
        angelSessionRepo.set(db, s);
        return s;
      },
      alert: (kind) => void alerts.push(kind),
      autoMint: { enabled: true, atIst: "08:45" },
      isTradingDay: nseDay,
      ...(extra ? { extraSession: extra } : {}),
    });
  const mcx = (d: string) => (d === GURU_NANAK ? { open: "17:00", close: "23:55" } : nseDay(d) ? { open: "09:00", close: "23:55" } : null);

  it("without MCX: an NSE holiday never auto-mints nor pages (unchanged)", async () => {
    clock = ist(GURU_NANAK, "18:00");
    await mk().tick();
    expect(logins).toBe(0);
    expect(alerts).toEqual([]);
  });
  it("without MCX: an NSE day after 15:30 does not auto-mint (unchanged)", async () => {
    clock = ist(DAY, "20:00");
    await mk().tick();
    expect(logins).toBe(0);
  });
  it("evening-only day with MCX: no mint at 16:44, a mint at 16:45 (MCX open − 15)", async () => {
    clock = ist(GURU_NANAK, "16:44");
    const m = mk(mcx);
    await m.tick();
    expect(logins).toBe(0);
    clock = ist(GURU_NANAK, "16:45");
    await m.tick();
    expect(logins).toBe(1);
  });
  it("evening-only day with MCX, auto-mint OFF: no_session pages at 17:10 (MCX open + 10), not at 17:09", async () => {
    const m = new SessionManager({ db, now: () => clock, login: async () => { throw new Error("no"); }, alert: (k) => void alerts.push(k), isTradingDay: nseDay, extraSession: mcx });
    clock = ist(GURU_NANAK, "17:09");
    await m.tick();
    expect(alerts).toEqual([]);
    clock = ist(GURU_NANAK, "17:10");
    await m.tick();
    expect(alerts).toEqual(["no_session"]);
  });
  it("an NSE day with MCX: the day extends to the MCX close (a lost session is auto-minted at 20:00)", async () => {
    clock = ist(DAY, "20:00");
    await mk(mcx).tick();
    expect(logins).toBe(1);
  });
  it("an NSE day with MCX: 08:45 / 09:10 stay as configured", async () => {
    clock = ist(DAY, "08:44");
    const m = mk(mcx);
    await m.tick();
    expect(logins).toBe(0);
    clock = ist(DAY, "08:45");
    await m.tick();
    expect(logins).toBe(1);
  });
});

describe("the capital page (R4's monitor) on the union day", () => {
  let db: Database;
  let pages: string[];
  beforeEach(() => {
    db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    symbolsRepo.upsert(db, { symbol: "MCX:CRUDEOIL1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, kind: "FUT", underlying: "CRUDEOIL", lots: 1 });
    pages = [];
  });
  afterEach(() => db.close());

  const health = { marketHoursNow: () => false, sessionValidToday: () => true, supervisorStale: () => ({ stale: false }), writeProbe: () => true, inbox: () => ({ oldestReceivedS: null, oldestProcessingS: null }), thresholds: () => ({ backlogAlertMs: 60_000, processingAlertMs: 60_000 }) } as unknown as HealthModel;
  const mk = (at: Date, extra?: (d: string) => { open: string; close: string } | null) =>
    new HealthMonitor({
      health, db, now: () => at, alert: (k) => void pages.push(k), notify: () => {}, isTradingDay: nseDay, capitalAlertAt: "09:10", dayEndAt: "15:30",
      ...(extra ? { extraSession: extra } : {}),
    });

  it("without MCX: an NSE holiday never pages capital (unchanged)", () => {
    mk(ist(GURU_NANAK, "17:30")).tick();
    expect(pages).not.toContain("capital_not_confirmed");
  });
  it("evening-only day with MCX: pages from 17:10 (not at 17:09)", () => {
    const extra = () => ({ open: "17:00", close: "23:55" });
    mk(ist(GURU_NANAK, "17:09"), extra).tick();
    expect(pages).not.toContain("capital_not_confirmed");
    mk(ist(GURU_NANAK, "17:10"), extra).tick();
    expect(pages).toContain("capital_not_confirmed");
  });
  it("an NSE day with MCX: still pages at 20:00 (the day runs to the MCX close); confirmed → silent", () => {
    const extra = () => ({ open: "09:00", close: "23:55" });
    mk(ist(DAY, "20:00"), extra).tick();
    expect(pages).toContain("capital_not_confirmed");
    pages = [];
    dayStateRepo.ensureToday(db, DAY);
    dayStateRepo.update(db, DAY, { capitalConfirmed: true });
    mk(ist(DAY, "20:00"), extra).tick();
    expect(pages).not.toContain("capital_not_confirmed");
  });
});
