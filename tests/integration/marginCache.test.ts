// Wave 2 F4 B3 — the margin-per-lot cache, refreshed OFF the hot path (07 §3.4 item 1). Written BEFORE the code.
//
//   • AngelMarginSource: POST margin/v1/batch (verified on SmartAPI's docs page; qty semantics and
//     whether the total includes exposure are PENDING the F0 canary) for ONE lot of the contract.
//   • MarginCache: refresh() fetches every configured contract; get() is a memory read (the worker's
//     hot path never waits on I/O). A failed refresh keeps the last value (it ages: the engine fails
//     closed past futMarginMaxAgeS) and pages P1 margin_refresh_failed once per episode.
//   • Fallback (paper ONLY, flagged): with no Angel quote, a paper entry may size its margin at a
//     conservative % of the notional (default 15%; NIFTY's real figure is ~11.4%). Live never does.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { AngelMarginSource, MarginCache, DEFAULT_FUT_MARGIN_FALLBACK_PCT } from "../../src/broker/marginCache.ts";
import { MockSmartApi } from "../helpers/mockSmartApi.ts";
import { NIFTY_DEC, NIFTY_JAN } from "../helpers/nfo.ts";

let api: MockSmartApi;
let baseUrl: string;
beforeAll(() => {
  api = new MockSmartApi();
  baseUrl = api.start();
});
afterAll(() => api.stop());
beforeEach(() => {
  api.hits.length = 0;
  api.marginPerUnit.clear();
  api.marginDown = false;
});
const rest = () => new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", readMinIntervalMs: 0 });

describe("AngelMarginSource", () => {
  it("asks margin/v1/batch for ONE lot (qty in units, price 0, LIMIT BUY) and reads totalMarginRequired", async () => {
    api.marginPerUnit.set("58875", 2_923.08); // ≈ ₹1.9 L per 65-unit lot
    const m = await new AngelMarginSource(rest()).marginForOneLot(NIFTY_DEC, "MIS");
    expect(m).toBeCloseTo(65 * 2_923.08, 6);
    const hit = api.hits.find((h) => h.path.endsWith("/margin/v1/batch"))!;
    expect(hit.body).toEqual({ positions: [{ exchange: "NFO", qty: 65, price: 0, productType: "INTRADAY", token: "58875", tradeType: "BUY", orderType: "LIMIT" }] });
  });
  it("a missing / non-positive total is an error (never a 0 margin)", async () => {
    await expect(new AngelMarginSource(rest()).marginForOneLot(NIFTY_DEC, "MIS")).rejects.toThrow(/margin/);
  });
});

describe("MarginCache", () => {
  let clock = 1_000_000;
  const alerts: string[] = [];
  const make = (contracts = [NIFTY_DEC, NIFTY_JAN]) =>
    new MarginCache({ source: new AngelMarginSource(rest()), now: () => clock, contracts: () => contracts, alert: (code) => alerts.push(code), refreshMs: 0 });
  beforeEach(() => {
    clock = 1_000_000;
    alerts.length = 0;
  });

  it("refresh() fills every contract; get() is a synchronous memory read with its asOf", async () => {
    api.marginPerUnit.set("58875", 2_900);
    api.marginPerUnit.set("54749", 3_000);
    const c = make();
    expect(c.get(NIFTY_DEC)).toBeUndefined();
    await c.refresh();
    expect(c.get(NIFTY_DEC)).toEqual({ perLot: 65 * 2_900, asOf: 1_000_000, source: "angel" });
    expect(c.get(NIFTY_JAN)!.perLot).toBe(65 * 3_000);
  });

  it("a failed refresh keeps the last value with its OLD asOf (the engine ages it out) and pages P1 once per episode", async () => {
    api.marginPerUnit.set("58875", 2_900);
    const c = make([NIFTY_DEC]);
    await c.refresh();
    api.marginDown = true;
    clock += 300_000;
    await c.refresh();
    await c.refresh();
    expect(c.get(NIFTY_DEC)).toEqual({ perLot: 65 * 2_900, asOf: 1_000_000, source: "angel" });
    expect(alerts).toEqual(["margin_refresh_failed"]);
    api.marginDown = false;
    clock += 300_000;
    await c.refresh();
    expect(c.get(NIFTY_DEC)!.asOf).toBe(1_600_000);
    api.marginDown = true;
    await c.refresh();
    expect(alerts).toEqual(["margin_refresh_failed", "margin_refresh_failed"]); // a new episode
  });

  it("the paper fallback: no Angel quote → notional × 15% (flagged), live → undefined (fail closed)", () => {
    const c = make([NIFTY_DEC]);
    expect(DEFAULT_FUT_MARGIN_FALLBACK_PCT).toBe(15);
    expect(c.quoteFor(NIFTY_DEC, "live", 25_700)).toBeUndefined();
    expect(c.quoteFor(NIFTY_DEC, "paper", 25_700)).toEqual({ perLot: 65 * 25_700 * 0.15, asOf: clock, source: "fallback" });
    expect(c.quoteFor(NIFTY_DEC, "paper", Number.NaN)).toBeUndefined(); // no price, no fallback
  });

  it("with an Angel quote both lanes use it (even a stale one: the engine judges its age)", async () => {
    api.marginPerUnit.set("58875", 2_900);
    const c = make([NIFTY_DEC]);
    await c.refresh();
    clock += 3_600_000;
    expect(c.quoteFor(NIFTY_DEC, "paper", 25_700)).toEqual({ perLot: 65 * 2_900, asOf: 1_000_000, source: "angel" });
    expect(c.quoteFor(NIFTY_DEC, "live", 25_700)!.source).toBe("angel");
  });

  it("start() refreshes on its own timer (unref'd); stop() clears it", async () => {
    api.marginPerUnit.set("58875", 2_900);
    const c = new MarginCache({ source: new AngelMarginSource(rest()), now: () => clock, contracts: () => [NIFTY_DEC], alert: () => {}, refreshMs: 20 });
    c.start();
    await Bun.sleep(80);
    c.stop();
    expect(c.get(NIFTY_DEC)).toBeDefined();
    const n = api.hits.length;
    await Bun.sleep(60);
    expect(api.hits.length).toBe(n);
  });
});
