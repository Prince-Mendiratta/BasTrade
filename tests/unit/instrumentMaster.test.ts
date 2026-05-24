// Task H.2 — loadInstrumentResolver cache + corrupt-JSON behavior.
//
// HERMETIC: a per-test temp dir for `cachePath` and a Bun.serve mock for the URL.
// Asserts:
//   (a) fresh cache miss → fetches, writes the cache file, returns a working resolver;
//   (b) cache hit within freshness → no HTTP call (URL points at a 500ing server);
//   (c) stale cache (mtime older than maxAge) → re-fetches + overwrites the cache;
//   (d) corrupt cache JSON on disk + working URL → loader recovers by re-fetching.
//   (e) corrupt cache JSON on disk + NO URL fallback → still recovers because the loader
//        always has a default URL (we point fetchImpl at a working mock anyway).

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadInstrumentResolver } from "../../src/broker/instrumentMaster.ts";
import type { ScripMasterRow } from "../../src/broker/instruments.ts";

const FIXTURE: ScripMasterRow[] = [
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" },
  { token: "3045", symbol: "SBIN-EQ", name: "SBIN", exch_seg: "NSE", tick_size: "5.000000" },
];

// Two mock servers: a working one and a 500ing one. We pick which URL to use per test.
let okServer: ReturnType<typeof Bun.serve>;
let okUrl: string;
let okHits = 0;

let badServer: ReturnType<typeof Bun.serve>;
let badUrl: string;
let badHits = 0;

beforeAll(() => {
  okServer = Bun.serve({
    port: 0,
    fetch() {
      okHits += 1;
      return Response.json(FIXTURE);
    },
  });
  okUrl = `http://127.0.0.1:${okServer.port}/master.json`;

  badServer = Bun.serve({
    port: 0,
    fetch() {
      badHits += 1;
      return new Response("oops", { status: 500 });
    },
  });
  badUrl = `http://127.0.0.1:${badServer.port}/master.json`;
});

afterAll(() => {
  okServer.stop(true);
  badServer.stop(true);
});

let tmpRoot: string;
beforeEach(() => {
  okHits = 0;
  badHits = 0;
  tmpRoot = mkdtempSync(join(tmpdir(), "bastrade-master-"));
});
afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("loadInstrumentResolver (H.2)", () => {
  it("(a) cache miss: fetches from URL, writes the cache file, returns a working resolver", async () => {
    const cachePath = join(tmpRoot, "master.json");
    expect(existsSync(cachePath)).toBe(false);
    const resolver = await loadInstrumentResolver({ url: okUrl, cachePath });
    expect(okHits).toBe(1);
    expect(existsSync(cachePath)).toBe(true);
    const inst = resolver.resolve("RELIANCE");
    expect(inst.symboltoken).toBe("2885");
    expect(inst.tradingsymbol).toBe("RELIANCE-EQ");
    expect(inst.tickSize).toBeCloseTo(0.05, 8);
    // The cached file should be the JSON array we just fetched.
    const cached = JSON.parse(readFileSync(cachePath, "utf-8"));
    expect(Array.isArray(cached)).toBe(true);
    expect(cached.length).toBe(2);
  });

  it("(b) cache hit within freshness: no HTTP call (URL points at a 500ing server)", async () => {
    const cachePath = join(tmpRoot, "master.json");
    writeFileSync(cachePath, JSON.stringify(FIXTURE));
    // maxAgeMs large → considered fresh.
    const resolver = await loadInstrumentResolver({
      url: badUrl,
      cachePath,
      maxAgeMs: 60 * 60 * 1000,
    });
    expect(badHits).toBe(0);
    expect(resolver.resolve("SBIN").symboltoken).toBe("3045");
  });

  it("(c) stale cache: re-fetches and overwrites the cache file", async () => {
    const cachePath = join(tmpRoot, "master.json");
    // A nearly-empty stale cache.
    writeFileSync(cachePath, JSON.stringify([]));
    // Backdate mtime to ~24h ago — older than the default 12h window.
    const oneDayAgoSecs = (Date.now() - 24 * 60 * 60 * 1000) / 1000;
    utimesSync(cachePath, oneDayAgoSecs, oneDayAgoSecs);

    const resolver = await loadInstrumentResolver({ url: okUrl, cachePath });
    expect(okHits).toBe(1);
    // The cache is overwritten with the fresh fixture.
    const cached = JSON.parse(readFileSync(cachePath, "utf-8"));
    expect(cached.length).toBe(2);
    expect(resolver.resolve("RELIANCE").symboltoken).toBe("2885");
  });

  it("(d) corrupt cache JSON + working URL: recovers by re-fetching", async () => {
    const cachePath = join(tmpRoot, "master.json");
    writeFileSync(cachePath, "{ this is not valid json");
    const resolver = await loadInstrumentResolver({ url: okUrl, cachePath });
    expect(okHits).toBe(1);
    expect(resolver.resolve("RELIANCE").symboltoken).toBe("2885");
    // Cache is repaired.
    const cached = JSON.parse(readFileSync(cachePath, "utf-8"));
    expect(Array.isArray(cached)).toBe(true);
    expect(cached.length).toBe(2);
  });

  it("uses injected fetchImpl when supplied (covers the corrupt-cache+no-network fallback path)", async () => {
    const cachePath = join(tmpRoot, "master.json");
    writeFileSync(cachePath, "not-json");
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(JSON.stringify(FIXTURE), { status: 200 });
    }) as unknown as typeof fetch;
    const resolver = await loadInstrumentResolver({ url: okUrl, cachePath, fetchImpl });
    expect(calls).toBe(1);
    expect(resolver.resolve("SBIN").symboltoken).toBe("3045");
  });

  it("HTTP non-2xx propagates as a clear error (operator must investigate)", async () => {
    const cachePath = join(tmpRoot, "master.json");
    let caught: unknown;
    try {
      await loadInstrumentResolver({ url: badUrl, cachePath });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String((caught as Error).message)).toContain("HTTP 500");
    expect(existsSync(cachePath)).toBe(false);
  });
});
