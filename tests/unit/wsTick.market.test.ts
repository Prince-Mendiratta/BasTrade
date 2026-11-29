// T0b — parseMarketTick: the recorder's mode-aware binary parser (LTP / Quote / SnapQuote).
//
// Layout (SmartAPI WebSocket 2.0, little-endian; offsets per the official SDKs):
//   0   int8   subscription_mode (1 LTP, 2 Quote, 3 SnapQuote)
//   1   int8   exchange_type     (1 nse_cm, 2 nse_fo, 3 bse_cm, ...)
//   2   u8[25] token             (null-padded ASCII)
//   27  int64  sequence_number
//   35  int64  exchange_timestamp (ms)
//   43  int64  last_traded_price  (paise)            → LTP frame = 51 bytes
//   51  int64  last_traded_quantity                   ┐
//   59  int64  average_traded_price (paise)           │
//   67  int64  volume_trade_for_the_day               │ Quote frame = 123 bytes
//   75  f64    total_buy_quantity                     │
//   83  f64    total_sell_quantity                    │
//   91  int64  open / 99 high / 107 low / 115 close (paise) ┘
//   123 int64  last_traded_timestamp                  ┐ SnapQuote (379 bytes)
//   131 int64  open_interest                          ┘ (+ OI change, best-5, circuits, 52w)
//
// The trading feed's parseLtpTick (47-byte int32 LTP) is NOT changed; the old 47-byte test
// frame shape is still accepted here too.

import { describe, it, expect } from "bun:test";
import { instrumentKey, parseLtpTick, parseMarketTick } from "../../src/broker/wsTick.ts";

interface FrameOpts {
  mode: number;
  exchange: number;
  token: string;
  ltpPaise: number;
  seq?: number;
  ts?: number;
  size?: number;
  ltq?: number;
  atpPaise?: number;
  volume?: number;
  oi?: number;
}

function frame(o: FrameOpts): Buffer {
  const size = o.size ?? (o.mode === 1 ? 51 : o.mode === 2 ? 123 : 379);
  const buf = Buffer.alloc(size);
  buf.writeInt8(o.mode, 0);
  buf.writeInt8(o.exchange, 1);
  buf.write(o.token, 2, "ascii");
  buf.writeBigInt64LE(BigInt(o.seq ?? 7), 27);
  buf.writeBigInt64LE(BigInt(o.ts ?? 1_764_400_000_000), 35);
  if (size >= 51) buf.writeBigInt64LE(BigInt(o.ltpPaise), 43);
  else buf.writeInt32LE(o.ltpPaise, 43);
  if (size >= 123) {
    buf.writeBigInt64LE(BigInt(o.ltq ?? 65), 51);
    buf.writeBigInt64LE(BigInt(o.atpPaise ?? 2_610_050), 59);
    buf.writeBigInt64LE(BigInt(o.volume ?? 1_234_567), 67);
    buf.writeDoubleLE(1000, 75);
    buf.writeDoubleLE(2000, 83);
    buf.writeBigInt64LE(2_600_000n, 91);
    buf.writeBigInt64LE(2_620_000n, 99);
    buf.writeBigInt64LE(2_590_000n, 107);
    buf.writeBigInt64LE(2_605_000n, 115);
  }
  if (size >= 139) {
    buf.writeBigInt64LE(1_764_399_999n, 123);
    buf.writeBigInt64LE(BigInt(o.oi ?? 9_876_543), 131);
  }
  return buf;
}

describe("parseMarketTick", () => {
  it("parses a 51-byte LTP frame with its exchangeType (int64 LTP)", () => {
    const t = parseMarketTick(frame({ mode: 1, exchange: 1, token: "99926000", ltpPaise: 2_612_345 }));
    expect(t).not.toBeNull();
    expect(t!.mode).toBe(1);
    expect(t!.exchangeType).toBe(1);
    expect(t!.token).toBe("99926000");
    expect(t!.ltp).toBeCloseTo(26123.45, 6);
    expect(t!.sequenceNumber).toBe(7);
    expect(t!.exchangeTimestamp).toBe(1_764_400_000_000);
    expect(t!.volume).toBeUndefined();
    expect(t!.openInterest).toBeUndefined();
  });

  it("accepts the legacy 47-byte LTP frame shape (int32 LTP) used by the trading feed tests", () => {
    const t = parseMarketTick(frame({ mode: 1, exchange: 1, token: "2885", ltpPaise: 49_505, size: 47 }));
    expect(t!.ltp).toBeCloseTo(495.05, 6);
  });

  it("parses a Quote frame on nse_fo with volume, LTQ and ATP", () => {
    const t = parseMarketTick(frame({ mode: 2, exchange: 2, token: "58875", ltpPaise: 2_611_010, volume: 4242, ltq: 130 }));
    expect(t!.exchangeType).toBe(2);
    expect(t!.ltp).toBeCloseTo(26110.1, 6);
    expect(t!.volume).toBe(4242);
    expect(t!.lastTradedQty).toBe(130);
    expect(t!.avgTradedPrice).toBeCloseTo(26100.5, 6);
    expect(t!.openInterest).toBeUndefined();
  });

  it("parses a SnapQuote frame with open interest", () => {
    const t = parseMarketTick(frame({ mode: 3, exchange: 2, token: "54749", ltpPaise: 2_640_000, oi: 15_000_000 }));
    expect(t!.mode).toBe(3);
    expect(t!.openInterest).toBe(15_000_000);
    expect(t!.volume).toBe(1_234_567);
  });

  it("returns null for short frames, unknown modes and depth (mode 4)", () => {
    expect(parseMarketTick(Buffer.alloc(10))).toBeNull();
    expect(parseMarketTick(frame({ mode: 4, exchange: 1, token: "1", ltpPaise: 1, size: 51 }))).toBeNull();
    expect(parseMarketTick(frame({ mode: 9, exchange: 1, token: "1", ltpPaise: 1, size: 51 }))).toBeNull();
  });

  it("parses the base fields of a Quote frame that is truncated (no quote block)", () => {
    const t = parseMarketTick(frame({ mode: 2, exchange: 1, token: "3045", ltpPaise: 80_000, size: 51 }));
    expect(t!.ltp).toBe(800);
    expect(t!.volume).toBeUndefined();
  });

  it("keys streams by exchangeType:token so NSE and NFO tokens never collide", () => {
    expect(instrumentKey(1, "58875")).toBe("1:58875");
    expect(instrumentKey(2, "58875")).toBe("2:58875");
    expect(instrumentKey(1, "58875")).not.toBe(instrumentKey(2, "58875"));
  });

  it("does not change the trading feed's parseLtpTick", () => {
    // parseLtpTick still ignores non-LTP modes. Wave 2 R3a deliberately added `exchangeType`: the
    // trading feed's cache is keyed by exchangeType:token (an NSE and an NFO token can collide).
    const q = frame({ mode: 2, exchange: 2, token: "58875", ltpPaise: 1 });
    expect(parseLtpTick(q)).toBeNull();
    const l = parseLtpTick(frame({ mode: 1, exchange: 1, token: "2885", ltpPaise: 49_505, size: 47 }));
    expect(Object.keys(l!).sort()).toEqual(["exchangeTimestamp", "exchangeType", "ltp", "sequenceNumber", "token"]);
    expect(l!.exchangeType).toBe(1);
  });
});
