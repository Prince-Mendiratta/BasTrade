// MCX M8 — pure helpers for the MCX screens: the symbol key ("MCX:<TradingView ticker>"), the entry window
// the engine applies on a day, the MCX settings card's fields (mirroring the core's bounds in
// src/server/futuresSettings.ts and src/execution/orderPolicy.ts), Home's MCX line, and the roll / expiry
// wording. No React, no I/O — unit-tested in tests/mcx-lib.test.ts.

import type { CoreFuturesSettings, CoreMcxDay, CoreMcxSpec, CoreMcxStatus } from "@/server/core-data";

// ── the symbol key ───────────────────────────────────────────────────────────────────

/** An MCX symbol's config key starts with this (the core files an MCX alert under "MCX:" + its ticker). */
export const MCX_KEY_PREFIX = "MCX:";

export function isMcxKey(symbol: string): boolean {
  return symbol.startsWith(MCX_KEY_PREFIX);
}

/** "MCX:CRUDEOIL1!" → { name: "CRUDEOIL1!", exchange: "MCX", label: "CRUDEOIL1! · MCX" }; other keys unchanged. */
export function symbolDisplay(key: string): { name: string; exchange: "MCX" | null; label: string } {
  if (!isMcxKey(key)) return { name: key, exchange: null, label: key };
  const name = key.slice(MCX_KEY_PREFIX.length);
  return { name, exchange: "MCX", label: `${name} · MCX` };
}

/** What the trader typed (with or without "MCX:", any case) → the ticker alone, upper-cased. */
export function normaliseMcxTicker(raw: string): string {
  const t = raw.trim().toUpperCase();
  return t.startsWith(MCX_KEY_PREFIX) ? t.slice(MCX_KEY_PREFIX.length) : t;
}

/** The ticker → the config key the core stores ("MCX:" + ticker). */
export function mcxKeyOf(ticker: string): string {
  return MCX_KEY_PREFIX + normaliseMcxTicker(ticker);
}

const MONTHS = "FGHJKMNQUVXZ";
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export type McxTicker =
  | { form: "continuous"; root: string; nth: 1 | 2 }
  | { form: "contract"; root: string; year: number; month: number };

/**
 * A TradingView MCX ticker's grammar (the core's src/market/mcx/tvTicker.ts): <ROOT>1!, <ROOT>2!, or one
 * contract <ROOT><month code><YYYY> (GOLDMF2027). null when it is none of those. The root is not checked here.
 */
export function parseMcxTicker(raw: string): McxTicker | null {
  const s = normaliseMcxTicker(raw);
  const cont = /^([A-Z][A-Z0-9]*)([12])!$/.exec(s);
  if (cont) return { form: "continuous", root: cont[1]!, nth: cont[2] === "1" ? 1 : 2 };
  const k = /^([A-Z][A-Z0-9]*)([FGHJKMNQUVXZ])(\d{4})$/.exec(s);
  if (k) {
    const year = Number(k[3]);
    if (year < 2000 || year > 2099) return null;
    return { form: "contract", root: k[1]!, year, month: MONTHS.indexOf(k[2]!) + 1 };
  }
  return null;
}

/** The ticker for a commodity and a choice: CRUDEOIL + nth 1 → "CRUDEOIL1!". */
export function continuousTicker(underlying: string, nth: 1 | 2 = 1): string {
  return `${underlying}${nth}!`;
}

/** What a ticker means, in words. */
export function tickerMeaning(t: McxTicker): string {
  if (t.form === "continuous") {
    return t.nth === 1
      ? "The front contract: new trades use the nearest month we can trade, and move to the next one at the roll."
      : "The second contract: new trades use the month after the front one.";
  }
  return `Only the ${MONTH_NAMES[t.month - 1]} ${t.year} contract. Nothing trades once that contract is in its roll window.`;
}

// ── the entry window of a day (the engine's rule, src/engine/mcx.ts) ─────────────────

const HHMM_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const toMin = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const toHhmm = (m: number): string => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/**
 * The entries the engine allows on `day` with the trader's (possibly unsaved) window: from the LATER of the
 * trader's start and the day's own start, to the EARLIEST of the trader's last entry, the day's last entry
 * and Angel's cut-off − 33 min. An empty or invalid trader value falls back to the default.
 */
export function effectiveMcxWindow(
  day: Pick<CoreMcxDay, "dayEntryStart" | "dayLastEntry" | "hardLastEntry">,
  trader: { entryStart?: string; lastEntry?: string },
  defaults: { entryStart: string; lastEntry: string },
): { entryStart: string; lastEntry: string; noEntries: boolean; startCapped: boolean; lastCapped: boolean } {
  const ts = trader.entryStart && HHMM_RE.test(trader.entryStart) ? trader.entryStart : defaults.entryStart;
  const tl = trader.lastEntry && HHMM_RE.test(trader.lastEntry) ? trader.lastEntry : defaults.lastEntry;
  const start = Math.max(toMin(ts), toMin(day.dayEntryStart));
  const last = Math.min(toMin(tl), toMin(day.dayLastEntry), toMin(day.hardLastEntry));
  return { entryStart: toHhmm(start), lastEntry: toHhmm(last), noEntries: start > last, startCapped: start > toMin(ts), lastCapped: last < toMin(tl) };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Wed 9 Dec 2026" for an ISO date (no time zone shift, no locale variation). */
export function dayLabel(iso: string): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  if (!Number.isFinite(d.getTime())) return iso;
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** The notes a day needs in plain words (an early-close day, an unconfirmed calendar, a special session). */
export function mcxDayNotes(day: CoreMcxDay): string[] {
  const notes: string[] = [];
  if (day.dayKind === "evening_only") notes.push(`Evening session only: MCX opens at ${day.open}.`);
  if (day.dayKind === "morning_only") notes.push(`Morning session only: MCX closes at ${day.close}.`);
  if (day.dayKind === "split") notes.push(`MCX is shut for part of the day: ${day.sessions.map((s) => `${s.open}–${s.close}`).join(" and ")}.`);
  if (day.devolvement === "yes") notes.push("Option expiry day: Angel squares off 30 minutes earlier than usual.");
  if (day.devolvement === "assumed") notes.push("Option expiry dates are not known yet for this day, so the system assumes Angel's earlier square-off (the safe side).");
  if (!day.closeVerified) notes.push("This closing time is expected but not yet confirmed by MCX.");
  if (!day.covered) notes.push("MCX's calendar for this day is not confirmed yet: no new MCX trades that day until it is.");
  return notes;
}

// ── Home: the MCX line ───────────────────────────────────────────────────────────────

export interface McxLine {
  headline: string;
  detail: string;
  tone: "ok" | "info" | "warn" | "muted";
}

/** Home's MCX status ("MCX open until 23:55; square-off 23:00; last entry 22:30"). */
export function mcxStatusLine(m: CoreMcxStatus): McxLine {
  const off = m.enabled ? "" : " MCX trading is switched off (Settings → MCX).";
  const d = m.today;
  if (!d) return { headline: "MCX closed today", detail: `No MCX session today (holiday or weekend).${off}`, tone: "muted" };
  const times = `square-off ${d.squareOffAt}; last entry ${d.noEntries || !d.covered ? "none today" : d.lastEntry}`;
  switch (m.phase) {
    case "before_open":
      return { headline: `MCX opens at ${d.open}`, detail: `Open until ${d.close}; ${times}.${off}`, tone: "info" };
    case "before_entries":
      return { headline: `MCX open until ${d.close}`, detail: `New trades from ${d.entryStart}; ${times}.${off}`, tone: m.enabled ? "info" : "muted" };
    case "open":
      return { headline: `MCX open until ${d.close}`, detail: `${times[0]!.toUpperCase()}${times.slice(1)}.${off}`, tone: m.enabled ? "ok" : "muted" };
    case "no_new_entries":
      return {
        headline: `MCX open until ${d.close}`,
        detail: `No new MCX trades now${!d.covered ? " (MCX's calendar for today is not confirmed)" : ""}; open ones are squared off at ${d.squareOffAt}.${off}`,
        tone: "info",
      };
    case "squared_off":
      return { headline: `MCX open until ${d.close}`, detail: `Past our square-off (${d.squareOffAt}): every MCX intraday trade is closed. Angel's own square-off is ${d.brokerCutoff}.${off}`, tone: "muted" };
    case "closed":
      return { headline: "MCX closed for today", detail: `It closed at ${d.close}.${off}`, tone: "muted" };
    default:
      return { headline: "MCX closed today", detail: off.trim(), tone: "muted" };
  }
}

// ── the MCX settings card ────────────────────────────────────────────────────────────

export type McxFieldKey = Extract<
  keyof CoreFuturesSettings,
  "mcxEntryStart" | "mcxLastEntry" | "mcxMaxBasisPct" | "mcxMarginBudget" | "mcxEntryLimitBufferPct" | "mcxExitLimitBufferPct" | "mcxStopLimitGapPct" | "mcxEntryTtlS"
>;

export interface McxField {
  key: McxFieldKey;
  label: string;
  help: string;
  kind: "time" | "number";
  unit?: string;
  /** Exclusive lower bound for numbers; inclusive "HH:MM" for times. */
  min: number | string;
  /** Inclusive upper bound (unless maxExclusive). */
  max: number | string;
  maxExclusive?: boolean;
  step?: number;
  /** What the system uses when empty; null = nothing (MCX refuses every entry until it is set). */
  defaultText: string | null;
}

/**
 * The core's bounds (src/server/futuresSettings.ts, src/execution/orderPolicy.ts). The core re-checks every
 * value: these only catch an obvious mistake before the round-trip.
 */
export const MCX_BOUNDS = {
  entryStartMin: "09:00",
  lastEntryMax: "23:07",
  maxBasisPctMax: 10,
  marginBudgetMax: 100_000_000,
  bufferMaxPct: 0.5,
  stopGapMaxPct: 2,
  entryTtlMaxS: 600,
} as const;

export const MCX_DEFAULTS = { entryStart: "09:15", lastEntry: "22:30" } as const;

export const MCX_FIELDS: readonly McxField[] = [
  { key: "mcxMarginBudget", label: "MCX margin budget", help: "The most Angel margin all open MCX trades may use together. MCX does not trade until this is set.", kind: "number", unit: "₹", min: 0, max: MCX_BOUNDS.marginBudgetMax, step: 1000, defaultText: null },
  { key: "mcxEntryStart", label: "First MCX entry", help: "No new MCX trade before this time. On an evening-only day, never before 17:15.", kind: "time", min: MCX_BOUNDS.entryStartMin, max: MCX_BOUNDS.lastEntryMax, defaultText: MCX_DEFAULTS.entryStart },
  { key: "mcxLastEntry", label: "Last MCX entry", help: "No new MCX trade after this time. The system also stops new trades 70 minutes before Angel's square-off, whichever is earlier.", kind: "time", min: MCX_BOUNDS.entryStartMin, max: MCX_BOUNDS.lastEntryMax, defaultText: MCX_DEFAULTS.lastEntry },
  { key: "mcxMaxBasisPct", label: "Max price gap to the chart's contract", help: "When the chart shows a different month than the one traded, their prices may differ by at most this %.", kind: "number", unit: "%", min: 0, max: MCX_BOUNDS.maxBasisPctMax, step: 0.1, defaultText: "2%" },
  { key: "mcxEntryLimitBufferPct", label: "Entry price buffer", help: "MCX buy entries are priced this % above the live price (sells below), so they fill at once.", kind: "number", unit: "%", min: 0, max: MCX_BOUNDS.bufferMaxPct, step: 0.05, defaultText: "0.2%" },
  { key: "mcxExitLimitBufferPct", label: "Exit price buffer", help: "MCX exits and square-offs are priced this % past the live price.", kind: "number", unit: "%", min: 0, max: MCX_BOUNDS.bufferMaxPct, step: 0.05, defaultText: "0.2%" },
  { key: "mcxStopLimitGapPct", label: "Stop-loss limit gap", help: "Once an MCX stop triggers, its limit price may be this % past the trigger.", kind: "number", unit: "%", min: 0, max: MCX_BOUNDS.stopGapMaxPct, maxExclusive: true, step: 0.1, defaultText: "0.5%" },
  { key: "mcxEntryTtlS", label: "Cancel an unfilled MCX entry after", help: "An MCX entry not filled within this time is cancelled.", kind: "number", unit: "s", min: 0, max: MCX_BOUNDS.entryTtlMaxS, step: 5, defaultText: "30 s" },
];

const fmtNum = (n: number) => new Intl.NumberFormat("en-IN").format(n);

/** "Allowed: …" for a field. */
export function mcxRangeText(f: McxField): string {
  if (f.kind === "time") return `HH:MM, from ${f.min} to ${f.max}`;
  const hi = f.maxExclusive ? `under ${fmtNum(f.max as number)}` : `up to ${fmtNum(f.max as number)}`;
  return `Allowed: more than ${f.min}, ${hi}${f.unit ? ` ${f.unit}` : ""}`;
}

/** A field's text → a value (null = empty = not set), or an error in plain words. */
export function parseMcxField(f: McxField, raw: string): { value: number | string | null } | { error: string } {
  const t = raw.trim();
  if (t === "") return { value: null };
  if (f.kind === "time") {
    if (!HHMM_RE.test(t)) return { error: "Use HH:MM (24-hour)." };
    if (t < (f.min as string) || t > (f.max as string)) return { error: `Must be from ${f.min} to ${f.max}.` };
    return { value: t };
  }
  const n = Number(t);
  if (!Number.isFinite(n)) return { error: "Enter a number." };
  if (n <= (f.min as number)) return { error: mcxRangeText(f) };
  if (f.maxExclusive ? n >= (f.max as number) : n > (f.max as number)) return { error: mcxRangeText(f) };
  return { value: n };
}

/** The cross-field rule the core applies: the last entry after the first (empty = the default). */
export function mcxWindowError(entryStart: string | null, lastEntry: string | null): string | null {
  const s = entryStart ?? MCX_DEFAULTS.entryStart;
  const l = lastEntry ?? MCX_DEFAULTS.lastEntry;
  return l > s ? null : `The last MCX entry (${l}) must be after the first (${s}).`;
}

/** What still keeps MCX from trading (empty = ready, as far as the settings go). */
export function mcxOffReasons(s: CoreFuturesSettings, ctx: { maxDailyLoss: number | null }): string[] {
  const out: string[] = [];
  if (s.mcxEnabled !== true) out.push("The MCX switch is off.");
  if (!(typeof s.mcxMarginBudget === "number" && s.mcxMarginBudget > 0)) out.push("MCX margin budget (₹) is not set.");
  if (!(typeof s.futLeverageCap === "number" && s.futLeverageCap > 0)) out.push("Leverage cap (Futures page) is not set.");
  if (!(typeof s.maxRiskPerTrade === "number" && s.maxRiskPerTrade > 0)) out.push("Max ₹ risk per trade (Futures page) is not set.");
  if ((s.riskBudgetMode ?? "daily") === "daily" && !(ctx.maxDailyLoss !== null && ctx.maxDailyLoss > 0)) out.push("Daily max-loss above ₹0 (Settings), or turn the daily risk budget off (Futures page).");
  return out;
}

/** The core's 400 for an MCX setting, in the trader's words (the raw text otherwise). */
export function friendlyMcxError(raw: string): string {
  const m = /^(mcx\w+) (?:must be|\()(.*)$/.exec(raw);
  const f = m ? MCX_FIELDS.find((x) => x.key === m[1]) : undefined;
  if (/mcxLastEntry .* must be after mcxEntryStart/.test(raw)) return "The last MCX entry must be after the first MCX entry.";
  if (f) return `${f.label}: ${raw.slice(m![1]!.length + 1)}`;
  if (m?.[1] === "mcxEnabled") return "The MCX switch: must be on or off.";
  if (/^MCX (entry|exit)LimitBufferPct/.test(raw)) return `MCX price buffer: ${raw.replace(/^MCX \w+ /, "")}`;
  if (/^MCX stopLimitGapPct/.test(raw)) return `MCX stop-loss limit gap: ${raw.replace(/^MCX \w+ /, "")}`;
  return raw;
}

// ── roll and expiry wording ──────────────────────────────────────────────────────────

/** How a commodity rolls, with the trader's roll days. */
export function rollText(spec: Pick<CoreMcxSpec, "settlement" | "tenderTradingDays">, rollDays: number, blockDays = 5): string {
  const n = `${rollDays} trading day${rollDays === 1 ? "" : "s"}`;
  if (spec.settlement === "cash") return `New trades move to the next month ${n} before this month's contract expires.`;
  return `New trades move to the next month ${n} before Angel blocks this month's contract (Angel blocks it ${blockDays} trading days before its ${spec.tenderTradingDays}-day delivery period).`;
}

/** The expiry rule for MCX, one paragraph (Settings → MCX). */
export const MCX_EXPIRY_RULE =
  "No new MCX trade in a contract on its expiry day (the whole day, not after a cut-off time), or once it is inside its roll window: new trades use the next month. " +
  "Crude oil and natural gas settle in cash and roll a set number of trading days before expiry. " +
  "Gold, silver and the metals are delivered: Angel blocks them 5 trading days before their delivery (tender) period, so they roll before that block. " +
  "Every MCX trade is intraday: it is squared off the same evening.";

/** The group in words. */
export const MCX_GROUP_LABELS: Readonly<Record<CoreMcxSpec["group"], string>> = {
  energy: "Energy",
  bullion: "Gold and silver",
  base_metal: "Metals",
};
