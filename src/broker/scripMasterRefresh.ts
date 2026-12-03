// Wave 2 R3a — the daily scrip-master refresh (audit 05 R19, §4.4).
//
// The resolver used to be built once at boot (the live copy was 14 days old). Now:
//   • once per IST trading day at/after SCRIP_REFRESH_AT (default 08:30, before the open), and at
//     boot (the first tick) when the on-disk cache is from an earlier IST day;
//   • a cache already downloaded today at/after the refresh time (a mid-morning restart) counts as
//     today's run;
//   • the download is bounded (timeoutMs) and validated BEFORE anything changes: it must be a JSON
//     array, contain at least one equity row of the configured exchanges, and be at least
//     `minFractionOfPrevious` of the previous master's row count (a truncated file is refused);
//   • on success: the cache is written atomically (temp file + rename) and the resolver is swapped
//     with ONE reference assignment (DeferredResolver.set) — a lookup already holding the old
//     resolver finishes on it; nothing is ever half-built;
//   • on failure: the old master stays in memory and on disk, P1 scrip_master_refresh_failed (once a
//     day), retried every retryEveryMs until the day's run succeeds. The resolver is never emptied.
//   • open positions keep their stored contract snapshots (F1): follow-up orders are placed by the
//     position's key and fall back to the stored tradingsymbol / tick when the new master lacks it.
//
// MCX M3b — when MCX is enabled (`exchanges` includes "MCX"; production's TRADED_EXCHANGES does not
// until M7), and ONLY then:
//   • the download must carry MCX FUTCOM rows, at least minMcxFraction of the previous master's, and
//     every enabled MCX symbol the master in use resolves today must still resolve (else refused);
//   • a commodity the spec cross-check poisons (e.g. a changed lotsize) does not refuse the master
//     unless an enabled symbol needs it: it raises P1 mcx_master_invalid (once a day);
//   • the daily window ends before the earliest enabled open (MCX 09:00, else the configured end);
//   • the daily run happens on union trading days (NSE ∪ MCX: an MCX evening-only day too).
// Every successful refresh, MCX enabled or not, hands the rows to `mcxDevolvement` (index.ts: M2's
// devolvement days from the master; it only feeds the MCX calendar).

import { statSync } from "node:fs";
import { buildResolver, type Exchange, type InstrumentResolver, type ScripMasterRow } from "./instruments.ts";
import { DEFAULT_DOWNLOAD_TIMEOUT_MS, SCRIP_MASTER_URL, writeCacheAtomic } from "./instrumentMaster.ts";
import { countMcxFutcom, mcxMasterIssue, mcxResolverCalendar, type RequiredMcxFuture } from "./mcxInstruments.ts";
import { istDate, istMinutes as istMinute, nseCalendar, parseHhmm } from "../util/calendar.ts";
import { MCX_OPEN, mcxCalendar, type McxCalendar } from "../util/mcxCalendar.ts";
import { getLogger } from "../observability/logger.ts";

export interface ScripRefreshDeps {
  url?: string;
  cachePath: string;
  /**
   * The exchanges the new resolver loads. MCX M7 — may be a getter, read at every refresh (index.ts:
   * tradedExchanges(the stored mcxEnabled)), so switching MCX on takes effect at the next refresh.
   */
  exchanges?: readonly Exchange[] | (() => readonly Exchange[]);
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Swap the new resolver in (bootstrap: DeferredResolver.set) and see the rows (T0b futures rows). */
  apply: (resolver: InstrumentResolver, rows: readonly ScripMasterRow[]) => void;
  alert?: (kind: string, payload: Record<string, unknown>) => void;
  now?: () => Date;
  /** SCRIP_REFRESH_AT, IST "HH:MM". Default 08:30. */
  refreshAt?: string;
  isTradingDay?: (isoDate: string) => boolean;
  /** Refuse a download smaller than this fraction of the previous master. Default 0.5. */
  minFractionOfPrevious?: number;
  /** After a failed daily run, retry at most this often. Default 5 min. */
  retryEveryMs?: number;
  /**
   * R3a review — the daily run and its retries happen only before this IST time (default 09:15, the
   * open): parsing the real master blocks the event loop for ~190 ms. The boot catch-up is exempt.
   */
  noRefreshAfter?: string;
  /** R3a review — refuse a download with fewer than this fraction of the previous EQUITY rows. Default 0.9. */
  minEquityFraction?: number;
  /** R3a review — the master in use: every required symbol it resolves must still resolve. */
  current?: InstrumentResolver;
  /** R3a review — the enabled symbols ∪ the open-position (equity) symbols. */
  requiredSymbols?: () => readonly string[];
  /**
   * F4 review low 1 — the enabled FUT symbols: each underlying the master IN USE resolves (with its
   * roll days, today) must still resolve in the new one.
   */
  requiredFutures?: () => readonly { symbol: string; underlying: string; rollDays: number }[];
  /** F4 review low 1 — refuse fewer than this fraction of the previous FUTIDX rows (NFO held). Default 0.9. */
  minFuturesFraction?: number;
  /**
   * MCX M3b — the enabled MCX symbols (enabledMcxFutures): each the master IN USE resolves today must
   * still resolve in the new one. Read only when MCX is enabled.
   */
  requiredMcxFutures?: () => readonly RequiredMcxFuture[];
  /** MCX M3b — refuse fewer than this fraction of the previous MCX FUTCOM rows (MCX enabled). Default 0.9. */
  minMcxFraction?: number;
  /** MCX M3b — the MCX calendar (union days, the MCX open, resolution). Default: M2's mcxCalendar(). */
  mcxCalendar?: () => McxCalendar;
  /**
   * MCX M3b — after every successful refresh (MCX enabled or not): the new rows and today's IST date.
   * index.ts passes refreshMcxDevolvement (M2's devolvement days from the master). Must not throw;
   * a throw is logged and never fails the refresh.
   */
  mcxDevolvement?: (rows: readonly ScripMasterRow[], asOf: string) => void;
}

export interface ScripRefreshStatus {
  /** IST date of the master in use (cache mtime at boot, else the last refresh). */
  cacheDate: string | null;
  lastRefreshAt: string | null;
  lastError: string | null;
  rows: number | null;
}

export class ScripMasterRefresher {
  private readonly now: () => Date;
  private readonly refreshAt: number;
  private readonly isTradingDay: (isoDate: string) => boolean;
  private readonly minFraction: number;
  private readonly retryEveryMs: number;
  private cacheDay: string | null = null;
  private cacheMinute = 0;
  private booted = false;
  private inflight: Promise<"refreshed" | "failed"> | null = null;
  private lastAttemptAt = 0;
  private lastRefreshAt: string | null = null;
  private lastError: string | null = null;
  private rows: number | null = null;
  private equityRows: number | null = null;
  /** F4 — the previous master's NFO FUTIDX row count (the futures plausibility baseline). */
  private futRows: number | null = null;
  /** MCX M3b — the previous master's MCX FUTCOM row count (MCX enabled). */
  private mcxRows: number | null = null;
  private mcxAlertedDay: string | null = null;
  private readonly noRefreshAfter: number;
  private readonly minEquityFraction: number;
  private alertedDay: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: ScripRefreshDeps) {
    this.now = deps.now ?? (() => new Date());
    this.refreshAt = parseHhmm(deps.refreshAt ?? "08:30");
    this.isTradingDay = deps.isTradingDay ?? ((d) => nseCalendar().isTradingDay(d));
    this.minFraction = Math.min(1, Math.max(0, deps.minFractionOfPrevious ?? 0.5));
    this.retryEveryMs = Math.max(1_000, deps.retryEveryMs ?? 5 * 60_000);
    this.noRefreshAfter = parseHhmm(deps.noRefreshAfter ?? "09:15");
    this.minEquityFraction = Math.min(1, Math.max(0, deps.minEquityFraction ?? 0.9));
    try {
      const m = new Date(statSync(deps.cachePath).mtimeMs);
      this.cacheDay = istDate(m);
      this.cacheMinute = istMinute(m);
    } catch {
      this.cacheDay = null;
    }
  }

  /** F4 — the boot master's FUTIDX row count (the futures baseline). */
  noteFutures(n: number): void {
    if (Number.isFinite(n) && n > 0) this.futRows = n;
  }

  /** MCX M3b — the boot master's MCX FUTCOM row count (the MCX baseline; used when MCX is enabled). */
  noteMcxFutures(n: number): void {
    if (Number.isFinite(n) && n > 0) this.mcxRows = n;
  }

  /**
   * MCX M3b review (a) — the boot already paged mcx_master_invalid on IST `date`: the refresher's page
   * for that day is spent (a boot + its catch-up refresh page once).
   */
  noteMcxMasterAlerted(date: string | null): void {
    if (date) this.mcxAlertedDay = date;
  }

  /** MCX M3b — is MCX enabled for this refresher (its exchanges include it)? */
  private get mcxOn(): boolean {
    return this.exchanges().includes("MCX");
  }

  /** The exchanges now (MCX M7: a getter is re-read; default NSE). */
  private exchanges(): readonly Exchange[] {
    const e = this.deps.exchanges;
    return (typeof e === "function" ? e() : e) ?? ["NSE"];
  }

  private mcxCal(): McxCalendar {
    return (this.deps.mcxCalendar ?? mcxCalendar)();
  }

  /**
   * The days the daily run happens: NSE's; with MCX enabled, NSE ∪ MCX. Review (c): an MCX calendar
   * that throws is logged and counts as "MCX closed" — never a throw out of tick() (a timer callback).
   */
  private isRefreshDay(date: string): boolean {
    if (this.isTradingDay(date)) return true;
    if (!this.mcxOn) return false;
    try {
      return this.mcxCal().isTradingDay(date) === true;
    } catch (e) {
      getLogger().error("scrip_refresh_mcx_calendar_failed", { date, message: e instanceof Error ? e.message : String(e) });
      return false;
    }
  }

  /**
   * The daily window's end (IST minute): the configured end; with MCX enabled, no later than its open.
   * Review (c): an MCX calendar that throws → no later than MCX's earliest open (09:00), the safe side.
   */
  private windowEnd(date: string): number {
    if (!this.mcxOn) return this.noRefreshAfter;
    let open: string | null;
    try {
      open = this.mcxCal().openOf(date);
    } catch (e) {
      getLogger().error("scrip_refresh_mcx_calendar_failed", { date, message: e instanceof Error ? e.message : String(e) });
      open = MCX_OPEN;
    }
    return open === null ? this.noRefreshAfter : Math.min(this.noRefreshAfter, parseHhmm(open));
  }

  /** The row count of the master loaded at boot (the plausibility baseline). */
  noteRows(n: number): void {
    if (Number.isFinite(n) && n > 0) this.rows = n;
  }

  /** R3a review — the boot master's rows: the total and the equity-row baselines. */
  noteMaster(rows: readonly ScripMasterRow[]): void {
    this.noteCounts(rows.length, countEquity(rows, this.exchanges()));
  }

  /** The same baselines from counts (the boot path does not keep the 38 MB array around). */
  noteCounts(total: number, equity: number): void {
    this.noteRows(total);
    if (Number.isFinite(equity) && equity > 0) this.equityRows = equity;
  }

  /** One scheduler step: the boot catch-up (first tick), then the daily run. */
  async tick(): Promise<void> {
    if (this.inflight) return;
    const now = this.now();
    const today = istDate(now);
    if (!this.booted) {
      this.booted = true;
      if (this.cacheDay === null || this.cacheDay < today) {
        this.lastAttemptAt = now.getTime();
        await this.refresh("boot_stale_cache");
        return;
      }
    }
    const minute = istMinute(now);
    this.checkWindow(today);
    if (minute < this.refreshAt || !this.isRefreshDay(today) || minute >= this.windowEnd(today)) return;
    const doneToday = this.cacheDay === today && this.cacheMinute >= this.refreshAt;
    if (doneToday) return;
    if (this.lastAttemptAt !== 0 && now.getTime() - this.lastAttemptAt < this.retryEveryMs && this.lastError !== null) return;
    this.lastAttemptAt = now.getTime();
    await this.refresh("daily");
  }

  /** MCX M7 — the IST day scrip_refresh_window_empty was paged (once a day). */
  private emptyWindowDay: string | null = null;

  /**
   * MCX M7 (the M3b carry-over) — with MCX on, the daily window ends at the MCX open (09:00): a
   * SCRIP_REFRESH_AT at or after it leaves no window, so only the boot catch-up would ever refresh. P1 once
   * a day on a refresh day, naming the fix. MCX off: the window is NSE's, as before (never paged).
   */
  private checkWindow(today: string): void {
    if (!this.mcxOn || this.emptyWindowDay === today || !this.isRefreshDay(today)) return;
    const end = this.windowEnd(today);
    if (this.refreshAt < end) return;
    this.emptyWindowDay = today;
    this.deps.alert?.("scrip_refresh_window_empty", {
      date: today,
      refreshAt: hhmmOf(this.refreshAt),
      windowEnd: hhmmOf(end),
      fix: `set SCRIP_REFRESH_AT before ${hhmmOf(end)} (the MCX open; default 08:30) and restart: today's scrip master is NOT refreshed (only a restart's catch-up refreshes it)`,
    });
  }

  /** Download, validate, write atomically, swap. Single-flight. Never throws. */
  refresh(reason: string): Promise<"refreshed" | "failed"> {
    if (this.inflight) return this.inflight;
    const p = this.doRefresh(reason).finally(() => {
      if (this.inflight === p) this.inflight = null;
    });
    this.inflight = p;
    return p;
  }

  start(intervalMs = 60_000): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), intervalMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status(): ScripRefreshStatus {
    return { cacheDate: this.cacheDay, lastRefreshAt: this.lastRefreshAt, lastError: this.lastError, rows: this.rows };
  }

  // ── internals ───────────────────────────────────────────────────────────────

  /**
   * MCX M3b — after a swap: the devolvement hook (always), and with MCX enabled the P1 for commodities
   * the spec cross-check poisoned (once a day). Never throws.
   */
  private afterApply(resolver: InstrumentResolver, rows: readonly ScripMasterRow[]): void {
    const log = getLogger();
    const today = istDate(this.now());
    try {
      this.deps.mcxDevolvement?.(rows, today);
    } catch (e) {
      log.error("mcx_devolvement_refresh_failed", { message: e instanceof Error ? e.message : String(e) });
    }
    if (!this.mcxOn) return;
    try {
      const issue = mcxMasterIssue(resolver.mcxMaster?.() ?? null);
      if (issue === null || this.mcxAlertedDay === today) return;
      this.mcxAlertedDay = today;
      log.error("mcx_master_invalid", { underlyings: issue.underlyings, problems: issue.problems.length });
      this.deps.alert?.("mcx_master_invalid", { underlyings: issue.underlyings, problems: issue.problems });
    } catch {
      /* never break the refresh */
    }
  }

  private async doRefresh(reason: string): Promise<"refreshed" | "failed"> {
    const log = getLogger();
    const url = this.deps.url ?? SCRIP_MASTER_URL;
    const exchanges = this.exchanges();
    const t0 = performance.now();
    let text: string;
    let rows: ScripMasterRow[];
    let resolver: InstrumentResolver;
    try {
      const doFetch = this.deps.fetchImpl ?? fetch;
      const res = await doFetch(url, { signal: AbortSignal.timeout(this.deps.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      text = await res.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("the download is not JSON");
      }
      if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("the download is empty");
      rows = parsed as ScripMasterRow[];
      const equity = countEquity(rows, exchanges);
      if (equity === 0) throw new Error(`no equity rows for ${exchanges.join(",")}`);
      if (this.rows !== null && rows.length < this.rows * this.minFraction) {
        throw new Error(`implausibly small: ${rows.length} rows vs ${this.rows} before`);
      }
      if (this.equityRows !== null && equity < this.equityRows * this.minEquityFraction) {
        throw new Error(`too few equity rows: ${equity} vs ${this.equityRows} before`);
      }
      resolver = buildResolver(rows, exchanges);
      // Every required symbol the master IN USE resolves must still resolve (a symbol it never had —
      // a typo, a new listing not in yesterday's file — is not a regression).
      const missing: string[] = [];
      for (const sym of this.deps.requiredSymbols?.() ?? []) {
        let had = true;
        try {
          this.deps.current?.resolve(sym);
        } catch {
          had = false;
        }
        if (!had || !this.deps.current) continue;
        try {
          resolver.resolve(sym);
        } catch {
          missing.push(sym);
        }
      }
      if (missing.length > 0) throw new Error(`required symbols missing from the new master: ${missing.join(",")}`);
      // F4 review low 1 — the NFO index futures, when the resolver holds them: some FUTIDX rows, no
      // fewer than minFuturesFraction of the previous master's, and every enabled FUT underlying the
      // master in use resolves today still resolves.
      if (exchanges.includes("NFO")) {
        const fut = countFutIdx(rows);
        if (fut === 0) throw new Error("no NFO FUTIDX rows in the new master");
        const minFut = Math.min(1, Math.max(0, this.deps.minFuturesFraction ?? 0.9));
        if (this.futRows !== null && fut < this.futRows * minFut) throw new Error(`too few NFO FUTIDX rows: ${fut} vs ${this.futRows} before`);
        const today = istDate(this.now());
        const lostFut: string[] = [];
        for (const f of this.deps.requiredFutures?.() ?? []) {
          const opts = { isTradingDay: this.isTradingDay };
          try {
            this.deps.current?.resolveFuture?.(f.underlying, today, f.rollDays, opts);
          } catch {
            continue; // the master in use cannot resolve it either: not a regression
          }
          if (!this.deps.current?.resolveFuture) continue;
          try {
            resolver.resolveFuture!(f.underlying, today, f.rollDays, opts);
          } catch {
            lostFut.push(`${f.symbol} (${f.underlying})`);
          }
        }
        if (lostFut.length > 0) throw new Error(`enabled futures no longer resolve in the new master: ${lostFut.join(",")}`);
      }
      // MCX M3b — MCX commodity futures, only when MCX is enabled: some FUTCOM rows, no fewer than
      // minMcxFraction of the previous master's, and every enabled MCX symbol the master in use
      // resolves today still resolves (a commodity the spec cross-check poisons included).
      if (this.mcxOn) {
        const n = countMcxFutcom(rows);
        if (n === 0) throw new Error("no MCX FUTCOM rows in the new master");
        const minMcx = Math.min(1, Math.max(0, this.deps.minMcxFraction ?? 0.9));
        if (this.mcxRows !== null && n < this.mcxRows * minMcx) throw new Error(`too few MCX FUTCOM rows: ${n} vs ${this.mcxRows} before`);
        const today = istDate(this.now());
        const required = this.deps.requiredMcxFutures?.() ?? [];
        // Read only when needed; a calendar that throws here refuses the refresh (P1), never guesses.
        const calendar = required.length > 0 ? mcxResolverCalendar(this.mcxCal()) : null;
        const lostMcx: string[] = [];
        for (const f of required) {
          const rule = { ...f.rule, calendar: calendar! };
          if (!this.deps.current?.resolveMcxFuture) continue;
          try {
            this.deps.current.resolveMcxFuture(f.underlying, today, rule);
          } catch {
            continue; // the master in use cannot resolve it either: not a regression
          }
          try {
            resolver.resolveMcxFuture!(f.underlying, today, rule);
          } catch {
            lostMcx.push(`${f.symbol} (${f.underlying})`);
          }
        }
        if (lostMcx.length > 0) throw new Error(`enabled MCX futures no longer resolve in the new master: ${lostMcx.join(",")}`);
      }
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      this.lastError = why;
      log.error("scrip_master_refresh_failed", { reason, why });
      const today = istDate(this.now());
      if (this.alertedDay !== today) {
        this.alertedDay = today;
        try {
          this.deps.alert?.("scrip_master_refresh_failed", { reason, why, cacheDate: this.cacheDay });
        } catch {
          /* never break the refresh */
        }
      }
      return "failed";
    }
    // Validated: persist (atomic), then swap in memory. A failed write keeps the swap (the master in
    // memory is good) but reports it — the next boot falls back to the previous file.
    try {
      writeCacheAtomic(this.deps.cachePath, text);
    } catch (e) {
      log.error("scrip_master_cache_write_failed", { message: e instanceof Error ? e.message : String(e) });
    }
    this.deps.apply(resolver, rows);
    this.afterApply(resolver, rows);
    const now = this.now();
    this.cacheDay = istDate(now);
    this.cacheMinute = istMinute(now);
    this.rows = rows.length;
    this.equityRows = countEquity(rows, exchanges);
    if (exchanges.includes("NFO")) this.futRows = countFutIdx(rows);
    if (this.mcxOn) this.mcxRows = countMcxFutcom(rows);
    this.lastRefreshAt = now.toISOString();
    this.lastError = null;
    log.info("scrip_master_refreshed", { reason, rows: rows.length, ms: Math.round(performance.now() - t0) });
    return "refreshed";
  }
}

/** F4 — the NFO index-future (FUTIDX) rows of a master. */
export function countFutIdx(rows: readonly ScripMasterRow[]): number {
  let n = 0;
  for (const r of rows) if (r && r.exch_seg === "NFO" && r.instrumenttype === "FUTIDX") n += 1;
  return n;
}

export function countEquity(rows: readonly ScripMasterRow[], exchanges: readonly Exchange[]): number {
  const allowed = new Set<string>(exchanges);
  let n = 0;
  for (const r of rows) if (r && allowed.has(r.exch_seg) && typeof r.symbol === "string" && r.symbol.endsWith("-EQ")) n += 1;
  return n;
}

/** IST minutes → "HH:MM". */
function hhmmOf(min: number): string {
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}
