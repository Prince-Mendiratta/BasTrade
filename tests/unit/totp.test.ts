// Task 1.5 — TOTP unit tests against the RFC 6238 SHA1 reference vectors (Appendix B).
//
// Seed = ASCII "12345678901234567890" = base32 "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ".
// Standard 30s step, 6 digits, HMAC-SHA1. These vectors prove the implementation is
// correct without any network/credentials.

import { describe, it, expect } from "bun:test";
import { totp } from "../../src/broker/totp.ts";

const SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("totp (RFC 6238 SHA1 vectors)", () => {
  // [unix seconds, expected 6-digit code] — note RFC's table is 8-digit; we truncate the
  // standard 6-digit code from the same HOTP value (the last 6 of the 8-digit code).
  const cases: [number, string][] = [
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
  ];

  for (const [seconds, expected] of cases) {
    it(`T=${seconds} → ${expected}`, () => {
      expect(totp(SECRET, { now: () => seconds * 1000 })).toBe(expected);
    });
  }

  it("produces 6 digits", () => {
    const code = totp(SECRET, { now: () => 59000 });
    expect(code).toMatch(/^\d{6}$/);
  });

  it("accepts a lowercase / spaced base32 secret", () => {
    const messy = "gezd gnbv gy3t qojq gezd gnbv gy3t qojq";
    expect(totp(messy, { now: () => 59000 })).toBe("287082");
  });
});
