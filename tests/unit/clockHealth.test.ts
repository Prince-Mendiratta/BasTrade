// v2 Batch A — clock health + observability maintenance (retention prune, hourly clock check).
//
// Parsers are pinned against real `timedatectl show` / `chronyc tracking` output. probeClock
// fails soft: a missing tool (null from the runner) never throws. Maintenance runs the clock
// check + prune at start and then on its intervals, and stop() halts it.

import { maintenanceScheduleFromEnv } from "../../src/config.ts";
import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import {
  parseTimedatectlShow,
  parseChronyTracking,
  probeClock,
  recordClockHealth,
  getLastClockHealth,
  type CommandRunner,
} from "../../src/observability/clock.ts";
import { startObservabilityMaintenance, msUntilNextIst } from "../../src/observability/maintenance.ts";
import { Logger, setLogger, getLogger } from "../../src/observability/logger.ts";
import { TraceRecorder, SYSTEM_TRACE, nowUs, type TraceEventRow } from "../../src/observability/trace.ts";

const TIMEDATECTL = `Timezone=Etc/UTC
LocalRTC=no
CanNTP=yes
NTP=yes
NTPSynchronized=yes
TimeUSec=Sat 2026-11-28 16:32:41 UTC
`;
const CHRONY_SLOW = `Reference ID    : 50484330 (PHC0)
Stratum         : 1
Ref time (UTC)  : Sat Nov 28 16:32:36 2026
System time     : 0.000000451 seconds slow of NTP time
Last offset     : -0.000000103 seconds
RMS offset      : 0.000002013 seconds
Leap status     : Normal
`;
const CHRONY_FAST = `System time     : 0.002500000 seconds fast of NTP time
Leap status     : Not synchronised
`;

function runner(map: Record<string, string | null>): CommandRunner {
  return async (cmd) => map[cmd[0]!] ?? null;
}

describe("clock parsers", () => {
  it("parseTimedatectlShow reads NTP + NTPSynchronized", () => {
    expect(parseTimedatectlShow(TIMEDATECTL)).toEqual({ ntpEnabled: true, ntpSynchronized: true });
    expect(parseTimedatectlShow("NTP=no\nNTPSynchronized=no\n")).toEqual({ ntpEnabled: false, ntpSynchronized: false });
    expect(parseTimedatectlShow("garbage")).toEqual({ ntpEnabled: null, ntpSynchronized: null });
  });

  it("parseChronyTracking: signed offset in µs (system − NTP) + leap status", () => {
    const slow = parseChronyTracking(CHRONY_SLOW);
    expect(slow.offsetUs).toBeCloseTo(-0.451, 6);
    expect(slow.leapNormal).toBe(true);
    const fast = parseChronyTracking(CHRONY_FAST);
    expect(fast.offsetUs).toBeCloseTo(2500, 6);
    expect(fast.leapNormal).toBe(false);
    expect(parseChronyTracking("nope")).toEqual({ offsetUs: null, leapNormal: null });
  });
});

describe("probeClock", () => {
  it("prefers chrony for the offset and timedatectl for sync status", async () => {
    const h = await probeClock(runner({ timedatectl: TIMEDATECTL, chronyc: CHRONY_SLOW }));
    expect(h).toMatchObject({ source: "chrony", ntpEnabled: true, ntpSynchronized: true, error: null });
    expect(h.offsetUs).toBeCloseTo(-0.451, 6);
    expect(Number.isNaN(Date.parse(h.checkedAt))).toBe(false);
  });

  it("timedatectl only → sync status, no offset", async () => {
    const h = await probeClock(runner({ timedatectl: TIMEDATECTL }));
    expect(h).toMatchObject({ source: "timedatectl", ntpSynchronized: true, offsetUs: null });
  });

  it("nothing available → fails soft (source none, nulls, an error note)", async () => {
    const h = await probeClock(runner({}));
    expect(h).toMatchObject({ source: "none", ntpSynchronized: null, offsetUs: null });
    expect(typeof h.error).toBe("string");
  });

  it("a runner that throws is also soft", async () => {
    const h = await probeClock(async () => {
      throw new Error("spawn failed");
    });
    expect(h.source).toBe("none");
  });
});

describe("recordClockHealth", () => {
  let db: Database;
  let prevLogger: ReturnType<typeof getLogger>;
  let lines: Record<string, unknown>[];
  beforeEach(() => {
    prevLogger = getLogger();
    lines = [];
    setLogger(new Logger({ sink: { write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) } }));
  });
  afterEach(() => {
    setLogger(prevLogger);
    db.close();
  });

  it("records a clock.health event on sys:clock and remembers the latest (with driftUs)", async () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
    const h = await probeClock(runner({ timedatectl: TIMEDATECTL, chronyc: CHRONY_FAST }));
    const stored = recordClockHealth(rec, h);
    rec.flush();
    const row = db
      .query<TraceEventRow, [string]>("SELECT * FROM trace_events WHERE trace_id = ?")
      .get(SYSTEM_TRACE.clock)!;
    expect(row.stage).toBe("clock.health");
    expect(row.dur_us).toBe(2500); // |offset| µs
    expect(JSON.parse(row.attrs!)).toMatchObject({ source: "chrony", ntpSynchronized: true, offsetUs: 2500 });
    expect(typeof JSON.parse(row.attrs!).driftUs).toBe("number");
    expect(stored).toMatchObject(h);
    expect(Math.abs(stored.driftUs!)).toBeLessThan(5_000); // no step since process start
    expect(getLastClockHealth()).toEqual(stored);
    expect(lines.some((l) => l.event === "clock_drift")).toBe(false);
  });

  it("drift = wall clock (Date.now) − tracer clock; > 5 ms is recorded AND warned", async () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
    const h = await probeClock(runner({ timedatectl: TIMEDATECTL }));
    // Simulate an NTP step of +12 ms since process start.
    const stored = recordClockHealth(rec, h, nowUs() + 12_000);
    expect(stored.driftUs!).toBeGreaterThanOrEqual(11_000);
    expect(stored.driftUs!).toBeLessThan(13_000);
    const warn = lines.find((l) => l.event === "clock_drift")!;
    expect(warn.level).toBe("warn");
    expect(warn.driftUs).toBe(stored.driftUs);
  });
});

describe("msUntilNextIst", () => {
  it("time until the next IST wall-clock HH:MM", () => {
    // 10:00 IST → 16:00 IST same day = 6 h.
    expect(msUntilNextIst("16:00", new Date("2026-05-23T04:30:00.000Z"))).toBe(6 * 3_600_000);
    // 17:00 IST → 16:00 IST next day = 23 h.
    expect(msUntilNextIst("16:00", new Date("2026-05-23T11:30:00.000Z"))).toBe(23 * 3_600_000);
    // Exactly 16:00 IST → a full day (never 0, which would loop).
    expect(msUntilNextIst("16:00", new Date("2026-05-23T10:30:00.000Z"))).toBe(24 * 3_600_000);
  });
});

describe("startObservabilityMaintenance", () => {
  let db: Database;
  afterEach(() => db.close());

  function seededRecorder(): TraceRecorder {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
    rec.record("ancient", "x", nowUs() - 40 * 86_400_000_000, null, null);
    rec.flush();
    return rec;
  }
  const ancient = () =>
    db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM trace_events WHERE trace_id='ancient'").get()!.n;

  it("checks the clock at start and on its interval; stop() halts", async () => {
    const rec = seededRecorder();
    let probes = 0;
    const m = startObservabilityMaintenance({
      tracer: rec,
      retentionDays: 30,
      probe: async () => {
        probes += 1;
        return probeClock(runner({ timedatectl: TIMEDATECTL }));
      },
      clockIntervalMs: 20,
      now: () => new Date("2026-05-23T12:30:00.000Z"), // 18:00 IST
    });
    await m.ready;
    expect(probes).toBe(1);
    await new Promise((r) => setTimeout(r, 70));
    m.stop();
    const after = probes;
    expect(after).toBeGreaterThanOrEqual(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(probes).toBe(after);
  });

  it("boot OUTSIDE market hours (18:00 IST) prunes at start", async () => {
    const rec = seededRecorder();
    const m = startObservabilityMaintenance({
      tracer: rec,
      retentionDays: 30,
      probe: async () => probeClock(runner({})),
      now: () => new Date("2026-05-23T12:30:00.000Z"),
    });
    await m.ready;
    m.stop();
    expect(ancient()).toBe(0);
  });

  it("a CONFIGURED prune time and window are honoured (MCX readiness: TRACE_PRUNE_AT / TRACE_PRUNE_BLOCKED_IST)", async () => {
    const rec = seededRecorder();
    const m = startObservabilityMaintenance({
      tracer: rec,
      retentionDays: 30,
      probe: async () => probeClock(runner({})),
      ...maintenanceScheduleFromEnv({ TRACE_PRUNE_AT: "23:59", TRACE_PRUNE_BLOCKED_IST: "09:00-23:55" }),
      now: () => new Date("2026-05-23T12:30:00.000Z"), // 18:00 IST: inside the configured window
    });
    await m.ready;
    expect(ancient()).toBe(1); // no boot prune inside the configured window (the NSE default would prune)
    expect(m.nextPruneInMs()).toBe(5 * 3_600_000 + 59 * 60_000); // 18:00 → 23:59
    m.stop();
  });

  it("a prune that FIRES inside the market window is deferred to the window's end (R4 review round 2)", async () => {
    const rec = seededRecorder();
    // 10:29:59.950 IST with the prune at 10:30 (passed directly, bypassing the config check).
    const m = startObservabilityMaintenance({
      tracer: rec,
      retentionDays: 30,
      probe: async () => probeClock(runner({})),
      pruneAtIst: "10:30",
      now: () => new Date("2026-05-23T04:59:59.950Z"),
    });
    await m.ready;
    await new Promise((r) => setTimeout(r, 120)); // the timer fires
    expect(ancient()).toBe(1); // not pruned during trading
    expect(m.nextPruneInMs()).toBe(5 * 3_600_000 + 30 * 60_000 + 50); // → 16:00 IST
    m.stop();
  });

  it("boot DURING market hours (10:00 IST) does NOT prune; the prune is scheduled for 16:00 IST", async () => {
    const rec = seededRecorder();
    const m = startObservabilityMaintenance({
      tracer: rec,
      retentionDays: 30,
      probe: async () => probeClock(runner({})),
      now: () => new Date("2026-05-23T04:30:00.000Z"),
    });
    await m.ready;
    expect(ancient()).toBe(1);
    expect(m.nextPruneInMs()).toBe(6 * 3_600_000);
    m.stop();
  });
});
