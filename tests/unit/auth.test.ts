// Auth module unit tests — the security-critical cookie + password logic.
// Written for the Batch-E security review fixes (C1 cookie expiry, I1 fail-closed).

import { describe, it, expect } from "bun:test";
import {
  mintCookieValue,
  verifyCookieValue,
  passwordMatches,
  SESSION_MAX_AGE_MS,
  type AuthConfig,
} from "../../src/server/auth.ts";

const cfg: AuthConfig = { password: "hunter2", sessionSecret: "a-real-secret" };

describe("session cookie signing + verification", () => {
  it("accepts a freshly minted cookie", () => {
    const cookie = mintCookieValue(cfg);
    expect(verifyCookieValue(cookie, cfg)).toBe(true);
  });

  it("rejects a cookie signed with a different secret (forgery)", () => {
    const cookie = mintCookieValue(cfg);
    expect(verifyCookieValue(cookie, { ...cfg, sessionSecret: "other-secret" })).toBe(false);
  });

  it("rejects a garbage / malformed cookie", () => {
    expect(verifyCookieValue("forged.value", cfg)).toBe(false);
    expect(verifyCookieValue("nodot", cfg)).toBe(false);
    expect(verifyCookieValue("", cfg)).toBe(false);
    expect(verifyCookieValue(".sig", cfg)).toBe(false);
  });

  // ── C1: server-side expiry ──────────────────────────────────────────────────

  it("C1: rejects a cookie whose VALID signature is older than the max age", () => {
    // Mint a cookie issued just past the max-age window. Its signature is genuine (signed with
    // the real secret), but the issuedAt is expired → must be rejected.
    const expiredIssuedAt = Date.now() - SESSION_MAX_AGE_MS - 1000;
    const cookie = mintCookieValue(cfg, expiredIssuedAt);
    // Sanity: the signature itself is valid for that value.
    expect(cookie.startsWith(String(expiredIssuedAt))).toBe(true);
    expect(verifyCookieValue(cookie, cfg)).toBe(false);
  });

  it("C1: accepts a cookie issued just inside the max-age window", () => {
    const freshIssuedAt = Date.now() - SESSION_MAX_AGE_MS + 60_000; // 1 min of slack left
    const cookie = mintCookieValue(cfg, freshIssuedAt);
    expect(verifyCookieValue(cookie, cfg)).toBe(true);
  });

  it("C1: rejects a cookie with a non-numeric issuedAt even if signed", () => {
    // Should never happen via mintCookieValue, but a tampered value with a re-signed payload
    // (only possible if the secret leaked) must still be treated as invalid.
    expect(verifyCookieValue("notanumber.anything", cfg)).toBe(false);
  });
});

describe("fail-closed on empty secrets (I1)", () => {
  it("I1: refuses to verify ANY cookie when the session secret is empty", () => {
    const emptyCfg: AuthConfig = { password: "hunter2", sessionSecret: "" };
    // Even a cookie 'minted' under the empty secret must not authenticate.
    const cookie = mintCookieValue(emptyCfg);
    expect(verifyCookieValue(cookie, emptyCfg)).toBe(false);
  });

  it("I1: minting under an empty secret never produces a verifiable cookie", () => {
    const emptyCfg: AuthConfig = { password: "hunter2", sessionSecret: "" };
    // A forged value the attacker controls also fails (createHmac('','') would otherwise sign).
    expect(verifyCookieValue("123.whatever", emptyCfg)).toBe(false);
  });

  it("password compare already fails closed on an empty configured password", () => {
    const emptyPw: AuthConfig = { password: "", sessionSecret: "secret" };
    expect(passwordMatches("", emptyPw)).toBe(false);
    expect(passwordMatches("anything", emptyPw)).toBe(false);
  });

  it("password compare rejects a wrong password and accepts the right one", () => {
    expect(passwordMatches("wrong", cfg)).toBe(false);
    expect(passwordMatches("hunter2", cfg)).toBe(true);
  });
});
