// v2 Batch D — pure helpers behind the Latency / Trace screen (app/lib/latency.ts).
// All core durations arrive in microseconds; the screen shows ms (or s).

import { describe, test, expect } from "vitest";
import {
  formatUs,
  alertSide,
  describeOutcome,
  clockStatus,
  waterfall,
  stageLabel,
  orderStages,
} from "@/lib/latency";
import type { CoreClockHealth, CoreTimelineEvent } from "@/server/core-data";

describe("formatUs", () => {
  test("picks a readable unit and precision", () => {
    expect(formatUs(null)).toBe("—");
    expect(formatUs(undefined)).toBe("—");
    expect(formatUs(0)).toBe("0.00 ms");
    expect(formatUs(420)).toBe("0.42 ms");
    expect(formatUs(4_200)).toBe("4.2 ms");
    expect(formatUs(120_400)).toBe("120 ms");
    expect(formatUs(2_500_000)).toBe("2.50 s");
    expect(formatUs(-1_500)).toBe("-1.5 ms");
  });
});

describe("alertSide", () => {
  test("BUY opens a long, SELL opens a short", () => {
    expect(alertSide("BUY")).toBe("LONG");
    expect(alertSide("sell")).toBe("SHORT");
    expect(alertSide(null)).toBeNull();
    expect(alertSide("HOLD")).toBeNull();
  });
});

describe("describeOutcome", () => {
  test("PLACE → Placed", () => {
    expect(describeOutcome({ status: 200, decision: "PLACE", reason: null })).toEqual({
      tone: "placed",
      label: "Placed",
      detail: null,
    });
  });

  test("SKIP → Skipped with the reason in trader words", () => {
    expect(describeOutcome({ status: 200, decision: "SKIP", reason: "stopped_out_today" })).toEqual({
      tone: "skipped",
      label: "Skipped",
      detail: "Stopped out today",
    });
    expect(describeOutcome({ status: 200, decision: "SKIP", reason: "side_not_allowed" }).detail).toBe(
      "Side switched off",
    );
    // An unknown reason is shown as-is rather than hidden.
    expect(describeOutcome({ status: 200, decision: "SKIP", reason: "new_rule" }).detail).toBe("new_rule");
  });

  test("a refused request (4xx) → Rejected", () => {
    expect(describeOutcome({ status: 401, decision: null, reason: "bad_secret" })).toEqual({
      tone: "rejected",
      label: "Rejected",
      detail: "Wrong webhook secret",
    });
  });

  test("a server error → Error; no reply → No reply", () => {
    expect(describeOutcome({ status: 500, decision: null, reason: null }).tone).toBe("error");
    expect(describeOutcome(null)).toEqual({ tone: "pending", label: "No reply", detail: null });
  });
});

const CLOCK: CoreClockHealth = {
  checkedAt: "2026-11-28T03:00:00.000Z",
  source: "chrony",
  ntpEnabled: true,
  ntpSynchronized: true,
  offsetUs: 150,
  error: null,
  driftUs: 300,
};

describe("clockStatus", () => {
  test("synced with small drift → ok", () => {
    expect(clockStatus(CLOCK)).toEqual({ level: "ok", warnings: [] });
  });

  test("drift above 5 ms → warning that names the drift", () => {
    const s = clockStatus({ ...CLOCK, driftUs: -7_000 });
    expect(s.level).toBe("warn");
    expect(s.warnings.join(" ")).toMatch(/7\.0 ms/);
  });

  test("NTP not synchronised → warning", () => {
    const s = clockStatus({ ...CLOCK, ntpSynchronized: false });
    expect(s.level).toBe("warn");
    expect(s.warnings.join(" ")).toMatch(/not synchron/i);
  });

  test("offset from NTP above 5 ms → warning", () => {
    expect(clockStatus({ ...CLOCK, offsetUs: 9_000 }).level).toBe("warn");
  });

  test("no reading yet / no source → unknown", () => {
    expect(clockStatus(null).level).toBe("unknown");
    expect(clockStatus({ ...CLOCK, source: "none", ntpSynchronized: null, offsetUs: null }).level).toBe(
      "unknown",
    );
  });
});

function ev(stage: string, sinceStartUs: number, durUs: number | null = null, seq = 0): CoreTimelineEvent {
  return {
    seq,
    stage,
    tsUs: 1_000_000 + sinceStartUs,
    at: "2026-11-28T04:00:00.000Z",
    durUs,
    sinceStartUs,
    sincePrevUs: 0,
    attrs: null,
  };
}

describe("waterfall", () => {
  test("a timed stage spans [end − duration, end]; an instant is a tick at its offset", () => {
    const rows = waterfall([ev("webhook.received", 0), ev("decide.end", 1_000, 400), ev("webhook.response", 2_000)]);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ stage: "webhook.received", leftPct: 0, widthPct: 0, later: false });
    expect(rows[1]!.leftPct).toBeCloseTo(30);
    expect(rows[1]!.widthPct).toBeCloseTo(20);
    expect(rows[2]!.leftPct).toBeCloseTo(100);
  });

  test("a measured stage that started before the alert arrived is clipped at 0 and flagged", () => {
    const rows = waterfall([ev("webhook.received", 0), ev("tv.delivery", 10, 900_000), ev("webhook.response", 2_000)]);
    const tv = rows.find((r) => r.stage === "tv.delivery")!;
    expect(tv.leftPct).toBe(0);
    expect(tv.clippedStart).toBe(true);
  });

  test("stages long after the hot path (fills, exits) are pinned as 'later' and don't squash the scale", () => {
    const rows = waterfall(
      [ev("webhook.received", 0), ev("webhook.response", 2_000), ev("position.closed", 3_600_000_000)],
      { windowUs: 60_000_000 },
    );
    expect(rows[1]!.leftPct).toBeCloseTo(100);
    const closed = rows[2]!;
    expect(closed.later).toBe(true);
    expect(closed.leftPct).toBe(100);
  });

  test("empty → empty", () => {
    expect(waterfall([])).toEqual([]);
  });
});

describe("stage labels + ordering", () => {
  test("known stages get trader words; unknown stages pass through", () => {
    expect(stageLabel("tv.delivery")).toMatch(/TradingView/);
    expect(stageLabel("protect.sl.ack")).toMatch(/stop-loss/i);
    expect(stageLabel("made.up")).toBe("made.up");
  });

  test("orderStages puts the alert's path first, then the rest alphabetically", () => {
    expect(orderStages(["zeta.x", "decide.end", "tv.delivery", "alpha.y", "webhook.total"])).toEqual([
      "tv.delivery",
      "decide.end",
      "webhook.total",
      "alpha.y",
      "zeta.x",
    ]);
  });
});

describe("coreErrorMessage", () => {
  test("a down / failing core reads as 'can't reach'; other errors keep their message", async () => {
    const { coreErrorMessage } = await import("@/lib/latency");
    expect(coreErrorMessage(new TypeError("fetch failed"))).toMatch(/can't reach the trading core/i);
    expect(coreErrorMessage(new Error("core request failed (502)"))).toMatch(/can't reach/i);
    expect(coreErrorMessage(new Error("trace_not_found"))).toMatch(/no longer stored/i);
    expect(coreErrorMessage(new Error("unauthorized"))).toMatch(/sign in again/i);
    expect(coreErrorMessage(new Error("invalid_trace_id"))).toBe("invalid_trace_id");
  });
});
