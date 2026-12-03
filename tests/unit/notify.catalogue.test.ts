// Wave 2 R4 — the alert catalogue: every P1/P2 kind the core can raise has a trader label (the ONE
// map in web/app/lib/trader-labels.ts, imported by src/notify/labels.ts), so a Telegram message is
// never a bare code. The scan reads src/ for the emit patterns in use (literal `alert:P1:<kind>`
// reasons, alertOnce / p1Once / p1 / alert("<kind>") calls). A new emitter whose kind has no label
// fails here: add the label (plain English + what to do) to web/app/lib/trader-labels.ts.

import { describe, it, expect } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ALERT_LABELS } from "../../src/notify/labels.ts";
import { isActByHand } from "../../src/notify/format.ts";

const SRC = join(import.meta.dir, "..", "..", "src");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) {
      if (f !== "sim") sourceFiles(p, out); // the sim's scenario lists name kinds; they emit none
    } else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

const PATTERNS = [
  /alert:P[12]:([a-z0-9_]+)/g,
  /alertOnce\([^,]+,\s*"P[12]"[^,]*,\s*"([a-z0-9_]+)"/g,
  /alertOnce\([^,]+,\s*[^,]+\?\s*"P1"\s*:\s*"P2",\s*"([a-z0-9_]+)"/g,
  /this\.alertOnce\("([a-z0-9_]+)"/g,
  /this\.alert\("([a-z0-9_]+)"/g,
  /p1Once\(db,\s*[a-zA-Z]+,\s*"([a-z0-9_]+)"/g,
  /\bp1\("([a-z0-9_]+)"/g,
  /\balert\("([a-z0-9_]+)"/g,
  /\.alert\(\s*"([a-z0-9_]+)"/g,
  /this\.alert\("P[12]",\s*"([a-z0-9_]+)"/g,
  /\btickAlert\("([a-z0-9_]+)"/g,
  /notify(?:Direct)?\(\{\s*level: "P1", kind: "([a-z0-9_]+)"/g,
];

function emittedKinds(): Map<string, string> {
  const kinds = new Map<string, string>();
  for (const f of sourceFiles(SRC)) {
    const s = readFileSync(f, "utf8");
    for (const re of PATTERNS) for (const m of s.matchAll(re)) if (!kinds.has(m[1]!)) kinds.set(m[1]!, f.slice(SRC.length + 1));
  }
  return kinds;
}

/** The pages the R2 review / R4 brief require. */
const REQUIRED = [
  "no_session",
  "boot_not_ready",
  "scrip_master_stale",
  "fired_at_skew",
  "inbox_backlog_stale",
  "squareoff_gave_up",
  "stop_gap_flatten_exhausted",
  "exit_reprice_exhausted",
  "calendar_coverage_low",
  "ltp_no_ticks",
  "ltp_symbol_stale",
  "order_updates_down",
  "fut_margin_unavailable",
  "margin_refresh_failed",
];

describe("alert catalogue", () => {
  const kinds = emittedKinds();

  it("finds the emitters (the scan itself works)", () => {
    expect(kinds.size).toBeGreaterThan(80);
    for (const k of ["no_session", "boot_not_ready", "squareoff_gave_up", "fired_at_skew", "inbox_backlog_stale", "process_crash"]) expect(kinds.has(k)).toBe(true);
  });

  it("every emitted kind has a trader label (no bare codes on the phone)", () => {
    const missing = [...kinds].filter(([k]) => !ALERT_LABELS[k]).map(([k, f]) => `${k} (${f})`);
    expect(missing).toEqual([]);
  });

  it("every required page has a label and an action", () => {
    for (const k of REQUIRED) {
      expect(ALERT_LABELS[k]).toBeDefined();
    }
    for (const k of ["no_session", "inbox_backlog_stale", "squareoff_gave_up", "stop_gap_flatten_exhausted", "exit_reprice_exhausted", "order_updates_down"]) {
      expect(ALERT_LABELS[k]!.action).not.toBeNull();
    }
  });

  it("finds the supervisor-style this.alert(\"P1\", kind) emitters too", () => {
    for (const k of ["excess_unknown_resolve_failed", "squareoff_error", "stop_gapped_through", "squareoff_book_unreadable"]) expect(kinds.has(k)).toBe(true);
  });

  it("label texts match the behaviour (no hard-coded 09:05; db_unwritable says what to do)", () => {
    expect(ALERT_LABELS.capital_not_confirmed!.meaning).not.toContain("09:05");
    expect(ALERT_LABELS.db_unwritable!.action).toMatch(/disk|Prince/);
    expect(ALERT_LABELS.db_unwritable!.action).not.toBe("Check the position in the Angel app. Tell Prince.");
    for (const k of ["supervisor_failing", "supervisor_stale", "webhook_inbox_unavailable", "order_poller_failing", "boot_optional_step_failed", "drain_timeout", "paper_day_lapse_error", "maintenance_stale"]) {
      expect(ALERT_LABELS[k]).toBeDefined();
    }
  });

  it("the system-gave-up kinds are ACT BY HAND", () => {
    for (const k of ["squareoff_gave_up", "stop_gap_flatten_exhausted", "exit_reprice_exhausted"]) expect(isActByHand(k)).toBe(true);
  });
});
