// Wave 2 F3 — shared NFO fixtures (scrip-master rows as Angel publishes them, 06 §8, 28 Nov 2026):
// tick_size in PAISE, lotsize / freeze_qty as strings, expiry "DDMMMYYYY". Angel's freeze_qty is
// the exchange freeze + 1 (NIFTY 1801 → at most 1,800 units = 27 lots per order).

import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import type { InstrumentRef } from "../../src/broker/types.ts";
import type { ContractSnapshot } from "../../src/engine/types.ts";

const fut = (token: string, symbol: string, name: string, expiry: string, lot: string, tick: string, freeze?: string): ScripMasterRow => ({
  token, symbol, name, exch_seg: "NFO", tick_size: tick, expiry, lotsize: lot, instrumenttype: "FUTIDX", strike: "-1.000000",
  ...(freeze !== undefined ? { freeze_qty: freeze } : {}),
});

export const NFO_ROWS: ScripMasterRow[] = [
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000", expiry: "", strike: "-1.000000", lotsize: "1", instrumenttype: "" },
  fut("58875", "NIFTY29DEC26FUT", "NIFTY", "29DEC2026", "65", "10.000000", "1801"),
  fut("54749", "NIFTY25JAN27FUT", "NIFTY", "25JAN2027", "65", "10.000000", "1801"),
  fut("67118", "NIFTY23FEB27FUT", "NIFTY", "23FEB2027", "65", "10.000000", "1801"),
  fut("58872", "BANKNIFTY29DEC26FUT", "BANKNIFTY", "29DEC2026", "30", "20.000000", "901"),
  // A row whose freeze quantity the master does not carry (fail-closed entry).
  fut("58873", "FINNIFTY29DEC26FUT", "FINNIFTY", "29DEC2026", "60", "10.000000"),
];

export const nfoResolver = () => buildResolver(NFO_ROWS, ["NSE", "NFO"]);

export const NIFTY_DEC: ContractSnapshot = {
  kind: "FUT", underlying: "NIFTY", exchange: "NFO", token: "58875", tradingsymbol: "NIFTY29DEC26FUT", expiry: "2026-12-29", lotSize: 65, tickSize: 0.1,
};
export const NIFTY_JAN: ContractSnapshot = {
  kind: "FUT", underlying: "NIFTY", exchange: "NFO", token: "54749", tradingsymbol: "NIFTY25JAN27FUT", expiry: "2027-01-25", lotSize: 65, tickSize: 0.1,
};
export const BANKNIFTY_DEC: ContractSnapshot = {
  kind: "FUT", underlying: "BANKNIFTY", exchange: "NFO", token: "58872", tradingsymbol: "BANKNIFTY29DEC26FUT", expiry: "2026-12-29", lotSize: 30, tickSize: 0.2,
};
export const FINNIFTY_DEC: ContractSnapshot = {
  kind: "FUT", underlying: "FINNIFTY", exchange: "NFO", token: "58873", tradingsymbol: "FINNIFTY29DEC26FUT", expiry: "2026-12-29", lotSize: 60, tickSize: 0.1,
};

/** The InstrumentRef an order spec carries for a FUT snapshot (what the order manager stamps). */
export function refOf(s: ContractSnapshot): InstrumentRef {
  return { exchange: s.exchange, token: s.token, tradingsymbol: s.tradingsymbol, tickSize: s.tickSize, kind: "FUT", lotSize: s.lotSize };
}
