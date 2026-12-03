// MCX M9a — MCX candle fetch planning (pure) and the chunked, paced fetcher (injected transport).
//
// Facts (02-angel-tradingview-mcx.md §6): getCandleData takes exchange "MCX"; a ONE_MINUTE request
// is capped at 8,000 rows, about 9 MCX trading days of 09:00–23:55 (not the documented 30); there
// is NO history for expired contracts. Hermetic: no network — the transport is a fake.

import { describe, it, expect } from "bun:test";
import type { Candle, CandleDataRequest } from "../../src/broker/candles.ts";
import {
  MCX_EXPIRED_HISTORY,
  MCX_MAX_ROWS_PER_REQUEST,
  fetchMcxCandles,
  makeMcxCandleSource,
  planMcxFetches,
  trimToSession,
  sessionRows,
  type McxSession,
} from "../../src/backtest/mcxCandles.ts";
import { CRUDE_JAN } from "../helpers/mcxBacktest.ts";

const WINTER: McxSession = { open: "09:00", close: "23:55" };
/** Weekdays trade 09:00–23:55; weekends are closed. */
const weekdays = (date: string): McxSession | null => {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6 ? null : WINTER;
};

/** Every weekday in [from, to]. */
function weekdaysIn(from: string, to: string): string[] {
  const out: string[] = [];
  for (let ms = Date.parse(`${from}T00:00:00Z`); ms <= Date.parse(`${to}T00:00:00Z`); ms += 86_400_000) {
    const d = new Date(ms).toISOString().slice(0, 10);
    if (weekdays(d)) out.push(d);
  }
  return out;
}

/** One 1-minute candle per minute of `date`'s session (09:00..23:55 inclusive). */
function sessionCandles(date: string, s: McxSession = WINTER, px = 8000): Candle[] {
  const [oh, om] = s.open.split(":").map(Number);
  const [ch, cm] = s.close.split(":").map(Number);
  const out: Candle[] = [];
  for (let m = oh! * 60 + om!; m <= ch! * 60 + cm!; m++) {
    const hh = String(Math.floor(m / 60)).padStart(2, "0");
    const mm = String(m % 60).padStart(2, "0");
    out.push({ timestamp: `${date}T${hh}:${mm}:00+05:30`, open: px, high: px, low: px, close: px, volume: 1 });
  }
  return out;
}

describe("sessionRows — bars a session can return", () => {
  it("09:00–23:55 at ONE_MINUTE is 896 bars (both ends counted: an upper bound)", () => {
    expect(sessionRows(WINTER, "ONE_MINUTE")).toBe(896);
  });
  it("the US-summer 09:00–23:30 day is 871; an evening-only 17:00–23:55 day is 416", () => {
    expect(sessionRows({ open: "09:00", close: "23:30" }, "ONE_MINUTE")).toBe(871);
    expect(sessionRows({ open: "17:00", close: "23:55" }, "ONE_MINUTE")).toBe(416);
  });
  it("FIVE_MINUTE divides the span", () => {
    expect(sessionRows(WINTER, "FIVE_MINUTE")).toBe(180);
  });
});

describe("planMcxFetches — chunks under the 8,000-row cap (no network)", () => {
  it("the cap is 8,000 rows per ONE_MINUTE request", () => {
    expect(MCX_MAX_ROWS_PER_REQUEST).toBe(8000);
  });

  it("covers the FULL MCX session per date: 09:00 on the first date to the close on the last", () => {
    const plan = planMcxFetches({ dates: ["2026-12-01"], sessionOf: weekdays });
    expect(plan.windows).toEqual([{ fromdate: "2026-12-01 09:00", todate: "2026-12-01 23:55", dates: ["2026-12-01"], plannedRows: 896 }]);
  });

  it("a month of crude (23 weekdays) packs into windows of at most 8 full days (8 × 896 = 7,168 ≤ 8,000)", () => {
    const dates = weekdaysIn("2026-12-01", "2026-12-31");
    expect(dates).toHaveLength(23);
    const plan = planMcxFetches({ dates, sessionOf: weekdays });
    for (const w of plan.windows) expect(w.plannedRows).toBeLessThanOrEqual(8000);
    expect(plan.windows.flatMap((w) => w.dates)).toEqual(dates);
    expect(plan.windows.map((w) => w.dates.length)).toEqual([8, 8, 7]);
  });

  it("weekends inside a window cost no rows; holidays the session table omits cost none either", () => {
    // Mon 7 Dec .. Wed 16 Dec: 8 weekdays, the weekend between them is free.
    const plan = planMcxFetches({ dates: weekdaysIn("2026-12-07", "2026-12-16"), sessionOf: weekdays });
    expect(plan.windows).toHaveLength(1);
    expect(plan.windows[0]).toMatchObject({ fromdate: "2026-12-07 09:00", todate: "2026-12-16 23:55", plannedRows: 8 * 896 });
  });

  it("days BETWEEN needed dates still count (the window returns them): sparse dates split", () => {
    // Needed: 1 Dec and 14 Dec. One window would span 10 weekdays = 8,960 rows > 8,000.
    const plan = planMcxFetches({ dates: ["2026-12-14", "2026-12-01"], sessionOf: weekdays });
    expect(plan.windows.map((w) => w.dates)).toEqual([["2026-12-01"], ["2026-12-14"]]);
  });

  it("a smaller cap (one user saw 2,000) gives smaller windows", () => {
    const plan = planMcxFetches({ dates: weekdaysIn("2026-12-01", "2026-12-04"), sessionOf: weekdays, maxRows: 2000 });
    expect(plan.windows.map((w) => w.dates.length)).toEqual([2, 2]);
  });

  it("closed dates are listed, never fetched; duplicates are planned once", () => {
    const plan = planMcxFetches({ dates: ["2026-12-05", "2026-12-04", "2026-12-04"], sessionOf: weekdays });
    expect(plan.closed).toEqual(["2026-12-05"]);
    expect(plan.windows).toEqual([{ fromdate: "2026-12-04 09:00", todate: "2026-12-04 23:55", dates: ["2026-12-04"], plannedRows: 896 }]);
  });

  it("refuses a cap smaller than one session (nothing could ever be fetched whole)", () => {
    expect(() => planMcxFetches({ dates: ["2026-12-01"], sessionOf: weekdays, maxRows: 500 })).toThrow(/500/);
  });
});

describe("fetchMcxCandles — chunked, paced, split per date (fake transport)", () => {
  function fakeTransport(data: Record<string, Candle[]>, fail: Set<number> = new Set()) {
    const calls: CandleDataRequest[] = [];
    const fetchWindow = async (req: CandleDataRequest): Promise<Candle[]> => {
      calls.push(req);
      if (fail.has(calls.length)) throw new Error("HTTP 403 AB1021");
      const [fd] = req.fromdate.split(" ");
      const [td] = req.todate.split(" ");
      return Object.entries(data)
        .filter(([d]) => d >= fd! && d <= td!)
        .flatMap(([, c]) => c);
    };
    return { calls, fetchWindow };
  }
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };

  it("asks Angel for exchange MCX, the contract token and the full-session window; splits by IST date", async () => {
    const t = fakeTransport({ "2026-12-01": sessionCandles("2026-12-01"), "2026-12-02": sessionCandles("2026-12-02") });
    const out = await fetchMcxCandles({
      contract: CRUDE_JAN,
      dates: ["2026-12-01", "2026-12-02"],
      sessionOf: weekdays,
      asOf: "2026-12-03",
      fetchWindow: t.fetchWindow,
      delayMs: 1500,
      sleep,
    });
    expect(t.calls).toEqual([
      { exchange: "MCX", symboltoken: "580377", interval: "ONE_MINUTE", fromdate: "2026-12-01 09:00", todate: "2026-12-02 23:55" },
    ]);
    const d1 = out.get("2026-12-01")!;
    expect(d1.ok).toBe(true);
    if (d1.ok) {
      expect(d1.candles).toHaveLength(896);
      expect(d1.candles.at(-1)!.timestamp).toBe("2026-12-01T23:55:00+05:30"); // the evening is there
    }
  });

  it("paces every request (the rate-limit delay) and retries a failure once after a longer pause", async () => {
    sleeps.length = 0;
    const t = fakeTransport({ "2026-12-01": sessionCandles("2026-12-01") }, new Set([1]));
    const out = await fetchMcxCandles({
      contract: CRUDE_JAN,
      dates: ["2026-12-01"],
      sessionOf: weekdays,
      asOf: "2026-12-03",
      fetchWindow: t.fetchWindow,
      delayMs: 1500,
      sleep,
    });
    expect(t.calls).toHaveLength(2);
    expect(sleeps).toEqual([1500, 2000]);
    expect(out.get("2026-12-01")!.ok).toBe(true);
  });

  it("two failures fail every date of that window (logged as a data gap, never an abort)", async () => {
    const t = fakeTransport({}, new Set([1, 2]));
    const out = await fetchMcxCandles({ contract: CRUDE_JAN, dates: ["2026-12-01"], sessionOf: weekdays, asOf: "2026-12-03", fetchWindow: t.fetchWindow, delayMs: 0, sleep });
    expect(out.get("2026-12-01")).toEqual({ ok: false, error: expect.stringContaining("AB1021") });
  });

  it("a response AT the row cap may be truncated: every date of the window fails loudly", async () => {
    // The fake serves round-the-clock bars (1,440 a day), more than the session table plans for.
    const allDay = (d: string) => sessionCandles(d, { open: "00:00", close: "23:59" });
    const t = fakeTransport({ "2026-12-01": allDay("2026-12-01"), "2026-12-02": allDay("2026-12-02") });
    const out = await fetchMcxCandles({
      contract: CRUDE_JAN,
      dates: ["2026-12-01", "2026-12-02"],
      sessionOf: weekdays,
      asOf: "2026-12-03",
      fetchWindow: async (req) => (await t.fetchWindow(req)).slice(0, 1800), // the API stops at its cap
      maxRows: 1800,
      delayMs: 0,
      sleep,
    });
    expect(t.calls).toHaveLength(1); // 2 × 896 = 1,792 ≤ 1,800: one window
    for (const d of ["2026-12-01", "2026-12-02"]) {
      expect(out.get(d)).toEqual({ ok: false, error: expect.stringContaining("row cap") });
    }
  });

  it("a response that stops mid-session (a lower real cap) fails that date and the later ones, keeps the complete ones", async () => {
    const t = fakeTransport({
      "2026-12-01": sessionCandles("2026-12-01"),
      "2026-12-02": sessionCandles("2026-12-02"),
      "2026-12-03": sessionCandles("2026-12-03"),
    });
    const out = await fetchMcxCandles({
      contract: CRUDE_JAN,
      dates: ["2026-12-01", "2026-12-02", "2026-12-03"],
      sessionOf: weekdays,
      asOf: "2026-12-03",
      fetchWindow: async (req) => (await t.fetchWindow(req)).slice(0, 1000), // cut at 10:43 on 2 Dec
      delayMs: 0,
      sleep,
    });
    expect(out.get("2026-12-01")!.ok).toBe(true);
    expect(out.get("2026-12-02")).toEqual({ ok: false, error: expect.stringContaining("truncat") });
    expect(out.get("2026-12-03")).toEqual({ ok: false, error: expect.stringContaining("truncat") });
  });

  it("a response that starts mid-session (newest rows kept) fails that date and the earlier ones", async () => {
    const t = fakeTransport({ "2026-12-01": sessionCandles("2026-12-01"), "2026-12-02": sessionCandles("2026-12-02") });
    const out = await fetchMcxCandles({
      contract: CRUDE_JAN,
      dates: ["2026-12-01", "2026-12-02"],
      sessionOf: weekdays,
      asOf: "2026-12-03",
      fetchWindow: async (req) => (await t.fetchWindow(req)).slice(-1000), // starts at 22:12 on 1 Dec
      delayMs: 0,
      sleep,
    });
    expect(out.get("2026-12-01")).toEqual({ ok: false, error: expect.stringContaining("truncat") });
    expect(out.get("2026-12-02")!.ok).toBe(true);
  });

  it("an expired contract is refused without a request: no history for expired MCX contracts", async () => {
    const t = fakeTransport({ "2026-11-02": sessionCandles("2026-11-02") });
    const expired = { ...CRUDE_JAN, tradingsymbol: "CRUDEOIL18NOV26FUT", expiry: "2026-11-18" };
    const out = await fetchMcxCandles({ contract: expired, dates: ["2026-11-02"], sessionOf: weekdays, asOf: "2026-12-03", fetchWindow: t.fetchWindow, delayMs: 0, sleep });
    expect(t.calls).toHaveLength(0);
    const r = out.get("2026-11-02")!;
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain(MCX_EXPIRED_HISTORY);
      expect(r.error).toContain("CRUDEOIL18NOV26FUT");
    }
    expect(MCX_EXPIRED_HISTORY).toBe("no history for expired MCX contracts: use recorded data");
  });

  it("a synthetic (master-less) contract is refused the same way", async () => {
    const t = fakeTransport({});
    const out = await fetchMcxCandles({
      contract: { ...CRUDE_JAN, symboltoken: "synthetic:x", synthetic: true },
      dates: ["2026-12-01"],
      sessionOf: weekdays,
      asOf: "2026-12-03",
      fetchWindow: t.fetchWindow,
      delayMs: 0,
      sleep,
    });
    expect(t.calls).toHaveLength(0);
    expect(out.get("2026-12-01")).toEqual({ ok: false, error: expect.stringContaining(MCX_EXPIRED_HISTORY) });
  });

  it("a date with no candles in the response is a 0-candle gap; a closed date is reported closed", async () => {
    const t = fakeTransport({ "2026-12-01": sessionCandles("2026-12-01") });
    const out = await fetchMcxCandles({
      contract: CRUDE_JAN,
      dates: ["2026-12-01", "2026-12-02", "2026-12-05"],
      sessionOf: weekdays,
      asOf: "2026-12-03",
      fetchWindow: t.fetchWindow,
      delayMs: 0,
      sleep,
    });
    expect(out.get("2026-12-02")).toEqual({ ok: false, error: "0 candles" });
    expect(out.get("2026-12-05")).toEqual({ ok: false, error: expect.stringContaining("closed") });
  });

  it("candles outside the date's session are dropped (a stray pre-open or post-close bar)", async () => {
    const stray: Candle = { timestamp: "2026-12-01T08:45:00+05:30", open: 1, high: 1, low: 1, close: 1, volume: 1 };
    const t = fakeTransport({ "2026-12-01": [stray, ...sessionCandles("2026-12-01")] });
    const out = await fetchMcxCandles({ contract: CRUDE_JAN, dates: ["2026-12-01"], sessionOf: weekdays, asOf: "2026-12-03", fetchWindow: t.fetchWindow, delayMs: 0, sleep });
    const d = out.get("2026-12-01")!;
    expect(d.ok && d.candles[0]!.timestamp).toBe("2026-12-01T09:00:00+05:30");
  });
});

describe("trimToSession and recorded candles (review LOW-5)", () => {
  const D = "2026-12-01";
  const c = (ts: string, px = 8000): Candle => ({ timestamp: ts, open: px, high: px, low: px, close: px, volume: 1 });

  it("sorts, keeps only the date's bars inside its session, and drops other dates", () => {
    const raw = [
      c(`${D}T10:01:00+05:30`),
      c(`${D}T08:59:00+05:30`), // before the open
      c(`${D}T10:00:00+05:30`),
      c("2026-12-02T10:00:00+05:30"), // another date
      c(`${D}T23:56:00+05:30`), // after the close
    ];
    expect(trimToSession(raw, D, weekdays).map((x) => x.timestamp)).toEqual([`${D}T10:00:00+05:30`, `${D}T10:01:00+05:30`]);
  });

  it("a closed date keeps nothing", () => {
    expect(trimToSession([c("2026-12-05T10:00:00+05:30")], "2026-12-05", weekdays)).toEqual([]);
  });

  it("recorded candles go through the same trim before the replay sees them", () => {
    const src = makeMcxCandleSource({
      live: () => ({ ok: false, error: "expired" }),
      fetchRecorded: () => ({ ok: true, candles: [c(`${D}T10:01:00+05:30`, 2), c("2026-11-30T10:00:00+05:30"), c(`${D}T10:00:00+05:30`, 1)] }),
      sessionOf: weekdays,
    });
    const f = src(CRUDE_JAN, D);
    expect(f.ok && f.source).toBe("recorded");
    expect(f.ok && f.candles.map((x) => x.open)).toEqual([1, 2]);
  });

  it("recorded candles with nothing inside the session are a data gap, never used", () => {
    const src = makeMcxCandleSource({ live: () => undefined, fetchRecorded: () => ({ ok: true, candles: [c("2026-11-30T10:00:00+05:30")] }), sessionOf: weekdays });
    expect(src(CRUDE_JAN, D)).toEqual({ ok: false, error: expect.stringContaining("recorded: 0 candles") });
  });
});

describe("a morning-only day (1 Jan: 09:00–17:00, review MED-3)", () => {
  const NY = "2026-01-01";
  const morningOnly = (d: string): McxSession | null => (d === NY ? { open: "09:00", close: "17:00" } : weekdays(d));

  it("plans the short session, and a response ending at 17:00 is complete (not refused as truncated)", async () => {
    expect(planMcxFetches({ dates: [NY], sessionOf: morningOnly }).windows).toEqual([
      { fromdate: `${NY} 09:00`, todate: `${NY} 17:00`, dates: [NY], plannedRows: 481 },
    ]);
    const out = await fetchMcxCandles({
      contract: CRUDE_JAN,
      dates: [NY],
      sessionOf: morningOnly,
      asOf: "2026-01-02",
      fetchWindow: async () => sessionCandles(NY, { open: "09:00", close: "16:59" }),
      delayMs: 0,
      sleep: async () => {},
    });
    expect(out.get(NY)!.ok).toBe(true);
  });
});
