// Wave 2 R1a / F1 — instrument identity seam, end to end (written BEFORE implementation).
//
//   • A position stores its contract snapshot at insert (EQ: today's resolver values).
//   • Entry specs carry the intent's instrument key; stop / target / flatten specs carry the
//     POSITION's key — so a follow-up order protects the contract that was actually bought,
//     even after the resolver's symbol → token mapping changes (the futures roll bug at
//     angel.ts:138, which re-resolved spec.symbol on every order).
//   • AngelBroker places by key; EQ payloads stay byte-identical to the pinned v1 bodies.
//   • Paper orders store the instrument too.
//   • The product mapping is total: MIS↔INTRADAY, CNC↔DELIVERY, NRML↔CARRYFORWARD; unknown throws.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { AngelBroker, productType, toProduct } from "../../src/broker/angel.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { OrderManager } from "../../src/execution/orderManager.ts";
import { MARKET_SLM_LIMIT_POLICY } from "../../src/execution/orderPolicy.ts";
import { dayStateRepo, paperOrdersRepo, positionsRepo, settingsRepo } from "../../src/store/repositories.ts";
import type { Contract, Instrument, InstrumentKey, InstrumentResolver } from "../../src/broker/instruments.ts";
import type { OrderIntent } from "../../src/engine/types.ts";

// The adapter tests below pin the v1 payload BYTES, so they build specs with the legacy policy
// (market_slm); the equity limit_sll payloads are pinned in tests/integration/eqOrderTypes.test.ts.
const P = MARKET_SLM_LIMIT_POLICY;
const NOW = new Date("2026-05-23T04:30:00.000Z");
const TODAY = "2026-05-23";

interface Captured {
  path: string;
  body: Record<string, unknown>;
  raw: string;
}
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
const captured: Captured[] = [];
let nextOrderId = 1;
let responder: (c: Captured) => unknown;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const raw = await req.text();
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = {};
      }
      const c = { path: url.pathname, body, raw };
      captured.push(c);
      return Response.json(responder(c));
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.stop(true));

const placeOk = (): unknown => ({
  status: true,
  message: "SUCCESS",
  errorcode: "",
  data: { orderid: `A-${nextOrderId++}` },
});

beforeEach(() => {
  captured.length = 0;
  nextOrderId = 1;
  responder = placeOk;
});

// RELIANCE as it was at entry (token 2885), and a REMAPPED world where the resolver now maps
// the same symbol to a different token (what a futures roll does to "the active contract").
const ORIGINAL: Contract = {
  tradingsymbol: "RELIANCE-EQ",
  symboltoken: "2885",
  tickSize: 0.05,
  exchange: "NSE",
  kind: "EQ",
  underlying: "RELIANCE",
  lotSize: 1,
};
const REMAPPED: Contract = { ...ORIGINAL, tradingsymbol: "RELIANCE-BE", symboltoken: "9999" };

/** A resolver whose symbol mapping can be switched, while byKey still knows both contracts. */
function switchableResolver(): InstrumentResolver & { remap(): void } {
  let current: Contract = ORIGINAL;
  const byKey = new Map<string, Contract>([
    ["NSE:2885", ORIGINAL],
    ["NSE:9999", REMAPPED],
  ]);
  return {
    resolve(s: string): Instrument {
      if (s !== "RELIANCE") throw new Error(`unknown ${s}`);
      const { tradingsymbol, symboltoken, tickSize, exchange } = current;
      return { tradingsymbol, symboltoken, tickSize, exchange };
    },
    byKey(k: InstrumentKey): Contract {
      const c = byKey.get(`${k.exchange}:${k.token}`);
      if (!c) throw new Error(`unknown key ${k.exchange}:${k.token}`);
      return c;
    },
    resolveFuture(): Contract {
      throw new Error("no futures in this fixture");
    },
    remap(): void {
      current = REMAPPED;
    },
  };
}

const placements = (): Captured[] => captured.filter((c) => c.path.endsWith("/placeOrder"));

function makeAngel(resolver: InstrumentResolver, db: Database = openDb(":memory:")): AngelBroker {
  const rest = new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt" });
  return new AngelBroker({ rest, resolver, ltpSource: { getLtp: () => 2500 }, db });
}

const base = { symbol: "RELIANCE", qty: 10, product: "MIS" as const };
const KEY: InstrumentKey = { exchange: "NSE", token: "2885" };

// ── AngelBroker places by key ─────────────────────────────────────────────────

describe("AngelBroker.placeOrder — by instrument key", () => {
  it("a keyed EQ spec produces exactly the same bytes as the legacy (symbol-resolved) spec", async () => {
    const a = makeAngel(switchableResolver());
    for (const spec of [
      P.entry({ ...base, positionSide: "LONG" }),
      P.stop({ ...base, positionSide: "LONG", level: 2475.123 }),
      P.target({ ...base, positionSide: "SHORT", level: 2449.96 }),
      P.flatten({ ...base, positionSide: "SHORT" }),
    ]) {
      await a.placeOrder(spec);
      await a.placeOrder({ ...spec, instrument: KEY });
    }
    const raws = placements().map((c) => c.raw);
    expect(raws).toHaveLength(8);
    for (let i = 0; i < raws.length; i += 2) expect(raws[i + 1]).toBe(raws[i]!);
  });

  it("uses the KEY, not the symbol: after a remap the keyed spec still trades token 2885", async () => {
    const resolver = switchableResolver();
    const a = makeAngel(resolver);
    resolver.remap();
    await a.placeOrder({ ...P.stop({ ...base, positionSide: "LONG", level: 2475 }), instrument: KEY });
    await a.placeOrder(P.stop({ ...base, positionSide: "LONG", level: 2475 })); // legacy: re-resolves
    const [keyed, legacy] = placements();
    expect(keyed!.body).toMatchObject({ symboltoken: "2885", tradingsymbol: "RELIANCE-EQ", exchange: "NSE" });
    expect(legacy!.body).toMatchObject({ symboltoken: "9999", tradingsymbol: "RELIANCE-BE" });
  });

  it("an unknown key is rejected before anything is sent", async () => {
    const a = makeAngel(switchableResolver());
    await expect(
      a.placeOrder({ ...P.entry({ ...base, positionSide: "LONG" }), instrument: { exchange: "NSE", token: "1" } }),
    ).rejects.toThrow();
    expect(placements()).toHaveLength(0);
  });

  it("an EQ key whose contract belongs to another symbol is rejected (no cross-symbol order)", async () => {
    const a = makeAngel(switchableResolver());
    await expect(
      a.placeOrder({ ...P.entry({ ...base, symbol: "SBIN", positionSide: "LONG" }), instrument: KEY }),
    ).rejects.toThrow();
    expect(placements()).toHaveLength(0);
  });

  it("a resolver without byKey accepts a key only when resolve(symbol) agrees with it", async () => {
    const legacyOnly: InstrumentResolver = {
      resolve: () => ({ tradingsymbol: "RELIANCE-EQ", symboltoken: "2885", tickSize: 0.05, exchange: "NSE" }),
    };
    const a = makeAngel(legacyOnly);
    await a.placeOrder({ ...P.entry({ ...base, positionSide: "LONG" }), instrument: KEY });
    expect(placements()).toHaveLength(1);
    await expect(
      a.placeOrder({ ...P.entry({ ...base, positionSide: "LONG" }), instrument: { exchange: "NSE", token: "9999" } }),
    ).rejects.toThrow();
    expect(placements()).toHaveLength(1);
  });

  it("maps NRML to CARRYFORWARD on the wire", async () => {
    const a = makeAngel(switchableResolver());
    await a.placeOrder({ ...P.entry({ ...base, product: "NRML", positionSide: "LONG" }), instrument: KEY });
    expect(placements()[0]!.body.producttype).toBe("CARRYFORWARD");
  });
});

// ── Product mapping is total ──────────────────────────────────────────────────

describe("product mapping", () => {
  it("is total in both directions", () => {
    expect(productType("MIS")).toBe("INTRADAY");
    expect(productType("CNC")).toBe("DELIVERY");
    expect(productType("NRML")).toBe("CARRYFORWARD");
    expect(toProduct("INTRADAY")).toBe("MIS");
    expect(toProduct("DELIVERY")).toBe("CNC");
    expect(toProduct("CARRYFORWARD")).toBe("NRML");
  });

  it("throws on unknown values instead of falling through", () => {
    expect(() => productType("BO" as never)).toThrow();
    expect(() => toProduct("MARGIN")).toThrow();
    expect(() => toProduct("")).toThrow();
  });

  it("a CARRYFORWARD position reads back as NRML (not MIS), with its instrument key", async () => {
    responder = () => ({
      status: true,
      message: "SUCCESS",
      errorcode: "",
      data: [
        { tradingsymbol: "NIFTY29DEC26FUT", symbolname: "NIFTY", symboltoken: "58875", exchange: "NFO", netqty: "65", producttype: "CARRYFORWARD" },
      ],
    });
    // F3 — an NFO row no longer reads back as the bare underlying ("NIFTY" is shared by every
    // expiry): with no position of ours on the contract it is the contract's tradingsymbol
    // (tests/integration/angel.nfo.test.ts covers the mapping to our row's symbol).
    expect(await makeAngel(switchableResolver()).listOpenPositions()).toEqual([
      { symbol: "NIFTY29DEC26FUT", qty: 65, product: "NRML", instrument: { exchange: "NFO", token: "58875" } },
    ]);
  });
});

// ── The order manager carries the position's key onto every follow-up order ───

const INTENT: OrderIntent = { symbol: "RELIANCE", side: "BUY", qty: 10, product: "MIS", slPct: 1, targetPct: 2, mode: "live" };

function seed(db: Database): void {
  settingsRepo.ensureDefault(db);
  dayStateRepo.ensureToday(db, TODAY);
}

describe("OrderManager — follow-up orders use the position's instrument", () => {
  it("stores the EQ snapshot on the pending row", async () => {
    const db = openDb(":memory:");
    seed(db);
    const resolver = switchableResolver();
    const angel = makeAngel(resolver, db);
    const mgr = new OrderManager(angel, db, () => NOW, undefined, undefined, { instruments: resolver });
    const { positionId } = await mgr.placeEntry(INTENT);
    const rec = positionsRepo.getById(db, positionId)!;
    expect(rec.instrument).toEqual({
      kind: "EQ",
      underlying: "RELIANCE",
      exchange: "NSE",
      token: "2885",
      tradingsymbol: "RELIANCE-EQ",
      lotSize: 1,
      tickSize: 0.05,
    });
    expect(placements()[0]!.body).toMatchObject({ symboltoken: "2885" });
  });

  it("stop and target after a resolver remap still trade the ENTRY's token", async () => {
    const db = openDb(":memory:");
    seed(db);
    const resolver = switchableResolver();
    const angel = makeAngel(resolver, db);
    const mgr = new OrderManager(angel, db, () => NOW, undefined, undefined, { instruments: resolver });
    angel.onOrderUpdate((u) => mgr.handleOrderUpdate(u));

    const { entryOrderId } = await mgr.placeEntry(INTENT);
    resolver.remap(); // the symbol now maps to token 9999 — the position must not follow it
    await angel.emitOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 });

    const [entry, stop, target] = placements();
    expect(entry!.body).toMatchObject({ symboltoken: "2885", transactiontype: "BUY" });
    // Equity order-type swap: the default stop is an SL-L (was STOPLOSS_MARKET).
    expect(stop!.body).toMatchObject({ symboltoken: "2885", tradingsymbol: "RELIANCE-EQ", ordertype: "STOPLOSS_LIMIT" });
    expect(target!.body).toMatchObject({ symboltoken: "2885", tradingsymbol: "RELIANCE-EQ", ordertype: "LIMIT" });
    expect(positionsRepo.getById(db, 1)!.status).toBe("open");
  });

  it("the flatten after a failed stop also trades the entry's token", async () => {
    const db = openDb(":memory:");
    seed(db);
    const resolver = switchableResolver();
    const angel = makeAngel(resolver, db);
    const mgr = new OrderManager(angel, db, () => NOW, undefined, undefined, { instruments: resolver });
    angel.onOrderUpdate((u) => mgr.handleOrderUpdate(u));

    const { entryOrderId } = await mgr.placeEntry(INTENT);
    resolver.remap();
    // The stop is rejected (a definite business error); the flatten must go to token 2885.
    // Equity order-type swap: the default stop is an SL-L and the flatten a marketable LIMIT SELL.
    responder = (c) =>
      c.body.ordertype === "STOPLOSS_LIMIT"
        ? { status: false, message: "rms reject", errorcode: "AB4008", data: null }
        : placeOk();
    await angel.emitOrderUpdate({ orderId: entryOrderId, status: "FILLED", avgPrice: 2500 });

    const flatten = placements().find((c) => c.body.ordertype === "LIMIT" && c.body.transactiontype === "SELL");
    expect(flatten!.body).toMatchObject({ symboltoken: "2885", tradingsymbol: "RELIANCE-EQ" });
    expect(positionsRepo.getById(db, 1)!.status).toBe("closed");
  });

  it("without an instrument source the legacy path is unchanged (no snapshot, symbol-resolved)", async () => {
    const db = openDb(":memory:");
    seed(db);
    const broker = new MockBroker();
    broker.setLtp("RELIANCE", 2500); broker.setLtp("SBIN", 2500); // equity order-type swap: a warm LTP, as production always has (the limit_sll entry and flatten read it)
    const mgr = new OrderManager(broker, db, () => NOW);
    const { positionId } = await mgr.placeEntry(INTENT);
    expect(positionsRepo.getById(db, positionId)!.instrument).toBeNull();
    expect(broker.getOrders()[0]!.instrument).toBeUndefined();
  });
});

// ── Paper stores the instrument ───────────────────────────────────────────────

describe("PaperBroker — instrument on paper orders", () => {
  it("persists exchange + symboltoken from the spec key (null for a legacy spec)", async () => {
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    const paper = new PaperBroker({
      db,
      ltpSource: { getLtp: () => 2500, onTick: () => () => {} },
      slippageTicksFor: () => 1,
      tickSizeFor: () => 0.05,
      now: () => NOW,
    });
    const keyed = await paper.placeOrder({ ...P.entry({ ...base, positionSide: "LONG" }), instrument: KEY });
    const legacy = await paper.placeOrder(P.entry({ ...base, positionSide: "LONG" }));
    expect(paperOrdersRepo.getById(db, keyed.orderId)).toMatchObject({ exchange: "NSE", symboltoken: "2885" });
    expect(paperOrdersRepo.getById(db, legacy.orderId)).toMatchObject({ exchange: null, symboltoken: null });
    paper.close();
  });
});
