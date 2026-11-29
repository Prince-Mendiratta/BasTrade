// Wave 2 R3b — our own end-of-day square-off watchdog, live AND paper (audit 05 R07, R25, §4.5).
//
// Before R3b nothing squared off a LIVE MIS position: Angel's RMS did it at 15:10 (₹20 per
// order) and the supervisor booked whatever it found; paper force-filled the protective orders at
// the 15:15 trading_end, booking some as stop-losses (with a lockout). Now, every tick (the
// supervisor loop: 15 s in market hours, and once at boot = the catch-up):
//
//   for each lane (live, paper) and segment (EQ, FUT):
//     before the segment's square-off time ............................ nothing
//     LIVE, at/after Angel's cut-off (EQ 15:10, FUT 15:15) with MIS open .. NO order; P1
//                                                       squareoff_missed; eod_run 'missed' — the
//                                                       supervisor books Angel's RMS square-off
//     otherwise, every open MIS row ........................ OrderManager.squareOffPosition: cancel
//                                                       target + stop (proven), ONE policy flatten
//                                                       of the held qty as role Q through the
//                                                       exit-capacity guard; its fill books 'eod'
//     no MIS row left open ...................................................... eod_run 'done'
//
// Idempotent across restarts: eod_run (per IST date, lane, segment) is the run-once record — a
// 'done' day does nothing more UNLESS an MIS row appears open again (a late entry fill), which is
// squared off too — and a row's square-off orders are intents in `orders`, settled before anything
// new is sent, so a restart never sells twice. Retries are bounded (maxAttempts rounds per
// row, one per tick); a failed round pages P1, and the last one re-arms the stop (P1 gave_up).
// CNC and NRML are never squared off. On a futures contract's expiry day an NRML position in it
// is not flattened (rollover is F8's, the trader's choice) but pages P1 at the square-off time.
// PAPER has no Angel cut-off: a paper MIS row from an earlier IST day (the process was down over
// the close) is squared off at once and flagged `eod_late`; its MARKET exit fills on the next tick.
//
// THE TIMES ARE THE TRADER'S DECISION: settings.squareOffTime (15:00) / futSquareOffTime (15:10);
// see src/execution/eodTimes.ts for the facts they must beat.

import type { Database } from "bun:sqlite";
import { auditRepo, eodRunRepo, ordersRepo, positionsRepo, settingsRepo, type PositionMode, type PositionRecord } from "../store/repositories.ts";
import { getLogger } from "../observability/logger.ts";
import { hhmmMinutes, istDate, istHHMM, istMidnight, nseCalendar, type TradingCalendar } from "../util/calendar.ts";
import { SMARTAPI_ENTRY_BLOCK_FROM, squareOffWindow, type EodSegment } from "./eodTimes.ts";
import type { OrderManager, SquareOffOutcome } from "./orderManager.ts";
import type { SupervisorAlert } from "./supervisor.ts";

export const DEFAULT_SQUAREOFF_ATTEMPTS = 3;
/** A square-off order still working after this long pages (P1 live, P2 paper). */
const STUCK_MS = 60_000;

export interface SquareOffDeps {
  db: Database;
  orderManager: OrderManager;
  now: () => Date;
  /** Default: the shared NSE calendar (built-in holidays + NSE_HOLIDAYS). */
  calendar?: TradingCalendar;
  /** Lanes to square off. Default both. */
  lanes?: readonly PositionMode[];
  /** LIVE orders need today's Angel session; false → no order this tick (P1 once a day). */
  liveReady?: (maxWaitMs?: number) => boolean | Promise<boolean>;
  /**
   * N1 — SQUAREOFF_DEADLINE_MARGIN_S as ms (default 60 s): no new live round starts LATER than this
   * before the segment's deadline (a round started at 15:09:5x can land its exit at 15:10, or a
   * future's inside SmartAPI's 15:15 block). Those rows take the missed branch (the stop kept).
   */
  deadlineMarginMs?: number;
  /** Alert sink (R4 wires Telegram). Default: an `alert:<level>:<code>` audit row + a log line. */
  alert?: (a: SupervisorAlert) => void;
  /** Rounds per position per day before giving up (re-arming the stop). Default 3. */
  maxAttempts?: number;
}

export interface SquareOffReport {
  placed: number;
  closed: number;
  failed: number;
  missed: number;
}

interface Candidate {
  pos: PositionRecord;
  segment: EodSegment;
  /** IST "HH:MM" this row is due from. */
  at: string;
  deadline: string;
  /** A paper row from an earlier IST day: due at once, flagged eod_late. */
  late: boolean;
}

export class SquareOffWatchdog {
  private readonly db: Database;
  private readonly mgr: OrderManager;
  private readonly now: () => Date;
  private readonly cal: TradingCalendar;
  private readonly lanes: readonly PositionMode[];
  private readonly liveReady: (maxWaitMs?: number) => boolean | Promise<boolean>;
  private readonly marginMs: number;
  private readonly alertSink: (a: SupervisorAlert) => void;
  private readonly maxAttempts: number;

  constructor(deps: SquareOffDeps) {
    this.db = deps.db;
    this.mgr = deps.orderManager;
    this.now = deps.now;
    this.cal = deps.calendar ?? nseCalendar();
    this.lanes = deps.lanes ?? ["live", "paper"];
    this.liveReady = deps.liveReady ?? (() => true);
    this.marginMs = Math.max(0, deps.deadlineMarginMs ?? DEFAULT_DEADLINE_MARGIN_MS);
    this.alertSink = deps.alert ?? defaultAlert(deps.db);
    this.maxAttempts = deps.maxAttempts ?? DEFAULT_SQUAREOFF_ATTEMPTS;
  }

  /** One pass. Never throws for a row (P1 instead) — except a drill's SimulatedCrash. */
  async tick(): Promise<SquareOffReport> {
    const report: SquareOffReport = { placed: 0, closed: 0, failed: 0, missed: 0 };
    const at = this.now();
    const date = istDate(at);
    this.coverage(date);
    for (const lane of this.lanes) {
      for (const segment of ["EQ", "FUT"] as const) {
        try {
          await this.runSegment(lane, segment, at, report);
        } catch (e) {
          if (e instanceof Error && e.name === "SimulatedCrash") throw e;
          this.alert("P1", "squareoff_error", { lane, segment, message: errMsg(e) });
        }
      }
    }
    return report;
  }

  private async runSegment(lane: PositionMode, segment: EodSegment, at: Date, report: SquareOffReport): Promise<void> {
    const date = istDate(at);
    const hhmm = istHHMM(at);
    const settings = settingsRepo.get(this.db);
    const tradingDay = this.cal.isTradingDay(date);
    // NRML in a contract expiring today: never flattened here (F8), but paged at the time.
    if (segment === "FUT" && tradingDay) this.expiringCarry(lane, date, hhmm, settings);

    // R3b fix — PENDING MIS rows too: an entry still working is cancelled (never into the cut-off).
    const all = [...this.openMis(lane, segment), ...this.openMis(lane, segment, "pending")];
    const cands: Candidate[] = [];
    for (const pos of all) {
      const w = squareOffWindow(segment, settings, segment === "FUT" && pos.instrument?.expiry === date);
      const late = lane === "paper" && !!pos.openedAt && istDate(new Date(pos.openedAt)) < date;
      if (late || (tradingDay && hhmm >= w.at)) cands.push({ pos, segment, at: w.at, deadline: w.deadline, late });
    }
    const run = eodRunRepo.get(this.db, date, lane, segment);
    if (cands.length === 0) {
      // Everything squared off (or nothing to do): close the day's record once it has started.
      if (run && run.state === "running") eodRunRepo.set(this.db, date, lane, segment, "done", at);
      else if (!run && tradingDay && hhmm >= squareOffWindow(segment, settings).at) eodRunRepo.set(this.db, date, lane, segment, "done", at, { detail: "nothing open" });
      return;
    }
    if (run && (run.state === "missed" || run.state === "failed") && !cands.some((c) => c.late)) return; // decided for today

    if (lane === "live") {
      // N1 — seconds, with the safety margin: too late to START a round → the missed branch.
      const past = cands.filter((c) => this.tooLate(date, c, at));
      if (past.length > 0) {
        await this.missed(lane, segment, date, at, past, report);
        return;
      }
      // N1 — the readiness wait may not run past (the earliest) deadline minus 30 s.
      const waitUntil = Math.min(...cands.map((c) => deadlineEpoch(date, c.deadline) - WAIT_GUARD_MS));
      if (!(await this.liveReady(Math.max(0, waitUntil - this.now().getTime())))) {
        this.alertOnce(`squareoff_no_session:${date}`, "P1", "squareoff_no_session", { lane, segment, date, positions: cands.map((c) => c.pos.id) });
        return;
      }
      // R3a+R3b merge L-1 — liveReady may have waited (a re-mint): re-read the clock. Past the
      // deadline now → the missed branch for everything (our orders would hit SmartAPI's block).
      const late = cands.filter((c) => this.tooLate(date, c, this.now()));
      if (late.length > 0) {
        await this.missed(lane, segment, date, this.now(), late, report);
        return;
      }
    }

    eodRunRepo.set(this.db, date, lane, segment, "running", at, { round: true });
    let gaveUp = 0;
    const missedNow: Candidate[] = [];
    for (const c of cands) {
      // L-1 — each round (cancels, confirms, a token re-place) takes time: re-check the deadline
      // before EVERY position. Past it, the rest take the missed branch (the stop kept / re-armed).
      if (lane === "live" && this.tooLate(date, c, this.now())) {
        missedNow.push(c);
        continue;
      }
      if (c.late) this.alertOnce(`eod_late:${c.pos.id}`, "P2", "eod_late", { positionId: c.pos.id, symbol: c.pos.symbol, openedAt: c.pos.openedAt });
      if (c.pos.status === "pending") {
        const e = await this.mgr.squareOffPending(c.pos.id);
        if (e === "unproven") this.alert("P1", "squareoff_entry_cancel_unproven", { positionId: c.pos.id, symbol: c.pos.symbol });
        if (e === "unresolved") this.alertOnce(`squareoff_entry_unresolved:${c.pos.id}:${date}`, "P1", "squareoff_entry_unresolved", { positionId: c.pos.id, symbol: c.pos.symbol });
        if (e === "closed") report.closed += 1;
        if (e !== "opened") continue;
        // Part-filled: square the filled quantity off in this same run.
      }
      const out = await this.mgr.squareOffPosition(c.pos.id, {
        maxAttempts: this.maxAttempts,
        // N1 — the M1 token re-place wait stops 30 s before the deadline.
        ...(lane === "live" ? { deadlineAt: deadlineEpoch(date, c.deadline) - WAIT_GUARD_MS } : {}),
      });
      this.record(c, out, report, date);
      if (out.kind === "gave_up" || (out.kind === "skipped" && out.why === "gave_up")) gaveUp += 1;
    }
    if (missedNow.length > 0) {
      await this.missed(lane, segment, date, this.now(), missedNow, report);
      return;
    }
    const left = [...this.openMis(lane, segment), ...this.openMis(lane, segment, "pending")].filter((p) => cands.some((c) => c.pos.id === p.id));
    if (left.length === 0) eodRunRepo.set(this.db, date, lane, segment, "done", this.now());
    else if (gaveUp > 0 && gaveUp === left.length) eodRunRepo.set(this.db, date, lane, segment, "failed", this.now());
  }

  /**
   * Past the deadline: Angel's RMS owns these now — no order of ours (it would race the RMS / hit
   * SmartAPI's 15:15–15:20 block). The supervisor books what the RMS did.
   */
  private async missed(lane: PositionMode, segment: EodSegment, date: string, at: Date, past: readonly Candidate[], report: SquareOffReport): Promise<void> {
    report.missed += past.length;
    for (const c of past) {
      if (positionsRepo.getEod(this.db, c.pos.id).state === "squaring") positionsRepo.setEodState(this.db, c.pos.id, "gave_up");
      // R3b review M2 — a held row with no stop and no exit in flight gets its stop back NOW
      // (through the guard): Angel's RMS must not be the only backstop.
      const fresh = positionsRepo.getById(this.db, c.pos.id);
      // N2 — a future at/after 15:15 is inside SmartAPI's order-entry block: any stop we send is
      // rejected (and would cascade into a flatten + P1 noise). Angel's 15:20 F&O RMS owns it.
      if (segment === "FUT" && istHHMM(this.now()) >= SMARTAPI_ENTRY_BLOCK_FROM) continue;
      if (fresh?.status === "open") await this.mgr.ensureStopAfterSquareOff(c.pos.id);
    }
    eodRunRepo.set(this.db, date, lane, segment, "missed", at, { detail: JSON.stringify(past.map((c) => c.pos.id)) });
    this.alertOnce(`squareoff_missed:${lane}:${segment}:${date}`, "P1", "squareoff_missed", {
      lane, segment, date, deadline: past[0]!.deadline, positions: past.map((c) => ({ positionId: c.pos.id, symbol: c.pos.symbol, side: c.pos.side })),
    });
  }

  /** N1 — `now` is later than the candidate's deadline minus the margin (to the second). */
  private tooLate(date: string, c: Candidate, now: Date): boolean {
    return now.getTime() > deadlineEpoch(date, c.deadline) - this.marginMs;
  }

  private record(c: Candidate, out: SquareOffOutcome, report: SquareOffReport, date: string): void {
    const base = { positionId: c.pos.id, symbol: c.pos.symbol, side: c.pos.side, lane: c.pos.mode, segment: c.segment };
    switch (out.kind) {
      case "placed":
        report.placed += 1;
        getLogger().info("squareoff_placed", { ...base, orderId: out.orderId, qty: out.qty });
        return;
      case "closed":
      case "leg_filled":
        report.closed += 1;
        return;
      case "working": {
        // A square-off order still working a minute after it was sent (a stale paper feed, or a
        // LIMIT policy that did not fill): say so once — the position is NOT protected meanwhile.
        const q = ordersRepo.latestForRole(this.db, c.pos.id, "Q");
        if (q && this.now().getTime() - Date.parse(q.createdAt) > STUCK_MS) {
          this.alertOnce(`squareoff_stuck:${c.pos.id}:${date}`, c.pos.mode === "live" ? "P1" : "P2", "squareoff_stuck", { ...base, ordertag: q.ordertag, since: q.createdAt });
        }
        return;
      }
      case "skipped":
        return;
      case "cancel_unproven":
        report.failed += 1;
        // R3b nit N2 — acked, then the book went unreadable: the leg may be GONE (P1 says so).
        this.alert("P1", out.possiblyGone ? `squareoff_${out.leg ?? "leg"}_possibly_gone` : "squareoff_cancel_unproven", { ...base, orderId: out.orderId, leg: out.leg ?? null });
        return;
      case "book_unreadable":
        report.failed += 1;
        this.alert("P1", "squareoff_book_unreadable", base);
        return;
      case "unresolved":
        report.failed += 1;
        this.alert("P1", "squareoff_unresolved", { ...base, reason: out.reason });
        return;
      case "failed":
        report.failed += 1;
        this.alert("P1", "squareoff_failed", { ...base, message: out.message });
        return;
      case "gave_up":
        report.failed += 1;
        this.alertOnce(`squareoff_gave_up:${c.pos.id}:${date}`, "P1", "squareoff_gave_up", { ...base, rearmed: out.rearmed, attempts: this.maxAttempts });
        return;
    }
  }

  /** Open (or pending) MIS rows of the lane and segment (FUT = a futures contract snapshot). */
  private openMis(lane: PositionMode, segment: EodSegment, status: "open" | "pending" = "open"): PositionRecord[] {
    const kind = segment === "FUT" ? "= 'FUT'" : "IS NOT 'FUT'";
    return this.db
      .query<{ id: number }, [string, string]>(`SELECT id FROM positions WHERE status = ? AND product = 'MIS' AND mode = ? AND inst_kind ${kind} ORDER BY id`)
      .all(status, lane)
      .map((r) => positionsRepo.getById(this.db, r.id)!)
      .filter((p) => !!p);
  }

  /** NRML positions in a contract that expires today: P1 once, from the futures square-off time. */
  private expiringCarry(lane: PositionMode, date: string, hhmm: string, settings: ReturnType<typeof settingsRepo.get>): void {
    const w = squareOffWindow("FUT", settings, true);
    if (hhmm < w.at) return;
    const rows = this.db
      .query<{ id: number; symbol: string }, [string, string]>(
        "SELECT id, symbol FROM positions WHERE status = 'open' AND product = 'NRML' AND inst_kind = 'FUT' AND mode = ? AND inst_expiry = ?",
      )
      .all(lane, date);
    for (const r of rows) this.alertOnce(`expiry_contract_open:${r.id}:${date}`, "P1", "expiry_contract_open", { positionId: r.id, symbol: r.symbol, expiry: date, lane });
  }

  /** P1 once a day while the published holiday calendar runs out within 30 days. */
  private coverage(date: string): void {
    const w = this.cal.coverageWarning(date);
    if (w) {
      this.alertOnce(`calendar_coverage_low:${date}`, "P1", "calendar_coverage_low", {
        ...w,
        today: date,
        fix: `add the next year's holidays from NSE's circular to NSE_HOLIDAYS (comma-separated YYYY-MM-DD), then declare the coverage with NSE_CALENDAR_COMPLETE_UNTIL=<last covered date, e.g. ${Number(w.completeUntil.slice(0, 4)) + 1}-12-31>, and restart`,
      });
    }
  }

  private alert(level: SupervisorAlert["level"], code: string, payload: Record<string, unknown>): void {
    try {
      this.alertSink({ level, code, payload });
    } catch {
      /* an alert sink must not stop the square-off */
    }
  }

  /** Alert once ever for `key` (an audit marker, so it survives restarts). */
  private alertOnce(key: string, level: SupervisorAlert["level"], code: string, payload: Record<string, unknown>): void {
    const seen = this.db.query<{ id: number }, [string]>("SELECT id FROM audit_log WHERE reason = ? LIMIT 1").get(`seen:${key}`);
    if (seen) return;
    auditRepo.append(this.db, "decision", JSON.stringify(payload), "SEEN", `seen:${key}`);
    this.alert(level, code, payload);
  }
}

function defaultAlert(db: Database): (a: SupervisorAlert) => void {
  return (a) => {
    getLogger().warn("squareoff_alert", { level: a.level, code: a.code, ...a.payload });
    auditRepo.append(db, "error", JSON.stringify(a.payload), a.level, `alert:${a.level}:${a.code}`);
  };
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** N1 — default SQUAREOFF_DEADLINE_MARGIN_S (as ms), and the guard every wait keeps before a deadline. */
export const DEFAULT_DEADLINE_MARGIN_MS = 60_000;
const WAIT_GUARD_MS = 30_000;

/** An IST "HH:MM" on IST `date` → epoch ms (L-1: the deadline as an instant). */
function deadlineEpoch(date: string, hhmm: string): number {
  return istMidnight(date).getTime() + (hhmmMinutes(hhmm) ?? 0) * 60_000;
}
