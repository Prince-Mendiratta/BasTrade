// T0b — the redacted raw recorder: webhook bodies (+ arrival time, status, trace id) and raw
// order-update WebSocket messages, written to daily NDJSON files off the hot path.
//
// HERMETIC: createApp + MockBroker for the webhook path; wireApp against an in-process `ws`
// order-update server for the push path. Temp recordings dir.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { wireApp } from "../../src/bootstrap.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { angelSessionRepo, dayStateRepo, settingsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { RawRecorder, wrapWithWebhookRecorder } from "../../src/observability/rawRecorder.ts";
import { Metrics, getMetrics, setMetrics } from "../../src/observability/metrics.ts";
import { Logger, getLogger, setLogger } from "../../src/observability/logger.ts";
import { istDateOfUs } from "../../src/observability/ndjsonWriter.ts";
import { nowUs } from "../../src/observability/trace.ts";

const WEBHOOK_SECRET = "tv-shared-secret-long-1";
const JWT = "jwt-secret-very-long-token-XYZ";
const FEED = "feed-secret-also-very-long-ABC";
const API_KEY = "api-key-long-0001";
const CLIENT = "A9876543";

let root: string;
let prevLogger: Logger;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bt-raw-"));
  prevLogger = getLogger();
  setLogger(new Logger({ sink: { write: () => {} } }));
});
afterEach(() => {
  setLogger(prevLogger);
  rmSync(root, { recursive: true, force: true });
});

function todayFile(name: string): string {
  return join(root, istDateOfUs(nowUs()), `${name}.ndjson`);
}

function readLines(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function seededApp() {
  const db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  settingsRepo.update(db, { webhookSecret: WEBHOOK_SECRET, killSwitch: true, totalCapital: 1e7 });
  symbolsRepo.upsert(db, { symbol: "SBIN", enabled: true, product: "MIS", qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });
  dayStateRepo.ensureToday(db, "2026-05-23");
  dayStateRepo.update(db, "2026-05-23", { capitalConfirmed: true });
  angelSessionRepo.set(db, { jwtToken: JWT, feedToken: FEED, generatedAt: "2026-05-23T03:00:00Z" });
  const broker = new MockBroker();
  broker.setLtp("SBIN", 800);
  const app = createApp({ broker, db, now: () => new Date("2026-05-23T04:30:00.000Z"), auth: { password: "pw", sessionSecret: "s" } });
  return { db, app };
}

describe("webhook body recorder", () => {
  it("records the raw body (secret redacted), arrival µs, status and trace id after the response", async () => {
    const { app } = seededApp();
    const rec = new RawRecorder({ root, flushIntervalMs: 0, secrets: () => [WEBHOOK_SECRET] });
    const wrapped = wrapWithWebhookRecorder(app, rec);
    const body = `{"secret":"${WEBHOOK_SECRET}","symbol":"SBIN","price":800,"barTime":"b1","action":"BUY"}`;
    const before = nowUs();
    const res = await wrapped.fetch(new Request("http://localhost/webhook", { method: "POST", body }));
    expect(res.status).toBe(200);
    const traceId = res.headers.get("x-trace-id");
    expect(traceId).toBeTruthy();
    // The response does not wait for the recorder: nothing is on disk until a flush.
    expect(existsSync(todayFile("webhooks"))).toBe(false);
    await rec.flush();
    const [line] = readLines(todayFile("webhooks"));
    expect(line!.body).toBe('{"secret":"***","symbol":"SBIN","price":800,"barTime":"b1","action":"BUY"}');
    expect(line!.status).toBe(200);
    expect(line!.trace_id).toBe(traceId);
    expect(line!.path).toBe("/webhook");
    expect(line!.truncated).toBe(false);
    expect(line!.recv_ts_us as number).toBeGreaterThanOrEqual(before);
    expect(readFileSync(todayFile("webhooks"), "utf8")).not.toContain(WEBHOOK_SECRET);
  });

  it("records a plain-text body verbatim (minus secret values) even though the webhook rejects it", async () => {
    const { app } = seededApp();
    const rec = new RawRecorder({ root, flushIntervalMs: 0, secrets: () => [WEBHOOK_SECRET] });
    const wrapped = wrapWithWebhookRecorder(app, rec);
    const res = await wrapped.fetch(
      new Request("http://localhost/webhook", { method: "POST", body: `KK BUY SBIN 800 ${WEBHOOK_SECRET}` }),
    );
    expect(res.status).toBe(400);
    await rec.flush();
    const [line] = readLines(todayFile("webhooks"));
    expect(line!.body).toBe("KK BUY SBIN 800 ***");
    expect(line!.status).toBe(400);
  });

  it("truncates oversized bodies and leaves non-webhook routes alone", async () => {
    const { app } = seededApp();
    const rec = new RawRecorder({ root, flushIntervalMs: 0, maxBodyBytes: 32, secrets: () => [] });
    const wrapped = wrapWithWebhookRecorder(app, rec);
    await wrapped.fetch(new Request("http://localhost/webhook", { method: "POST", body: "x".repeat(100) }));
    await wrapped.fetch(new Request("http://localhost/api/status"));
    await rec.flush();
    const lines = readLines(todayFile("webhooks"));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.truncated).toBe(true);
    expect((lines[0]!.body as string).length).toBe(32);
    expect(lines[0]!.bytes).toBe(100);
  });
});

describe("order-update recorder (wired through wireApp)", () => {
  let wss: WebSocketServer;
  let sockets: WsSocket[];
  let url: string;

  beforeEach(async () => {
    sockets = [];
    wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((r) => wss.on("listening", () => r()));
    const addr = wss.address();
    url = `ws://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    wss.on("connection", (s) => sockets.push(s));
  });
  afterEach(async () => {
    for (const s of sockets) s.terminate();
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
      setTimeout(resolve, 200);
    });
  });

  it("persists every raw message with tokens, api key and client code redacted; the trading path is unchanged", async () => {
    const rec = new RawRecorder({ root, flushIntervalMs: 0 });
    const wired = wireApp({
      dbPath: ":memory:",
      auth: { password: "pw", sessionSecret: "s" },
      angel: { apiKey: API_KEY, clientCode: CLIENT, mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9" },
      resolver: buildResolver([]),
      orderUpdates: { url },
      trace: { flushIntervalMs: 0 },
      rawRecorder: rec,
    });
    angelSessionRepo.set(wired.db, { jwtToken: JWT, feedToken: FEED, generatedAt: new Date().toISOString() });
    const seen: string[] = [];
    wired.live.onOrderUpdate((u) => {
      seen.push(`${u.orderId}:${u.status}`);
    });
    await wired.startOrderUpdates();
    await new Promise<void>((r) => {
      const t = setInterval(() => {
        if (sockets.length > 0) {
          clearInterval(t);
          r();
        }
      }, 5);
    });
    const msg = JSON.stringify({
      "user-id": CLIENT,
      orderid: "111",
      orderstatus: "complete",
      averageprice: 812.5,
      note: `leaked ${JWT} ${FEED} ${API_KEY}`,
    });
    sockets[0]!.send(msg);
    sockets[0]!.send("not json keepalive");
    await new Promise<void>((r) => {
      const t = setInterval(() => {
        if (rec.stats().orderUpdates.buffered >= 2) {
          clearInterval(t);
          r();
        }
      }, 5);
    });
    expect(seen).toEqual(["111:FILLED"]); // the order manager seam still sees the update
    await rec.flush();
    const text = readFileSync(todayFile("order-updates"), "utf8");
    for (const s of [JWT, FEED, API_KEY, CLIENT]) expect(text).not.toContain(s);
    const lines = readLines(todayFile("order-updates"));
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!.raw as string)).toMatchObject({ "user-id": "***", orderid: "111", orderstatus: "complete" });
    expect(lines[1]!.raw).toBe("not json keepalive");
    expect(typeof lines[0]!.recv_ts_us).toBe("number");
    wired.shutdownOrderUpdates();
    wired.tracer.stop();
  });

  it("wireApp wraps /webhook with the recorder and redacts the DB's webhook secret value", async () => {
    const rec = new RawRecorder({ root, flushIntervalMs: 0 });
    const wired = wireApp({
      dbPath: ":memory:",
      auth: { password: "pw", sessionSecret: "s" },
      angel: { apiKey: API_KEY, clientCode: CLIENT, mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9" },
      resolver: buildResolver([]),
      trace: { flushIntervalMs: 0 },
      rawRecorder: rec,
    });
    settingsRepo.update(wired.db, { webhookSecret: WEBHOOK_SECRET });
    await wired.app.fetch(new Request("http://localhost/webhook", { method: "POST", body: `plain ${WEBHOOK_SECRET}` }));
    await rec.flush();
    expect(readFileSync(todayFile("webhooks"), "utf8")).toContain("plain ***");
    wired.tracer.stop();
  });
});

describe("recorder stats in the metrics snapshot", () => {
  it("registered recorder stats appear under `recorders`", () => {
    const prev = getMetrics();
    const m = new Metrics();
    setMetrics(m);
    try {
      expect(m.snapshot().recorders).toBeUndefined();
      const rec = new RawRecorder({ root, flushIntervalMs: 0 });
      m.registerRecorder("raw", () => rec.stats());
      const snap = m.snapshot();
      expect(snap.recorders?.raw).toMatchObject({ webhooks: { buffered: 0, dropped: 0 }, orderUpdates: { buffered: 0 } });
    } finally {
      setMetrics(prev);
    }
  });
});
