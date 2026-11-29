// Wave 2 R3a — jittered exponential backoff (audit 05 §4.4: 0.5 s → 30 s cap, jitter) and the
// session-error classification the SessionManager re-mints on.

import { describe, it, expect } from "bun:test";
import { Backoff } from "../../src/util/backoff.ts";
import { SESSION_ERROR_CODES, isSessionAuthError } from "../../src/broker/authErrors.ts";
import { BrokerError } from "../../src/broker/smartApiRest.ts";

describe("Backoff (jittered exponential, capped)", () => {
  it("grows exponentially from the base and never exceeds the cap", () => {
    const b = new Backoff({ baseMs: 500, capMs: 30_000, random: () => 1 });
    const seq = Array.from({ length: 10 }, () => b.next());
    expect(seq.slice(0, 7)).toEqual([500, 1000, 2000, 4000, 8000, 16_000, 30_000]);
    expect(Math.max(...seq)).toBe(30_000);
  });

  it("jitters within [base, ceiling] — never below the base (no hot loop), never above the ceiling", () => {
    const lo = new Backoff({ baseMs: 500, capMs: 30_000, random: () => 0 });
    expect([lo.next(), lo.next(), lo.next()]).toEqual([500, 500, 500]);
    let r = 0;
    const mid = new Backoff({ baseMs: 1000, capMs: 30_000, random: () => (r += 0.25) % 1 });
    for (let i = 0; i < 20; i++) {
      const d = mid.next();
      expect(d).toBeGreaterThanOrEqual(1000);
      expect(d).toBeLessThanOrEqual(30_000);
    }
  });

  it("reset() starts over at the base; attempts counts the delays handed out", () => {
    const b = new Backoff({ baseMs: 100, capMs: 1000, random: () => 1 });
    b.next();
    b.next();
    expect(b.attempts).toBe(2);
    b.reset();
    expect(b.attempts).toBe(0);
    expect(b.next()).toBe(100);
  });
});

describe("session auth-error classification", () => {
  it("AG8001 (Invalid Token — verified) is a session error; it is marked verified", () => {
    expect(isSessionAuthError(new BrokerError("AG8001", "Invalid Token"))).toBe(true);
    expect(SESSION_ERROR_CODES.AG8001!.verified).toBe(true);
  });

  it("the unverified relatives are classified too, and are marked unverified", () => {
    for (const code of ["AG8002", "AG8003", "AB1010", "AB1011"]) {
      expect(isSessionAuthError(new BrokerError(code, "x"))).toBe(true);
      expect(SESSION_ERROR_CODES[code]!.verified).toBe(false);
    }
  });

  it("HTTP 401 is a session error; HTTP 403 is NOT (Angel uses 403 for rate limiting)", () => {
    expect(isSessionAuthError(new BrokerError("HTTP_401", "x"))).toBe(true);
    expect(isSessionAuthError(new BrokerError("HTTP_403", "x"))).toBe(false);
  });

  it("business rejections, transport errors and plain errors are not session errors", () => {
    for (const code of ["AB4008", "AB1004", "TIMEOUT", "NETWORK", "INVALID_JSON", "HTTP_500"]) {
      expect(isSessionAuthError(new BrokerError(code, "x"))).toBe(false);
    }
    expect(isSessionAuthError(new Error("AG8001"))).toBe(false);
    expect(isSessionAuthError(null)).toBe(false);
  });
});
