// Hook tests for the read-path TanStack Query hooks (web/app/lib/queries.ts).
//
// The hooks wrap the server functions in core-fns; here we MOCK that module so no
// RPC / TanStack Start runtime is needed, render the hooks under a test
// QueryClientProvider, and assert: (1) the right server fn is called, (2) the data
// flows through, (3) the polling hooks carry a refetchInterval, and (4) the
// read-mostly hooks (symbols/settings) do NOT poll.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// Mock the server functions the hooks call. Each is an async fn returning a canned
// payload; the mock identity lets us assert which one each hook invoked.
const getStatus = vi.fn();
const getSymbols = vi.fn();
const getPositions = vi.fn();
const getLog = vi.fn();
const getSettings = vi.fn();
const getSystemReport = vi.fn();
const getStrategyReport = vi.fn();

vi.mock("@/server/core-fns", () => ({
  getStatus: (...args: unknown[]) => getStatus(...args),
  getSymbols: (...args: unknown[]) => getSymbols(...args),
  getPositions: (...args: unknown[]) => getPositions(...args),
  getLog: (...args: unknown[]) => getLog(...args),
  getSettings: (...args: unknown[]) => getSettings(...args),
  getSystemReport: (...args: unknown[]) => getSystemReport(...args),
  getStrategyReport: (...args: unknown[]) => getStrategyReport(...args),
}));

import {
  useStatus,
  useSymbols,
  usePositions,
  useLog,
  useSettings,
  useSystemReport,
  useStrategyReport,
  statusQueryOptions,
  symbolsQueryOptions,
  positionsQueryOptions,
  logQueryOptions,
  settingsQueryOptions,
  systemReportQueryOptions,
  strategyReportQueryOptions,
} from "@/lib/queries";

function wrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  getStatus.mockResolvedValue({ killSwitch: true, openPositions: 2 });
  getSymbols.mockResolvedValue([{ symbol: "RELIANCE" }]);
  getPositions.mockResolvedValue({ active: [], closed: [] });
  getLog.mockResolvedValue([{ id: 1, type: "decision" }]);
  getSettings.mockResolvedValue({ maxOpenPositions: 5 });
  getSystemReport.mockResolvedValue({ webhooks: { total: 7 }, notes: ["x"] });
  getStrategyReport.mockResolvedValue({ rows: [{ symbol: "RELIANCE", trades: 3 }], bySide: null });
});

describe("read-path query hooks", () => {
  it("useStatus fetches status and exposes the data", async () => {
    const { result } = renderHook(() => useStatus(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(result.current.data).toMatchObject({ killSwitch: true, openPositions: 2 });
  });

  it("usePositions fetches positions", async () => {
    const { result } = renderHook(() => usePositions(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getPositions).toHaveBeenCalledTimes(1);
    expect(result.current.data).toEqual({ active: [], closed: [] });
  });

  it("useSymbols fetches the symbol universe", async () => {
    const { result } = renderHook(() => useSymbols(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getSymbols).toHaveBeenCalledTimes(1);
    expect(result.current.data?.[0]).toMatchObject({ symbol: "RELIANCE" });
  });

  it("useLog fetches the activity log with the default limit", async () => {
    const { result } = renderHook(() => useLog(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getLog).toHaveBeenCalledTimes(1);
    // The limit the key is built from must be the limit actually fetched.
    expect(getLog).toHaveBeenCalledWith({ data: { limit: 100 } });
    expect(result.current.data?.[0]).toMatchObject({ id: 1 });
  });

  it("useLog forwards an explicit limit to the server fn", async () => {
    const { result } = renderHook(() => useLog(25), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    // Previously the key was ["log", 25] but getLog() was called with no args,
    // so the limit was silently ignored — this asserts it is now threaded.
    expect(getLog).toHaveBeenCalledWith({ data: { limit: 25 } });
  });

  it("useSettings fetches global settings", async () => {
    const { result } = renderHook(() => useSettings(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(result.current.data).toMatchObject({ maxOpenPositions: 5 });
  });

  it("useSystemReport forwards the filters and exposes the report", async () => {
    const filters = { from: "2026-06-01", to: "2026-06-14", mode: "live" as const };
    const { result } = renderHook(() => useSystemReport(filters), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getSystemReport).toHaveBeenCalledWith({ data: filters });
    expect(result.current.data).toMatchObject({ webhooks: { total: 7 } });
  });

  it("useStrategyReport forwards the filters and exposes the rows", async () => {
    const filters = { from: "2026-06-01", to: "2026-06-14", symbol: "RELIANCE" };
    const { result } = renderHook(() => useStrategyReport(filters), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getStrategyReport).toHaveBeenCalledWith({ data: filters });
    expect(result.current.data?.rows[0]).toMatchObject({ symbol: "RELIANCE", trades: 3 });
  });
});

describe("query option factories", () => {
  it("use stable, hierarchical query keys", () => {
    expect(statusQueryOptions().queryKey).toEqual(["status"]);
    expect(symbolsQueryOptions().queryKey).toEqual(["symbols"]);
    expect(positionsQueryOptions().queryKey).toEqual(["positions"]);
    expect(logQueryOptions().queryKey).toEqual(["log", 100]);
    expect(logQueryOptions(25).queryKey).toEqual(["log", 25]);
    expect(settingsQueryOptions().queryKey).toEqual(["settings"]);
    // Report keys include the filters so a filter change is a distinct cache entry.
    const f = { from: "2026-06-01", to: "2026-06-14", mode: "live" as const };
    expect(systemReportQueryOptions(f).queryKey).toEqual(["reports", "system", f]);
    expect(strategyReportQueryOptions(f).queryKey).toEqual(["reports", "strategy", f]);
  });

  it("status and positions poll on an interval; symbols and settings do not", () => {
    expect(statusQueryOptions().refetchInterval).toBeGreaterThan(0);
    expect(positionsQueryOptions().refetchInterval).toBeGreaterThan(0);
    // Read-mostly config: no polling (refreshed on demand / navigation).
    expect(symbolsQueryOptions().refetchInterval).toBeUndefined();
    expect(settingsQueryOptions().refetchInterval).toBeUndefined();
  });

  it("read-mostly queries carry a non-zero staleTime", () => {
    expect(symbolsQueryOptions().staleTime).toBeGreaterThan(0);
    expect(settingsQueryOptions().staleTime).toBeGreaterThan(0);
  });
});
