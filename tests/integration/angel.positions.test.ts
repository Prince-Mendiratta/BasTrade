// Wave 2 R1b — AngelBroker position views the supervisor relies on (written BEFORE implementation).
//
//   • listOpenPositions never crashes on a product we do not trade (MARGIN, BO, …): since the
//     product mapping became total it throws on unknown values, so such rows are SKIPPED and
//     alerted (an audit row, once per row), not allowed to abort the supervisor pass.
//   • A DELIVERY row with a negative netqty is a sale of HOLDINGS (a CNC exit), not a short
//     (audit R05: angel.ts used to label it SHORT).
//   • listHoldings maps getHolding (quantity + t1quantity).

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { auditRepo } from "../../src/store/repositories.ts";

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let positions: unknown[] = [];
let holdings: unknown[] = [];
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      const data = path.endsWith("/getPosition") ? positions : path.endsWith("/getHolding") ? holdings : null;
      return Response.json({ status: true, message: "SUCCESS", errorcode: "", data });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.stop(true));
beforeEach(() => {
  positions = [];
  holdings = [];
});

function angel() {
  const db = openDb(":memory:");
  const a = new AngelBroker({
    rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt" }),
    resolver: { resolve: () => ({ tradingsymbol: "X-EQ", symboltoken: "1", tickSize: 0.05, exchange: "NSE" }) },
    ltpSource: { getLtp: () => 1 },
    db,
  });
  return { a, db };
}

describe("AngelBroker.listOpenPositions", () => {
  it("skips (and audits once) rows with a product we do not trade, instead of throwing", async () => {
    positions = [
      { tradingsymbol: "RELIANCE-EQ", symbolname: "RELIANCE", symboltoken: "2885", exchange: "NSE", netqty: "10", producttype: "INTRADAY" },
      { tradingsymbol: "TCS-EQ", symbolname: "TCS", symboltoken: "11536", exchange: "NSE", netqty: "3", producttype: "MARGIN" },
      { tradingsymbol: "INFY-EQ", symbolname: "INFY", symboltoken: "1594", exchange: "NSE", netqty: "2", producttype: "BO" },
    ];
    const { a, db } = angel();
    const got = await a.listOpenPositions();
    expect(got.map((p) => p.symbol)).toEqual(["RELIANCE"]);
    await a.listOpenPositions();
    const skipped = auditRepo.getAll(db).filter((r) => (r.reason ?? "").startsWith("broker_position_unmapped_product"));
    expect(skipped).toHaveLength(2); // once per row, not once per call
  });

  it("a DELIVERY row with a negative netqty is a holdings sale, not a SHORT", async () => {
    positions = [
      { tradingsymbol: "SBIN-EQ", symbolname: "SBIN", symboltoken: "3045", exchange: "NSE", netqty: "-5", producttype: "DELIVERY" },
      { tradingsymbol: "TCS-EQ", symbolname: "TCS", symboltoken: "11536", exchange: "NSE", netqty: "-2", producttype: "INTRADAY" },
    ];
    const got = await angel().a.listOpenPositions();
    expect(got).toEqual([
      { symbol: "SBIN", qty: 5, product: "CNC", holdingSale: true, instrument: { exchange: "NSE", token: "3045" } },
      { symbol: "TCS", qty: 2, product: "MIS", side: "SHORT", instrument: { exchange: "NSE", token: "11536" } },
    ]);
  });
});

describe("AngelBroker.listHoldings", () => {
  it("maps getHolding rows (settled + T1 quantity) to CNC holdings", async () => {
    holdings = [
      { tradingsymbol: "SBIN-EQ", symboltoken: "3045", exchange: "NSE", quantity: 8, t1quantity: 2, product: "DELIVERY" },
      { tradingsymbol: "NIL-EQ", symboltoken: "9", exchange: "NSE", quantity: 0, t1quantity: 0, product: "DELIVERY" },
    ];
    expect(await angel().a.listHoldings()).toEqual([
      { symbol: "SBIN", qty: 10, product: "CNC", instrument: { exchange: "NSE", token: "3045" } },
    ]);
  });
});
