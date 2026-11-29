// Read-path data shapers for the control-plane screens.
//
// Each function takes a CoreClient and returns the typed shape a screen consumes.
// Keeping the shaping here (separate from the createServerFn wrappers in
// core-fns.ts) means the field mapping is pure and unit-testable against a mocked
// core-client with NO real network and NO TanStack Start runtime.
//
// Every type below is derived from the core's ACTUAL JSON responses — confirmed
// against:
//   • src/server/dashboard.ts        — GET /api/status, /api/settings, /api/log
//   • src/store/repositories.ts      — SymbolConfig, OpenPosition, ClosedPosition,
//                                       AuditRow shapes returned by the repos
// Do NOT invent fields the core does not send.

import type { CoreClient } from "@/lib/core-client";
import { LATENCY_WINDOWS } from "@/lib/latency-windows";

// ── status (GET /api/status) ────────────────────────────────────────────────
// Mirrors the object the dashboard handler builds in src/server/dashboard.ts.

export interface CoreStatus {
  /** An Angel session JWT is present (broker reachable). */
  sessionValid: boolean;
  /** Today's total capital re-confirmed by the operator. */
  capitalConfirmed: boolean;
  /** Kill switch state: true = ARMED = trading allowed. */
  killSwitch: boolean;
  /** Count of open + pending positions. */
  openPositions: number;
  /** Live-lane realised P&L for today (₹). */
  realizedPnl: number;
  /** Daily max-loss cap (₹); 0 = off. */
  maxDailyLoss: number;
  /** Live capital cap (₹). */
  totalCapital: number;
  /** Paper capital cap (₹). */
  paperTotalCapital: number;
  /** Live-lane capital deployed today (₹). */
  deployedCapital: number;
  /** Number of entries taken today. */
  tradesCount: number;
  /** Daily-loss halt tripped. */
  halted: boolean;
  /** Inside the configured trading window. */
  marketOpen: boolean;
  /** Current IST wall-clock "HH:MM". */
  nowIst: string;
  /** Today's IST date "YYYY-MM-DD". */
  date: string;
  /** Symbols locked from re-entry after a stop-loss today. */
  stoppedOutToday: string[];
  /** Rolling webhook latency p50 (ms); null with < 5 samples. */
  latencyP50: number | null;
  /** Rolling webhook latency p95 (ms); null with < 5 samples. */
  latencyP95: number | null;
}

export async function fetchStatus(client: CoreClient): Promise<CoreStatus> {
  return client.get<CoreStatus>("/api/status");
}

// ── symbols (GET /api/symbols → { symbols: SymbolConfig[] }) ─────────────────
// Mirrors SymbolConfig (src/engine/types.ts) as returned by symbolsRepo.list.

export interface CoreSymbol {
  symbol: string;
  enabled: boolean;
  product: "MIS" | "CNC";
  qty: number;
  slPct: number;
  targetPct: number;
  bandLowerPct: number;
  bandUpperPct: number;
  /** true = this symbol routes to the paper broker. The core always populates it. */
  paperMode: boolean;
  /** Synthetic-fill slippage in ticks (paper lane). The core always populates it. */
  paperSlippageTicks: number;
  /** v2 Batch B — BUY alerts may open a LONG. Absent on an older core → true. */
  allowLong: boolean;
  /** v2 Batch B — SELL alerts may open a SHORT (MIS only). Absent → false (fail-safe). */
  allowShort: boolean;
}

/** Which way a position faces (positions.side). BUY opens a LONG, SELL opens a SHORT. */
export type PositionSide = "LONG" | "SHORT";

function asSide(v: unknown): PositionSide {
  return v === "SHORT" ? "SHORT" : "LONG";
}

export async function fetchSymbols(client: CoreClient): Promise<CoreSymbol[]> {
  const res = await client.get<{ symbols?: Array<Omit<CoreSymbol, "allowLong" | "allowShort"> & {
    allowLong?: boolean;
    allowShort?: boolean;
  }> }>("/api/symbols");
  return (res.symbols ?? []).map((s) => ({
    ...s,
    // Same defaults the core applies to a row that predates the switches.
    allowLong: s.allowLong !== false,
    allowShort: s.allowShort === true,
  }));
}

// ── positions (GET /api/positions → { active, closed }) ─────────────────────
// `active` are OpenPosition rows (open + pending); `closed` are ClosedPosition
// rows. NOTE: the core's getActive() returns OpenPosition which does NOT carry
// `mode` or `strategyId`, and getRecentClosed() returns ClosedPosition which
// likewise omits them — so the table only shows what the core actually sends.

export interface CoreActivePosition {
  symbol: string;
  qty: number;
  entryPrice: number;
  slPrice: number;
  targetPrice: number;
  product: "MIS" | "CNC";
  /** ISO timestamp the position opened (OpenPosition.openedAt, Date → ISO via JSON). */
  openedAt: string;
  /** v2 Batch B — LONG or SHORT. A short's stop sits above the entry, its target below. */
  side: PositionSide;
}

export interface CoreClosedPosition {
  id: number;
  symbol: string;
  qty: number;
  product: "MIS" | "CNC";
  entryPrice: number | null;
  exitReason: string | null;
  pnl: number | null;
  openedAt: string | null;
  closedAt: string | null;
  /** v2 Batch B — LONG or SHORT. `pnl` is the core's signed number for either side. */
  side: PositionSide;
}

export interface CorePositions {
  active: CoreActivePosition[];
  closed: CoreClosedPosition[];
}

export async function fetchPositions(client: CoreClient): Promise<CorePositions> {
  const res = await client.get<Partial<CorePositions>>("/api/positions");
  return {
    active: (res.active ?? []).map((p) => ({ ...p, side: asSide(p.side) })),
    closed: (res.closed ?? []).map((p) => ({ ...p, side: asSide(p.side) })),
  };
}

// ── log (GET /api/log?limit=N → { entries: AuditRow[] }) ─────────────────────
// Mirrors AuditRow (src/store/repositories.ts). `decision` is e.g. SKIP/PLACE
// and `reason` carries the SkipReason for skipped signals.

export interface CoreLogEntry {
  id: number;
  ts: string;
  type: string;
  payload: string | null;
  decision: string | null;
  reason: string | null;
}

export async function fetchLog(client: CoreClient, limit = 100): Promise<CoreLogEntry[]> {
  const res = await client.get<{ entries: CoreLogEntry[] }>(`/api/log?limit=${limit}`);
  return res.entries ?? [];
}

// ── settings (GET /api/settings → { settings }) ─────────────────────────────
// The core REDACTS the webhook secret (I2): GET returns `webhookSecretSet`
// (boolean) instead of the plaintext `webhookSecret`. We mirror that exactly so
// the secret is never in the browser bundle on a normal page load.

export interface CoreSettings {
  killSwitch: boolean;
  maxOpenPositions: number;
  maxDailyLoss: number;
  totalCapital: number;
  tradingStart: string;
  tradingEnd: string;
  globalPaperMode: boolean;
  paperTotalCapital: number;
  /** Whether a webhook secret is configured (the value itself is redacted). */
  webhookSecretSet: boolean;
}

export async function fetchSettings(client: CoreClient): Promise<CoreSettings> {
  const res = await client.get<{ settings: CoreSettings }>("/api/settings");
  return res.settings;
}

// ── reports (GET /api/reports/system, /api/reports/strategy) ─────────────────
// Confirmed against src/server/reports.ts:
//   • buildSystemReport — the operator-health snapshot (with the cross-lane
//     `notes[]` caveat the core attaches whenever a `mode` filter is set, because
//     audit_log has no mode column yet).
//   • positionsRepo.summarizeStrategy → { rows: StrategySummaryRow[] }.
// Both accept ?format=csv for a spreadsheet export. The core parses these query
// params: from, to, mode, symbol, strategyId (and format).

/** Filters the operator can apply to the reports. All optional except the dates. */
export interface ReportFilters {
  /** YYYY-MM-DD inclusive. Omit to let the core default (last 7 days). */
  from?: string;
  /** YYYY-MM-DD inclusive. Omit to let the core default (today). */
  to?: string;
  mode?: "paper" | "live";
  symbol?: string;
  /** Exact strategy_id, or the literal "default" to select the null bucket. */
  strategyId?: string;
  /** v2 Batch B — only LONG or only SHORT trades; omitted = both. */
  side?: PositionSide;
}

/** The operator-health snapshot (1:1 with buildSystemReport's return shape). */
export interface CoreSystemReport {
  range: { from: string; to: string };
  filters: { mode?: "paper" | "live" };
  webhooks: { total: number; byReason: Record<string, number> };
  orders: { placed: { paper: number; live: number }; errors: number };
  /** p50/p95 are null with < 5 samples (the core's policy). */
  latency: { p50: number | null; p95: number | null; samples: number };
  reconnects: { ltpFeed: number; orderUpdates: number };
  halts: { paperHaltMinutes: number; liveHaltMinutes: number };
  sessionDowntimeMinutes: number;
  openPositionsSnapshot: { paper: number; live: number };
  /** Cross-lane caveats the core attaches (e.g. "…cross-lane until audit_log carries mode."). */
  notes: string[];
}

/** One per-group row in the Strategy report (1:1 with StrategySummaryRow). */
export interface CoreStrategyRow {
  symbol: string;
  /** null = the "default" (no strategyId) bucket. */
  strategyId: string | null;
  mode: "paper" | "live";
  /** v2 Batch B — the core splits every group per side. */
  side: PositionSide;
  trades: number;
  wins: number;
  losses: number;
  /** wins / trades; 0 when trades=0. */
  winRate: number;
  grossPnl: number;
  /** v1: equal to grossPnl (slippage baked in at fill time). */
  netPnl: number;
  avgWin: number;
  /** Mean P&L of losing trades (negative). */
  avgLoss: number;
  /** Max peak-to-trough decline of the cumulative-P&L curve, in rupees. */
  maxDrawdown: number;
  avgTimeInTradeSec: number;
  exposureRupees: number;
}

/** Build `?from=&to=&mode=&symbol=&strategyId=` from the filters, omitting empties. */
function reportQuery(filters: ReportFilters, extra?: Record<string, string>): string {
  const params = new URLSearchParams();
  if (filters.from) params.set("from", filters.from);
  if (filters.to) params.set("to", filters.to);
  if (filters.mode) params.set("mode", filters.mode);
  if (filters.symbol) params.set("symbol", filters.symbol);
  if (filters.strategyId) params.set("strategyId", filters.strategyId);
  if (filters.side) params.set("side", filters.side);
  if (extra) for (const [k, v] of Object.entries(extra)) params.set(k, v);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export async function fetchSystemReport(
  client: CoreClient,
  filters: ReportFilters,
): Promise<CoreSystemReport> {
  return client.get<CoreSystemReport>(`/api/reports/system${reportQuery(filters)}`);
}

/** One side's headline numbers (1:1 with reports.ts SideSummary). */
export interface CoreSideSummary {
  trades: number;
  wins: number;
  losses: number;
  /** wins / trades; 0 when trades = 0. */
  winRate: number;
  grossPnl: number;
  netPnl: number;
}

export interface CoreBySide {
  long: CoreSideSummary;
  short: CoreSideSummary;
  total: CoreSideSummary;
}

export interface CoreStrategyReport {
  rows: CoreStrategyRow[];
  bySide: CoreBySide;
}

/** The same roll-up the core does (summariseBySide) — used when the core omits bySide. */
export function summariseBySide(rows: readonly CoreStrategyRow[]): CoreBySide {
  const acc = (pick: (r: CoreStrategyRow) => boolean): CoreSideSummary => {
    const sel = rows.filter(pick);
    const trades = sel.reduce((a, r) => a + r.trades, 0);
    const wins = sel.reduce((a, r) => a + r.wins, 0);
    return {
      trades,
      wins,
      losses: sel.reduce((a, r) => a + r.losses, 0),
      winRate: trades > 0 ? wins / trades : 0,
      grossPnl: sel.reduce((a, r) => a + r.grossPnl, 0),
      netPnl: sel.reduce((a, r) => a + r.netPnl, 0),
    };
  };
  return {
    long: acc((r) => r.side === "LONG"),
    short: acc((r) => r.side === "SHORT"),
    total: acc(() => true),
  };
}

export async function fetchStrategyReport(
  client: CoreClient,
  filters: ReportFilters,
): Promise<CoreStrategyReport> {
  const res = await client.get<{ rows?: CoreStrategyRow[]; bySide?: CoreBySide }>(
    `/api/reports/strategy${reportQuery(filters)}`,
  );
  const rows = (res.rows ?? []).map((r) => ({ ...r, side: asSide(r.side) }));
  return { rows, bySide: res.bySide ?? summariseBySide(rows) };
}

/** Stream the core's CSV export for a report kind (text passthrough, no JSON parse). */
export async function fetchReportCsv(
  client: CoreClient,
  kind: "system" | "strategy",
  filters: ReportFilters,
): Promise<string> {
  return client.getText(`/api/reports/${kind}${reportQuery(filters, { format: "csv" })}`);
}

// ── traces + latency (v2 Batch A core API) ───────────────────────────────────
// Confirmed against src/server/traces.ts and the /api/metrics handler in
// src/server/dashboard.ts. Every duration the core sends is in MICROSECONDS (µs);
// the UI converts to ms for display.

/** A JSON value as the core serialises it (keeps the server-fn return serialisable). */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type Attrs = { [key: string]: JsonValue };

/** GET /api/traces?limit=N → { traces: RecentTrace[] } (newest first). */
export interface CoreRecentTrace {
  traceId: string;
  receivedAt: string;
  symbol: string | null;
  /** BUY (opens a long) / SELL (opens a short), as parsed from the alert. */
  action: string | null;
  strategyId: string | null;
  /** The webhook's response: PLACE / SKIP + reason. null if the handler never answered. */
  outcome: { status: number | null; decision: string | null; reason: string | null } | null;
  /** Key stage durations in µs; null when the stage did not happen. */
  durationsUs: {
    handler: number | null;
    decide: number | null;
    broker: number | null;
    tvDelivery: number | null;
    ltpAge: number | null;
    toFill: number | null;
    fillToProtected: number | null;
  };
  position: { stage: string; attrs: Attrs | null } | null;
  eventCount: number;
}

/** One stage on a trace timeline. */
export interface CoreTimelineEvent {
  seq: number;
  stage: string;
  tsUs: number;
  at: string;
  /** The stage's own duration (µs) when it measured one. */
  durUs: number | null;
  /** Offset from the first event (µs). */
  sinceStartUs: number;
  /** Gap since the previous event (µs). */
  sincePrevUs: number;
  attrs: Attrs | null;
}

/** GET /api/traces/:id → one alert's ordered timeline + its audit rows and position. */
export interface CoreTraceTimeline {
  traceId: string;
  startedAt: string;
  startUs: number;
  totalUs: number;
  events: CoreTimelineEvent[];
  /** Raw audit_log rows (snake_case columns) carrying the same trace id. */
  audit: Array<{ [key: string]: JsonValue }>;
  /** The position row (snake_case columns) opened by this alert, if any. */
  position: { [key: string]: JsonValue } | null;
}

export interface CoreStageStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface CoreRecorderStats {
  buffered: number;
  dropped: number;
  flushed: number;
  flushErrors: number;
  badEvents: number;
}

/** src/observability/clock.ts ClockHealth. */
export interface CoreClockHealth {
  checkedAt: string;
  source: "chrony" | "timedatectl" | "none";
  ntpEnabled: boolean | null;
  ntpSynchronized: boolean | null;
  /** System − NTP (µs); positive = our clock is ahead. */
  offsetUs: number | null;
  error: string | null;
  /** Wall clock − tracer clock (µs). The core warns above 5 ms. */
  driftUs?: number;
}

/** The latency screen's view of GET /api/metrics?window=S. */
export interface CoreLatencyMetrics {
  /** false when the core runs without a trace recorder (no `traces` block). */
  tracing: boolean;
  windowSec: number;
  rows: number;
  /** The core's row cap cut the window short (oldest rows dropped). */
  truncated: boolean;
  /** Per-stage dur_us percentiles, keyed by stage name. */
  stages: Record<string, CoreStageStats>;
  recorder: CoreRecorderStats | null;
  clock: CoreClockHealth | null;
}

export interface CoreHealth {
  ok: boolean;
  /** Deployment identity (e.g. prod / dev); null on a core that predates it. */
  instance: string | null;
}

export async function fetchRecentTraces(client: CoreClient, limit: number): Promise<CoreRecentTrace[]> {
  const res = await client.get<{ traces?: CoreRecentTrace[] }>(`/api/traces?limit=${limit}`);
  return res.traces ?? [];
}

export async function fetchTrace(client: CoreClient, traceId: string): Promise<CoreTraceTimeline> {
  return client.get<CoreTraceTimeline>(`/api/traces/${encodeURIComponent(traceId)}`);
}

export async function fetchLatencyMetrics(client: CoreClient, windowSec: number): Promise<CoreLatencyMetrics> {
  const res = await client.get<{
    traces?: {
      window_sec?: number;
      rows?: number;
      truncated?: boolean;
      stages?: Record<string, CoreStageStats>;
      recorder?: CoreRecorderStats;
    };
    clock?: CoreClockHealth | null;
  }>(`/api/metrics?window=${windowSec}`);
  const t = res.traces;
  return {
    tracing: t !== undefined,
    windowSec: t?.window_sec ?? windowSec,
    rows: t?.rows ?? 0,
    truncated: t?.truncated ?? false,
    stages: t?.stages ?? {},
    recorder: t?.recorder ?? null,
    clock: res.clock ?? null,
  };
}

export async function fetchCoreHealth(client: CoreClient): Promise<CoreHealth> {
  const res = await client.get<{ ok?: boolean; instance?: unknown }>("/health");
  return {
    ok: res.ok === true,
    instance: typeof res.instance === "string" ? res.instance : null,
  };
}

// ── input parsers for the trace server fns (pure, unit-tested) ──────────────

/** Same charset + length the core accepts (traces.ts TRACE_ID_RE). */
const TRACE_ID_RE = /^[0-9A-Za-z:_-]{1,64}$/;

export function parseTraceId(input: unknown): string {
  const id = input && typeof input === "object" && "id" in input ? (input as { id: unknown }).id : undefined;
  if (typeof id !== "string" || !TRACE_ID_RE.test(id)) throw new Error("invalid trace id");
  return id;
}

export { LATENCY_WINDOWS, type LatencyWindowKey } from "@/lib/latency-windows";

const DEFAULT_WINDOW_SEC = 86_400;

/** Only the offered windows pass; anything else falls back to 24 h. */
export function parseLatencyWindow(input: unknown): number {
  const raw =
    input && typeof input === "object" && "windowSec" in input
      ? (input as { windowSec: unknown }).windowSec
      : undefined;
  return LATENCY_WINDOWS.some((w) => w.sec === raw) ? (raw as number) : DEFAULT_WINDOW_SEC;
}
