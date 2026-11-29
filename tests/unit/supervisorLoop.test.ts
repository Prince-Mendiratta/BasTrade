// Wave 2 R1b — the supervisor cadence: 15 s in NSE market hours (09:00–15:35 IST, Mon–Fri), 5 min
// otherwise; a feed reconnect kicks an immediate (coalesced) pass.

import { describe, it, expect } from "bun:test";
import { ReconcilerLoop, supervisorInterval } from "../../src/execution/reconcilerLoop.ts";

const ist = (iso: string): Date => new Date(Date.parse(`${iso}+05:30`));

describe("supervisorInterval", () => {
  it("15 s inside market hours on a weekday (IST)", () => {
    expect(supervisorInterval(ist("2026-11-30T09:00:00"))).toBe(15_000);
    expect(supervisorInterval(ist("2026-11-30T12:00:00"))).toBe(15_000);
    expect(supervisorInterval(ist("2026-11-30T15:35:00"))).toBe(15_000);
  });
  it("5 min outside market hours, and on weekends", () => {
    expect(supervisorInterval(ist("2026-11-30T08:59:00"))).toBe(300_000);
    expect(supervisorInterval(ist("2026-11-30T15:36:00"))).toBe(300_000);
    expect(supervisorInterval(ist("2026-11-29T11:00:00"))).toBe(300_000); // Sunday
  });
});

describe("ReconcilerLoop with a time-varying cadence", () => {
  it("re-computes the delay after every pass", async () => {
    let runs = 0;
    const delays: number[] = [];
    const loop = new ReconcilerLoop({
      reconcileOnce: async () => {
        runs += 1;
      },
      intervalFor: () => {
        delays.push(10);
        return 10;
      },
    });
    loop.start();
    await Bun.sleep(80);
    loop.stop();
    expect(runs).toBeGreaterThanOrEqual(3);
    expect(delays.length).toBeGreaterThanOrEqual(runs);
  });

  it("kick() runs a pass now; kicks during a running pass coalesce into ONE rerun (R1 review 2 L2)", async () => {
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const loop = new ReconcilerLoop({
      reconcileOnce: async () => {
        runs += 1;
        await gate;
      },
      intervalFor: () => 60_000,
    });
    loop.kick();
    loop.kick(); // during the pass → one rerun
    loop.kick(); // coalesced into the same rerun
    release();
    await Bun.sleep(5);
    expect(runs).toBe(2);
    loop.stop();
  });
});

describe("supervisorInterval — the NSE calendar (R3a/R3b cleanup)", () => {
  it("5 min all day on a weekday NSE holiday (Christmas 2026, a Friday)", () => {
    expect(supervisorInterval(ist("2026-12-25T11:00:00"))).toBe(300_000);
  });
  it("an injected trading-day test is honoured", () => {
    expect(supervisorInterval(ist("2026-11-30T11:00:00"), () => false)).toBe(300_000);
    expect(supervisorInterval(ist("2026-11-30T11:00:00"), () => true)).toBe(15_000);
  });
});
