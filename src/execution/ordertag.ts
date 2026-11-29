// Client ordertag (Wave 2 R1a; audit 05 §4.2.1) — every order BasTrade places carries one, so an
// order whose REST response was lost (timeout, reset, crash between POST and record) can be found
// again in the broker's order book instead of being blindly re-sent.
//
// Shape (15 chars, alphanumeric only — Angel's limit is 20 and its allowed charset is undocumented):
//
//   B  YYMMDD  R  IIIIII  A
//   │  │       │  │       └ attempt, 1 base36 char (0–Z): bumped on every re-place of the same leg
//   │  │       │  └ the position id, 6 base36 chars (zero-padded, up to 36^6 − 1 ≈ 2.2 billion)
//   │  │       └ role: E entry · S stop-loss · T target · F flatten · Q square-off · X excess
//   │  │                 · R roll exit · N roll entry (F3 types; the rollover is F8)
//   │  └ the IST trading date of the placement
//   └ our prefix (orphan detection, R1b: an order with our prefix and no live intent is ours)
//
// Uniqueness: (date, role, position, attempt) is unique per physical order, and the orders table
// enforces it with a UNIQUE index on ordertag. The position id stands in for the audit's "alert
// sequence" until the R2 alert inbox exists (one accepted alert = one position row).

import type { OrderPurpose } from "../broker/types.ts";

/**
 * E entry · S stop · T target · F flatten · Q square-off · X excess flatten (R1 review: exits a
 * quantity that is NOT part of the position — a partial entry fill that could not be protected).
 * Wave 2 F3 — R roll exit (the old contract) · N roll entry (the next contract); used by F8.
 */
export type OrderRole = "E" | "S" | "T" | "F" | "Q" | "X" | "R" | "N";

export const ORDERTAG_PREFIX = "B";
export const ORDERTAG_LENGTH = 15;

const SEQ_CHARS = 6;
const SEQ_MAX = 36 ** SEQ_CHARS - 1;
const ATTEMPT_MAX = 35;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const TAG_RE = /^B(\d{6})([ESTFQXRN])([0-9A-Z]{6})([0-9A-Z])$/;

/** The IST calendar date of `at` as YYMMDD. */
export function istYYMMDD(at: Date): string {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(2, 10).replace(/-/g, "");
}

export interface OrdertagParts {
  at: Date;
  role: OrderRole;
  /** The position id (positive integer < 36^6). */
  seq: number;
  /** 0 for the first placement of this leg; +1 on each re-place (≤ 35). */
  attempt: number;
}

/** Build the tag. Throws rather than truncate an id or attempt into a colliding tag. */
export function buildOrdertag(p: OrdertagParts): string {
  if (!Number.isInteger(p.seq) || p.seq <= 0 || p.seq > SEQ_MAX) {
    throw new Error(`buildOrdertag: seq must be an integer in 1..${SEQ_MAX}, got ${p.seq}`);
  }
  if (!Number.isInteger(p.attempt) || p.attempt < 0 || p.attempt > ATTEMPT_MAX) {
    throw new Error(`buildOrdertag: attempt must be an integer in 0..${ATTEMPT_MAX}, got ${p.attempt}`);
  }
  const seq = p.seq.toString(36).toUpperCase().padStart(SEQ_CHARS, "0");
  const attempt = p.attempt.toString(36).toUpperCase();
  return `${ORDERTAG_PREFIX}${istYYMMDD(p.at)}${p.role}${seq}${attempt}`;
}

export interface ParsedOrdertag {
  yymmdd: string;
  role: OrderRole;
  seq: number;
  attempt: number;
}

/** Parse one of OUR tags; anything else (manual orders, other tools) is null. */
export function parseOrdertag(tag: string): ParsedOrdertag | null {
  const m = TAG_RE.exec(tag);
  if (!m) return null;
  return { yymmdd: m[1]!, role: m[2] as OrderRole, seq: parseInt(m[3]!, 36), attempt: parseInt(m[4]!, 36) };
}

/** The role char of an order purpose. (Q, the R3 square-off, has no purpose yet.) */
export function roleForPurpose(purpose: OrderPurpose): OrderRole {
  switch (purpose) {
    case "entry":
      return "E";
    case "stop":
      return "S";
    case "target":
      return "T";
    case "flatten":
      return "F";
    case "roll_exit":
      return "R";
    case "roll_entry":
      return "N";
  }
}
