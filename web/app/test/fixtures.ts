// Wave 2 F6 — the fields the data layer fills in for an equity row on a pre-F6 core. Test
// fixtures spread these so they stay valid as the shapes grow.

export const SYMBOL_V2 = { kind: "EQ", exitMode: "pct" } as const;

export const ACTIVE_V2 = {
  id: null,
  status: null,
  mode: null,
  kind: "EQ",
  underlying: null,
  contract: null,
  expiry: null,
  lotSize: null,
  lots: null,
  capitalCharge: null,
  riskAtStop: null,
  ltp: null,
  pnlPoints: null,
  pnlRupees: null,
  protection: null,
} as const;

export const CLOSED_V2 = { mode: null, kind: "EQ", underlying: null, contract: null, lots: null, pnlPoints: null } as const;

export const STATUS_V2 = { futMarginBudget: null, futMarginUsed: null, paperCapitalConfirmed: true, paperRealizedPnl: null, paperTradesCount: null } as const;
