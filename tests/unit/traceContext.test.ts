// Batch A (v2 observability) — trace-id propagation via async context.
//
// The trace id assigned at webhook receipt must reach every log line and audit row in that
// flow WITHOUT threading a parameter through every call site. Covers:
//   • runWithTrace / currentTraceId survive awaits and are isolated between concurrent flows;
//   • mark() is a no-op outside a trace;
//   • the logger stamps `traceId` automatically inside a trace (and not outside);
//   • auditRepo.append stamps audit_log.trace_id from the active trace.

import { describe, it, expect, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { auditRepo } from "../../src/store/repositories.ts";
import { TraceRecorder } from "../../src/observability/trace.ts";
import { runWithTrace, currentTraceId, currentTrace, mark } from "../../src/observability/traceContext.ts";
import { Logger } from "../../src/observability/logger.ts";

describe("traceContext", () => {
  it("currentTraceId() is null outside a trace and set inside, across awaits", async () => {
    const rec = new TraceRecorder({});
    const t = rec.newTrace();
    expect(currentTraceId()).toBeNull();
    await runWithTrace(t, async () => {
      expect(currentTraceId()).toBe(t.id);
      await new Promise((r) => setTimeout(r, 1));
      expect(currentTraceId()).toBe(t.id);
      expect(currentTrace()).toBe(t);
    });
    expect(currentTraceId()).toBeNull();
  });

  it("concurrent flows keep their own trace ids", async () => {
    const rec = new TraceRecorder({});
    const a = rec.newTrace();
    const b = rec.newTrace();
    const seen: string[] = [];
    await Promise.all([
      runWithTrace(a, async () => {
        await new Promise((r) => setTimeout(r, 3));
        seen.push(`a:${currentTraceId()}`);
      }),
      runWithTrace(b, async () => {
        await new Promise((r) => setTimeout(r, 1));
        seen.push(`b:${currentTraceId()}`);
      }),
    ]);
    expect(seen.sort()).toEqual([`a:${a.id}`, `b:${b.id}`].sort());
  });

  it("mark() outside a trace is a silent no-op", () => {
    expect(() => mark("anything", { x: 1 })).not.toThrow();
  });
});

describe("logger + audit trace stamping", () => {
  let db: Database;
  afterEach(() => db?.close());

  it("the logger adds traceId to every line emitted inside a trace (and none outside)", () => {
    const lines: string[] = [];
    const log = new Logger({ sink: { write: (s) => lines.push(s) } });
    const t = new TraceRecorder({}).newTrace();
    log.info("outside", {});
    runWithTrace(t, () => log.info("inside", { symbol: "X" }));
    const [outside, inside] = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(outside!.traceId).toBeUndefined();
    expect(inside!.traceId).toBe(t.id);
    expect(inside!.symbol).toBe("X");
  });

  it("auditRepo.append stamps audit_log.trace_id from the active trace", () => {
    db = openDb(":memory:");
    const t = new TraceRecorder({}).newTrace();
    auditRepo.append(db, "webhook", "{}", null, null);
    runWithTrace(t, () => auditRepo.append(db, "decision", "{}", "SKIP", "duplicate"));
    const all = auditRepo.getAll(db);
    expect(all[0]!.trace_id).toBeNull();
    expect(all[1]!.trace_id).toBe(t.id);
  });
});
