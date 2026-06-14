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

export const getLog = createServerFn({ method: "GET" }).handler(
  (): Promise<CoreLogEntry[]> => fetchLog(getCoreClient()),
);

export const getSettings = createServerFn({ method: "GET" }).handler(
  (): Promise<CoreSettings> => fetchSettings(getCoreClient()),
);
