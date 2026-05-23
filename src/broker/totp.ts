// RFC 6238 TOTP (HMAC-SHA1, 30s step, 6 digits) from a base32 secret, via node:crypto.
//
// Used to derive the daily SmartAPI login code from ANGEL_TOTP_SECRET (research §1).
// Kept as a small pure-ish unit (clock injectable) so it is provably correct against the
// RFC 6238 reference vectors in tests.

import { createHmac } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP_SECONDS = 30;
const DIGITS = 6;

export interface TotpOptions {
  /** Injectable clock (ms since epoch). Defaults to Date.now. */
  now?: () => number;
}

/** Decode an RFC 4648 base32 string (case-insensitive, ignoring spaces and `=` padding). */
export function base32Decode(input: string): Buffer {
  const clean = input.replace(/[\s=]/g, "").toUpperCase();
  let bits = "";
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new Error(`base32Decode: invalid character "${ch}"`);
    }
    bits += idx.toString(2).padStart(5, "0");
  }
  // Group into whole bytes; drop the trailing partial group (standard base32 decode).
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

/** Generate the current 6-digit TOTP for a base32 `secret`. */
export function totp(secret: string, options: TotpOptions = {}): string {
  const now = options.now ?? Date.now;
  const counter = Math.floor(now() / 1000 / STEP_SECONDS);
  return hotp(base32Decode(secret), counter);
}

/** RFC 4226 HOTP: HMAC-SHA1 of the 8-byte big-endian counter, dynamically truncated. */
function hotp(key: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  // Write the counter big-endian. Use BigInt to be safe past 2^32 / 2^53 boundaries.
  msg.writeBigUInt64BE(BigInt(counter), 0);

  const hmac = createHmac("sha1", key).update(msg).digest();
  // Dynamic truncation (RFC 4226 §5.3).
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binCode =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);

  const code = binCode % 10 ** DIGITS;
  return code.toString().padStart(DIGITS, "0");
}
