// Server functions (TanStack Start) for the read-path screens.
//
// Each wraps a pure data shaper from core-data.ts with the singleton core client.
// They run ONLY on the app's server (createServerFn): the browser invokes them as
// RPC, so the core's password + session cookie never reach the client bundle.
//
// The shaping/validation logic lives in core-data.ts (unit-tested against a
// mocked core-client); these wrappers are intentionally thin so there is nothing
// here that needs the TanStack Start runtime to be exercised in a unit test.

import { createServerFn } from "@tanstack/react-start";
import { getCoreClient } from "@/lib/core-client";
import {
  fetchStatus,
  fetchSymbols,
  fetchPositions,
  fetchLog,
  fetchSettings,
  type CoreStatus,
  type CoreSymbol,
  type CorePositions,
  type CoreLogEntry,
  type CoreSettings,
} from "./core-data";

export const getStatus = createServerFn({ method: "GET" }).handler(
  (): Promise<CoreStatus> => fetchStatus(getCoreClient()),
);

export const getSymbols = createServerFn({ method: "GET" }).handler(
  (): Promise<CoreSymbol[]> => fetchSymbols(getCoreClient()),
);

export const getPositions = createServerFn({ method: "GET" }).handler(
  (): Promise<CorePositions> => fetchPositions(getCoreClient()),
);

/**
 * Activity log. Accepts a validated `{ limit }` so the limit the query key is built
 * from is the limit actually fetched (Batch-3 review fix: the key carried `limit`
 * but the fetch ignored it). Defaults to 100, clamped to a sane 1..500 window.
 */
export const getLog = createServerFn({ method: "GET" })
  .validator((input: unknown): { limit: number } => {
    const raw =
      input && typeof input === "object" && "limit" in input
        ? (input as { limit: unknown }).limit
        : undefined;
    const n = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : 100;
    return { limit: Math.min(500, Math.max(1, n)) };
  })
  .handler(({ data }): Promise<CoreLogEntry[]> => fetchLog(getCoreClient(), data.limit));

export const getSettings = createServerFn({ method: "GET" }).handler(
  (): Promise<CoreSettings> => fetchSettings(getCoreClient()),
);
