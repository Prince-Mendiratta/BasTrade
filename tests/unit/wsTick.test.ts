// Task 1.6 — LTP binary tick parser unit tests.
//
// Replicates the SmartAPI WebSocketV2 LTP frame layout (research §6 / SDK
// websocket2.0.js LTP()): little-endian
//   int8  subscription_mode  (byte 0)
//   int8  exchange_type      (byte 1)
//   uint8[25] token          (bytes 2..26, null-padded ASCII)
//   int64 sequence_number    (bytes 27..34)
//   int64 exchange_timestamp (bytes 35..42)
//   int32 last_traded_price  (bytes 43..46)  — in PAISE
// Total 47 bytes. last_traded_price ÷100 → rupees.

import { describe, it, expect } from "bun:test";
import { parseLtpTick } from "../../src/broker/wsTick.ts";

/** Build a 47-byte LTP frame for testing. */
function makeLtpFrame(opts: {
  token: string;
  ltpPaise: number;
  mode?: number;
  exchange?: number;
  seq?: number;
  ts?: number;
}): Buffer {
  const buf = Buffer.alloc(47);
  buf.writeInt8(opts.mode ?? 1, 0);
  buf.writeInt8(opts.exchange ?? 1, 1);
  // token: ASCII into bytes 2..26, null-padded (Buffer.alloc already zero-fills).
  buf.write(opts.token, 2, "ascii");
  buf.writeBigInt64LE(BigInt(opts.seq ?? 1), 27);
  buf.writeBigInt64LE(BigInt(opts.ts ?? 1700000000000), 35);
  buf.writeInt32LE(opts.ltpPaise, 43);
  return buf;
}

describe("parseLtpTick", () => {
  it("parses a 49505-paise tick to ₹495.05", () => {
    const frame = makeLtpFrame({ token: "2885", ltpPaise: 49505 });
    const tick = parseLtpTick(frame);
    expect(tick).not.toBeNull();
    expect(tick!.token).toBe("2885");
    expect(tick!.ltp).toBeCloseTo(495.05, 6);
  });

  it("strips the null padding from the token field", () => {
    const frame = makeLtpFrame({ token: "3045", ltpPaise: 250000 });
    expect(parseLtpTick(frame)!.token).toBe("3045");
    expect(parseLtpTick(frame)!.ltp).toBe(2500);
  });

  it("returns null for a non-LTP subscription_mode (e.g. quote mode 2)", () => {
    const frame = makeLtpFrame({ token: "2885", ltpPaise: 49505, mode: 2 });
    expect(parseLtpTick(frame)).toBeNull();
  });

  it("returns null for a frame that is too short", () => {
    expect(parseLtpTick(Buffer.alloc(10))).toBeNull();
  });

  it("carries through the exchange timestamp", () => {
    const frame = makeLtpFrame({ token: "2885", ltpPaise: 100, ts: 1716450900000 });
    expect(parseLtpTick(frame)!.exchangeTimestamp).toBe(1716450900000);
  });
});
