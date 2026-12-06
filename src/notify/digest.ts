// Wave 2 R4 — the daily digest at 15:45 IST (trading days only, via the NSE calendar; audit 05 §4.6).
// One silent Telegram message: trades and P&L (live and paper apart), skips by reason, the day's P2s
// (they never ping on their own) and P1s, anything still open, and tomorrow's checklist. Built from
// the DB (positions, day_state, audit_log), so a restart mid-day loses nothing. Sent once a day: the
// notifier's persisted dedupe key `digest|<date>`.

import type { Database } from "bun:sqlite";
import type { NotifyEvent } from "./notifier.ts";
import { escapeHtml } from "./format.ts";
import { alertInfo, reasonInfo, ALERT_LABELS, REASON_LABELS } from "./labels.ts";
import { istDate, istMidnight, istMinutes, parseHhmm, type TradingCalendar } from "../util/calendar.ts";
import type { Instance } from "../config.ts";
import { getLogger } from "../observability/logger.ts";
import { capitalConfirmationOwed } from "../execution/standingCapital.ts";

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MAX_LIST = 10;
/** Exit reasons in the order the trader reads them. */
const EXIT_ORDER = ["target", "stop_loss", "eod"];

/** "2026-12-03" → "Thu 3 Dec". */
export function prettyDate(date: string): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  return `${DOW[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]}`;
}

const rupees = (n: number): string => `₹${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(2)}`;

export interface DigestOptions {
  date: string;
  calendar: TradingCalendar;
  /** AUTO_MINT_SESSION: the morning login is automatic (else Prince presses Generate Session). */
  autoMint: boolean;
  instance: Instance;
  /** The checklist's times (config: NO_SESSION_ALERT_AT, CAPITAL_ALERT_AT, AUTO_MINT_AT). NSE defaults. */
  loginBy?: string;
  capitalBy?: string;
  autoMintAt?: string;
}

interface TradeRow {
  mode: string;
  exit_reason: string | null;
  n: number;
  pnl: number | null;
}

/** The digest message (Telegram HTML, under 4096 characters). */
export function buildDigest(db: Database, o: DigestOptions): string {
  const from = istMidnight(o.date).toISOString();
  const to = new Date(istMidnight(o.date).getTime() + 86_400_000).toISOString();
  // No [instance] tag here: the notifier tags every message from a non-production box.
  const lines: string[] = [`<b>Daily digest · ${prettyDate(o.date)}</b>`];

  // ── Trades closed today, by lane ──
  const trades = db
    .query<TradeRow, [string, string]>(
      "SELECT mode, exit_reason, COUNT(*) AS n, SUM(pnl) AS pnl FROM positions WHERE status = 'closed' AND closed_at >= ? AND closed_at < ? GROUP BY mode, exit_reason",
    )
    .all(from, to);
  if (trades.length === 0) lines.push("No trades today.");
  for (const mode of ["live", "paper"]) {
    const rows = trades.filter((r) => r.mode === mode);
    if (rows.length === 0) continue;
    const n = rows.reduce((a, r) => a + r.n, 0);
    const pnl = rows.reduce((a, r) => a + (r.pnl ?? 0), 0);
    const rank = (r: TradeRow): number => EXIT_ORDER.indexOf(r.exit_reason ?? "") === -1 ? EXIT_ORDER.length : EXIT_ORDER.indexOf(r.exit_reason ?? "");
    const by = rows
      .filter((r) => r.exit_reason)
      .sort((a, b) => rank(a) - rank(b) || String(a.exit_reason).localeCompare(String(b.exit_reason)))
      .map((r) => `${r.n} ${r.exit_reason === "stop_loss" ? "stop" : String(r.exit_reason).replace(/_/g, " ")}`)
      .join(", ");
    lines.push(`• ${mode === "live" ? "Live" : "Paper"}: ${n} trade${n === 1 ? "" : "s"}${by ? ` (${escapeHtml(by)})` : ""} · P&amp;L <b>${rupees(pnl)}</b>`);
  }
  const day = db.query<{ halted: number; paper_halted: number; capital_confirmed: number }, [string]>("SELECT halted, paper_halted, capital_confirmed FROM day_state WHERE date = ?").get(o.date);
  if (day?.halted) lines.push("Live trading halted today: the daily loss limit was hit.");
  if (day?.paper_halted) lines.push("Paper trading halted today: the daily loss limit was hit.");
  // Simple-UX — paper confirms itself from the saved paper capital: only an owed confirmation is reported.
  const capitalOwed = capitalConfirmationOwed(db, day?.capital_confirmed === 1);
  if (capitalOwed) lines.push("Capital was NOT confirmed today (every alert was skipped).");

  // ── Skips by reason (coalesced reject rows counted in full) ──
  const skips = db
    .query<{ reason: string; n: number }, [string, string]>(
      `SELECT reason, SUM(COALESCE(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.coalesced') END, 1)) AS n
         FROM audit_log WHERE type = 'decision' AND decision = 'SKIP' AND ts >= ? AND ts < ? AND reason IS NOT NULL
        GROUP BY reason ORDER BY n DESC`,
    )
    .all(from, to);
  if (skips.length > 0) {
    lines.push("", `<b>Not traded (${skips.reduce((a, r) => a + r.n, 0)}):</b>`);
    for (const s of skips.slice(0, MAX_LIST)) lines.push(`• ${escapeHtml(REASON_LABELS[s.reason] ? reasonInfo(s.reason).label : s.reason)} ×${s.n}`);
    if (skips.length > MAX_LIST) lines.push(`…and ${skips.length - MAX_LIST} more reasons`);
  }

  // ── The day's alerts: P1s (already sent) and P2s (collected here) ──
  const alerts = db
    .query<{ reason: string; n: number }, [string, string]>(
      "SELECT reason, COUNT(*) AS n FROM audit_log WHERE reason LIKE 'alert:P%' AND ts >= ? AND ts < ? GROUP BY reason ORDER BY n DESC",
    )
    .all(from, to);
  for (const level of ["P2", "P1"] as const) {
    const rows = alerts.filter((a) => a.reason.startsWith(`alert:${level}:`));
    if (rows.length === 0) continue;
    lines.push("", level === "P2" ? "<b>Notes (P2, not sent during the day):</b>" : `<b>Urgent alerts today (P1, already sent):</b>`);
    for (const a of rows.slice(0, MAX_LIST)) {
      const kind = a.reason.slice(`alert:${level}:`.length);
      lines.push(`• ${escapeHtml(ALERT_LABELS[kind] ? alertInfo(kind).label : kind)} ×${a.n}`);
    }
    if (rows.length > MAX_LIST) lines.push(`…and ${rows.length - MAX_LIST} more kinds`);
  }

  // ── Still open ──
  const open = db
    .query<{ symbol: string; side: string; qty: number; product: string; mode: string; status: string; inst_tradingsymbol: string | null }, []>(
      "SELECT symbol, side, qty, product, mode, status, inst_tradingsymbol FROM positions WHERE status IN ('open', 'pending') ORDER BY id",
    )
    .all();
  if (open.length > 0) {
    lines.push("", `<b>Still open (${open.length}):</b>`);
    for (const p of open.slice(0, MAX_LIST)) {
      const name = p.inst_tradingsymbol && p.inst_tradingsymbol !== p.symbol ? `${p.symbol} (${p.inst_tradingsymbol})` : p.symbol;
      lines.push(`• ${escapeHtml(name)} ${escapeHtml(p.side)} ${p.qty} ${escapeHtml(p.product)}${p.mode === "paper" ? " · paper" : ""}${p.status === "pending" ? " · entry pending" : ""}`);
    }
    if (open.length > MAX_LIST) lines.push(`…and ${open.length - MAX_LIST} more`);
  }

  // ── Tomorrow ──
  const next = o.calendar.nextTradingDay(o.date);
  lines.push("", `<b>Next trading day: ${prettyDate(next)}</b>`);
  const loginBy = escapeHtml(o.loginBy ?? "09:10");
  if (o.autoMint) lines.push(`• The Angel auto-login runs at ${escapeHtml(o.autoMintAt ?? "08:45")}; check the dashboard shows a session by ${loginBy}.`);
  else lines.push(`• Press Start the day before ${loginBy} (Today page: the Angel login is manual).`);
  // Simple-UX — the capital step only when it is owed tomorrow too (a live symbol, or no saved paper capital).
  if (capitalConfirmationOwed(db, false)) lines.push(`• Confirm the capital before ${escapeHtml(o.capitalBy ?? "09:10")} (Today → Start the day).`);
  else lines.push("• Paper capital is confirmed automatically (the saved paper capital).");
  const carried = open.filter((p) => p.product !== "MIS").length;
  const openAt = o.calendar.sessionHours(next)?.open ?? "09:15";
  if (carried > 0) lines.push(`• ${carried} position${carried === 1 ? "" : "s"} carr${carried === 1 ? "ies" : "y"} overnight: check ${carried === 1 ? "it" : "them"} at ${escapeHtml(openAt)}.`);
  const cov = o.calendar.coverageWarning(o.date);
  if (cov) lines.push(`• The NSE holiday list ends ${escapeHtml(cov.completeUntil)} (${cov.daysLeft} days): tell Prince to add next year's holidays.`);
  return lines.join("\n");
}

export interface DigestSchedulerDeps {
  db: Database;
  notifier: { notify(ev: NotifyEvent): void; enabled(): boolean };
  now: () => Date;
  isTradingDay: (istDate: string) => boolean;
  digestAt: string;
  build: (date: string) => string;
  intervalMs?: number;
}

/** Ticks every 30 s; from DIGEST_AT until midnight on a trading day, hands the day's digest over once. */
export class DigestScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private doneFor: string | null = null;
  private readonly at: number;

  constructor(private readonly deps: DigestSchedulerDeps) {
    this.at = parseHhmm(deps.digestAt);
  }

  start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.deps.intervalMs ?? 30_000);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  tick(): void {
    try {
      const now = this.deps.now();
      const date = istDate(now);
      if (this.doneFor === date || istMinutes(now) < this.at || !this.deps.isTradingDay(date)) return;
      this.doneFor = date;
      if (!this.deps.notifier.enabled()) return;
      const html = this.deps.build(date);
      getLogger().info("daily_digest", { date, chars: html.length });
      this.deps.notifier.notify({ level: "INFO", kind: "daily_digest", html, dedupeKey: `digest|${date}`, dedupeMs: 20 * 3_600_000 });
    } catch (e) {
      getLogger().warn("daily_digest_error", { message: e instanceof Error ? e.message : String(e) });
    }
  }
}
