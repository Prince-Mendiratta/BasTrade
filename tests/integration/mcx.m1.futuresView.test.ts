// MCX M1 review — the dashboard's ₹ views take the point value and the quantity unit
// (src/server/futuresView.ts). Written BEFORE the fix. This is the ₹ P&L the trader reads.
//
//   • active rows: pnlRupees = points × qty × pointValue; lots = qty ÷ (one lot in qty units);
//   • closed rows / the futures breakdown: points = pnl ÷ (qty × pointValue) (pnl already includes it);
//   • FAIL-SAFE: an MCX row whose point value is unknown shows NO ₹ figure (null), never one at × 1;
//   • NFO rows are unchanged (pointValue absent = 1; tests/integration/futuresView.test.ts).

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { dashboardPositions, futuresBreakdown } from "../../src/server/futuresView.ts";
import { settingsRepo } from "../../src/store/repositories.ts";
import { GOLDM_JAN, ZINC_DEC, insertMcxRow } from "../helpers/mcx.ts";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
});
afterEach(() => db.close());

const LTP: Record<string, number> = { "MCX:578779": 130_100, "MCX:581719": 281 };
const getLtp = (label: string): number => {
  const v = LTP[label];
  if (v === undefined) throw new Error(`no LTP for ${label}`);
  return v;
};
const closeRow = (id: number, pnl: number | null) =>
  db.query("UPDATE positions SET status = 'closed', exit_reason = 'target', pnl = ?, closed_at = '2026-12-04T06:00:00.000Z' WHERE id = ?").run(pnl, id);

describe("GET /api/positions — active MCX rows", () => {
  it("GOLDM 1 lot (qty 100) @ 1,30,000, LTP 1,30,100: 100 points = ₹1,000 (not ₹10,000); 1 lot", () => {
    insertMcxRow(db);
    const a = dashboardPositions(db, { getLtp }).active[0]!;
    expect(a).toMatchObject({ qty: 100, lots: 1, lotSize: 100, ltp: 130_100, pnlPoints: 100, pnlRupees: 1_000 });
  });

  it("ZINC 1 lot (qty 5) @ 280, LTP 281: 1 point = ₹5,000 (not ₹5); 1 lot", () => {
    insertMcxRow(db, { snapshot: ZINC_DEC, qty: 5, entryPrice: 280, slPrice: 277.2, targetPrice: 285.6 });
    expect(dashboardPositions(db, { getLtp }).active[0]).toMatchObject({ qty: 5, lots: 1, pnlPoints: 1, pnlRupees: 5_000 });
  });

  it("a quantity counted in LOTS (qtyUnit lots, ₹10 per point per lot): qty 2 = 2 lots; 100 points = ₹2,000", () => {
    insertMcxRow(db, { snapshot: { ...GOLDM_JAN, qtyUnit: "lots", pointValue: 10 }, qty: 2 });
    expect(dashboardPositions(db, { getLtp }).active[0]).toMatchObject({ qty: 2, lots: 2, pnlPoints: 100, pnlRupees: 2_000 });
  });

  it("FAIL-SAFE: unknown point value → no ₹ P&L (null); points still shown; unknown unit → no lot count", () => {
    insertMcxRow(db, { rawPointValue: null });
    insertMcxRow(db, { rawQtyUnit: null, entryOrderId: "E2", slOrderId: "S2", targetOrderId: "T2" });
    const [a, b] = dashboardPositions(db, { getLtp }).active;
    expect(a).toMatchObject({ pnlPoints: 100, pnlRupees: null, lots: 1 });
    expect(b).toMatchObject({ pnlPoints: 100, pnlRupees: null, lots: null });
  });
});

describe("GET /api/positions — closed MCX rows", () => {
  it("points per unit = pnl ÷ (qty × pointValue): GOLDM ₹1,000 on qty 100 = 100 points; ZINC ₹5,000 on qty 5 = 1 point", () => {
    closeRow(insertMcxRow(db), 1_000);
    closeRow(insertMcxRow(db, { snapshot: ZINC_DEC, qty: 5, entryPrice: 280, slPrice: 277.2, targetPrice: 285.6, entryOrderId: "Z", slOrderId: "ZS", targetOrderId: "ZT" }), 5_000);
    const closed = dashboardPositions(db).closed;
    expect(closed.find((c) => c.symbol === "MCX:GOLDM1!")).toMatchObject({ pnl: 1_000, pnlPoints: 100, lots: 1 });
    expect(closed.find((c) => c.symbol === "MCX:ZINC1!")).toMatchObject({ pnl: 5_000, pnlPoints: 1, lots: 1 });
  });

  it("FAIL-SAFE: unknown point value → no points derived from the ₹ figure (null)", () => {
    closeRow(insertMcxRow(db, { rawPointValue: null }), null);
    expect(dashboardPositions(db).closed[0]).toMatchObject({ pnl: null, pnlPoints: null });
  });
});

describe("GET /api/reports/futures — the breakdown", () => {
  it("lots and points take the unit and the point value (GOLDM: 1 lot, 100 points, ₹1,000; ZINC: 1 lot, 1 point, ₹5,000)", () => {
    closeRow(insertMcxRow(db), 1_000);
    closeRow(insertMcxRow(db, { snapshot: ZINC_DEC, qty: 5, entryPrice: 280, slPrice: 277.2, targetPrice: 285.6, entryOrderId: "Z", slOrderId: "ZS", targetOrderId: "ZT" }), 5_000);
    const r = futuresBreakdown(db, { from: "2026-12-04", to: "2026-12-04" });
    expect(r.rows.find((x) => x.underlying === "GOLDM")).toMatchObject({ trades: 1, wins: 1, lots: 1, grossPnl: 1_000, pointsPnl: 100 });
    expect(r.rows.find((x) => x.underlying === "ZINC")).toMatchObject({ trades: 1, wins: 1, lots: 1, grossPnl: 5_000, pointsPnl: 1 });
  });

  it("FAIL-SAFE: a trade of unknown point value / unit adds no points and no lots", () => {
    closeRow(insertMcxRow(db, { rawPointValue: null, rawQtyUnit: null }), null);
    expect(futuresBreakdown(db, { from: "2026-12-04", to: "2026-12-04" }).rows[0]).toMatchObject({ trades: 1, lots: 0, grossPnl: 0, pointsPnl: 0 });
  });
});
