// v2 Batch A — trace read API (behind core session auth).
//
//   GET /api/traces/:id        one trace as an ordered timeline with per-stage deltas, plus
//                              the audit rows and the position linked to it
//   GET /api/traces?limit=N    recent alert traces, newest first, with key stage durations +
//                              outcome
//   GET /api/metrics?window=S  the existing snapshot EXTENDED with per-stage percentiles
//                              (count/p50/p95/p99/max) over the window, recorder stats and
//                              clock health
//
// HERMETIC: createApp + MockBroker + :memory: sqlite + an explicit TraceRecorder.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { dayStateRepo, angelSessionRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { TraceRecorder, nowUs } from "../../src/observability/trace.ts";
import { Logger, setLogger, getLogger } from "../../src/observability/logger.ts";

const SECRET = "shared-secret";
const PASSWORD = "pw";
const NOW = new Date("2026-05-23T04:30:00.000Z");

function seed(db: Database): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0)`,
  ).run(SECRET);
  for (const symbol of ["RELIANCE", "TCS"]) {
    symbolsRepo.upsert(db, {
      symbol,
      enabled: true,
      product: "MIS",
      qty: 10,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
    });
  }
  dayStateRepo.ensureToday(db, "2026-05-23");
  dayStateRepo.update(db, "2026-05-23", { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: NOW.toISOString() });
}

interface TimelineEvent {
  seq: number;
  stage: string;
  tsUs: number;
  at: string;
  durUs: number | null;
  sinceStartUs: number;
  sincePrevUs: number;
  attrs: Record<string, unknown> | null;
}

describe("trace read API", () => {
  let db: Database;
  let broker: MockBroker;
  let tracer: TraceRecorder;
  let fetch: (req: Request) => Promise<Response>;
  let prevLogger: ReturnType<typeof getLogger>;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    broker.setLtp("RELIANCE", 2500);
    broker.setLtp("TCS", 99_999); // outside the band → SKIP
    tracer = new TraceRecorder({ db, flushIntervalMs: 0 });
    prevLogger = getLogger();
    setLogger(new Logger({ sink: { write: () => {} } }));
    fetch = createApp({
      broker,
      db,
      now: () => NOW,
      auth: { password: PASSWORD, sessionSecret: "sess" },
      tracer,
    }).fetch;
  });
  afterEach(() => {
    setLogger(prevLogger);
    db.close();
  });

  async function cookie(): Promise<string> {
    const res = await fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    return res.headers.get("set-cookie")!.split(";")[0]!;
  }
  async function get(path: string): Promise<Response> {
    return fetch(new Request(`http://localhost${path}`, { headers: { Cookie: await cookie() } }));
  }
  async function alert(symbol: string, barTime: string): Promise<{ traceId: string; body: Record<string, unknown> }> {
    const res = await fetch(
      new Request("http://localhost/webhook", {
        method: "POST",
        body: JSON.stringify({ secret: SECRET, symbol, price: 2500, barTime, action: "BUY" }),
      }),
    );
    return { traceId: res.headers.get("x-trace-id")!, body: (await res.json()) as Record<string, unknown> };
  }

  it("all trace endpoints are gated (401 without a session cookie)", async () => {
    for (const p of ["/api/traces", "/api/traces/01ABC", "/api/metrics"]) {
      const res = await fetch(new Request(`http://localhost${p}`));
      expect(res.status).toBe(401);
    }
  });

  it("GET /api/traces/:id returns an ordered timeline with per-stage deltas, audit rows and the position", async () => {
    const { traceId, body } = await alert("RELIANCE", "t1");
    await broker.markFilled(body.entryOrderId as string, 2501);
    // Deliberately NOT flushing: the read path flushes buffered events itself.
    const res = await get(`/api/traces/${traceId}`);
    expect(res.status).toBe(200);
    const t = (await res.json()) as {
      traceId: string;
      startedAt: string;
      totalUs: number;
      events: TimelineEvent[];
      audit: { type: string; trace_id: string }[];
      position: { status: string; symbol: string } | null;
    };
    expect(t.traceId).toBe(traceId);
    expect(t.events[0]!.stage).toBe("webhook.received");
    expect(t.events[0]!.sinceStartUs).toBe(0);
    expect(t.events[0]!.sincePrevUs).toBe(0);
    for (let i = 1; i < t.events.length; i += 1) {
      const e = t.events[i]!;
      const p = t.events[i - 1]!;
      expect(e.sincePrevUs).toBe(e.tsUs - p.tsUs);
      expect(e.sinceStartUs).toBe(e.tsUs - t.events[0]!.tsUs);
      expect(e.sincePrevUs).toBeGreaterThanOrEqual(0);
    }
    expect(t.totalUs).toBe(t.events.at(-1)!.tsUs - t.events[0]!.tsUs);
    expect(new Date(t.startedAt).getTime()).toBe(Math.floor(t.events[0]!.tsUs / 1000));
    expect(t.events.map((e) => e.stage)).toContain("position.opened");
    expect(t.events.find((e) => e.stage === "decide.end")!.attrs).toMatchObject({ decision: "PLACE" });
    expect(t.audit.map((a) => a.type)).toEqual(["webhook", "decision", "order"]);
    expect(t.audit.every((a) => a.trace_id === traceId)).toBe(true);
    expect(t.position).toMatchObject({ symbol: "RELIANCE", status: "open" });
  });

  it("GET /api/traces/:id → 404 for an unknown id, 400 for a malformed one", async () => {
    expect((await get("/api/traces/01UNKNOWNTRACE000000000000")).status).toBe(404);
    expect((await get("/api/traces/bad%20id;drop")).status).toBe(400);
  });

  it("GET /api/traces lists recent alert traces newest first with stage durations + outcome", async () => {
    const a = await alert("RELIANCE", "t1"); // PLACE
    await broker.markFilled(a.body.entryOrderId as string, 2501);
    const b = await alert("TCS", "t2"); // SKIP (band)
    const c = await alert("TCS", "t2"); // SKIP (duplicate)
    tracer.record("sys:feed", "feed.tick_lag", nowUs(), 10, null); // never listed

    const res = await get("/api/traces?limit=10");
    expect(res.status).toBe(200);
    const { traces } = (await res.json()) as { traces: Record<string, unknown>[] };
    expect(traces.map((t) => t.traceId)).toEqual([c.traceId, b.traceId, a.traceId]);

    const place = traces[2]!;
    expect(place).toMatchObject({
      symbol: "RELIANCE",
      action: "BUY",
      outcome: { status: 200, decision: "PLACE", reason: null },
      position: { stage: "position.opened" },
    });
    const d = place.durationsUs as Record<string, number | null>;
    for (const k of ["handler", "decide", "broker", "toFill", "fillToProtected"]) {
      expect(typeof d[k]).toBe("number");
      expect(d[k]!).toBeGreaterThanOrEqual(0);
    }
    expect(traces[1]).toMatchObject({ outcome: { decision: "SKIP", reason: "outside_price_band" }, position: null });
    expect(traces[0]).toMatchObject({ outcome: { decision: "SKIP", reason: "duplicate" } });
    expect((traces[0]!.durationsUs as Record<string, unknown>).decide).toBeNull();

    const limited = (await (await get("/api/traces?limit=1")).json()) as { traces: unknown[] };
    expect(limited.traces.length).toBe(1);
  });

  it("GET /api/metrics keeps the H.4 snapshot and adds correct per-stage percentiles over the window", async () => {
    const now = nowUs();
    for (let i = 1; i <= 100; i += 1) tracer.record(`fx${i}`, "fixture.stage", now - i * 1_000, i, null);
    // Outside a 1-hour window → excluded.
    tracer.record("old", "fixture.stage", now - 2 * 3_600_000_000, 1_000_000, null);
    // dur_us NULL rows are not samples.
    tracer.record("fx0", "fixture.stage", now, null, null);
    tracer.record("fy", "other.stage", now, 7, null);

    const res = await get("/api/metrics?window=3600");
    expect(res.status).toBe(200);
    const snap = (await res.json()) as Record<string, unknown>;
    // H.4 fields still present.
    expect(typeof snap.webhooks_total).toBe("number");
    expect("last_reconcile_at" in snap).toBe(true);
    const traces = snap.traces as {
      window_sec: number;
      stages: Record<string, { count: number; p50: number; p95: number; p99: number; max: number }>;
      recorder: { buffered: number; dropped: number; flushed: number; flushErrors: number };
    };
    expect(traces.window_sec).toBe(3600);
    expect(traces.stages["fixture.stage"]).toEqual({ count: 100, p50: 50, p95: 95, p99: 99, max: 100 });
    expect(traces.stages["other.stage"]).toEqual({ count: 1, p50: 7, p95: 7, p99: 7, max: 7 });
    expect(traces.recorder.buffered).toBe(0); // the read flushed
    expect(traces.recorder.dropped).toBe(0);
    expect("clock" in snap).toBe(true);
  });

  it("GET /api/metrics window defaults to 24h and is clamped to [60 s, 30 d]", async () => {
    const def = (await (await get("/api/metrics")).json()) as { traces: { window_sec: number } };
    expect(def.traces.window_sec).toBe(86_400);
    const lo = (await (await get("/api/metrics?window=1")).json()) as { traces: { window_sec: number } };
    expect(lo.traces.window_sec).toBe(60);
    const hi = (await (await get("/api/metrics?window=99999999")).json()) as { traces: { window_sec: number } };
    expect(hi.traces.window_sec).toBe(30 * 86_400);
  });
});
