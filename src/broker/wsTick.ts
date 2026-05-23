// Binary LTP tick parser for the SmartAPI WebSocketV2 feed.
//
// Replicates the SDK's LTP() layout (research §6 / smartapi-javascript websocket2.0.js)
// using `binary-parser` (verified to work under Bun — it uses new Function() codegen).
// Little-endian, 47-byte LTP frame:
//   int8      subscription_mode   (1=LTP, 2=Quote, 3=SnapQuote, 4=Depth)
//   int8      exchange_type
//   uint8[25] token               (null-padded ASCII, e.g. "2885")
//   int64     sequence_number
//   int64     exchange_timestamp  (ms)
//   int32     last_traded_price   (PAISE → ÷100 = rupees)
//
// We only consume LTP (mode 1); other modes return null so the feed ignores them.

import { Parser } from "binary-parser";

/** LTP subscription mode byte value. */
const MODE_LTP = 1;
/** Minimum LTP frame size (bytes). */
const LTP_FRAME_BYTES = 47;

export interface LtpTick {
  /** Instrument token as a string, e.g. "2885". */
  token: string;
  /** Last traded price in RUPEES (paise ÷ 100). */
  ltp: number;
  /** Exchange timestamp in ms. */
  exchangeTimestamp: number;
  sequenceNumber: number;
}

interface RawLtp {
  subscription_mode: number;
  exchange_type: number;
  token: string;
  sequence_number: number;
  exchange_timestamp: number;
  last_traded_price: number;
}

// Strip the trailing null padding from the fixed-width token field.
function tokenToString(arr: number[]): string {
  let s = "";
  for (const code of arr) {
    if (code === 0) break;
    s += String.fromCharCode(code);
  }
  return s;
}

// Parser built once at module load (codegen is comparatively expensive). Field order /
// types mirror the SDK's LTP() exactly so byte offsets match the wire format.
const ltpParser = new Parser()
  .endianness("little")
  .int8("subscription_mode")
  .int8("exchange_type")
  .array("token", { type: "uint8", length: 25, formatter: tokenToString })
  .int64("sequence_number", { formatter: (n: bigint) => Number(n) })
  .int64("exchange_timestamp", { formatter: (n: bigint) => Number(n) })
  .int32("last_traded_price");

/**
 * Parse a binary frame into an LtpTick, or null if it is not a parseable LTP frame
 * (wrong mode, too short). The price is converted paise → rupees here.
 */
export function parseLtpTick(buf: Buffer): LtpTick | null {
  if (buf.length < LTP_FRAME_BYTES) return null;
  // Cheap mode peek before the full parse.
  if (buf.readInt8(0) !== MODE_LTP) return null;

  const raw = ltpParser.parse(buf) as unknown as RawLtp;
  return {
    token: raw.token,
    ltp: raw.last_traded_price / 100,
    exchangeTimestamp: raw.exchange_timestamp,
    sequenceNumber: raw.sequence_number,
  };
}
