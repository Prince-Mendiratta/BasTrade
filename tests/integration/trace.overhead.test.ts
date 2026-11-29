// v2 Batch A — tracing overhead budget on the webhook path.
//
// Budget (plan): well under 100 µs per alert. We measure two ways:
//   (1) MICRO — exactly the tracing work one PLACE alert does (Wave 2 R2: the request path mints
//       the ULID trace and marks up to the inbox commit; the worker resumes the trace for the
//       decision and the entry — 15 marks + 3 measures in all, same attrs shapes), against a REAL
//       db-backed recorder. Timed in batches of 100 alerts;
//       the median batch average is the per-alert cost. Flushes happen between batches and
//       are NOT timed — they run off the request path in production. Asserted < 100 µs.
//   (2) A/B — the real webhook handler (request → 200 "accepted"), PLACE alerts, with a db-backed
//       recorder vs. a discarding one; the worker finishes each alert between (untimed) requests. Noisy by nature (it includes sqlite + JSON work), so the assertion is a
//       generous 200 µs ceiling on the median difference; the number is printed for the report.

import { describe, it, expect } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { dayStateRepo, angelSessionRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { TraceRecorder } from "../../src/observability/trace.ts";
import { runWithTrace } from "../../src/observability/traceContext.ts";
import { Logger, setLogger, getLogger } from "../../src/observability/logger.ts";

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/**
 * The tracing work of one PLACE alert (mirrors src/server/webhook.ts + src/execution/alertWorker.ts).
 * Wave 2 R2: the request path ends at the inbox commit; the worker resumes the same trace id.
 */
function tracedAlert(rec: TraceRecorder, i: number): void {
  const trace = rec.newTrace();
  trace.mark("webhook.received");
  runWithTrace(trace, () => {
    trace.mark("webhook.parsed", { symbol: "SYM", action: "BUY", barTime: `b${i}`, strategyId: null, firedAt: "2026-05-23T04:30:00Z" });
    trace.measure("tv.delivery", 1_000_000);
    trace.mark("secret.checked", { ok: true });
    trace.mark("inbox.committed", { id: i, duplicate: false });
    trace.setOutcome("ACCEPTED", null);
  });
  trace.mark("webhook.response", { status: 200, decision: "ACCEPTED", reason: null });
  trace.measure("webhook.total", trace.elapsedUs());
  // The worker (off the request path): resume + the decision + the entry.
  const w = rec.resume(trace.id);
  runWithTrace(w, () => {
    w.mark("inbox.picked", { id: i, ageMs: 1, attempts: 0, held: null });
    w.mark("session.gate", { ok: true });
    w.mark("engine.inputs", { mode: "live", ltp: 100, ltpAgeUs: 1234, deployed: 0 });
    w.measure("ltp.tick_age", 1234, { symbol: "SYM" });
    w.mark("decide.start");
    w.mark("decide.end", { decision: "PLACE", reason: null });
    w.mark("broker.sent", { leg: "entry", symbol: "SYM", qty: 1, product: "MIS" });
    w.mark("broker.ack", { leg: "entry", orderId: "mock-1" });
    w.mark("position.pending", { positionId: i });
    w.mark("inbox.done", { id: i, state: "done", decision: "PLACE", entryOrderId: "mock-1" });
  });
}

function seed(db: Database, n: number): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 100000, 0, 1e12, '09:15', '15:15', 's', 0)`,
  ).run();
  for (let i = 0; i < n; i += 1) {
    symbolsRepo.upsert(db, {
      symbol: `S${i}`,
      enabled: true,
      product: "MIS",
      qty: 1,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
    });
  }
  dayStateRepo.ensureToday(db, "2026-05-23");
  dayStateRepo.update(db, "2026-05-23", { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: "x" });
}

describe("tracing overhead", () => {
  it("(1) micro: tracing per alert (request path + worker), median < 100 µs", () => {
    const db = openDb(":memory:");
    const rec = new TraceRecorder({ db, flushIntervalMs: 0, batchSize: 1_000_000, maxBuffer: 1_000_000 });
    for (let i = 0; i < 2_000; i += 1) tracedAlert(rec, i); // warm-up (JIT)
    rec.flush();
    const perAlertUs: number[] = [];
    for (let b = 0; b < 100; b += 1) {
      const t0 = performance.now();
      for (let i = 0; i < 100; i += 1) tracedAlert(rec, i);
      perAlertUs.push(((performance.now() - t0) * 1000) / 100);
      rec.flush(); // off the request path in production — not timed
    }
    const med = median(perAlertUs);
    console.log(`[trace-overhead] micro median per alert: ${med.toFixed(2)} µs (18 events)`);
    expect(rec.stats().dropped).toBe(0);
    expect(med).toBeLessThan(100);
    db.close();
  });

  it("(2) A/B: real webhook PLACE, db-backed vs discarding recorder, alternating per alert, median delta < 200 µs", async () => {
    const prev = getLogger();
    setLogger(new Logger({ sink: { write: () => {} } }));
    const N = 300;
    function makeApp(rec: TraceRecorder, db: Database) {
      const broker = new MockBroker();
      for (let i = 0; i < N; i += 1) broker.setLtp(`S${i}`, 100);
      return createApp({
        broker,
        db,
        now: () => new Date("2026-05-23T04:30:00.000Z"),
        auth: { password: "pw", sessionSecret: "s" },
        tracer: rec,
      });
    }
    async function timeOne(app: ReturnType<typeof createApp>, i: number, tag: string): Promise<number> {
      const req = new Request("http://localhost/webhook", {
        method: "POST",
        body: JSON.stringify({ secret: "s", symbol: `S${i}`, price: 100, barTime: `${tag}${i}`, action: "BUY" }),
      });
      const t0 = performance.now();
      const res = await app.fetch(req);
      const us = (performance.now() - t0) * 1000;
      if (res.status !== 200) throw new Error(`status ${res.status}`);
      // R2 — the decision + entry run in the worker after the 200: let it finish, NOT timed (it is
      // off the request path), so every alert is still traced end to end before the next one.
      await app.worker.idle();
      return us;
    }
    const dbA = openDb(":memory:");
    const dbB = openDb(":memory:");
    const dbW = openDb(":memory:");
    seed(dbA, N);
    seed(dbB, N);
    seed(dbW, N);
    const traced = new TraceRecorder({ db: dbA, flushIntervalMs: 0, batchSize: 1_000_000, maxBuffer: 1_000_000 });
    const appA = makeApp(traced, dbA);
    const appB = makeApp(new TraceRecorder({}), dbB);
    const appW = makeApp(new TraceRecorder({}), dbW);
    for (let i = 0; i < N; i += 1) await timeOne(appW, i, "w"); // warm-up (JIT)

    // Alternate A/B on EVERY alert (and swap who goes first each time) so a load spike hits
    // both sides equally.
    const a: number[] = [];
    const b: number[] = [];
    for (let i = 0; i < N; i += 1) {
      if (i % 2 === 0) {
        a.push(await timeOne(appA, i, "b"));
        b.push(await timeOne(appB, i, "b"));
      } else {
        b.push(await timeOne(appB, i, "b"));
        a.push(await timeOne(appA, i, "b"));
      }
    }
    const delta = median(a) - median(b);
    const pairDelta = median(a.map((x, i) => x - b[i]!));
    console.log(
      `[trace-overhead] webhook median traced=${median(a).toFixed(1)} µs untraced=${median(b).toFixed(1)} µs delta=${delta.toFixed(1)} µs paired-delta=${pairDelta.toFixed(1)} µs`,
    );
    expect(traced.stats().buffered).toBeGreaterThan(N * 10);
    expect(a.length).toBe(N);
    expect(b.length).toBe(N);
    expect(delta).toBeLessThan(200);
    expect(pairDelta).toBeLessThan(200);
    setLogger(prev);
    dbA.close();
    dbB.close();
    dbW.close();
  });
});
