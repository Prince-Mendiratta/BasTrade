// v2 Batch A — clock health + observability maintenance (retention prune, hourly clock check).
//
// Parsers are pinned against real `timedatectl show` / `chronyc tracking` output. probeClock
// fails soft: a missing tool (null from the runner) never throws. Maintenance runs the clock
// check + prune at start and then on its intervals, and stop() halts it.

import { describe, it, expect, afterEach } from "bun:test";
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
import { startObservabilityMaintenance } from "../../src/observability/maintenance.ts";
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
  afterEach(() => db.close());

  it("records a clock.health event on sys:clock and remembers the latest", async () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
    const h = await probeClock(runner({ timedatectl: TIMEDATECTL, chronyc: CHRONY_FAST }));
    recordClockHealth(rec, h);
    rec.flush();
    const row = db
      .query<TraceEventRow, [string]>("SELECT * FROM trace_events WHERE trace_id = ?")
      .get(SYSTEM_TRACE.clock)!;
    expect(row.stage).toBe("clock.health");
    expect(row.dur_us).toBe(2500); // |offset| µs
    expect(JSON.parse(row.attrs!)).toMatchObject({ source: "chrony", ntpSynchronized: true, offsetUs: 2500 });
    expect(getLastClockHealth()).toEqual(h);
  });
});

describe("startObservabilityMaintenance", () => {
  let db: Database;
  afterEach(() => db.close());

  it("checks the clock + prunes at start, then on its intervals; stop() halts", async () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
    const day = 86_400_000_000;
    rec.record("ancient", "x", nowUs() - 40 * day, null, null);
    rec.flush();
    let probes = 0;
    const m = startObservabilityMaintenance({
      tracer: rec,
      retentionDays: 30,
      probe: async () => {
        probes += 1;
        return probeClock(runner({ timedatectl: TIMEDATECTL }));
      },
      clockIntervalMs: 20,
      pruneIntervalMs: 1_000_000,
    });
    await m.ready;
    expect(probes).toBe(1);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM trace_events WHERE trace_id='ancient'").get()!.n).toBe(0);
    await new Promise((r) => setTimeout(r, 70));
    m.stop();
    const after = probes;
    expect(after).toBeGreaterThanOrEqual(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(probes).toBe(after);
  });
});
