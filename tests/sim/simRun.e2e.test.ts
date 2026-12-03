// T1 — a short practice session end to end: the REAL core (src/index.ts + the clock preload, a child
// process) against angel-sim, three golden scenarios, I1–I7 at the end. The full day is
// `bun scripts/sim-run.ts` (minutes); this keeps the harness itself from rotting.
//
// On the SKIP-IDLE clock (src/sim/skipClock.ts), as the golden days run: idle time is jumped over,
// so it exercises the two-process skip protocol too (it must jump, and the result must not change).
// The old fast-forward-only mode is `--clock warp` (the same scenarios: 08:40 → 09:20 took ~22 s).
// For a quick local run skip it: BASTRADE_SKIP_SIM_E2E=1 bun test

import { describe, it, expect } from "bun:test";
import { runGoldenDay, formatReport } from "../../src/sim/runner.ts";

const SKIP = process.env.BASTRADE_SKIP_SIM_E2E === "1";

describe("sim-run (short) [slow: BASTRADE_SKIP_SIM_E2E=1 skips it]", () => {
  it.skipIf(SKIP)(
    "boots the real core on the skip-idle sim clock, auto-mints, trades long → target / long → stop → lockout, refuses a bad secret; invariants hold",
    async () => {
      const lines: string[] = [];
      const r = await runGoldenDay({ speed: 30, warpSpeed: 200, seed: 1, orderUpdateShape: "nested", only: ["S01", "S02", "S16"], endAt: "09:20:00", clock: "skip", log: (l) => lines.push(l) });
      if (!r.ok) console.error(formatReport(r), "\n", lines.join("\n"));
      expect(r.crashes).toEqual([]);
      expect(r.morning.every((c) => c.ok)).toBe(true);
      expect(r.scenarios.map((s) => [s.id, s.ok])).toEqual([
        ["S01", true],
        ["S02", true],
        ["S16", true],
      ]);
      expect(r.invariants).toEqual([]);
      expect((r.config.skip as { jumps: number } | undefined)?.jumps ?? 0).toBeGreaterThan(0); // the skip protocol really ran
      expect(r.ok).toBe(true);
    },
    180_000,
  );
});
