// R3a review M2 — the trading feed subscribes the enabled symbols ∪ every symbol with an open or
// pending position, the latter by the position's STORED contract (token + exchange). Disabling a
// symbol that still holds a position must not drop its price (paper SL/target/EOD fills and the
// supervisor's orphan-protect read it).

import { describe, it, expect } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { positionsRepo, symbolsRepo } from "../../src/store/repositories.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { feedSubscriptions } from "../../src/bootstrap.ts";

const RESOLVER = buildResolver([
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" },
  { token: "11536", symbol: "TCS-EQ", name: "TCS", exch_seg: "NSE", tick_size: "5.000000" },
]);
const sym = (symbol: string, enabled: boolean) => ({ symbol, enabled, product: "MIS" as const, qty: 1, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50 });

describe("feedSubscriptions (M2)", () => {
  it("a DISABLED symbol with an open position stays subscribed, by its stored contract", () => {
    const db = openDb(":memory:");
    symbolsRepo.upsert(db, sym("RELIANCE", false));
    symbolsRepo.upsert(db, sym("TCS", true));
    const id = positionsRepo.insertPending(db, {
      symbol: "RELIANCE", qty: 1, product: "MIS", entryOrderId: "E1", slPct: 1, targetPct: 2,
      instrument: { kind: "EQ", underlying: "RELIANCE", exchange: "NSE", token: "2885", tradingsymbol: "RELIANCE-EQ", lotSize: 1, tickSize: 0.05 },
    });
    expect(id).toBeGreaterThan(0);
    expect(feedSubscriptions(db, RESOLVER)).toEqual([
      { symbol: "TCS", token: "11536", exchangeType: 1 },
      { symbol: "RELIANCE", token: "2885", exchangeType: 1 },
    ]);
  });

  it("an NFO contract maps to exchangeType 2; a pre-F1 position (no snapshot) resolves its symbol; no duplicates", () => {
    const db = openDb(":memory:");
    symbolsRepo.upsert(db, sym("RELIANCE", true));
    positionsRepo.insertPending(db, { symbol: "RELIANCE", qty: 1, product: "MIS", entryOrderId: "E1", slPct: 1, targetPct: 2 });
    positionsRepo.insertPending(db, {
      symbol: "NIFTY", qty: 65, product: "MIS", entryOrderId: "E2", slPct: 1, targetPct: 2,
      instrument: { kind: "FUT", underlying: "NIFTY", exchange: "NFO", token: "2885", tradingsymbol: "NIFTY29DEC26FUT", lotSize: 65, tickSize: 0.1, expiry: "2026-12-29" },
    });
    positionsRepo.insertPending(db, { symbol: "TCS", qty: 1, product: "MIS", entryOrderId: "E3", slPct: 1, targetPct: 2 });
    expect(feedSubscriptions(db, RESOLVER)).toEqual([
      { symbol: "RELIANCE", token: "2885", exchangeType: 1 },
      // F3 — a futures contract is labelled by its instrument key (one alert symbol maps to several
      // contracts: active, next, held after a roll); equity rows keep their symbol label.
      { symbol: "NFO:2885", token: "2885", exchangeType: 2 },
      { symbol: "TCS", token: "11536", exchangeType: 1 },
    ]);
  });

  it("closed positions do not keep a disabled symbol subscribed", () => {
    const db = openDb(":memory:");
    symbolsRepo.upsert(db, sym("RELIANCE", false));
    const id = positionsRepo.insertPending(db, { symbol: "RELIANCE", qty: 1, product: "MIS", entryOrderId: "E1", slPct: 1, targetPct: 2 });
    db.query("UPDATE positions SET status = 'closed' WHERE id = ?").run(id);
    expect(feedSubscriptions(db, RESOLVER)).toEqual([]);
  });

  it("a PAPER position being squared off (its symbol disabled) keeps its price too", () => {
    const db = openDb(":memory:");
    symbolsRepo.upsert(db, sym("TCS", false));
    positionsRepo.insertPending(db, {
      symbol: "TCS", qty: 1, product: "MIS", entryOrderId: "paper-1", slPct: 1, targetPct: 2, mode: "paper",
      instrument: { kind: "EQ", underlying: "TCS", exchange: "NSE", token: "11536", tradingsymbol: "TCS-EQ", lotSize: 1, tickSize: 0.05 },
    });
    db.query("UPDATE positions SET status = 'open', eod_state = 'squaring'").run();
    expect(feedSubscriptions(db, RESOLVER)).toEqual([{ symbol: "TCS", token: "11536", exchangeType: 1 }]);
  });
});
