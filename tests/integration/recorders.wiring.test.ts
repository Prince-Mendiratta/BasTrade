// T0b — recorder wiring: which streams the tick recorder subscribes, the opt-in flag, the
// metrics registration, retention pruning, and the scrip-master rows hook used to find futures.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { symbolsRepo } from "../../src/store/repositories.ts";
import type { FuturesMasterRow } from "../../src/broker/futuresContracts.ts";
import { recorderStreams, startRecorders } from "../../src/observability/recorders.ts";
import { RawRecorder } from "../../src/observability/rawRecorder.ts";
import { recorderConfigFromEnv } from "../../src/config.ts";
import { Metrics, getMetrics, setMetrics } from "../../src/observability/metrics.ts";
import { loadInstrumentResolver } from "../../src/broker/instrumentMaster.ts";

const EQ_ROWS: ScripMasterRow[] = [
  { token: "3045", symbol: "SBIN-EQ", name: "SBIN", exch_seg: "NSE", tick_size: "5.000000" },
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "10.000000" },
];
const FUT_ROWS: FuturesMasterRow[] = [
  { token: "58875", symbol: "NIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "65" },
  { token: "54749", symbol: "NIFTY25JAN27FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", instrumenttype: "FUTIDX", expiry: "25JAN2027", lotsize: "65" },
  { token: "67118", symbol: "NIFTY23FEB27FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", instrumenttype: "FUTIDX", expiry: "23FEB2027", lotsize: "65" },
];

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bt-recwire-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function dbWithSymbols() {
  const db = openDb(":memory:");
  symbolsRepo.upsert(db, { symbol: "SBIN", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 1 });
  symbolsRepo.upsert(db, { symbol: "RELIANCE", enabled: false, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 1 });
  symbolsRepo.upsert(db, { symbol: "NOTINMASTER", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 1 });
  return db;
}

describe("recorderStreams", () => {
  it("enabled equity (type 1) + NIFTY spot 99926000 (type 1, LTP) + near/next NIFTY futures (type 2) + extras", () => {
    const cfg = recorderConfigFromEnv({ RECORDER_ENABLED: "1", RECORDER_EXTRA_TOKENS: "2:99999,1:3045" });
    const streams = recorderStreams({
      cfg,
      db: dbWithSymbols(),
      resolver: buildResolver(EQ_ROWS),
      futuresRows: () => FUT_ROWS,
      today: "2026-11-30",
    });
    const keys = streams.map((s) => `${s.exchangeType}:${s.token}:${s.mode}`);
    expect(keys).toEqual(["1:3045:3", "1:99926000:1", "2:58875:3", "2:54749:3", "2:99999:3"]); // extra 1:3045 de-duplicated
    expect(streams.find((s) => s.token === "58875")!.label).toBe("NIFTY29DEC26FUT");
    expect(streams.find((s) => s.token === "3045")!.label).toBe("SBIN");
  });

  it("maps the configured mode (ltp → 1, quote → 2, snap → 3); the spot index is always LTP", () => {
    const cfg = recorderConfigFromEnv({ RECORDER_ENABLED: "1", RECORDER_MODE: "quote" });
    const streams = recorderStreams({ cfg, db: dbWithSymbols(), resolver: buildResolver(EQ_ROWS), futuresRows: () => FUT_ROWS, today: "2026-11-30" });
    expect(streams.map((s) => s.mode)).toEqual([2, 1, 2, 2]);
  });

  it("survives a resolver or futures provider that throws (records what it can)", () => {
    const cfg = recorderConfigFromEnv({ RECORDER_ENABLED: "1" });
    const streams = recorderStreams({
      cfg,
      db: dbWithSymbols(),
      resolver: buildResolver(EQ_ROWS),
      futuresRows: () => {
        throw new Error("master not loaded");
      },
      today: "2026-11-30",
    });
    expect(streams.map((s) => `${s.exchangeType}:${s.token}`)).toEqual(["1:3045", "1:99926000"]);
  });
});

describe("startRecorders", () => {
  it("returns null (starts nothing) unless RECORDER_ENABLED", () => {
    const handle = startRecorders({
      cfg: recorderConfigFromEnv({ RECORDER_DIR: root }),
      db: dbWithSymbols(),
      apiKey: "k",
      clientCode: "c",
      wsUrl: "ws://127.0.0.1:9",
      resolver: buildResolver(EQ_ROWS),
      futuresRows: () => FUT_ROWS,
      raw: null,
    });
    expect(handle).toBeNull();
  });

  it("when enabled: registers stats under metrics `recorders`, prunes old raw files, stays idle with no session", async () => {
    const prev = getMetrics();
    setMetrics(new Metrics());
    mkdirSync(join(root, "2026-01-01"), { recursive: true });
    writeFileSync(join(root, "2026-01-01", "webhooks.ndjson"), "{}\n");
    writeFileSync(join(root, "2026-01-01", "ticks.ndjson"), "{}\n");
    const cfg = recorderConfigFromEnv({ RECORDER_ENABLED: "1", RECORDER_DIR: root, RECORDING_RETENTION_DAYS: "30" });
    const raw = new RawRecorder({ root, flushIntervalMs: 0 });
    const handle = startRecorders({
      cfg,
      db: dbWithSymbols(),
      apiKey: "k",
      clientCode: "c",
      wsUrl: "ws://127.0.0.1:9",
      resolver: buildResolver(EQ_ROWS),
      futuresRows: () => FUT_ROWS,
      raw,
      now: () => new Date("2026-11-30T17:00:00+05:30"), // after hours → boot prune runs
    });
    try {
      expect(handle).not.toBeNull();
      await handle!.ready;
      expect(existsSync(join(root, "2026-01-01", "webhooks.ndjson"))).toBe(false);
      // T0b review R2 — ticks have a retention limit too (default 180 days).
      expect(existsSync(join(root, "2026-01-01", "ticks.ndjson"))).toBe(false);
      const snap = getMetrics().snapshot();
      expect(snap.recorders?.ticks).toMatchObject({ state: "idle", ticks: 0 });
      expect(snap.recorders?.raw).toBeDefined();
    } finally {
      await handle?.stop();
      setMetrics(prev);
    }
  });
});

describe("loadInstrumentResolver onRows hook", () => {
  it("hands the full scrip-master rows to the caller (cache hit path) without changing the resolver", async () => {
    const cachePath = join(root, "scripmaster.json");
    writeFileSync(cachePath, JSON.stringify([...EQ_ROWS, ...FUT_ROWS]));
    let got: readonly ScripMasterRow[] = [];
    const resolver = await loadInstrumentResolver({
      cachePath,
      url: "http://127.0.0.1:9/never",
      // Network safety: the cache hit means no fetch happens; if one ever did, it fails here.
      fetchImpl: (async () => {
        throw new Error("network not allowed in this test");
      }) as unknown as typeof fetch,
      onRows: (rows) => {
        got = rows;
      },
    });
    expect(got).toHaveLength(5);
    expect(resolver.resolve("SBIN").symboltoken).toBe("3045");
    expect(() => resolver.resolve("NIFTY")).toThrow();
  });
});

describe("startRecorders disk safety (R2)", () => {
  it("gzips finished days at boot (outside the window) and keeps recent ticks", async () => {
    const prev = getMetrics();
    setMetrics(new Metrics());
    mkdirSync(join(root, "2026-11-27"), { recursive: true });
    writeFileSync(join(root, "2026-11-27", "ticks.ndjson"), '{"a":1}\n');
    writeFileSync(join(root, "2026-11-27", "webhooks.ndjson"), '{"b":1}\n');
    const handle = startRecorders({
      cfg: recorderConfigFromEnv({ RECORDER_ENABLED: "1", RECORDER_DIR: root }),
      db: dbWithSymbols(),
      apiKey: "k",
      clientCode: "c",
      wsUrl: "ws://127.0.0.1:9",
      resolver: buildResolver(EQ_ROWS),
      futuresRows: () => FUT_ROWS,
      raw: new RawRecorder({ root, flushIntervalMs: 0 }),
      now: () => new Date("2026-11-30T17:00:00+05:30"),
      statfs: async () => ({ bavail: 1e9, bsize: 4096 }),
    });
    try {
      await handle!.ready;
      expect(existsSync(join(root, "2026-11-27", "ticks.ndjson.gz"))).toBe(true);
      expect(existsSync(join(root, "2026-11-27", "webhooks.ndjson.gz"))).toBe(true);
      expect(existsSync(join(root, "2026-11-27", "ticks.ndjson"))).toBe(false);
    } finally {
      await handle?.stop();
      setMetrics(prev);
    }
  });

  it("below the free-disk floor the writers drop and count; metrics show the disk state", async () => {
    const prev = getMetrics();
    setMetrics(new Metrics());
    const raw = new RawRecorder({ root, flushIntervalMs: 0 });
    const handle = startRecorders({
      cfg: recorderConfigFromEnv({ RECORDER_ENABLED: "1", RECORDER_DIR: root, RECORDER_MIN_FREE_GB: "10" }),
      db: dbWithSymbols(),
      apiKey: "k",
      clientCode: "c",
      wsUrl: "ws://127.0.0.1:9",
      resolver: buildResolver(EQ_ROWS),
      futuresRows: () => FUT_ROWS,
      raw,
      now: () => new Date("2026-11-30T17:00:00+05:30"),
      statfs: async () => ({ bavail: 1000, bsize: 4096 }), // ~4 MB free
    });
    try {
      await handle!.ready;
      raw.recordOrderUpdate('{"x":1}', Date.now() * 1000);
      await raw.flush();
      expect(raw.stats().orderUpdates.diskFloorDropped).toBe(1);
      const snap = getMetrics().snapshot();
      expect(snap.recorders?.disk).toMatchObject({ ok: false, lowEvents: 1 });
    } finally {
      await handle?.stop();
      setMetrics(prev);
    }
  });
});

describe("startRecorders robustness", () => {
  it("an invalid RECORDER_WINDOW_IST falls back to the default instead of throwing at boot", async () => {
    const prev = getMetrics();
    setMetrics(new Metrics());
    const handle = startRecorders({
      cfg: recorderConfigFromEnv({ RECORDER_ENABLED: "1", RECORDER_DIR: root, RECORDER_WINDOW_IST: "nonsense" }),
      db: dbWithSymbols(),
      apiKey: "k",
      clientCode: "c",
      wsUrl: "ws://127.0.0.1:9",
      resolver: buildResolver(EQ_ROWS),
      futuresRows: () => FUT_ROWS,
      raw: null,
      now: () => new Date("2026-11-30T17:00:00+05:30"),
    });
    try {
      expect(handle).not.toBeNull();
      expect(handle!.ticks.stats().idleReason).toBe("outside_window");
    } finally {
      await handle?.stop();
      setMetrics(prev);
    }
  });
});
