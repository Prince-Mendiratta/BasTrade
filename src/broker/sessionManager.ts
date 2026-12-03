// Wave 2 R3a — SessionManager (audit 05 R09, §4.4). The one owner of the Angel session.
//
//   • Validity: a session counts only if it was minted on today's IST date (a row from an earlier
//     day carries a dead JWT). `jwt()` — what the REST client sends — is "" otherwise.
//   • Re-mint: an authed call that fails with a session error (authErrors.ts) reports it here. ONE
//     login runs at a time (single-flight); a caller whose call carried an older JWT than the
//     current one is told "fresh" at once. Never a loop:
//       – the FRESH token rejected within `cooldownMs` of its mint → no immediate login: P1
//         session_rejected_after_mint, then a retry after backoff (tick);
//       – at most `maxPerDay` re-mints per IST day → P1 session_remint_exhausted, then manual only;
//       – a failed login → P1 session_mint_failed, jittered exponential backoff (tick retries).
//     A re-mint needs a session minted TODAY (by the trader or the auto-mint): with AUTO_MINT off it
//     never creates the day's first session.
//   • Auto-mint (AUTO_MINT_SESSION, default OFF — Prince's decision): on trading days from
//     AUTO_MINT_AT (08:45 IST) until the close, mint if there is no session today; it catches up
//     after a late boot and retries with backoff. It becomes MANDATORY once any symbol carries a
//     position overnight (the 09:15 re-arm needs a session before the open).
//   • P1 no_session once a day at 09:10 IST on a trading day without a session.
//   • MCX M7 — the UNION day (`extraSession`: MCX's session while MCX is supervised): an NSE day runs to
//     the later close (an MCX evening session lost at 20:00 is auto-minted again); an MCX-only day (an NSE
//     holiday with an MCX evening session) auto-mints at the MCX open − 15 min and pages no_session at the
//     MCX open + 10 min (09:10's analogue). No extra session = exactly the NSE day.
//   • Hot-swap: every new session goes to `onSession` (bootstrap: the FeedManager re-auths the LTP
//     feed and the order-update socket; in-flight REST calls keep the JWT they were sent with).
//   • It NEVER confirms capital. The morning capital confirm stays a manual click (locked rule).

import type { Database } from "bun:sqlite";
import { angelSessionRepo, auditRepo, type AngelSession } from "../store/repositories.ts";
import { Backoff } from "../util/backoff.ts";
import { hhmmMinutes, isEarlierIstDay, istDate, istMinutes as istMinute, nseCalendar, parseHhmm } from "../util/calendar.ts";
import { getLogger } from "../observability/logger.ts";

export type MintReason = "manual" | "auto" | "remint";

/** MCX M7 — an extra (MCX) session's auto-mint is this long before its open (08:45 for NSE's 09:00 pre-open). */
const EXTRA_MINT_BEFORE_OPEN_MIN = 15;
/** …and its no-session page this long after its open (09:10 for MCX's 09:00). */
const EXTRA_ALERT_AFTER_OPEN_MIN = 10;

export interface SessionManagerDeps {
  db: Database;
  now?: () => Date;
  /** One SmartAPI login (a fresh TOTP each call). Production: generateSession(rest, …, totp()). */
  login: () => Promise<AngelSession>;
  /** A new session was persisted: hot-swap it into the feeds. A throw is logged, never fatal. */
  onSession?: (session: AngelSession, reason: MintReason) => void | Promise<void>;
  /** P1 sink (bootstrap: an `alert:P1:<kind>` audit row + log). */
  alert?: (kind: string, payload: Record<string, unknown>) => void;
  /** AUTO_MINT_SESSION / AUTO_MINT_AT. Default OFF. */
  autoMint?: { enabled: boolean; atIst?: string };
  /** Re-mint on a session error. Default enabled, 60 s cooldown, 3 per IST day. */
  remint?: { enabled?: boolean; cooldownMs?: number; maxPerDay?: number };
  /** Backoff between failed logins. Default 5 s → 5 min. */
  retry?: { baseMs?: number; capMs?: number; random?: () => number };
  /** IST date → exchange open. Default: the shared NSE calendar (R3b). */
  isTradingDay?: (isoDate: string) => boolean;
  /** P1 no_session at this IST time on a trading day. Default 09:10. */
  noSessionAlertAt?: string;
  /** No auto-mint (or no_session alert) at or after this IST time. Default 15:30. */
  dayEndAt?: string;
  /**
   * MCX M7 — another market's session on IST `date` that also needs today's Angel session (bootstrap: MCX's
   * first open / last close while MCX is supervised; null = none). A throw counts as none.
   */
  extraSession?: (isoDate: string) => { open: string; close: string } | null;
  /**
   * R3a review H2 — automatic login ATTEMPTS (auto-mint + re-mint, successful or not) per IST day.
   * Default 5. A manual Generate Session is not counted. Reaching it → P1, then manual only.
   */
  maxAttemptsPerDay?: number;
  /** R3a review H1 — P1 session_mint_stuck when one login stays in flight longer (ms). Default 30 s. */
  mintStuckMs?: number;
}

export interface SessionStatus {
  state: "valid" | "none" | "stale" | "minting";
  generatedAt: string | null;
  autoMint: boolean;
  remintsToday: number;
  authErrorsToday: number;
  lastError: string | null;
  /** R3a review H2 — automatic login attempts today, and whether bad credentials stopped them. */
  attemptsToday: number;
  manualOnly: boolean;
  /** ISO time before which no automatic login is attempted (backoff), or null. */
  nextAttemptAt: string | null;
}

export class SessionManager {
  private readonly now: () => Date;
  private readonly autoMintEnabled: boolean;
  private readonly autoMintAt: number;
  private readonly remintEnabled: boolean;
  private readonly cooldownMs: number;
  private readonly maxPerDay: number;
  private readonly isTradingDay: (isoDate: string) => boolean;
  private readonly noSessionAt: number;
  private readonly dayEnd: number;
  private readonly backoff: Backoff;

  private inflight: Promise<AngelSession> | null = null;
  private mintStartedAt = 0;
  private stuckAlerted = false;
  private lastMintAt: number | null = null;
  private nextAttemptAt = 0;
  /** A re-mint is owed (refused by the cooldown, or the login failed): tick() retries it. */
  private remintOwed = false;
  private day = "";
  private remintsToday = 0;
  private authErrorsToday = 0;
  private attemptsToday = 0;
  /** R3a review H2 — the credentials were rejected: no automatic login until a manual one succeeds. */
  private manualOnly = false;
  private readonly alertedToday = new Set<string>();
  private lastError: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(private readonly deps: SessionManagerDeps) {
    this.now = deps.now ?? (() => new Date());
    this.autoMintEnabled = deps.autoMint?.enabled === true;
    this.autoMintAt = parseHhmm(deps.autoMint?.atIst ?? "08:45");
    this.remintEnabled = deps.remint?.enabled !== false;
    this.cooldownMs = Math.max(0, deps.remint?.cooldownMs ?? 60_000);
    this.maxPerDay = Math.max(0, deps.remint?.maxPerDay ?? 3);
    this.isTradingDay = deps.isTradingDay ?? ((d) => nseCalendar().isTradingDay(d));
    this.noSessionAt = parseHhmm(deps.noSessionAlertAt ?? "09:10");
    this.dayEnd = parseHhmm(deps.dayEndAt ?? "15:30");
    this.backoff = new Backoff({
      baseMs: deps.retry?.baseMs ?? 5_000,
      capMs: deps.retry?.capMs ?? 300_000,
      ...(deps.retry?.random ? { random: deps.retry.random } : {}),
    });
  }

  /** Today's session, or null (none, or minted on an earlier IST day). */
  current(): AngelSession | null {
    const s = angelSessionRepo.get(this.deps.db);
    if (!s || isEarlierIstDay(s.generatedAt, this.now())) return null;
    return s;
  }

  isValidToday(): boolean {
    return this.current() !== null;
  }

  /**
   * Valid today AND not being replaced: no re-mint in flight and none owed (a failed / refused one).
   * The live-entry readiness requires it, so no new entry is sent with a token known to be dead.
   */
  isUsable(): boolean {
    return this.inflight === null && !this.remintOwed && this.isValidToday();
  }

  /**
   * R3a review M1 — resolves true as soon as the session is usable (waiting for an in-flight re-mint),
   * false after `timeoutMs` (wall clock). Never throws.
   */
  async waitUsable(timeoutMs: number): Promise<boolean> {
    const deadline = performance.now() + Math.max(0, timeoutMs);
    for (;;) {
      if (this.isUsable()) return true;
      const left = deadline - performance.now();
      if (left <= 0) return false;
      const wait = Bun.sleep(Math.min(left, 100));
      await (this.inflight ? Promise.race([this.inflight.then(() => {}, () => {}), wait]) : wait);
    }
  }

  /**
   * R3a review nit — why a session valid today is not usable: `session_reminting` while a re-mint is
   * in flight or owed AND will actually be attempted; `session_dead` when none will (re-mint
   * disabled, the daily caps reached, credentials rejected) — a manual Generate Session is needed.
   * null when usable (or when there is no session today at all — readiness reports that itself).
   */
  unusableReason(): "session_reminting" | "session_dead" | null {
    if (this.isUsable() || !this.isValidToday()) return null;
    if (this.inflight) return "session_reminting";
    const max = Math.max(0, this.deps.maxAttemptsPerDay ?? 5);
    const willRetry = this.remintEnabled && !this.manualOnly && this.remintsToday < this.maxPerDay && this.attemptsToday < max;
    return willRetry ? "session_reminting" : "session_dead";
  }

  /** The JWT to send: today's, else "" (an earlier day's token is dead — never sent). */
  jwt(): string {
    return this.current()?.jwtToken ?? "";
  }

  /** Log in, persist, hot-swap. Single-flight: a call while one runs joins it. */
  mint(reason: MintReason): Promise<AngelSession> {
    if (this.inflight) return this.inflight;
    this.mintStartedAt = this.now().getTime();
    this.stuckAlerted = false;
    const p = this.doMint(reason).finally(() => {
      if (this.inflight === p) this.inflight = null;
    });
    this.inflight = p;
    return p;
  }

  private async doMint(reason: MintReason): Promise<AngelSession> {
    const log = getLogger();
    this.rollDay();
    if (reason !== "manual") this.attemptsToday += 1;
    let raw: AngelSession;
    try {
      raw = await this.deps.login();
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      this.lastError = why;
      if (isCredentialError(e)) {
        // R3a review H2 — a changed MPIN / TOTP secret: retrying only hammers Angel from our
        // registered IP (and risks a client block). Manual only until a Generate Session succeeds.
        this.manualOnly = true;
        this.alertOnce("session_credentials_rejected", { reason, why });
      }
      if (reason !== "manual") {
        this.nextAttemptAt = this.now().getTime() + this.backoff.next();
        if (reason === "remint") this.remintOwed = true;
      }
      this.alert("session_mint_failed", { reason, why, nextAttemptAt: this.nextAttemptIso() });
      log.error("session_mint_failed", { reason, why });
      throw e;
    }
    const at = this.now();
    // Stamped with OUR clock: validity is judged against the same clock.
    const session: AngelSession = { jwtToken: raw.jwtToken, feedToken: raw.feedToken, generatedAt: at.toISOString() };
    angelSessionRepo.set(this.deps.db, session);
    this.lastMintAt = at.getTime();
    this.lastError = null;
    this.nextAttemptAt = 0;
    this.remintOwed = false;
    if (reason === "manual") this.manualOnly = false;
    this.backoff.reset();
    if (reason === "remint") this.remintsToday += 1;
    if (reason !== "manual") {
      try {
        auditRepo.append(this.deps.db, "decision", JSON.stringify({ reason }), "SESSION", `session_minted:${reason}`);
      } catch {
        /* the audit row is best-effort */
      }
    }
    log.info("session_minted", { reason });
    // R3a review H1 — the persisted row IS the mint. The socket hot-swap runs DETACHED: a handshake
    // that hangs must never keep the mint (and so every live entry) in flight.
    const swapFailed = (e: unknown): void =>
      log.error("session_swap_failed", { reason, message: e instanceof Error ? e.message : String(e) });
    try {
      const r = this.deps.onSession?.(session, reason);
      if (r && typeof (r as Promise<void>).then === "function") (r as Promise<void>).then(undefined, swapFailed);
    } catch (e) {
      swapFailed(e);
    }
    return session;
  }

  /**
   * An authed call failed with a session error. Resolves true once a session newer than the one the
   * call carried exists (so a retry-safe call may be re-sent), false when no re-mint happened.
   */
  async reportAuthError(info: { code: string; path: string; jwt: string }): Promise<boolean> {
    const log = getLogger();
    this.rollDay();
    this.authErrorsToday += 1;
    log.warn("session_auth_error", { code: info.code, path: info.path });
    const cur = this.current();
    // Already superseded: the call raced a re-mint that has since completed.
    if (cur && info.jwt !== "" && cur.jwtToken !== info.jwt) return true;
    if (this.inflight) return this.inflight.then(() => true, () => false);
    // From here the token is presumed dead: until a new session exists, the session is not usable
    // (live entries are held), whatever the reason no login happens now.
    if (!this.remintEnabled) {
      this.remintOwed = true;
      this.alertOnce("session_auth_error", { code: info.code, path: info.path, remint: "disabled" });
      return false;
    }
    if (!cur && !this.autoMintEnabled) {
      // Not logged in today, and the trader has not opted into automatic logins.
      this.alertOnce("session_auth_error", { code: info.code, path: info.path, remint: "no_session_today" });
      return false;
    }
    if (this.remintsToday >= this.maxPerDay) {
      this.remintOwed = true;
      this.alertOnce("session_remint_exhausted", { code: info.code, remintsToday: this.remintsToday });
      return false;
    }
    if (!this.canAutoAttempt()) {
      this.remintOwed = true;
      return false;
    }
    const nowMs = this.now().getTime();
    if (nowMs < this.nextAttemptAt) {
      this.remintOwed = true;
      return false;
    }
    if (cur && this.lastMintAt !== null && nowMs - this.lastMintAt < this.cooldownMs) {
      // The token we just minted is itself rejected: logging in again at once would loop.
      this.remintOwed = true;
      this.nextAttemptAt = Math.max(this.lastMintAt + this.cooldownMs, nowMs + this.backoff.next());
      this.alert("session_rejected_after_mint", { code: info.code, path: info.path, nextAttemptAt: this.nextAttemptIso() });
      return false;
    }
    try {
      await this.mint("remint");
      return true;
    } catch {
      return false;
    }
  }

  /** The scheduler step (auto-mint, owed re-mint, the 09:10 alarm). start() runs it on a timer. */
  async tick(): Promise<void> {
    if (this.inflight) {
      const stuckMs = this.deps.mintStuckMs ?? 30_000;
      const ms = this.now().getTime() - this.mintStartedAt;
      if (!this.stuckAlerted && ms > stuckMs) {
        this.stuckAlerted = true;
        this.alert("session_mint_stuck", { ms });
      }
      return;
    }
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.rollDay();
      const now = this.now();
      const nowMs = now.getTime();
      const minute = istMinute(now);
      const plan = this.dayPlan(istDate(now));
      const inDay = plan !== null && minute < plan.end;
      const valid = this.isValidToday();
      const due = nowMs >= this.nextAttemptAt;
      if (this.autoMintEnabled && inDay && minute >= plan.mintAt && !valid && due && this.canAutoAttempt()) {
        await this.mint("auto").catch(() => {});
      } else if (
        this.remintOwed && due && this.remintEnabled && this.remintsToday < this.maxPerDay && (valid || this.autoMintEnabled) && this.canAutoAttempt()
      ) {
        await this.mint("remint").catch(() => {});
      }
      if (inDay && minute >= plan.alertAt && !this.isValidToday()) {
        this.alertOnce("no_session", { autoMint: this.autoMintEnabled, lastError: this.lastError });
      }
    } finally {
      this.ticking = false;
    }
  }

  /**
   * The day's schedule (IST minutes): when to auto-mint, when to page no_session, and the end. An NSE day
   * alone: exactly the configured AUTO_MINT_AT / NO_SESSION_ALERT_AT / dayEnd. MCX M7 — with an extra
   * session: the union (see the header). null = nothing to do today.
   */
  private dayPlan(date: string): { mintAt: number; alertAt: number; end: number } | null {
    const nse = this.isTradingDay(date);
    let extra: { open: string; close: string } | null = null;
    try {
      extra = this.deps.extraSession?.(date) ?? null;
    } catch {
      extra = null;
    }
    const open = extra ? hhmmMinutes(extra.open) : null;
    const close = extra ? hhmmMinutes(extra.close) : null;
    if (open === null || close === null) return nse ? { mintAt: this.autoMintAt, alertAt: this.noSessionAt, end: this.dayEnd } : null;
    const mintAt = open - EXTRA_MINT_BEFORE_OPEN_MIN;
    const alertAt = open + EXTRA_ALERT_AFTER_OPEN_MIN;
    if (nse) return { mintAt: Math.min(this.autoMintAt, mintAt), alertAt: Math.min(this.noSessionAt, alertAt), end: Math.max(this.dayEnd, close) };
    return { mintAt, alertAt, end: close };
  }

  start(intervalMs = 15_000): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), intervalMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status(): SessionStatus {
    this.rollDay();
    const row = angelSessionRepo.get(this.deps.db);
    const valid = this.isValidToday();
    return {
      state: this.inflight ? "minting" : valid ? "valid" : row ? "stale" : "none",
      generatedAt: row?.generatedAt ?? null,
      autoMint: this.autoMintEnabled,
      remintsToday: this.remintsToday,
      authErrorsToday: this.authErrorsToday,
      lastError: this.lastError,
      attemptsToday: this.attemptsToday,
      manualOnly: this.manualOnly,
      nextAttemptAt: this.nextAttemptIso(),
    };
  }

  // ── internals ───────────────────────────────────────────────────────────────

  /** R3a review H2 — may an AUTOMATIC login be attempted now (credentials not rejected, budget left)? */
  private canAutoAttempt(): boolean {
    if (this.manualOnly) return false;
    const max = Math.max(0, this.deps.maxAttemptsPerDay ?? 5);
    if (this.attemptsToday >= max) {
      this.alertOnce("session_mint_attempts_exhausted", { attemptsToday: this.attemptsToday, lastError: this.lastError });
      return false;
    }
    return true;
  }

  private nextAttemptIso(): string | null {
    return this.nextAttemptAt > this.now().getTime() ? new Date(this.nextAttemptAt).toISOString() : null;
  }

  private rollDay(): void {
    const d = istDate(this.now());
    if (d === this.day) return;
    this.day = d;
    this.remintsToday = 0;
    this.authErrorsToday = 0;
    this.attemptsToday = 0;
    this.manualOnly = false;
    this.alertedToday.clear();
    this.remintOwed = false;
  }

  private alert(kind: string, payload: Record<string, unknown>): void {
    try {
      this.deps.alert?.(kind, payload);
    } catch {
      /* an alert must never break the session path */
    }
  }

  private alertOnce(kind: string, payload: Record<string, unknown>): void {
    if (this.alertedToday.has(kind)) return;
    this.alertedToday.add(kind);
    this.alert(kind, payload);
  }
}

/**
 * R3a review H2 — a login rejected for its CREDENTIALS (retrying cannot help). AB1000–AB1002 are the
 * documented credential codes (Angel's exceptions table; live capture pending); an invalid-TOTP /
 * MPIN / password message is matched too, because the TOTP rejection's code is not pinned yet.
 */
export function isCredentialError(e: unknown): boolean {
  const code = (e as { errorcode?: unknown } | null)?.errorcode;
  if (code === "AB1000" || code === "AB1001" || code === "AB1002") return true;
  const msg = e instanceof Error ? e.message : String(e);
  // Both word orders: "Invalid totp" and Angel's documented "Login Id or password is invalid".
  return (
    /\b(invalid|incorrect|wrong)\b[^.]*\b(totp|mpin|pin|password|credentials?)\b/i.test(msg) ||
    /\b(totp|mpin|pin|password|credentials?)\b[^.]*\b(is|are)\s+(invalid|incorrect|wrong)\b/i.test(msg)
  );
}
