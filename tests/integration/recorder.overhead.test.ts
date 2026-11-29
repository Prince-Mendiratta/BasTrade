// T0b — the recorders are off the hot path. Same method as trace.overhead.test.ts:
//   (1) MICRO — the synchronous work a recorder does on the caller's stack (a buffer push) for
//       a webhook body and an order-update message. Median per call asserted < 10 µs.
//   (2) A/B — the real webhook handler, PLACE alerts, wrapped with the body recorder vs. not,
//       alternating per alert. Median delta asserted < 200 µs (the tracing test's ceiling).
// Flushes (serialise + redact + async file append) are NOT on the request path; they run on
// the recorder's timer and are done between batches here.

import { describe, it, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { dayStateRepo, angelSessionRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { TraceRecorder, nowUs } from "../../src/observability/trace.ts";
import { Logger, setLogger, getLogger } from "../../src/observability/logger.ts";
import { RawRecorder, wrapWithWebhookRecorder } from "../../src/observability/rawRecorder.ts";

const root = mkdtempSync(join(tmpdir(), "bt-rec-overhead-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function seed(db: Database, n: number): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 100000, 0, 1e12, '09:15', '15:15', 's', 0)`,
  ).run();
  for (let i = 0; i < n; i += 1) {
    symbolsRepo.upsert(db, { symbol: `S${i}`, enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
  }
  dayStateRepo.ensureToday(db, "2026-05-23");
  dayStateRepo.update(db, "2026-05-23", { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: "x" });
}

describe("recorder overhead", () => {
  it("(1) micro: record() on the caller's stack, median < 10 µs per call", async () => {
    const rec = new RawRecorder({ root, flushIntervalMs: 0, maxBuffer: 1_000_000, secrets: () => ["secret-value-long"] });
    const body = '{"secret":"secret-value-long","symbol":"SBIN","price":812.5,"barTime":"2026-11-30T04:00:00Z","action":"BUY"}';
    const update = '{"user-id":"A1","orderData":{"orderid":"1","orderstatus":"open","ordertag":"BTCANARYE1"}}';
    for (let i = 0; i < 2_000; i += 1) {
      rec.recordWebhook({ recvTsUs: nowUs(), body, status: 200, traceId: "t" });
      rec.recordOrderUpdate(update, nowUs());
    }
    await rec.flush();
    const perCallUs: number[] = [];
    for (let b = 0; b < 50; b += 1) {
      const t0 = performance.now();
      for (let i = 0; i < 100; i += 1) {
        rec.recordWebhook({ recvTsUs: nowUs(), body, status: 200, traceId: "t" });
        rec.recordOrderUpdate(update, nowUs());
      }
      perCallUs.push(((performance.now() - t0) * 1000) / 200);
      await rec.flush(); // off the request path in production — not timed
    }
    const med = median(perCallUs);
    console.log(`[recorder-overhead] micro median per record(): ${med.toFixed(2)} µs`);
    expect(rec.stats().webhooks.dropped).toBe(0);
    expect(med).toBeLessThan(10);
  });

  it("(2) A/B: real webhook PLACE, wrapped with the body recorder vs not, median delta < 200 µs", async () => {
    const prev = getLogger();
    setLogger(new Logger({ sink: { write: () => {} } }));
    const N = 300;
    function makeApp(db: Database) {
      const broker = new MockBroker();
      for (let i = 0; i < N; i += 1) broker.setLtp(`S${i}`, 100);
      return createApp({
        broker,
        db,
        now: () => new Date("2026-05-23T04:30:00.000Z"),
        auth: { password: "pw", sessionSecret: "s" },
        tracer: new TraceRecorder({}),
      });
    }
    async function timeOne(app: { fetch: (r: Request) => Promise<Response> }, i: number, tag: string): Promise<number> {
      const req = new Request("http://localhost/webhook", {
        method: "POST",
        body: JSON.stringify({ secret: "s", symbol: `S${i}`, price: 100, barTime: `${tag}${i}`, action: "BUY" }),
      });
      const t0 = performance.now();
      const res = await app.fetch(req);
      const us = (performance.now() - t0) * 1000;
      if (res.status !== 200) throw new Error(`status ${res.status}`);
      return us;
    }
    const dbA = openDb(":memory:");
    const dbB = openDb(":memory:");
    const dbW = openDb(":memory:");
    seed(dbA, N);
    seed(dbB, N);
    seed(dbW, N);
    const rec = new RawRecorder({ root, flushIntervalMs: 0, maxBuffer: 1_000_000 });
    const appA = wrapWithWebhookRecorder(makeApp(dbA), rec);
    const appB = makeApp(dbB);
    const appW = wrapWithWebhookRecorder(makeApp(dbW), rec);
    for (let i = 0; i < N; i += 1) await timeOne(appW, i, "w"); // warm-up (JIT)
    await rec.flush();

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
    await Bun.sleep(20); // let the post-response capture callbacks run
    const delta = median(a) - median(b);
    const pairDelta = median(a.map((x, i) => x - b[i]!));
    console.log(
      `[recorder-overhead] webhook median recorded=${median(a).toFixed(1)} µs plain=${median(b).toFixed(1)} µs delta=${delta.toFixed(1)} µs paired-delta=${pairDelta.toFixed(1)} µs`,
    );
    expect(rec.stats().webhooks.buffered).toBe(N);
    expect(delta).toBeLessThan(200);
    expect(pairDelta).toBeLessThan(200);
    await rec.flush();
    setLogger(prev);
    dbA.close();
    dbB.close();
    dbW.close();
  });
});
