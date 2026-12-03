// Wave 2 T1 — the core's sim-clock preload. The ONLY way simulated time is switched on:
//
//   bun --preload ./src/sim/clockPreload.ts src/index.ts      (scripts/sim-run.ts does this)
//
// 1. The guard (src/sim/guard.ts) runs first: any production URL / instance / DB / cache / port in
//    the environment → print why and exit 78 before a single core module loads.
// 2. The clock is installed from $SIM_CLOCK (src/sim/clock.ts), BEFORE src/index.ts is imported, so
//    every module (trace.ts captures performance.timeOrigin at import) sees sim time.
// Production never loads this file (systemd runs `bun run src/index.ts`).

// 3. Skip-idle mode ($SIM_CLOCK_SKIP_SHM, src/sim/skipClock.ts): the clock also reads the driver's
//    shared offset, and the skip agent tracks the core's in-flight work for the driver.

import { assertSimSafe } from "./guard.ts";
import { SimClock, installSimClock } from "./clock.ts";
import { SkipShm, installSkipAgent } from "./skipClock.ts";

try {
  assertSimSafe(process.env);
  const shm = process.env.SIM_CLOCK_SKIP_SHM ? new SkipShm(process.env.SIM_CLOCK_SKIP_SHM, false) : null;
  const clock = SimClock.fromEnv(process.env, undefined, shm ? shm.source() : undefined);
  const realSetInterval = globalThis.setInterval; // before the install patches it (the agent's heartbeat)
  installSimClock(clock);
  if (shm) installSkipAgent(clock, shm, { setInterval: realSetInterval });
  process.stderr.write(`[sim-clock] installed: ${clock.date().toISOString()} at ${clock.speedAt(clock.now())}x${shm ? " (skip-idle)" : ""}\n`);
} catch (e) {
  process.stderr.write(`[sim-clock] ${e instanceof Error ? e.message : String(e)}\n`);
  if (!(e instanceof Error) || !e.message.startsWith("sim clock refused")) process.stderr.write("[sim-clock] sim clock refused\n");
  process.exit(78);
}
