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
  /** R3a — 1 nse_cm, 2 nse_fo, … (tokens are unique only within an exchange). */
  exchangeType: number;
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
 * MCX M6 — the LTP divisor per exchangeType: SmartAPI sends prices "in paise … for everything else [than
 * currencies] … divided by 100" (02 §3): nse_cm 1, nse_fo 2, bse_cm 3, bse_fo 4, mcx_fo 5 (GOLD at
 * ₹1.3 lakh = 13 million paise fits the int32 LTP). Currencies (cde_fo 13) use 10^7 and are not traded:
 * an exchangeType not listed here has NO divisor — its frames give no price, never a wrong one (the feed
 * plan never subscribes such an exchange; it reports it instead).
 */
const LTP_DIVISOR: Readonly<Record<number, number>> = Object.freeze({ 1: 100, 2: 100, 3: 100, 4: 100, 5: 100 });

/** The LTP divisor of an exchangeType (paise → rupees), or undefined for one we do not trade. */
export function ltpDivisor(exchangeType: number): number | undefined {
  return LTP_DIVISOR[exchangeType];
}

/**
 * Parse a binary frame into an LtpTick, or null if it is not a parseable LTP frame
 * (wrong mode, too short, or MCX M6 — an exchangeType with no known divisor). The price is
 * converted to rupees here (÷ the exchange's divisor: 100 for every exchange we trade).
 */
export function parseLtpTick(buf: Buffer): LtpTick | null {
  if (buf.length < LTP_FRAME_BYTES) return null;
  // Cheap mode peek before the full parse.
  if (buf.readInt8(0) !== MODE_LTP) return null;
  const divisor = ltpDivisor(buf.readInt8(1));
  if (divisor === undefined) return null;

  const raw = ltpParser.parse(buf) as unknown as RawLtp;
  return {
    token: raw.token,
    exchangeType: raw.exchange_type,
    ltp: raw.last_traded_price / divisor,
    exchangeTimestamp: raw.exchange_timestamp,
    sequenceNumber: raw.sequence_number,
  };
}

// ── T0b: mode-aware parser for the tick RECORDER (never used by the trading feed) ─────────
//
// The trading LtpFeed keeps using parseLtpTick above, unchanged. The recorder subscribes in
// Quote / SnapQuote mode too and must know each frame's exchange, so it uses this parser.
// Offsets follow the official SDKs (smartWebSocketV2): LTP is an int64 at 43 (51-byte frame);
// a 47-byte frame (int32 LTP — the shape our feed tests build) is accepted as well, because
// little-endian int32 and int64 agree on the low bytes for any real price.

/** Subscription modes (SmartAPI WebSocket 2.0). Depth (4) has a different layout: unsupported. */
export const MODE_QUOTE = 2;
export const MODE_SNAP_QUOTE = 3;

const QUOTE_FRAME_BYTES = 123;
const SNAP_OI_END = 139;

export interface MarketTick {
  /** 1 LTP, 2 Quote, 3 SnapQuote. */
  mode: number;
  /** 1 nse_cm, 2 nse_fo, 3 bse_cm, 4 bse_fo, 5 mcx_fo, ... */
  exchangeType: number;
  token: string;
  sequenceNumber: number;
  /** Exchange timestamp, ms. */
  exchangeTimestamp: number;
  /** Last traded price, rupees. */
  ltp: number;
  /** Quote / SnapQuote only. */
  lastTradedQty?: number;
  /** Average traded price, rupees. Quote / SnapQuote only. */
  avgTradedPrice?: number;
  /** Volume traded today. Quote / SnapQuote only. */
  volume?: number;
  /** Open interest. SnapQuote only. */
  openInterest?: number;
}

/** Stream key — tokens are unique only WITHIN an exchange, so always key by both. */
export function instrumentKey(exchangeType: number, token: string): string {
  return `${exchangeType}:${token}`;
}

function readToken(buf: Buffer): string {
  let end = 2;
  while (end < 27 && buf[end] !== 0) end += 1;
  return buf.toString("ascii", 2, end);
}

/**
 * Parse any LTP / Quote / SnapQuote frame, keeping the exchange type. Returns null for frames
 * too short to carry an LTP and for unsupported modes. Quote fields are filled only when the
 * frame is long enough to carry them (a truncated frame yields the base fields).
 */
export function parseMarketTick(buf: Buffer): MarketTick | null {
  if (buf.length < LTP_FRAME_BYTES) return null;
  const mode = buf.readInt8(0);
  if (mode !== MODE_LTP && mode !== MODE_QUOTE && mode !== MODE_SNAP_QUOTE) return null;
  const ltpPaise = buf.length >= 51 ? Number(buf.readBigInt64LE(43)) : buf.readInt32LE(43);
  const tick: MarketTick = {
    mode,
    exchangeType: buf.readInt8(1),
    token: readToken(buf),
    sequenceNumber: Number(buf.readBigInt64LE(27)),
    exchangeTimestamp: Number(buf.readBigInt64LE(35)),
    ltp: ltpPaise / 100,
  };
  if (mode !== MODE_LTP && buf.length >= QUOTE_FRAME_BYTES) {
    tick.lastTradedQty = Number(buf.readBigInt64LE(51));
    tick.avgTradedPrice = Number(buf.readBigInt64LE(59)) / 100;
    tick.volume = Number(buf.readBigInt64LE(67));
  }
  if (mode === MODE_SNAP_QUOTE && buf.length >= SNAP_OI_END) {
    tick.openInterest = Number(buf.readBigInt64LE(131));
  }
  return tick;
}
