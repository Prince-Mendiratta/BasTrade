// Trace read API (v2 Batch A). All routes sit behind core session auth (mounted inside
// handleApi in webhook.ts, after the auth middleware).
//
//   GET /api/traces/:id        → one trace: ordered timeline with per-stage deltas, plus the
//                                audit rows and the position that carry the same trace id.
//   GET /api/traces?limit=N    → recent ALERT traces (those with a webhook.received stage),
//                                newest first, with key stage durations and the outcome.
//   traceMetrics()             → merged into GET /api/metrics: per-stage count/p50/p95/p99/max
//                                over a window, recorder stats, clock health.
//
// Every read flushes the recorder first so buffered events are visible. Reads are off the
// webhook path (dashboard requests), so the synchronous flush is acceptable here.

import type { Database } from "bun:sqlite";
import { percentileSorted } from "../util/percentile.ts";
import type { TraceEventRow, TraceRecorder, TraceRecorderStats } from "../observability/trace.ts";
import { nowUs } from "../observability/trace.ts";
import { getLastClockHealth, type ClockHealth } from "../observability/clock.ts";

export interface TracesDeps {
  db: Database;
  tracer: TraceRecorder;
}

const TRACE_ID_RE = /^[0-9A-Za-z:_-]{1,64}$/;
const DEFAULT_RECENT = 50;
const MAX_RECENT = 500;
const MAX_TIMELINE_EVENTS = 5_000;
const DEFAULT_WINDOW_SEC = 86_400;
const MIN_WINDOW_SEC = 60;
const MAX_WINDOW_SEC = 30 * 86_400;

type Attrs = Record<string, unknown>;

function parseAttrs(raw: string | null): Attrs | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as Attrs;
  } catch {
    return null;
  }
}

const isoFromUs = (us: number): string => new Date(Math.floor(us / 1000)).toISOString();

/** Route a trace request; null if `pathname` is not ours. */
export function handleTracesApi(req: Request, pathname: string, deps: TracesDeps): Response | null {
  if (req.method !== "GET") return null;
  if (pathname === "/api/traces") {
    deps.tracer.flush();
    const raw = Number(new URL(req.url).searchParams.get("limit"));
    const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, MAX_RECENT) : DEFAULT_RECENT;
    return Response.json({ traces: recentTraces(deps.db, limit) });
  }
  if (pathname.startsWith("/api/traces/")) {
    const id = decodeURIComponent(pathname.slice("/api/traces/".length));
    if (!TRACE_ID_RE.test(id)) {
      return Response.json({ ok: false, error: "invalid_trace_id" }, { status: 400 });
    }
    deps.tracer.flush();
    const t = traceTimeline(deps.db, id);
    if (!t) return Response.json({ ok: false, error: "trace_not_found" }, { status: 404 });
    return Response.json(t);
  }
  return null;
}

export interface TimelineEvent {
  seq: number;
  stage: string;
  tsUs: number;
  at: string;
  durUs: number | null;
  sinceStartUs: number;
  sincePrevUs: number;
  attrs: Attrs | null;
}

/** One trace as an ordered timeline (by ts_us, then seq). Null if the trace has no events. */
export function traceTimeline(db: Database, traceId: string) {
  // Newest MAX_TIMELINE_EVENTS (only system traces like sys:feed ever get that long).
  const rows = db
    .query<TraceEventRow, [string, number]>(
      "SELECT * FROM trace_events WHERE trace_id = ? ORDER BY ts_us DESC, seq DESC LIMIT ?",
    )
    .all(traceId, MAX_TIMELINE_EVENTS)
    .reverse();
  const first = rows[0];
  if (!first) return null;
  const events: TimelineEvent[] = rows.map((r, i) => ({
    seq: r.seq,
    stage: r.stage,
    tsUs: r.ts_us,
    at: isoFromUs(r.ts_us),
    durUs: r.dur_us,
    sinceStartUs: r.ts_us - first.ts_us,
    sincePrevUs: i === 0 ? 0 : r.ts_us - rows[i - 1]!.ts_us,
    attrs: parseAttrs(r.attrs),
  }));
  const audit = db.query("SELECT * FROM audit_log WHERE trace_id = ? ORDER BY id").all(traceId);
  const position =
    db
      .query(
        `SELECT id, symbol, side, qty, product, status, mode, strategy_id, entry_price, sl_price, target_price,
                entry_order_id, sl_order_id, target_order_id, flatten_order_id, opened_at, closed_at, exit_reason, pnl
           FROM positions WHERE trace_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(traceId) ?? null;
  return {
    traceId,
    startedAt: isoFromUs(first.ts_us),
    startUs: first.ts_us,
    totalUs: rows[rows.length - 1]!.ts_us - first.ts_us,
    events,
    audit,
    position,
  };
}

export interface RecentTrace {
  traceId: string;
  receivedAt: string;
  symbol: string | null;
  action: string | null;
  strategyId: string | null;
  outcome: { status: number | null; decision: string | null; reason: string | null } | null;
  /** Key stage durations, µs (null when the stage did not happen). */
  durationsUs: {
    handler: number | null;
    decide: number | null;
    broker: number | null;
    tvDelivery: number | null;
    ltpAge: number | null;
    toFill: number | null;
    fillToProtected: number | null;
  };
  /** Latest position.* stage on the trace (opened/closed/pending), or null. */
  position: { stage: string; attrs: Attrs | null } | null;
  eventCount: number;
}

/** Recent alert traces, newest first. */
export function recentTraces(db: Database, limit: number): RecentTrace[] {
  const heads = db
    .query<{ trace_id: string }, [number]>(
      "SELECT trace_id FROM trace_events WHERE stage = 'webhook.received' ORDER BY ts_us DESC, seq DESC LIMIT ?",
    )
    .all(limit);
  if (heads.length === 0) return [];
  const ids = heads.map((h) => h.trace_id);
  const rows = db
    .query<TraceEventRow, string[]>(
      `SELECT * FROM trace_events WHERE trace_id IN (${ids.map(() => "?").join(",")}) ORDER BY ts_us, seq`,
    )
    .all(...ids);
  const byTrace = new Map<string, TraceEventRow[]>();
  for (const r of rows) {
    const list = byTrace.get(r.trace_id);
    if (list) list.push(r);
    else byTrace.set(r.trace_id, [r]);
  }
  return ids.map((id) => summarise(id, byTrace.get(id) ?? []));
}

function pickOutcome(a: Attrs | null): Attrs {
  if (!a) return {};
  const out: Attrs = {};
  if (typeof a.decision === "string") out.decision = a.decision;
  out.reason = typeof a.reason === "string" ? a.reason : null;
  return out;
}

function summarise(traceId: string, ev: TraceEventRow[]): RecentTrace {
  const find = (stage: string, pred?: (a: Attrs | null) => boolean): TraceEventRow | undefined =>
    ev.find((e) => e.stage === stage && (!pred || pred(parseAttrs(e.attrs))));
  const received = find("webhook.received");
  const parsed = parseAttrs(find("webhook.parsed")?.attrs ?? null);
  const response = find("webhook.response");
  // Wave 2 R2 — the webhook answers "accepted"; the decision is the worker's inbox.done mark.
  const done = find("inbox.done");
  const resp = { ...(parseAttrs(response?.attrs ?? null) ?? {}), ...(done ? pickOutcome(parseAttrs(done.attrs)) : {}) };
  const ack = find("broker.ack");
  const entryFill = find("order.update", (a) => a?.leg === "entry" && a?.status === "FILLED");
  const slAck = find("protect.sl.ack");
  const positionEv = [...ev].reverse().find((e) => e.stage.startsWith("position."));
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const diff = (a?: TraceEventRow, b?: TraceEventRow): number | null => (a && b ? b.ts_us - a.ts_us : null);
  return {
    traceId,
    receivedAt: isoFromUs(received?.ts_us ?? ev[0]?.ts_us ?? 0),
    symbol: str(parsed?.symbol),
    action: str(parsed?.action),
    strategyId: str(parsed?.strategyId),
    outcome: response
      ? {
          status: typeof resp?.status === "number" ? resp.status : null,
          decision: str(resp?.decision),
          reason: str(resp?.reason),
        }
      : null,
    durationsUs: {
      handler: find("webhook.total")?.dur_us ?? null,
      decide: find("decide.end")?.dur_us ?? null,
      broker: ack?.dur_us ?? find("broker.error")?.dur_us ?? null,
      tvDelivery: find("tv.delivery")?.dur_us ?? null,
      ltpAge: find("ltp.tick_age")?.dur_us ?? null,
      toFill: diff(ack, entryFill),
      fillToProtected: diff(entryFill, slAck),
    },
    position: positionEv ? { stage: positionEv.stage, attrs: parseAttrs(positionEv.attrs) } : null,
    eventCount: ev.length,
  };
}

export interface StageStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

/** Hard cap on rows read into JS for one stats call (newest rows win; result flagged). */
export const STAGE_STATS_MAX_ROWS = 50_000;

/**
 * Alert outcomes that are rejected input, not trading work: excluded from the percentiles by
 * default so unauthenticated junk cannot skew them.
 */
const REJECTED_REASONS = ["bad_secret", "invalid_json", "invalid_strategy_id"] as const;

export interface StageStatsOptions {
  atUs?: number;
  /** Include sys:* traces (feed tick lag, clock health). Default false. */
  includeSystem?: boolean;
  /** Include rejected alerts (REJECTED_REASONS). Default false. */
  includeRejected?: boolean;
  maxRows?: number;
}

export interface StageStatsResult {
  stages: Record<string, StageStats>;
  /** Rows that went into the stats. */
  rows: number;
  /** True when the row cap cut the window short (oldest rows dropped). */
  truncated: boolean;
}

/** Clamp a `?window=` (seconds) to [60 s, 30 d]; absent/invalid → 24 h. */
export function parseWindowSec(raw: string | null): number {
  if (raw === null || raw === "") return DEFAULT_WINDOW_SEC;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_WINDOW_SEC;
  return Math.min(MAX_WINDOW_SEC, Math.max(MIN_WINDOW_SEC, Math.floor(n)));
}

/** Parse `?include=system,rejected`. */
export function parseInclude(raw: string | null): { includeSystem: boolean; includeRejected: boolean } {
  const parts = new Set((raw ?? "").split(",").map((p) => p.trim().toLowerCase()));
  return { includeSystem: parts.has("system"), includeRejected: parts.has("rejected") };
}

/**
 * Per-stage percentiles of dur_us over events newer than `windowSec`.
 *
 * Bounded by construction:
 *   • sys:* traces (the bulk of rows: sampled feed ticks) are excluded by default via two
 *     range scans on idx_trace_events_trace ("not starting with 'sys:'" ⇔ id < 'sys:' OR
 *     id >= 'sys;'). The planner would otherwise walk idx_trace_events_ts and read every
 *     feed row (~160 ms per 300k rows) only to discard it.
 *   • at most `maxRows` (default 50 000) rows are read, newest first; `truncated` says so;
 *   • each stage is sorted ONCE and p50/p95/p99/max are read from the sorted array.
 */
export function stageStats(db: Database, windowSec: number, opts: StageStatsOptions = {}): StageStatsResult {
  const atUs = opts.atUs ?? nowUs();
  const since = atUs - windowSec * 1_000_000;
  const maxRows = Math.max(1, opts.maxRows ?? STAGE_STATS_MAX_ROWS);
  const from = opts.includeSystem
    ? "trace_events e WHERE"
    : "trace_events e INDEXED BY idx_trace_events_trace WHERE (e.trace_id < 'sys:' OR e.trace_id >= 'sys;') AND";
  const rejected = opts.includeRejected
    ? ""
    : `AND e.trace_id NOT IN (
         SELECT r.trace_id FROM trace_events r
          WHERE r.stage = 'webhook.response' AND r.ts_us >= ?1
            AND json_extract(r.attrs, '$.reason') IN (${REJECTED_REASONS.map((x) => `'${x}'`).join(",")}))`;
  const rows = db
    .query<{ stage: string; dur_us: number }, [number, number]>(
      `SELECT e.stage, e.dur_us FROM ${from} e.ts_us >= ?1 AND e.dur_us IS NOT NULL ${rejected}
        ORDER BY e.ts_us DESC LIMIT ?2`,
    )
    .all(since, maxRows + 1);
  const truncated = rows.length > maxRows;
  if (truncated) rows.length = maxRows;

  const samples = new Map<string, number[]>();
  for (const r of rows) {
    const list = samples.get(r.stage);
    if (list) list.push(r.dur_us);
    else samples.set(r.stage, [r.dur_us]);
  }
  const stages: Record<string, StageStats> = {};
  for (const stage of [...samples.keys()].sort()) {
    const xs = samples.get(stage)!.sort((a, b) => a - b);
    stages[stage] = {
      count: xs.length,
      p50: percentileSorted(xs, 0.5),
      p95: percentileSorted(xs, 0.95),
      p99: percentileSorted(xs, 0.99),
      max: xs[xs.length - 1]!,
    };
  }
  return { stages, rows: rows.length, truncated };
}

export interface TraceMetrics {
  traces: {
    window_sec: number;
    include: { system: boolean; rejected: boolean };
    rows: number;
    truncated: boolean;
    stages: Record<string, StageStats>;
    recorder: TraceRecorderStats;
  };
  clock: ClockHealth | null;
}

/** The block GET /api/metrics merges into its snapshot. */
export function traceMetrics(
  db: Database,
  tracer: TraceRecorder,
  windowSec: number,
  include: { includeSystem: boolean; includeRejected: boolean } = { includeSystem: false, includeRejected: false },
): TraceMetrics {
  tracer.flush();
  const r = stageStats(db, windowSec, include);
  return {
    traces: {
      window_sec: windowSec,
      include: { system: include.includeSystem, rejected: include.includeRejected },
      rows: r.rows,
      truncated: r.truncated,
      stages: r.stages,
      recorder: tracer.stats(),
    },
    clock: getLastClockHealth(),
  };
}
