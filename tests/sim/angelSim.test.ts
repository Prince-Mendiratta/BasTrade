// T1 — angel-sim: a standalone fake SmartAPI (REST + binary LTP WebSocket + JSON order-update
// WebSocket + scrip master) with a seeded matching engine on a simulated clock, and runtime faults.
// Every client here is the PRODUCTION parser / loader (parseLtpTick, mapOrderUpdate,
// loadInstrumentResolver, SmartApiRest), so the sim is held to what the core actually reads.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { AngelSim } from "../../src/sim/angelSim.ts";
import { SimClock } from "../../src/sim/clock.ts";
import { ScriptedPaths } from "../../src/sim/replay.ts";
import { parseLtpTick } from "../../src/broker/wsTick.ts";
import { mapOrderUpdate } from "../../src/broker/orderUpdates.ts";
import { loadInstrumentResolver } from "../../src/broker/instrumentMaster.ts";
import type { ScripMasterRow } from "../../src/broker/instruments.ts";
import { waitFor } from "../../src/sim/mockAngelWs.ts";

const D = "2026-11-30";
const at = (hms: string): number => Date.parse(`${D}T${hms}+05:30`);
const ROWS: ScripMasterRow[] = [
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000", lotsize: "1", instrumenttype: "", expiry: "" },
  { token: "11536", symbol: "TCS-EQ", name: "TCS", exch_seg: "NSE", tick_size: "5.000000", lotsize: "1", instrumenttype: "", expiry: "" },
];
const SPEED = 20;

let sim: AngelSim;
let clock: SimClock;
let paths: ScriptedPaths;
let urls: Awaited<ReturnType<AngelSim["start"]>>;
const sockets: WebSocket[] = [];

function newSim(opts: Partial<ConstructorParameters<typeof AngelSim>[0]> = {}) {
  clock = new SimClock({ wallEpochMs: Date.now(), segments: [{ at: at("09:20:00"), speed: SPEED }] });
  paths = new ScriptedPaths(
    {
      RELIANCE: { tick: 0.05, points: [["09:00:00", 1000]] },
      TCS: { tick: 0.05, points: [["09:00:00", 2000]] },
    },
    D,
  );
  return new AngelSim({ clock, instruments: ROWS, source: paths, date: D, tickWallMs: 5, exchangeLatencyMs: 100, ...opts });
}

beforeEach(async () => {
  sim = newSim();
  urls = await sim.start();
});
afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  await sim.stop();
});

async function login(): Promise<{ jwt: string; feed: string }> {
  const r = await fetch(`${urls.rest}/rest/auth/angelbroking/user/v1/loginByPassword`, { method: "POST", body: "{}" });
  const j = (await r.json()) as { data: { jwtToken: string; feedToken: string } };
  return { jwt: j.data.jwtToken, feed: j.data.feedToken };
}

async function rest(path: string, body: unknown, jwt: string): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const r = await fetch(`${urls.rest}${path}`, { method: "POST", headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await r.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* not json */
  }
  return { status: r.status, json, text };
}

const place = (jwt: string, o: Record<string, unknown>) =>
  rest(
    "/rest/secure/angelbroking/order/v1/placeOrder",
    { variety: "NORMAL", tradingsymbol: "RELIANCE-EQ", symboltoken: "2885", exchange: "NSE", producttype: "INTRADAY", duration: "DAY", quantity: "10", price: "0", triggerprice: "0", ordertype: "MARKET", transactiontype: "BUY", ...o },
    jwt,
  ).then((r) => String((r.json?.data as { orderid: string }).orderid));

const book = async (jwt: string) =>
  ((await rest("/rest/secure/angelbroking/order/v1/getOrderBook", {}, jwt)).json?.data as Record<string, unknown>[]) ?? [];

function openWs(url: string, headers: Record<string, string>): Promise<{ ws: WebSocket; frames: (Buffer | string)[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    sockets.push(ws);
    const frames: (Buffer | string)[] = [];
    ws.on("message", (d, isBinary) => frames.push(isBinary ? Buffer.from(d as Buffer) : d.toString()));
    ws.once("open", () => resolve({ ws, frames }));
    ws.once("error", reject);
    ws.once("unexpected-response", (_r, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
}

const ltpHeaders = (s: { jwt: string; feed: string }) => ({ authorization: s.jwt, "x-api-key": "k", "x-client-code": "SIM001", "x-feed-token": s.feed });
const ouHeaders = (s: { jwt: string; feed: string }) => ({ authorization: `Bearer ${s.jwt}`, "x-api-key": "k", "x-client-code": "SIM001", "x-feed-token": s.feed });

describe("angel-sim REST + scrip master", () => {
  it("serves a scrip master the production loader accepts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sim-master-"));
    try {
      const r = await loadInstrumentResolver({ url: urls.scripMaster, cachePath: join(dir, "m.json") });
      expect(r.resolve("RELIANCE").symboltoken).toBe("2885");
      expect(r.resolve("TCS").tickSize).toBe(0.05);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a MARKET BUY fills after the exchange latency at LTP + slippage; book, trades and positions agree", async () => {
    const s = await login();
    const id = await place(s.jwt, {});
    expect((await book(s.jwt)).find((r) => r.orderid === id)?.orderstatus).toBe("open");
    await waitFor(() => sim.get(id).status === "complete", 3000, "fill");
    const row = (await book(s.jwt)).find((r) => r.orderid === id)!;
    expect(row.orderstatus).toBe("complete");
    expect(row.averageprice).toBe(1000.05);
    expect(row.filledshares).toBe("10");
    const trades = (await rest("/rest/secure/angelbroking/order/v1/getTradeBook", {}, s.jwt)).json?.data as Record<string, unknown>[];
    expect(trades.map((t) => t.orderid)).toEqual([id]);
    const pos = (await rest("/rest/secure/angelbroking/order/v1/getPosition", {}, s.jwt)).json?.data as Record<string, unknown>[];
    expect(pos[0]).toMatchObject({ symbolname: "RELIANCE", netqty: "10" });
  });

  it("an untriggered stop shows 'trigger pending'; the path crossing it fills it at the gapped LTP − slippage", async () => {
    const s = await login();
    const id = await place(s.jwt, { variety: "STOPLOSS", ordertype: "STOPLOSS_MARKET", transactiontype: "SELL", triggerprice: "990" });
    await waitFor(() => sim.events.some((e) => e.kind === "rest" && e.orderid === id), 3000, "rest");
    expect((await book(s.jwt)).find((r) => r.orderid === id)?.orderstatus).toBe("trigger pending");
    paths.addPoints("RELIANCE", [[clock.now() + 1000, 1000], [clock.now() + 1001, 985]]); // a gap to 985
    await waitFor(() => sim.get(id).status === "complete", 3000, "stop fill");
    expect(sim.get(id).avg).toBe(984.95);
  });

  it("SL-L gap-through stays open (triggered, unfilled)", async () => {
    const s = await login();
    const id = await place(s.jwt, { variety: "STOPLOSS", ordertype: "STOPLOSS_LIMIT", transactiontype: "SELL", triggerprice: "990", price: "989" });
    paths.addPoints("RELIANCE", [[clock.now() + 500, 1000], [clock.now() + 501, 980]]);
    await waitFor(() => sim.events.some((e) => e.kind === "trigger" && e.orderid === id), 3000, "trigger");
    await Bun.sleep(100);
    const row = (await book(s.jwt)).find((r) => r.orderid === id)!;
    expect(row.orderstatus).toBe("open");
    expect(row.filledshares).toBe("0");
  });

  it("a stop whose trigger is already breached is accepted, then REJECTED by the exchange (async)", async () => {
    const s = await login();
    const id = await place(s.jwt, { variety: "STOPLOSS", ordertype: "STOPLOSS_MARKET", transactiontype: "SELL", triggerprice: "1001" });
    await waitFor(() => sim.get(id).status === "rejected", 3000, "reject");
    const row = (await book(s.jwt)).find((r) => r.orderid === id)!;
    expect(row.orderstatus).toBe("rejected");
    expect(String(row.text)).toMatch(/trigger/);
  });

  it("cancel latency: the cancel is acknowledged, shows 'cancel pending', and applies later", async () => {
    const s = await login();
    const id = await place(s.jwt, { ordertype: "LIMIT", price: "900" });
    sim.cancelLatency(() => true, 4000); // 4 s sim = 200 ms wall
    const r = await rest("/rest/secure/angelbroking/order/v1/cancelOrder", { variety: "NORMAL", orderid: id }, s.jwt);
    expect(r.json?.status).toBe(true);
    expect((await book(s.jwt)).find((x) => x.orderid === id)?.orderstatus).toBe("cancel pending");
    await waitFor(() => sim.get(id).status === "cancelled", 3000, "applied cancel");
  });

  it("the trading session ends: working orders are cancelled at the close", async () => {
    await sim.stop();
    clock = new SimClock({ wallEpochMs: Date.now(), segments: [{ at: at("15:29:58"), speed: SPEED }] });
    sim = new AngelSim({ clock, instruments: ROWS, source: paths, date: D, tickWallMs: 5, exchangeLatencyMs: 100 });
    urls = await sim.start();
    const s = await login();
    const id = await place(s.jwt, { ordertype: "LIMIT", price: "900" });
    await waitFor(() => sim.get(id).status === "cancelled", 3000, "close");
  });
});

describe("angel-sim WebSockets", () => {
  it("LTP: header auth, subscribe, binary frames the production parser reads (sim time stamps)", async () => {
    const s = await login();
    const { ws, frames } = await openWs(urls.ws, ltpHeaders(s));
    ws.send(JSON.stringify({ correlationID: "x", action: 1, params: { mode: 1, tokenList: [{ exchangeType: 1, tokens: ["2885"] }] } }));
    await waitFor(() => frames.some((f) => Buffer.isBuffer(f)), 2000, "a tick");
    const tick = parseLtpTick(frames.find((f) => Buffer.isBuffer(f)) as Buffer)!;
    expect(tick).toMatchObject({ token: "2885", exchangeType: 1, ltp: 1000 });
    expect(Math.abs(tick.exchangeTimestamp - clock.now())).toBeLessThan(5_000);
    // only subscribed tokens
    expect(frames.filter((f) => Buffer.isBuffer(f)).every((f) => parseLtpTick(f as Buffer)!.token === "2885")).toBe(true);
    ws.send("ping");
    await waitFor(() => frames.includes("pong"), 2000, "pong");
  });

  it("LTP + order updates refuse a handshake with a dead token (401)", async () => {
    const s = await login();
    await expect(openWs(urls.ws, ltpHeaders({ jwt: "nope", feed: s.feed }))).rejects.toThrow();
    await expect(openWs(urls.orderUpdates, ouHeaders({ jwt: "nope", feed: s.feed }))).rejects.toThrow();
  });

  for (const shape of ["nested", "flat"] as const) {
    it(`order updates (${shape}): a fill is pushed in a shape mapOrderUpdate understands`, async () => {
      await sim.stop();
      sim = newSim({ orderUpdateShape: shape });
      urls = await sim.start();
      const s = await login();
      const { frames } = await openWs(urls.orderUpdates, ouHeaders(s));
      const id = await place(s.jwt, {});
      await waitFor(() => frames.some((f) => typeof f === "string" && mapOrderUpdate(JSON.parse(f))?.status === "FILLED"), 3000, "pushed fill");
      const u = frames.map((f) => (typeof f === "string" && f !== "pong" ? mapOrderUpdate(JSON.parse(f)) : null)).find((x) => x?.status === "FILLED")!;
      expect(u).toMatchObject({ orderId: id, status: "FILLED", avgPrice: 1000.05, filledQty: 10, qty: 10 });
      if (shape === "nested") expect(frames.some((f) => typeof f === "string" && f.includes('"AB00"'))).toBe(true);
    });
  }
});

describe("angel-sim faults (runtime)", () => {
  it("session expiry: authed REST → AG8001 and the old token's sockets are dropped and refused", async () => {
    const s = await login();
    const { ws } = await openWs(urls.ws, ltpHeaders(s));
    const closed = new Promise((r) => ws.once("close", r));
    sim.expireSession({ dropSockets: true });
    await closed;
    const r = await rest("/rest/secure/angelbroking/order/v1/getOrderBook", {}, s.jwt);
    expect(r.json).toMatchObject({ status: false, errorcode: "AG8001" });
    await expect(openWs(urls.ws, ltpHeaders(s))).rejects.toThrow();
    const s2 = await login();
    expect((await rest("/rest/secure/angelbroking/order/v1/getOrderBook", {}, s2.jwt)).json?.status).toBe(true);
  });

  it("transient AG8001, rate-limit 403 and order-book-down 503 for the next calls", async () => {
    const s = await login();
    sim.failNextAuthed(1);
    expect((await rest("/rest/secure/angelbroking/order/v1/getOrderBook", {}, s.jwt)).json?.errorcode).toBe("AG8001");
    expect((await rest("/rest/secure/angelbroking/order/v1/getOrderBook", {}, s.jwt)).json?.status).toBe(true);
    sim.rateLimitNext(2);
    expect((await rest("/rest/secure/angelbroking/order/v1/getOrderBook", {}, s.jwt)).status).toBe(403);
    expect((await rest("/rest/secure/angelbroking/order/v1/getTradeBook", {}, s.jwt)).status).toBe(403);
    expect((await rest("/rest/secure/angelbroking/order/v1/getOrderBook", {}, s.jwt)).status).toBe(200);
    sim.bookDown = true;
    expect((await rest("/rest/secure/angelbroking/order/v1/getOrderBook", {}, s.jwt)).status).toBe(503);
  });

  it("socket drop, refuse (sim ms) and half-open", async () => {
    const s = await login();
    const a = await openWs(urls.ws, ltpHeaders(s));
    a.ws.send(JSON.stringify({ action: 1, params: { mode: 1, tokenList: [{ exchangeType: 1, tokens: ["2885"] }] } }));
    const closed = new Promise((r) => a.ws.once("close", r));
    sim.ltpFeed.drop();
    await closed;

    sim.ltpFeed.refuse(4_000); // 200 ms wall
    await expect(openWs(urls.ws, ltpHeaders(s))).rejects.toThrow();
    await Bun.sleep(300);
    const b = await openWs(urls.ws, ltpHeaders(s));
    b.ws.send(JSON.stringify({ action: 1, params: { mode: 1, tokenList: [{ exchangeType: 1, tokens: ["2885"] }] } }));
    await waitFor(() => b.frames.length > 0, 2000, "ticks after refuse");

    sim.ltpFeed.halfOpen(10_000); // 500 ms wall: connected, silent
    const n = b.frames.length;
    b.ws.send("ping");
    await Bun.sleep(200);
    expect(b.frames.length).toBe(n);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("is deterministic: the same seed and path give the same fills", async () => {
    const fills: number[][] = [];
    for (let run = 0; run < 2; run++) {
      await sim.stop();
      sim = newSim({ fill: { seed: 11, slippageJitterTicks: 5 } });
      urls = await sim.start();
      const s = await login();
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) ids.push(await place(s.jwt, {}));
      await waitFor(() => ids.every((id) => sim.get(id).status === "complete"), 3000, "fills");
      fills.push(ids.map((id) => sim.get(id).avg));
    }
    expect(fills[0]).toEqual(fills[1]!);
  });
});
