// MCX M6 — the feed (exchangeType 5, the LTP divisor, subscriptions for the active / next / held MCX
// contracts, an unknown exchange never skipped silently), the margin cache (MCX quantity; the paper
// fallback × pointValue — marginCache.ts:101 was GOLDM 10× over) and OpenPosition.exchange.
// Written BEFORE the code.

import { describe, it, expect } from "bun:test";
import { ltpFrame } from "../../src/sim/mockAngelWs.ts";
import { ltpDivisor, parseLtpTick } from "../../src/broker/wsTick.ts";
import { EXCHANGE_TYPE, planFeedSubscriptions, type FeedPlanInput } from "../../src/broker/feedPlan.ts";
import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { AngelMarginSource, MarginCache } from "../../src/broker/marginCache.ts";
import { marginHealth } from "../../src/server/futuresView.ts";
import type { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import type { ContractSnapshot } from "../../src/engine/types.ts";
import { GOLDM_JAN, ZINC_DEC, loadMcxExcerpt, mcxTestCalendar } from "../helpers/mcx.ts";
import { NFO_ROWS, NIFTY_DEC } from "../helpers/nfo.ts";

const TODAY = "2026-12-03";
const mcxResolver = () => buildResolver([...NFO_ROWS, ...(loadMcxExcerpt() as ScripMasterRow[])], ["NSE", "NFO", "MCX"]);
const CRUDE_DEC = "576264"; // CRUDEOIL18DEC26FUT
const CRUDE_JAN = "580377"; // CRUDEOIL19JAN27FUT

describe("wsTick — exchangeType 5 (mcx_fo) and the LTP divisor", () => {
  it("MCX prices are paise ÷ 100 like NSE / NFO / BSE (02 §3); the divisor is per exchangeType", () => {
    for (const t of [1, 2, 3, 5]) expect(ltpDivisor(t)).toBe(100);
    const tick = parseLtpTick(ltpFrame(CRUDE_DEC, 600_050, 5));
    expect(tick).toMatchObject({ token: CRUDE_DEC, exchangeType: 5, ltp: 6000.5 });
    // GOLD at ₹1.3 lakh per 10 g fits the frame (13 million paise).
    expect(parseLtpTick(ltpFrame("495213", 13_000_000, 5))!.ltp).toBe(130_000);
  });

  it("an exchangeType with no known divisor (cde_fo 13 uses 10^7) yields NO price, never a wrong one", () => {
    expect(ltpDivisor(13)).toBeUndefined();
    expect(parseLtpTick(ltpFrame("1234", 600_000, 13))).toBeNull();
  });

  it("every exchange the feed plan subscribes has a divisor", () => {
    for (const t of Object.values(EXCHANGE_TYPE)) expect(ltpDivisor(t)).toBe(100);
    expect(EXCHANGE_TYPE.MCX).toBe(5);
  });
});

describe("the feed plan — MCX FUT symbols subscribe their active and next contracts on exchangeType 5", () => {
  const base = (over: Partial<FeedPlanInput> = {}): FeedPlanInput => ({ equities: [], futures: [], held: [], today: TODAY, resolver: mcxResolver(), ...over });

  it("MCX:CRUDEOIL1! → the active (Dec) and next (Jan) contract, labelled by key, exchangeType 5", () => {
    const plan = planFeedSubscriptions(base({ futures: [{ symbol: "MCX:CRUDEOIL1!", underlying: "CRUDEOIL", exchange: "MCX", mcxRule: { calendar: mcxTestCalendar } }] }));
    expect(plan.problems).toEqual([]);
    expect(plan.subscriptions).toEqual([
      { symbol: `MCX:${CRUDE_DEC}`, token: CRUDE_DEC, exchangeType: 5 },
      { symbol: `MCX:${CRUDE_JAN}`, token: CRUDE_JAN, exchangeType: 5 },
    ]);
  });

  it("a held MCX contract is subscribed by its snapshot (the M1 path), next to the enabled ones, deduplicated", () => {
    const plan = planFeedSubscriptions(base({
      futures: [{ symbol: "MCX:CRUDEOIL1!", underlying: "CRUDEOIL", exchange: "MCX", mcxRule: { calendar: mcxTestCalendar } }],
      held: [{ symbol: "MCX:CRUDEOIL1!", exchange: "MCX", token: CRUDE_DEC }, { symbol: "MCX:GOLDM1!", exchange: "MCX", token: GOLDM_JAN.token }],
    }));
    expect(plan.subscriptions.map((s) => s.symbol)).toEqual([`MCX:${CRUDE_DEC}`, `MCX:${CRUDE_JAN}`, `MCX:${GOLDM_JAN.token}`]);
    expect(plan.subscriptions.every((s) => s.exchangeType === 5)).toBe(true);
    expect(plan.alarms).toEqual([]);
  });

  it("bandRef spot is refused for MCX (no spot index): a P2 problem, the contracts still subscribe", () => {
    const plan = planFeedSubscriptions(base({ futures: [{ symbol: "MCX:CRUDEOIL1!", underlying: "CRUDEOIL", exchange: "MCX", bandRef: "spot", mcxRule: { calendar: mcxTestCalendar } }] }));
    expect(plan.problems).toHaveLength(1);
    expect(plan.problems[0]).toMatch(/MCX:CRUDEOIL1!.*spot/);
    expect(plan.subscriptions).toHaveLength(2);
  });

  it("an MCX symbol never falls onto the NFO lookup; with the gate shut (no MCX in the resolver) it is a P2 problem", () => {
    const shut = buildResolver([...NFO_ROWS, ...(loadMcxExcerpt() as ScripMasterRow[])], ["NSE", "NFO"]);
    const plan = planFeedSubscriptions(base({ resolver: shut, futures: [{ symbol: "MCX:CRUDEOIL1!", underlying: "CRUDEOIL", exchange: "MCX" }] }));
    expect(plan.subscriptions).toEqual([]);
    expect(plan.problems).toHaveLength(1);
    expect(plan.problems[0]).toMatch(/MCX:CRUDEOIL1!.*not loaded/);
  });

  it("a resolved contract on an exchange the feed cannot subscribe is a P1 (`unsupported`), NEVER skipped silently", () => {
    const odd = { tradingsymbol: "X", symboltoken: "999", tickSize: 1, exchange: "NCO", kind: "FUT", underlying: "CRUDEOIL", expiry: "2026-12-18", lotSize: 1 };
    const resolver = { resolve: () => { throw new Error("no"); }, resolveFuture: () => odd as never };
    const plan = planFeedSubscriptions(base({ resolver, futures: [{ symbol: "CRUDEOIL1!", underlying: "CRUDEOIL" }] }));
    expect(plan.subscriptions).toEqual([]);
    expect(plan.unsupported.join("\n")).toMatch(/CRUDEOIL1!: NCO:999.*cannot subscribe/);
    expect(plan.problems).toEqual([]);
    expect(plan.alarms).toEqual([]);
  });

  it("NFO is unchanged: NIFTY1! still plans its active + next contract on exchangeType 2", () => {
    const plan = planFeedSubscriptions(base({ futures: [{ symbol: "NIFTY1!", underlying: "NIFTY" }] }));
    expect(plan.subscriptions).toEqual([
      { symbol: "NFO:58875", token: "58875", exchangeType: 2 },
      { symbol: "NFO:54749", token: "54749", exchangeType: 2 },
    ]);
  });
});

describe("the margin cache — MCX quantity and the paper fallback × pointValue", () => {
  const cache = (fallbackPct = 15) => new MarginCache({ source: { marginForOneLot: async () => 1 }, now: () => 1_000, contracts: () => [], alert: () => {}, refreshMs: 0, fallbackPct });

  it("the paper fallback is one lot's NOTIONAL × pct: GOLDM 100 units × ₹130,000 × 0.1 = ₹13 lakh → 15% = ₹1.95 lakh (was 10× over)", () => {
    expect(cache().quoteFor(GOLDM_JAN, "paper", 130_000)).toMatchObject({ perLot: 100 * 130_000 * 0.1 * 0.15, source: "fallback" });
    // ZINC: 5 t at ₹300 / kg → pointValue 1000 per unit → ₹15 lakh notional.
    expect(cache().quoteFor(ZINC_DEC, "paper", 300)!.perLot).toBeCloseTo(5 * 300 * 1000 * 0.15, 6);
  });

  it("NFO is unchanged (lotSize × LTP × pct, the same float operations)", () => {
    expect(cache().quoteFor(NIFTY_DEC, "paper", 25_700)!.perLot).toBe(NIFTY_DEC.lotSize * 25_700 * (15 / 100));
  });

  it("an MCX snapshot without its pair (qtyUnit / pointValue unknown) gets NO fallback quote — the engine then fails closed", () => {
    const { qtyUnit: _q, pointValue: _p, ...bare } = GOLDM_JAN;
    expect(cache().quoteFor(bare as ContractSnapshot, "paper", 130_000)).toBeUndefined();
    expect(cache().quoteFor({ ...GOLDM_JAN, pointValue: null }, "paper", 130_000)).toBeUndefined();
    expect(cache().quoteFor(GOLDM_JAN, "live", 130_000)).toBeUndefined(); // live never uses the fallback
  });

  it("AngelMarginSource asks margin/v1/batch for ONE lot in broker quantity on MCX (GOLDM: qty 100, exchange MCX, LIMIT)", async () => {
    const bodies: unknown[] = [];
    const rest = { post: async (_path: string, body: unknown) => { bodies.push(body); return { totalMarginRequired: 95_000 }; } } as unknown as SmartApiRest;
    expect(await new AngelMarginSource(rest).marginForOneLot(GOLDM_JAN, "MIS")).toBe(95_000);
    expect(bodies[0]).toEqual({ positions: [{ exchange: "MCX", qty: 100, price: 0, productType: "INTRADAY", token: GOLDM_JAN.token, tradeType: "BUY", orderType: "LIMIT" }] });
    const { qtyUnit: _q, ...noUnit } = GOLDM_JAN;
    await expect(new AngelMarginSource(rest).marginForOneLot(noUnit as ContractSnapshot, "MIS")).rejects.toThrow(/MCX:578779/);
    expect(bodies).toHaveLength(1); // nothing asked with an unknown quantity
  });

  it("NFO's margin request is byte-identical (qty = lotSize in units)", async () => {
    const bodies: unknown[] = [];
    const rest = { post: async (_path: string, body: unknown) => { bodies.push(body); return { totalMarginRequired: 1 }; } } as unknown as SmartApiRest;
    await new AngelMarginSource(rest).marginForOneLot(NIFTY_DEC, "MIS");
    expect(bodies[0]).toEqual({ positions: [{ exchange: "NFO", qty: 65, price: 0, productType: "INTRADAY", token: "58875", tradeType: "BUY", orderType: "LIMIT" }] });
  });
});

describe("MCX margin health on /api/metrics — each contract row names its exchange", () => {
  it("an MCX contract shows with exchange MCX, an NFO one with NFO", () => {
    const h = marginHealth({ contracts: [NIFTY_DEC, GOLDM_JAN], quote: () => ({ perLot: 1, asOf: 0, source: "angel" }), nowMs: 60_000, maxAgeS: 600, fallbackPct: 15 });
    expect(h.contracts.map((c) => [c.contract, c.exchange])).toEqual([["NIFTY29DEC26FUT", "NFO"], ["GOLDM05JAN27FUT", "MCX"]]);
  });
});
