// T0b review C2–C6 — canary safety regressions, built on the reviewer's probe
// (/tmp/t0b-review/canaryprobe.ts): a scripted fake SmartAPI REST, a no-op sleep, no network.

import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REGISTERED_STATIC_IP,
  canaryExitCode,
  runCanary,
  type CanaryOptions,
  type CanaryRest,
} from "../../src/canary/canary.ts";
import type { Instrument, ScripMasterRow } from "../../src/broker/instruments.ts";

const NOW = new Date("2026-11-30T10:30:00+05:30");
const FRESH_FEED = "30-Nov-2026 10:29:55"; // IST, 5 s old
const out = mkdtempSync(join(tmpdir(), "bt-canary-safety-"));
process.on("exit", () => rmSync(out, { recursive: true, force: true }));

type Row = Record<string, unknown>;

interface Script {
  /** n = 1 for the first quote, 2 for the quote before the modify. */
  quote?: (n: number) => unknown;
  /** Order-book rows for the Nth getOrderBook call (1-based), given the call log so far. */
  book?: (n: number, calls: string[]) => Row[] | null;
  place?: () => unknown;
  cancel?: (body: Row) => unknown;
  modify?: () => unknown;
  onPlace?: () => void;
}

function harness(s: Script, opts: Partial<CanaryOptions> = {}, futures: ScripMasterRow[] = []) {
  const calls: string[] = [];
  const bodies: { path: string; body: Row }[] = [];
  const lines: string[] = [];
  let ob = 0;
  let qn = 0;
  const ac = new AbortController();
  const rest: CanaryRest = {
    async post<T>(path: string, body: unknown): Promise<T> {
      const p = path.split("/").filter(Boolean).pop()!;
      calls.push(p);
      bodies.push({ path: p, body: body as Row });
      if (p === "quote") {
        qn += 1;
        return (s.quote?.(qn) ?? { fetched: [{ symbolToken: "3045", ltp: 800, lowerCircuit: 640, upperCircuit: 960, exchFeedTime: FRESH_FEED }] }) as T;
      }
      if (p === "getOrderBook") {
        ob += 1;
        return (s.book ? s.book(ob, calls) : []) as T;
      }
      if (p === "placeOrder") {
        s.onPlace?.();
        return (s.place?.() ?? { orderid: "O1" }) as T;
      }
      if (p === "modifyOrder") return (s.modify?.() ?? { orderid: "O1" }) as T;
      if (p === "cancelOrder") return (s.cancel?.(body as Row) ?? { orderid: (body as Row).orderid }) as T;
      throw new Error(`unexpected ${p}`);
    },
  };
  const run = () =>
    runCanary(
      // The scripted book models ONE order: these tests cover the LIMIT path (the SL-L probe has its
      // own suite, tests/integration/canary.sll.test.ts, against the order-tracking mock).
      { mode: "equity", confirmLive: true, dryRun: false, symbol: "SBIN", settleMs: 1000, outDir: out, equityStopLimit: false, ...opts },
      {
        rest,
        captures: [],
        orderUpdates: { async start() {}, stop() {} },
        resolveEquity: () => ({ exchange: "NSE", tradingsymbol: "SBIN-EQ", symboltoken: "3045", tickSize: 0.05 }) as Instrument,
        futuresRows: () => futures,
        now: () => NOW,
        publicIp: async () => REGISTERED_STATIC_IP,
        secrets: [],
        log: (l) => lines.push(l),
        signal: ac.signal,
        sleep: async () => {},
      },
    );
  return { run, calls, bodies, lines, ac };
}

const open = (extra: Row = {}): Row => ({ orderid: "O1", ordertag: "x", orderstatus: "open", filledshares: "0", ...extra });

describe("C2 — a fill seen in the final check is reported as FILLED (exit 3)", () => {
  it("fill during the cancel → filled, loud square-off instructions", async () => {
    // Book reads: 1 preflight, 2 after place, 3 after modify, 4 final → complete.
    const h = harness({ book: (n) => (n === 1 ? [] : n >= 4 ? [open({ orderstatus: "complete", filledshares: "1", averageprice: 720 })] : [open()]) });
    const r = await h.run();
    expect(r.outcome.status).toBe("filled");
    expect(canaryExitCode(r.outcome.status)).toBe(3);
    expect(h.lines.join("\n")).toMatch(/FILLED/);
    expect(h.lines.join("\n")).toMatch(/square/i);
  });

  it("fill when the cancel call itself errored → still filled, not error", async () => {
    const h = harness({
      book: (n) => (n === 1 ? [] : n >= 4 ? [open({ orderstatus: "complete", filledshares: "1" })] : [open()]),
      cancel: () => {
        throw new Error("cancel rejected: order already complete");
      },
    });
    const r = await h.run();
    expect(r.outcome.status).toBe("filled");
    expect(canaryExitCode(r.outcome.status)).toBe(3);
  });

  it("a partial fill (filledshares > 0) on a cancelled order is still a fill", async () => {
    const h = harness({ book: (n) => (n === 1 ? [] : n >= 4 ? [open({ orderstatus: "cancelled", filledshares: "1" })] : [open()]) });
    const r = await h.run();
    expect(r.outcome.status).toBe("filled");
  });

  it("a partial fill seen right after placing: the remainder is cancelled and it reports filled", async () => {
    const h2 = harness({
      book: (n, calls) =>
        n === 1 ? [] : calls.includes("cancelOrder") ? [open({ orderstatus: "cancelled", filledshares: "1" })] : [open({ filledshares: "1" })],
    });
    const r2 = await h2.run();
    expect(r2.outcome.status).toBe("filled");
    expect(h2.calls).toContain("cancelOrder");
    expect(h2.calls).not.toContain("modifyOrder");
  });
});

describe("C3 — after an abort/error, cancel by orderId even if the book does not show it yet", () => {
  it("abort right after place, order not yet visible → cancel(O1) anyway; still invisible → open_order_remaining (exit 3)", async () => {
    let h: ReturnType<typeof harness>;
    h = harness({ onPlace: () => h.ac.abort(), book: () => [] });
    const r = await h.run();
    const cancels = h.bodies.filter((b) => b.path === "cancelOrder");
    expect(cancels.map((c) => c.body.orderid)).toContain("O1");
    expect(r.outcome.status).toBe("open_order_remaining");
    expect(canaryExitCode(r.outcome.status)).toBe(3);
    expect(r.outcome.openCanaryOrdersRemaining).toBe(-1);
  });

  it("abort right after place; after the blind cancel the book shows it cancelled → aborted, nothing open", async () => {
    let h: ReturnType<typeof harness>;
    h = harness({
      onPlace: () => h.ac.abort(),
      book: (_n, calls) => (calls.includes("cancelOrder") ? [open({ orderstatus: "cancelled" })] : []),
    });
    const r = await h.run();
    expect(h.bodies.filter((b) => b.path === "cancelOrder").map((c) => c.body.orderid)).toEqual(["O1"]);
    expect(r.outcome.status).toBe("aborted");
    expect(r.outcome.openCanaryOrdersRemaining).toBe(0);
  });
});

describe("C4 — refuse if a BTCANARY order is already open", () => {
  it("an open order tagged BTCANARY… from an earlier run blocks the place", async () => {
    const h = harness({ book: () => [{ orderid: "OLD", ordertag: "BTCANARYE1130102959", orderstatus: "open" }] });
    const r = await h.run();
    expect(r.outcome.status).toBe("refused");
    expect(r.outcome.errors.join(" ")).toMatch(/BTCANARY/);
    expect(h.calls).not.toContain("placeOrder");
  });

  it("a finished earlier canary does not block", async () => {
    const h = harness({
      book: (n, calls) => [
        { orderid: "OLD", ordertag: "BTCANARYE1130102959", orderstatus: "cancelled" },
        ...(n === 1 ? [] : [open({ orderstatus: calls.includes("cancelOrder") ? "cancelled" : "open" })]),
      ],
    });
    const r = await h.run();
    expect(r.outcome.status).toBe("ok");
    expect(h.calls[0]).toBe("quote");
    expect(h.calls[1]).toBe("getOrderBook"); // the preflight read happens before placeOrder
    expect(h.calls[2]).toBe("placeOrder");
  });
});

describe("C5 — the quote must be fresh and for our token", () => {
  it("refuses a quote whose exchFeedTime is more than 60 s old", async () => {
    const h = harness({ quote: () => ({ fetched: [{ symbolToken: "3045", ltp: 800, lowerCircuit: 640, exchFeedTime: "01-Jan-2020 10:00:00" }] }) });
    const r = await h.run();
    expect(r.outcome.status).toBe("refused");
    expect(r.outcome.errors.join(" ")).toMatch(/stale|old/i);
    expect(h.calls).not.toContain("placeOrder");
  });

  it("refuses a quote with no exchFeedTime", async () => {
    const h = harness({ quote: () => ({ fetched: [{ symbolToken: "3045", ltp: 800, lowerCircuit: 640 }] }) });
    expect((await h.run()).outcome.status).toBe("refused");
    expect(h.calls).not.toContain("placeOrder");
  });

  it("refuses when the quote does not contain our token (no silent fetched[0] fallback)", async () => {
    const h = harness({ quote: () => ({ fetched: [{ symbolToken: "9999", ltp: 800, lowerCircuit: 640, exchFeedTime: FRESH_FEED }] }) });
    const r = await h.run();
    expect(r.outcome.status).toBe("refused");
    expect(h.calls).not.toContain("placeOrder");
  });
});

// Review addendum — the modify is priced from a FRESH quote, re-checked for staleness and offset.
describe("C5 (extra) — a fresh quote before the modify", () => {
  const q = (ltp: number, feed = FRESH_FEED) => ({ fetched: [{ symbolToken: "3045", ltp, lowerCircuit: 640, upperCircuit: 960, exchFeedTime: feed }] });
  const book = (n: number, calls: string[]): Row[] => (n === 1 ? [] : [open({ orderstatus: calls.includes("cancelOrder") ? "cancelled" : "open" })]);

  it("equity: re-quotes before the modify; the modify stays ≤ 0.9 × the fresh LTP", async () => {
    const h = harness({ quote: (n) => (n === 1 ? q(800) : q(810)), book });
    const r = await h.run();
    expect(r.outcome.status).toBe("ok");
    expect(h.calls.filter((c) => c === "quote")).toHaveLength(2);
    expect(h.calls.lastIndexOf("quote")).toBeLessThan(h.calls.indexOf("modifyOrder"));
    const modify = Number(h.bodies.find((b) => b.path === "modifyOrder")!.body.price);
    expect(modify).toBe(712.8); // 1 % under the working 720, and ≤ 0.9 × 810
    expect(r.quoteBeforeModify?.ltp).toBe(810);
  });

  it("nfo: the modify is priced from the NEW LTP, not the one from before the place", async () => {
    const fut = [
      { token: "58875", symbol: "NIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "65" },
    ];
    const fq = (ltp: number) => ({ fetched: [{ symbolToken: "58875", ltp, exchFeedTime: FRESH_FEED }] });
    const h = harness({ quote: (n) => (n === 1 ? fq(26000) : fq(25950)), book }, { mode: "nfo", symbol: undefined }, fut);
    const r = await h.run();
    expect(r.outcome.status).toBe("ok");
    const place = Number(h.bodies.find((b) => b.path === "placeOrder")!.body.price);
    const modify = Number(h.bodies.find((b) => b.path === "modifyOrder")!.body.price);
    expect(place).toBe(25610); // 1.5 % under 26 000
    expect(modify).toBe(25495.8); // 1.75 % under the FRESH 25 950 (the stale LTP would give 25 545)
  });

  it("skips the modify (and cancels) if the market moved towards the working order", async () => {
    // Placed at 720; LTP drops to 780 → 720 is now 0.923 × LTP, above the 0.9 guard.
    const h = harness({ quote: (n) => (n === 1 ? q(800) : q(780)), book });
    const r = await h.run();
    expect(h.calls).not.toContain("modifyOrder");
    expect(h.calls).toContain("cancelOrder");
    expect(r.outcome.warnings.join(" ")).toMatch(/moved/i);
    expect(r.outcome.status).toBe("ok");
  });

  it("skips the modify (and cancels) if the fresh quote is stale", async () => {
    const h = harness({ quote: (n) => (n === 1 ? q(800) : q(800, "01-Jan-2020 10:00:00")), book });
    const r = await h.run();
    expect(h.calls).not.toContain("modifyOrder");
    expect(h.calls).toContain("cancelOrder");
    expect(r.outcome.warnings.join(" ")).toMatch(/stale|old/i);
  });
});

// Re-review M1 — the place call threw (Angel may still have accepted it), so there is no
// orderId; if nothing of ours is visible even after a re-read, the run must say UNKNOWN (exit 3),
// never "error" (exit 1).
describe("M1 — ambiguous place, nothing visible", () => {
  const TAG = "BTCANARYE1130103000"; // makeCanaryTag("equity", NOW)

  it("place throws and the book stays empty → re-read once, then open_order_remaining / -1 / exit 3", async () => {
    const h = harness({
      place: () => {
        throw new Error("socket hang up");
      },
      book: () => [],
    });
    const r = await h.run();
    expect(r.outcome.status).toBe("open_order_remaining");
    expect(r.outcome.openCanaryOrdersRemaining).toBe(-1);
    expect(canaryExitCode(r.outcome.status)).toBe(3);
    // preflight + final + the re-read after settleMs
    expect(h.calls.filter((c) => c === "getOrderBook")).toHaveLength(3);
    expect(h.lines.join("\n")).toMatch(/UNKNOWN|cannot be confirmed|check the Angel One order book/i);
  });

  it("place throws but the re-read finds our tagged order → it is cancelled by its id and verified", async () => {
    const h = harness({
      place: () => {
        throw new Error("socket hang up");
      },
      book: (n, calls) =>
        n <= 2 ? [] : [{ orderid: "O9", ordertag: TAG, orderstatus: calls.includes("cancelOrder") ? "cancelled" : "open", filledshares: "0" }],
    });
    const r = await h.run();
    expect(h.bodies.filter((b) => b.path === "cancelOrder").map((b) => b.body.orderid)).toEqual(["O9"]);
    expect(r.orderId).toBe("O9");
    expect(r.outcome.openCanaryOrdersRemaining).toBe(0);
    expect(r.outcome.status).toBe("error"); // the place error stands; nothing is left open
  });
});

// Re-review N1 — the abort names the signal that caused it.
describe("N1 — the abort reason names the signal", () => {
  for (const sig of ["SIGHUP", "SIGTERM", "SIGINT"]) {
    it(`${sig}`, async () => {
      let h: ReturnType<typeof harness>;
      h = harness({ onPlace: () => h.ac.abort(sig), book: (_n, calls) => (calls.includes("cancelOrder") ? [open({ orderstatus: "cancelled" })] : [open()]) });
      const r = await h.run();
      expect(r.outcome.status).toBe("aborted");
      expect(r.outcome.errors.join(" ")).toContain(sig);
      if (sig !== "SIGINT") expect(r.outcome.errors.join(" ")).not.toContain("SIGINT");
    });
  }
});

describe("C6 — live runs need --settle-ms ≥ 1000 (order book is 1 req/s)", () => {
  it("refuses a live run with settleMs 500 before any REST call", async () => {
    const h = harness({}, { settleMs: 500 });
    const r = await h.run();
    expect(r.outcome.status).toBe("refused");
    expect(r.outcome.errors.join(" ")).toMatch(/settle/);
    expect(h.calls).toEqual([]);
  });

  it("a dry run may settle faster", async () => {
    const h = harness({ book: (n, calls) => (n === 1 ? [] : [open({ orderstatus: calls.includes("cancelOrder") ? "cancelled" : "open" })]) }, { dryRun: true, confirmLive: false, settleMs: 10 });
    expect((await h.run()).outcome.status).toBe("ok");
  });
});

describe("canaryExitCode", () => {
  it("maps statuses to the documented exit codes", () => {
    expect(canaryExitCode("ok")).toBe(0);
    expect(canaryExitCode("error")).toBe(1);
    expect(canaryExitCode("refused")).toBe(2);
    expect(canaryExitCode("filled")).toBe(3);
    expect(canaryExitCode("open_order_remaining")).toBe(3);
    expect(canaryExitCode("rejected")).toBe(4);
    expect(canaryExitCode("aborted")).toBe(130);
  });
});
