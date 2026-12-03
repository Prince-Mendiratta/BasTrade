// MCX M7a — the daily MCX supervision checks, run on every supervisor tick (so once at boot, the
// catch-up, and through the day), the heavy part at most every `everyMs` (default 5 min). Every page
// goes out at most ONCE PER IST DAY (an audit marker, so a restart does not repeat it):
//
//   • reviewedThroughExpiry (M3a review) — over the ENABLED MCX underlyings: P2 mcx_review_expiring
//     when the contract the resolver would pick within 10 trading days is past the commodity's
//     reviewed expiry; P1 mcx_review_expired from the day it stops trading. SILENT while MCX is
//     disabled. With MCX enabled but no MCX master to check against: P2 mcx_review_check_failed.
//   • M2 review (b) — devolvementFromMaster's `missing` (a partial master: every MCX day past the
//     master's date is then "assumed" a devolvement day, Angel's 45-min-early cut-off): P1
//     mcx_devolvement_expected_missing naming the underlyings, with the remedy. Silent while MCX is
//     disabled (only the MCX square-off reads it).
//   • M2 review (c) — mcxCalendar().configIssues (MCX_* env entries ignored or applied with a
//     warning). An IGNORED entry while MCX is enabled → P1 mcx_calendar_config_ignored (the calendar
//     MCX trades on is not what was configured). An entry APPLIED with a warning ("applied, check
//     it": a deliberate override), and every issue while MCX is disabled → P2 mcx_calendar_config_issue
//     (a standing override never pages P1 every day).
//   • 2027 calendar batch — the calendar's COVERAGE: the engine refuses MCX entries on a date the
//     calendar does not cover (mcxDayTimes().covered), so data that runs out stops MCX. From
//     MCX_COVERAGE_WARN_DAYS (15) days before the last covered day, and every day after it → P2
//     mcx_calendar_coverage_low naming the dataset and the fix. Raised ENABLED OR NOT (production
//     has MCX off, and the next year's holidays must be in before it is turned on), over the holiday
//     list and the verified closes; the devolvement range counts only while MCX is enabled (only the
//     master hook extends it, and that runs only with MCX on). What to add when MCX publishes:
//     docs/research/2026-12-03-mcx/04-calendar-2027.md §4.
// ONE LEVEL PER KIND (review nit 2), and the trader label's tone matches it (P1 urgent, P2 warn). A
// failing check is P2 mcx_checks_error, raised here only: tick() never throws.
//
// The scrip refresh feeding setMcxDevolvementFromMaster is M3b's; this reads whatever the process
// calendar holds (mcxDevolvementFromMaster()). "MCX enabled" today is gate 1 (TRADED_EXCHANGES
// includes MCX): it is shut, so production stays silent except for config issues (P2).

import type { Database } from "bun:sqlite";
import type { SymbolConfig } from "../engine/types.ts";
import { TRADED_EXCHANGES } from "../market/segment.ts";
import type { McxMaster } from "../market/mcx/master.ts";
import { mcxReviewFindings, mcxWatchedUnderlyings } from "../market/mcx/reviewWatch.ts";
import { getLogger } from "../observability/logger.ts";
import { auditRepo, symbolsRepo } from "../store/repositories.ts";
import { addDays, istDate } from "../util/calendar.ts";
import { mcxCalendar, mcxDevolvementFromMaster, type McxCalendar, type McxCoverageWarning, type McxDevolvementData } from "../util/mcxCalendar.ts";
import type { SupervisorAlert } from "./supervisor.ts";

/** Days before the MCX calendar's last covered day that P2 mcx_calendar_coverage_low starts. */
export const MCX_COVERAGE_WARN_DAYS = 15;

/** Gate 1: MCX is traded only when the instrument resolver loads it (src/market/segment.ts). */
export function mcxGateOpen(): boolean {
  return (TRADED_EXCHANGES as readonly string[]).includes("MCX");
}

export interface McxChecksDeps {
  db: Database;
  now: () => Date;
  /** MCX trading is enabled. Default: gate 1 (mcxGateOpen). */
  enabled?: () => boolean;
  /** The parsed MCX master (M3b provides it). Default: none loaded. */
  master?: () => McxMaster | null;
  /** Default: the process MCX calendar (built-in data + MCX_* env). */
  calendar?: () => McxCalendar;
  /** The latest master derivation of devolvement days. Default: the process calendar's. */
  devolvement?: () => McxDevolvementData | null;
  /** The symbol configs. Default: the enabled ones in the store. */
  symbols?: () => readonly SymbolConfig[];
  /** Alert sink. Default: an `alert:<level>:<code>` audit row (the R4 audit tail pages it) + a log line. */
  alert?: (a: SupervisorAlert) => void;
  /** Minimum time between runs on the same IST day. Default 5 min. */
  everyMs?: number;
}

export class McxDailyChecks {
  private lastDate: string | null = null;
  private lastRunMs = -Infinity;
  private readonly everyMs: number;
  private readonly alertSink: (a: SupervisorAlert) => void;

  constructor(private readonly deps: McxChecksDeps) {
    this.everyMs = deps.everyMs ?? 5 * 60_000;
    this.alertSink = deps.alert ?? defaultAlert(deps.db);
  }

  /**
   * One pass (throttled). NEVER throws: a failing check (or a failure before the checks, e.g. the
   * calendar cannot be built) pages P2 mcx_checks_error once a day per step, and the other checks
   * still run.
   */
  tick(): void {
    let date: string | null = null;
    try {
      const now = this.deps.now();
      date = istDate(now);
      if (date === this.lastDate && now.getTime() - this.lastRunMs < this.everyMs) return;
      this.lastDate = date;
      this.lastRunMs = now.getTime();
      const d = date;
      const enabled = (this.deps.enabled ?? mcxGateOpen)();
      const cal = (this.deps.calendar ?? mcxCalendar)();
      for (const [step, run] of [
        ["config_issues", () => this.configIssues(d, cal, enabled)],
        ["devolvement", () => this.devolvement(d, enabled)],
        ["review", () => this.review(d, cal, enabled)],
        ["coverage", () => this.coverage(d, cal, enabled)],
      ] as const) {
        try {
          run();
        } catch (e) {
          this.checkFailed(step, d, e);
        }
      }
    } catch (e) {
      this.checkFailed("setup", date ?? "unknown", e);
    }
  }

  private checkFailed(step: string, date: string, e: unknown): void {
    try {
      this.alertOnce(`mcx_checks_error:${step}:${date}`, "P2", "mcx_checks_error", { step, date, message: errMsg(e) });
    } catch {
      getLogger().error("mcx_checks_error", { step, date, message: errMsg(e) }); // the DB itself failed: the log line stands
    }
  }

  private configIssues(date: string, cal: McxCalendar, enabled: boolean): void {
    const all = [...cal.configIssues];
    if (all.length === 0) return;
    const fix = "correct MCX_HOLIDAYS / MCX_CLOSE_SWITCHES / MCX_DEVOLVEMENT_DAYS / MCX_CALENDAR_COMPLETE_UNTIL in .env and restart; tell Prince";
    // An entry applied with a warning is a deliberate override (mcxCalendar(): "…; applied, check it").
    const applied = all.filter((i) => /applied, check it/.test(i));
    const ignored = all.filter((i) => !/applied, check it/.test(i));
    const p2 = enabled ? applied : all;
    if (enabled && ignored.length > 0) {
      this.alertOnce(`mcx_calendar_config_ignored:${date}`, "P1", "mcx_calendar_config_ignored", {
        date,
        issues: ignored,
        why: `${ignored.length} MCX calendar setting(s) IGNORED, so MCX trades on the built-in calendar there: ${ignored[0]}`.slice(0, 160),
        fix,
      });
    }
    if (p2.length > 0) {
      this.alertOnce(`mcx_calendar_config_issue:${date}`, "P2", "mcx_calendar_config_issue", {
        date,
        issues: p2,
        why: `${p2.length} MCX calendar setting(s) to check${enabled ? " (applied)" : " (MCX is off)"}: ${p2[0]}`.slice(0, 160),
        fix,
      });
    }
  }

  private devolvement(date: string, enabled: boolean): void {
    if (!enabled) return;
    const d = (this.deps.devolvement ?? mcxDevolvementFromMaster)();
    if (!d || d.missing.length === 0) return;
    this.alertOnce(`mcx_devolvement_expected_missing:${date}`, "P1", "mcx_devolvement_expected_missing", {
      date,
      underlyings: [...d.missing],
      masterDate: d.knownFrom,
      why: `the scrip master has no MCX option rows for ${d.missing.join(", ")}: every MCX day is assumed a devolvement day (square-off 30 min early)`.slice(0, 160),
      fix: "if a series was discontinued, pass an explicit expected set to devolvementFromMaster without it; else re-run the scrip refresh; tell Prince",
    });
  }

  private review(date: string, cal: McxCalendar, enabled: boolean): void {
    if (!enabled) return;
    const watched = mcxWatchedUnderlyings((this.deps.symbols ?? (() => symbolsRepo.listEnabled(this.deps.db)))());
    if (watched.length === 0) return;
    const master = this.deps.master?.() ?? null;
    if (!master) {
      const names = watched.map((w) => w.underlying).join(", ");
      this.alertOnce(`mcx_review_check_failed:master:${date}`, "P2", "mcx_review_check_failed", {
        date,
        underlyings: watched.map((w) => w.underlying),
        why: `no MCX master is loaded, so the review dates of ${names} cannot be checked`.slice(0, 160),
        fix: "check the scrip refresh; tell Prince",
      });
      return;
    }
    const { findings, errors } = mcxReviewFindings({ watched, master, today: date, calendar: cal });
    for (const f of findings) {
      const { kind: _k, level: _l, ...p } = f;
      const payload = { symbol: f.underlying, ...p };
      if (f.kind === "mcx_review_expired") this.alertOnce(`mcx_review_expired:${f.underlying}:${date}`, "P1", "mcx_review_expired", payload);
      else this.alertOnce(`mcx_review_expiring:${f.underlying}:${date}`, "P2", "mcx_review_expiring", payload);
    }
    for (const e of errors) {
      this.alertOnce(`mcx_review_check_failed:${e.underlying}:${date}`, "P2", "mcx_review_check_failed", {
        symbol: e.underlying,
        underlying: e.underlying,
        date,
        why: `the review date of ${e.underlying} could not be checked: ${e.message}`.slice(0, 160),
        fix: "check the MCX master and calendar; tell Prince",
      });
    }
  }

  private coverage(date: string, cal: McxCalendar, enabled: boolean): void {
    const w = cal.coverageWarning(date, MCX_COVERAGE_WARN_DAYS, enabled ? [] : ["devolvement_days"]);
    if (!w) return;
    const n = w.daysLeft;
    const when = n > 1 ? `ends in ${n} days` : n === 1 ? "ends tomorrow" : n === 0 ? "ends today" : "ended";
    this.alertOnce(`mcx_calendar_coverage_low:${date}`, "P2", "mcx_calendar_coverage_low", {
      date,
      completeUntil: w.completeUntil,
      daysLeft: n,
      limitedBy: w.limitedBy,
      mcxEnabled: enabled,
      why: `MCX calendar coverage ${when} (last covered day ${w.completeUntil}: ${COVERAGE_WHAT[w.limitedBy]}); MCX takes no new entries after it`.slice(0, 160),
      fix: coverageFix(w, cal),
    });
  }

  private alertOnce(key: string, level: SupervisorAlert["level"], code: string, payload: Record<string, unknown>): void {
    const seen = this.deps.db.query<{ id: number }, [string]>("SELECT id FROM audit_log WHERE reason = ? LIMIT 1").get(`seen:${key}`);
    if (seen) return;
    auditRepo.append(this.deps.db, "decision", JSON.stringify(payload), "SEEN", `seen:${key}`);
    try {
      this.alertSink({ level, code, payload });
    } catch {
      /* an alert sink must not stop the checks */
    }
  }
}

function defaultAlert(db: Database): (a: SupervisorAlert) => void {
  return (a) => {
    getLogger().warn("mcx_check_alert", { level: a.level, code: a.code, ...a.payload });
    auditRepo.append(db, "error", JSON.stringify(a.payload), a.level, `alert:${a.level}:${a.code}`);
  };
}

const COVERAGE_WHAT: Readonly<Record<McxCoverageWarning["limitedBy"], string>> = {
  holidays: "the holiday list",
  close_switches: "the verified closing times",
  devolvement_days: "the option-expiry days",
};

function coverageFix(w: McxCoverageWarning, cal: McxCalendar): string {
  if (w.limitedBy === "holidays") {
    const y = Number(w.completeUntil.slice(0, 4)) + 1;
    return `add MCX's ${y} trading-holiday circular to MCX_HOLIDAYS (DATE closed, DATE:E evening only, DATE:M morning only) and set MCX_CALENDAR_COMPLETE_UNTIL=${y}-12-31 in .env, restart (see docs/research/2026-12-03-mcx/04-calendar-2027.md); tell Prince`;
  }
  if (w.limitedBy === "close_switches") {
    const next = cal.closeRegime(addDays(w.completeUntil, 1));
    const entry = next ? `MCX_CLOSE_SWITCHES=${next.from}=${next.close} (or the date and time MCX's circular gives)` : "MCX_CLOSE_SWITCHES=DATE=HH:MM from MCX's circular";
    return `confirm MCX's trading-hours circular, then set ${entry} in .env and restart; tell Prince`;
  }
  return "the MCX option-expiry days come from Angel's scrip master: check the daily scrip refresh ran with MCX (setMcxDevolvementFromMaster); tell Prince";
}

function errMsg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 300);
}
