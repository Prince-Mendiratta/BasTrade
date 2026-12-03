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
//     warning): P1 while MCX is enabled, P2 while it is not (fix it before enabling).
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
import { istDate } from "../util/calendar.ts";
import { mcxCalendar, mcxDevolvementFromMaster, type McxCalendar, type McxDevolvementData } from "../util/mcxCalendar.ts";
import type { SupervisorAlert } from "./supervisor.ts";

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

  /** One pass (throttled). Never throws for one check: a failing check pages mcx_checks_error and the others still run. */
  tick(): void {
    const now = this.deps.now();
    const date = istDate(now);
    if (date === this.lastDate && now.getTime() - this.lastRunMs < this.everyMs) return;
    this.lastDate = date;
    this.lastRunMs = now.getTime();
    const enabled = (this.deps.enabled ?? mcxGateOpen)();
    const cal = (this.deps.calendar ?? mcxCalendar)();
    for (const [step, run] of [
      ["config_issues", () => this.configIssues(date, cal, enabled)],
      ["devolvement", () => this.devolvement(date, enabled)],
      ["review", () => this.review(date, cal, enabled)],
    ] as const) {
      try {
        run();
      } catch (e) {
        this.alertOnce(`mcx_checks_error:${step}:${date}`, "P2", "mcx_checks_error", { step, date, message: errMsg(e) });
      }
    }
  }

  private configIssues(date: string, cal: McxCalendar, enabled: boolean): void {
    const issues = [...cal.configIssues];
    if (issues.length === 0) return;
    this.alertOnce(`mcx_calendar_config_issue:${date}`, enabled ? "P1" : "P2", "mcx_calendar_config_issue", {
      date,
      issues,
      why: `${issues.length} MCX calendar setting(s) ignored or applied with a warning: ${issues[0]}`.slice(0, 160),
      fix: "correct MCX_HOLIDAYS / MCX_CLOSE_SWITCHES / MCX_DEVOLVEMENT_DAYS / MCX_CALENDAR_COMPLETE_UNTIL in .env and restart; tell Prince",
    });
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

function errMsg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 300);
}
