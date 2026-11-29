// TanStack Query option factories + hooks for the read-path screens.
//
// Each factory returns queryOptions() the loader can prefetch (ensureQueryData)
// and the component can consume via useQuery — sharing ONE query key so the cache
// is hit on both sides. Stale times follow how volatile the data is:
//   • status / positions — live operational state → poll on an interval.
//   • symbols / settings — change rarely (operator-driven) → read-mostly with a
//     short staleTime and no polling; refreshed on navigation or after a mutation.
//
// The hooks call the server functions in core-fns (server-only RPC). Tests mock
// that module, so these hooks are exercised with no real network.

import { queryOptions, useQuery } from "@tanstack/react-query";
import {
  getStatus,
  getSymbols,
  getPositions,
  getLog,
  getSettings,
  getSystemReport,
  getStrategyReport,
  getRecentTraces,
  getTrace,
  getLatencyMetrics,
  getCoreHealth,
} from "@/server/core-fns";
import type { ReportFilters } from "@/server/core-data";

/** Poll cadence for live operational state (status, positions). */
const LIVE_REFETCH_MS = 5_000;
/** How long live state is considered fresh before a background refetch. */
const LIVE_STALE_MS = 2_000;
/** Read-mostly config (symbols, settings) freshness window. */
const CONFIG_STALE_MS = 30_000;
/** The activity log refreshes alongside the live state. */
const LOG_REFETCH_MS = 5_000;

export function statusQueryOptions() {
  return queryOptions({
    queryKey: ["status"] as const,
    queryFn: () => getStatus(),
    staleTime: LIVE_STALE_MS,
    refetchInterval: LIVE_REFETCH_MS,
  });
}

export function positionsQueryOptions() {
  return queryOptions({
    queryKey: ["positions"] as const,
    queryFn: () => getPositions(),
    staleTime: LIVE_STALE_MS,
    refetchInterval: LIVE_REFETCH_MS,
  });
}

export function logQueryOptions(limit = 100) {
  return queryOptions({
    queryKey: ["log", limit] as const,
    // Thread `limit` into the fetch so the key matches what is actually fetched.
    queryFn: () => getLog({ data: { limit } }),
    staleTime: LIVE_STALE_MS,
    refetchInterval: LOG_REFETCH_MS,
  });
}

export function symbolsQueryOptions() {
  return queryOptions({
    queryKey: ["symbols"] as const,
    queryFn: () => getSymbols(),
    staleTime: CONFIG_STALE_MS,
  });
}

export function settingsQueryOptions() {
  return queryOptions({
    queryKey: ["settings"] as const,
    queryFn: () => getSettings(),
    staleTime: CONFIG_STALE_MS,
  });
}

/** Reports are read-mostly (filter-driven, manual refresh) — no polling. */
const REPORT_STALE_MS = 30_000;

export function systemReportQueryOptions(filters: ReportFilters) {
  return queryOptions({
    // The filters are part of the key so each filter combination is its own
    // cache entry (qk-include-dependencies).
    queryKey: ["reports", "system", filters] as const,
    queryFn: () => getSystemReport({ data: filters }),
    staleTime: REPORT_STALE_MS,
  });
}

export function strategyReportQueryOptions(filters: ReportFilters) {
  return queryOptions({
    queryKey: ["reports", "strategy", filters] as const,
    queryFn: () => getStrategyReport({ data: filters }),
    staleTime: REPORT_STALE_MS,
  });
}

export function useStatus() {
  return useQuery(statusQueryOptions());
}

export function usePositions() {
  return useQuery(positionsQueryOptions());
}

export function useLog(limit = 100) {
  return useQuery(logQueryOptions(limit));
}

export function useSymbols() {
  return useQuery(symbolsQueryOptions());
}

export function useSettings() {
  return useQuery(settingsQueryOptions());
}

export function useSystemReport(filters: ReportFilters) {
  return useQuery(systemReportQueryOptions(filters));
}

export function useStrategyReport(filters: ReportFilters) {
  return useQuery(strategyReportQueryOptions(filters));
}

// ── latency / traces (v2 Batch D) ────────────────────────────────────────────
/** New alerts land every few seconds at most; 10 s keeps the list current. */
const TRACES_REFETCH_MS = 10_000;
/** Percentiles over hours/days move slowly. */
const METRICS_REFETCH_MS = 30_000;

export function recentTracesQueryOptions(limit = 50) {
  return queryOptions({
    queryKey: ["traces", "recent", limit] as const,
    queryFn: () => getRecentTraces({ data: { limit } }),
    staleTime: LIVE_STALE_MS,
    refetchInterval: TRACES_REFETCH_MS,
  });
}

/** One alert's timeline. Idle until an id is chosen. */
export function traceQueryOptions(traceId: string | null) {
  return queryOptions({
    queryKey: ["traces", "one", traceId] as const,
    queryFn: () => getTrace({ data: { id: traceId ?? "" } }),
    enabled: traceId !== null && traceId.length > 0,
    // Fills / exits keep appending to a trace; refresh it while it's open.
    staleTime: LIVE_STALE_MS,
    refetchInterval: TRACES_REFETCH_MS,
  });
}

export function latencyMetricsQueryOptions(windowSec: number) {
  return queryOptions({
    queryKey: ["metrics", "latency", windowSec] as const,
    queryFn: () => getLatencyMetrics({ data: { windowSec } }),
    staleTime: 10_000,
    refetchInterval: METRICS_REFETCH_MS,
  });
}

export function coreHealthQueryOptions() {
  return queryOptions({
    queryKey: ["health"] as const,
    queryFn: () => getCoreHealth(),
    staleTime: 60_000,
  });
}

export function useRecentTraces(limit = 50) {
  return useQuery(recentTracesQueryOptions(limit));
}

export function useTrace(traceId: string | null) {
  return useQuery(traceQueryOptions(traceId));
}

export function useLatencyMetrics(windowSec: number) {
  return useQuery(latencyMetricsQueryOptions(windowSec));
}

export function useCoreHealth() {
  return useQuery(coreHealthQueryOptions());
}
