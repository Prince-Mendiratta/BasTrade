// Wave 2 F3 — what the trading LTP feed subscribes for futures (07 §2.1 "Static subscriptions",
// §3.3 "Feed"). Written BEFORE the implementation.
//
// Per enabled FUT symbol: the ACTIVE contract (resolveFuture with the symbol's roll days), the NEXT
// one after it (the roll target, so F8 has a warm price), and the band REFERENCE (spot → the NSE
// index token; chart_contract → the nearest contract, what NIFTY1! shows; traded → the active one).
// Plus every contract an open / pending position HOLDS — by its stored snapshot, even after a roll.
// Futures and index subscriptions are labelled by instrument key ("NFO:58875", "NSE:99926000");
// equity keeps its symbol label (unchanged). Deduplicated by exchangeType:token, equities first.

import { describe, it, expect } from "bun:test";
import { feedLabel, planFeedSubscriptions, SPOT_INDEX_TOKENS } from "../../src/broker/feedPlan.ts";
import { nfoResolver } from "../helpers/nfo.ts";

const resolver = nfoResolver();
const today = "2026-12-01";

describe("F3 feed plan", () => {
  it("labels: an instrument key string; the spot tokens are Angel's index tokens", () => {
    expect(feedLabel({ exchange: "NFO", token: "58875" })).toBe("NFO:58875");
    expect(SPOT_INDEX_TOKENS).toMatchObject({ NIFTY: "99926000", BANKNIFTY: "99926009" });
  });

  it("an equity-only book is unchanged: symbol labels, exchangeType 1", () => {
    const p = planFeedSubscriptions({ equities: [{ symbol: "RELIANCE", token: "2885" }], futures: [], held: [], today, resolver });
    expect(p).toEqual({ subscriptions: [{ symbol: "RELIANCE", token: "2885", exchangeType: 1 }], problems: [], alarms: [], unsupported: [] });
  });

  it("FUT bandRef traded: the active (Dec) and the next (Jan) contract on exchangeType 2", () => {
    const p = planFeedSubscriptions({ equities: [], futures: [{ symbol: "NIFTY1!", underlying: "NIFTY", bandRef: "traded" }], held: [], today, resolver });
    expect(p.subscriptions).toEqual([
      { symbol: "NFO:58875", token: "58875", exchangeType: 2 },
      { symbol: "NFO:54749", token: "54749", exchangeType: 2 },
    ]);
  });

  it("bandRef spot adds the NSE index (exchangeType 1); an underlying with no known index token is a problem, not a guess", () => {
    const p = planFeedSubscriptions({ equities: [], futures: [{ symbol: "NIFTY", underlying: "NIFTY", bandRef: "spot" }, { symbol: "FIN1!", underlying: "FINNIFTY", bandRef: "spot" }], held: [], today, resolver });
    expect(p.subscriptions).toContainEqual({ symbol: "NSE:99926000", token: "99926000", exchangeType: 1 });
    expect(p.problems.join("\n")).toMatch(/index token known for FINNIFTY/);
  });

  it("inside the roll window the active contract is the NEXT month; chart_contract keeps the near one (what NIFTY1! shows)", () => {
    // 24 Dec 2026: Dec expires 29 Dec → 3 trading days left (24, 28, 29; 25 Dec is a holiday) ≤ rollDays 3.
    const p = planFeedSubscriptions({ equities: [], futures: [{ symbol: "NIFTY1!", underlying: "NIFTY", rollDays: 3, bandRef: "chart_contract" }], held: [], today: "2026-12-24", resolver });
    expect(p.subscriptions.map((s) => s.symbol)).toEqual(["NFO:54749", "NFO:67118", "NFO:58875"]);
  });

  it("held contracts by their stored snapshot, even one the master no longer lists (after a roll / expiry)", () => {
    const p = planFeedSubscriptions({
      equities: [{ symbol: "RELIANCE", token: "2885" }],
      futures: [{ symbol: "NIFTY1!", underlying: "NIFTY", bandRef: "traded" }],
      held: [
        { symbol: "NIFTY1!", exchange: "NFO", token: "58875" }, // == the active one: deduplicated
        { symbol: "NIFTY1!", exchange: "NFO", token: "11111" }, // an old contract still held
        { symbol: "TCS", exchange: "NSE", token: "11536" }, // equity held: symbol label, as before
      ],
      today,
      resolver,
    });
    expect(p.subscriptions).toEqual([
      { symbol: "RELIANCE", token: "2885", exchangeType: 1 },
      { symbol: "NFO:58875", token: "58875", exchangeType: 2 },
      { symbol: "NFO:54749", token: "54749", exchangeType: 2 },
      { symbol: "NFO:11111", token: "11111", exchangeType: 2 },
      { symbol: "TCS", token: "11536", exchangeType: 1 },
    ]);
  });

  it("an unknown underlying, or a resolver without futures, is reported and skipped (never throws)", () => {
    const p = planFeedSubscriptions({ equities: [], futures: [{ symbol: "X1!", underlying: "NOPE", bandRef: "traded" }], held: [], today, resolver });
    expect(p.subscriptions).toEqual([]);
    expect(p.problems[0]).toMatch(/NOPE/);
    const q = planFeedSubscriptions({ equities: [], futures: [{ symbol: "NIFTY1!", underlying: "NIFTY" }], held: [], today, resolver: { resolve: resolver.resolve } });
    expect(q.problems[0]).toMatch(/no futures lookup/);
  });

  it("the last contract has no next one: the active one is still subscribed", () => {
    const p = planFeedSubscriptions({ equities: [], futures: [{ symbol: "NIFTY1!", underlying: "NIFTY", bandRef: "traded" }], held: [], today: "2027-02-01", resolver });
    expect(p.subscriptions.map((s) => s.symbol)).toEqual(["NFO:67118"]);
  });
});

describe("F4 — the feed plan with production's resolver (a class: methods use `this`)", () => {
  it("a DeferredResolver resolves FUT subscriptions too (no detached method call)", async () => {
    const { DeferredResolver } = await import("../../src/broker/deferredResolver.ts");
    const d = new DeferredResolver();
    d.set(nfoResolver());
    const p = planFeedSubscriptions({ equities: [], futures: [{ symbol: "NIFTY1!", underlying: "NIFTY", bandRef: "chart_contract" }], held: [], today, resolver: d });
    expect(p.problems).toEqual([]);
    expect(p.subscriptions.map((s) => s.symbol)).toEqual(["NFO:58875", "NFO:54749"]);
  });
});
