// Wave 2 R3a — SmartApiRest reports a session error to the SessionManager hook, and retries ONCE
// with the new JWT — but only for retry-safe calls (reads, cancel). placeOrder / modifyOrder are
// never re-sent by the REST layer (an auth-rejected order did not happen; R1 owns entries).

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { BrokerError, SmartApiRest } from "../../src/broker/smartApiRest.ts";

let server: ReturnType<typeof Bun.serve>;
let base: string;
/** JWTs the mock accepts. */
let goodJwt = "jwt-2";
const seen: { path: string; auth: string | null }[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      const auth = req.headers.get("authorization");
      seen.push({ path, auth });
      if (auth !== `Bearer ${goodJwt}`) {
        return Response.json({ status: false, message: "Invalid Token", errorcode: "AG8001", data: null });
      }
      return Response.json({ status: true, message: "SUCCESS", errorcode: "", data: { ok: path } });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.stop(true));
beforeEach(() => {
  seen.length = 0;
  goodJwt = "jwt-2";
});

function client(onAuthError?: (info: { code: string; path: string; jwt: string }) => Promise<boolean>) {
  let jwt = "jwt-1";
  const rest = new SmartApiRest({
    baseUrl: base,
    apiKey: "k",
    getJwt: () => jwt,
    readMinIntervalMs: 0,
    ...(onAuthError ? { onAuthError } : {}),
  });
  return { rest, setJwt: (j: string) => (jwt = j) };
}

describe("SmartApiRest — session errors", () => {
  it("a read that fails with AG8001 reports it (with the jwt it used), and retries once after a re-mint", async () => {
    const calls: { code: string; path: string; jwt: string }[] = [];
    const c = client(async (info) => {
      calls.push(info);
      c.setJwt("jwt-2"); // the SessionManager minted a fresh session
      return true;
    });
    const data = await c.rest.post<{ ok: string }>("/rest/secure/angelbroking/order/v1/getOrderBook", {});
    expect(data.ok).toBe("/rest/secure/angelbroking/order/v1/getOrderBook");
    expect(calls).toEqual([{ code: "AG8001", path: "/rest/secure/angelbroking/order/v1/getOrderBook", jwt: "jwt-1" }]);
    expect(seen.map((s) => s.auth)).toEqual(["Bearer jwt-1", "Bearer jwt-2"]);
  });

  it("cancelOrder is retry-safe (idempotent) and is retried once", async () => {
    const c = client(async () => {
      c.setJwt("jwt-2");
      return true;
    });
    await c.rest.post("/rest/secure/angelbroking/order/v1/cancelOrder", { orderid: "1" });
    expect(seen.length).toBe(2);
  });

  it("placeOrder and modifyOrder are NEVER re-sent: the hook still hears of it, the error is thrown", async () => {
    for (const path of ["/rest/secure/angelbroking/order/v1/placeOrder", "/rest/secure/angelbroking/order/v1/modifyOrder"]) {
      seen.length = 0;
      let reported = 0;
      const c = client(async () => {
        reported += 1;
        c.setJwt("jwt-2");
        return true;
      });
      const err = await c.rest.post(path, {}).catch((e) => e);
      expect(err).toBeInstanceOf(BrokerError);
      expect((err as BrokerError).errorcode).toBe("AG8001");
      expect(reported).toBe(1);
      expect(seen.length).toBe(1);
    }
  });

  it("no retry when the hook says no new session (re-mint refused / failed): the error is thrown", async () => {
    const c = client(async () => false);
    const err = await c.rest.post("/rest/secure/angelbroking/order/v1/getOrderBook", {}).catch((e) => e);
    expect((err as BrokerError).errorcode).toBe("AG8001");
    expect(seen.length).toBe(1);
  });

  it("retries at most ONCE (a second auth error after the re-mint is thrown, not looped)", async () => {
    goodJwt = "never";
    let reported = 0;
    const c = client(async () => {
      reported += 1;
      return true;
    });
    const err = await c.rest.post("/rest/secure/angelbroking/order/v1/getOrderBook", {}).catch((e) => e);
    expect((err as BrokerError).errorcode).toBe("AG8001");
    expect(seen.length).toBe(2);
    expect(reported).toBe(1);
  });

  it("an unauthed call (login) never reports a session error", async () => {
    let reported = 0;
    const c = client(async () => {
      reported += 1;
      return true;
    });
    await c.rest.post("/rest/auth/angelbroking/user/v1/loginByPassword", {}, { authed: false }).catch(() => {});
    expect(reported).toBe(0);
  });

  it("a hook that throws does not change the outcome (the original error is thrown)", async () => {
    const c = client(async () => {
      throw new Error("boom");
    });
    const err = await c.rest.post("/rest/secure/angelbroking/order/v1/getOrderBook", {}).catch((e) => e);
    expect((err as BrokerError).errorcode).toBe("AG8001");
  });
});
