// Simple-UX — the Today page's logic. Pure: no React, no I/O (unit-tested in tests/today-lib.test.ts).
//
//   • readiness(): ONE status line — "Ready: paper trading NIFTY1!", or "Not ready: <the one thing to
//     do>" with the action that fixes it. Checked in order: the day's loss halt, the webhook secret, a
//     symbol, the kill switch, the saved capital, the futures settings, then the daily start.
//   • startDayPlan(): what "Start the day" does — the Angel login, and (only when a symbol trades LIVE)
//     today's live capital confirmation from the SAVED values. The paper lane confirms itself from the
//     saved paper capital (the core's src/execution/standingCapital.ts), so paper needs no form.

import type { CoreFuturesSettings, CoreInboxRow, CoreSettings, CoreStatus, CoreSymbol } from "@/server/core-data";
import type { CapitalConfirmInput } from "@/server/core-mutations";
import { futuresOffReasons } from "@/lib/futures";
import { isMcxKey, symbolDisplay } from "@/lib/mcx";
import { formatInr } from "@/lib/format";
import { describeReason } from "@/lib/trader-labels";

/** Logged in to Angel TODAY (an older core only says whether any session exists). */
export function sessionReady(status: Pick<CoreStatus, "sessionValid" | "sessionToday">): boolean {
  return status.sessionToday ?? status.sessionValid;
}

export interface TodayInput {
  status: CoreStatus;
  settings: CoreSettings;
  symbols: readonly CoreSymbol[];
  /** The stored futures settings; null = not loaded (no futures verdict yet). */
  futures: CoreFuturesSettings | null;
}

export type FixAction =
  | { kind: "start-day"; label: string }
  | { kind: "arm"; label: string }
  | { kind: "link"; label: string; to: "/settings" | "/symbols" | "/trades"; hash?: string };

export interface Readiness {
  ready: boolean;
  headline: string;
  detail: string;
  action: FixAction | null;
}

/** The enabled symbols by the lane they trade on (global paper mode puts every one on paper). */
export function lanesInUse(i: Pick<TodayInput, "settings" | "symbols">): { paper: string[]; live: string[] } {
  const enabled = i.symbols.filter((s) => s.enabled);
  const name = (s: CoreSymbol) => symbolDisplay(s.symbol).label;
  if (i.settings.globalPaperMode) return { paper: enabled.map(name), live: [] };
  return { paper: enabled.filter((s) => s.paperMode).map(name), live: enabled.filter((s) => !s.paperMode).map(name) };
}

/** "A, B, C and 2 more". */
function list(names: readonly string[]): string {
  if (names.length <= 3) return names.join(", ");
  return `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;
}

const SETTINGS_MONEY = { kind: "link", label: "Open Money & risk", to: "/settings", hash: "money" } as const;

export function readiness(i: TodayInput): Readiness {
  const { status, settings } = i;
  const lanes = lanesInUse(i);
  const enabled = i.symbols.filter((s) => s.enabled);
  const paperOnly = lanes.live.length === 0;

  if (status.halted || (paperOnly && status.paperHalted === true)) {
    return {
      ready: false,
      headline: "Stopped for today: the daily loss limit was hit",
      detail: "No new trades until tomorrow. Open positions keep their stop-loss.",
      action: { kind: "link", label: "See today's trades", to: "/trades" },
    };
  }
  if (!settings.webhookSecretSet) {
    return {
      ready: false,
      headline: "Not ready: set a webhook secret",
      detail: "TradingView alerts are refused until a secret is set.",
      action: { kind: "link", label: "Open Trading settings", to: "/settings", hash: "trading" },
    };
  }
  if (enabled.length === 0) {
    return {
      ready: false,
      headline: "Not ready: add a symbol",
      detail: "Alerts are traded only for symbols on the Symbols page.",
      action: { kind: "link", label: "Go to Symbols", to: "/symbols" },
    };
  }
  if (!status.killSwitch || !settings.killSwitch) {
    return {
      ready: false,
      headline: "Not ready: trading is paused",
      detail: "The kill switch is off, so every new trade is blocked. Open positions are not affected.",
      action: { kind: "arm", label: "Resume trading" },
    };
  }
  if (lanes.live.length > 0 && !(settings.totalCapital > 0)) {
    return { ready: false, headline: "Not ready: set your live capital", detail: "Live trades need the capital you trade with.", action: SETTINGS_MONEY };
  }
  if (lanes.paper.length > 0 && !(settings.paperTotalCapital > 0)) {
    return {
      ready: false,
      headline: "Not ready: set your paper capital",
      detail: "Paper trades need a pretend capital. It is saved once and confirmed automatically every day.",
      action: SETTINGS_MONEY,
    };
  }
  const nfoFutures = enabled.some((s) => s.kind === "FUT" && !isMcxKey(s.symbol));
  if (nfoFutures && i.futures) {
    const off = futuresOffReasons(i.futures, { futMarginBudget: status.futMarginBudget, maxDailyLoss: settings.maxDailyLoss });
    if (off.length > 0) {
      return { ready: false, headline: "Not ready: futures are off", detail: `Still to set: ${off.join("; ")}.`, action: SETTINGS_MONEY };
    }
  }
  const liveCapital = formatInr(settings.totalCapital);
  if (!sessionReady(status)) {
    return {
      ready: false,
      headline: "Not ready: start the day",
      detail:
        lanes.live.length > 0 && !status.capitalConfirmed
          ? `Logs in to Angel One and confirms today's live capital (${liveCapital}, saved in Settings).`
          : "Logs in to Angel One for today's prices and orders.",
      action: { kind: "start-day", label: "Start the day" },
    };
  }
  if (lanes.live.length > 0 && !status.capitalConfirmed) {
    return {
      ready: false,
      headline: "Not ready: confirm today's live capital",
      detail: `One click confirms the saved ${liveCapital}. Change it in Settings → Money & risk.`,
      action: { kind: "start-day", label: "Start the day" },
    };
  }

  const parts: string[] = [];
  if (lanes.live.length > 0) parts.push(`live trading ${list(lanes.live)}`);
  if (lanes.paper.length > 0) parts.push(`paper trading ${list(lanes.paper)}`);
  return {
    ready: true,
    headline: `Ready: ${parts.join(" · ")}`,
    detail: status.marketOpen
      ? "Alerts are traded as they arrive."
      : `Outside trading hours (${settings.tradingStart}–${settings.tradingEnd}). Alerts outside these hours are skipped.`,
    action: null,
  };
}

export interface StartDayPlan {
  /** Log in to Angel One (POST /api/session). */
  session: boolean;
  /** Confirm today's LIVE capital with the saved values (POST /api/capital); null = not needed. */
  capital: CapitalConfirmInput | null;
  /** Why the capital cannot be confirmed in one click (the fix), or null. */
  blocked: string | null;
  /** Nothing left to do today. */
  done: boolean;
}

export function startDayPlan(i: TodayInput): StartDayPlan {
  const session = !sessionReady(i.status);
  let capital: CapitalConfirmInput | null = null;
  let blocked: string | null = null;
  if (lanesInUse(i).live.length > 0 && !i.status.capitalConfirmed) {
    if (i.settings.totalCapital > 0) {
      const budget = i.futures?.futMarginBudgetStanding;
      capital = { amount: i.settings.totalCapital, mode: "live", ...(budget !== undefined && budget > 0 ? { futMarginBudget: budget } : {}) };
    } else {
      blocked = "Set your live capital in Settings → Money & risk first.";
    }
  }
  return { session, capital, blocked, done: !session && capital === null && blocked === null };
}

// ── an alert's outcome in plain words (the Today and Trades alert lists) ────────────

export interface AlertOutcome {
  /** Traded / Skipped / Waiting / Not sent / Too old. */
  label: string;
  tone: "placed" | "skipped" | "waiting" | "failed";
  /** Why, in the trader's words (null for a trade). */
  why: string | null;
}

/** One inbox row → what happened to it. */
export function alertOutcome(row: Pick<CoreInboxRow, "state" | "decision" | "reason" | "mode" | "heldReason">): AlertOutcome {
  const words = (code: string | null) => (code ? (describeReason(code)?.label ?? code) : null);
  if (row.decision === "PLACE") {
    return { label: row.mode === "live" ? "Traded (live)" : row.mode === "paper" ? "Traded (paper)" : "Traded", tone: "placed", why: null };
  }
  if (row.decision === "SKIP") return { label: "Skipped", tone: "skipped", why: words(row.reason) };
  if (row.state === "stale") return { label: "Too old", tone: "failed", why: words(row.reason) ?? "The alert arrived too late to act on safely." };
  if (row.state === "failed") return { label: "Not sent", tone: "failed", why: words(row.reason) };
  return { label: "Waiting", tone: "waiting", why: words(row.heldReason) };
}
