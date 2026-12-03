// MCX M3a test helpers: the committed scrip-master excerpt and a deterministic trading calendar.
//
// The excerpt (tests/fixtures/mcx/scripmaster-mcx-excerpt.json) is a verbatim copy of real rows from
// Angel's OpenAPIScripMaster.json as written on 3 Dec 2026. It is never downloaded.
//
// MCX M1 — shared MCX fixtures. Rows as Angel's real scrip master carries them (02 §1.3, 10 §2.1,
// read 3 Dec 2026): exch_seg "MCX", instrumenttype "FUTCOM", strike "0.000000", tick_size in paise,
// lotsize in the commodity's own unit (GOLDM 100 g, ZINC 5 t), freeze_qty in the same unit.
// The rupee multiplier is NOT in the master (02 §1.4): GOLDM ₹10, ZINC ₹5,000 per ₹1 move per lot,
// i.e. pointValue 0.1 and 1000 per unit of quantity (quantity = lots × lotsize, as on NFO).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { McxMasterRow, McxTradingCalendar } from "../../src/market/mcx/index.ts";
import type { Database } from "bun:sqlite";
import type { ScripMasterRow } from "../../src/broker/instruments.ts";
import type { ContractSnapshot } from "../../src/engine/types.ts";

const FIXTURE = join(import.meta.dir, "..", "fixtures", "mcx", "scripmaster-mcx-excerpt.json");

/** A fresh deep copy of the excerpt's rows (tests may mutate it). */
export function loadMcxExcerpt(): McxMasterRow[] {
  const doc = JSON.parse(readFileSync(FIXTURE, "utf8")) as { rows: McxMasterRow[] };
  return doc.rows;
}

/** MCX holidays the test calendar closes fully (25 Dec 2026 is MCX's only full closure left in 2026). */
const TEST_FULL_CLOSURES: ReadonlySet<string> = new Set(["2026-12-25"]);

/**
 * A test stand-in for M2's MCX calendar: weekdays, minus 25 Dec 2026. Split days (morning closed,
 * evening open, or the reverse on 1 Jan) still trade, so they count as trading days.
 */
export function mcxTestTradingDay(isoDate: string): boolean {
  const wd = new Date(`${isoDate}T00:00:00Z`).getUTCDay();
  return wd !== 0 && wd !== 6 && !TEST_FULL_CLOSURES.has(isoDate);
}

/**
 * The test calendar as the resolver takes it. `completeUntil` is set past every fixture expiry so the
 * incomplete-calendar buffer stays out of the way; tests of the buffer pass their own.
 */
export const mcxTestCalendar: McxTradingCalendar = { isTradingDay: mcxTestTradingDay, completeUntil: "2028-12-31" };

// ── MCX M1 fixtures ──────────────────────────────────────────────────────────────

export const MCX_ROWS: ScripMasterRow[] = [
  { token: "578779", symbol: "GOLDM05JAN27FUT", name: "GOLDM", exch_seg: "MCX", tick_size: "100.000000", expiry: "05JAN2027", lotsize: "100", instrumenttype: "FUTCOM", strike: "0.000000", freeze_qty: "10000" },
  { token: "581719", symbol: "ZINC31DEC26FUT", name: "ZINC", exch_seg: "MCX", tick_size: "5.000000", expiry: "31DEC2026", lotsize: "5", instrumenttype: "FUTCOM", strike: "0.000000", freeze_qty: "100" },
];

export const GOLDM_JAN: ContractSnapshot = {
  kind: "FUT", underlying: "GOLDM", exchange: "MCX", token: "578779", tradingsymbol: "GOLDM05JAN27FUT", expiry: "2027-01-05",
  lotSize: 100, tickSize: 1, qtyUnit: "units", pointValue: 0.1,
};
/** GOLD: 1 lot = 1 kg (Angel lotsize 1), quoted per 10 g → ₹100 per ₹1 move per lot = pointValue 100 per unit. */
export const GOLD_FEB: ContractSnapshot = {
  kind: "FUT", underlying: "GOLD", exchange: "MCX", token: "573100", tradingsymbol: "GOLD05FEB27FUT", expiry: "2027-02-05",
  lotSize: 1, tickSize: 1, qtyUnit: "units", pointValue: 100,
};
export const ZINC_DEC: ContractSnapshot = {
  kind: "FUT", underlying: "ZINC", exchange: "MCX", token: "581719", tradingsymbol: "ZINC31DEC26FUT", expiry: "2026-12-31",
  lotSize: 5, tickSize: 0.05, qtyUnit: "units", pointValue: 1000,
};

export interface McxRowOpts {
  symbol?: string;
  mode?: "live" | "paper";
  status?: "open" | "pending";
  product?: "MIS" | "NRML";
  qty?: number;
  entryPrice?: number;
  slPrice?: number;
  targetPrice?: number;
  slOrderId?: string | null;
  targetOrderId?: string | null;
  entryOrderId?: string | null;
  openedAt?: string;
  capitalCharge?: number | null;
  riskAtStop?: number | null;
  snapshot?: ContractSnapshot;
  /** Store these raw values instead of the snapshot's (corrupt-row tests). */
  rawQtyUnit?: string | null;
  rawPointValue?: number | null;
}

/** Insert an MCX position row with the whole contract snapshot (as the order manager would write it). */
export function insertMcxRow(db: Database, o: McxRowOpts = {}): number {
  const s = o.snapshot ?? GOLDM_JAN;
  const status = o.status ?? "open";
  const qty = o.qty ?? s.lotSize;
  db.query(
    `INSERT INTO positions (symbol, qty, product, status, mode, side, entry_price, sl_price, target_price, sl_pct, target_pct,
                            entry_order_id, sl_order_id, target_order_id, opened_at, entry_qty,
                            inst_kind, inst_underlying, inst_exchange, inst_token, inst_tradingsymbol, inst_expiry, inst_lot_size, inst_tick_size,
                            inst_qty_unit, inst_point_value, capital_charge, risk_at_stop)
     VALUES (?, ?, ?, ?, ?, 'LONG', ?, ?, ?, 1, 2, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    o.symbol ?? `MCX:${s.underlying}1!`,
    qty,
    o.product ?? "MIS",
    status,
    o.mode ?? "live",
    status === "open" ? (o.entryPrice ?? 130_000) : null,
    status === "open" ? (o.slPrice ?? 128_700) : null,
    status === "open" ? (o.targetPrice ?? 132_600) : null,
    o.entryOrderId === undefined ? "MCX-E1" : o.entryOrderId,
    o.slOrderId === undefined ? (status === "open" ? "MCX-S1" : null) : o.slOrderId,
    o.targetOrderId === undefined ? (status === "open" ? "MCX-T1" : null) : o.targetOrderId,
    o.openedAt ?? "2026-12-04T04:00:00.000Z",
    qty,
    s.kind,
    s.underlying,
    s.exchange,
    s.token,
    s.tradingsymbol,
    s.expiry ?? null,
    s.lotSize,
    s.tickSize,
    o.rawQtyUnit !== undefined ? o.rawQtyUnit : (s.qtyUnit ?? null),
    o.rawPointValue !== undefined ? o.rawPointValue : (s.pointValue ?? null),
    o.capitalCharge === undefined ? 90_000 : o.capitalCharge,
    o.riskAtStop === undefined ? 13_000 : o.riskAtStop,
  );
  return db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()!.id;
}
