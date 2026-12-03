// Wave 2 R4 — the text of every Telegram message (Bot API HTML mode). The WORDS are the dashboard's
// trader labels (./labels.ts re-exports web/app/lib/trader-labels.ts — one source of truth); this
// file only lays them out:
//
//   <b>ACT BY HAND</b> · BasTrade P1            ← ACT BY HAND / URGENT / WARNING / NOTE (+ [dev] tag)
//   <b>Square-off gave up</b>                   ← the label (its "ACT BY HAND:" prefix not doubled)
//   RELIANCE · position 7                       ← symbol / contract / position / lane
//   The square-off failed 3 times. …            ← what it means
//   <b>Do this:</b> Close it by hand …          ← what to do (when there is something to do)
//   attempts: 3                                 ← a few SAFE payload fields, escaped
//   <code>squareoff_gave_up · #99 · t:9X2KQ7ZP · 11:10 IST</code>   ← kind · audit row · trace · time
//
// Every line is self-contained (no tag spans a newline), so a message can be cut at a line boundary.
// Payload values are escaped; only DETAIL_KEYS are shown, and token-shaped strings are scrubbed:
// messages never carry a token, the webhook secret or a raw alert body.

import { ALERT_LABELS, alertInfo, type TraderLabel } from "./labels.ts";
import type { Instance } from "../config.ts";

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** HTML message → plain text (the fallback when Telegram cannot parse the HTML). */
export function htmlToPlain(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const istHHMM = (at: Date): string => new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(11, 16);

/** The kinds where the system has STOPPED trying (the dashboard's act_by_hand protection state). */
const STOPPED_TRYING = new Set(["squareoff_gave_up", "stop_gap_flatten_exhausted", "exit_reprice_exhausted"]);

/** True when the trader must act by hand now: the system gave up, or the label says to act by hand. */
export function isActByHand(kind: string): boolean {
  if (STOPPED_TRYING.has(kind)) return true;
  const l = ALERT_LABELS[kind];
  if (!l) return false;
  return l.label.startsWith("ACT BY HAND") || (l.tone === "urgent" && /close it by hand|place your own stop/i.test(l.action ?? ""));
}

/** Kinds that are about the whole day: at most one message a day, however often they are raised. */
const DAILY_KINDS = new Set(["calendar_coverage_low", "no_session", "capital_not_confirmed", "session_mint_attempts_exhausted", "session_remint_exhausted"]);
const DAILY_WINDOW_MS = 18 * 3_600_000;

export function dedupeWindowMs(kind: string, defaultMs: number): number {
  return DAILY_KINDS.has(kind) ? Math.max(defaultMs, DAILY_WINDOW_MS) : defaultMs;
}

export function isDailyKind(kind: string): boolean {
  return DAILY_KINDS.has(kind);
}

/** Kinds that must never be folded into a burst summary (besides ACT BY HAND): the morning ritual. */
const NEVER_FOLD = new Set(["no_session", "capital_not_confirmed"]);
export function neverFold(kind: string): boolean {
  return NEVER_FOLD.has(kind) || isActByHand(kind);
}

const str = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "");

/** Position ids from a `positions` payload list (numbers or {positionId}). */
function positionIds(v: unknown): number[] {
  if (!Array.isArray(v)) return [];
  const out: number[] = [];
  for (const x of v) {
    const id = typeof x === "number" ? x : x && typeof x === "object" ? Number((x as { positionId?: unknown }).positionId) : NaN;
    if (Number.isFinite(id)) out.push(id);
  }
  return out;
}

/**
 * Dedupe key: kind | symbol-or-contract | position-or-order-or-intent. A payload with none of those
 * (squareoff_missed, squareoff_error, …) keys on its lane / segment / stream / position ids instead,
 * so an EQ miss never suppresses a FUT one (R4 review MED-2). A day-level kind adds the IST date of
 * the event (LOW-1).
 */
export function dedupeKeyOf(kind: string, payload: Record<string, unknown> | undefined, at?: Date): string {
  const p = payload ?? {};
  const primary = str(p.symbol) || str(p.contract);
  const secondary = str(p.positionId) || str(p.orderId) || str(p.intentId) || str(p.ordertag) || str(p.brokerOrderId) || str(p.inboxId);
  let key = `${kind}|${primary}|${secondary}`;
  if (!primary && !secondary) {
    const extra = [str(p.lane), str(p.segment), str(p.stream), str(p.step), positionIds(p.positions).join(",")].filter((x) => x !== "");
    if (extra.length > 0) key += `|${extra.join("|")}`;
  }
  if (DAILY_KINDS.has(kind) && at) key += `|${new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10)}`;
  return key;
}

export type PositionLookup = (id: number) => { symbol: string; tradingsymbol: string | null; mode: string | null } | undefined;

/** What the alert is about, in words (NOT escaped: formatAlert escapes it). */
export function subjectOf(payload: Record<string, unknown> | undefined, lookup?: PositionLookup): string {
  const p = payload ?? {};
  const parts: string[] = [];
  let symbol = str(p.symbol);
  let contract = str(p.contract);
  const posId = typeof p.positionId === "number" ? p.positionId : Number.isInteger(Number(p.positionId)) && str(p.positionId) !== "" ? Number(p.positionId) : null;
  let mode: string | null = null;
  if (posId !== null && lookup) {
    try {
      const pos = lookup(posId);
      if (pos) {
        if (!symbol) symbol = pos.symbol;
        if (!contract && pos.tradingsymbol && pos.tradingsymbol !== pos.symbol) contract = pos.tradingsymbol;
        mode = pos.mode;
      }
    } catch {
      /* a lookup failure only loses words */
    }
  }
  if (symbol) parts.push(symbol);
  if (contract && contract !== symbol) parts.push(contract);
  if (posId !== null) parts.push(`position ${posId}`);
  if (mode === "paper") parts.push("paper");
  if (parts.length === 0 && Array.isArray(p.positions) && p.positions.length > 0) {
    // A list of positions (squareoff_missed / squareoff_no_session): their symbols and ids.
    const items = (p.positions as unknown[]).slice(0, 8);
    const ids = positionIds(items);
    const names = items.map((x) => {
      if (x && typeof x === "object" && str((x as { symbol?: unknown }).symbol)) return str((x as { symbol?: unknown }).symbol);
      const id = typeof x === "number" ? x : Number((x as { positionId?: unknown } | null)?.positionId);
      let found: string | undefined;
      try {
        found = lookup && Number.isFinite(id) ? lookup(id)?.symbol : undefined;
      } catch {
        found = undefined;
      }
      return found ?? `#${Number.isFinite(id) ? id : "?"}`;
    });
    const more = p.positions.length > items.length ? ` +${p.positions.length - items.length} more` : "";
    parts.push(`${names.join(", ")}${more}`);
    if (ids.length > 0) parts.push(`${ids.length === 1 ? "position" : "positions"} ${ids.join(", ")}`);
  }
  if (parts.length === 0 || (Array.isArray(p.positions) && !symbol && posId === null)) {
    for (const k of ["lane", "segment", "stream"]) if (str(p[k])) parts.push(str(p[k]));
  }
  return parts.join(" · ");
}

export function shortTrace(traceId: string | null | undefined): string | null {
  return traceId ? traceId.slice(-8) : null;
}

/** Payload fields safe and useful on a phone. Anything else stays in the dashboard. */
const DETAIL_KEYS = [
  "why", "fix", "reason", "ms", "firedAgeS", "consecutive", "daysLeft", "completeUntil", "attempts", "reprices", "rearmed",
  "oldestReceivedS", "oldestProcessingS", "received", "processing", "since", "lastError", "message", "expiry", "qty",
  "deadline", "cause", "step", "sinceLastSuccessS", "ageS", "runningS", "date",
];
const MAX_DETAIL_LEN = 160;

/** Remove anything shaped like a credential (JWT, long base64 / hex runs) from a free-text value. */
function scrub(v: string): string {
  return v
    .replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "***")
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "***")
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{30,}/g, "***");
}

function details(payload: Record<string, unknown> | undefined): string[] {
  const p = payload ?? {};
  const out: string[] = [];
  for (const k of DETAIL_KEYS) {
    const v = p[k];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") continue;
    let s = scrub(String(v));
    if (s.length > MAX_DETAIL_LEN) s = `${s.slice(0, MAX_DETAIL_LEN)}…`;
    out.push(`${k}: ${escapeHtml(s)}`);
  }
  return out;
}

const header = (word: string, level: string, instance: Instance): string => `${instance === "prod" ? "" : `[${instance}] `}<b>${word}</b> · BasTrade ${level}`;

function toneWord(l: TraderLabel, actByHand: boolean): string {
  if (actByHand) return "ACT BY HAND";
  return l.tone === "urgent" ? "URGENT" : l.tone === "warn" ? "WARNING" : "NOTE";
}

export interface AlertForFormat {
  level: "P1" | "P2";
  kind: string;
  payload?: Record<string, unknown> | undefined;
  at?: Date | undefined;
  auditId?: number | undefined;
  traceId?: string | null | undefined;
}

export interface FormatOptions {
  subject: string;
  instance: Instance;
  /** Events merged into this message while it waited (×n). */
  count?: number;
  /** Repeats suppressed since the last message of this key. */
  repeated?: number;
}

export function formatAlert(ev: AlertForFormat, opts: FormatOptions): { html: string; actByHand: boolean } {
  const kind = ev.kind || "unknown";
  const known = ALERT_LABELS[kind] !== undefined;
  const l = alertInfo(kind);
  const actByHand = isActByHand(kind);
  const stripped = l.label.replace(/^ACT BY HAND:\s*/, "");
  const label = known ? stripped.charAt(0).toUpperCase() + stripped.slice(1) : kind;
  const lines: string[] = [header(toneWord(l, actByHand), ev.level, opts.instance)];
  lines.push(`<b>${escapeHtml(label)}</b>${opts.count && opts.count > 1 ? ` ×${opts.count}` : ""}`);
  if (opts.subject) lines.push(escapeHtml(opts.subject));
  if (known) lines.push(escapeHtml(l.meaning));
  if (l.action) lines.push(`<b>Do this:</b> ${escapeHtml(l.action)}`);
  lines.push(...details(ev.payload));
  if (opts.repeated && opts.repeated > 0) lines.push(`(repeated ${opts.repeated}× since the last message)`);
  const code = [escapeHtml(kind)];
  if (ev.auditId !== undefined) code.push(`#${ev.auditId}`);
  const t = shortTrace(ev.traceId);
  if (t) code.push(`t:${escapeHtml(t)}`);
  code.push(`${istHHMM(ev.at ?? new Date())} IST`);
  lines.push(`<code>${code.join(" · ")}</code>`);
  return { html: lines.join("\n"), actByHand };
}

export interface SummaryItem {
  kind: string;
  subject: string;
  count: number;
  level: "P1" | "P2";
}

const TONE_RANK: Record<string, number> = { urgent: 0, warn: 1, info: 2 };
const MAX_SUMMARY_LINES = 25;

/** One message for a burst: grouped by kind, the urgent kinds first, each with its subjects. */
export function formatSummary(items: readonly SummaryItem[], opts: { instance: Instance; at?: Date }): string {
  const total = items.reduce((n, i) => n + Math.max(1, i.count), 0);
  const byKind = new Map<string, { subjects: Map<string, number>; tone: string; label: string }>();
  for (const i of items) {
    let g = byKind.get(i.kind);
    if (!g) {
      const l = alertInfo(i.kind);
      g = { subjects: new Map(), tone: l.tone, label: ALERT_LABELS[i.kind] ? l.label : i.kind };
      byKind.set(i.kind, g);
    }
    g.subjects.set(i.subject, (g.subjects.get(i.subject) ?? 0) + Math.max(1, i.count));
  }
  const groups = [...byKind.entries()].sort((a, b) => (TONE_RANK[a[1].tone] ?? 3) - (TONE_RANK[b[1].tone] ?? 3));
  const lines = [header("ALERTS", "P1", opts.instance), `<b>${total} alerts in a burst</b> (one message instead of ${total})`];
  let shown = 0;
  for (const [, g] of groups) {
    if (shown >= MAX_SUMMARY_LINES) break;
    const subjects = [...g.subjects.entries()].map(([s, n]) => (s ? `${s}${n > 1 ? ` ×${n}` : ""}` : n > 1 ? `×${n}` : "")).filter((s) => s !== "");
    lines.push(`• <b>${escapeHtml(g.label)}</b>${subjects.length ? `: ${escapeHtml(subjects.join(", "))}` : ""}`);
    shown += 1;
  }
  if (groups.length > shown) lines.push(`…and ${groups.length - shown} more kinds`);
  lines.push("Open the dashboard Activity log for each one.");
  lines.push(`<code>${istHHMM(opts.at ?? new Date())} IST</code>`);
  return lines.join("\n");
}

/** A footer for the first message after drops. */
export function dropNote(n: number): string {
  return `(${n} earlier alert${n === 1 ? " was" : "s were"} not sent: Telegram was unreachable. See the dashboard Activity log.)`;
}
