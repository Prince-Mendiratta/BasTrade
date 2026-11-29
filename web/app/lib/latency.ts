// Pure helpers for the Latency / Trace screen. Client-safe (types only from the
// server data module). The core reports every duration in MICROSECONDS (µs);
// these turn them into the ms / s and trader words the screen shows.

import type {
  CoreClockHealth,
  CoreRecentTrace,
  CoreTimelineEvent,
  PositionSide,
} from "@/server/core-data";

/** µs → "0.42 ms" / "4.2 ms" / "120 ms" / "2.50 s". null → "—". */
export function formatUs(us: number | null | undefined): string {
  if (us === null || us === undefined || !Number.isFinite(us)) return "—";
  const ms = us / 1000;
  const abs = Math.abs(ms);
  if (abs < 1) return `${ms.toFixed(2)} ms`;
  if (abs < 100) return `${ms.toFixed(1)} ms`;
  if (abs < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

/** An offset on the timeline, e.g. "+1.0 ms" (the first event is "+0.00 ms"). */
export function formatOffsetUs(us: number): string {
  if (us >= 3_600_000_000) {
    const h = Math.floor(us / 3_600_000_000);
    const m = Math.floor((us % 3_600_000_000) / 60_000_000);
    return `+${h} h ${m} m`;
  }
  if (us >= 60_000_000) {
    const m = Math.floor(us / 60_000_000);
    const s = Math.floor((us % 60_000_000) / 1_000_000);
    return `+${m} m ${s} s`;
  }
  return `+${formatUs(us)}`;
}

/** BUY opens a long, SELL opens a short. */
export function alertSide(action: string | null | undefined): PositionSide | null {
  const a = (action ?? "").toUpperCase();
  if (a === "BUY") return "LONG";
  if (a === "SELL") return "SHORT";
  return null;
}

/** Why an alert did not trade, in the trader's words (engine SkipReason + webhook rejects). */
const REASON_LABELS: Record<string, string> = {
  bad_secret: "Wrong webhook secret",
  invalid_json: "Unreadable alert",
  invalid_strategy_id: "Bad strategy id",
  bad_action: "Not BUY or SELL",
  duplicate: "Duplicate alert",
  symbol_not_allowed: "Symbol not set up",
  short_requires_mis: "Shorts are MIS only",
  side_not_allowed: "Side switched off",
  stopped_out_today: "Stopped out today",
  capital_not_confirmed: "Capital not confirmed",
  kill_switch_off: "Kill switch off",
  outside_hours: "Outside trading hours",
  position_exists: "Already in a position",
  max_positions: "Max positions reached",
  daily_loss_halt: "Daily loss limit hit",
  outside_price_band: "Outside price band",
  insufficient_capital: "Not enough capital",
};

export function reasonLabel(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return REASON_LABELS[reason] ?? reason;
}

export type OutcomeTone = "placed" | "skipped" | "rejected" | "error" | "pending";

export interface OutcomeView {
  tone: OutcomeTone;
  label: string;
  detail: string | null;
}

/** The alert's result as a badge: Placed / Skipped (why) / Rejected / Error / No reply. */
export function describeOutcome(outcome: CoreRecentTrace["outcome"]): OutcomeView {
  if (!outcome) return { tone: "pending", label: "No reply", detail: null };
  const decision = (outcome.decision ?? "").toUpperCase();
  if (decision === "PLACE") return { tone: "placed", label: "Placed", detail: null };
  if (decision === "SKIP") return { tone: "skipped", label: "Skipped", detail: reasonLabel(outcome.reason) };
  const status = outcome.status ?? 0;
  if (status >= 500) return { tone: "error", label: "Error", detail: reasonLabel(outcome.reason) };
  if (status >= 400) return { tone: "rejected", label: "Rejected", detail: reasonLabel(outcome.reason) };
  return { tone: "pending", label: decision || "Unknown", detail: reasonLabel(outcome.reason) };
}

/** Same threshold the core logs a warning at (clock.ts DRIFT_WARN_US). */
export const DRIFT_WARN_US = 5_000;
/** Offset from NTP worth flagging (traces compare against TradingView's clock). */
export const OFFSET_WARN_US = 5_000;

export interface ClockStatus {
  level: "ok" | "warn" | "unknown";
  warnings: string[];
}

export function clockStatus(clock: CoreClockHealth | null | undefined): ClockStatus {
  if (!clock) return { level: "unknown", warnings: [] };
  const warnings: string[] = [];
  if (clock.driftUs !== undefined && Math.abs(clock.driftUs) > DRIFT_WARN_US) {
    warnings.push(
      `Trace timings may be off by about ${formatUs(Math.abs(clock.driftUs))}: the server clock was adjusted after the core started. A core restart (outside market hours) re-anchors it.`,
    );
  }
  if (clock.ntpSynchronized === false) {
    warnings.push("The server clock is not synchronised with NTP, so TradingView delivery times are unreliable.");
  }
  if (clock.offsetUs !== null && Math.abs(clock.offsetUs) > OFFSET_WARN_US) {
    warnings.push(`The server clock is ${formatUs(Math.abs(clock.offsetUs))} ${clock.offsetUs > 0 ? "ahead of" : "behind"} NTP time.`);
  }
  if (warnings.length > 0) return { level: "warn", warnings };
  if (clock.source === "none" && clock.ntpSynchronized === null) return { level: "unknown", warnings };
  return { level: "ok", warnings };
}

export interface WaterfallRow {
  seq: number;
  stage: string;
  sinceStartUs: number;
  durUs: number | null;
  /** Bar start as a % of the scale. */
  leftPct: number;
  /** Bar width as a % of the scale (0 = an instant, drawn as a tick). */
  widthPct: number;
  /** The measured duration began before the alert arrived (e.g. TradingView delivery). */
  clippedStart: boolean;
  /** Happened after the scale window (fills, exits much later) — pinned at the right edge. */
  later: boolean;
}

/**
 * Lay a trace out as a waterfall. A stage with a duration is drawn as a bar over
 * [end − duration, end] (the core marks a stage when it finishes); one without is
 * a tick at its offset. The scale runs from the first event to the last event
 * inside `windowUs` (default 60 s), so an exit hours later doesn't squash the
 * hot path; anything beyond is flagged `later` and pinned to the right.
 */
export function waterfall(
  events: readonly CoreTimelineEvent[],
  { windowUs = 60_000_000 }: { windowUs?: number } = {},
): WaterfallRow[] {
  if (events.length === 0) return [];
  const inWindow = events.filter((e) => e.sinceStartUs <= windowUs);
  const scaleEnd = Math.max(1, ...inWindow.map((e) => e.sinceStartUs));
  const pct = (us: number) => Math.min(100, Math.max(0, (us / scaleEnd) * 100));
  return events.map((e) => {
    const later = e.sinceStartUs > windowUs;
    if (later) {
      return {
        seq: e.seq,
        stage: e.stage,
        sinceStartUs: e.sinceStartUs,
        durUs: e.durUs,
        leftPct: 100,
        widthPct: 0,
        clippedStart: false,
        later: true,
      };
    }
    const end = e.sinceStartUs;
    const start = e.durUs !== null && e.durUs > 0 ? end - e.durUs : end;
    const left = pct(start);
    return {
      seq: e.seq,
      stage: e.stage,
      sinceStartUs: e.sinceStartUs,
      durUs: e.durUs,
      leftPct: left,
      widthPct: pct(end) - left,
      clippedStart: start < 0,
      later: false,
    };
  });
}

/** Trader-facing names for the core's trace stages (src/server/webhook.ts & co). */
const STAGE_LABELS: Record<string, string> = {
  "tv.delivery": "TradingView → server",
  "webhook.received": "Alert received",
  "webhook.parsed": "Alert read",
  "session.gate": "Broker session check",
  "idempotency.claimed": "Duplicate check",
  "engine.inputs": "Inputs gathered",
  "ltp.tick_age": "Price age (LTP)",
  "decide.start": "Decision started",
  "decide.end": "Decision made",
  "audit.written": "Logged",
  "broker.sent": "Order sent",
  "broker.ack": "Broker accepted order",
  "broker.error": "Broker refused order",
  "webhook.response": "Replied to TradingView",
  "webhook.total": "Handler total",
  "order.update": "Order update",
  "order.exchange_lag": "Exchange lag",
  "protect.sl.sent": "Stop-loss sent",
  "protect.sl.ack": "Stop-loss placed",
  "protect.sl.error": "Stop-loss failed",
  "protect.target.sent": "Target sent",
  "protect.target.ack": "Target placed",
  "protect.target.error": "Target failed",
  "position.pending": "Position pending",
  "position.opened": "Position opened",
  "position.closed": "Position closed",
  "reconcile.repair": "Reconciler repair",
  "feed.tick_lag": "Feed tick lag",
  "clock.health": "Clock check",
};

export function stageLabel(stage: string): string {
  return STAGE_LABELS[stage] ?? stage;
}

/** The alert's path in order — the percentile table lists these first. */
const STAGE_ORDER = [
  "tv.delivery",
  "webhook.received",
  "webhook.parsed",
  "session.gate",
  "idempotency.claimed",
  "engine.inputs",
  "ltp.tick_age",
  "decide.start",
  "decide.end",
  "audit.written",
  "broker.sent",
  "broker.ack",
  "broker.error",
  "webhook.response",
  "webhook.total",
  "order.update",
  "order.exchange_lag",
  "protect.sl.sent",
  "protect.sl.ack",
  "protect.sl.error",
  "protect.target.sent",
  "protect.target.ack",
  "protect.target.error",
  "position.pending",
  "position.opened",
  "position.closed",
];

export function orderStages(stages: readonly string[]): string[] {
  const rank = (s: string) => {
    const i = STAGE_ORDER.indexOf(s);
    return i === -1 ? Number.POSITIVE_INFINITY : i;
  };
  return [...stages].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra < rb ? -1 : 1;
    return a.localeCompare(b);
  });
}

/** A failed core read, in words: "can't reach" for a down core, else the message. */
export function coreErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (/fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network|core\s+login\s+failed|core\s+request\s+failed\s+\(5/i.test(msg)) {
    return "Can't reach the trading core right now. Timings will show again once it's back.";
  }
  if (/trace_not_found/i.test(msg)) return "That alert's trace is no longer stored.";
  if (/unauthorized/i.test(msg)) return "Your session has expired. Sign in again.";
  return msg || "Can't reach the trading core right now.";
}
