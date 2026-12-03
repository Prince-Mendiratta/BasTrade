// Wave 2 R4 — the Healthchecks.io dead-man's switch, against a LOCAL mock (never hc-ping.com).
//   • `/start` once at boot; then every interval: the plain ping URL when truly healthy, `/fail` (with
//     the reasons as the body) when not, nothing at all during a drain;
//   • a failed ping (5xx, refused) is logged and the next interval simply tries again;
//   • start() returns at once: nothing here can block or slow the core.

import { describe, it, expect, afterEach } from "bun:test";
import { HealthchecksPinger } from "../../src/notify/healthchecks.ts";
import { startMockHealthchecks, type MockHealthchecks } from "../helpers/mockAlerting.ts";

let hc: MockHealthchecks | null = null;
let pinger: HealthchecksPinger | null = null;
afterEach(() => {
  pinger?.stop();
  hc?.stop();
  pinger = null;
  hc = null;
});

describe("HealthchecksPinger", () => {
  it("/start at boot, then success pings while healthy", async () => {
    hc = startMockHealthchecks();
    pinger = new HealthchecksPinger({ pingUrl: hc.pingUrl, intervalMs: 40, heartbeat: () => ({ healthy: true, reasons: [], skip: false }), bootNote: "core boot (test)" });
    pinger.start();
    await hc.waitFor(3);
    expect(hc.kinds()[0]).toBe("start");
    expect(hc.kinds().slice(1, 3)).toEqual(["", ""]);
    expect(hc.pings[0]!.method).toBe("POST");
    expect(hc.pings[0]!.body).toBe("core boot (test)");
  });

  it("/fail with the reasons when unhealthy; recovers to success pings", async () => {
    hc = startMockHealthchecks();
    let healthy = false;
    pinger = new HealthchecksPinger({ pingUrl: hc.pingUrl, intervalMs: 40, heartbeat: () => ({ healthy, reasons: healthy ? [] : ["no_session", "feed_stale"], skip: false }) });
    pinger.start();
    await hc.waitFor(2);
    const fail = hc.pings.find((p) => p.path.endsWith("/fail"))!;
    expect(fail.body).toBe("no_session\nfeed_stale");
    healthy = true;
    // A /fail ping already in flight (heartbeat read while unhealthy) may land after the flip, so
    // wait for the first SUCCESS ping after it rather than assuming the very next ping is one.
    const n = hc.pings.length;
    const deadline = Date.now() + 2_000;
    while (!hc.kinds().slice(n).includes("") && Date.now() < deadline) await Bun.sleep(5);
    expect(hc.kinds().slice(n)).toContain("");
    expect(hc.kinds().at(-1)).toBe("");
    expect(pinger.stats().lastResult).toBe("ok");
  });

  it("a drain: no pings at all", async () => {
    hc = startMockHealthchecks();
    pinger = new HealthchecksPinger({ pingUrl: hc.pingUrl, intervalMs: 30, heartbeat: () => ({ healthy: false, reasons: ["draining"], skip: true }), sendStart: false });
    pinger.start();
    await Bun.sleep(150);
    expect(hc.pings).toHaveLength(0);
  });

  it("a failing Healthchecks (500, then refused) never throws; the next interval tries again", async () => {
    hc = startMockHealthchecks();
    hc.failNext(500, 2);
    pinger = new HealthchecksPinger({ pingUrl: hc.pingUrl, intervalMs: 30, heartbeat: () => ({ healthy: true, reasons: [], skip: false }) });
    pinger.start();
    await hc.waitFor(4);
    expect(pinger.stats().failures).toBeGreaterThanOrEqual(2);
    pinger.stop();
    const dead = new HealthchecksPinger({ pingUrl: "http://127.0.0.1:1/ping/x", intervalMs: 30, timeoutMs: 200, heartbeat: () => ({ healthy: true, reasons: [], skip: false }) });
    expect(() => dead.start()).not.toThrow();
    await Bun.sleep(120);
    expect(dead.stats().failures).toBeGreaterThanOrEqual(1);
    dead.stop();
  });

  it("start() returns at once even when Healthchecks hangs", async () => {
    const hang = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
    try {
      const t0 = performance.now();
      pinger = new HealthchecksPinger({ pingUrl: `http://127.0.0.1:${hang.port}/ping/x`, intervalMs: 60_000, timeoutMs: 300, heartbeat: () => ({ healthy: true, reasons: [], skip: false }) });
      pinger.start();
      expect(performance.now() - t0).toBeLessThan(20);
      await Bun.sleep(400); // the hung /start times out quietly
      expect(pinger.stats().failures).toBe(1);
    } finally {
      pinger?.stop();
      hang.stop(true);
    }
  });
});
