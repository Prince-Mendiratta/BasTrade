// R4 review HIGH-1 — failures that used to be log-only now page. A repeating background failure
// (the supervisor pass, the order poller) pages after `threshold` consecutive failures OR when
// nothing has succeeded for `maxSilentMs`, only while `active()` (market hours), once per episode
// with a re-page every `realertMs`; a success ends the episode. A per-key throttle keeps tick-level
// P1s (square-off / exit-watchdog / paper-lapse errors) from writing an audit row every 15 s.

import { describe, it, expect } from "bun:test";
import { failurePager, Throttle } from "../../src/notify/failureStreak.ts";

function pager(active = true) {
  let t = 1_000_000;
  const pages: { kind: string; payload: Record<string, unknown> }[] = [];
  let on = active;
  const p = failurePager({ kind: "supervisor_failing", alert: (kind, payload) => pages.push({ kind, payload }), now: () => t, active: () => on, threshold: 3, maxSilentMs: 60_000, realertMs: 600_000 });
  return { p, pages, advance: (ms: number) => (t += ms), setActive: (v: boolean) => (on = v) };
}

describe("failurePager", () => {
  it("pages after 3 consecutive failures (the R10 'Failed to parse JSON' every pass)", () => {
    const s = pager();
    s.p.onError(new Error("Failed to parse JSON"));
    s.p.onError(new Error("Failed to parse JSON"));
    expect(s.pages).toHaveLength(0);
    s.p.onError(new Error("Failed to parse JSON"));
    expect(s.pages).toEqual([{ kind: "supervisor_failing", payload: expect.objectContaining({ consecutive: 3, message: "Failed to parse JSON" }) }]);
  });

  it("pages when nothing succeeded for more than 60 s, even before 3 failures", () => {
    const s = pager();
    s.advance(61_000);
    s.p.onError(new Error("slow"));
    expect(s.pages).toHaveLength(1);
    expect(s.pages[0]!.payload).toMatchObject({ consecutive: 1, sinceLastSuccessS: 61 });
  });

  it("once per episode, re-paged every 10 min while it lasts; a success ends the episode", () => {
    const s = pager();
    for (let i = 0; i < 6; i += 1) s.p.onError(new Error("x"));
    expect(s.pages).toHaveLength(1);
    s.advance(600_000);
    s.p.onError(new Error("x"));
    expect(s.pages).toHaveLength(2);
    s.p.onSuccess();
    for (let i = 0; i < 2; i += 1) s.p.onError(new Error("x"));
    expect(s.pages).toHaveLength(2);
    s.p.onError(new Error("x"));
    expect(s.pages).toHaveLength(3); // a new episode
  });

  it("outside market hours it counts but does not page; it pages on the first failure once active", () => {
    const s = pager(false);
    for (let i = 0; i < 5; i += 1) s.p.onError(new Error("night"));
    expect(s.pages).toHaveLength(0);
    s.setActive(true);
    s.p.onError(new Error("morning"));
    expect(s.pages).toHaveLength(1);
    expect(s.pages[0]!.payload.consecutive).toBe(6);
  });
});

describe("Throttle", () => {
  it("allows a key once per window", () => {
    let t = 0;
    const th = new Throttle(600_000, () => t);
    expect(th.allow("squareoff_error")).toBe(true);
    expect(th.allow("squareoff_error")).toBe(false);
    expect(th.allow("exit_watchdog_error")).toBe(true);
    t += 600_000;
    expect(th.allow("squareoff_error")).toBe(true);
  });
});
