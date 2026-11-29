// Wave 2 R2 review M2 — the scrip-master download can no longer hang the boot.
//   • the download has a hard timeout (default 30 s);
//   • a failed / timed-out download falls back to the STALE on-disk cache (onStale → P1 by the
//     caller); only with no usable cache at all does the load fail (→ fatal boot, exit 1).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadInstrumentResolver } from "../../src/broker/instrumentMaster.ts";

const ROWS = [{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" }];
let dir: string;
let cachePath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bastrade-r2-scrip-"));
  cachePath = join(dir, "scripmaster.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function staleCache(): void {
  writeFileSync(cachePath, JSON.stringify(ROWS));
  const old = (Date.now() - 3 * 24 * 3600 * 1000) / 1000;
  utimesSync(cachePath, old, old);
}
/** A download that never answers (it only ends when aborted). */
const hanging = ((_: unknown, init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  })) as unknown as typeof fetch;

describe("loadInstrumentResolver — bounded download + stale-cache fallback (review M2)", () => {
  it("a hanging download times out instead of blocking the boot forever (no cache → it fails)", async () => {
    const t0 = performance.now();
    await expect(loadInstrumentResolver({ url: "http://scrip.invalid/x", cachePath, fetchImpl: hanging, timeoutMs: 50 })).rejects.toThrow();
    expect(performance.now() - t0).toBeLessThan(2_000);
  });

  it("a hanging download falls back to the stale cache and reports it", async () => {
    staleCache();
    const stale: string[] = [];
    const r = await loadInstrumentResolver({ url: "http://scrip.invalid/x", cachePath, fetchImpl: hanging, timeoutMs: 50, onStale: (why) => stale.push(why) });
    expect(r.resolve("RELIANCE").symboltoken).toBe("2885");
    expect(stale).toHaveLength(1);
  });

  it("an HTTP error also falls back to the stale cache; a fresh cache never downloads", async () => {
    staleCache();
    const stale: string[] = [];
    const http500 = (async () => new Response("down", { status: 500 })) as unknown as typeof fetch;
    const r = await loadInstrumentResolver({ url: "http://scrip.invalid/x", cachePath, fetchImpl: http500, onStale: (why) => stale.push(why) });
    expect(r.resolve("RELIANCE").symboltoken).toBe("2885");
    expect(stale[0]).toMatch(/500/);

    writeFileSync(cachePath, JSON.stringify(ROWS)); // fresh now
    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return new Response("[]");
    }) as unknown as typeof fetch;
    await loadInstrumentResolver({ url: "http://scrip.invalid/x", cachePath, fetchImpl: counting });
    expect(calls).toBe(0);
  });

  it("a corrupt stale cache is no fallback: the load fails (fatal at boot)", async () => {
    writeFileSync(cachePath, "{torn");
    const http500 = (async () => new Response("down", { status: 500 })) as unknown as typeof fetch;
    await expect(loadInstrumentResolver({ url: "http://scrip.invalid/x", cachePath, fetchImpl: http500 })).rejects.toThrow(/500/);
  });
});
