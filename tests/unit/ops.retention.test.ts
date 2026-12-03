// Tests PARKED code (backups; Prince, 3 Dec 2026) — kept running so it does not rot.
// R5 — backup tiers and retention (daily 14, weekly 8, monthly 6), file names, the on-change debounce.
import { describe, expect, test } from "bun:test";
import {
  TIER_MAX_AGE_DAYS,
  backupFileName,
  isoWeekKey,
  onChangeDecision,
  parseBackupFileName,
  selectExpired,
  tiersFor,
  type LedgerEntry,
  type StoredBackup,
  type Tier,
} from "../../scripts/ops/lib/retention.ts";

const DAY = 86_400_000;
const ist = (date: string, time = "16:10:00"): Date => new Date(`${date}T${time}+05:30`);

describe("file names", () => {
  test("label + UTC compact stamp + extension; round-trips", () => {
    const at = new Date("2026-12-03T10:40:05Z");
    const n = backupFileName("core", at, ".btbk");
    expect(n).toBe("core-20261203T104005Z.sqlite.gz.btbk");
    expect(parseBackupFileName(n)).toEqual({ label: "core", at, ext: ".btbk" });
    expect(parseBackupFileName("auth-20261203T104005Z.sqlite.gz.age")?.ext).toBe(".age");
    expect(parseBackupFileName("core-2026.sqlite.gz.btbk")).toBeNull();
    expect(parseBackupFileName("../core-20261203T104005Z.sqlite.gz.btbk")).toBeNull();
  });

  test("ISO week keys are computed on the IST date", () => {
    expect(isoWeekKey("2026-12-03")).toBe("2026-W49");
    expect(isoWeekKey("2027-01-01")).toBe("2026-W53");
    expect(isoWeekKey("2027-01-04")).toBe("2027-W01");
  });
});

describe("tiersFor", () => {
  test("the first backup ever is daily + weekly + monthly", () => {
    expect(tiersFor(ist("2026-12-03"), "core", [])).toEqual(["daily", "weekly", "monthly"]);
  });

  test("weekly once per ISO week and monthly once per month, per label", () => {
    const ledger: LedgerEntry[] = [{ at: ist("2026-12-01").toISOString(), label: "core", tiers: ["daily", "weekly", "monthly"] }];
    expect(tiersFor(ist("2026-12-03"), "core", ledger)).toEqual(["daily"]);
    // Another label is independent.
    expect(tiersFor(ist("2026-12-03"), "auth", ledger)).toEqual(["daily", "weekly", "monthly"]);
    // Next ISO week (Mon 7 Dec), same month.
    expect(tiersFor(ist("2026-12-07"), "core", ledger)).toEqual(["daily", "weekly"]);
    // Next month.
    expect(tiersFor(ist("2027-01-02"), "core", ledger)).toEqual(["daily", "weekly", "monthly"]);
  });

  test("an on-change backup goes to the onchange tier only", () => {
    expect(tiersFor(ist("2026-12-03", "09:05:00"), "core", [], { onChange: true })).toEqual(["onchange"]);
  });

  test("months and weeks are IST: 00:30 IST on the 1st is the new month", () => {
    const ledger: LedgerEntry[] = [{ at: ist("2026-11-30").toISOString(), label: "core", tiers: ["daily", "weekly", "monthly"] }];
    // 2026-11-30T19:00Z = 2026-12-01 00:30 IST.
    expect(tiersFor(new Date("2026-11-30T19:00:00Z"), "core", ledger)).toContain("monthly");
  });
});

describe("selectExpired", () => {
  const entry = (tier: Tier, at: Date, label = "core"): StoredBackup => ({ name: `${tier}/${label}/${at.toISOString()}`, tier, label, at });

  test("expires by age per tier, but never the newest of a tier+label", () => {
    const now = ist("2026-12-31");
    const old = entry("daily", new Date(now.getTime() - 40 * DAY));
    const older = entry("daily", new Date(now.getTime() - 50 * DAY));
    expect(selectExpired([old, older], now).map((e) => e.name)).toEqual([older.name]);
    const fresh = entry("daily", new Date(now.getTime() - 1 * DAY));
    expect(selectExpired([old, older, fresh], now).map((e) => e.name).sort()).toEqual([old.name, older.name].sort());
  });

  test("a year of nightly backups leaves 14 daily, 8 weekly, 6–7 monthly (the policy)", () => {
    let ledger: LedgerEntry[] = [];
    let store: StoredBackup[] = [];
    let now = ist("2026-01-01");
    for (let d = 0; d < 400; d++) {
      now = new Date(ist("2026-01-01").getTime() + d * DAY);
      const tiers = tiersFor(now, "core", ledger);
      ledger = [...ledger, { at: now.toISOString(), label: "core", tiers }];
      store = [...store, ...tiers.map((t) => entry(t, now))];
      const expired = new Set(selectExpired(store, now).map((e) => e.name));
      store = store.filter((e) => !expired.has(e.name));
    }
    const count = (t: Tier) => store.filter((e) => e.tier === t).length;
    expect(count("daily")).toBe(14);
    expect(count("weekly")).toBe(8);
    expect(count("monthly")).toBeGreaterThanOrEqual(6);
    expect(count("monthly")).toBeLessThanOrEqual(7);
    // Coverage: the oldest monthly copy is at least 5 months old.
    const oldestMonthly = Math.min(...store.filter((e) => e.tier === "monthly").map((e) => e.at.getTime()));
    expect(now.getTime() - oldestMonthly).toBeGreaterThan(150 * DAY);
  });

  test("the documented maximum ages", () => {
    expect(TIER_MAX_AGE_DAYS).toEqual({ daily: 14, weekly: 56, monthly: 183, onchange: 14 });
  });
});

describe("onChangeDecision (debounced on-change backups)", () => {
  const T0 = 1_800_000_000_000;
  const o = { debounceMs: 60_000, maxWaitMs: 600_000 };

  test("no state yet: back up now (baseline)", () => {
    const d = onChangeDecision(null, "fp1", T0, o);
    expect(d.action).toBe("backup");
    expect(d.next.backedUp).toBe("fp1");
  });

  test("unchanged: nothing to do", () => {
    const d = onChangeDecision({ backedUp: "fp1", pending: null, pendingSince: null, firstPendingAt: null }, "fp1", T0, o);
    expect(d.action).toBe("none");
  });

  test("a change waits for the debounce; a further change restarts it; stable → backup", () => {
    let s = onChangeDecision({ backedUp: "fp1", pending: null, pendingSince: null, firstPendingAt: null }, "fp2", T0, o);
    expect(s.action).toBe("wait");
    s = onChangeDecision(s.next, "fp2", T0 + 30_000, o);
    expect(s.action).toBe("wait");
    s = onChangeDecision(s.next, "fp3", T0 + 50_000, o);
    expect(s.action).toBe("wait");
    s = onChangeDecision(s.next, "fp3", T0 + 100_000, o);
    expect(s.action).toBe("wait");
    s = onChangeDecision(s.next, "fp3", T0 + 110_000, o);
    expect(s.action).toBe("backup");
    expect(s.next).toEqual({ backedUp: "fp3", pending: null, pendingSince: null, firstPendingAt: null });
  });

  test("changes that never settle are still backed up after maxWait", () => {
    let s = onChangeDecision({ backedUp: "a", pending: null, pendingSince: null, firstPendingAt: null }, "b0", T0, o);
    let action = s.action;
    let t = T0;
    for (let i = 1; i <= 25 && action !== "backup"; i++) {
      t = T0 + i * 30_000;
      s = onChangeDecision(s.next, `b${i}`, t, o);
      action = s.action;
    }
    expect(action).toBe("backup");
    expect(t - T0).toBeGreaterThanOrEqual(600_000);
    expect(t - T0).toBeLessThan(700_000);
  });

  test("a change reverted before the debounce clears the pending state", () => {
    const s = onChangeDecision({ backedUp: "fp1", pending: "fp2", pendingSince: T0, firstPendingAt: T0 }, "fp1", T0 + 10_000, o);
    expect(s.action).toBe("none");
    expect(s.next.pending).toBeNull();
  });
});
