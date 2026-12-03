// PARKED (Prince, 3 Dec 2026: no backups — Azure backs up the VM disk). Kept for later and still
// tested, but NOT installed, and not referenced by the runbooks or the deployer.
// R5 — backup tiers and retention. Policy: daily copies 14 days, weekly 8 weeks, monthly 6 months.
//
// Every nightly backup lands in the `daily/` tier. The FIRST backup of an ISO week (IST) is also
// copied to `weekly/`, and the first of a month (IST) to `monthly/` — decided from the local ledger
// of what was already uploaded, so a missed night never leaves a week without its weekly copy.
// On-change backups (after a capital confirm / symbol edit) go to `onchange/`.
//
// Retention is BY AGE PER TIER (TIER_MAX_AGE_DAYS). That is exactly what an Azure lifecycle rule can
// enforce server-side (deploy/azure/lifecycle-policy.json), so the server's SAS needs no delete
// permission; the same rule prunes the local copies and the directory target. A tier never loses
// its newest copy for a label, even when that copy is past its age.

import { istDate } from "../../../src/util/calendar.ts";

export type Tier = "daily" | "weekly" | "monthly" | "onchange";
export const TIERS: readonly Tier[] = ["daily", "weekly", "monthly", "onchange"];
export const TIER_MAX_AGE_DAYS: Record<Tier, number> = { daily: 14, weekly: 56, monthly: 183, onchange: 14 };
const DAY = 86_400_000;

export interface LedgerEntry {
  at: string;
  label: string;
  tiers: Tier[];
}

export interface StoredBackup {
  name: string;
  tier: Tier;
  label: string;
  at: Date;
}

const STAMP_RE = /^([a-z][a-z0-9]*)-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.sqlite\.gz(\.btbk|\.age)$/;

const compact = (at: Date): string => at.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");

/** `core-20261203T104005Z.sqlite.gz.btbk` */
export function backupFileName(label: string, at: Date, ext: ".btbk" | ".age"): string {
  if (!/^[a-z][a-z0-9]*$/.test(label)) throw new Error(`backup label must be lower-case alphanumerics: "${label}"`);
  return `${label}-${compact(at)}.sqlite.gz${ext}`;
}

export function parseBackupFileName(name: string): { label: string; at: Date; ext: ".btbk" | ".age" } | null {
  const m = STAMP_RE.exec(name);
  if (!m) return null;
  const at = new Date(`${m[2]}-${m[3]}-${m[4]}T${m[5]}:${m[6]}:${m[7]}Z`);
  if (!Number.isFinite(at.getTime())) return null;
  return { label: m[1]!, at, ext: m[8] as ".btbk" | ".age" };
}

/** `<tier>/<label>/<file>` → its parts, or null. */
export function parseRemoteName(name: string): StoredBackup | null {
  const parts = name.split("/");
  if (parts.length !== 3) return null;
  const [tier, label, file] = parts as [string, string, string];
  if (!(TIERS as readonly string[]).includes(tier)) return null;
  const p = parseBackupFileName(file);
  if (!p || p.label !== label) return null;
  return { name, tier: tier as Tier, label, at: p.at };
}

/** ISO-8601 week key ("2026-W49") of an IST calendar date "YYYY-MM-DD". */
export function isoWeekKey(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const dow = d.getUTCDay() || 7; // Mon=1 … Sun=7
  d.setUTCDate(d.getUTCDate() + 4 - dow); // the Thursday of this week decides the year
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / DAY + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

export function tiersFor(at: Date, label: string, ledger: readonly LedgerEntry[], opts: { onChange?: boolean } = {}): Tier[] {
  if (opts.onChange) return ["onchange"];
  const day = istDate(at);
  const week = isoWeekKey(day);
  const month = day.slice(0, 7);
  const mine = ledger.filter((e) => e.label === label);
  const has = (tier: Tier, key: (d: string) => string, want: string): boolean =>
    mine.some((e) => e.tiers.includes(tier) && key(istDate(new Date(e.at))) === want);
  const out: Tier[] = ["daily"];
  if (!has("weekly", isoWeekKey, week)) out.push("weekly");
  if (!has("monthly", (d) => d.slice(0, 7), month)) out.push("monthly");
  return out;
}

/** The stored backups past their tier's age, except the newest of each tier + label. */
export function selectExpired(entries: readonly StoredBackup[], now: Date, maxAgeDays: Record<Tier, number> = TIER_MAX_AGE_DAYS): StoredBackup[] {
  const newest = new Map<string, StoredBackup>();
  for (const e of entries) {
    const k = `${e.tier}/${e.label}`;
    const cur = newest.get(k);
    if (!cur || e.at.getTime() > cur.at.getTime()) newest.set(k, e);
  }
  return entries.filter((e) => {
    if (newest.get(`${e.tier}/${e.label}`) === e) return false;
    return now.getTime() - e.at.getTime() >= maxAgeDays[e.tier] * DAY;
  });
}

// ── on-change backups: a debounce over a fingerprint of the config tables ─────────────────────

export interface OnChangeState {
  /** The fingerprint of the last backed-up state. */
  backedUp: string | null;
  /** A changed fingerprint waiting for the debounce. */
  pending: string | null;
  /** When `pending` was first seen (reset on every further change). */
  pendingSince: number | null;
  /** When the current run of changes started (bounds the wait). */
  firstPendingAt: number | null;
}

export interface OnChangeOptions {
  /** The config must be stable this long before it is backed up (default 60 s). */
  debounceMs: number;
  /** …but never wait longer than this after the first change (default 10 min). */
  maxWaitMs: number;
}

export function onChangeDecision(
  state: OnChangeState | null,
  fingerprint: string,
  now: number,
  o: OnChangeOptions,
): { action: "none" | "wait" | "backup"; next: OnChangeState } {
  const done: OnChangeState = { backedUp: fingerprint, pending: null, pendingSince: null, firstPendingAt: null };
  if (!state || state.backedUp === null) return { action: "backup", next: done };
  if (fingerprint === state.backedUp) return { action: "none", next: { ...state, pending: null, pendingSince: null, firstPendingAt: null } };
  const first = state.firstPendingAt ?? now;
  if (fingerprint !== state.pending) {
    const next: OnChangeState = { backedUp: state.backedUp, pending: fingerprint, pendingSince: now, firstPendingAt: first };
    if (o.debounceMs <= 0 || now - first >= o.maxWaitMs) return { action: "backup", next: done };
    return { action: "wait", next };
  }
  const since = state.pendingSince ?? now;
  if (now - since >= o.debounceMs || now - first >= o.maxWaitMs) return { action: "backup", next: done };
  return { action: "wait", next: { ...state, firstPendingAt: first } };
}
