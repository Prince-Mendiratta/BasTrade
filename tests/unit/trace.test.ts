// Batch A (v2 observability) — tracer core.
//
// Hermetic: :memory: sqlite, no network. Covers:
//   • nowUs() is epoch MICROseconds derived from timeOrigin + the monotonic timer;
//   • newTraceId() is a 26-char Crockford ULID, unique and strictly sortable (incl. same-ms);
//   • Trace.mark() durations come from the monotonic clock (first mark → null);
//   • TraceRecorder: buffered (no write until flush), batch flush preserves order, bounded
//     buffer drops + counts and never blocks, a no-db recorder discards, flush failures are
//     swallowed + counted, size-triggered flush is deferred (never inside record()),
//     stop() flushes, prune() honours retention, attrs are redacted at the storage boundary.

import { describe, it, expect, afterEach } from "bun:test";
import { Logger, setLogger, getLogger } from "../../src/observability/logger.ts";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import {
  nowUs,
  newTraceId,
  TraceRecorder,
  type TraceEventRow,
} from "../../src/observability/trace.ts";

function rows(db: Database): TraceEventRow[] {
  return db
    .query<TraceEventRow, []>("SELECT * FROM trace_events ORDER BY ts_us, seq")
    .all();
}

describe("nowUs", () => {
  it("is epoch microseconds (agrees with Date.now() to within 50ms)", () => {
    const us = nowUs();
    expect(Number.isInteger(us)).toBe(true);
    expect(Math.abs(us / 1000 - Date.now())).toBeLessThan(50);
  });

  it("never goes backwards across a tight loop (monotonic source)", () => {
    let prev = nowUs();
    for (let i = 0; i < 10_000; i += 1) {
      const cur = nowUs();
      expect(cur).toBeGreaterThanOrEqual(prev);
      prev = cur;
    }
  });
});

describe("newTraceId (ULID)", () => {
  it("is 26 Crockford base32 chars", () => {
    const id = newTraceId();
    expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it("is unique and strictly increasing even when minted within the same millisecond", () => {
    const ids: string[] = [];
    for (let i = 0; i < 5_000; i += 1) ids.push(newTraceId());
    expect(new Set(ids).size).toBe(ids.length);
    for (let i = 1; i < ids.length; i += 1) {
      expect(ids[i]! > ids[i - 1]!).toBe(true);
    }
  });

  it("encodes the millisecond timestamp in its first 10 chars (time-sortable)", async () => {
    const a = newTraceId();
    await new Promise((r) => setTimeout(r, 3));
    const b = newTraceId();
    expect(b.slice(0, 10) > a.slice(0, 10)).toBe(true);
  });
});

describe("Trace.mark", () => {
  let db: Database;
  afterEach(() => db?.close());

  it("records ts_us + a monotonic dur_us since the previous mark (first mark → null)", async () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
    const t = rec.newTrace();
    t.mark("a");
    await new Promise((r) => setTimeout(r, 5));
    t.mark("b", { k: 1 });
    t.measure("m", 1234, { why: "x" });
    rec.flush();
    const r = rows(db);
    expect(r.map((x) => x.stage)).toEqual(["a", "b", "m"]);
    expect(r[0]!.dur_us).toBeNull();
    expect(r[1]!.dur_us!).toBeGreaterThanOrEqual(4_000);
    expect(r[2]!.dur_us).toBe(1234);
    expect(r.every((x) => x.trace_id === t.id)).toBe(true);
    expect(JSON.parse(r[1]!.attrs!)).toEqual({ k: 1 });
    expect(r[1]!.ts_us).toBeGreaterThan(r[0]!.ts_us);
  });

  it("resume(id) continues an existing trace id from a fresh handle (async events)", () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
    const t = rec.newTrace();
    t.mark("webhook.received");
    const later = rec.resume(t.id);
    later.mark("order.update");
    rec.flush();
    const r = rows(db);
    expect(r.map((x) => x.trace_id)).toEqual([t.id, t.id]);
    expect(r[1]!.dur_us).toBeNull(); // first mark of the resumed handle
    expect(r[1]!.seq).toBeGreaterThan(r[0]!.seq);
  });

  it("markAt() records an explicit timestamp (e.g. socket receipt time)", () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
    const t = rec.newTrace();
    t.markAt("order.update", 1_700_000_000_000_123, { orderId: "1" });
    rec.flush();
    expect(rows(db)[0]!.ts_us).toBe(1_700_000_000_000_123);
  });

  it("elapsedUs() is the monotonic time since the trace was created", async () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
    const t = rec.newTrace();
    await new Promise((r) => setTimeout(r, 3));
    expect(t.elapsedUs()).toBeGreaterThanOrEqual(2_000);
    expect(Math.abs(t.startUs - nowUs())).toBeLessThan(1_000_000);
  });
});

describe("TraceRecorder", () => {
  let db: Database;
  afterEach(() => {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  });

  it("buffers marks in memory — nothing is written until flush()", () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
    const t = rec.newTrace();
    t.mark("a");
    t.mark("b");
    expect(rows(db).length).toBe(0);
    expect(rec.stats().buffered).toBe(2);
    expect(rec.flush()).toBe(2);
    expect(rows(db).length).toBe(2);
    expect(rec.stats()).toMatchObject({ buffered: 0, flushed: 2, dropped: 0 });
  });

  it("bounded buffer: once full, new marks are DROPPED and counted (never blocks, never throws)", () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0, maxBuffer: 3, batchSize: 1_000 });
    const t = rec.newTrace();
    for (let i = 0; i < 10; i += 1) t.mark(`s${i}`);
    expect(rec.stats().buffered).toBe(3);
    expect(rec.stats().dropped).toBe(7);
    rec.flush();
    expect(rows(db).map((r) => r.stage)).toEqual(["s0", "s1", "s2"]);
  });

  it("a recorder with no db discards marks (the safe default for un-wired callers)", () => {
    const rec = new TraceRecorder({});
    const t = rec.newTrace();
    t.mark("a");
    expect(rec.stats().buffered).toBe(0);
    expect(rec.flush()).toBe(0);
  });

  it("a flush failure (closed db) is swallowed and counted — never thrown at the caller", () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
    rec.newTrace().mark("a");
    db.close();
    expect(() => rec.flush()).not.toThrow();
    expect(rec.stats().flushErrors).toBe(1);
    expect(rec.stats().buffered).toBe(0); // the failed batch is dropped, not retried forever
    expect(rec.stats().dropped).toBe(1);
  });

  it("reaching batchSize schedules a DEFERRED flush — record() itself never writes", async () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0, batchSize: 2 });
    const t = rec.newTrace();
    t.mark("a");
    t.mark("b");
    expect(rows(db).length).toBe(0); // still synchronous with the caller → not written
    await new Promise((r) => setTimeout(r, 5));
    expect(rows(db).length).toBe(2);
  });

  it("start() flushes on a timer; stop() performs a final flush (SIGTERM path)", async () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 10 });
    rec.start();
    rec.newTrace().mark("a");
    await new Promise((r) => setTimeout(r, 40));
    expect(rows(db).length).toBe(1);
    rec.newTrace().mark("b");
    rec.stop();
    expect(rows(db).length).toBe(2);
  });

  it("record(traceId, …) writes to a fixed system trace id (feed/clock samples)", () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
    rec.record("sys:feed", "feed.tick_lag", nowUs(), 4200, { symbol: "X" });
    rec.flush();
    expect(rows(db)[0]).toMatchObject({ trace_id: "sys:feed", stage: "feed.tick_lag", dur_us: 4200 });
  });

  it("prune(days) deletes events older than the retention window and keeps the rest", () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
    const now = nowUs();
    const day = 86_400_000_000;
    rec.record("old", "x", now - 31 * day, null, null);
    rec.record("edge", "x", now - 29 * day, null, null);
    rec.record("new", "x", now, null, null);
    rec.flush();
    const deleted = rec.prune(30, now);
    expect(deleted).toBe(1);
    expect(rows(db).map((r) => r.trace_id)).toEqual(["edge", "new"]);
  });

  it("redacts secret-named attr keys and live session tokens at the storage boundary", () => {
    db = openDb(":memory:");
    const rec = new TraceRecorder({
      db,
      flushIntervalMs: 0,
      tokens: () => ({ jwtToken: "JWT-SECRET-VALUE", feedToken: "FEED-SECRET-VALUE" }),
    });
    rec.newTrace().mark("broker.error", {
      secret: "s3cr3t",
      nested: { password: "pw", ok: 1 },
      message: "ws failed for url ?token=JWT-SECRET-VALUE&f=FEED-SECRET-VALUE",
    });
    rec.flush();
    const raw = rows(db)[0]!.attrs!;
    expect(raw).not.toContain("s3cr3t");
    expect(raw).not.toContain("JWT-SECRET-VALUE");
    expect(raw).not.toContain("FEED-SECRET-VALUE");
    expect(JSON.parse(raw)).toMatchObject({ secret: "***", nested: { password: "***", ok: 1 } });
  });

  it("one unserialisable event (BigInt / cycle) is skipped and counted — the rest of the batch is written", () => {
    db = openDb(":memory:");
    const prev = getLogger();
    const lines: Record<string, unknown>[] = [];
    setLogger(new Logger({ sink: { write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) } }));
    try {
      const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
      const t = rec.newTrace();
      const cyclic: Record<string, unknown> = { a: 1 };
      cyclic.self = cyclic;
      t.mark("good1");
      t.mark("bigint", { n: 10n });
      t.mark("cycle", cyclic);
      t.mark("good2");
      expect(() => rec.flush()).not.toThrow();
      expect(rows(db).map((r) => r.stage)).toEqual(["good1", "good2"]);
      expect(rec.stats()).toMatchObject({ flushed: 2, badEvents: 2, dropped: 2, flushErrors: 0 });
      // The first error is logged once (warn), with the stage, never the value.
      const errs = lines.filter((l) => l.event === "trace_flush_error");
      expect(errs.length).toBe(1);
      expect(errs[0]).toMatchObject({ level: "warn", kind: "serialise", stage: "bigint" });

      // Rate-limited: another bad batch right after does not log again.
      t.mark("bigint2", { n: 1n });
      rec.flush();
      expect(lines.filter((l) => l.event === "trace_flush_error").length).toBe(1);
      expect(rec.stats().badEvents).toBe(3);
    } finally {
      setLogger(prev);
    }
  });

  it("a write failure (closed db) is logged once, rate-limited", () => {
    db = openDb(":memory:");
    const prev = getLogger();
    const lines: Record<string, unknown>[] = [];
    setLogger(new Logger({ sink: { write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) } }));
    try {
      const rec = new TraceRecorder({ db, flushIntervalMs: 0 });
      db.close();
      rec.newTrace().mark("a");
      rec.flush();
      rec.newTrace().mark("b");
      rec.flush();
      expect(rec.stats().flushErrors).toBe(2);
      const errs = lines.filter((l) => l.event === "trace_flush_error");
      expect(errs.length).toBe(1);
      expect(errs[0]).toMatchObject({ level: "warn", kind: "write" });
    } finally {
      setLogger(prev);
    }
  });
});
