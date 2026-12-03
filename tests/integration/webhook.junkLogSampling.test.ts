// Wave 2 R4 — journal hygiene (R2 review): the UNAUTHENTICATED reject log lines (malformed JSON, too
// large, bad strategyId, wrong secret) are sampled, so a junk flood cannot fill the journal. The first
// few per reason per minute are logged as before; the rest are counted and summarised in ONE
// `log_sampled` line per reason when the window closes. Metrics and the coalesced reject audit rows
// still count every single request (only the log lines are sampled).

import { describe, it, expect } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { Logger, getLogger, setLogger } from "../../src/observability/logger.ts";
import { LogSampler } from "../../src/observability/logSampler.ts";
import { Metrics, getMetrics, setMetrics } from "../../src/observability/metrics.ts";

describe("LogSampler", () => {
  it("lets the first N per key per window through, then counts; one summary per key when the window closes", () => {
    let t = 0;
    const lines: Record<string, unknown>[] = [];
    const log = new Logger({ sink: { write: (l) => void lines.push(JSON.parse(l)) } });
    const s = new LogSampler({ perWindow: 3, windowMs: 1_000, now: () => t, log: () => log });
    const allowed = Array.from({ length: 10 }, () => s.allow("webhook_invalid_json")).filter(Boolean).length;
    expect(allowed).toBe(3);
    expect(s.allow("webhook_payload_too_large")).toBe(true); // keys are independent
    expect(lines).toHaveLength(0);
    t = 1_000; // the window closes: the next call reports it
    expect(s.allow("webhook_invalid_json")).toBe(true);
    expect(lines).toEqual([expect.objectContaining({ level: "warn", event: "log_sampled", key: "webhook_invalid_json", suppressed: 7, windowS: 1 })]);
  });

  it("flush() reports pending suppressions (the timer / the drain)", () => {
    const lines: Record<string, unknown>[] = [];
    const log = new Logger({ sink: { write: (l) => void lines.push(JSON.parse(l)) } });
    const s = new LogSampler({ perWindow: 1, windowMs: 60_000, log: () => log });
    s.allow("k");
    s.allow("k");
    s.allow("k");
    s.flush();
    expect(lines).toEqual([expect.objectContaining({ event: "log_sampled", key: "k", suppressed: 2 })]);
    s.flush();
    expect(lines).toHaveLength(1);
  });
});

describe("POST /webhook junk flood", () => {
  it("500 junk requests write at most a handful of reject log lines; metrics still count all 500", async () => {
    const lines: string[] = [];
    const prevLog = getLogger();
    const prevMetrics = getMetrics();
    setLogger(new Logger({ sink: { write: (l) => void lines.push(l) } }));
    setMetrics(new Metrics());
    const db = openDb(":memory:");
    db.query(
      `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
       VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 'right', 1)`,
    ).run();
    const app = createApp({ broker: new MockBroker(), db, auth: { password: "p", sessionSecret: "s".repeat(32) }, inbox: { autoStart: false }, rejectFlushMs: 0 });
    try {
      for (let i = 0; i < 200; i += 1) await app.fetch(new Request("http://localhost/webhook", { method: "POST", body: "{not json" }));
      for (let i = 0; i < 200; i += 1) await app.fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: "wrong", symbol: "X", action: "BUY", barTime: String(i), price: 1 }) }));
      for (let i = 0; i < 100; i += 1) await app.fetch(new Request("http://localhost/webhook", { method: "POST", body: JSON.stringify({ secret: "right", strategyId: "bad id!", symbol: "X", action: "BUY", barTime: String(i), price: 1 }) }));
      const events = lines.map((l) => (JSON.parse(l) as { event: string }).event);
      const count = (e: string) => events.filter((x) => x === e).length;
      expect(count("webhook_invalid_json")).toBeLessThanOrEqual(5);
      expect(count("webhook_decision")).toBeLessThanOrEqual(5); // the bad-secret line
      expect(count("webhook_invalid_strategy_id")).toBeLessThanOrEqual(5);
      expect(lines.length).toBeLessThan(30);
      const byReason = getMetrics().snapshot().webhooks_by_reason;
      expect(byReason.invalid_json).toBe(200);
      expect(byReason.bad_secret).toBe(200);
      expect(byReason.invalid_strategy_id).toBe(100);
      app.rejects.flush();
      const coalesced = db
        .query<{ reason: string; payload: string }, []>("SELECT reason, payload FROM audit_log WHERE reason IN ('invalid_json', 'bad_secret', 'invalid_strategy_id')")
        .all()
        .map((r) => [r.reason, (JSON.parse(r.payload) as { coalesced: number }).coalesced]);
      expect(Object.fromEntries(coalesced)).toEqual({ invalid_json: 200, bad_secret: 200, invalid_strategy_id: 100 });
    } finally {
      app.rejects.stop();
      db.close();
      setLogger(prevLog);
      setMetrics(prevMetrics);
    }
  });
});
