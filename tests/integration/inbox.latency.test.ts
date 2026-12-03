// Wave 2 R2 — the webhook latency budget on a FILE DB with WAL + synchronous=FULL (the production
// pragmas), measured with the tracing data (trace_events) and the wall clock.
//
//   request → 200   : the handler's own time (the `webhook.total` trace measure), and the caller's
//                     wall time around app.fetch. ONE commit (≈ one fsync) per webhook.
//   receipt → ack   : the trace's webhook.received → broker.ack (the worker: decide + reserve commit
//                     + the entry POST to a MockBroker; the real broker round trip is extra).
// TradingView cancels after 3 s; the assertions are generous ceilings (a shared VM's disk is noisy),
// the medians are printed for the report.

import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { angelSessionRepo, dayStateRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { TraceRecorder } from "../../src/observability/trace.ts";
import { Logger, getLogger, setLogger } from "../../src/observability/logger.ts";
import { percentile } from "../../src/util/percentile.ts";
import { countCommits } from "../helpers/commitCounter.ts";
import { diskTmpdir } from "../helpers/tmp.ts";

const N = 150;

describe("webhook latency budget (file DB, WAL + synchronous=FULL)", () => {
  it(`request → 200 is ONE commit and fast; receipt → entry ack stays far inside TradingView's 3 s (${N} alerts)`, async () => {
    const prev = getLogger();
    setLogger(new Logger({ sink: { write: () => {} } }));
    const dir = mkdtempSync(join(diskTmpdir(), "bastrade-r2-lat-")) // the real disk: the fsync IS the budget;
    try {
      const db = openDb(join(dir, "lat.db"));
      expect(db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!.journal_mode).toBe("wal");
      expect(db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()!.synchronous).toBe(2); // FULL
      db.query(
        `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
         VALUES (1, 1, 100000, 0, 1e12, '09:15', '15:15', 's', 0)`,
      ).run();
      // Commits from the request's start to the entry POST (the fsyncs on the order path).
      let atPost: number[] = [];
      let counterRef: ReturnType<typeof countCommits> | null = null;
      class CountingBroker extends MockBroker {
        override async placeOrder(spec: Parameters<MockBroker["placeOrder"]>[0]) {
          if (spec.purpose === "entry" && counterRef) atPost.push(counterRef.count());
          return super.placeOrder(spec);
        }
      }
      const broker = new CountingBroker();
      for (let i = 0; i < N; i += 1) {
        symbolsRepo.upsert(db, { symbol: `S${i}`, enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
        broker.setLtp(`S${i}`, 100);
      }
      dayStateRepo.ensureToday(db, "2026-05-23");
      dayStateRepo.update(db, "2026-05-23", { capitalConfirmed: true });
      angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: "2026-05-23T03:00:00.000Z" });
      const tracer = new TraceRecorder({ db, flushIntervalMs: 0, batchSize: 1_000_000, maxBuffer: 1_000_000 });
      const app = createApp({ broker, db, now: () => new Date("2026-05-23T04:30:00.000Z"), auth: { password: "pw", sessionSecret: "s" }, tracer });

      const wallUs: number[] = [];
      const commits: number[] = [];
      const counter = countCommits(db);
      counterRef = counter;
      atPost = [];
      for (let i = 0; i < N; i += 1) {
        const req = new Request("http://localhost/webhook", {
          method: "POST",
          body: JSON.stringify({ secret: "s", symbol: `S${i}`, price: 100, barTime: `b${i}`, action: "BUY" }),
        });
        counter.reset();
        const t0 = performance.now();
        const res = await app.fetch(req);
        wallUs.push((performance.now() - t0) * 1000);
        commits.push(counter.count());
        if (res.status !== 200) throw new Error(`status ${res.status}`);
        await app.worker.idle(); // the worker's commits are not part of the request
      }
      counter.restore();
      tracer.flush();

      const handlerUs = db
        .query<{ d: number }, []>("SELECT dur_us AS d FROM trace_events WHERE stage = 'webhook.total' ORDER BY id")
        .all()
        .map((r) => r.d);
      const toAckUs = db
        .query<{ d: number }, []>(
          `SELECT a.ts_us - r.ts_us AS d FROM trace_events r JOIN trace_events a ON a.trace_id = r.trace_id
            WHERE r.stage = 'webhook.received' AND a.stage = 'broker.ack' ORDER BY r.id`,
        )
        .all()
        .map((r) => r.d);
      const ms = (us: number) => (us / 1000).toFixed(2);
      const p50 = (xs: number[]) => percentile(xs, 0.5)!;
      const p95 = (xs: number[]) => percentile(xs, 0.95)!;
      console.log(
        `[r2-latency] file DB WAL+FULL, ${N} alerts: request→200 handler p50 ${ms(p50(handlerUs))} ms / p95 ${ms(p95(handlerUs))} ms; ` +
          `wall p50 ${ms(p50(wallUs))} ms / p95 ${ms(p95(wallUs))} ms; receipt→entry ack p50 ${ms(p50(toAckUs))} ms / p95 ${ms(p95(toAckUs))} ms; ` +
          `commits per webhook: ${[...new Set(commits)].join(",")}; commits before the entry POST: ${[...new Set(atPost)].join(",")}`,
      );
      expect(new Set(commits)).toEqual(new Set([1]));
      // The intake commit + the decide/reserve commit (pending row + intent + inbox) — nothing else.
      expect(new Set(atPost)).toEqual(new Set([2]));
      expect(handlerUs).toHaveLength(N);
      expect(toAckUs).toHaveLength(N);
      // Generous ceilings (the measured medians are a few ms): the 200 must never be near 3 s.
      expect(p50(handlerUs)).toBeLessThan(50_000);
      expect(p95(wallUs)).toBeLessThan(250_000);
      expect(p50(toAckUs)).toBeLessThan(100_000);
      await app.worker.stop(1000);
      db.close();
    } finally {
      setLogger(prev);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000); // hygiene: the assertions are per-request latencies; the test's TOTAL wall time (150 alerts on a loaded VM) is not what is measured
});
