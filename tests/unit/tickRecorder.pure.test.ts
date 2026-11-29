// T0b — the tick recorder's pure helpers: market window, jittered backoff, subscribe frames,
// extra-token parsing and the on-disk record shape.

import { describe, it, expect } from "bun:test";
import {
  buildSubscribeFrames,
  isInRecordingWindow,
  jitteredBackoffMs,
  parseExtraTokens,
  parseRecordingWindow,
  tickToRecord,
} from "../../src/observability/tickRecorder.ts";
import { recorderConfigFromEnv } from "../../src/config.ts";

const IST = (local: string): Date => new Date(`${local}+05:30`);

describe("recording window (IST, weekdays)", () => {
  const w = parseRecordingWindow("09:00-15:45");

  it("parses HH:MM-HH:MM and rejects junk", () => {
    expect(w).toEqual({ start: "09:00", end: "15:45" });
    expect(() => parseRecordingWindow("9-15")).toThrow();
    expect(() => parseRecordingWindow("15:45-09:00")).toThrow();
  });

  it("is open on a weekday inside [start, end)", () => {
    expect(isInRecordingWindow(IST("2026-11-30T08:59:59"), w)).toBe(false); // Monday
    expect(isInRecordingWindow(IST("2026-11-30T09:00:00"), w)).toBe(true);
    expect(isInRecordingWindow(IST("2026-11-30T15:44:59"), w)).toBe(true);
    expect(isInRecordingWindow(IST("2026-11-30T15:45:00"), w)).toBe(false);
  });

  it("is closed on Saturday and Sunday (IST)", () => {
    expect(isInRecordingWindow(IST("2026-11-28T10:00:00"), w)).toBe(false); // Saturday
    expect(isInRecordingWindow(IST("2026-11-29T10:00:00"), w)).toBe(false); // Sunday
  });

  it("uses the IST weekday even when UTC is still the previous day", () => {
    // Monday 05:00 IST == Sunday 23:30 UTC. Window 04:30-06:00 → open.
    expect(isInRecordingWindow(IST("2026-11-30T05:00:00"), parseRecordingWindow("04:30-06:00"))).toBe(true);
  });
});

describe("jitteredBackoffMs", () => {
  it("grows exponentially, stays within [base, cap], and is jittered", () => {
    expect(jitteredBackoffMs(0, 1000, 60_000, () => 0)).toBe(1000);
    expect(jitteredBackoffMs(0, 1000, 60_000, () => 0.999)).toBeLessThanOrEqual(1000);
    expect(jitteredBackoffMs(3, 1000, 60_000, () => 1)).toBe(8000);
    expect(jitteredBackoffMs(3, 1000, 60_000, () => 0)).toBe(1000);
    expect(jitteredBackoffMs(20, 1000, 60_000, () => 1)).toBe(60_000);
    const mid = jitteredBackoffMs(3, 1000, 60_000, () => 0.5);
    expect(mid).toBeGreaterThan(1000);
    expect(mid).toBeLessThan(8000);
  });
});

describe("buildSubscribeFrames", () => {
  it("groups by mode then exchangeType and de-duplicates exchangeType:token", () => {
    const frames = buildSubscribeFrames(
      [
        { exchangeType: 1, token: "3045", mode: 3 },
        { exchangeType: 1, token: "99926000", mode: 1 },
        { exchangeType: 2, token: "58875", mode: 3 },
        { exchangeType: 2, token: "54749", mode: 3 },
        { exchangeType: 1, token: "3045", mode: 3 }, // dup
        { exchangeType: 2, token: "3045", mode: 3 }, // same token, different exchange: NOT a dup
      ],
      "rec",
    );
    expect(frames).toEqual([
      { correlationID: "rec", action: 1, params: { mode: 1, tokenList: [{ exchangeType: 1, tokens: ["99926000"] }] } },
      {
        correlationID: "rec",
        action: 1,
        params: {
          mode: 3,
          tokenList: [
            { exchangeType: 1, tokens: ["3045"] },
            { exchangeType: 2, tokens: ["58875", "54749", "3045"] },
          ],
        },
      },
    ]);
  });

  it("splits a mode into chunks so no frame carries more than maxTokensPerFrame", () => {
    const streams = Array.from({ length: 5 }, (_, i) => ({ exchangeType: 1, token: String(i), mode: 2 as const }));
    const frames = buildSubscribeFrames(streams, "c", 2);
    expect(frames).toHaveLength(3);
  });

  it("returns no frames for no streams", () => {
    expect(buildSubscribeFrames([], "c")).toEqual([]);
  });
});

describe("parseExtraTokens", () => {
  it("parses exchangeType:token pairs and ignores junk", () => {
    expect(parseExtraTokens("2:12345, 1:2885,bad,3:,x:1, 5:777 ")).toEqual([
      { exchangeType: 2, token: "12345" },
      { exchangeType: 1, token: "2885" },
      { exchangeType: 5, token: "777" },
    ]);
    expect(parseExtraTokens("")).toEqual([]);
    expect(parseExtraTokens(undefined)).toEqual([]);
  });
});

describe("tickToRecord", () => {
  it("writes recv_ts_us, ex, token, ltp, mode, exchange ts, seq and only the fields the mode carries", () => {
    expect(
      tickToRecord(
        { mode: 1, exchangeType: 1, token: "99926000", sequenceNumber: 5, exchangeTimestamp: 1_764_400_000_000, ltp: 26123.45 },
        1_764_400_000_123_456,
      ),
    ).toEqual({ recv_ts_us: 1_764_400_000_123_456, ex: 1, token: "99926000", ltp: 26123.45, mode: 1, exch_ts_ms: 1_764_400_000_000, seq: 5 });

    expect(
      tickToRecord(
        {
          mode: 3,
          exchangeType: 2,
          token: "58875",
          sequenceNumber: 9,
          exchangeTimestamp: 1,
          ltp: 26110.1,
          lastTradedQty: 65,
          avgTradedPrice: 26100.5,
          volume: 4242,
          openInterest: 15_000_000,
        },
        2,
      ),
    ).toEqual({ recv_ts_us: 2, ex: 2, token: "58875", ltp: 26110.1, mode: 3, exch_ts_ms: 1, seq: 9, ltq: 65, atp: 26100.5, vol: 4242, oi: 15_000_000 });
  });
});

describe("recorderConfigFromEnv", () => {
  it("is OFF by default with safe defaults", () => {
    const c = recorderConfigFromEnv({});
    expect(c.enabled).toBe(false);
    expect(c.dir).toBe("./data/recordings");
    expect(c.window).toBe("09:00-15:45");
    expect(c.mode).toBe("snap");
    expect(c.futUnderlyings).toEqual(["NIFTY"]);
    expect(c.futContracts).toBe(2);
    expect(c.extraTokens).toBe("");
    expect(c.rawRetentionDays).toBe(30);
    // T0b review R2 — ticks are NOT kept forever on this disk.
    expect(c.tickRetentionDays).toBe(180);
    expect(c.minFreeGb).toBe(10);
    expect(c.webhookMaxBytesPerDay).toBe(20 * 1024 * 1024);
  });

  it("reads the opt-in flag and overrides", () => {
    const c = recorderConfigFromEnv({
      RECORDER_ENABLED: "1",
      RECORDER_DIR: "/tmp/rec",
      RECORDER_MODE: "quote",
      RECORDER_FUT_UNDERLYINGS: "NIFTY, BANKNIFTY",
      RECORDER_EXTRA_TOKENS: "2:1",
      RECORDING_RETENTION_DAYS: "10",
      TICK_RECORDING_RETENTION_DAYS: "365",
    });
    expect(c.enabled).toBe(true);
    expect(c.dir).toBe("/tmp/rec");
    expect(c.mode).toBe("quote");
    expect(c.futUnderlyings).toEqual(["NIFTY", "BANKNIFTY"]);
    expect(c.extraTokens).toBe("2:1");
    expect(c.rawRetentionDays).toBe(10);
    expect(c.tickRetentionDays).toBe(365);
  });

  it("retention cannot be set to 0 (forever); it falls back to the defaults", () => {
    const c = recorderConfigFromEnv({ TICK_RECORDING_RETENTION_DAYS: "0", RECORDING_RETENTION_DAYS: "0" });
    expect(c.tickRetentionDays).toBe(180);
    expect(c.rawRetentionDays).toBe(30);
  });

  it("reads the disk floor and the webhook daily cap", () => {
    const c = recorderConfigFromEnv({ RECORDER_MIN_FREE_GB: "25", RECORDER_WEBHOOK_MAX_MB_PER_DAY: "5" });
    expect(c.minFreeGb).toBe(25);
    expect(c.webhookMaxBytesPerDay).toBe(5 * 1024 * 1024);
  });

  it("falls back to snap for an unknown mode", () => {
    expect(recorderConfigFromEnv({ RECORDER_MODE: "depth" }).mode).toBe("snap");
  });
});

describe("isInRecordingWindow — the NSE calendar (R3a/R3b cleanup)", () => {
  it("never on a weekday NSE holiday (Christmas 2026, a Friday) — the socket is not dialed", () => {
    const w = parseRecordingWindow("09:00-15:45");
    expect(isInRecordingWindow(new Date("2026-12-25T11:00:00+05:30"), w)).toBe(false);
    expect(isInRecordingWindow(new Date("2026-12-24T11:00:00+05:30"), w)).toBe(true);
  });
});
