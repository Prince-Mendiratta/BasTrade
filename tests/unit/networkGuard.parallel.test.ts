// Test-infra — the network guard is active in EVERY `bun test --parallel` worker, for every file.
//
// `--parallel` runs files in worker processes and (with the default --isolate) gives each FILE a
// fresh global, so the preload must re-install the guard per file, per worker. This test proves it
// end to end: it writes 6 probe test files, runs them with `bun test --parallel=3` from the repo root
// (the same bunfig.toml preload every run uses), and each probe tries production and the live core
// port. The guard's inner fetch is swapped for a recorder first, so a regressed guard reaches the
// recorder, never the network: the probe must see "Network blocked in tests" and an empty recorder.
// The outer test then checks the probes ran in ≥ 2 distinct worker processes and all failed closed.

import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..", "..");
const PROBES = 6;

const PROBE = `import { test, expect } from "bun:test";
const g = globalThis as unknown as Record<symbol, unknown>;
test("a blocked host fails closed in this worker", async () => {
  expect(g[Symbol.for("bastrade.networkGuard")]).toBe(true);
  expect((globalThis.fetch as unknown as Record<symbol, unknown>)[Symbol.for("bastrade.networkGuard.wrapped")]).toBe(true);
  const inner = g[Symbol.for("bastrade.networkGuard.inner")] as Record<string, unknown>;
  const reached: string[] = [];
  const prev = inner.fetch;
  inner.fetch = async (u: unknown) => {
    reached.push(String(u));
    return new Response("stub");
  };
  try {
    await expect(fetch("https://bastrade.princem.si/health")).rejects.toThrow("Network blocked in tests");
    await expect(fetch("https://apiconnect.angelone.in/rest/secure/angelbroking/order/v1/getOrderBook")).rejects.toThrow("Network blocked in tests");
    await expect(fetch("http://127.0.0.1:8080/health")).rejects.toThrow("Network blocked in tests");
  } finally {
    inner.fetch = prev;
  }
  expect(reached).toEqual([]);
  await Bun.sleep(100); // stay busy so the files spread over the workers
  console.log("GUARD-PROBE pid=" + process.pid + " tmpdir=" + process.env.TMPDIR);
});
`;

describe("network guard under --parallel (test-infra)", () => {
  it("every probe file, in ≥ 2 parallel workers, is blocked before a socket opens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bastrade-guard-probe-"));
    try {
      const files = Array.from({ length: PROBES }, (_, i) => {
        const f = join(dir, `probe${i}.test.ts`);
        writeFileSync(f, PROBE);
        return f;
      });
      const proc = Bun.spawn([process.execPath, "test", "--parallel=3", "--parallel-delay=0", ...files], { cwd: ROOT, stdout: "pipe", stderr: "pipe", env: { ...process.env } });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      const text = out + err;
      const pids = [...text.matchAll(/GUARD-PROBE pid=(\d+)/g)].map((m) => Number(m[1]));
      if (proc.exitCode !== 0 || pids.length !== PROBES) console.error(text);
      expect(proc.exitCode).toBe(0);
      expect(pids).toHaveLength(PROBES);
      expect(new Set(pids).size).toBeGreaterThanOrEqual(2); // really ran in parallel workers
      expect(pids).not.toContain(proc.pid); // and not in the coordinating process
      expect(text).toMatch(new RegExp(`${PROBES} pass`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
