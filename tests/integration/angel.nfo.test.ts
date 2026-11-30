// Wave 2 F3 — the AngelBroker NFO adapter (07 §2.2, §3.3; 06 §2.2–2.5). Written BEFORE the code.
//
//   • NFO payloads: exchange NFO, the contract's tradingsymbol + token, producttype INTRADAY (MIS) or
//     CARRYFORWARD (NRML), quantity = lots × lot size in UNITS (pending the F0 canary).
//   • Validation BEFORE anything is sent: the lot multiple, the freeze quantity (refused above it —
//     no slicing in v1), no MARKET / SL-M on NFO (algo MARKET is rejected in F&O), the SL-L gap ≤ 2%
//     after tick rounding, and the snapshot's lot size agreeing with the master.
//   • Tick rounding with the contract's tick (NIFTY ₹0.10, BANKNIFTY ₹0.20).
//   • Broker views: an NFO row reports the DB position's symbol (e.g. "NIFTY1!"), never the bare
//     underlying (ambiguous across contracts), so the supervisor's symbol matching stays correct.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { CURRENT_ORDER_POLICY } from "../../src/execution/orderPolicy.ts";
import { positionsRepo } from "../../src/store/repositories.ts";
import type { OrderSpec } from "../../src/broker/types.ts";
import { MockSmartApi } from "../helpers/mockSmartApi.ts";
import { BANKNIFTY_DEC, FINNIFTY_DEC, NIFTY_DEC, nfoResolver, refOf } from "../helpers/nfo.ts";

const P = CURRENT_ORDER_POLICY;
let api: MockSmartApi;
let baseUrl: string;
let db: Database;
let angel: AngelBroker;

beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());

beforeEach(() => {
  api.orders.length = 0;
  api.trades.length = 0;
  api.hits.length = 0;
  db = openDb(":memory:");
  angel = new AngelBroker({
    rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", readMinIntervalMs: 0 }),
    resolver: nfoResolver(),
    ltpSource: { getLtp: () => 25_700 },
    db,
  });
});

const places = () => api.hits.filter((h) => h.path.endsWith("/placeOrder")).map((h) => h.body);
const req = { symbol: "NIFTY1!", product: "MIS" as const, kind: "FUT" as const, mode: "live" as const };
const withRef = (s: OrderSpec, ref = refOf(NIFTY_DEC)): OrderSpec => ({ ...s, instrument: ref });

describe("F3 Angel NFO — payloads", () => {
  it("entry: a LIMIT BUY of lots × lot size on the contract, INTRADAY, tick-rounded DOWN", async () => {
    const spec = withRef(P.entry({ ...req, qty: 2 * 65, positionSide: "LONG", quote: () => 25_700.03 }));
    const out = await angel.placeOrder(spec);
    expect(places()).toEqual([
      {
        variety: "NORMAL",
        ordertype: "LIMIT",
        transactiontype: "BUY",
        producttype: "INTRADAY",
        duration: "DAY",
        price: "25751.4", // 25,700.03 × 1.002 = 25,751.43 → down to the ₹0.10 tick
        triggerprice: "0",
        squareoff: "0",
        stoploss: "0",
        quantity: "130",
        tradingsymbol: "NIFTY29DEC26FUT",
        symboltoken: "58875",
        exchange: "NFO",
      },
    ]);
    expect(out.limitPrice).toBe(25_751.4);
  });

  it("NRML maps to CARRYFORWARD; a SHORT entry is a SELL LIMIT rounded UP", async () => {
    await angel.placeOrder(withRef(P.entry({ ...req, product: "NRML", qty: 65, positionSide: "SHORT", quote: () => 25_700.03 })));
    const b = places()[0]!;
    expect(b.producttype).toBe("CARRYFORWARD");
    expect(b.transactiontype).toBe("SELL");
    expect(b.price).toBe("25648.7"); // 25,700.03 × 0.998 = 25,648.63 → up
  });

  it("stop: variety STOPLOSS, STOPLOSS_LIMIT, trigger UP / limit DOWN to the tick; same contract", async () => {
    const out = await angel.placeOrder(withRef(P.stop({ ...req, qty: 65, positionSide: "LONG", level: 25_443.099 })));
    const b = places()[0]!;
    expect(b).toMatchObject({
      variety: "STOPLOSS", ordertype: "STOPLOSS_LIMIT", transactiontype: "SELL", producttype: "INTRADAY",
      triggerprice: "25443.1", price: "25315.8", quantity: "65", tradingsymbol: "NIFTY29DEC26FUT", symboltoken: "58875", exchange: "NFO",
    });
    expect(out).toMatchObject({ triggerPrice: 25_443.1, limitPrice: 25_315.8 });
  });

  it("target: a LIMIT SELL rounded DOWN; BANKNIFTY rounds to its ₹0.20 tick", async () => {
    await angel.placeOrder(withRef(P.target({ ...req, symbol: "BANKNIFTY1!", qty: 30, positionSide: "LONG", level: 51_234.57 }), refOf(BANKNIFTY_DEC)));
    expect(places()[0]).toMatchObject({ ordertype: "LIMIT", price: "51234.4", tradingsymbol: "BANKNIFTY29DEC26FUT", symboltoken: "58872", quantity: "30" });
  });

  it("the ordertag still goes last; a roll entry gets the short ENTRY timeout, a roll exit the protective one", async () => {
    await angel.placeOrder({ ...withRef(P.entry({ ...req, qty: 65, positionSide: "LONG", quote: () => 25_700 })), ordertag: "B261201E0000010" });
    expect(Object.keys(places()[0]!).at(-1)).toBe("ordertag");
    expect(angel.placeTimeoutMs("roll_entry")).toBe(angel.placeTimeoutMs("entry"));
    expect(angel.placeTimeoutMs("roll_exit")).toBe(angel.placeTimeoutMs("stop"));
  });
});

describe("F3 Angel NFO — refused BEFORE anything is sent", () => {
  const refuse = async (spec: OrderSpec, code: string, msg?: RegExp) => {
    let err: unknown;
    try {
      await angel.placeOrder(spec);
    } catch (e) {
      err = e;
    }
    expect((err as { errorcode?: string })?.errorcode).toBe(code);
    if (msg) expect(String((err as Error).message)).toMatch(msg);
    expect(places()).toHaveLength(0);
  };

  it("a quantity that is not a multiple of the lot size", async () => {
    await refuse(withRef(P.entry({ ...req, qty: 64, positionSide: "LONG", quote: () => 25_700 })), "NFO_LOT_MULTIPLE", /64.*65/);
  });

  it("above the freeze quantity (NIFTY freeze_qty 1801 → max 1,800 units = 27 lots); 27 lots is fine", async () => {
    await refuse(withRef(P.entry({ ...req, qty: 28 * 65, positionSide: "LONG", quote: () => 25_700 })), "NFO_FREEZE_QTY", /1820.*1800/);
    await angel.placeOrder(withRef(P.entry({ ...req, qty: 27 * 65, positionSide: "LONG", quote: () => 25_700 })));
    expect(places()).toHaveLength(1);
  });

  it("an ENTRY on a contract whose freeze quantity is unknown (fail closed); its stop still goes out", async () => {
    await refuse(withRef(P.entry({ ...req, symbol: "FINNIFTY1!", qty: 60, positionSide: "LONG", quote: () => 24_000 }), refOf(FINNIFTY_DEC)), "NFO_FREEZE_UNKNOWN");
    await angel.placeOrder(withRef(P.stop({ ...req, symbol: "FINNIFTY1!", qty: 60, positionSide: "LONG", level: 23_760 }), refOf(FINNIFTY_DEC)));
    expect(places()).toHaveLength(1);
  });

  it("MARKET and STOPLOSS_MARKET on NFO (algo MARKET is rejected in F&O; SL-M unverified)", async () => {
    const base = { purpose: "entry" as const, positionSide: "LONG" as const, symbol: "NIFTY1!", qty: 65, product: "MIS" as const, side: "BUY" as const };
    await refuse(withRef({ ...base, kind: "MARKET" }), "NFO_ORDER_TYPE");
    await refuse(withRef({ ...base, purpose: "stop", side: "SELL", kind: "STOPLOSS_MARKET", triggerPrice: 25_400 }), "NFO_ORDER_TYPE");
  });

  it("an SL-L whose limit gap exceeds 2% of the trigger after rounding (exchange error 16448)", async () => {
    const s = withRef({ purpose: "stop", positionSide: "LONG", symbol: "NIFTY1!", qty: 65, product: "MIS", side: "SELL", kind: "STOPLOSS_LIMIT", triggerPrice: 25_000, limitPrice: 24_499 });
    await refuse(s, "NFO_SL_LIMIT_GAP", /2%/);
  });

  it("a snapshot lot size that disagrees with the master's for the same token (wiring bug)", async () => {
    await refuse(withRef(P.entry({ ...req, qty: 75, positionSide: "LONG", quote: () => 25_700 }), { ...refOf(NIFTY_DEC), lotSize: 75 }), "INSTRUMENT_MISMATCH");
  });

  it("an NFO key the master does not know, with no stored snapshot (nothing to trade by)", async () => {
    await refuse(withRef(P.entry({ ...req, qty: 65, positionSide: "LONG", quote: () => 25_700 }), { exchange: "NFO", token: "99999" }), "INSTRUMENT_UNKNOWN");
  });

  it("a master miss on a HELD position: its stop still goes out from the stored snapshot (lot size checked)", async () => {
    const stored = { exchange: "NFO" as const, token: "11111", tradingsymbol: "NIFTY24NOV26FUT", tickSize: 0.1, kind: "FUT" as const, lotSize: 65 };
    await angel.placeOrder(withRef(P.stop({ ...req, qty: 65, positionSide: "LONG", level: 25_000 }), stored));
    expect(places()[0]).toMatchObject({ tradingsymbol: "NIFTY24NOV26FUT", symboltoken: "11111", exchange: "NFO", triggerprice: "25000" });
    api.hits.length = 0;
    await refuse(withRef(P.stop({ ...req, qty: 60, positionSide: "LONG", level: 25_000 }), stored), "NFO_LOT_MULTIPLE");
  });
});

describe("F3 Angel NFO — broker views key NFO rows to our position's symbol", () => {
  const seedLive = (symbol = "NIFTY1!") =>
    positionsRepo.insertPending(db, { symbol, qty: 65, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "live", instrument: NIFTY_DEC });

  async function buyAndFill(): Promise<string> {
    const placed = await angel.placeOrder(withRef(P.entry({ ...req, qty: 65, positionSide: "LONG", quote: () => 25_700 })));
    api.fill(placed.orderId, 25_710);
    return placed.orderId;
  }

  it("listOpenPositions / listOrders / listTrades report 'NIFTY1!' and the NFO key when our row holds that contract", async () => {
    seedLive();
    const id = await buyAndFill();
    const pos = await angel.listOpenPositions();
    expect(pos).toEqual([{ symbol: "NIFTY1!", qty: 65, product: "MIS", instrument: { exchange: "NFO", token: "58875" } }]);
    const book = await angel.listOrders();
    expect(book.find((o) => o.orderId === id)).toMatchObject({ symbol: "NIFTY1!", instrument: { exchange: "NFO", token: "58875" }, status: "complete" });
    const trades = await angel.listTrades();
    expect(trades[0]).toMatchObject({ symbol: "NIFTY1!", qty: 65, product: "MIS" });
  });

  it("with no row of ours on that contract: the full tradingsymbol, never the bare underlying", async () => {
    await buyAndFill();
    const pos = await angel.listOpenPositions();
    expect(pos[0]!.symbol).toBe("NIFTY29DEC26FUT");
    expect((await angel.listOrders())[0]!.symbol).toBe("NIFTY29DEC26FUT");
  });

  it("a PAPER row on the same contract is not used for the live book", async () => {
    positionsRepo.insertPending(db, { symbol: "NIFTY", qty: 65, product: "MIS", entryOrderId: null, slPct: 1, targetPct: 2, mode: "paper", instrument: NIFTY_DEC });
    await buyAndFill();
    expect((await angel.listOpenPositions())[0]!.symbol).toBe("NIFTY29DEC26FUT");
  });

  it("a short NFO position reads back as SHORT (futures shorts are legitimate)", async () => {
    seedLive();
    const placed = await angel.placeOrder(withRef(P.entry({ ...req, qty: 65, positionSide: "SHORT", quote: () => 25_700 })));
    api.fill(placed.orderId, 25_690);
    expect(await angel.listOpenPositions()).toEqual([{ symbol: "NIFTY1!", qty: 65, product: "MIS", side: "SHORT", instrument: { exchange: "NFO", token: "58875" } }]);
  });

  it("equity rows are unchanged (symbolname, no key lookup)", async () => {
    await angel.placeOrder({ purpose: "entry", positionSide: "LONG", symbol: "RELIANCE", qty: 10, product: "MIS", side: "BUY", kind: "MARKET" });
    api.fill(api.orders[0]!.orderid, 2500);
    expect(await angel.listOpenPositions()).toEqual([{ symbol: "RELIANCE", qty: 10, product: "MIS", instrument: { exchange: "NSE", token: "2885" } }]);
  });
});
