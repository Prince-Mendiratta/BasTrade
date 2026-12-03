// MCX M1 — THE THREE GATES STAY SHUT (03 §1 item 1, §4 M1 item 5). Written BEFORE the code.
//
// M1 makes MCX representable everywhere; it must NOT make MCX tradeable. Each gate on its own stops
// an MCX alert from becoming an order, and M7 opens them last:
//   1. the resolver loads NSE + NFO only (TRADED_EXCHANGES), and keeps no MCX contract even if asked;
//   2. the engine refuses any contract whose exchange is not NFO (contractResolved → contract_unresolved);
//   3. the dashboard offers only the four NSE indices.
// Behind them, defence in depth for the order paths M1 touches. MCX M6 replaced M1's blanket refusals
// with the MCX order policy (LIMIT / SL-L, never MARKET) and assertMcxOrder in both adapters: an MCX
// order the adapter cannot fully vouch for (no quantity unit, no freeze quantity — the production
// resolver has no MCX contract) is still refused before anything is sent or stored.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { TRADED_EXCHANGES } from "../../src/market/segment.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { contractResolved } from "../../src/engine/futures.ts";
import { CURRENT_ORDER_POLICY, MARKET_SLM_LIMIT_POLICY, futuresOrderPolicy, kindAwarePolicy } from "../../src/execution/orderPolicy.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { paperOrdersRepo } from "../../src/store/repositories.ts";
import type { OrderSpec } from "../../src/broker/types.ts";
import type { InstrumentContext } from "../../src/engine/types.ts";
import { MockSmartApi } from "../helpers/mockSmartApi.ts";
import { NFO_ROWS, NIFTY_DEC as NIFTY_SNAP, refOf } from "../helpers/nfo.ts";
import { GOLDM_JAN, MCX_ROWS } from "../helpers/mcx.ts";
import { NOW, futConfig, reason, runFut } from "../helpers/futures.ts";

const ROOT = join(import.meta.dir, "..", "..");

/** A fully configured MCX GOLDM future that would PLACE on every gate but the contract one. */
const GOLDM_CTX: InstrumentContext = { ...GOLDM_JAN, marginPerLot: 90_000, marginAsOf: NOW.getTime() - 60_000, chartContractLtp: 130_000 };
const mcxConfig = { ...futConfig, symbol: "MCX:GOLDM1!", underlying: "GOLDM", lots: 1 };

describe("GATE 1 — the resolver loads NSE + NFO only", () => {
  it("TRADED_EXCHANGES is exactly NSE + NFO, and src/index.ts builds the resolver from it (MCX M7: tradedExchanges(the stored switch), = TRADED_EXCHANGES while MCX is off)", () => {
    expect([...TRADED_EXCHANGES]).toEqual(["NSE", "NFO"]);
    const index = readFileSync(join(ROOT, "src/index.ts"), "utf8");
    expect(index).toMatch(/import \{[^}]*\btradedExchanges\b[^}]*\} from "\.\/market\/segment\.ts"/);
    expect(index).not.toMatch(/const TRADED_EXCHANGES\s*=/); // one definition, the shared one
    expect(index).not.toMatch(/"MCX"/);
  });

  it("the resolver built from TRADED_EXCHANGES keeps no MCX futures contract (FUTCOM rows are dropped)", () => {
    // MCX M3b — buildResolver loads MCX FUTCOM rows when "MCX" is asked for; the gate is that the
    // production resolver is built from TRADED_EXCHANGES, which does not ask for it (M7 opens it).
    const r = buildResolver([...NFO_ROWS, ...MCX_ROWS], TRADED_EXCHANGES);
    expect(() => r.resolveFuture("GOLDM", "2026-12-04", 0)).toThrow();
    expect(() => r.resolveFuture("ZINC", "2026-12-04", 0)).toThrow();
    expect(() => r.byKey({ exchange: "MCX", token: "578779" })).toThrow();
    expect(() => r.resolveMcxFuture("GOLDM", "2026-12-04")).toThrow();
    expect(r.mcxMaster()).toBeNull();
    expect(r.resolveFuture("NIFTY", "2026-12-04", 0).symboltoken).toBe("58875"); // NFO unchanged
  });

  it("even with MCX loaded, the NFO name-only futures lookup never sees an MCX contract", () => {
    const r = buildResolver([...NFO_ROWS, ...MCX_ROWS], ["NSE", "NFO", "MCX"]);
    expect(() => r.resolveFuture("GOLDM", "2026-12-04", 0)).toThrow();
    expect(() => r.resolveFuture("ZINC", "2026-12-04", 0)).toThrow();
    expect(r.resolveFuture("NIFTY", "2026-12-04", 0).symboltoken).toBe("58875");
  });
});

describe("GATE 2 — the engine refuses any contract that is not NFO", () => {
  it("contractResolved(an MCX snapshot) is false", () => {
    expect(contractResolved(GOLDM_CTX, mcxConfig, "2026-12-01")).toBe(false);
    expect(contractResolved({ ...GOLDM_CTX, exchange: "NFO" }, mcxConfig, "2026-12-01")).toBe(true); // only the exchange differs
  });

  it("a fully configured MCX alert SKIPs contract_unresolved, for both sides and both lanes", () => {
    for (const action of ["BUY", "SELL"] as const) {
      for (const paper of [false, true]) {
        const d = runFut({
          signal: { symbol: "MCX:GOLDM1!", price: 130_000, action },
          market: { ltp: 130_000 },
          instrument: GOLDM_CTX,
          config: { ...mcxConfig, paperMode: paper },
          settings: { futLeverageCap: 100 },
        });
        expect(reason(d)).toBe("contract_unresolved");
      }
    }
  });
});

describe("GATE 3 — the dashboard offers only the NSE indices", () => {
  it("web/app/lib/futures.ts UNDERLYINGS is NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY", () => {
    const src = readFileSync(join(ROOT, "web/app/lib/futures.ts"), "utf8");
    const m = /export const UNDERLYINGS = \[([^\]]*)\] as const;/.exec(src);
    expect(m).not.toBeNull();
    expect(m![1]!.split(",").map((s) => s.trim().replace(/"/g, ""))).toEqual(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"]);
  });
});

describe("defence in depth — an MCX order is built only as LIMIT / SL-L, and refused unless fully vouched for (M6)", () => {
  const mcxReq = { symbol: "MCX:GOLDM1!", qty: 100, product: "MIS" as const, kind: "FUT" as const, exchange: "MCX" as const, mode: "paper" as const };

  it("MCX M6 — CURRENT_ORDER_POLICY builds MCX as LIMIT / SL-L / LIMIT / LIMIT (never MARKET; no rollover legs); a policy without an MCX one still refuses; NFO and equity are unchanged", () => {
    for (const p of [CURRENT_ORDER_POLICY, kindAwarePolicy(MARKET_SLM_LIMIT_POLICY, futuresOrderPolicy())]) {
      for (const side of ["LONG", "SHORT"] as const) {
        const r = { ...mcxReq, positionSide: side };
        if (p === CURRENT_ORDER_POLICY) {
          expect(p.entry({ ...r, quote: () => 130_000 }).kind).toBe("LIMIT");
          expect(p.stop({ ...r, level: 128_700 }).kind).toBe("STOPLOSS_LIMIT");
          expect(p.target({ ...r, level: 132_600 }).kind).toBe("LIMIT");
          expect(p.flatten({ ...r, quote: () => 130_000 }).kind).toBe("LIMIT");
        } else {
          expect(() => p.entry({ ...r, quote: () => 130_000 })).toThrow(/MCX/);
          expect(() => p.stop({ ...r, level: 128_700 })).toThrow(/MCX/);
          expect(() => p.target({ ...r, level: 132_600 })).toThrow(/MCX/);
          expect(() => p.flatten({ ...r, quote: () => 130_000 })).toThrow(/MCX/);
        }
        expect(() => p.rollExit!({ ...r, quote: () => 130_000 })).toThrow(/MCX/);
        expect(() => p.rollEntry!({ ...r, quote: () => 130_000 })).toThrow(/MCX/);
        // NFO (with or without the exchange) and equity still build.
        const nfo = { symbol: "NIFTY1!", qty: 65, product: "MIS" as const, kind: "FUT" as const, positionSide: side };
        expect(p.entry({ ...nfo, quote: () => 25_700 }).kind).toBe("LIMIT");
        expect(p.entry({ ...nfo, exchange: "NFO", quote: () => 25_700 })).toEqual(p.entry({ ...nfo, quote: () => 25_700 }));
        // Equity order-type swap — CURRENT's equity default is limit_sll (a LIMIT off the quote); the
        // legacy kindAwarePolicy(MARKET_SLM_LIMIT_POLICY, …) still builds a MARKET.
        expect(p.entry({ symbol: "RELIANCE", qty: 10, product: "MIS", positionSide: side, quote: () => 2500 }).kind).toBe(p === CURRENT_ORDER_POLICY ? "LIMIT" : "MARKET");
      }
    }
  });

  describe("the adapters refuse an MCX order they cannot vouch for before anything is sent or stored", () => {
    let api: MockSmartApi;
    let baseUrl: string;
    beforeAll(() => {
      api = new MockSmartApi();
      baseUrl = api.start();
    });
    afterAll(() => api.stop());
    beforeEach(() => {
      api.orders.length = 0;
      api.hits.length = 0;
    });

    const mcxRef = { exchange: "MCX" as const, token: GOLDM_JAN.token, tradingsymbol: GOLDM_JAN.tradingsymbol, tickSize: 1, kind: "FUT" as const, lotSize: 100 };
    const spec = (over: Partial<OrderSpec> = {}): OrderSpec => ({
      purpose: "entry", positionSide: "LONG", symbol: "MCX:GOLDM1!", qty: 100, product: "MIS", side: "BUY", kind: "LIMIT", limitPrice: 130_000, instrument: mcxRef, ...over,
    });

    it("AngelBroker (gate-shut resolver; a snapshot with no quantity unit): place and modify throw MCX_QTY_UNIT_UNKNOWN; no request reaches SmartAPI", async () => {
      const db = openDb(":memory:");
      const angel = new AngelBroker({
        rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", readMinIntervalMs: 0 }),
        resolver: buildResolver([...NFO_ROWS, ...MCX_ROWS], ["NSE", "NFO"]),
        ltpSource: { getLtp: () => 130_000 },
        db,
      });
      await expect(angel.placeOrder(spec())).rejects.toMatchObject({ errorcode: "MCX_QTY_UNIT_UNKNOWN" });
      await expect(angel.placeOrder(spec({ purpose: "flatten", side: "SELL", limitPrice: 129_800 }))).rejects.toMatchObject({ errorcode: "MCX_QTY_UNIT_UNKNOWN" });
      await expect(angel.modifyOrder("X1", spec({ purpose: "stop", side: "SELL", kind: "STOPLOSS_LIMIT", triggerPrice: 128_700, limitPrice: 128_000 }))).rejects.toMatchObject({ errorcode: "MCX_QTY_UNIT_UNKNOWN" });
      // With the unit, the ENTRY is still refused: the gate-shut master has no freeze quantity for it.
      await expect(angel.placeOrder(spec({ instrument: { ...mcxRef, qtyUnit: "units" } }))).rejects.toMatchObject({ errorcode: "MCX_FREEZE_UNKNOWN" });
      expect(api.hits.filter((h) => h.path.endsWith("/placeOrder") || h.path.endsWith("/modifyOrder"))).toEqual([]);
      // An NFO order still goes out.
      await angel.placeOrder({ ...spec({ symbol: "NIFTY1!", qty: 65, limitPrice: 25_700 }), instrument: refOf(NIFTY_SNAP) });
      expect(api.hits.filter((h) => h.path.endsWith("/placeOrder"))).toHaveLength(1);
      db.close();
    });

    it("PaperBroker (no contract facts; a snapshot with no quantity unit): place and modify throw MCX_QTY_UNIT_UNKNOWN; nothing is stored", async () => {
      const db = openDb(":memory:");
      const paper = new PaperBroker({ db, ltpSource: { getLtp: () => 130_000, onTick: () => () => {} }, slippageTicksFor: () => 1, tickSizeFor: () => 0.05, now: () => NOW });
      await expect(paper.placeOrder(spec({ mode: "paper" }))).rejects.toMatchObject({ errorcode: "MCX_QTY_UNIT_UNKNOWN" });
      await expect(paper.modifyOrder("paper-x", spec({ mode: "paper" }))).rejects.toMatchObject({ errorcode: "MCX_QTY_UNIT_UNKNOWN" });
      await expect(paper.placeOrder(spec({ mode: "paper", instrument: { ...mcxRef, qtyUnit: "units" } }))).rejects.toMatchObject({ errorcode: "MCX_FREEZE_UNKNOWN" });
      expect(paperOrdersRepo.listAll(db)).toEqual([]);
      paper.close();
      db.close();
    });
  });
});
