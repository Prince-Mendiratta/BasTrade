// MCX M0 — the live canary's MCX mode, end to end against the in-process mock SmartAPI
// (src/canary/mockAngel.ts, REST + order-update WebSocket on an OS-picked loopback port).
// NO real network, no Angel.
//
// The flow under test: guards → MCX contract (exch_seg MCX, never NCO) → FULL quote with band →
// order-book preflight → margin preflight (refuses an order costing more than one lot) →
// lot-multiple check (units only: qty 1 must NOT rest) → far BUY LIMIT 1 lot → modify → cancel →
// verify → far BUY SL-L → off-tick LIMIT → below-band LIMIT → getPosition / getTradeBook.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDryRun, DRY_RUN_NOW, MOCK_CREDS } from "../../src/canary/dryRun.ts";
import { canaryExitCode, type CanaryOptions, type CanaryReport } from "../../src/canary/canary.ts";
import type { MockAngel, MockAngelOptions } from "../../src/canary/mockAngel.ts";

let out: string;
const lines: string[] = [];
const log = (l: string): void => {
  lines.push(l);
};

beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), "bt-canary-mcx-"));
  lines.length = 0;
});
afterEach(() => rmSync(out, { recursive: true, force: true }));

const IST = (local: string): Date => new Date(`${local}+05:30`);

async function mcxRun(
  o: { qtyUnit?: "units" | "lots"; mock?: MockAngelOptions; extra?: Partial<CanaryOptions>; now?: Date } = {},
): Promise<{ r: CanaryReport; mock: MockAngel; places: Record<string, unknown>[]; cancels: Record<string, unknown>[] }> {
  const { reports, mock } = await runDryRun({
    modes: ["mcx"],
    outDir: out,
    settleMs: 20,
    log,
    keepMock: true,
    qtyUnit: o.qtyUnit ?? "units",
    ...(o.mock ? { mockOptions: o.mock } : {}),
    ...(o.extra ? { extra: o.extra } : {}),
    ...(o.now ? { now: () => o.now! } : {}),
  });
  const places = mock.requests.filter((q) => q.path.endsWith("/placeOrder")).map((q) => q.body);
  const cancels = mock.requests.filter((q) => q.path.endsWith("/cancelOrder")).map((q) => q.body);
  return { r: reports[0]!, mock, places, cancels };
}

describe("MCX canary — the happy path (quantity in UNITS, as the probe is expected to find)", () => {
  it("runs every step in order and leaves nothing open", async () => {
    const { r, mock } = await mcxRun();
    try {
      expect(r.outcome.status).toBe("ok");
      expect(r.outcome.openCanaryOrdersRemaining).toBe(0);
      expect(r.mode).toBe("mcx");
      expect(r.steps.map((s) => s.name)).toEqual([
        "quote",
        "orderbook_preflight",
        "margin_preflight",
        "lot_place",
        "lot_orderbook_after_place",
        "place",
        "orderbook_after_place",
        "quote_before_modify",
        "modify",
        "orderbook_after_modify",
        "cancel",
        "orderbook_final",
        "quote_before_extras",
        "sl_place",
        "sl_orderbook_after_place",
        "sl_cancel",
        "sl_orderbook_final",
        "tick_place",
        "tick_orderbook_final",
        "band_place",
        "band_orderbook_after_place",
        "positions",
        "tradebook",
      ]);
      // Every order the mock saw is closed (cancelled or rejected).
      for (const o of mock.orders.values()) expect(["cancelled", "rejected"]).toContain(o.orderstatus);
    } finally {
      mock.close();
    }
  });

  it("main order: 1 lot of the near-month CRUDEOILM (MCX token, never NCO), qty = lotsize, INTRADAY LIMIT inside the band", async () => {
    const { r, mock, places } = await mcxRun();
    try {
      const main = places.find((p) => String(p.ordertag).startsWith("BTCANARYM"))!;
      expect(main).toMatchObject({
        variety: "NORMAL",
        exchange: "MCX",
        tradingsymbol: "CRUDEOILM18DEC26FUT",
        symboltoken: "576265",
        transactiontype: "BUY",
        ordertype: "LIMIT",
        producttype: "INTRADAY",
        duration: "DAY",
        quantity: "10",
      });
      expect(main.price).toBe("7761"); // 2.5% under 7961, ₹1 tick
      expect(Number(main.price)).toBeGreaterThan(mock.mcx.lowerCircuit);
      expect(r.instrument).toMatchObject({ exchange: "MCX", tradingsymbol: "CRUDEOILM18DEC26FUT", symboltoken: "576265", lotSize: 10, tickSize: 1 });
      const modify = mock.requests.find((q) => q.path.endsWith("/modifyOrder"))!.body;
      expect(modify).toMatchObject({ exchange: "MCX", quantity: "10", price: "7722" });
      // No order ever used the NCO token or an NCO-format symbol.
      for (const p of places) expect(p.symboltoken).toBe("576265");
    } finally {
      mock.close();
    }
  });

  it("the margin preflight prices the exact order (MCX, qty 10, LIMIT) before anything is placed", async () => {
    const { r, mock } = await mcxRun();
    try {
      const idx = mock.requests.findIndex((q) => q.path.endsWith("/margin/v1/batch"));
      const firstPlace = mock.requests.findIndex((q) => q.path.endsWith("/placeOrder"));
      expect(idx).toBeGreaterThan(-1);
      expect(idx).toBeLessThan(firstPlace);
      expect(mock.requests[idx]!.body).toEqual({
        positions: [{ exchange: "MCX", qty: 10, price: 7761, productType: "INTRADAY", token: "576265", tradeType: "BUY", orderType: "LIMIT" }],
      });
      expect(r.mcx?.marginPreflight).toMatchObject({ qty: 10, totalMarginRequired: 8800, verdict: "ok" });
      expect(r.mcx?.marginPreflight?.fraction).toBeCloseTo(8800 / 79610, 4);
    } finally {
      mock.close();
    }
  });

  it("lot-multiple check: qty 1 is sent first and must be rejected (it is not a whole lot in units)", async () => {
    const { r, mock, places } = await mcxRun();
    try {
      expect(places[0]).toMatchObject({ quantity: "1", ordertype: "LIMIT", exchange: "MCX" });
      expect(String(places[0]!.ordertag)).toMatch(/^BTCANARYQ\d{10}$/);
      expect(r.mcx?.checks.lotMultiple).toMatchObject({ outcome: "rejected_exchange" });
      expect(r.mcx?.checks.lotMultiple?.text).toMatch(/lot/i);
    } finally {
      mock.close();
    }
  });

  it("SL-L: BUY STOPLOSS_LIMIT far above LTP (variety STOPLOSS), rests as trigger pending, cancelled with its variety", async () => {
    const { r, mock, places, cancels } = await mcxRun();
    try {
      const sl = places.find((p) => p.ordertype === "STOPLOSS_LIMIT")!;
      expect(sl).toMatchObject({ variety: "STOPLOSS", transactiontype: "BUY", producttype: "INTRADAY", exchange: "MCX", quantity: "10" });
      expect(String(sl.ordertag)).toMatch(/^BTCANARYS/);
      const trig = Number(sl.triggerprice);
      expect(trig).toBeGreaterThanOrEqual(mock.mcx.ltp * 1.01);
      expect(Number(sl.price)).toBeGreaterThanOrEqual(trig);
      expect(Number(sl.price)).toBeLessThan(mock.mcx.upperCircuit);
      expect(cancels.some((c) => c.variety === "STOPLOSS")).toBe(true);
      expect(r.mcx?.checks.stopLossLimit).toMatchObject({ outcome: "accepted_resting", orderStatus: "trigger pending", cancelled: true });
    } finally {
      mock.close();
    }
  });

  it("tick validation: an off-tick price is rejected at REST, captured with its errorcode", async () => {
    const { r, mock, places } = await mcxRun();
    try {
      const t = places.find((p) => String(p.ordertag).startsWith("BTCANARYT"))!;
      expect(t.price).toBe("7761.5");
      expect(r.mcx?.checks.offTick).toMatchObject({ outcome: "rejected_rest", errorcode: "AB1007" });
    } finally {
      mock.close();
    }
  });

  it("price band: a BUY LIMIT BELOW the lower circuit (never marketable) is rejected and captured", async () => {
    const { r, mock, places } = await mcxRun();
    try {
      const b = places.find((p) => String(p.ordertag).startsWith("BTCANARYB"))!;
      expect(Number(b.price)).toBeLessThan(mock.mcx.lowerCircuit);
      // Never a BUY above the upper circuit: that would be a marketable price.
      for (const p of places) if (p.ordertype === "LIMIT") expect(Number(p.price)).toBeLessThan(mock.mcx.ltp);
      expect(r.mcx?.checks.outOfBand).toMatchObject({ outcome: "rejected_exchange" });
      expect(r.mcx?.checks.outOfBand?.text).toMatch(/band|DPR|circuit/i);
    } finally {
      mock.close();
    }
  });

  it("captures the order-book row (symbolname, exchange, quantity), the quantity echo and the order updates", async () => {
    const { r, mock } = await mcxRun();
    try {
      expect(r.mcx?.orderBookRow).toMatchObject({ symbolname: "CRUDEOILM", exchange: "MCX", tradingsymbol: "CRUDEOILM18DEC26FUT", quantity: "10" });
      expect(r.mcx?.quantityEcho).toBe("as_sent");
      expect(r.observed.orderBookFields).toContain("symbolname");
      expect(r.orderUpdates.length).toBeGreaterThanOrEqual(3);
      expect(r.observed.ordertagEchoed.orderUpdates).toBe(true);
      expect(r.mcx).toMatchObject({ underlying: "CRUDEOILM", qtyUnit: "units", lotSize: 10, pointValue: 10, freezeQty: 10000 });
    } finally {
      mock.close();
    }
  });

  it("captures only MCX rows from getPosition / getTradeBook, and says when netqty cannot be read", async () => {
    const { r, mock } = await mcxRun({
      mock: {
        positions: [
          { exchange: "NSE", tradingsymbol: "SBIN-EQ", symboltoken: "3045", netqty: "1" },
          { exchange: "MCX", tradingsymbol: "CRUDEOILM18DEC26FUT", symboltoken: "576265", netqty: "0", lotsize: "10" },
        ],
      },
    });
    try {
      expect(r.mcx?.positionRows).toEqual([{ exchange: "MCX", tradingsymbol: "CRUDEOILM18DEC26FUT", symboltoken: "576265", netqty: "0", lotsize: "10" }]);
      expect(r.mcx?.tradeRows).toEqual([]);
      expect(r.mcx?.netqtyNote).toMatch(/nothing filled|no MCX position|netqty/i);
    } finally {
      mock.close();
    }
  });

  it("writes a redacted fixture named with the session, recording the session", async () => {
    const { r, mock } = await mcxRun();
    try {
      expect(r.session).toEqual({ name: "day", istTime: "10:30:00" });
      expect(r.fixturePath).toMatch(/canary-mcx-day-103000\.json$/);
      expect(existsSync(r.fixturePath)).toBe(true);
      const text = readFileSync(r.fixturePath, "utf8");
      for (const s of [MOCK_CREDS.jwt, MOCK_CREDS.feed, MOCK_CREDS.apiKey, MOCK_CREDS.clientCode, MOCK_CREDS.mpin]) expect(text).not.toContain(s);
      const fx = JSON.parse(text);
      expect(fx.kind).toBe("bastrade-live-canary");
      expect(fx.mode).toBe("mcx");
      expect(fx.session.name).toBe("day");
      expect(fx.mcx.qtyUnit).toBe("units");
    } finally {
      mock.close();
    }
  });

  it("an evening run (20:30 IST) is allowed and recorded as the evening session", async () => {
    const { r, mock } = await mcxRun({ now: IST("2026-11-30T20:30:00") });
    try {
      expect(r.outcome.status).toBe("ok");
      expect(r.session).toEqual({ name: "evening", istTime: "20:30:00" });
      expect(r.fixturePath).toMatch(/canary-mcx-evening-203000\.json$/);
    } finally {
      mock.close();
    }
  });
});

describe("MCX canary — the units/lots interlocks (the 10× order can never be sent)", () => {
  it("--qty-unit units but Angel reads quantity as LOTS: the margin preflight refuses before ANY order", async () => {
    const { r, mock, places } = await mcxRun({ mock: { mcx: { qtyUnit: "lots" } } });
    try {
      expect(r.outcome.status).toBe("refused");
      expect(canaryExitCode(r.outcome.status)).toBe(2);
      expect(places).toHaveLength(0);
      expect(r.outcome.errors.join(" ")).toMatch(/lots/i);
      expect(r.mcx?.marginPreflight).toMatchObject({ verdict: "refused", totalMarginRequired: 88000 });
      expect(existsSync(r.fixturePath)).toBe(true);
    } finally {
      mock.close();
    }
  });

  it("margin says one lot but Angel ACCEPTS qty 1: the qty-1 order is cancelled and the 1-lot order is NOT placed", async () => {
    const { r, mock, places, cancels } = await mcxRun({ mock: { mcx: { orderQtyUnit: "lots", marginQtyUnit: "units" } } });
    try {
      expect(places).toHaveLength(1);
      expect(places[0]).toMatchObject({ quantity: "1" });
      expect(cancels.map((c) => c.orderid)).toContain(r.mcx?.checks.lotMultiple?.orderId);
      expect(r.outcome.status).toBe("error");
      expect(r.outcome.errors.join(" ")).toMatch(/quantity 1/i);
      expect(r.outcome.errors.join(" ")).toMatch(/lots/i);
      expect(r.outcome.openCanaryOrdersRemaining).toBe(0);
      expect(r.mcx?.checks.lotMultiple).toMatchObject({ outcome: "accepted_resting", cancelled: true });
    } finally {
      mock.close();
    }
  });

  it("the margin preflight is unavailable: a units run (qty > 1) is refused", async () => {
    const { r, mock, places } = await mcxRun({ mock: { mcx: { marginFails: true } } });
    try {
      expect(r.outcome.status).toBe("refused");
      expect(places).toHaveLength(0);
      expect(r.mcx?.marginPreflight?.verdict).toBe("unavailable");
    } finally {
      mock.close();
    }
  });

  it("--qty-unit lots while Angel uses units: qty 1 is rejected (exit 4), nothing else is sent", async () => {
    const { r, mock, places } = await mcxRun({ qtyUnit: "lots", mock: { mcx: { marginFails: true } } });
    try {
      expect(places).toHaveLength(1);
      expect(places[0]).toMatchObject({ quantity: "1", ordertag: expect.stringMatching(/^BTCANARYM/) });
      expect(r.outcome.status).toBe("rejected");
      expect(canaryExitCode(r.outcome.status)).toBe(4);
      expect(r.outcome.warnings.join(" ")).toMatch(/margin/i);
      expect(r.mcx?.checks.lotMultiple).toBeUndefined(); // only a units run checks qty 1 separately
    } finally {
      mock.close();
    }
  });
});

describe("MCX canary — probe orders that behave unexpectedly are still closed", () => {
  it("SL-L rejected: captured, run stays ok", async () => {
    const { r, mock } = await mcxRun({ mock: { mcx: { rejectStopLoss: true } } });
    try {
      expect(r.outcome.status).toBe("ok");
      expect(r.mcx?.checks.stopLossLimit).toMatchObject({ outcome: "rejected_exchange" });
    } finally {
      mock.close();
    }
  });

  it("an off-tick price ACCEPTED (rests): cancelled and verified", async () => {
    const { r, mock } = await mcxRun({ mock: { mcx: { acceptOffTick: true } } });
    try {
      expect(r.outcome.status).toBe("ok");
      expect(r.outcome.openCanaryOrdersRemaining).toBe(0);
      expect(r.steps.map((s) => s.name)).toContain("tick_cancel");
      expect(r.mcx?.checks.offTick).toMatchObject({ outcome: "accepted_resting", cancelled: true });
    } finally {
      mock.close();
    }
  });

  it("an out-of-band price ACCEPTED (rests): cancelled and verified", async () => {
    const { r, mock } = await mcxRun({ mock: { mcx: { acceptOutOfBand: true } } });
    try {
      expect(r.outcome.status).toBe("ok");
      expect(r.mcx?.checks.outOfBand).toMatchObject({ outcome: "accepted_resting", cancelled: true });
      for (const o of mock.orders.values()) expect(["cancelled", "rejected"]).toContain(o.orderstatus);
    } finally {
      mock.close();
    }
  });

  it("the SL-L fills: FILLED (exit 3), loud square-off text, and no further probe orders", async () => {
    const { r, mock, places } = await mcxRun({ mock: { fillTag: /^BTCANARYS/ } });
    try {
      expect(r.outcome.status).toBe("filled");
      expect(canaryExitCode(r.outcome.status)).toBe(3);
      expect(lines.join("\n")).toMatch(/FILLED/);
      expect(places.some((p) => String(p.ordertag).startsWith("BTCANARYT"))).toBe(false);
      expect(places.some((p) => String(p.ordertag).startsWith("BTCANARYB"))).toBe(false);
    } finally {
      mock.close();
    }
  });

  it("an abort (SIGINT) right after the SL-L is placed cancels it with variety STOPLOSS", async () => {
    const ac = new AbortController();
    const { reports, mock } = await runDryRun({
      modes: ["mcx"],
      outDir: out,
      settleMs: 20,
      log,
      keepMock: true,
      qtyUnit: "units",
      signal: ac.signal,
      mockOptions: { onPlace: (body) => (body.ordertype === "STOPLOSS_LIMIT" ? ac.abort("SIGINT") : undefined) },
    });
    try {
      const r = reports[0]!;
      expect(r.outcome.status).toBe("aborted");
      expect(r.outcome.openCanaryOrdersRemaining).toBe(0);
      const sl = [...mock.orders.values()].find((o) => o.ordertype === "STOPLOSS_LIMIT")!;
      expect(sl.orderstatus).toBe("cancelled");
      const slCancel = mock.requests.find((q) => q.path.endsWith("/cancelOrder") && q.body.orderid === sl.orderid)!;
      expect(slCancel.body.variety).toBe("STOPLOSS");
    } finally {
      mock.close();
    }
  });

  it("--mcx-skip leaves out the chosen probe orders", async () => {
    const { r, mock, places } = await mcxRun({ extra: { mcxSkip: ["lot", "sl", "tick", "band", "positions"] } });
    try {
      expect(r.outcome.status).toBe("ok");
      expect(places).toHaveLength(1);
      expect(r.steps.map((s) => s.name)).not.toContain("positions");
      expect(r.steps.map((s) => s.name)).not.toContain("quote_before_extras");
    } finally {
      mock.close();
    }
  });
});

describe("MCX canary — refusals before anything is sent", () => {
  it("bullion is refused without --allow-bullion (the tender trap), before any REST call", async () => {
    const { r, mock } = await mcxRun({ extra: { underlying: "GOLDM" } });
    try {
      expect(r.outcome.status).toBe("refused");
      expect(r.outcome.errors.join(" ")).toMatch(/bullion|tender/i);
      expect(mock.requests).toHaveLength(1); // only the dry run's own login
    } finally {
      mock.close();
    }
  });

  it("refuses without --qty-unit", async () => {
    const { reports, mock } = await runDryRun({ modes: ["mcx"], outDir: out, settleMs: 20, log, keepMock: true, qtyUnit: null });
    try {
      expect(reports[0]!.outcome.status).toBe("refused");
      expect(reports[0]!.outcome.errors.join(" ")).toMatch(/qty-unit/);
      expect(mock.requests.some((q) => q.path.endsWith("/placeOrder"))).toBe(false);
    } finally {
      mock.close();
    }
  });

  it("refuses at 23:00 IST (outside the MCX canary window)", async () => {
    const { r, mock } = await mcxRun({ now: IST("2026-11-30T23:00:00") });
    try {
      expect(r.outcome.status).toBe("refused");
      expect(r.outcome.errors.join(" ")).toMatch(/22:30/);
      expect(mock.requests.some((q) => q.path.endsWith("/placeOrder"))).toBe(false);
    } finally {
      mock.close();
    }
  });

  it("refuses when the quote carries no band (DPR unknown)", async () => {
    const { r, mock } = await mcxRun({ mock: { mcx: { lowerCircuit: null } } });
    try {
      expect(r.outcome.status).toBe("refused");
      expect(mock.requests.some((q) => q.path.endsWith("/placeOrder"))).toBe(false);
    } finally {
      mock.close();
    }
  });
});

describe("the dry-run clock", () => {
  it("defaults to the pinned Monday 10:30 IST", () => {
    expect(DRY_RUN_NOW.toISOString()).toBe(IST("2026-11-30T10:30:00").toISOString());
  });
});
