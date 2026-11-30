// F6 review — a core error's MESSAGE carries its `error`, else its `reason`: only the message
// survives the server-function boundary (the CoreClientError class does not).

import { describe, expect, test } from "vitest";
import { createCoreClient } from "@/lib/core-client";

function client(status: number, body: unknown) {
  const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/api/login")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "set-cookie": "bt_session=x; Path=/" } });
    }
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return createCoreClient({ baseURL: "http://core", password: "pw", fetch: fetchImpl });
}

describe("core error messages", () => {
  test("error wins; else reason; else the status", async () => {
    await expect(client(409, { ok: false, error: "symbol_exists", symbol: "INFY" }).post("/api/symbols")).rejects.toThrow(/^symbol_exists$/);
    await expect(client(409, { ok: false, reason: "open_position" }).post("/api/symbols/X/mode")).rejects.toThrow(/^open_position$/);
    await expect(client(500, null).get("/api/status")).rejects.toThrow("core request failed (500)");
  });
});
