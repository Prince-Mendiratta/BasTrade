// T0b / F0 — live-canary guards and price math (pure).
//
// Equity: BUY LIMIT qty 1 at ≤ 0.9 × LTP and inside the stock's price band (lower circuit).
// NFO: BUY LIMIT 1 lot. NSE's Limit Price Protection rejects index-futures limits more than
// ±2% from the reference price, so "≤ 0.97 × LTP" would be REJECTED, not rest. The NFO canary
// instead sits between 1.0% and 1.9% below LTP (default 1.5%): inside LPP, far enough not to fill.

import { describe, it, expect } from "bun:test";
import {
  CanaryRefused,
  REGISTERED_STATIC_IP,
  assertCanaryQty,
  checkLiveGuards,
  equityLimitPrice,
  equityModifyPrice,
  equityStopLossPrices,
  fieldPaths,
  isCanaryWindow,
  makeCanaryTag,
  nfoLimitPrice,
} from "../../src/canary/canary.ts";

const IST = (local: string): Date => new Date(`${local}+05:30`);

describe("isCanaryWindow (09:20–15:00 IST, weekdays)", () => {
  it("opens at 09:20:00 and closes after 15:00:00 on a weekday", () => {
    expect(isCanaryWindow(IST("2026-11-30T09:19:59"))).toBe(false);
    expect(isCanaryWindow(IST("2026-11-30T09:20:00"))).toBe(true);
    expect(isCanaryWindow(IST("2026-11-30T15:00:00"))).toBe(true);
    expect(isCanaryWindow(IST("2026-11-30T15:00:01"))).toBe(false);
  });
  it("is closed at weekends", () => {
    expect(isCanaryWindow(IST("2026-11-28T11:00:00"))).toBe(false);
    expect(isCanaryWindow(IST("2026-11-29T11:00:00"))).toBe(false);
  });
});

describe("checkLiveGuards", () => {
  const ok = { confirmLive: true, now: () => IST("2026-11-30T10:00:00"), publicIp: async () => REGISTERED_STATIC_IP };

  it("passes when every guard holds", async () => {
    await checkLiveGuards(ok);
  });

  it("refuses without --confirm-live, before any network call", async () => {
    let called = false;
    const err = await checkLiveGuards({
      ...ok,
      confirmLive: false,
      publicIp: async () => {
        called = true;
        return REGISTERED_STATIC_IP;
      },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(CanaryRefused);
    expect((err as CanaryRefused).code).toBe("confirm_live_missing");
    expect(called).toBe(false);
  });

  it("refuses outside the window", async () => {
    const err = await checkLiveGuards({ ...ok, now: () => IST("2026-11-30T15:10:00") }).catch((e) => e);
    expect((err as CanaryRefused).code).toBe("outside_window");
  });

  it("refuses when the public IP is not the registered static IP, or cannot be determined", async () => {
    const a = await checkLiveGuards({ ...ok, publicIp: async () => "1.2.3.4" }).catch((e) => e);
    expect((a as CanaryRefused).code).toBe("ip_mismatch");
    const b = await checkLiveGuards({
      ...ok,
      publicIp: async () => {
        throw new Error("offline");
      },
    }).catch((e) => e);
    expect((b as CanaryRefused).code).toBe("ip_unknown");
  });

  it("the registered IP is the Azure static IP", () => {
    expect(REGISTERED_STATIC_IP).toBe("20.219.30.202");
  });
});

describe("equityLimitPrice", () => {
  it("is 0.9 × LTP rounded DOWN to the tick", () => {
    expect(equityLimitPrice({ ltp: 100, tick: 0.05, lowerCircuit: 80 })).toBe(90);
    expect(equityLimitPrice({ ltp: 101.37, tick: 0.05, lowerCircuit: 80 })).toBe(91.2);
    expect(equityLimitPrice({ ltp: 7.13, tick: 0.01, lowerCircuit: 5.7 })).toBe(6.41);
  });
  it("accepts a deeper fraction, never a shallower one", () => {
    expect(equityLimitPrice({ ltp: 100, tick: 0.05, lowerCircuit: 80, pct: 0.85 })).toBe(85);
    expect(() => equityLimitPrice({ ltp: 100, tick: 0.05, lowerCircuit: 80, pct: 0.95 })).toThrow(CanaryRefused);
  });
  it("aborts when the price would be below the lower circuit, or the band is unknown", () => {
    expect(() => equityLimitPrice({ ltp: 100, tick: 0.05, lowerCircuit: 95 })).toThrow(/price band/);
    expect(() => equityLimitPrice({ ltp: 100, tick: 0.05, lowerCircuit: undefined })).toThrow(/band/);
    expect(() => equityLimitPrice({ ltp: 100, tick: 0.05, lowerCircuit: 0 })).toThrow(/band/);
  });
  it("aborts on a junk LTP", () => {
    expect(() => equityLimitPrice({ ltp: 0, tick: 0.05, lowerCircuit: 0.01 })).toThrow(CanaryRefused);
    expect(() => equityLimitPrice({ ltp: Number.NaN, tick: 0.05, lowerCircuit: 1 })).toThrow(CanaryRefused);
  });
});

describe("equityModifyPrice", () => {
  it("lowers by 1% (tick-rounded down), else by one tick, staying inside the band", () => {
    expect(equityModifyPrice({ price: 90, tick: 0.05, lowerCircuit: 80 })).toBe(89.1);
    expect(equityModifyPrice({ price: 80.5, tick: 0.05, lowerCircuit: 80 })).toBe(80.45);
    expect(equityModifyPrice({ price: 80, tick: 0.05, lowerCircuit: 80 })).toBeNull();
  });
});

describe("nfoLimitPrice", () => {
  it("is offsetPct below LTP, rounded DOWN to the tick (tick from paise)", () => {
    expect(nfoLimitPrice({ ltp: 26000, tick: 0.1, offsetPct: 1.5 })).toBe(25610);
    expect(nfoLimitPrice({ ltp: 26123.45, tick: 0.1, offsetPct: 1.5 })).toBe(25731.5);
  });
  it("refuses offsets outside [1.0%, 1.9%] (fill risk below, LPP rejection above)", () => {
    expect(() => nfoLimitPrice({ ltp: 26000, tick: 0.1, offsetPct: 0.5 })).toThrow(CanaryRefused);
    expect(() => nfoLimitPrice({ ltp: 26000, tick: 0.1, offsetPct: 3 })).toThrow(/LPP/);
  });
  it("re-checks the rounded price is still inside the band", () => {
    // With a coarse tick the floor could push past 1.9%: refuse rather than send.
    expect(() => nfoLimitPrice({ ltp: 100, tick: 1, offsetPct: 1.9 })).toThrow(CanaryRefused);
  });
});

describe("makeCanaryTag", () => {
  it("is ≤ 20 alphanumeric chars, prefixed BTCANARY + mode letter + IST timestamp", () => {
    const e = makeCanaryTag("equity", IST("2026-11-30T10:15:30"));
    const f = makeCanaryTag("nfo", IST("2026-11-30T10:15:30"));
    expect(e).toBe("BTCANARYE1130101530");
    expect(f).toBe("BTCANARYF1130101530");
    expect(e.length).toBeLessThanOrEqual(20);
    expect(/^[A-Z0-9]+$/.test(e)).toBe(true);
  });
});

describe("assertCanaryQty", () => {
  it("caps equity at 1 share and NFO at exactly 1 lot", () => {
    expect(() => assertCanaryQty({ mode: "equity", qty: 1 })).not.toThrow();
    expect(() => assertCanaryQty({ mode: "equity", qty: 2 })).toThrow(CanaryRefused);
    expect(() => assertCanaryQty({ mode: "nfo", qty: 65, lotSize: 65 })).not.toThrow();
    expect(() => assertCanaryQty({ mode: "nfo", qty: 130, lotSize: 65 })).toThrow(CanaryRefused);
    expect(() => assertCanaryQty({ mode: "nfo", qty: 65, lotSize: 0 })).toThrow(CanaryRefused);
    expect(() => assertCanaryQty({ mode: "nfo", qty: 2000, lotSize: 2000 })).toThrow(CanaryRefused); // > sane lot cap
  });
});

describe("fieldPaths", () => {
  it("lists nested keys as sorted dot paths", () => {
    expect(fieldPaths({ b: 1, a: { y: 2, x: [{ k: 1 }] }, "user-id": "u" })).toEqual(["a.x[].k", "a.y", "b", "user-id"]);
    expect(fieldPaths(null)).toEqual([]);
  });
});

describe("isCanaryWindow — the NSE calendar (R3a/R3b cleanup)", () => {
  it("closed on a weekday NSE holiday (Christmas 2026, a Friday)", () => {
    expect(isCanaryWindow(new Date("2026-12-25T11:00:00+05:30"))).toBe(false);
    expect(isCanaryWindow(new Date("2026-12-24T11:00:00+05:30"))).toBe(true);
  });
});

describe("equityStopLossPrices (the equity SL-L probe: a SELL stop that cannot trigger)", () => {
  it("trigger ~3% below LTP rounded DOWN to the tick; limit = trigger - max(tick, 0.5% rounded up); both inside the band", () => {
    const p = equityStopLossPrices({ ltp: 800, tick: 0.05, lowerCircuit: 640 });
    expect(p.trigger).toBe(776);
    expect(p.limit).toBeCloseTo(772.1, 6);
    expect(p.trigger).toBeLessThan(800);
    expect((800 - p.trigger) / 800).toBeGreaterThanOrEqual(0.03 - 1e-9);
    expect(p.limit).toBeLessThan(p.trigger);
    for (const v of [p.trigger, p.limit]) expect(Math.abs(v / 0.05 - Math.round(v / 0.05))).toBeLessThan(1e-6);
  });

  it("a cheap stock: the gap is at least one tick", () => {
    const p = equityStopLossPrices({ ltp: 10, tick: 0.05, lowerCircuit: 8 });
    expect(p.trigger).toBeCloseTo(9.7, 6);
    expect(p.limit).toBeCloseTo(9.65, 6); // 0.5% of 9.70 = 0.0485 -> rounded up to one tick
  });

  it("refuses when the band is unknown, or too narrow for the stop and its limit", () => {
    expect(() => equityStopLossPrices({ ltp: 800, tick: 0.05, lowerCircuit: null })).toThrow(CanaryRefused);
    expect(() => equityStopLossPrices({ ltp: 800, tick: 0.05, lowerCircuit: 790 })).toThrow(/band/); // a 2%-ish band
    expect(() => equityStopLossPrices({ ltp: 800, tick: 0.05, lowerCircuit: 774 })).toThrow(/band/); // trigger fits, limit does not
  });

  it("refuses a junk LTP or tick", () => {
    expect(() => equityStopLossPrices({ ltp: 0, tick: 0.05, lowerCircuit: 1 })).toThrow(CanaryRefused);
    expect(() => equityStopLossPrices({ ltp: 800, tick: 0, lowerCircuit: 640 })).toThrow(CanaryRefused);
  });
});
