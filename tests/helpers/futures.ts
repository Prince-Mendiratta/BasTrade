// Wave 2 F2 — shared fixtures for the futures engine tests. Numbers follow
// docs/research/2026-11-28-algo/06-futures.md: NIFTY lot 65, tick ₹0.10, ≈ ₹1.9L margin per lot.
//
// The base case is a FULLY configured intraday (MIS) NIFTY future that PLACEs: every test breaks
// exactly one input, so a SKIP proves both its reason and that every earlier gate passed.

import { decide } from "../../src/engine/decide.ts";
import type {
  DayState,
  Decision,
  EngineSettings,
  InstrumentContext,
  MarketContext,
  OpenPosition,
  Signal,
  SymbolConfig,
} from "../../src/engine/types.ts";

export const SECRET = "fut-secret";

/** 10:00 IST on Tue 1 Dec 2026. */
export const NOW = new Date("2026-12-01T04:30:00.000Z");
/** "HH:MM" IST on 1 Dec 2026 → Date. */
export const ist = (hhmm: string, date = "2026-12-01") => new Date(`${date}T${hhmm}:00+05:30`);

export const NIFTY_DEC: InstrumentContext = {
  exchange: "NFO",
  token: "58875",
  kind: "FUT",
  underlying: "NIFTY",
  tradingsymbol: "NIFTY29DEC26FUT",
  expiry: "2026-12-29",
  lotSize: 65,
  tickSize: 0.1,
  marginPerLot: 190_000,
  marginAsOf: NOW.getTime() - 60_000,
  underlyingLtp: 25_600,
  chartContractLtp: 25_690,
};

/** The ContractSnapshot part of NIFTY_DEC (what the intent carries). */
export const NIFTY_DEC_SNAPSHOT = {
  exchange: "NFO",
  token: "58875",
  kind: "FUT",
  underlying: "NIFTY",
  tradingsymbol: "NIFTY29DEC26FUT",
  expiry: "2026-12-29",
  lotSize: 65,
  tickSize: 0.1,
} as const;

export const futSignal: Signal = {
  secret: SECRET,
  symbol: "NIFTY1!",
  price: 25_700,
  barTime: "1764563400",
  action: "BUY",
};

export const futConfig: SymbolConfig = {
  symbol: "NIFTY1!",
  enabled: true,
  product: "MIS",
  qty: 0, // ignored for FUT
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 1,
  bandUpperPct: 1,
  allowShort: true,
  kind: "FUT",
  underlying: "NIFTY",
  lots: 1,
  exitMode: "pct",
  bandRef: "traded",
};

export const futSettings: EngineSettings = {
  killSwitch: true,
  maxOpenPositions: 5,
  maxDailyLoss: 50_000,
  totalCapital: 1_000_000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  webhookSecret: SECRET,
  globalPaperMode: false,
  paperTotalCapital: 0,
  futLeverageCap: 2,
  maxRiskPerTrade: 20_000,
  riskBudgetMode: "daily",
  futMarginBudget: 500_000,
  futLastEntry: "15:00",
  futExpiryCutoff: "14:30",
  futCarryMarginBufferPct: 10,
  futOvernightGapPct: 1,
  futMarginMaxAgeS: 600,
  // F3 review HIGH-1 — NRML futures are hard-disabled until F7 (decide SKIPs fut_carry_disabled
  // without this). The engine tests exercise the NRML math, so the shared fixture opts in; the
  // gate itself is tested in tests/integration/futCarryDisabled.test.ts.
  futCarryEnabled: true,
};

export const futDay: DayState = {
  date: "2026-12-01",
  realizedPnl: 0,
  deployedCapital: 0,
  tradesCount: 0,
  halted: false,
  capitalConfirmed: true,
  stoppedOutToday: [],
  paperRealizedPnl: 0,
  paperDeployedCapital: 0,
  paperTradesCount: 0,
  paperHalted: false,
};

export const futMarket: MarketContext = { ltp: 25_700, now: NOW, instrument: NIFTY_DEC };

/** An open NIFTY future (1 lot long @ 25,600, stop 25,344). */
export function openFut(over: Partial<OpenPosition> = {}): OpenPosition {
  return {
    symbol: "NIFTY1!",
    qty: 65,
    entryPrice: 25_600,
    slPrice: 25_344,
    targetPrice: 26_112,
    product: "MIS",
    openedAt: NOW,
    side: "LONG",
    underlying: "NIFTY",
    kind: "FUT",
    lotSize: 65,
    capitalCharge: 190_000,
    riskAtStop: 16_640,
    ...over,
  };
}

/** An open equity position (pre-F2 shape: no F2 fields). */
export function openEq(symbol = "RELIANCE", over: Partial<OpenPosition> = {}): OpenPosition {
  return {
    symbol,
    qty: 10,
    entryPrice: 2500,
    slPrice: 2475,
    targetPrice: 2550,
    product: "MIS",
    openedAt: NOW,
    ...over,
  };
}

export function runFut(over: {
  signal?: Partial<Signal>;
  market?: Partial<MarketContext>;
  instrument?: Partial<InstrumentContext> | null;
  config?: Partial<SymbolConfig>;
  settings?: Partial<EngineSettings>;
  open?: readonly OpenPosition[];
  day?: Partial<DayState>;
} = {}): Decision {
  const instrument =
    over.instrument === null ? undefined : { ...NIFTY_DEC, ...over.instrument };
  const market: MarketContext = { ...futMarket, instrument, ...over.market };
  return decide(
    { ...futSignal, ...over.signal },
    market,
    { ...futConfig, ...over.config },
    { ...futSettings, ...over.settings },
    over.open ?? [],
    { ...futDay, ...over.day },
  );
}

/** Remove a key from a settings / config object (to model "not configured"). */
export function without<T extends object>(obj: T, key: keyof T): T {
  const copy = { ...obj };
  delete copy[key];
  return copy;
}

export function reason(d: Decision): string {
  return d.type === "SKIP" ? d.reason : "PLACE";
}
