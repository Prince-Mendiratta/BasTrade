// Token redaction helper — defence-in-depth for log/audit strings.

import { describe, it, expect } from "bun:test";
import { redactTokens } from "../../src/util/redact.ts";

describe("redactTokens", () => {
  it("replaces jwt + feed token substrings with ***", () => {
    const msg = "connect failed for url ws://x with jwt=abc-very-long and feed=def-also-long";
    const out = redactTokens(msg, { jwtToken: "abc-very-long", feedToken: "def-also-long" });
    expect(out).toBe("connect failed for url ws://x with jwt=*** and feed=***");
  });

  it("returns the message unchanged when tokens is undefined / null", () => {
    expect(redactTokens("hello", undefined)).toBe("hello");
    expect(redactTokens("hello", null)).toBe("hello");
  });

  it("skips empty / missing tokens (defensive: partial session must not crash)", () => {
    expect(redactTokens("hello jwt-x", { jwtToken: "jwt-x" })).toBe("hello ***");
    expect(redactTokens("hello jwt-x", { jwtToken: "", feedToken: undefined })).toBe("hello jwt-x");
    expect(redactTokens("hello", {})).toBe("hello");
  });

  it("is idempotent (running twice does not double-replace)", () => {
    const tokens = { jwtToken: "abc", feedToken: "def" };
    const once = redactTokens("abc and def", tokens);
    expect(once).toBe("*** and ***");
    const twice = redactTokens(once, tokens);
    expect(twice).toBe("*** and ***");
  });
});
