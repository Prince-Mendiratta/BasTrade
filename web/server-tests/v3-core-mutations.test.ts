// Trading rules v3 — the web's write / read path for a symbol's signal mode (written before the code).
//   • saveSymbolConfig sends signalMode, the stop in points and targetMode for a v3 symbol (EQ or FUT);
//     a v2 save that never touched them sends none (the core keeps the stored mode when omitted),
//     and switching a symbol back to v2 sends signalMode v2_entry_only explicitly.
//   • fetchSymbols reads signalMode (absent = v2) and targetMode.

import { describe, test, expect } from "vitest";
import type { CoreClient } from "@/lib/core-client";
import { fetchSymbols } from "@/server/core-data";
import { saveSymbolConfig } from "@/server/core-mutations";

function stub(getResult: unknown = {}) {
  const posts: Array<{ path: string; body: unknown }> = [];
  const client = {
    async get<T = unknown>(): Promise<T> {
      return getResult as T;
    },
    async post<T = unknown>(path: string, body?: unknown): Promise<T> {
      posts.push({ path, body });
      return { ok: true, symbol: "X" } as T;
    },
  } as unknown as CoreClient;
  return { client, posts };
}

const EQ = { symbol: "RELIANCE", enabled: true, product: "MIS" as const, qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1 };

describe("v3 — saveSymbolConfig", () => {
  test("a v3 equity symbol sends signalMode, slPoints and targetMode", async () => {
    const { client, posts } = stub();
    await saveSymbolConfig(client, { ...EQ, signalMode: "v3_long_short_exit", slPoints: 30, targetMode: "none" });
    expect(posts[0]!.body).toEqual({ ...EQ, signalMode: "v3_long_short_exit", slPoints: 30, targetMode: "none" });
  });

  test("a fixed target sends its points", async () => {
    const { client, posts } = stub();
    await saveSymbolConfig(client, { ...EQ, signalMode: "v3_long_short_exit", slPoints: 30, targetMode: "fixed", targetPoints: 60 });
    expect(posts[0]!.body).toMatchObject({ targetMode: "fixed", targetPoints: 60 });
  });

  test("switching back to v2 sends signalMode v2_entry_only and no v3 fields", async () => {
    const { client, posts } = stub();
    await saveSymbolConfig(client, { ...EQ, signalMode: "v2_entry_only", slPoints: 30, targetMode: "none" });
    expect(posts[0]!.body).toEqual({ ...EQ, signalMode: "v2_entry_only" });
  });

  test("a v3 future sends its futures fields plus the v3 ones", async () => {
    const { client, posts } = stub();
    await saveSymbolConfig(client, {
      ...EQ, symbol: "NIFTY1!", qty: 0, kind: "FUT", underlying: "NIFTY", lots: 1, bandRef: "traded", exitMode: "pct",
      signalMode: "v3_long_short_exit", slPoints: 30, targetMode: "none",
    });
    expect(posts[0]!.body).toMatchObject({ kind: "FUT", underlying: "NIFTY", signalMode: "v3_long_short_exit", slPoints: 30, targetMode: "none" });
  });
});

describe("v3 — fetchSymbols", () => {
  test("reads signalMode (absent = v2) and targetMode", async () => {
    const { client } = stub({
      symbols: [
        { ...EQ, paperMode: true, paperSlippageTicks: 1 },
        { ...EQ, symbol: "TCS", paperMode: true, paperSlippageTicks: 1, signalMode: "v3_long_short_exit", slPoints: 25, targetMode: "none" },
      ],
    });
    const [a, b] = await fetchSymbols(client);
    expect(a!.signalMode).toBe("v2_entry_only");
    expect(b).toMatchObject({ signalMode: "v3_long_short_exit", slPoints: 25, targetMode: "none" });
  });
});
