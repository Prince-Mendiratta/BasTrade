// Batch B3 fix #1 — Timezone normalization (TDD: written BEFORE impl).
//
// TradingView "List of Trades" Date/Time cells are OFFSET-LESS (e.g. "2026-05-22 10:00:00").
// `new Date("2026-05-22 10:00:00")` parses in the HOST timezone. The production host runs on
// UTC, so an offset-less 10:00 cell would be read as 10:00 UTC = 15:30 IST > tradingEnd 15:15
// → decide() skips EVERY signal as outside_hours → a silent, empty backtest.
//
// These tests pin the fix:
//   (a) ingest.ts builds `barTime` with an EXPLICIT IST (+05:30) offset, and
//   (b) replay.ts parseTs treats an offset-less barTime as IST defensively,
// so a 10:00 signal is IN-hours regardless of process.env.TZ (we simulate a UTC host).
//
// HERMETIC: synthetic CSV + candles; no network. We override process.env.TZ to UTC inside the
// test to reproduce the reviewer's failing host without depending on the runner's TZ.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { parseTradeList } from "../../src/backtest/ingest.ts";
import { replay } from "../../src/backtest/replay.ts";
import type { ReplayInput } from "../../src/backtest/replay.ts";
import type { Candle } from "../../src/broker/candles.ts";
import type { SymbolConfig, Settings } from "../../src/engine/types.ts";

const SECRET = "shared-secret";
const DATE = "2026-05-22"; // a Friday

// A candle keyed to an IST minute (explicit +05:30), matching the broker's timestamps.
function candle(hhmm: string, o: number, h: number, l: number, c: number): Candle {
  return { timestamp: `${DATE}T${hhmm}:00+05:30`, open: o, high: h, low: l, close: c, volume: 1000 };
}

const baseConfig = (): SymbolConfig => ({
  symbol: "AAA",
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 5,
  bandUpperPct: 5,
});

const baseSettings = (): Settings => ({
  killSwitch: true,
  maxOpenPositions: 5,
  maxDailyLoss: 0,
  totalCapital: 1_000_000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  webhookSecret: SECRET,
  globalPaperMode: false,
  paperTotalCapital: 0,
});

// A trade-list export with an OFFSET-LESS entry at 10:00 IST (in-hours) that targets.
const CSV = [
  `Trade #,Type,Date/Time,Price INR,Quantity,Net P&L INR`,
  `1,Exit Long,2026-05-22 10:30:00,102,10,20`,
  `1,Entry Long,2026-05-22 10:00:00,100,10,`,
].join("\n");

describe("ingest — offset-less Date/Time normalized to explicit IST", () => {
  it("stamps barTime with an explicit +05:30 offset", () => {
    const r = parseTradeList(CSV, { secret: SECRET, symbol: "AAA" });
    expect(r.signals).toHaveLength(1);
    // The emitted barTime must carry an explicit IST offset so it parses identically on any host.
    expect(r.signals[0]!.barTime).toMatch(/\+05:?30$/);
    // And it must denote 10:00 IST = 04:30 UTC.
    expect(new Date(r.signals[0]!.barTime).toISOString()).toBe("2026-05-22T04:30:00.000Z");
  });
});

describe("replay — offset-less barTime treated as IST (UTC host simulation)", () => {
  const ORIGINAL_TZ = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = "UTC"; // reproduce the production UTC host
  });
  afterAll(() => {
    if (ORIGINAL_TZ === undefined) delete process.env.TZ;
    else process.env.TZ = ORIGINAL_TZ;
  });

  function makeInput(barTime: string): ReplayInput {
    return {
      date: DATE,
      signals: [{ secret: SECRET, symbol: "AAA", price: 100, barTime, action: "BUY" }],
      candlesBySymbol: {
        AAA: [
          candle("10:00", 100, 100.5, 99.8, 100.2),
          candle("10:30", 100.2, 102.5, 100.0, 102.0), // tags target 102
        ],
      },
      configsBySymbol: { AAA: baseConfig() },
      settings: baseSettings(),
      capitalConfirmed: true,
    };
  }

  it("a 10:00 OFFSET-LESS signal is IN-hours and trades (not outside_hours) on a UTC host", () => {
    const result = replay(makeInput("2026-05-22 10:00:00")); // no offset
    const o = result.outcomes[0]!;
    if (o.decision.type === "SKIP") {
      throw new Error(`expected PLACE, got SKIP reason=${o.decision.reason}`);
    }
    expect(o.kind).toBe("trade");
    if (o.kind !== "trade") throw new Error("expected trade");
    expect(o.exitReason).toBe("target");
  });

  it("the parser→replay round trip produces a trade on a UTC host (end-to-end)", () => {
    const parsed = parseTradeList(CSV, { secret: SECRET, symbol: "AAA" });
    const result = replay({
      date: DATE,
      signals: parsed.signals,
      candlesBySymbol: {
        AAA: [
          candle("10:00", 100, 100.5, 99.8, 100.2),
          candle("10:30", 100.2, 102.5, 100.0, 102.0),
        ],
      },
      configsBySymbol: { AAA: baseConfig() },
      settings: baseSettings(),
      capitalConfirmed: true,
    });
    const o = result.outcomes[0]!;
    expect(o.decision.type).toBe("PLACE");
    expect(o.kind).toBe("trade");
  });
});
