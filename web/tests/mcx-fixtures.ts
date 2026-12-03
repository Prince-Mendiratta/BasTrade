// MCX M8 — shared test fixtures (not a test file: importing a *.test file would re-register its tests).

import type { CoreMcxDay, CoreMcxOverview } from "@/server/core-data";

/** Wed 9 Dec 2026: a US-winter MCX day (close 23:55, Angel's cut-off 23:40), not an option-expiry day. */
export const WINTER_DAY: CoreMcxDay = {
  date: "2026-12-09",
  sessions: [{ open: "09:00", close: "23:55" }],
  open: "09:00",
  close: "23:55",
  dayKind: "regular",
  regime: "us_winter",
  closeVerified: true,
  devolvement: "no",
  brokerCutoff: "23:40",
  squareOffAt: "23:00",
  entryStart: "09:15",
  lastEntry: "22:30",
  dayEntryStart: "09:15",
  dayLastEntry: "22:30",
  hardLastEntry: "23:07",
  noEntries: false,
  covered: true,
};

/** GET /api/mcx with three commodities (crude: cash; GOLDM, ZINC: delivery). */
export const OVERVIEW: CoreMcxOverview = {
  enabled: false,
  specs: [
    { underlying: "CRUDEOIL", group: "energy", settlement: "cash", lotSize: 100, lotUnit: "bbl", qtyUnit: "units", pointValuePerLot: 100, pointValue: 1, tick: 1, quotation: "1 bbl", maxLotsPerOrder: 100, rollBasis: "expiry", tenderTradingDays: 0 },
    { underlying: "GOLDM", group: "bullion", settlement: "delivery", lotSize: 100, lotUnit: "g", qtyUnit: "units", pointValuePerLot: 10, pointValue: 0.1, tick: 1, quotation: "10 g", maxLotsPerOrder: 100, rollBasis: "tender_start", tenderTradingDays: 3 },
    { underlying: "ZINC", group: "base_metal", settlement: "delivery", lotSize: 5, lotUnit: "t", qtyUnit: "units", pointValuePerLot: 5000, pointValue: 1000, tick: 0.05, quotation: "1 kg", maxLotsPerOrder: 20, rollBasis: "tender_start", tenderTradingDays: 3 },
  ],
  defaults: {
    entryStart: "09:15", lastEntry: "22:30", maxBasisPct: 2, rollDays: 1, blockDaysBeforeTender: 5, entryLimitBufferPct: 0.2, exitLimitBufferPct: 0.2, stopLimitGapPct: 0.5, entryTtlS: 30, v3StopPoints: 30,
    offsets: { entryStartAfterOpenMin: 15, lastEntryBeforeCutoffMin: 70, squareOffBeforeCutoffMin: 40 },
  },
  bounds: { entryStartMin: "09:00", lastEntryMax: "23:07", bufferMaxPct: 0.5, stopGapMaxPct: 2, maxBasisPctMax: 10, marginBudgetMax: 100_000_000, lastEntryBeforeCutoffMin: 33 },
  today: null,
  nextSwitch: null,
};
