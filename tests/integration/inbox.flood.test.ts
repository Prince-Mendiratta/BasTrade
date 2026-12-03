// Wave 2 R2 review M1 — an unauthenticated flood must not delay a real alert.
//
// Before the fix every reject (wrong secret, malformed JSON, too large) did a synchronous, fsync'd
// audit write on the request path: 1500 wrong-secret requests pushed a real alert's 200 to ~5.5 s,
// past TradingView's 3 s cancel. Now NOTHING is written to the DB before the secret is verified: a
// reject is a log line + a metrics counter, and one COALESCED audit row per reason is written off
// the request path (a timer; also on the drain). Reports count the coalesced rows by their count.

import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { angelSessionRepo, auditRepo, dayStateRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { handleReportsApi } from "../../src/server/reports.ts";
import { getMetrics } from "../../src/observability/metrics.ts";
import { Logger, getLogger, setLogger } from "../../src/observability/logger.ts";
import { countCommits } from "../helpers/commitCounter.ts";
import { diskTmpdir } from "../helpers/tmp.ts";

const SECRET = "shared-secret";
const NOW = new Date("2026-05-23T04:30:00.000Z");

function setup(dir: string) {
  const db = openDb(join(dir, "flood.db")); // file DB: WAL + synchronous=FULL, as in production
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0)`,
  ).run(SECRET);
  symbolsRepo.upsert(db, { symbol: "RELIANCE", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
  dayStateRepo.ensureToday(db, "2026-05-23");
  dayStateRepo.update(db, "2026-05-23", { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: NOW.toISOString() });
  const broker = new MockBroker();
  broker.setLtp("RELIANCE", 2500);
  const app = createApp({ broker, db, now: () => NOW, auth: { password: "pw", sessionSecret: "s".repeat(32) } });
  return { db, app };
}

describe("unauthenticated flood (review M1)", () => {
  it("a wrong-secret or a junk flood of 1500 requests cannot push a real alert's 200 past 500 ms", async () => {
    const prev = getLogger();
    setLogger(new Logger({ sink: { write: () => {} } }));
    const dir = mkdtempSync(join(diskTmpdir(), "bastrade-r2-flood-")); // the real disk: the real alert's fsync is in the budget
    const { db, app } = setup(dir);
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
    const url = `http://127.0.0.1:${server.port}/webhook`;
    try {
      for (const kind of ["bad_secret", "invalid_json"] as const) {
        const junk = kind === "bad_secret" ? JSON.stringify({ secret: "nope", symbol: "X", barTime: "1", action: "BUY" }) : "not json";
        const flood = Array.from({ length: 1500 }, () => fetch(url, { method: "POST", body: junk }).then((r) => r.status).catch(() => 0));
        await Bun.sleep(20);
        const t0 = performance.now();
        const real = await fetch(url, { method: "POST", body: JSON.stringify({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: `real-${kind}`, action: "BUY" }) });
        const ms = performance.now() - t0;
        const statuses = new Set(await Promise.all(flood));
        expect(real.status).toBe(200);
        expect(ms).toBeLessThan(500);
        expect(statuses).toEqual(new Set([kind === "bad_secret" ? 401 : 400]));
        console.log(`[r2-flood] ${kind}: real alert 200 in ${ms.toFixed(1)} ms during a 1500-request flood`);
      }
    } finally {
      server.stop(true);
      await app.worker.stop(1000);
      db.close();
      setLogger(prev);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("no DB write before the secret is verified; one coalesced audit row per reason later; reports + metrics still count each", async () => {
    const prev = getLogger();
    setLogger(new Logger({ sink: { write: () => {} } }));
    const dir = mkdtempSync(join(tmpdir(), "bastrade-r2-flood-"));
    const { db, app } = setup(dir);
    try {
      const post = (body: string) => app.fetch(new Request("http://localhost/webhook", { method: "POST", body }));
      const before = getMetrics().snapshot();
      const reasonBefore = (r: string) => before.webhooks_by_reason[r] ?? 0;
      const errBefore = before.errors_total;
      const c = countCommits(db);
      for (let i = 0; i < 5; i += 1) expect((await post(JSON.stringify({ secret: "nope", symbol: "X", barTime: `${i}`, action: "BUY" }))).status).toBe(401);
      for (let i = 0; i < 3; i += 1) expect((await post("{junk")).status).toBe(400);
      expect((await post(JSON.stringify({ secret: SECRET, symbol: "X", strategyId: "bad id!" }))).status).toBe(400);
      expect((await post(JSON.stringify({ secret: "nope", pad: "x".repeat(20_000) }))).status).toBe(413);
      expect(c.count()).toBe(0); // NOTHING was written for the rejects
      c.restore();
      expect(auditRepo.getAll(db)).toHaveLength(0);
      const after = getMetrics().snapshot();
      const delta = (r: string) => (after.webhooks_by_reason[r] ?? 0) - reasonBefore(r);
      expect(delta("bad_secret")).toBe(5);
      expect(delta("invalid_json")).toBe(3);
      expect(delta("invalid_strategy_id")).toBe(1);
      expect(delta("payload_too_large")).toBe(1);
      expect(after.errors_total - errBefore).toBe(5);

      app.rejects.flush(); // the timer's job (off the request path); the drain also calls it
      const rows = auditRepo.getAll(db);
      const by = (reason: string) => rows.filter((r) => r.reason === reason);
      expect(by("bad_secret")).toHaveLength(1);
      expect(by("bad_secret")[0]!).toMatchObject({ type: "decision", decision: "SKIP" });
      expect(JSON.parse(by("bad_secret")[0]!.payload!)).toMatchObject({ coalesced: 5 });
      expect(JSON.parse(by("invalid_json")[0]!.payload!)).toMatchObject({ coalesced: 3 });
      expect(by("invalid_strategy_id")).toHaveLength(1);
      expect(by("payload_too_large")).toHaveLength(1);
      app.rejects.flush(); // nothing new → nothing written
      expect(auditRepo.getAll(db)).toHaveLength(rows.length);

      const res = handleReportsApi(new Request("http://localhost/api/reports/system?from=2000-01-01&to=2999-12-31"), { db, now: () => NOW })!;
      const report = (await res.json()) as { webhooks: { byReason: Record<string, number> }; orders: { errors: number } };
      expect(report.webhooks.byReason.bad_secret).toBe(5);
      expect(report.orders.errors).toBe(5); // 3 invalid_json + 1 invalid_strategy_id + 1 payload_too_large
    } finally {
      await app.worker.stop(1000);
      db.close();
      setLogger(prev);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
