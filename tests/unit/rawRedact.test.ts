// T0b — redaction for the raw webhook / order-update recorder. Byte-preserving: only secret
// values are replaced, so a recorded body can later be replayed (or contract-tested) verbatim.

import { describe, it, expect } from "bun:test";
import { redactRawText } from "../../src/observability/rawRecorder.ts";

const JWT = "eyJhbGciOiJIUzUxMiJ9.eyJzdWIiOiJBMTIzNDU2In0.sig-abcdef";
const FEED = "feedtok-0123456789";
const API_KEY = "apikey-XYZ987";
const CLIENT = "A1234567";
const SECRET = "tv-shared-secret-42";

describe("redactRawText", () => {
  it("redacts the webhook secret by key, keeping every other byte", () => {
    const body = '{"secret": "anything", "symbol":"SBIN","price":812.5,"barTime":"2026-11-30T04:00:00Z","action":"BUY"}';
    expect(redactRawText(body, [])).toBe(
      '{"secret": "***", "symbol":"SBIN","price":812.5,"barTime":"2026-11-30T04:00:00Z","action":"BUY"}',
    );
  });

  it("redacts secret-named keys case-insensitively and in nested objects (order updates)", () => {
    const msg = JSON.stringify({
      "user-id": CLIENT,
      "status-code": "200",
      orderData: { clientcode: CLIENT, ordertag: "BTCANARYE1", Authorization: "Bearer x", feedToken: "f" },
    });
    const out = redactRawText(msg, []);
    const parsed = JSON.parse(out);
    expect(parsed["user-id"]).toBe("***");
    expect(parsed.orderData.clientcode).toBe("***");
    expect(parsed.orderData.Authorization).toBe("***");
    expect(parsed.orderData.feedToken).toBe("***");
    expect(parsed.orderData.ordertag).toBe("BTCANARYE1");
    expect(parsed["status-code"]).toBe("200");
  });

  it("replaces known secret VALUES anywhere (plain text bodies, unknown keys, error strings)", () => {
    const plain = `BUY SBIN secret=${SECRET} jwt ${JWT} feed ${FEED} key ${API_KEY} client ${CLIENT}`;
    const out = redactRawText(plain, [SECRET, JWT, FEED, API_KEY, CLIENT]);
    for (const s of [SECRET, JWT, FEED, API_KEY, CLIENT]) expect(out).not.toContain(s);
    expect(out).toContain("BUY SBIN");
  });

  it("handles escaped quotes inside a secret value", () => {
    const body = '{"secret":"a\\"b\\"c","symbol":"X"}';
    expect(redactRawText(body, [])).toBe('{"secret":"***","symbol":"X"}');
  });

  it("ignores empty and too-short secret values (never shreds ordinary text)", () => {
    expect(redactRawText("same text", ["", "s", "ab"])).toBe("same text");
  });
});
