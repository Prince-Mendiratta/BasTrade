// v2 Batch A — end-to-end trace of one alert (webhook → engine → broker → fill → OCO → close).
//
// HERMETIC: in-process createApp + MockBroker + :memory: sqlite + an explicit TraceRecorder.
// "Done when" for Batch A: a complete, correctly ordered trace for a PLACE alert (including the
// fill and the protective orders) and for a SKIP alert. Also covers:
//   • the trace id is returned (x-trace-id), stamped on the position, the audit rows and the
//     log lines of the flow;
//   • asynchronous events (fill, protective placement, exit) find the trace via the position;
//   • exchange timestamp + socket receipt time on order updates → order.exchange_lag;
//   • optional `firedAt` is accepted, recorded (tv.delivery) and ignored by the engine;
//   • the flatten path (SL placement failure) is traced;
//   • an order update for an untracked order records nothing and does not throw.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { dayStateRepo, angelSessionRepo, symbolsRepo, auditRepo } from "../../src/store/repositories.ts";
import { TraceRecorder, type TraceEventRow } from "../../src/observability/trace.ts";
import { Logger, setLogger, getLogger } from "../../src/observability/logger.ts";

/**
 * Log events emitted by background timers / loops (the feed watchdog and subscription poll, the
 * supervisor loop's square-off and exit watchdogs, the session manager), never by a webhook flow.
 * A leftover timer from an earlier test file can log one while this file's logger is installed.
 */
const BACKGROUND_LOG_EVENTS: ReadonlySet<string> = new Set([
  "feed_subscription_problem",
  "feed_subscription_poll_failed",
  "feed_auth_suspect",
  "feed_apply_session_failed",
  "ltp_no_ticks_reconnect",
  "exit_watchdog_alert",
  "exit_watchdog_error",
  "squareoff_alert",
  "squareoff_error",
  "squareoff_placed",
  "supervisor_alert",
  "reconciler_loop_error",
  "reconciler_skipped",
  "paper_day_lapse_error",
  "session_auth_error",
  "session_minted",
  "clock_drift",
]);
import { settledFetch } from "../helpers/settle.ts";

const SECRET = "shared-secret";
const NOW = new Date("2026-05-23T04:30:00.000Z"); // 10:00 IST
const TODAY = "2026-05-23";

function seed(db: Database): void {
  db.query(
    `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret, global_paper_mode)
     VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', ?, 0)`,
  ).run(SECRET);
  symbolsRepo.upsert(db, {
    symbol: "RELIANCE",
    enabled: true,
    product: "MIS",
    qty: 10,
    slPct: 1,
    targetPct: 2,
    bandLowerPct: 0,
    bandUpperPct: 50,
  });
  dayStateRepo.ensureToday(db, TODAY);
  dayStateRepo.update(db, TODAY, { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: "j", feedToken: "f", generatedAt: NOW.toISOString() });
}

function events(db: Database, traceId: string): TraceEventRow[] {
  return db
    .query<TraceEventRow, [string]>("SELECT * FROM trace_events WHERE trace_id = ? ORDER BY ts_us, seq")
    .all(traceId);
}
const attrs = (e: TraceEventRow | undefined): Record<string, unknown> =>
  e?.attrs ? (JSON.parse(e.attrs) as Record<string, unknown>) : {};

// Wave 2 R2 — the request path ends at the durable inbox commit (200 "accepted"); the worker then
// resumes the SAME trace for the decision and the entry.
const HOT_PATH_PLACE = [
  "webhook.received",
  "webhook.parsed",
  "tv.delivery",
  "secret.checked",
  "inbox.committed",
  "webhook.response",
  "webhook.total",
  "inbox.picked",
  "session.gate",
  "engine.inputs",
  "ltp.tick_age",
  "decide.start",
  "decide.end",
  "order.intent",
  "broker.sent",
  "broker.ack",
  "position.pending",
  "inbox.done",
];

describe("trace — one alert end to end", () => {
  let db: Database;
  let broker: MockBroker;
  let tracer: TraceRecorder;
  let fetch: (req: Request) => Promise<Response>;
  let app: ReturnType<typeof createApp>;
  let lines: string[];
  let prevLogger: ReturnType<typeof getLogger>;

  beforeEach(() => {
    db = openDb(":memory:");
    broker = new MockBroker();
    seed(db);
    broker.setLtp("RELIANCE", 2500);
    tracer = new TraceRecorder({ db, flushIntervalMs: 0 });
    lines = [];
    prevLogger = getLogger();
    setLogger(new Logger({ sink: { write: (s) => lines.push(s) } }));
    app = createApp({
      broker,
      db,
      now: () => NOW,
      auth: { password: "pw", sessionSecret: "s" },
      tracer,
    });
    fetch = settledFetch(app, db);
  });
  afterEach(() => {
    setLogger(prevLogger);
    db.close();
  });

  function post(body: Record<string, unknown>): Promise<Response> {
    return fetch(
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  it("PLACE: complete, ordered trace through fill, protective orders and target exit", async () => {
    const firedAt = new Date(Date.now() - 1_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const res = await post({
      secret: SECRET,
      symbol: "RELIANCE",
      price: 2500,
      barTime: "t1",
      action: "BUY",
      firedAt,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { decision: string; entryOrderId: string };
    expect(body.decision).toBe("PLACE");
    const traceId = res.headers.get("x-trace-id")!;
    expect(traceId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

    // Async: entry fill → protective SL + target; then the target fills → OCO cancel → close.
    await broker.markFilled(body.entryOrderId, 2501);
    const target = broker.getOrders().find((o) => o.type === "TARGET")!;
    await broker.markFilled(target.id, 2551);
    tracer.flush();

    const ev = events(db, traceId);
    const stages = ev.map((e) => e.stage);
    expect(stages).toEqual([
      ...HOT_PATH_PLACE,
      "order.update",
      "order.intent",
      "protect.sl.sent",
      "protect.sl.ack",
      "order.intent",
      "protect.target.sent",
      "protect.target.ack",
      "position.opened",
      "order.update",
      "oco.cancel.sent",
      "oco.cancel.ack",
      "position.closed",
    ]);

    // Timestamps never go backwards; all events belong to this one trace.
    for (let i = 1; i < ev.length; i += 1) expect(ev[i]!.ts_us).toBeGreaterThanOrEqual(ev[i - 1]!.ts_us);
    expect(new Set(ev.map((e) => e.trace_id))).toEqual(new Set([traceId]));

    const by = (s: string) => ev.find((e) => e.stage === s);
    expect(attrs(by("webhook.parsed"))).toMatchObject({ symbol: "RELIANCE", action: "BUY", firedAt });
    // TradingView resolution is 1 s; delivery lag is ≥ ~0 and well under a minute here.
    expect(by("tv.delivery")!.dur_us!).toBeGreaterThan(-1_000_000);
    expect(by("tv.delivery")!.dur_us!).toBeLessThan(60_000_000);
    expect(typeof attrs(by("engine.inputs")).ltpAgeUs).toBe("number");
    expect(by("ltp.tick_age")!.dur_us!).toBeGreaterThanOrEqual(0);
    expect(attrs(by("decide.end"))).toMatchObject({ decision: "PLACE" });
    expect(by("decide.end")!.dur_us!).toBeGreaterThanOrEqual(0);
    expect(attrs(by("broker.ack"))).toMatchObject({ orderId: body.entryOrderId });
    // R1a — every placement is preceded by its committed intent, tagged; the sent mark carries the tag.
    const intentMarks = ev.filter((e) => e.stage === "order.intent").map(attrs);
    expect(intentMarks.map((a) => a.role)).toEqual(["E", "S", "T"]);
    for (const a of intentMarks) expect(String(a.ordertag)).toMatch(/^B\d{6}[ESTFQ][0-9A-Z]{7}$/);
    expect(attrs(by("broker.sent")).ordertag).toBe(intentMarks[0]!.ordertag);
    expect(attrs(by("webhook.response"))).toMatchObject({ status: 200, decision: "ACCEPTED" });
    expect(attrs(by("inbox.done"))).toMatchObject({ decision: "PLACE", state: "done" });
    expect(by("webhook.total")!.dur_us!).toBeGreaterThan(0);
    expect(by("protect.sl.ack")!.dur_us!).toBeGreaterThanOrEqual(0);
    const updates = ev.filter((e) => e.stage === "order.update").map(attrs);
    expect(updates[0]).toMatchObject({ orderId: body.entryOrderId, status: "FILLED", leg: "entry" });
    expect(updates[1]).toMatchObject({ orderId: target.id, status: "FILLED", leg: "target" });
    expect(attrs(by("position.closed"))).toMatchObject({ exitReason: "target" });

    // Trace id stamped on the position + every audit row of the flow + every log line.
    const pos = db.query<{ trace_id: string | null }, []>("SELECT trace_id FROM positions").get()!;
    expect(pos.trace_id).toBe(traceId);
    const flowAudits = auditRepo.getAll(db);
    expect(flowAudits.length).toBeGreaterThanOrEqual(3);
    expect(flowAudits.every((a) => a.trace_id === traceId)).toBe(true);
    // F3 review — the test swaps the GLOBAL logger, so a line from another file's leftover timer can
    // land here. Exclude ONLY the known background (timer-driven, never part of a webhook flow)
    // events by name; every other line — a flow line that lost its traceId included — must carry
    // THIS trace id, and the flow's own events must be present.
    const logged = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => !BACKGROUND_LOG_EVENTS.has(String(l.event)));
    const logEvents = logged.map((l) => l.event);
    for (const e of ["webhook_in", "webhook_decision"]) expect(logEvents).toContain(e);
    expect(logged.filter((l) => l.traceId !== traceId)).toEqual([]);
  });

  it("SKIP (engine): ordered trace stops after decide.end, no broker stages", async () => {
    broker.setLtp("RELIANCE", 10_000); // far outside the band → outside_price_band
    const res = await post({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "t2", action: "BUY" });
    const body = (await res.json()) as { decision: string; reason: string };
    expect(body.decision).toBe("SKIP");
    const traceId = res.headers.get("x-trace-id")!;
    tracer.flush();
    const ev = events(db, traceId);
    expect(ev.map((e) => e.stage)).toEqual([
      "webhook.received",
      "webhook.parsed",
      "secret.checked",
      "inbox.committed",
      "webhook.response",
      "webhook.total",
      "inbox.picked",
      "session.gate",
      "engine.inputs",
      "ltp.tick_age",
      "decide.start",
      "decide.end",
      "inbox.done",
    ]);
    expect(attrs(ev.find((e) => e.stage === "decide.end"))).toMatchObject({
      decision: "SKIP",
      reason: body.reason,
    });
    // The 200 means "accepted"; the decision is on the worker's inbox.done mark.
    expect(attrs(ev.find((e) => e.stage === "webhook.response"))).toMatchObject({ status: 200, decision: "ACCEPTED" });
    expect(attrs(ev.find((e) => e.stage === "inbox.done"))).toMatchObject({
      decision: "SKIP",
      reason: body.reason,
    });
  });

  it("SKIP (duplicate): trace ends at the idempotency gate", async () => {
    await post({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "t3", action: "BUY" });
    const res = await post({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "t3", action: "BUY" });
    const traceId = res.headers.get("x-trace-id")!;
    tracer.flush();
    const ev = events(db, traceId);
    expect(ev.map((e) => e.stage)).toEqual([
      "webhook.received",
      "webhook.parsed",
      "secret.checked",
      "inbox.committed",
      "webhook.response",
      "webhook.total",
    ]);
    expect(attrs(ev[3])).toMatchObject({ duplicate: true });
    expect(attrs(ev[4])).toMatchObject({ decision: "SKIP", reason: "duplicate" });
  });

  it("invalid JSON still gets a trace (received → parsed{error} → response 400)", async () => {
    const res = await fetch(
      new Request("http://localhost/webhook", { method: "POST", body: "{not json" }),
    );
    expect(res.status).toBe(400);
    const traceId = res.headers.get("x-trace-id")!;
    tracer.flush();
    const ev = events(db, traceId);
    expect(ev.map((e) => e.stage)).toEqual(["webhook.received", "webhook.parsed", "webhook.response", "webhook.total"]);
    expect(attrs(ev[1])).toMatchObject({ error: "invalid_json" });
    expect(attrs(ev[2])).toMatchObject({ status: 400, decision: "ERROR", reason: "invalid_json" });
  });

  it("firedAt is metadata only: a malformed firedAt is ignored (no 400, no tv.delivery, still PLACE)", async () => {
    const res = await post({
      secret: SECRET,
      symbol: "RELIANCE",
      price: 2500,
      barTime: "t4",
      action: "BUY",
      firedAt: "not-a-time",
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { decision: string }).decision).toBe("PLACE");
    tracer.flush();
    const ev = events(db, res.headers.get("x-trace-id")!);
    expect(ev.some((e) => e.stage === "tv.delivery")).toBe(false);
    // Junk is not echoed into the trace (unauthenticated input) — only flagged.
    expect(attrs(ev.find((e) => e.stage === "webhook.parsed"))).toMatchObject({ firedAt: null, firedAtInvalid: true });
  });

  it("firedAt validation: ≤ 40 chars, ISO or 13-digit epoch ms; |Δ| > 1 h drops tv.delivery", async () => {
    let n = 0;
    async function stagesFor(firedAt: unknown): Promise<{ stages: string[]; parsed: Record<string, unknown> }> {
      n += 1;
      const res = await post({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: `fv${n}`, action: "BUY", firedAt });
      tracer.flush();
      const ev = events(db, res.headers.get("x-trace-id")!);
      return { stages: ev.map((e) => e.stage), parsed: attrs(ev.find((e) => e.stage === "webhook.parsed")) };
    }
    const epochMs = Date.now() - 2_000;
    const a = await stagesFor(epochMs); // 13-digit number
    expect(a.stages).toContain("tv.delivery");
    expect(a.parsed.firedAt).toBe(String(epochMs));
    const b = await stagesFor(String(epochMs)); // 13-digit string
    expect(b.stages).toContain("tv.delivery");
    const c = await stagesFor(Math.floor(epochMs / 1000)); // 10-digit seconds → invalid
    expect(c.stages).not.toContain("tv.delivery");
    expect(c.parsed.firedAtInvalid).toBe(true);
    const d = await stagesFor(new Date().toISOString() + "x".repeat(20)); // > 40 chars
    expect(d.stages).not.toContain("tv.delivery");
    expect(d.parsed).toMatchObject({ firedAt: null, firedAtInvalid: true });
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const e = await stagesFor(twoHoursAgo); // valid but implausible delivery lag
    expect(e.stages).not.toContain("tv.delivery");
    expect(e.parsed.firedAt).toBe(twoHoursAgo);
    const f = await stagesFor(new Date(Date.now() + 2 * 3_600_000).toISOString()); // far future
    expect(f.stages).not.toContain("tv.delivery");
  });

  it("unauthenticated string fields are clipped in trace attrs (symbol / barTime ≤ 64 chars)", async () => {
    const res = await post({ secret: "nope", symbol: "S".repeat(5_000), price: 1, barTime: "B".repeat(5_000), action: "BUY" });
    tracer.flush();
    const parsed = attrs(events(db, res.headers.get("x-trace-id")!).find((e) => e.stage === "webhook.parsed"));
    expect((parsed.symbol as string).length).toBeLessThanOrEqual(64);
    expect((parsed.barTime as string).length).toBeLessThanOrEqual(64);
  });

  it("order update carrying exchange time + socket receipt time → order.update at receipt, order.exchange_lag", async () => {
    const res = await post({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "t5", action: "BUY" });
    const { entryOrderId } = (await res.json()) as { entryOrderId: string };
    const traceId = res.headers.get("x-trace-id")!;
    const exchangeTimeMs = Date.now() - 2_000;
    const receivedAtUs = Date.now() * 1000 - 500;
    await broker.emitOrderUpdate({
      orderId: entryOrderId,
      status: "FILLED",
      avgPrice: 2501,
      exchangeTimeMs,
      receivedAtUs,
    });
    tracer.flush();
    const ev = events(db, traceId);
    const upd = ev.find((e) => e.stage === "order.update")!;
    expect(upd.ts_us).toBe(receivedAtUs);
    expect(attrs(upd)).toMatchObject({ exchangeTimeMs });
    const lag = ev.find((e) => e.stage === "order.exchange_lag")!;
    expect(lag.dur_us).toBe(receivedAtUs - exchangeTimeMs * 1000);
  });

  it("flatten path (SL placement fails) is traced: protect.sl.error → flatten → position.closed", async () => {
    const res = await post({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "t6", action: "BUY" });
    const { entryOrderId } = (await res.json()) as { entryOrderId: string };
    const traceId = res.headers.get("x-trace-id")!;
    broker.failNextStopLoss(new Error("rms reject"));
    await broker.markFilled(entryOrderId, 2501);
    tracer.flush();
    const stages = events(db, traceId).map((e) => e.stage);
    const tail = stages.slice(stages.indexOf("order.update"));
    expect(tail).toEqual([
      "order.update",
      "order.intent",
      "protect.sl.sent",
      "protect.sl.error",
      "order.intent",
      "flatten.sent",
      "flatten.ack",
      "position.closed",
    ]);
    const closed = events(db, traceId).find((e) => e.stage === "position.closed")!;
    expect(attrs(closed)).toMatchObject({ exitReason: "protect_failed" });
    const slErr = events(db, traceId).find((e) => e.stage === "protect.sl.error")!;
    expect(attrs(slErr)).toMatchObject({ message: "rms reject" });
  });

  it("an update for an untracked order records nothing and does not throw", async () => {
    await broker.emitOrderUpdate({ orderId: "nobody", status: "FILLED", avgPrice: 1 });
    tracer.flush();
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM trace_events").get()!.n).toBe(0);
  });

  it("a tracing failure on protect.sl.ack / protect.target.ack can never flatten the position", async () => {
    class ThrowOnAck extends TraceRecorder {
      override record(...args: Parameters<TraceRecorder["record"]>): void {
        if (args[1] === "protect.sl.ack" || args[1] === "protect.target.ack") throw new Error("sink exploded");
        super.record(...args);
      }
    }
    const throwing = new ThrowOnAck({ db, flushIntervalMs: 0 });
    await app.worker.stop(1000); // one worker per DB: retire beforeEach's before this test's app takes over
    // A FRESH broker: the shared one already has beforeEach's (non-throwing) app subscribed.
    const broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500);
    const app2 = createApp({
      broker,
      db,
      now: () => NOW,
      auth: { password: "pw", sessionSecret: "s" },
      tracer: throwing,
    });
    const res = await settledFetch(app2, db)(
      new Request("http://localhost/webhook", {
        method: "POST",
        body: JSON.stringify({ secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "ack1", action: "BUY" }),
      }),
    );
    const { entryOrderId } = (await res.json()) as { entryOrderId: string };
    await broker.markFilled(entryOrderId, 2501);
    const pos = db
      .query<{ status: string; exit_reason: string | null }, [string]>(
        "SELECT status, exit_reason FROM positions WHERE entry_order_id = ?",
      )
      .get(entryOrderId)!;
    expect(pos).toEqual({ status: "open", exit_reason: null });
    expect(broker.getOrders().some((o) => o.type === "MARKET_SELL")).toBe(false);
  });

  it("SHORT: SELL entry → BUY stop + BUY target, stop fill → closed; side/positionSide on every mark", async () => {
    symbolsRepo.upsert(db, {
      symbol: "TCS",
      enabled: true,
      product: "MIS",
      qty: 5,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 0,
      bandUpperPct: 50,
      allowLong: true,
      allowShort: true,
    });
    broker.setLtp("TCS", 4000);
    const res = await post({ secret: SECRET, symbol: "TCS", price: 4000, barTime: "s1", action: "SELL" });
    const body = (await res.json()) as { decision: string; entryOrderId: string };
    expect(body.decision).toBe("PLACE");
    const traceId = res.headers.get("x-trace-id")!;
    await broker.markFilled(body.entryOrderId, 3999);
    const pos = db
      .query<{ sl_order_id: string; side: string; trace_id: string }, []>(
        "SELECT sl_order_id, side, trace_id FROM positions WHERE symbol = 'TCS'",
      )
      .get()!;
    expect(pos).toMatchObject({ side: "SHORT", trace_id: traceId });
    await broker.markFilled(pos.sl_order_id, 4040); // stop above the fill
    tracer.flush();

    const ev = events(db, traceId);
    const by = (s: string) => attrs(ev.find((e) => e.stage === s));
    expect(ev.map((e) => e.stage)).toEqual([
      "webhook.received",
      "webhook.parsed",
      "secret.checked",
      "inbox.committed",
      "webhook.response",
      "webhook.total",
      "inbox.picked",
      "session.gate",
      "engine.inputs",
      "ltp.tick_age",
      "decide.start",
      "decide.end",
      "order.intent",
      "broker.sent",
      "broker.ack",
      "position.pending",
      "inbox.done",
      "order.update",
      "order.intent",
      "protect.sl.sent",
      "protect.sl.ack",
      "order.intent",
      "protect.target.sent",
      "protect.target.ack",
      "position.opened",
      "order.update",
      "oco.cancel.sent",
      "oco.cancel.ack",
      "position.closed",
    ]);
    expect(by("webhook.parsed")).toMatchObject({ action: "SELL", side: "SHORT" });
    expect(by("broker.sent")).toMatchObject({ purpose: "entry", side: "SELL", positionSide: "SHORT", mode: "live" });
    expect(by("broker.ack")).toMatchObject({ purpose: "entry", orderId: body.entryOrderId, side: "SELL" });
    expect(by("position.pending")).toMatchObject({ side: "SHORT" });
    const sl = by("protect.sl.sent");
    expect(sl).toMatchObject({ purpose: "stop", side: "BUY", positionSide: "SHORT", mode: "live" });
    expect(sl.trigger as number).toBeGreaterThan(3999); // a short's stop sits ABOVE the fill
    const tgt = by("protect.target.sent");
    expect(tgt).toMatchObject({ purpose: "target", side: "BUY", positionSide: "SHORT" });
    expect(tgt.limit as number).toBeLessThan(3999); // target BELOW the fill
    expect(by("position.opened")).toMatchObject({ side: "SHORT", mode: "live", entryPrice: 3999 });
    const updates = ev.filter((e) => e.stage === "order.update").map(attrs);
    expect(updates[1]).toMatchObject({ leg: "sl", positionSide: "SHORT" });
    expect(by("position.closed")).toMatchObject({ side: "SHORT", exitReason: "stop_loss", pnl: (3999 - 4040) * 5 });
  });
});
