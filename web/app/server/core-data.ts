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
import { CoreClientError } from "@/lib/core-client-error";
import { LATENCY_WINDOWS } from "@/lib/latency-windows";

// ── status (GET /api/status) ────────────────────────────────────────────────
// Mirrors the object the dashboard handler builds in src/server/dashboard.ts.

export interface CoreStatus {
  /** An Angel session JWT is present (broker reachable) — possibly from an earlier day. */
  sessionValid: boolean;
  /** Simple-UX — the session was minted TODAY (IST). Absent on an older core (then sessionValid is used). */
  sessionToday?: boolean;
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
  /** Live-lane capital deployed today (₹); null when unknown (see deployedCapitalUnknown). */
  deployedCapital: number | null;
  /**
   * MCX M1 / M8 — the core could not value an open position (an MCX row with no ₹ per point): the deployed
   * capital is UNKNOWN, and the live lane refuses new entries until it is fixed. false on an older core.
   */
  deployedCapitalUnknown?: boolean;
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
  /**
   * The futures margin budget IN FORCE today (₹): today's confirmed one, else the standing one (Simple-UX);
   * null = neither (futures OFF).
   */
  futMarginBudget: number | null;
  /** Simple-UX — the budget confirmed for today only (null = none); absent on an older core. */
  futMarginBudgetToday?: number | null;
  /** Simple-UX — the standing budget (Settings → Money & risk); null = none; absent on an older core. */
  futMarginBudgetStanding?: number | null;
  /**
   * Simple-UX — the paper lane is confirmed (today's confirmation, or a saved paper capital: automatic).
   * An older core does not send it: the shared capitalConfirmed is used.
   */
  paperCapitalConfirmed: boolean;
  /** Simple-UX — the paper lane's day (null on an older core). */
  paperRealizedPnl: number | null;
  paperTradesCount: number | null;
  /** Simple-UX — the paper lane's daily-loss halt (absent on an older core). */
  paperHalted?: boolean;
  /** Wave 2 F6 — margin held by active futures positions, per lane; null on an older core. */
  futMarginUsed: { paper: number; live: number } | null;
  /** MCX M8 — the MCX segment today (src/server/mcxView.ts mcxStatus); null / absent on an older core. */
  mcx?: CoreMcxStatus | null;
}

/** MCX M8 — one IST date's MCX times (src/server/mcxView.ts McxDayView). Every time is IST "HH:MM". */
export interface CoreMcxDay {
  date: string;
  sessions: { open: string; close: string }[];
  open: string;
  close: string;
  dayKind: "regular" | "evening_only" | "morning_only" | "split";
  regime: string;
  closeVerified: boolean;
  devolvement: "yes" | "no" | "assumed";
  /** Angel's own intraday square-off. */
  brokerCutoff: string;
  /** Our square-off. */
  squareOffAt: string;
  /** The first / last new entry the engine allows that day (the trader's window applied). */
  entryStart: string;
  lastEntry: string;
  /** The day's own limits before the trader's window. */
  dayEntryStart: string;
  dayLastEntry: string;
  hardLastEntry: string;
  noEntries: boolean;
  /** false = the day's calendar is not confirmed: no MCX entry that day. */
  covered: boolean;
}

export type CoreMcxPhase = "closed_today" | "before_open" | "before_entries" | "open" | "no_new_entries" | "squared_off" | "closed";

export interface CoreMcxStatus {
  enabled: boolean;
  date: string;
  today: CoreMcxDay | null;
  inSession: boolean;
  phase: CoreMcxPhase;
}

export async function fetchStatus(client: CoreClient): Promise<CoreStatus> {
  const res = await client.get<Omit<CoreStatus, "futMarginBudget" | "futMarginUsed" | "deployedCapitalUnknown" | "mcx" | "paperCapitalConfirmed" | "paperRealizedPnl" | "paperTradesCount"> & {
    paperCapitalConfirmed?: boolean;
    paperRealizedPnl?: number | null;
    paperTradesCount?: number | null;
    futMarginBudget?: number | null;
    futMarginUsed?: { paper: number; live: number } | null;
    deployedCapitalUnknown?: boolean;
    mcx?: CoreMcxStatus | null;
  }>("/api/status");
  return {
    ...res,
    deployedCapital: typeof res.deployedCapital === "number" && Number.isFinite(res.deployedCapital) ? res.deployedCapital : null,
    deployedCapitalUnknown: res.deployedCapitalUnknown === true,
    futMarginBudget: res.futMarginBudget ?? null,
    futMarginBudgetToday: res.futMarginBudgetToday ?? null,
    futMarginBudgetStanding: res.futMarginBudgetStanding ?? null,
    paperCapitalConfirmed: res.paperCapitalConfirmed ?? res.capitalConfirmed,
    paperRealizedPnl: num(res.paperRealizedPnl),
    paperTradesCount: num(res.paperTradesCount),
    futMarginUsed: res.futMarginUsed ?? null,
    mcx: res.mcx ?? null,
  };
}

// ── MCX (GET /api/mcx — MCX M8) ──────────────────────────────────────────────

/** One in-scope MCX commodity (src/server/mcxView.ts McxSpecView). */
export interface CoreMcxSpec {
  underlying: string;
  group: "energy" | "bullion" | "base_metal";
  settlement: "cash" | "delivery";
  lotSize: number;
  lotUnit: string;
  qtyUnit: "units";
  /** ₹ per 1-point move per lot. */
  pointValuePerLot: number;
  /** ₹ per 1-point move per unit of order quantity. */
  pointValue: number;
  tick: number;
  /** The price is ₹ per this much ("1 bbl", "10 g"). */
  quotation: string;
  maxLotsPerOrder: number;
  rollBasis: "expiry" | "tender_start";
  tenderTradingDays: number;
}

export interface CoreMcxOverview {
  enabled: boolean;
  specs: CoreMcxSpec[];
  defaults: {
    entryStart: string;
    lastEntry: string;
    maxBasisPct: number;
    rollDays: number;
    blockDaysBeforeTender: number;
    entryLimitBufferPct: number;
    exitLimitBufferPct: number;
    stopLimitGapPct: number;
    entryTtlS: number;
    v3StopPoints: number;
    offsets: { entryStartAfterOpenMin: number; lastEntryBeforeCutoffMin: number; squareOffBeforeCutoffMin: number };
  };
  bounds: {
    entryStartMin: string;
    lastEntryMax: string;
    bufferMaxPct: number;
    stopGapMaxPct: number;
    maxBasisPctMax: number;
    marginBudgetMax: number;
    lastEntryBeforeCutoffMin: number;
  };
  today: CoreMcxDay | null;
  /** The next US daylight-saving switch: MCX's close moves (23:55 ↔ 23:30). */
  nextSwitch: { date: string; close: string; regime: string; verified: boolean; day: CoreMcxDay | null } | null;
}

/** GET /api/mcx; null on a core without it (pre-M8: 404). */
export async function fetchMcxOverview(client: CoreClient): Promise<CoreMcxOverview | null> {
  try {
    return await client.get<CoreMcxOverview>("/api/mcx");
  } catch (e) {
    if (e instanceof CoreClientError && e.status === 404) return null;
    throw e;
  }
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
  // ── Wave 2 F4 / F6 — index futures (src/engine/types.ts SymbolConfig) ──
  /** EQ (shares) or FUT (index future, fixed lots). Absent → EQ. */
  kind: "EQ" | "FUT";
  /** FUT: the index, e.g. NIFTY. */
  underlying?: string;
  /** FUT: fixed lots per trade. */
  lots?: number;
  /** pct = slPct / targetPct; points = slPoints / targetPoints (FUT only). Absent → pct. */
  exitMode: "pct" | "points";
  slPoints?: number;
  targetPoints?: number;
  /** FUT: which price the band guard checks the alert against. REQUIRED for FUT. */
  bandRef?: BandRef;
  /** FUT: trading days before expiry when new entries move to the next contract. */
  rollDaysBeforeExpiry?: number;
  // ── Trading rules v3 ──
  /** v2_entry_only (absent on an older core) | v3_long_short_exit (GO LONG / GO SHORT / EXIT). */
  signalMode?: SignalMode;
  /** v3: none (the default: profit only by EXIT) | fixed (targetPoints). */
  targetMode?: "fixed" | "none";
}

/** Trading rules v3 — per symbol: entry-only (v2) or GO LONG / GO SHORT / EXIT with reversal. */
export type SignalMode = "v2_entry_only" | "v3_long_short_exit";

/** traded = the contract we trade; chart_contract = the near-month (NIFTY1!); spot = the index. */
export type BandRef = "traded" | "chart_contract" | "spot";

/** Which way a position faces (positions.side). BUY opens a LONG, SELL opens a SHORT. */
export type PositionSide = "LONG" | "SHORT";

function asSide(v: unknown): PositionSide {
  return v === "SHORT" ? "SHORT" : "LONG";
}

function asMode(v: unknown): "paper" | "live" | null {
  return v === "paper" || v === "live" ? v : null;
}

/** A finite number, else null. */
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export async function fetchSymbols(client: CoreClient): Promise<CoreSymbol[]> {
  const res = await client.get<{ symbols?: Array<Omit<CoreSymbol, "allowLong" | "allowShort" | "kind" | "exitMode"> & {
    allowLong?: boolean;
    allowShort?: boolean;
    kind?: "EQ" | "FUT";
    exitMode?: "pct" | "points";
  }> }>("/api/symbols");
  return (res.symbols ?? []).map((s) => ({
    ...s,
    // Same defaults the core applies to a row that predates the switches.
    allowLong: s.allowLong !== false,
    allowShort: s.allowShort === true,
    kind: s.kind === "FUT" ? "FUT" : "EQ",
    exitMode: s.exitMode === "points" ? "points" : "pct",
    // v3 — absent (an older core, or a v2 symbol) = entry-only.
    signalMode: s.signalMode === "v3_long_short_exit" ? "v3_long_short_exit" : "v2_entry_only",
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
  // ── Wave 2 F6 (src/server/futuresView.ts). An older core sends none: the defaults below. ──
  id: number | null;
  /** open, or pending (the entry is still working). */
  status: "open" | "pending" | null;
  mode: "paper" | "live" | null;
  kind: "EQ" | "FUT";
  underlying: string | null;
  /** The traded contract, e.g. NIFTY29DEC26FUT (FUT). */
  contract: string | null;
  expiry: string | null;
  lotSize: number | null;
  lots: number | null;
  /** ₹ this position holds: the reserved margin (FUT) or the notional (EQ). */
  capitalCharge: number | null;
  /** ₹ loss if the stop fills (reserved at entry). */
  riskAtStop: number | null;
  /** The live price of the traded contract; null when the feed has none. */
  ltp: number | null;
  /** Unrealised P&L per unit (index points for FUT); null without an LTP. */
  pnlPoints: number | null;
  /** Unrealised ₹ P&L; null without an LTP. */
  pnlRupees: number | null;
  protection: CoreProtection | null;
}

export type ProtectionState = "entry_working" | "stop_working" | "gap_repricing" | "exit_in_flight" | "unprotected" | "act_by_hand";

/** The protection badge's input (src/server/futuresView.ts protectionOf). */
export interface CoreProtection {
  state: ProtectionState;
  reason: string;
  stopReprices: number;
  gapFlattens: number;
  /** Since when (ISO): no stop (naked_since) / the gap watch. null or absent = unknown / n.a. */
  since?: string | null;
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
  // ── Wave 2 F6 ──
  mode: "paper" | "live" | null;
  kind: "EQ" | "FUT";
  underlying: string | null;
  contract: string | null;
  lots: number | null;
  /** Realised P&L per unit (index points for FUT). */
  pnlPoints: number | null;
}

export interface CorePositions {
  active: CoreActivePosition[];
  closed: CoreClosedPosition[];
}

export async function fetchPositions(client: CoreClient): Promise<CorePositions> {
  const res = await client.get<{ active?: Array<Partial<CoreActivePosition>>; closed?: Array<Partial<CoreClosedPosition>> }>(
    "/api/positions",
  );
  return {
    active: (res.active ?? []).map((p) => ({
      ...(p as CoreActivePosition),
      side: asSide(p.side),
      id: num(p.id),
      status: p.status === "pending" ? "pending" : p.status === "open" ? "open" : null,
      mode: asMode(p.mode),
      kind: p.kind === "FUT" ? "FUT" : "EQ",
      underlying: p.underlying ?? null,
      contract: p.contract ?? null,
      expiry: p.expiry ?? null,
      lotSize: num(p.lotSize),
      lots: num(p.lots),
      capitalCharge: num(p.capitalCharge),
      riskAtStop: num(p.riskAtStop),
      ltp: num(p.ltp),
      pnlPoints: num(p.pnlPoints),
      pnlRupees: num(p.pnlRupees),
      protection: p.protection ?? null,
    })),
    closed: (res.closed ?? []).map((p) => ({
      ...(p as CoreClosedPosition),
      side: asSide(p.side),
      mode: asMode(p.mode),
      kind: p.kind === "FUT" ? "FUT" : "EQ",
      underlying: p.underlying ?? null,
      contract: p.contract ?? null,
      lots: num(p.lots),
      pnlPoints: num(p.pnlPoints),
    })),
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

// ── alert inbox (GET /api/inbox?limit=N → { rows: InboxRecord[] }) — Simple-UX ──────
// Every alert TradingView sent, newest first, with the worker's decision (src/store/repositories.ts
// InboxRecord). Only the fields the dashboard shows are kept.

export interface CoreInboxRow {
  id: number;
  receivedAt: string;
  symbol: string;
  /** BUY / SELL / EXIT. */
  action: string;
  price: number | null;
  strategyId: string | null;
  /** received | processing | done | failed | stale. */
  state: string;
  /** PLACE | SKIP | null (not decided yet). */
  decision: string | null;
  reason: string | null;
  mode: "paper" | "live" | null;
  heldReason: string | null;
}

export async function fetchInbox(client: CoreClient, limit = 50): Promise<CoreInboxRow[]> {
  const res = await client.get<{ rows?: Array<Record<string, unknown>> }>(`/api/inbox?limit=${limit}`);
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return (res.rows ?? []).map((r) => ({
    id: typeof r.id === "number" ? r.id : 0,
    receivedAt: str(r.receivedAt) ?? "",
    symbol: str(r.symbol) ?? "",
    action: str(r.action) ?? "",
    price: num(r.price),
    strategyId: str(r.strategyId),
    state: str(r.state) ?? "",
    decision: str(r.decision),
    reason: str(r.reason),
    mode: asMode(r.mode),
    heldReason: str(r.heldReason),
  }));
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
  /** R3b — "HH:MM" IST: no new equity entry after this. */
  lastEntryTime?: string;
  /** R3b — "HH:MM" IST: our own square-off of intraday equity (capped 15:08). */
  squareOffTime?: string;
  /** R3b — "HH:MM" IST: our own square-off of intraday futures (capped 15:13). */
  futSquareOffTime?: string;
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
  /** MCX M8 — one market: NSE shares, NFO index futures, MCX commodity futures; omitted = all. */
  exchange?: ReportExchange;
}

/** MCX M8 — the market a trade was on (the core's ReportExchange). */
export type ReportExchange = "NSE" | "BSE" | "NFO" | "MCX";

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
  /** MCX M8 — the market (NSE / NFO / MCX). fetchStrategyReport fills it from the symbol on an older core. */
  exchange?: ReportExchange;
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
  /** ₹ exposure (price × qty × ₹ per point); null = unknown (an MCX row without its ₹ per point). */
  exposureRupees: number | null;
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
  if (filters.exchange) params.set("exchange", filters.exchange);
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
  const rows = (res.rows ?? []).map((r) => ({ ...r, side: asSide(r.side), exchange: r.exchange ?? exchangeOfSymbol(r.symbol) }));
  return { rows, bySide: res.bySide ?? summariseBySide(rows) };
}

/** MCX M8 — an "MCX:<ticker>" key is MCX; anything else defaults to NSE (an older core sends no exchange). */
export function exchangeOfSymbol(symbol: string): ReportExchange {
  return symbol.startsWith("MCX:") ? "MCX" : "NSE";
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

// ── futures (Wave 2 F4 core API, F6 dashboard) ───────────────────────────────────
// Confirmed against src/server/futuresSettings.ts, src/store/repositories.ts
// (FuturesStoredSettings), src/server/futuresView.ts and src/server/reports.ts.

/**
 * The STORED futures settings (GET /api/futures-settings → { settings }). Only CONFIGURED keys are
 * present: an absent risk key = "not set" (futures stay OFF); an absent policy / watchdog key = the
 * code default.
 */
export interface CoreFuturesSettings {
  futLeverageCap?: number;
  maxRiskPerTrade?: number;
  riskBudgetMode?: "daily" | "off";
  futLastEntry?: string;
  futExpiryCutoff?: string;
  futCarryMarginBufferPct?: number;
  futOvernightGapPct?: number;
  futMarginMaxAgeS?: number;
  futMaxBasisPct?: number;
  futEntryLimitBufferPct?: number;
  futExitLimitBufferPct?: number;
  futStopLimitGapPct?: number;
  stopGapThroughS?: number;
  stopRepriceAttempts?: number;
  stopFlattenAttempts?: number;
  exitRepriceAfterS?: number;
  exitRepriceAttempts?: number;
  futEntryTtlS?: number;
  // ── MCX M6 — the MCX order prices and LIMIT-entry TTL (absent = the code defaults) ──
  mcxEntryLimitBufferPct?: number;
  mcxExitLimitBufferPct?: number;
  mcxStopLimitGapPct?: number;
  mcxEntryTtlS?: number;
  // ── MCX M8 — the MCX segment (absent: MCX off / no margin budget / the engine defaults) ──
  mcxEnabled?: boolean;
  mcxEntryStart?: string;
  mcxLastEntry?: string;
  mcxMaxBasisPct?: number;
  mcxMarginBudget?: number;
  /** Simple-UX — the standing futures margin budget (₹): today's budget falls back to it. */
  futMarginBudgetStanding?: number;
}

// ── equity order types (GET /api/order-settings; docs/runbooks/order-types.md) ─────

/** limit_sll = LIMIT entry + stop-limit (default); market_slm = MARKET + stop-market (the fallback). */
export type EquityOrderPolicy = "limit_sll" | "market_slm";

/** The stored equity order settings: only the configured keys (absent = the code default). */
export interface CoreOrderStoredSettings {
  orderPolicy?: EquityOrderPolicy;
  eqEntryBufferPct?: number;
  eqExitBufferPct?: number;
  eqStopLimitGapPct?: number;
  eqEntryTtlS?: number;
}

export interface CoreOrderSettings {
  settings: CoreOrderStoredSettings;
  /** Every value as it is in force (the defaults filled in). */
  effective: Required<CoreOrderStoredSettings>;
}

/** GET /api/order-settings; null on a core without it (404). */
export async function fetchOrderSettings(client: CoreClient): Promise<CoreOrderSettings | null> {
  try {
    const res = await client.get<Partial<CoreOrderSettings>>("/api/order-settings");
    if (!res.effective) return null;
    return { settings: res.settings ?? {}, effective: res.effective };
  } catch (e) {
    if (e instanceof CoreClientError && e.status === 404) return null;
    throw e;
  }
}

export async function fetchFuturesSettings(client: CoreClient): Promise<CoreFuturesSettings> {
  const res = await client.get<{ settings?: CoreFuturesSettings }>("/api/futures-settings");
  return res.settings ?? {};
}

/** GET /api/futures-quote — the contract a NEW entry on the index would trade today. */
export type CoreFuturesQuote =
  | {
      ok: true;
      /** MCX M8 — NFO or MCX (absent on an older core = NFO). */
      exchange?: "NFO" | "MCX";
      underlying: string;
      /**
       * MCX M8 — ₹ per 1-point move per unit of order quantity (1 for NFO; GOLDM 0.1), one lot in order
       * quantity, and ₹ per point per lot. null = unknown (no ₹ figure). Absent on an older core (= NFO's).
       */
      pointValue?: number | null;
      qtyPerLot?: number | null;
      pointValuePerLot?: number | null;
      contract: { tradingsymbol: string; expiry: string | null; lotSize: number; tickSize: number; label: string };
      /** The contract's live price; null when the feed has none (not subscribed yet). */
      ltp: number | null;
      spotLtp: number | null;
      /** bandRef "spot" works only for indices whose spot price is fed (NIFTY, BANKNIFTY). */
      spotSupported: boolean;
      /** Angel's margin for ONE lot from the core's cache; null when not quoted yet. */
      margin: { perLot: number; asOf: string; source: "angel" | "fallback" } | null;
      /** The paper-only estimate (% of one lot's notional); null = disabled. */
      fallbackPct: number | null;
    }
  | { ok: false; error: "contract_unresolved" | "unavailable" | "mcx_not_loaded" };

/** The quote's exchange and (MCX) TradingView ticker: NFO with no ticker = the request before M8. */
export interface FuturesQuoteScope {
  exchange?: "NFO" | "MCX";
  /** MCX: the ticker without "MCX:" (CRUDEOIL1!, CRUDEOIL2!, GOLDMF2027) — picks the 1st / 2nd / an explicit contract. */
  ticker?: string;
}

export async function fetchFuturesQuote(client: CoreClient, underlying: string, rollDays: number, scope: FuturesQuoteScope = {}): Promise<CoreFuturesQuote> {
  const qs = new URLSearchParams({ underlying, rollDays: String(rollDays) });
  const mcx = scope.exchange === "MCX";
  if (mcx) {
    qs.set("exchange", "MCX");
    if (scope.ticker) qs.set("ticker", scope.ticker);
  }
  try {
    return await client.get<CoreFuturesQuote>(`/api/futures-quote?${qs.toString()}`);
  } catch (e) {
    if (e instanceof CoreClientError && e.status === 404) return { ok: false, error: "contract_unresolved" };
    if (e instanceof CoreClientError && e.status === 503) return { ok: false, error: mcx ? "mcx_not_loaded" : "unavailable" };
    throw e;
  }
}

/** One group of GET /api/reports/futures (closed FUT trades by underlying + contract + lane). */
export interface CoreFuturesReportRow {
  underlying: string;
  /** MCX M8 — NFO (index futures) or MCX (commodity futures). Absent on an older core = NFO. */
  exchange?: "NFO" | "MCX";
  contract: string;
  expiry: string | null;
  mode: "paper" | "live";
  trades: number;
  wins: number;
  losses: number;
  lots: number;
  grossPnl: number;
  /** Σ per-unit P&L in index points. */
  pointsPnl: number;
}

export interface CoreFuturesReport {
  rows: CoreFuturesReportRow[];
  byUnderlying: Array<Omit<CoreFuturesReportRow, "contract" | "expiry" | "mode">>;
}

export async function fetchFuturesReport(client: CoreClient, filters: ReportFilters): Promise<CoreFuturesReport> {
  const params = new URLSearchParams();
  if (filters.from) params.set("from", filters.from);
  if (filters.to) params.set("to", filters.to);
  if (filters.mode) params.set("mode", filters.mode);
  if (filters.exchange) params.set("exchange", filters.exchange);
  const qs = params.toString();
  try {
    const res = await client.get<Partial<CoreFuturesReport>>(`/api/reports/futures${qs ? `?${qs}` : ""}`);
    return { rows: res.rows ?? [], byUnderlying: res.byUnderlying ?? [] };
  } catch (e) {
    // A core without the futures report (pre-F6) answers 404: show nothing rather than fail the page.
    if (e instanceof CoreClientError && e.status === 404) return { rows: [], byUnderlying: [] };
    throw e;
  }
}

// ── system health (GET /api/metrics → health.{session, feeds, margins}) ───────────

/** src/broker/sessionManager.ts SessionStatus (the fields the panel uses). */
export interface CoreSessionHealth {
  state: "valid" | "none" | "stale" | "minting";
  generatedAt: string | null;
  autoMint: boolean;
  /** Bad credentials stopped automatic logins today: only a manual Generate Session works. */
  manualOnly: boolean;
  lastError: string | null;
  attemptsToday: number;
  nextAttemptAt: string | null;
}

export interface CoreFeedSymbolHealth {
  /** The feed label (equity: the symbol; FUT: "NFO:<token>"); null = no contract today. */
  label: string | null;
  tickAgeMs: number | null;
  stale: boolean;
}

export interface CoreFeedsHealth {
  ltpState: string;
  orderUpdatesState: string;
  bySymbol: Record<string, CoreFeedSymbolHealth>;
}

export interface CoreMarginsHealth {
  maxAgeS: number;
  fallbackPct: number | null;
  contracts: Array<{
    contract: string;
    underlying: string;
    /** MCX M6 — NFO or MCX (absent on an older core = NFO). */
    exchange?: "NFO" | "MCX";
    expiry: string | null;
    lotSize: number;
    perLot: number | null;
    asOf: string | null;
    ageS: number | null;
    source: "angel" | "fallback" | null;
    fresh: boolean;
  }>;
}

export interface CoreSystemHealth {
  session: CoreSessionHealth | null;
  feeds: CoreFeedsHealth | null;
  margins: CoreMarginsHealth | null;
}

/** The health sections of /api/metrics (a 1 h trace window keeps the call cheap). */
export async function fetchSystemHealth(client: CoreClient): Promise<CoreSystemHealth> {
  const res = await client.get<{
    health?: {
      session?: CoreSessionHealth & { error?: string };
      feeds?: {
        ltp?: { state?: string; bySymbol?: Record<string, CoreFeedSymbolHealth> };
        orderUpdates?: { state?: string };
        error?: string;
      };
      margins?: CoreMarginsHealth & { error?: string };
    };
  }>("/api/metrics?window=3600");
  const h = res.health;
  const session = h?.session && !h.session.error ? h.session : null;
  const feeds =
    h?.feeds && !h.feeds.error
      ? {
          ltpState: h.feeds.ltp?.state ?? "none",
          orderUpdatesState: h.feeds.orderUpdates?.state ?? "none",
          bySymbol: h.feeds.ltp?.bySymbol ?? {},
        }
      : null;
  const margins = h?.margins && !h.margins.error && Array.isArray(h.margins.contracts) ? h.margins : null;
  return { session, feeds, margins };
}
