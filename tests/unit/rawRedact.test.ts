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

  it("ignores empty and too-short (< 4 chars) secret values (never shreds ordinary text)", () => {
    expect(redactRawText("same text abc", ["", "s", "ab", "abc"])).toBe("same text abc");
  });

  // Review addendum — a 4-digit MPIN is scrubbed by VALUE too, but only as a whole token, so
  // order ids / prices that merely contain the digits survive.
  it("scrubs a 4-digit MPIN by value as a whole token only", () => {
    expect(redactRawText("pin is 1234, order 261130000001234, price 12345, x1234y", ["1234"])).toBe(
      "pin is ***, order 261130000001234, price 12345, x1234y",
    );
    expect(JSON.parse(redactRawText('{"note":"pin is 1234","orderid":"261130000001234"}', ["1234"]))).toEqual({
      note: "pin is ***",
      orderid: "261130000001234",
    });
  });

  it("redacts auth / apikey / api_key keys", () => {
    expect(JSON.parse(redactRawText('{"auth":"unkauth1","apikey":"k-1","api_key":"k-2","author":"me"}', []))).toEqual({
      auth: "***",
      apikey: "***",
      api_key: "***",
      author: "me",
    });
  });

  // T0b review R5 — non-string values under secret keys (from /tmp/t0b-review/redact.ts).
  it("redacts NUMBER values under secret keys, including a 4-digit MPIN and a numeric user-id", () => {
    const out = redactRawText('{"secret":98765432,"mpin":1234,"totp":123456,"user-id":123456789,"price":1234}', []);
    expect(JSON.parse(out)).toEqual({ secret: "***", mpin: "***", totp: "***", "user-id": "***", price: 1234 });
    expect(out).not.toContain("98765432");
    expect(out).not.toContain("123456789");
  });

  it("redacts booleans, nulls are left alone", () => {
    expect(JSON.parse(redactRawText('{"jwtToken":true,"feedToken":null}', []))).toEqual({ jwtToken: "***", feedToken: null });
  });

  it("redacts OBJECT and ARRAY values under secret keys", () => {
    const out = redactRawText('{"secret":{"v":"someothervalue"},"apikey":["k1-long-value"],"ok":{"n":1}}', []);
    expect(JSON.parse(out)).toEqual({ secret: "***", apikey: "***", ok: { n: 1 } });
    expect(out).not.toContain("someothervalue");
  });

  it("redacts a secret key written with JSON escapes", () => {
    const out = redactRawText('{"sec\\u0072et":"unknownsecretval"}', []);
    expect(out).not.toContain("unknownsecretval");
  });

  it("redacts a configured secret that appears JSON-escaped in the text", () => {
    const out = redactRawText('{"msg":"WHSEC\\u0052ET123"}', ["WHSECRET123"]);
    expect(JSON.parse(out).msg).not.toContain("WHSECRET123");
    expect(out).not.toContain("WHSEC\\u0052ET123");
  });

  it("redacts key=value / key: value pairs in plain (non-JSON) text", () => {
    const out = redactRawText("login secret: totally-other-secret password=hunter22 mpin 1234 ok", []);
    expect(out).not.toContain("totally-other-secret");
    expect(out).not.toContain("hunter22");
    expect(out).toContain("login");
  });

  it("redacts token / passphrase / access_token keys (reviewer's unusual-key probe)", () => {
    const out = JSON.parse(redactRawText('{"passphrase":"unkpass1","token":"unktoken1","access_token":"a1b2c3d4","symboltoken":"3045"}', []));
    expect(out).toEqual({ passphrase: "***", token: "***", access_token: "***", symboltoken: "3045" });
  });

  it("keeps the original bytes when only string values needed redacting", () => {
    const body = '{ "secret" :\n "abc def", "symbol":"SBIN" }';
    expect(redactRawText(body, [])).toBe('{ "secret" :\n "***", "symbol":"SBIN" }');
  });
});

