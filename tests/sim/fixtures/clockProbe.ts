// Child-process probe for tests/sim/clock.test.ts: install the sim clock from $SIM_CLOCK (no guard —
// the guard lives in src/sim/clockPreload.ts) and report what every patched time source sees.
import { SimClock, installSimClock } from "../../../src/sim/clock.ts";

const realPerf = performance.now.bind(performance);
const realOrigin = performance.timeOrigin;
const realNow = (): number => realOrigin + realPerf();
const clock = SimClock.fromEnv(process.env);
// Wait for the epoch so the probe runs inside the first segment.
while (realNow() < clock.spec.wallEpochMs) await new Promise((r) => setTimeout(r, 5));
installSimClock(clock);

const out: Record<string, unknown> = {};
out.iso = new Date().toISOString();
out.dateNow = Date.now();
out.perfEpoch = performance.timeOrigin + performance.now();
out.dateIsDate = new Date() instanceof Date && typeof Date.UTC(2026, 0, 1) === "number";
out.parseUnchanged = Date.parse("2026-01-01T00:00:00Z") === 1767225600000 && new Date(5).getTime() === 5;

const w0 = realNow();
const s0 = Date.now();
await new Promise((r) => setTimeout(r, 1000));
out.timeoutWallMs = realNow() - w0;
out.timeoutSimMs = Date.now() - s0;

let ticks = 0;
await new Promise<void>((resolve) => {
  const h = setInterval(() => {
    ticks += 1;
    if (ticks === 3) {
      clearInterval(h);
      resolve();
    }
  }, 300);
});
await new Promise((r) => setTimeout(r, 700)); // a cleared interval must not tick again
out.intervalTicks = ticks;

const s1 = Date.now();
await Bun.sleep(1000);
out.sleepSimMs = Date.now() - s1;

const s2 = Date.now();
const signal = AbortSignal.timeout(1000);
await new Promise<void>((r) => signal.addEventListener("abort", () => r()));
out.abortSimMs = Date.now() - s2;
out.abortName = (signal.reason as { name?: string } | undefined)?.name ?? null;

console.log(JSON.stringify(out));
