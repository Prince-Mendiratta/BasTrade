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
    const rec = new RawRecorder({ root, flushIntervalMs: 0, secrets: () => [WEBHOOK_SECRET], webhookSecret: () => WEBHOOK_SECRET });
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
    expect(line!.recv_ts_us as number).toBeGreaterThanOrEqual(before);
    expect(readFileSync(todayFile("webhooks"), "utf8")).not.toContain(WEBHOOK_SECRET);
  });

  // T0b review R3 — bodies that fail the secret check are never stored (spam cannot fill the disk).
  it("a plain-text (invalid_json) body is recorded as metadata only: no body, a sha256, the reason", async () => {
    const { app } = seededApp();
    const rec = new RawRecorder({ root, flushIntervalMs: 0, secrets: () => [WEBHOOK_SECRET], webhookSecret: () => WEBHOOK_SECRET });
    const wrapped = wrapWithWebhookRecorder(app, rec);
    const body = `KK BUY SBIN 800 ${WEBHOOK_SECRET}`;
    const res = await wrapped.fetch(new Request("http://localhost/webhook", { method: "POST", body }));
    expect(res.status).toBe(400);
    await rec.flush();
    const [line] = readLines(todayFile("webhooks"));
    expect(line!.body).toBeUndefined();
    expect(line!.body_omitted).toBe("invalid_json");
    expect(line!.body_sha256).toBe(new Bun.CryptoHasher("sha256").update(body).digest("hex"));
    expect(line!.bytes).toBe(body.length);
    expect(line!.status).toBe(400);
    expect(rec.stats().webhookBodiesOmitted).toBe(1);
  });

  it("a JSON body with a wrong or missing secret is recorded as metadata only (bad_secret)", async () => {
    const { app } = seededApp();
    const rec = new RawRecorder({ root, flushIntervalMs: 0, webhookSecret: () => WEBHOOK_SECRET });
    const wrapped = wrapWithWebhookRecorder(app, rec);
    await wrapped.fetch(new Request("http://localhost/webhook", { method: "POST", body: '{"secret":"guess-guess","symbol":"SBIN","action":"BUY","barTime":"b9","price":1}' }));
    await wrapped.fetch(new Request("http://localhost/webhook", { method: "POST", body: '{"symbol":"SBIN"}' }));
    await rec.flush();
    const lines = readLines(todayFile("webhooks"));
    expect(lines.map((l) => l.body_omitted)).toEqual(["bad_secret", "bad_secret"]);
    expect(lines.every((l) => l.body === undefined)).toBe(true);
    expect(readFileSync(todayFile("webhooks"), "utf8")).not.toContain("guess-guess");
  });

  it("with no webhook secret configured, no body is ever stored", async () => {
    const { app } = seededApp();
    const rec = new RawRecorder({ root, flushIntervalMs: 0 });
    const wrapped = wrapWithWebhookRecorder(app, rec);
    await wrapped.fetch(new Request("http://localhost/webhook", { method: "POST", body: `{"secret":"${WEBHOOK_SECRET}","symbol":"SBIN"}` }));
    await rec.flush();
    expect(readLines(todayFile("webhooks"))[0]!.body_omitted).toBe("bad_secret");
  });

  it("oversized bodies are metadata only (too_large); non-webhook routes are left alone", async () => {
    const { app } = seededApp();
    const rec = new RawRecorder({ root, flushIntervalMs: 0, maxBodyBytes: 32, webhookSecret: () => WEBHOOK_SECRET });
    const wrapped = wrapWithWebhookRecorder(app, rec);
    await wrapped.fetch(new Request("http://localhost/webhook", { method: "POST", body: "x".repeat(100) }));
    await wrapped.fetch(new Request("http://localhost/api/status"));
    await rec.flush();
    const lines = readLines(todayFile("webhooks"));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.body_omitted).toBe("too_large");
    expect(lines[0]!.body).toBeUndefined();
    expect(lines[0]!.bytes).toBe(100);
  });

  it("a non-2xx response is metadata only even with a valid secret (non_2xx)", async () => {
    const { app } = seededApp();
    const rec = new RawRecorder({ root, flushIntervalMs: 0, webhookSecret: () => WEBHOOK_SECRET });
    const wrapped = wrapWithWebhookRecorder(app, rec);
    const res = await wrapped.fetch(
      new Request("http://localhost/webhook", { method: "POST", body: `{"secret":"${WEBHOOK_SECRET}","symbol":"SBIN","strategyId":"bad id!"}` }),
    );
    expect(res.status).toBe(400);
    await rec.flush();
    const [line] = readLines(todayFile("webhooks"));
    expect(line!.body_omitted).toBe("non_2xx");
    expect(line!.body).toBeUndefined();
  });

  it("the webhook buffer is small (default 2 000) so a burst cannot pile up in memory", () => {
    const rec = new RawRecorder({ root, flushIntervalMs: 0, maxBuffer: 50_000 });
    for (let i = 0; i < 2_100; i += 1) rec.recordWebhook({ recvTsUs: nowUs(), body: "{}", status: 200 });
    expect(rec.stats().webhooks.buffered).toBe(2_000);
    expect(rec.stats().webhooks.dropped).toBe(100);
    for (let i = 0; i < 2_100; i += 1) rec.recordOrderUpdate("{}", nowUs());
    expect(rec.stats().orderUpdates.buffered).toBe(2_100); // order updates keep the larger cap
  });

  it("the daily cap counts BYTES, not UTF-16 characters (N3)", async () => {
    const rec = new RawRecorder({ root, flushIntervalMs: 0, maxWebhookBytesPerDay: 2000, webhookSecret: () => WEBHOOK_SECRET });
    const t = nowUs();
    // "₹" is 3 bytes in UTF-8 but 1 UTF-16 unit: a length-based cap would overshoot ~2×.
    for (let i = 0; i < 40; i += 1) rec.recordWebhook({ recvTsUs: t, body: `{"secret":"${WEBHOOK_SECRET}","note":"${"₹".repeat(20)}"}`, status: 200 });
    await rec.flush();
    expect(Buffer.byteLength(readFileSync(todayFile("webhooks")))).toBeLessThanOrEqual(2000);
    expect(rec.stats().webhookCapDropped).toBeGreaterThan(0);
  });

  it("caps webhook bytes per IST day: beyond the cap lines are dropped and counted", async () => {
    const rec = new RawRecorder({ root, flushIntervalMs: 0, maxWebhookBytesPerDay: 1000, webhookSecret: () => WEBHOOK_SECRET });
    const t = nowUs();
    for (let i = 0; i < 50; i += 1) rec.recordWebhook({ recvTsUs: t, body: `{"secret":"${WEBHOOK_SECRET}","n":${i}}`, status: 200, traceId: "t" });
    await rec.flush();
    const text = readFileSync(todayFile("webhooks"), "utf8");
    expect(text.length).toBeLessThanOrEqual(1000);
    const st = rec.stats();
    expect(st.webhookCapDropped).toBeGreaterThan(0);
    expect(st.webhooks.written + st.webhookCapDropped).toBe(50);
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

  it("wireApp wraps /webhook with the recorder and validates/redacts with the DB's webhook secret", async () => {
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
    await wired.app.fetch(
      new Request("http://localhost/webhook", { method: "POST", body: `{"secret":"${WEBHOOK_SECRET}","symbol":"SBIN","note":"${WEBHOOK_SECRET}"}` }),
    );
    await rec.flush();
    const [line] = readLines(todayFile("webhooks"));
    expect(line!.body).toBe('{"secret":"***","symbol":"SBIN","note":"***"}');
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
