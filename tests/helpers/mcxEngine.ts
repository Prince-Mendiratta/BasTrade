// MCX M4 — shared fixtures for the MCX engine tests (pure engine; no I/O).
//
// The base case is a FULLY configured intraday (MIS) CRUDEOIL future on MCX that PLACEs at 20:00 IST on
// Wed 9 Dec 2026 (a US-winter day: close 23:55, Angel's cut-off 23:40, not a devolvement day). Every test
// breaks exactly one input, so a SKIP proves both its reason and that every earlier gate passed.
//
// THE CALLER'S RECIPE (M5/M7 wire it): `market.mcxDay = mcxDayTimes(istDate(now), offsets)` — M2's
// per-date MCX times, built here from the built-in MCX calendar (no MCX_* env overrides).

import { decide } from "../../src/engine/decide.ts";
import type { DayState, Decision, EngineSettings, InstrumentContext, MarketContext, OpenPosition, Signal, SymbolConfig } from "../../src/engine/types.ts";
import { McxCalendar } from "../../src/util/mcxCalendar.ts";
import { nseCalendar } from "../../src/util/calendar.ts";
import { mcxDayTimes, type McxDayTimes } from "../../src/util/segmentTimes.ts";
import { SECRET, futDay, futSettings } from "./futures.ts";

/** "HH:MM" IST on `date` → Date. */
export const istAt = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`);

export const MCX_DATE = "2026-12-09";
/** 20:00 IST on Wed 9 Dec 2026. */
export const MCX_NOW = istAt(MCX_DATE, "20:00");

/** The built-in MCX calendar (the static devolvement list is known 3 Dec 2026 – 29 Jan 2027). */
export const MCX_CAL = new McxCalendar();
/**
 * A calendar with devolvement data for June 2026 (US summer: close 23:30), so a summer day can be
 * "no" (the built-in list knows nothing before 3 Dec 2026: every earlier day is "assumed").
 */
export const SUMMER_CAL = new McxCalendar({ devolvementDays: ["2026-06-24"], devolvementKnown: { from: "2026-06-01", until: "2026-06-30" } });

/**
 * A calendar with two declared holiday halves inside the COVERED range (the built-in list has none left
 * there): Thu 17 Dec 2026 evening-only (17:00 open), Fri 18 Dec 2026 morning-only (17:00 close). The
 * real ones (24 Nov, New Year) are before the devolvement data begins, so M2 does not cover them.
 */
export const HOLIDAY_CAL = new McxCalendar({
  extraHolidays: [
    { date: "2026-12-17", name: "test: evening only", morning: "closed", evening: "open", verified: true, source: "test" },
    { date: "2026-12-18", name: "test: morning only", morning: "open", evening: "closed", verified: true, source: "test" },
  ],
});

/** M2's resolved MCX times for `date` (null = MCX does not trade that day), with the default offsets. */
export function mcxDayOf(date: string, cal: McxCalendar = MCX_CAL): McxDayTimes | null {
  return mcxDayTimes(date, undefined, undefined, { nse: nseCalendar(), mcx: cal });
}

/** CRUDEOIL Jan 2027: 1 lot = 100 bbl, quoted per bbl → ₹100 per ₹1 move per lot = pointValue 1 per unit. */
export const CRUDE_JAN: InstrumentContext = {
  exchange: "MCX",
  token: "472790",
  kind: "FUT",
  underlying: "CRUDEOIL",
  tradingsymbol: "CRUDEOIL19JAN27FUT",
  expiry: "2027-01-19",
  lotSize: 100,
  tickSize: 1,
  qtyUnit: "units",
  pointValue: 1,
  noEntryFrom: "2027-01-18",
  marginPerLot: 80_000,
  marginAsOf: MCX_NOW.getTime() - 60_000,
  chartContractLtp: 5_480,
};

/** The ContractSnapshot part of CRUDE_JAN (what the intent carries: no market fields, no noEntryFrom). */
export const CRUDE_JAN_SNAPSHOT = {
  exchange: "MCX",
  token: "472790",
  kind: "FUT",
  underlying: "CRUDEOIL",
  tradingsymbol: "CRUDEOIL19JAN27FUT",
  expiry: "2027-01-19",
  lotSize: 100,
  tickSize: 1,
  qtyUnit: "units",
  pointValue: 1,
} as const;

export const mcxSignal: Signal = { secret: SECRET, symbol: "MCX:CRUDEOIL1!", price: 5_500, barTime: "1765290600", action: "BUY" };

export const mcxConfig: SymbolConfig = {
  symbol: "MCX:CRUDEOIL1!",
  enabled: true,
  product: "MIS",
  qty: 0,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 1,
  bandUpperPct: 1,
  allowShort: true,
  kind: "FUT",
  exchange: "MCX",
  underlying: "CRUDEOIL",
  lots: 1,
  exitMode: "pct",
  bandRef: "traded",
};

/** The shared futures settings + MCX switched on with a margin budget (the trader's two MCX inputs). */
export const mcxSettings: EngineSettings = { ...futSettings, mcxEnabled: true, mcxMarginBudget: 300_000 };

export const mcxDayState: DayState = { ...futDay, date: MCX_DATE };

export interface McxOver {
  signal?: Partial<Signal>;
  market?: Partial<MarketContext>;
  instrument?: Partial<InstrumentContext> | null;
  config?: Partial<SymbolConfig>;
  settings?: Partial<EngineSettings>;
  open?: readonly OpenPosition[];
  day?: Partial<DayState>;
  /** Decide at this IST date + time (the MCX day, the margin timestamp and the day state follow). */
  at?: { date: string; hhmm: string; cal?: McxCalendar };
}

export function runMcx(over: McxOver = {}): Decision {
  const date = over.at?.date ?? MCX_DATE;
  const now = over.market?.now ?? (over.at ? istAt(over.at.date, over.at.hhmm) : MCX_NOW);
  const instrument = over.instrument === null ? undefined : { ...CRUDE_JAN, marginAsOf: now.getTime() - 60_000, ...over.instrument };
  const market: MarketContext = { ltp: 5_500, now, instrument, mcxDay: mcxDayOf(date, over.at?.cal ?? MCX_CAL), ...over.market };
  return decide(
    { ...mcxSignal, ...over.signal },
    market,
    { ...mcxConfig, ...over.config },
    { ...mcxSettings, ...over.settings },
    over.open ?? [],
    { ...mcxDayState, date, ...over.day },
  );
}

/**
 * An open MCX CRUDEOILM future (1 lot = 10 bbl long @ 5,450, stop 5,396) — another underlying than the
 * base CRUDEOIL symbol, so it never trips position_exists.
 */
export function openMcx(over: Partial<OpenPosition> = {}): OpenPosition {
  return {
    symbol: "MCX:CRUDEOILM1!",
    qty: 10,
    entryPrice: 5_450,
    slPrice: 5_396,
    targetPrice: 5_559,
    product: "MIS",
    openedAt: MCX_NOW,
    side: "LONG",
    underlying: "CRUDEOILM",
    kind: "FUT",
    exchange: "MCX",
    lotSize: 10,
    pointValue: 1,
    capitalCharge: 8_000,
    riskAtStop: 540,
    ...over,
  };
}
