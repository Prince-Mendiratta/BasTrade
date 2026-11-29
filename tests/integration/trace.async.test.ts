// v2 Batch A — asynchronous trace stages outside the webhook:
//   • LtpFeed: tick age at decision time (getTickAgeUs) and sampled tick receive-vs-exchange
//     lag recorded on the fixed `sys:feed` trace;
//   • reconciler repairs land on the position's own trace (and the repair audit row carries
//     the trace id).
//
// HERMETIC: local mock WebSocket server, MockBroker, :memory: sqlite.

import { describe, it, expect, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { LtpFeed } from "../../src/broker/feed.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { openDb } from "../../src/store/db.ts";
import { positionsRepo, dayStateRepo, auditRepo } from "../../src/store/repositories.ts";
import { reconcile } from "../../src/execution/reconciler.ts";
import { TraceRecorder, SYSTEM_TRACE, type TraceEventRow } from "../../src/observability/trace.ts";

function ltpFrame(token: string, ltpPaise: number, exchangeTsMs: number): Buffer {
  const buf = Buffer.alloc(47);
  buf.writeInt8(1, 0);
  buf.writeInt8(1, 1);
  buf.write(token, 2, "ascii");
  buf.writeBigInt64LE(1n, 27);
  buf.writeBigInt64LE(BigInt(exchangeTsMs), 35);
  buf.writeInt32LE(ltpPaise, 43);
  return buf;
}

describe("LtpFeed tracing", () => {
  let wss: WebSocketServer | null = null;
  let feed: LtpFeed | null = null;
  let db: Database | null = null;
  afterEach(async () => {
    feed?.close();
    await new Promise<void>((r) => {
      if (!wss) return r();
      wss.close(() => r());
      setTimeout(r, 200);
    });
    db?.close();
  });

  it("exposes tick age and samples tick lag onto sys:feed (every Nth tick)", async () => {
    db = openDb(":memory:");
    const tracer = new TraceRecorder({ db, flushIntervalMs: 0 });
    wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((r) => wss!.on("listening", () => r()));
    const addr = wss.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const sockets: WsSocket[] = [];
    wss.on("connection", (s) => sockets.push(s));

    feed = new LtpFeed({
      url: `ws://127.0.0.1:${port}`,
      jwtToken: "j",
      apiKey: "k",
      clientCode: "c",
      feedToken: "f",
      subscriptions: [{ symbol: "RELIANCE", token: "2885" }],
      tracer,
      tickSampleEvery: 2,
    });
    expect(feed.getTickAgeUs("RELIANCE")).toBeUndefined();
    await feed.connect();
    await new Promise((r) => setTimeout(r, 20));
    const exch = Date.now() - 50;
    for (let i = 0; i < 4; i += 1) for (const s of sockets) s.send(ltpFrame("2885", 250_000, exch));
    await new Promise((r) => setTimeout(r, 50));

    expect(feed.getLtp("RELIANCE")).toBe(2500);
    const age = feed.getTickAgeUs("RELIANCE")!;
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(5_000_000);

    tracer.flush();
    const rows = db
      .query<TraceEventRow, [string]>("SELECT * FROM trace_events WHERE trace_id = ? ORDER BY seq")
      .all(SYSTEM_TRACE.feed);
    expect(rows.length).toBe(2); // 4 ticks, sampled every 2nd
    expect(rows.every((r) => r.stage === "feed.tick_lag")).toBe(true);
    expect(rows[0]!.dur_us!).toBeGreaterThanOrEqual(40_000); // ≥ ~50 ms behind the exchange stamp
    expect(JSON.parse(rows[0]!.attrs!)).toMatchObject({ symbol: "RELIANCE", exchangeTsMs: exch });
  });
});

describe("reconciler tracing", () => {
  let db: Database;
  afterEach(() => db.close());

  it("a repair is marked on the position's trace and its audit row carries the trace id", async () => {
    db = openDb(":memory:");
    db.query(
      `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss, total_capital, trading_start, trading_end, webhook_secret)
       VALUES (1, 1, 5, 0, 1000000, '09:15', '15:15', 's')`,
    ).run();
    dayStateRepo.ensureToday(db, "2026-05-23");
    const tracer = new TraceRecorder({ db, flushIntervalMs: 0 });
    const traceId = "01JTESTTRACE0000000000000A";
    const id = positionsRepo.insertPending(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryOrderId: "gone-1",
      slPct: 1,
      targetPct: 2,
      mode: "live",
      traceId,
    });
    await reconcile({
      broker: new MockBroker(),
      db,
      now: () => new Date("2026-05-23T04:30:00.000Z"),
      tracer,
    });
    tracer.flush();
    const rows = db
      .query<TraceEventRow, [string]>("SELECT * FROM trace_events WHERE trace_id = ?")
      .all(traceId);
    expect(rows.map((r) => r.stage)).toEqual(["reconcile.repair"]);
    expect(JSON.parse(rows[0]!.attrs!)).toMatchObject({
      positionId: id,
      kind: "pending_gone_from_broker",
      exitReason: "manual",
    });
    const audit = auditRepo.getAll(db).find((a) => a.decision === "RECONCILE")!;
    expect(audit.trace_id).toBe(traceId);
  });
});
