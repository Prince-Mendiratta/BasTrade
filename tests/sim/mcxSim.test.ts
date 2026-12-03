// MCX M7 Part B — angel-sim and the sim world speak MCX: FUTCOM master rows built from the spec table
// (src/market/mcx/specs.ts), option rows so the core's devolvement derivation knows the sim day,
// exchangeType 5 LTP frames in paise (÷100) through the MCX evening, MCX's own session and close, and
// the exchange's MCX order rules (LIMIT / SL-L only, lot multiples, the maximum order size). Every
// client here is the PRODUCTION parser (parseLtpTick, parseMcxMaster, devolvementFromMaster).

import { describe, it, expect, afterEach } from "bun:test";
import WebSocket from "ws";
import { AngelSim } from "../../src/sim/angelSim.ts";
import { SimClock } from "../../src/sim/clock.ts";
import { ScriptedPaths } from "../../src/sim/replay.ts";
import { SimWorld, mcxMasterRow, mcxOptionRows } from "../../src/sim/world.ts";
import { waitFor } from "../../src/sim/mockAngelWs.ts";
import { parseLtpTick } from "../../src/broker/wsTick.ts";
import { parseMcxMaster } from "../../src/market/mcx/index.ts";
import { devolvementFromMaster } from "../../src/util/mcxCalendar.ts";
import type { ScripMasterRow } from "../../src/broker/instruments.ts";
import type { McxMasterOptionRow } from "../../src/util/mcxCalendar.ts";

/** The rows as the core's derivation reads them (Angel's rows always carry instrumenttype / expiry). */
const optionView = (rows: readonly ScripMasterRow[]): McxMasterOptionRow[] =>
  rows.map((r) => ({ exch_seg: r.exch_seg, instrumenttype: r.instrumenttype ?? "", name: r.name, expiry: r.expiry ?? "" }));

const D = "2026-12-07"; // Mon: MCX winter close 23:55, not a devolvement day
const at = (hms: string, date = D): number => Date.parse(`${date}T${hms}+05:30`);
const T = 30_000;
const WAIT = 10_000;

const CRUDE = { symbol: "CRUDEOIL18DEC26FUT", token: "576264", price: 6000, mcx: { underlying: "CRUDEOIL", expiry: "18DEC2026", alertSymbol: "CRUDEOIL1!" } } as const;
const GOLDM = { symbol: "GOLDM05JAN27FUT", token: "578779", price: 130_000, mcx: { underlying: "GOLDM", expiry: "05JAN2027", alertSymbol: "GOLDM1!" } } as const;

const base = { date: D, start: "09:00", speed: 10, warpSpeed: 10, focus: [] as [string, string][], seed: 1, settings: {} };

describe("the sim world's MCX scrip master", () => {
  it("an MCX symbol becomes a FUTCOM row with the spec table's lot, tick (paise) and freeze; no inert row is added", async () => {
    const w = new SimWorld({ ...base, symbols: [CRUDE, GOLDM] });
    const crude = w.rows.find((r) => r.token === "576264")!;
    expect(crude).toMatchObject({ symbol: "CRUDEOIL18DEC26FUT", name: "CRUDEOIL", exch_seg: "MCX", instrumenttype: "FUTCOM", expiry: "18DEC2026", lotsize: "100", tick_size: "100.000000", freeze_qty: "10000", strike: "0.000000" });
    expect(w.rows.find((r) => r.token === "578779")).toMatchObject({ lotsize: "100", tick_size: "100.000000", freeze_qty: "10000" });
    expect(w.rows.some((r) => r.name === "SIMCOM")).toBe(false);
    // the production parser indexes them with the right facts (GOLDM: ₹10 per point per lot → 0.1 per unit)
    const m = parseMcxMaster(w.rows);
    expect(m.problems).toEqual([]);
    expect(m.contracts("CRUDEOIL").map((c) => [c.symboltoken, c.lotSize, c.tickSize, c.pointValue])).toEqual([["576264", 100, 1, 1]]);
    expect(m.contracts("GOLDM").map((c) => [c.symboltoken, c.pointValue])).toEqual([["578779", 0.1]]);
    expect(w.priceKeys.get("MCX:CRUDEOIL1!")).toBe("CRUDEOIL18DEC26FUT");
    await w.shutdown();
  });

  it("an MCX day carries option rows for every underlying the devolvement derivation expects: the sim day is KNOWN (no early cut-off, no P1)", async () => {
    const w = new SimWorld({ ...base, symbols: [CRUDE] });
    const d = devolvementFromMaster(optionView(w.rows), D);
    expect(d.missing).toEqual([]);
    expect(d.knownFrom).toBe(D);
    expect(d.knownUntil >= D).toBe(true);
    expect(d.days.some((x) => x.date === D)).toBe(false);
    // the same for a summer day (Oct 2026): known, and not a devolvement day
    expect(devolvementFromMaster(optionView(mcxOptionRows()), "2026-10-28").missing).toEqual([]);
    await w.shutdown();
  });

  it("an MCX-only day carries one inert NSE equity row (Angel's master always has equity; the refresh refuses a master without)", async () => {
    const w = new SimWorld({ ...base, symbols: [CRUDE] });
    const eq = w.rows.filter((r) => r.exch_seg === "NSE");
    expect(eq.length).toBe(1);
    expect(eq[0]!.symbol.endsWith("-EQ")).toBe(true);
    expect(eq[0]!.token).not.toBe(CRUDE.token);
    await w.shutdown();
    const v = new SimWorld({ ...base, symbols: [CRUDE, { symbol: "RELIANCE", token: "2885", price: 1000 }] });
    expect(v.rows.filter((r) => r.exch_seg === "NSE").map((r) => r.token)).toEqual(["2885"]);
    await v.shutdown();
  });

  it("a day with no MCX symbol is unchanged: no option rows", async () => {
    const w = new SimWorld({ ...base, symbols: [{ symbol: "RELIANCE", token: "2885", price: 1000 }] });
    expect(w.rows.filter((r) => r.instrumenttype === "OPTFUT" || r.instrumenttype === "OPTIDX")).toEqual([]);
    await w.shutdown();
  });

  it("mcxMasterRow refuses a commodity outside the spec table (fail closed)", () => {
    expect(() => mcxMasterRow({ symbol: "COTTON18DEC26FUT", token: "1", underlying: "COTTON", expiry: "18DEC2026" })).toThrow();
  });
});

// ── angel-sim ───────────────────────────────────────────────────────────────────────────────

const ROWS: ScripMasterRow[] = [
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000", lotsize: "1", instrumenttype: "", expiry: "" },
  mcxMasterRow({ symbol: CRUDE.symbol, token: CRUDE.token, underlying: "CRUDEOIL", expiry: "18DEC2026" }),
  mcxMasterRow({ symbol: GOLDM.symbol, token: GOLDM.token, underlying: "GOLDM", expiry: "05JAN2027" }),
];

let sim: AngelSim | null = null;
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  await sim?.stop();
  sim = null;
});

async function start(from: string, o: { speed?: number; mcxSession?: { open: string; close: string } | null; session?: { open: string; close: string } | null; mcxRmsAt?: string; postClose?: { from: string; to: string } } = {}) {
  const clock = new SimClock({ wallEpochMs: Date.now(), segments: [{ at: at(from), speed: o.speed ?? 20 }] });
  const paths = new ScriptedPaths(
    {
      RELIANCE: { tick: 0.05, points: [["09:00:00", 1000]] },
      [CRUDE.symbol]: { tick: 1, points: [["09:00:00", 6000]] },
      [GOLDM.symbol]: { tick: 1, points: [["09:00:00", 130_000]] },
    },
    D,
  );
  sim = new AngelSim({
    clock,
    instruments: ROWS,
    source: paths,
    date: D,
    tickWallMs: 5,
    exchangeLatencyMs: 100,
    mcxSession: o.mcxSession === undefined ? { open: "09:00", close: "23:55" } : o.mcxSession,
    ...(o.session !== undefined ? { session: o.session } : {}),
    ...(o.mcxRmsAt ? { mcxRmsAt: o.mcxRmsAt } : {}),
    ...(o.postClose ? { postClose: o.postClose } : {}),
  });
  const urls = await sim.serve();
  const r = await fetch(`${urls.rest}/rest/auth/angelbroking/user/v1/loginByPassword`, { method: "POST", body: "{}" });
  const j = (await r.json()) as { data: { jwtToken: string; feedToken: string } };
  return { sim, clock, paths, urls, jwt: j.data.jwtToken, feed: j.data.feedToken };
}

async function placeMcx(urls: { rest: string }, jwt: string, o: Record<string, unknown>): Promise<string> {
  const r = await fetch(`${urls.rest}/rest/secure/angelbroking/order/v1/placeOrder`, {
    method: "POST",
    headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
    body: JSON.stringify({ variety: "NORMAL", tradingsymbol: CRUDE.symbol, symboltoken: CRUDE.token, exchange: "MCX", producttype: "INTRADAY", duration: "DAY", quantity: "100", price: "6010", triggerprice: "0", ordertype: "LIMIT", transactiontype: "BUY", ...o }),
  });
  return String(((await r.json()) as { data: { orderid: string } }).data.orderid);
}

function ltpSocket(urls: { ws: string }, s: { jwt: string; feed: string }, tokens: { exchangeType: number; tokens: string[] }[]): Promise<Buffer[]> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(urls.ws, { headers: { authorization: s.jwt, "x-api-key": "k", "x-client-code": "SIM001", "x-feed-token": s.feed } });
    sockets.push(ws);
    const frames: Buffer[] = [];
    ws.on("message", (d, bin) => {
      if (bin) frames.push(Buffer.from(d as Buffer));
    });
    ws.once("open", () => {
      ws.send(JSON.stringify({ correlationID: "t", action: 1, params: { mode: 1, tokenList: tokens } }));
      resolve(frames);
    });
    ws.on("error", reject);
  });
}

describe("angel-sim MCX", () => {
  it("MCX ticks on exchangeType 5 (paise, ÷100 by the production parser) keep flowing through the evening; NSE ticks stop at 15:30", async () => {
    const s = await start("15:29:55");
    const frames = await ltpSocket(s.urls, s, [
      { exchangeType: 1, tokens: ["2885"] },
      { exchangeType: 5, tokens: [CRUDE.token] },
    ]);
    await waitFor(() => s.clock.now() > at("15:30:30"), WAIT, "past 15:30");
    frames.length = 0;
    await waitFor(() => frames.length >= 3, WAIT, "evening frames");
    const ticks = frames.map((f) => parseLtpTick(f)).filter((t) => t !== null);
    expect(ticks.length).toBeGreaterThan(0);
    expect(ticks.every((t) => t!.token === CRUDE.token && t!.exchangeType === 5)).toBe(true);
    expect(ticks[0]!.ltp).toBe(6000);
  }, T);

  it("an MCX LIMIT fills in the evening, on its own contract; the NSE close at 15:30 leaves it working and the MCX close cancels it", async () => {
    const s = await start("15:29:50");
    const id = await placeMcx(s.urls, s.jwt, { price: "5990" }); // below the market: rests
    await waitFor(() => s.clock.now() > at("15:30:20"), WAIT, "past the NSE close");
    expect(s.sim.get(id).status).toBe("open");
    const fill = await placeMcx(s.urls, s.jwt, { price: "6010" }); // marketable
    await waitFor(() => s.sim.get(fill).status === "complete", WAIT, "evening fill");
    expect(s.sim.get(fill).avg).toBeGreaterThanOrEqual(6000); // the LTP + the fill model's slippage (₹1 ticks)
    expect(s.sim.get(fill).avg).toBeLessThanOrEqual(6010);
    const net = [...s.sim.net().values()].find((n) => n.exchange === "MCX");
    expect(net).toMatchObject({ token: CRUDE.token, tradingsymbol: CRUDE.symbol, qty: 100 });
    s.sim.stop();
    sim = null;
    // the MCX close
    const t = await start("23:54:55", { mcxSession: { open: "09:00", close: "23:55" } });
    const late = await placeMcx(t.urls, t.jwt, { price: "5990" });
    await waitFor(() => t.sim.get(late).status === "cancelled", WAIT, "cancelled at the MCX close");
  }, T);

  it("refuses what MCX refuses from an algo: MARKET, SL-M, a quantity off the lot, above the maximum order size (acked, then rejected)", async () => {
    const s = await start("10:00:00");
    const market = await placeMcx(s.urls, s.jwt, { ordertype: "MARKET", price: "0" });
    const slm = await placeMcx(s.urls, s.jwt, { variety: "STOPLOSS", ordertype: "STOPLOSS_MARKET", transactiontype: "SELL", price: "0", triggerprice: "5900" });
    const offLot = await placeMcx(s.urls, s.jwt, { quantity: "150" });
    const tooBig = await placeMcx(s.urls, s.jwt, { quantity: "10100" });
    const offTick = await placeMcx(s.urls, s.jwt, { price: "6010.5" });
    const ok = await placeMcx(s.urls, s.jwt, { quantity: "200" });
    for (const id of [market, slm, offLot, tooBig, offTick]) await waitFor(() => s.sim.get(id).status === "rejected", WAIT, `reject ${id}`);
    await waitFor(() => s.sim.get(ok).status === "complete", WAIT, "the good one fills");
    const text = (id: string) => s.sim.orderMeta(id)?.text ?? "";
    expect(text(market)).toMatch(/market/i);
    expect(text(slm)).toMatch(/market/i);
    expect(text(offLot)).toMatch(/lot/i);
    expect(text(tooBig)).toMatch(/maximum order/i);
    expect(text(offTick)).toMatch(/tick/i);
    // a drill can tighten the exchange's maximum below the master's freeze (K26)
    s.sim.setMcxMaxOrderQty(CRUDE.token, 100);
    const two = await placeMcx(s.urls, s.jwt, { quantity: "200" });
    await waitFor(() => s.sim.get(two).status === "rejected", WAIT, "above the tightened maximum");
    s.sim.setMcxMaxOrderQty(CRUDE.token, null);
  }, T);

  it("an SL-L on MCX is accepted and works like NFO's (trigger pending, then fills)", async () => {
    const s = await start("10:00:00");
    const id = await placeMcx(s.urls, s.jwt, { variety: "STOPLOSS", ordertype: "STOPLOSS_LIMIT", transactiontype: "SELL", price: "5930", triggerprice: "5940" });
    await waitFor(() => s.sim.events.some((e) => e.orderid === id && e.kind === "rest"), WAIT, "rests");
    s.paths.addPoints(CRUDE.symbol, [[s.clock.now() + 500, 6000], [s.clock.now() + 1500, 5935]]);
    await waitFor(() => s.sim.get(id).status === "complete", WAIT, "stop fills");
  }, T);

  it("no MCX session (an MCX holiday): MCX tokens never tick and MCX orders never fill", async () => {
    const s = await start("10:00:00", { mcxSession: null });
    const frames = await ltpSocket(s.urls, s, [{ exchangeType: 5, tokens: [CRUDE.token] }, { exchangeType: 1, tokens: ["2885"] }]);
    const id = await placeMcx(s.urls, s.jwt, { price: "6010" });
    await waitFor(() => frames.filter((f) => parseLtpTick(f)?.exchangeType === 1).length >= 5, WAIT, "NSE ticks");
    expect(frames.filter((f) => parseLtpTick(f)?.exchangeType === 5 && f !== frames[0]).length).toBeLessThanOrEqual(1); // at most the subscribe snapshot
    expect(s.sim.get(id).status).toBe("open");
  }, T);

  it("an NSE holiday with an MCX evening: NSE never ticks; MCX opens at 17:00", async () => {
    const s = await start("16:59:55", { session: null, mcxSession: { open: "17:00", close: "23:55" } });
    const id = await placeMcx(s.urls, s.jwt, { price: "6010" });
    expect(s.sim.get(id).status).toBe("open");
    await waitFor(() => s.sim.get(id).status === "complete", WAIT, "fills from 17:00");
    expect(s.clock.now()).toBeGreaterThanOrEqual(at("17:00:00"));
  }, T);

  it("M05: muted MCX tokens stop ticking (the socket stays alive: other tokens keep ticking); unmute resumes", async () => {
    const s = await start("20:00:00");
    const frames = await ltpSocket(s.urls, s, [{ exchangeType: 5, tokens: [CRUDE.token, GOLDM.token] }]);
    s.sim.muteTokens([CRUDE.token]);
    await Bun.sleep(30);
    frames.length = 0;
    await waitFor(() => frames.length >= 6, WAIT, "frames while muted");
    const tokens = new Set(frames.map((f) => parseLtpTick(f)?.token));
    expect(tokens.has(GOLDM.token)).toBe(true);
    expect(tokens.has(CRUDE.token)).toBe(false);
    s.sim.muteTokens(null);
    frames.length = 0;
    await waitFor(() => frames.some((f) => parseLtpTick(f)?.token === CRUDE.token), WAIT, "unmuted");
  }, T);

  it("K25: Angel's RMS squares off every MCX intraday position at the cut-off (untagged MARKET, our orders on it cancelled); NSE is untouched", async () => {
    const s = await start("23:39:50", { mcxRmsAt: "23:40" });
    const entry = await placeMcx(s.urls, s.jwt, { price: "6010", ordertag: "E1" });
    await waitFor(() => s.sim.get(entry).status === "complete", WAIT, "entry fills");
    const stop = await placeMcx(s.urls, s.jwt, { variety: "STOPLOSS", ordertype: "STOPLOSS_LIMIT", transactiontype: "SELL", price: "5930", triggerprice: "5940", ordertag: "S1" });
    await waitFor(() => s.sim.orderMeta(stop)?.arrived === true, WAIT, "stop arrived");
    await waitFor(() => s.clock.now() > at("23:40:05"), WAIT, "past the cut-off");
    await waitFor(() => [...s.sim.net().values()].every((n) => n.qty === 0), WAIT, "flat");
    expect(s.sim.get(stop).status).toBe("cancelled");
    const rms = s.sim.orders.filter((o) => o.ordertag === undefined && o.exchange === "MCX");
    expect(rms.map((o) => [o.transactiontype, o.ordertype, o.quantity, o.status])).toEqual([["SELL", "MARKET", 100, "complete"]]);
    expect(s.sim.events.some((e) => e.kind === "rms_square_off")).toBe(true);
  }, T);

  it("K27: the served scrip master can be replaced mid-day (a contract row vanishes from the next download)", async () => {
    const s = await start("10:00:00");
    const before = (await (await fetch(s.urls.scripMaster)).json()) as ScripMasterRow[];
    expect(before.some((r) => r.token === CRUDE.token)).toBe(true);
    s.sim.setServedInstruments(ROWS.filter((r) => r.token !== CRUDE.token));
    const after = (await (await fetch(s.urls.scripMaster)).json()) as ScripMasterRow[];
    expect(after.some((r) => r.token === CRUDE.token)).toBe(false);
    // the exchange still knows the contract (the master is Angel's file, not the exchange)
    const id = await placeMcx(s.urls, s.jwt, { price: "6010" });
    await waitFor(() => s.sim.get(id).status === "complete", WAIT, "still trades");
  }, T);

  it("a post-close window keeps NSE / NFO tokens ticking (never matching) after the continuous session, as the core's inclusive 15:30 minute and NFO's 15:45 close expect", async () => {
    const s = await start("15:29:55", { postClose: { from: "15:30", to: "15:45" } });
    const frames = await ltpSocket(s.urls, s, [{ exchangeType: 1, tokens: ["2885"] }]);
    await waitFor(() => s.clock.now() > at("15:30:30"), WAIT, "inside the post-close window");
    frames.length = 0;
    await waitFor(() => frames.length >= 3, WAIT, "post-close NSE frames");
    expect(frames.every((f) => parseLtpTick(f)?.token === "2885")).toBe(true);
    // without the window (the default) NSE falls silent at the close (the existing days' behaviour)
    s.sim.stop();
    sim = null;
    const t = await start("15:29:55");
    const quiet = await ltpSocket(t.urls, t, [{ exchangeType: 1, tokens: ["2885"] }]);
    await waitFor(() => t.clock.now() > at("15:30:10"), WAIT, "past the close");
    quiet.length = 0;
    await Bun.sleep(300);
    expect(quiet.length).toBe(0);
  }, T);
});
