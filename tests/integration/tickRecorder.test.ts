// T0b — TickRecorder against an in-process mock SmartAPI WebSocket 2.0 server.
//
// HERMETIC: `ws` WebSocketServer on an ephemeral port, injected clock, temp recordings dir.
// Proves: it starts nothing without a (today's) session or outside the window; it opens its
// OWN connection with header auth; it subscribes equity + spot index on type 1 and futures on
// type 2; ticks are recorded keyed by exchangeType:token (NSE and NFO tokens never collide);
// per-stream stats; jittered reconnect + re-subscribe; and it disconnects when the window shuts.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TickRecorder, parseRecordingWindow, type RecorderStream, type TickRecord } from "../../src/observability/tickRecorder.ts";
import { DailyNdjsonWriter, istDateOfUs } from "../../src/observability/ndjsonWriter.ts";
import { nowUs } from "../../src/observability/trace.ts";
import type { AngelSession } from "../../src/store/repositories.ts";

interface Mock {
  wss: WebSocketServer;
  url: string;
  connections: number;
  headers: Record<string, string | string[] | undefined>[];
  subscribes: unknown[];
  sockets: WsSocket[];
  send(buf: Buffer): void;
  dropAll(): void;
  close(): Promise<void>;
}

async function startMock(): Promise<Mock> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss.on("listening", () => r()));
  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const m: Mock = {
    wss,
    url: `ws://127.0.0.1:${port}`,
    connections: 0,
    headers: [],
    subscribes: [],
    sockets: [],
    send(buf) {
      for (const s of m.sockets) if (s.readyState === s.OPEN) s.send(buf);
    },
    dropAll() {
      for (const s of m.sockets) s.terminate();
      m.sockets = [];
    },
    close() {
      for (const s of m.sockets) {
        try {
          s.terminate();
        } catch {
          /* gone */
        }
      }
      return new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
          if (!done) {
            done = true;
            resolve();
          }
        };
        wss.close(() => finish());
        setTimeout(finish, 200);
      });
    },
  };
  wss.on("connection", (s, req) => {
    m.connections += 1;
    m.headers.push(req.headers);
    m.sockets.push(s);
    s.on("message", (data, isBinary) => {
      if (isBinary) return;
      const text = data.toString();
      if (text === "ping") return;
      try {
        m.subscribes.push(JSON.parse(text));
      } catch {
        /* ignore */
      }
    });
  });
  return m;
}

function snapFrame(ex: number, token: string, ltpPaise: number, oi = 0): Buffer {
  const buf = Buffer.alloc(379);
  buf.writeInt8(3, 0);
  buf.writeInt8(ex, 1);
  buf.write(token, 2, "ascii");
  buf.writeBigInt64LE(1n, 27);
  buf.writeBigInt64LE(1_764_400_000_000n, 35);
  buf.writeBigInt64LE(BigInt(ltpPaise), 43);
  buf.writeBigInt64LE(65n, 51);
  buf.writeBigInt64LE(BigInt(ltpPaise), 59);
  buf.writeBigInt64LE(1000n, 67);
  buf.writeBigInt64LE(BigInt(oi), 131);
  return buf;
}

function ltpFrame(ex: number, token: string, ltpPaise: number): Buffer {
  const buf = Buffer.alloc(51);
  buf.writeInt8(1, 0);
  buf.writeInt8(ex, 1);
  buf.write(token, 2, "ascii");
  buf.writeBigInt64LE(1n, 27);
  buf.writeBigInt64LE(1_764_400_000_000n, 35);
  buf.writeBigInt64LE(BigInt(ltpPaise), 43);
  return buf;
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor timed out");
    await Bun.sleep(10);
  }
}

const STREAMS: RecorderStream[] = [
  { exchangeType: 1, token: "3045", mode: 3, label: "SBIN" },
  { exchangeType: 1, token: "99926000", mode: 1, label: "NIFTY 50" },
  { exchangeType: 2, token: "58875", mode: 3, label: "NIFTY29DEC26FUT" },
  { exchangeType: 2, token: "3045", mode: 3, label: "collides-with-SBIN" },
];

let mock: Mock;
let root: string;
let nowDate: Date;
let session: AngelSession | undefined;
let recorder: TickRecorder | null;
let writer: DailyNdjsonWriter<TickRecord>;

beforeEach(async () => {
  mock = await startMock();
  root = mkdtempSync(join(tmpdir(), "bt-ticks-"));
  nowDate = new Date("2026-11-30T10:00:00+05:30"); // Monday, in window
  session = { jwtToken: "jwt-AAAA-1111", feedToken: "feed-BBBB-2222", generatedAt: "2026-11-30T03:00:00.000Z" };
  writer = new DailyNdjsonWriter<TickRecord>({ root, name: "ticks", tsUsOf: (r) => r.recv_ts_us, flushIntervalMs: 0 });
  recorder = null;
});

afterEach(async () => {
  await recorder?.stop();
  await mock.close();
  rmSync(root, { recursive: true, force: true });
});

function make(overrides: Partial<ConstructorParameters<typeof TickRecorder>[0]> = {}): TickRecorder {
  recorder = new TickRecorder({
    getSession: () => session,
    apiKey: "api-key-123",
    clientCode: "A1234567",
    url: mock.url,
    streams: () => STREAMS,
    writer,
    window: parseRecordingWindow("09:00-15:45"),
    now: () => nowDate,
    checkIntervalMs: 0,
    reconnectBaseMs: 20,
    reconnectMaxMs: 40,
    ...overrides,
  });
  return recorder;
}

describe("TickRecorder", () => {
  it("starts nothing when there is no session", async () => {
    session = undefined;
    const r = make();
    r.start();
    await Bun.sleep(80);
    expect(mock.connections).toBe(0);
    expect(r.stats().state).toBe("idle");
    expect(r.stats().idleReason).toBe("no_session");
  });

  it("starts nothing with yesterday's session", async () => {
    session = { ...session!, generatedAt: "2026-11-29T03:00:00.000Z" };
    const r = make();
    r.start();
    await Bun.sleep(80);
    expect(mock.connections).toBe(0);
    expect(r.stats().idleReason).toBe("stale_session");
  });

  it("starts nothing outside market hours", async () => {
    nowDate = new Date("2026-11-30T16:30:00+05:30");
    const r = make();
    r.start();
    await Bun.sleep(80);
    expect(mock.connections).toBe(0);
    expect(r.stats().idleReason).toBe("outside_window");
  });

  it("connects with header auth and subscribes type 1 (equity + spot) and type 2 (futures)", async () => {
    const r = make();
    r.start();
    await waitFor(() => mock.subscribes.length >= 2);
    const h = mock.headers[0]!;
    expect(h["authorization"]).toBe("jwt-AAAA-1111");
    expect(h["x-api-key"]).toBe("api-key-123");
    expect(h["x-client-code"]).toBe("A1234567");
    expect(h["x-feed-token"]).toBe("feed-BBBB-2222");
    const tokenLists = mock.subscribes.flatMap(
      (s) => (s as { params: { tokenList: { exchangeType: number; tokens: string[] }[] } }).params.tokenList,
    );
    const pairs = tokenLists.flatMap((t) => t.tokens.map((tok) => `${t.exchangeType}:${tok}`)).sort();
    expect(pairs).toEqual(["1:3045", "1:99926000", "2:3045", "2:58875"]);
    expect(r.stats().state).toBe("open");
    expect(r.stats().subscribed).toBe(4);
  });

  it("records ticks keyed by exchangeType:token with per-stream stats", async () => {
    const r = make();
    r.start();
    await waitFor(() => mock.subscribes.length >= 2);
    mock.send(snapFrame(1, "3045", 81_250, 0));
    mock.send(snapFrame(2, "3045", 99_900, 77)); // same token number on NFO
    mock.send(ltpFrame(1, "99926000", 2_612_345));
    mock.send(snapFrame(2, "58875", 2_611_010, 15_000_000));
    await waitFor(() => r.stats().ticks >= 4);
    await writer.flush();
    const lines = readFileSync(join(root, istDateOfUs(nowUs()), "ticks.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(4);
    const byKey = new Map(lines.map((l) => [`${l.ex}:${l.token}`, l]));
    expect(byKey.get("1:3045").ltp).toBe(812.5);
    expect(byKey.get("2:3045").ltp).toBe(999);
    expect(byKey.get("2:3045").oi).toBe(77);
    expect(byKey.get("1:99926000").ltp).toBeCloseTo(26123.45, 6);
    expect(byKey.get("2:58875")).toMatchObject({ mode: 3, oi: 15_000_000, vol: 1000 });
    expect(typeof lines[0].recv_ts_us).toBe("number");
    const st = r.stats();
    expect(Object.keys(st.streams).sort()).toEqual(["1:3045", "1:99926000", "2:3045", "2:58875"]);
    expect(st.streams["2:3045"]!.ticks).toBe(1);
    expect(st.streams["2:3045"]!.lastLtp).toBe(999);
    expect(st.streams["2:3045"]!.label).toBe("collides-with-SBIN");
    expect(typeof st.streams["2:3045"]!.lastTickUs).toBe("number");
  });

  it("counts frames it cannot parse and ignores text frames", async () => {
    const r = make();
    r.start();
    await waitFor(() => mock.subscribes.length >= 2);
    mock.send(Buffer.alloc(5));
    for (const s of mock.sockets) s.send("pong");
    await waitFor(() => r.stats().badFrames >= 1 && r.stats().textFrames >= 1);
    expect(r.stats().ticks).toBe(0);
  });

  it("reconnects with backoff after a drop and re-subscribes", async () => {
    const r = make();
    r.start();
    await waitFor(() => mock.subscribes.length >= 2);
    mock.dropAll();
    await waitFor(() => mock.connections >= 2 && mock.subscribes.length >= 4);
    expect(r.stats().reconnects).toBeGreaterThanOrEqual(1);
    mock.send(ltpFrame(1, "99926000", 100));
    await waitFor(() => r.stats().ticks >= 1);
  });

  it("disconnects when the window closes and does not reconnect", async () => {
    const r = make();
    r.start();
    await waitFor(() => r.stats().state === "open");
    nowDate = new Date("2026-11-30T15:46:00+05:30");
    r.check();
    expect(r.stats().state).toBe("idle");
    await Bun.sleep(120);
    expect(mock.connections).toBe(1);
  });

  it("reconnects with the new tokens when the session is re-minted", async () => {
    const r = make();
    r.start();
    await waitFor(() => r.stats().state === "open");
    session = { jwtToken: "jwt-NEW", feedToken: "feed-NEW", generatedAt: "2026-11-30T05:00:00.000Z" };
    r.check();
    await waitFor(() => mock.connections >= 2 && r.stats().state === "open");
    expect(mock.headers[1]!["authorization"]).toBe("jwt-NEW");
  });

  it("does nothing until start(), and stop() is idempotent", async () => {
    const r = make();
    await Bun.sleep(50);
    expect(mock.connections).toBe(0);
    await r.stop();
    await r.stop();
    expect(existsSync(join(root, istDateOfUs(nowUs())))).toBe(false);
  });

  it("with no streams it stays idle instead of opening an empty connection", async () => {
    const r = make({ streams: () => [] });
    r.start();
    await Bun.sleep(80);
    expect(mock.connections).toBe(0);
    expect(r.stats().idleReason).toBe("no_streams");
  });

  // T0b review R4 — a server that accepts and immediately closes must not cause a reconnect
  // every 1–2 s all day: the backoff resets only after the first tick (or ~30 s connected).
  it("backs off exponentially against a server that accepts then closes", async () => {
    mock.wss.on("connection", (s) => setTimeout(() => s.close(), 1));
    const r = make({ reconnectBaseMs: 20, reconnectMaxMs: 5_000, rand: () => 1, stableAfterMs: 10_000 });
    r.start();
    await Bun.sleep(700);
    // Delays 20, 40, 80, 160, 320 ms → at most ~6 connections in 700 ms (a reset-on-open
    // backoff would reconnect every 20 ms: ~30 connections).
    expect(mock.connections).toBeGreaterThanOrEqual(3);
    expect(mock.connections).toBeLessThanOrEqual(7);
    expect(r.stats().backoffAttempt).toBeGreaterThanOrEqual(3);
  });

  it("resets the backoff after the first tick on a connection", async () => {
    const r = make({ reconnectBaseMs: 20, reconnectMaxMs: 5_000, rand: () => 1, stableAfterMs: 10_000 });
    r.start();
    await waitFor(() => r.stats().state === "open");
    mock.dropAll();
    await waitFor(() => r.stats().state === "open" && mock.connections >= 2);
    expect(r.stats().backoffAttempt).toBe(1); // opened again, but no tick yet → not reset
    mock.send(ltpFrame(1, "99926000", 100));
    await waitFor(() => r.stats().ticks >= 1);
    expect(r.stats().backoffAttempt).toBe(0);
  });

  it("resets the backoff after stableAfterMs connected even with no ticks", async () => {
    const r = make({ reconnectBaseMs: 20, reconnectMaxMs: 5_000, rand: () => 1, stableAfterMs: 60 });
    r.start();
    await waitFor(() => r.stats().state === "open");
    mock.dropAll();
    await waitFor(() => r.stats().state === "open" && mock.connections >= 2);
    expect(r.stats().backoffAttempt).toBe(1);
    await Bun.sleep(120);
    expect(r.stats().backoffAttempt).toBe(0);
  });

  // Re-review N4 — no tick socket while the disk guard is closed.
  it("does not connect while canConnect() is false (disk floor), and connects once it is true", async () => {
    let diskOk = false;
    const r = make({ canConnect: () => diskOk });
    r.start();
    await Bun.sleep(60);
    expect(mock.connections).toBe(0);
    expect(r.stats().idleReason).toBe("disk_low");
    diskOk = true;
    r.check();
    await waitFor(() => r.stats().state === "open");
    diskOk = false;
    r.check();
    expect(r.stats().state).toBe("idle");
    expect(r.stats().idleReason).toBe("disk_low");
  });
});

