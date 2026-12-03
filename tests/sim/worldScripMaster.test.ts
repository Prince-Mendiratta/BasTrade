// The sim's scrip master must look like Angel's real one to the core's refresh validation: the real
// master ALWAYS carries NFO index futures, and since F4 the core (TRADED_EXCHANGES NSE+NFO) refuses a
// master with no FUTIDX rows (P1 scrip_master_refresh_failed). An equity-only sim day therefore gets
// one inert NFO FUTIDX row; a day that defines its own futures gets no extra row.

import { describe, it, expect } from "bun:test";
import { SimWorld } from "../../src/sim/world.ts";
import { parseMcxMaster } from "../../src/market/mcx/index.ts";
import { countMcxFutcom } from "../../src/broker/mcxInstruments.ts";

const base = {
  date: "2026-11-30",
  start: "09:00",
  speed: 10,
  warpSpeed: 10,
  focus: [] as [string, string][],
  seed: 1,
  settings: {},
};

describe("SimWorld scrip master", () => {
  it("an equity-only day still carries an NFO FUTIDX row (as Angel's real master always does)", async () => {
    const w = new SimWorld({ ...base, symbols: [{ symbol: "RELIANCE", token: "2885", price: 1000 }] });
    const fut = w.rows.filter((r) => r.exch_seg === "NFO" && r.instrumenttype === "FUTIDX");
    expect(fut.length).toBe(1);
    // inert: it never collides with a configured symbol's token, and it expires after the sim day
    expect(fut[0]!.token).not.toBe("2885");
    const expiry = fut[0]!.expiry ?? "";
    expect(expiry).toMatch(/^\d{2}[A-Z]{3}\d{4}$/);
    expect(Number(expiry.slice(5))).toBeGreaterThan(2026); // a year after the 2026-11-30 sim day
    await w.shutdown();
  });

  it("a day with its own index futures gets no extra row", async () => {
    const w = new SimWorld({
      ...base,
      symbols: [
        { symbol: "RELIANCE", token: "2885", price: 1000 },
        { symbol: "NIFTY29DEC26FUT", token: "58875", price: 25700, tick: 0.1,
          nfo: { underlying: "NIFTY", lotSize: 65, freezeQty: 1800, expiry: "29DEC2026", alertSymbol: "NIFTY1!" } },
      ],
    });
    const fut = w.rows.filter((r) => r.instrumenttype === "FUTIDX");
    expect(fut.map((r) => r.token)).toEqual(["58875"]);
    await w.shutdown();
  });

  // MCX M3b — the same for MCX: once MCX is enabled (M7), the refresh refuses a master with no MCX
  // FUTCOM rows, and Angel's real master always carries them. A day without its own MCX future gets
  // ONE inert FUTCOM row whose name is outside the spec table, so it can never resolve or trade.
  it("an equity-only day carries one inert MCX FUTCOM row (outside the spec table: never resolvable)", async () => {
    const w = new SimWorld({ ...base, symbols: [{ symbol: "RELIANCE", token: "2885", price: 1000 }] });
    const mcx = w.rows.filter((r) => r.exch_seg === "MCX");
    expect(mcx.length).toBe(1);
    expect(mcx[0]!.instrumenttype).toBe("FUTCOM");
    expect(countMcxFutcom(w.rows)).toBe(1);
    expect(mcx[0]!.token).not.toBe("2885");
    expect(mcx[0]!.token).not.toBe(w.rows.find((r) => r.exch_seg === "NFO")!.token);
    const expiry = mcx[0]!.expiry ?? "";
    expect(expiry).toMatch(/^\d{2}[A-Z]{3}\d{4}$/);
    expect(Number(expiry.slice(5))).toBeGreaterThan(2026);
    const m = parseMcxMaster(w.rows);
    expect(m.heldUnderlyings).toEqual([]);
    expect(m.problems).toEqual([]);
    expect(m.ignoredUnderlyings).toEqual([mcx[0]!.name]);
    await w.shutdown();
  });

  it("the NFO-futures day gets the inert MCX row too (it defines no MCX future)", async () => {
    const w = new SimWorld({
      ...base,
      symbols: [
        { symbol: "NIFTY29DEC26FUT", token: "58875", price: 25700, tick: 0.1,
          nfo: { underlying: "NIFTY", lotSize: 65, freezeQty: 1800, expiry: "29DEC2026", alertSymbol: "NIFTY1!" } },
      ],
    });
    expect(countMcxFutcom(w.rows)).toBe(1);
    await w.shutdown();
  });
});
