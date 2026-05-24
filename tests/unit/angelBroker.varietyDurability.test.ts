// Task H.1 — variety-on-cancel is derived from the PERSISTED positions row, not from any
// in-memory map. A fresh AngelBroker (zero in-memory state, simulating a process restart)
// must still cancel a stop-loss with variety=STOPLOSS by looking up the order id in the
// positions table.
//
// HERMETIC: in-memory sqlite + Bun.serve mock SmartAPI. Verifies the four cases:
//   - id matches sl_order_id          → variety=STOPLOSS
//   - id matches entry_order_id       → variety=NORMAL
//   - id matches target_order_id      → variety=NORMAL
//   - id matches NOTHING in positions → variety=NORMAL + a warn log
//
// Restart simulation: we never call placeMarketBuy / placeStopLoss / placeTarget through
// the broker (which is what populated the old in-memory map). The positions table is
// seeded directly, then a FRESH AngelBroker calls cancelOrder.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { openDb } from "../../src/store/db.ts";
import { positionsRepo } from "../../src/store/repositories.ts";
import { Logger, setLogger } from "../../src/observability/logger.ts";
import type { Instrument, InstrumentResolver } from "../../src/broker/instruments.ts";
import type { LtpSource } from "../../src/broker/types.ts";

const INSTRUMENTS: Record<string, Instrument> = {
  RELIANCE: { tradingsymbol: "RELIANCE-EQ", symboltoken: "2885", tickSize: 0.05, exchange: "NSE" },
};
const resolver: InstrumentResolver = {
  resolve(symbol: string): Instrument {
    const inst = INSTRUMENTS[symbol];
    if (!inst) throw new Error(`unknown symbol ${symbol}`);
    return inst;
  },
};
const ltpStub: LtpSource = { getLtp: () => 2500 };

interface CapturedRequest {
  path: string;
  body: Record<string, unknown>;
}

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
const captured: CapturedRequest[] = [];

const cancelSuccess = {
  status: true,
  message: "SUCCESS",
  errorcode: "",
  data: { orderid: "ignored" },
};

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }
      captured.push({ path: url.pathname, body });
      return Response.json(cancelSuccess);
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

function makeBroker(db: Database): AngelBroker {
  const rest = new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt" });
  return new AngelBroker({ rest, resolver, ltpSource: ltpStub, db });
}

describe("AngelBroker variety durability (H.1)", () => {
  beforeEach(() => {
    captured.length = 0;
  });

  it("cancels with variety=STOPLOSS when the id matches sl_order_id (fresh broker, no in-mem state)", async () => {
    const db: Database = openDb(":memory:");
    // Seed an open position with a known sl_order_id, then construct a brand-new broker
    // (no placeStopLoss call → no in-memory tracking would exist).
    positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      openedAt: new Date(),
      entryOrderId: "e1",
      slOrderId: "x1",
      targetOrderId: "t1",
    });

    const broker = makeBroker(db);
    await broker.cancelOrder("x1");
    expect(captured.length).toBe(1);
    expect(captured[0]!.body.orderid).toBe("x1");
    expect(captured[0]!.body.variety).toBe("STOPLOSS");
    db.close();
  });

  it("cancels with variety=NORMAL when the id matches entry_order_id", async () => {
    const db: Database = openDb(":memory:");
    positionsRepo.insertPending(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryOrderId: "e1",
      slPct: 1,
      targetPct: 2,
    });
    const broker = makeBroker(db);
    await broker.cancelOrder("e1");
    expect(captured[0]!.body.variety).toBe("NORMAL");
    db.close();
  });

  it("cancels with variety=NORMAL when the id matches target_order_id", async () => {
    const db: Database = openDb(":memory:");
    positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      openedAt: new Date(),
      entryOrderId: "e2",
      slOrderId: "x2",
      targetOrderId: "t2",
    });
    const broker = makeBroker(db);
    await broker.cancelOrder("t2");
    expect(captured[0]!.body.variety).toBe("NORMAL");
    db.close();
  });

  it("defaults variety to NORMAL with a warn log for an unknown order id", async () => {
    const db: Database = openDb(":memory:");
    const broker = makeBroker(db);
    const originalWarn = console.warn;
    let warned = false;
    console.warn = (..._args: unknown[]) => {
      warned = true;
    };
    // Silence the structured logger for this case too — we already have warn evidence
    // via the monkey-patched console.warn; we just don't want a stray JSON line in the
    // test output.
    const lines: string[] = [];
    setLogger(new Logger({ sink: { write: (s: string) => lines.push(s) } }));
    try {
      await broker.cancelOrder("zzz");
    } finally {
      console.warn = originalWarn;
      setLogger(new Logger());
    }
    expect(captured[0]!.body.variety).toBe("NORMAL");
    expect(warned).toBe(true);
    // The structured logger fired the same event.
    expect(lines.some((l) => l.includes("cancel_unknown_order_id"))).toBe(true);
    db.close();
  });

  // findVarietyForOrderId — the repo helper this all relies on.
  it("positionsRepo.findVarietyForOrderId returns STOPLOSS / NORMAL / NORMAL (unknown)", () => {
    const db: Database = openDb(":memory:");
    positionsRepo.insertOpen(db, {
      symbol: "RELIANCE",
      qty: 10,
      product: "MIS",
      entryPrice: 2500,
      slPrice: 2475,
      targetPrice: 2550,
      openedAt: new Date(),
      entryOrderId: "e1",
      slOrderId: "x1",
      targetOrderId: "t1",
    });
    expect(positionsRepo.findVarietyForOrderId(db, "x1")).toBe("STOPLOSS");
    expect(positionsRepo.findVarietyForOrderId(db, "e1")).toBe("NORMAL");
    expect(positionsRepo.findVarietyForOrderId(db, "t1")).toBe("NORMAL");
    expect(positionsRepo.findVarietyForOrderId(db, "zzz")).toBe("NORMAL");
    db.close();
  });
});
