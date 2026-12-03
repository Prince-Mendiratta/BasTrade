// MCX M7 — F1 from the MCX golden days (docs/runbooks/mcx-sim-report.md): the feed plan and the alert worker
// must agree on which contract is "the chart" for bandRef chart_contract. The worker prices the band with
// resolveMcxEntry(...).chart — TradingView's series: the nth UNEXPIRED contract (or the explicit one). The
// feed plan subscribed resolveMcxFuture(nth 1), OUR roll-aware pick: on a roll or a tender-block day the
// two differ, the chart contract was never priced, and every chart_contract MCX alert SKIPped
// band_ref_unavailable. Written BEFORE the fix.

import { describe, it, expect } from "bun:test";
import { planFeedSubscriptions, type FeedPlanInput } from "../../src/broker/feedPlan.ts";
import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";
import { mcxChartContract, resolveMcxEntry } from "../../src/broker/mcxInstruments.ts";
import { loadMcxExcerpt, mcxTestCalendar } from "../helpers/mcx.ts";

const RES = buildResolver(loadMcxExcerpt() as unknown as ScripMasterRow[], ["NSE", "NFO", "MCX"]);
const plan = (today: string, symbol: string, underlying: string, rule: Record<string, unknown> = {}) =>
  planFeedSubscriptions({
    equities: [], held: [], today, resolver: RES,
    futures: [{ symbol, underlying, exchange: "MCX", bandRef: "chart_contract", mcxRule: { calendar: mcxTestCalendar, ...rule } }],
  });
const tokens = (p: ReturnType<typeof plan>) => p.subscriptions.map((s) => s.token);

describe("F1 — the chart contract the feed subscribes is the one the worker reads", () => {
  it("CRUDEOIL on its Dec contract's expiry day (18 Dec): we trade Jan, TradingView's CRUDEOIL1! still shows Dec — both subscribed", () => {
    const entry = resolveMcxEntry(RES, { symbol: "MCX:CRUDEOIL1!", kind: "FUT", underlying: "CRUDEOIL" }, "2026-12-18", mcxTestCalendar);
    expect(entry.contract.symboltoken).toBe("580377"); // Jan: the Dec contract's roll day
    expect(entry.chart?.symboltoken).toBe("576264"); // Dec: unexpired on its expiry day
    const p = plan("2026-12-18", "MCX:CRUDEOIL1!", "CRUDEOIL");
    expect(p.problems).toEqual([]);
    expect(tokens(p)).toContain("576264");
    expect(tokens(p)).toContain("580377");
  });

  it("GOLDM inside Angel's pre-tender block (23 Dec): we trade Feb, the chart is Jan — Jan subscribed", () => {
    const entry = resolveMcxEntry(RES, { symbol: "MCX:GOLDM1!", kind: "FUT", underlying: "GOLDM" }, "2026-12-23", mcxTestCalendar);
    expect(entry.contract.symboltoken).toBe("581880");
    expect(entry.chart?.symboltoken).toBe("578779");
    expect(tokens(plan("2026-12-23", "MCX:GOLDM1!", "GOLDM"))).toContain("578779");
  });

  it("a 2! chart: the 2nd unexpired contract (as the worker)", () => {
    const entry = resolveMcxEntry(RES, { symbol: "MCX:CRUDEOIL2!", kind: "FUT", underlying: "CRUDEOIL" }, "2026-12-18", mcxTestCalendar);
    expect(tokens(plan("2026-12-18", "MCX:CRUDEOIL2!", "CRUDEOIL", { nth: 2 }))).toContain(entry.chart!.symboltoken);
  });

  it("mcxChartContract is the one definition (resolveMcxEntry's chart = it)", () => {
    for (const [d, u] of [["2026-12-18", "CRUDEOIL"], ["2026-12-23", "GOLDM"], ["2026-12-09", "NATURALGAS"]] as const) {
      const entry = resolveMcxEntry(RES, { symbol: `MCX:${u}1!`, kind: "FUT", underlying: u }, d, mcxTestCalendar);
      expect(mcxChartContract(RES.mcxMaster()!, u, d, {})?.symboltoken).toBe(entry.chart?.symboltoken);
    }
  });
});
