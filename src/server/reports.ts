// Task J.3 — Reports API.
//
// Two read-only endpoints (both gated by the dashboard session middleware in webhook.ts):
//
//   GET /api/reports/system?from=&to=&mode=             → operator-health snapshot
//   GET /api/reports/strategy?from=&to=&mode=&symbol=&strategyId=&side=&exchange=  → per-group P&L rows (MCX M8: exchange NSE / NFO / MCX)
//                                                                    (+ bySide long/short/total)
//
// Both accept `?format=csv` for spreadsheet export. CSV uses CRLF terminators (Excel-friendly)
// and defensively quotes any value containing comma / quote / newline.
//
// Filters use the closed_at timestamp range for the P&L aggregates. Open positions are
// excluded from P&L rows (no realised P&L yet) and only appear in the system report's
// openPositionsSnapshot.

import { futuresBreakdown } from "./futuresView.ts";
import type { Database } from "bun:sqlite";
import { positionsRepo, auditRepo, REPORT_EXCHANGES, type ReportExchange } from "../store/repositories.ts";
import type { StrategySummaryRow } from "../store/repositories.ts";
import { percentile } from "../util/percentile.ts";

/** Reports route arguments parsed from the URL. */
interface ParsedFilters {
  from: string; // YYYY-MM-DD
  to: string; // YYYY-MM-DD
  mode?: "paper" | "live";
  symbol?: string;
  strategyId?: string;
  /** Batch B — LONG | SHORT (case-insensitive on the URL); anything else = both. */
  side?: "LONG" | "SHORT";
  /** MCX M8 — NSE | BSE | NFO | MCX (case-insensitive); anything else = every market. */
  exchange?: ReportExchange;
  format: "json" | "csv";
}

/**
 * Parse + normalise the URL query. Defaults: last 7 days (relative to `now`), mode=all,
 * format=json. An invalid `mode` or `format` falls back to its default; date strings are
 * validated as YYYY-MM-DD but otherwise passed through (downstream SQL uses lexical compare).
 */
function parseFilters(url: URL, now: () => Date): ParsedFilters {
  const params = url.searchParams;
  const todayIso = now().toISOString().slice(0, 10);
  const sevenDaysAgo = new Date(now().getTime() - 7 * 86400 * 1000).toISOString().slice(0, 10);

  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const fromRaw = params.get("from");
  const toRaw = params.get("to");
  const from = fromRaw && dateRe.test(fromRaw) ? fromRaw : sevenDaysAgo;
  const to = toRaw && dateRe.test(toRaw) ? toRaw : todayIso;

  const modeRaw = params.get("mode");
  const mode: "paper" | "live" | undefined =
    modeRaw === "paper" || modeRaw === "live" ? modeRaw : undefined;

  const symbol = params.get("symbol") || undefined;
  const strategyId = params.get("strategyId") || undefined;

  const format = params.get("format") === "csv" ? "csv" : "json";

  const sideRaw = (params.get("side") ?? "").toUpperCase();
  const side: "LONG" | "SHORT" | undefined =
    sideRaw === "LONG" || sideRaw === "SHORT" ? sideRaw : undefined;

  const exchangeRaw = (params.get("exchange") ?? "").trim().toUpperCase();
  const exchange = (REPORT_EXCHANGES as readonly string[]).includes(exchangeRaw) ? (exchangeRaw as ReportExchange) : undefined;

  return {
    from,
    to,
    ...(mode ? { mode } : {}),
    ...(symbol ? { symbol } : {}),
    ...(strategyId ? { strategyId } : {}),
    ...(side ? { side } : {}),
    ...(exchange ? { exchange } : {}),
    format,
  };
}

/**
 * Quote a CSV field if it contains a comma, quote, or newline. Doubles embedded quotes per
 * RFC 4180. Numbers/null pass through stringified. Used by both report writers.
 */
function csvField(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/** Build a CSV body from a header + rows. CRLF terminators (Excel-friendly). */
function buildCsv(header: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const lines = [header.map(csvField).join(",")];
  for (const row of rows) lines.push(row.map(csvField).join(","));
  return lines.join("\r\n") + "\r\n";
}

// ── /api/reports/system ─────────────────────────────────────────────────────

/**
 * Wave 2 R2 review M1 — rejected webhooks are audited as ONE coalesced row per reason per window
 * (payload `{"coalesced": n, …}`): such a row counts n, any other row 1.
 */
const COALESCED_COUNT =
  "CASE WHEN json_valid(payload) AND json_extract(payload, '$.coalesced') IS NOT NULL THEN json_extract(payload, '$.coalesced') ELSE 1 END";

function buildSystemReport(
  db: Database,
  filters: ParsedFilters,
): {
  range: { from: string; to: string };
  filters: { mode?: "paper" | "live" };
  webhooks: { total: number; byReason: Record<string, number> };
  orders: { placed: { paper: number; live: number }; errors: number };
  latency: { p50: number | null; p95: number | null; samples: number };
  reconnects: { ltpFeed: number; orderUpdates: number };
  halts: { paperHaltMinutes: number; liveHaltMinutes: number };
  sessionDowntimeMinutes: number;
  openPositionsSnapshot: { paper: number; live: number };
  notes: string[];
} {
  const { from, to, mode } = filters;
  const tsFrom = `${from}T00:00:00.000Z`;
  const tsTo = `${to}T23:59:59.999Z`;

  // K.4 — collect "this field is cross-lane" caveats so the dashboard can flag them. The
  // mode filter is honoured by positions-derived aggregates only; audit_log doesn't carry
  // a mode column yet (intentionally deferred — bigger change). Picked option (a) over (b)
  // to preserve operator workflow while staying honest about partial filtering.
  const notes: string[] = [];
  if (mode !== undefined) {
    notes.push(
      "webhooks, errors, latency, and skip-reason histogram are cross-lane until audit_log carries mode.",
    );
  }

  // Webhooks: count audit rows of type=webhook in the range, plus a histogram of skip reasons
  // from `decision` audit rows whose decision = 'SKIP'. These are CROSS-LANE (audit_log has
  // no mode column) — see `notes` above.
  const webhookTotal = db
    .query<{ n: number }, [string, string]>(
      "SELECT COUNT(*) AS n FROM audit_log WHERE type='webhook' AND ts BETWEEN ? AND ?",
    )
    .get(tsFrom, tsTo)!.n;

  const byReasonRows = db
    .query<{ reason: string; n: number }, [string, string]>(
      `SELECT reason, SUM(${COALESCED_COUNT}) AS n FROM audit_log
       WHERE type='decision' AND decision='SKIP' AND reason IS NOT NULL
         AND ts BETWEEN ? AND ?
       GROUP BY reason`,
    )
    .all(tsFrom, tsTo);
  const byReason: Record<string, number> = {};
  for (const r of byReasonRows) byReason[r.reason] = r.n;

  // Orders placed by mode = closed_positions count by mode within the range (good proxy for
  // "completed lifecycles in the window"). Plus pending+open rows tagged with mode that were
  // opened in the window.
  //
  // K.4 — apply the mode filter at the SQL level so the aggregate only counts the requested
  // lane. With mode set, the un-requested side comes back as zero (intentional).
  const ordersByMode = mode === undefined
    ? db
        .query<{ mode: string; n: number }, [string, string]>(
          `SELECT mode, COUNT(*) AS n FROM positions
           WHERE opened_at IS NOT NULL AND opened_at BETWEEN ? AND ?
           GROUP BY mode`,
        )
        .all(tsFrom, tsTo)
    : db
        .query<{ mode: string; n: number }, [string, string, string]>(
          `SELECT mode, COUNT(*) AS n FROM positions
           WHERE opened_at IS NOT NULL AND opened_at BETWEEN ? AND ? AND mode = ?
           GROUP BY mode`,
        )
        .all(tsFrom, tsTo, mode);
  const placed = { paper: 0, live: 0 };
  for (const r of ordersByMode) {
    if (r.mode === "paper") placed.paper = r.n;
    else if (r.mode === "live") placed.live = r.n;
  }

  const errorsTotal = db
    .query<{ n: number }, [string, string]>(
      `SELECT COALESCE(SUM(${COALESCED_COUNT}), 0) AS n FROM audit_log WHERE type='error' AND ts BETWEEN ? AND ?`,
    )
    .get(tsFrom, tsTo)!.n;

  // Latency p50/p95 from the existing audit-log latency_ms column. Use ALL latency rows in
  // the range (one per webhook lifecycle). CROSS-LANE — see `notes` above.
  const latRows = db
    .query<{ latency_ms: number }, [string, string]>(
      "SELECT latency_ms FROM audit_log WHERE latency_ms IS NOT NULL AND ts BETWEEN ? AND ? ORDER BY latency_ms ASC",
    )
    .all(tsFrom, tsTo);
  const latencies = latRows.map((r) => r.latency_ms);
  // K.5 — shared percentile helper. The "< 5 samples → null" threshold is the caller-level
  // policy ("a fresh boot with one outlier shouldn't spook the report"); the helper itself
  // just does nearest-rank arithmetic.
  const p50 = latencies.length >= 5 ? percentile(latencies, 0.5) : null;
  const p95 = latencies.length >= 5 ? percentile(latencies, 0.95) : null;

  // Open positions snapshot (independent of the date range — the snapshot is "now").
  // K.4 — apply the mode filter to the snapshot too.
  const openByMode = mode === undefined
    ? db
        .query<{ mode: string; n: number }, []>(
          "SELECT mode, COUNT(*) AS n FROM positions WHERE status IN ('open','pending') GROUP BY mode",
        )
        .all()
    : db
        .query<{ mode: string; n: number }, [string]>(
          "SELECT mode, COUNT(*) AS n FROM positions WHERE status IN ('open','pending') AND mode = ? GROUP BY mode",
        )
        .all(mode);
  const openPositionsSnapshot = { paper: 0, live: 0 };
  for (const r of openByMode) {
    if (r.mode === "paper") openPositionsSnapshot.paper = r.n;
    else if (r.mode === "live") openPositionsSnapshot.live = r.n;
  }

  // Reconnects / halts / session-downtime: in v1 we surface the metrics that are durable
  // in the audit_log (kept simple; richer instrumentation lands when the observability stack
  // grows). The dashboard will roll its in-memory metrics counters into the JSON shape it
  // displays, leaving these as zeros until specific audit rows or counters are wired up.
  const reconnects = { ltpFeed: 0, orderUpdates: 0 };
  const halts = { paperHaltMinutes: 0, liveHaltMinutes: 0 };
  const sessionDowntimeMinutes = 0;

  return {
    range: { from, to },
    filters: mode !== undefined ? { mode } : {},
    webhooks: { total: webhookTotal, byReason },
    orders: { placed, errors: errorsTotal },
    latency: { p50, p95, samples: latencies.length },
    reconnects,
    halts,
    sessionDowntimeMinutes,
    openPositionsSnapshot,
    notes,
  };
  // `auditRepo` is used implicitly via the queries above; reference it to keep the lint
  // surface clean once we add helpers there.
  void auditRepo;
}

function systemReportCsv(report: ReturnType<typeof buildSystemReport>): string {
  const rows: [string, unknown][] = [
    ["from", report.range.from],
    ["to", report.range.to],
    ["webhooksTotal", report.webhooks.total],
    ["ordersPlacedPaper", report.orders.placed.paper],
    ["ordersPlacedLive", report.orders.placed.live],
    ["ordersErrors", report.orders.errors],
    ["latencyP50", report.latency.p50],
    ["latencyP95", report.latency.p95],
    ["latencySamples", report.latency.samples],
    ["paperHaltMinutes", report.halts.paperHaltMinutes],
    ["liveHaltMinutes", report.halts.liveHaltMinutes],
    ["sessionDowntimeMinutes", report.sessionDowntimeMinutes],
    ["openPositionsPaper", report.openPositionsSnapshot.paper],
    ["openPositionsLive", report.openPositionsSnapshot.live],
  ];
  // Per-reason histogram rows after the headline metrics.
  for (const [reason, n] of Object.entries(report.webhooks.byReason)) {
    rows.push([`skipReason:${reason}`, n]);
  }
  return buildCsv(["metric", "value"], rows);
}

// ── /api/reports/strategy ───────────────────────────────────────────────────

function strategyReportCsv(rows: readonly StrategySummaryRow[]): string {
  const header = [
    "symbol",
    "exchange",
    "strategyId",
    "mode",
    "side",
    "trades",
    "wins",
    "losses",
    "winRate",
    "grossPnl",
    "netPnl",
    "avgWin",
    "avgLoss",
    "maxDrawdown",
    "avgTimeInTradeSec",
    "exposureRupees",
  ] as const;
  const data = rows.map((r) => [
    r.symbol,
    r.exchange,
    r.strategyId ?? "",
    r.mode,
    r.side,
    r.trades,
    r.wins,
    r.losses,
    r.winRate,
    r.grossPnl,
    r.netPnl,
    r.avgWin,
    r.avgLoss,
    r.maxDrawdown,
    r.avgTimeInTradeSec,
    r.exposureRupees,
  ]);
  return buildCsv(header, data);
}

/** Batch B — one side's headline aggregate (or the combined total). */
export interface SideSummary {
  trades: number;
  wins: number;
  losses: number;
  /** wins / trades; 0 when trades = 0. */
  winRate: number;
  grossPnl: number;
  netPnl: number;
}

/** Roll the per-group rows up into long / short / total headline numbers. */
function summariseBySide(
  rows: readonly StrategySummaryRow[],
): { long: SideSummary; short: SideSummary; total: SideSummary } {
  const acc = (pick: (r: StrategySummaryRow) => boolean): SideSummary => {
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

// ── Public entry ─────────────────────────────────────────────────────────────

export interface ReportsDeps {
  db: Database;
  /** Injected clock for date-range defaults. */
  now: () => Date;
}

/**
 * Route reports API requests. Returns a Response. The caller (webhook.ts) is responsible for
 * auth-gating BEFORE calling this — see the /api/* middleware.
 */
export function handleReportsApi(req: Request, deps: ReportsDeps): Response | null {
  const url = new URL(req.url);
  const { pathname } = url;
  if (!pathname.startsWith("/api/reports/")) return null;
  if (req.method !== "GET") {
    return Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 });
  }
  const filters = parseFilters(url, deps.now);

  if (pathname === "/api/reports/system") {
    const report = buildSystemReport(deps.db, filters);
    if (filters.format === "csv") {
      return new Response(systemReportCsv(report), {
        status: 200,
        headers: { "content-type": "text/csv; charset=utf-8" },
      });
    }
    return Response.json(report);
  }

  if (pathname === "/api/reports/strategy") {
    const rows = positionsRepo.summarizeStrategy(deps.db, {
      from: filters.from,
      to: filters.to,
      ...(filters.mode ? { mode: filters.mode } : {}),
      ...(filters.symbol ? { symbol: filters.symbol } : {}),
      ...(filters.strategyId ? { strategyId: filters.strategyId } : {}),
      ...(filters.side ? { side: filters.side } : {}),
      ...(filters.exchange ? { exchange: filters.exchange } : {}),
    });
    if (filters.format === "csv") {
      return new Response(strategyReportCsv(rows), {
        status: 200,
        headers: { "content-type": "text/csv; charset=utf-8" },
      });
    }
    return Response.json({ rows, bySide: summariseBySide(rows) });
  }

  // Wave 2 F6 — closed FUT trades by underlying and contract (roll grouping is F8's).
  if (pathname === "/api/reports/futures") {
    return Response.json(
      futuresBreakdown(deps.db, { from: filters.from, to: filters.to, ...(filters.mode ? { mode: filters.mode } : {}), ...(filters.exchange ? { exchange: filters.exchange } : {}) }),
    );
  }

  return new Response("Not found", { status: 404 });
}
