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
}

export async function fetchSymbols(client: CoreClient): Promise<CoreSymbol[]> {
  const res = await client.get<{ symbols: CoreSymbol[] }>("/api/symbols");
  return res.symbols ?? [];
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
}

export interface CorePositions {
  active: CoreActivePosition[];
  closed: CoreClosedPosition[];
}

export async function fetchPositions(client: CoreClient): Promise<CorePositions> {
  const res = await client.get<Partial<CorePositions>>("/api/positions");
  return { active: res.active ?? [], closed: res.closed ?? [] };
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
