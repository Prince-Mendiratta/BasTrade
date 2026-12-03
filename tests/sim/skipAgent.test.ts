// Test-infra — the skip clock's CORE-side agent (src/sim/skipClock.ts installSkipAgent), in a child
// process (tests/fixtures/skipAgentChild.ts): it patches that process's globals, as the clock preload
// does in the real core. The child reports the shared state after each step; here we check that the
// agent publishes idleness (with the earliest timer) only when nothing is in flight, counts a fetch,
// an inbound request, a ws handshake and every ws message, and keeps its heartbeat fresh.

import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SLOT, SkipShm } from "../../src/sim/skipClock.ts";

const T0 = Date.parse("2026-11-30T09:20:00+05:30");
const CHILD = join(import.meta.dir, "..", "fixtures", "skipAgentChild.ts");

type Snap = { step: string; now: number; pid: number; seq: number; idleSeq: number; busy: number; nextDue: number | null; beatAgeMs: number; wsRecv: number; wsSent: number; selfPid: number; expectDue?: number };

describe("installSkipAgent (the core's half of the skip clock)", () => {
  it("publishes idle + the next due timer only when nothing is in flight; counts requests, handshakes and ws messages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bastrade-skipagent-"));
    try {
      const shm = new SkipShm(join(dir, "simclock.shm"), true);
      shm.f[SLOT.DRIVER_PID] = 0; // no driver to wake: the child must never signal this test process
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? dir, TMPDIR: dir, SIM_CLOCK: JSON.stringify({ wallEpochMs: Date.now(), segments: [{ at: T0, speed: 10 }] }) };
      const proc = Bun.spawn([process.execPath, CHILD, shm.path], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (proc.exitCode !== 0) console.error(out, err);
      expect(proc.exitCode).toBe(0);
      const s = Object.fromEntries(out.trim().split("\n").filter((l) => l.startsWith("{")).map((l) => [(JSON.parse(l) as Snap).step, JSON.parse(l) as Snap])) as Record<string, Snap>;

      // registered, idle, beating
      expect(s.installed!.pid).toBe(s.installed!.selfPid);
      expect(s.installed!.busy).toBe(0);
      expect(s.installed!.idleSeq).toBe(s.installed!.seq);
      expect(s.installed!.beatAgeMs).toBeLessThan(1_000); // beating (every 5 ms; generous for a loaded VM)
      // arming was activity; the new timer is the published next due
      expect(s.armed!.seq).toBeGreaterThan(s.installed!.seq);
      expect(s.armed!.idleSeq).toBe(s.armed!.seq);
      expect(Math.abs(s.armed!.nextDue! - s.armed!.expectDue!)).toBeLessThan(5);
      // a fetch to a server that has not answered yet: in flight (the fetch AND the inbound request), not idle
      expect(s.fetching!.busy).toBeGreaterThanOrEqual(2);
      expect(s.fetching!.idleSeq).toBeLessThan(s.fetching!.seq);
      // settled → idle again
      expect(s.fetched!.busy).toBe(0);
      expect(s.fetched!.idleSeq).toBe(s.fetched!.seq);
      // a ws handshake is in flight from construction
      expect(s.connecting!.busy).toBeGreaterThanOrEqual(1);
      // 3 messages received, 2 sent, all counted; idle again
      expect(s.ws!.wsRecv - s.fetched!.wsRecv).toBe(3);
      expect(s.ws!.wsSent - s.fetched!.wsSent).toBe(2);
      expect(s.ws!.busy).toBe(0);
      expect(s.ws!.idleSeq).toBe(s.ws!.seq);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
