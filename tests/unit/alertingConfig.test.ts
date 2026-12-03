// Wave 2 R4 — the alerting settings from the env (pure parse). Telegram needs BOTH the bot token and
// the chat id; a half-configured or malformed setting is reported as a problem (the core raises it as
// a P1 at boot instead of going silent). Healthchecks.io needs an https ping URL (http only for a
// loopback mock). No real token appears here: the values are shaped like real ones but invented.

import { describe, it, expect } from "bun:test";
import { alertingConfigFromEnv, maintenanceScheduleFromEnv, r3aConfigFromEnv } from "../../src/config.ts";

const TOKEN = "123456789:AAFakeFakeFakeFakeFakeFakeFakeFake00"; // invented, the Bot API's shape

describe("alertingConfigFromEnv", () => {
  it("nothing set → alerting off, no problems, safe defaults", () => {
    const c = alertingConfigFromEnv({});
    expect(c.telegram).toBeNull();
    expect(c.healthchecks).toBeNull();
    expect(c.problems).toEqual([]);
    expect(c.pollMs).toBe(2_000);
    expect(c.dedupeMs).toBe(10 * 60_000);
    expect(c.queueMax).toBe(200);
    expect(c.burst).toBe(5);
    expect(c.minIntervalMs).toBe(1_100);
    expect(c.backlogAlertMs).toBe(120_000);
    expect(c.processingAlertMs).toBe(300_000);
    expect(c.feedFreshMs).toBe(60_000);
    expect(c.digestAt).toBe("15:45");
    expect(c.capitalAlertAt).toBe("09:10"); // with no_session: one morning moment, after the 09:05 ritual
    expect(c.capitalAlertUntil).toBe("15:30");
    expect(c.feedGraceMs).toBe(120_000);
  });

  it("token + chat id → Telegram on (default API base)", () => {
    const c = alertingConfigFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "987654321" });
    expect(c.telegram).toEqual({ botToken: TOKEN, chatId: "987654321", apiBase: "https://api.telegram.org" });
    expect(c.problems).toEqual([]);
  });

  it("accepts a negative (group) chat id and an @channel username", () => {
    expect(alertingConfigFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "-1001234567890" }).telegram?.chatId).toBe("-1001234567890");
    expect(alertingConfigFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "@bastrade_alerts" }).telegram?.chatId).toBe("@bastrade_alerts");
  });

  it("half-configured or malformed Telegram → off AND a problem (never a silent no-op)", () => {
    const onlyToken = alertingConfigFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN });
    expect(onlyToken.telegram).toBeNull();
    expect(onlyToken.problems.join(" ")).toMatch(/TELEGRAM_CHAT_ID/);
    const onlyChat = alertingConfigFromEnv({ TELEGRAM_CHAT_ID: "1" });
    expect(onlyChat.telegram).toBeNull();
    expect(onlyChat.problems.join(" ")).toMatch(/TELEGRAM_BOT_TOKEN/);
    const badToken = alertingConfigFromEnv({ TELEGRAM_BOT_TOKEN: "not-a-token", TELEGRAM_CHAT_ID: "1" });
    expect(badToken.telegram).toBeNull();
    expect(badToken.problems.join(" ")).toMatch(/TELEGRAM_BOT_TOKEN/);
    // The problem text never echoes the token itself.
    expect(badToken.problems.join(" ")).not.toContain("not-a-token");
    const badChat = alertingConfigFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "me" });
    expect(badChat.telegram).toBeNull();
    expect(badChat.problems.join(" ")).toMatch(/TELEGRAM_CHAT_ID/);
  });

  it("TELEGRAM_API_BASE overrides the endpoint (mocks); a trailing slash is dropped", () => {
    const c = alertingConfigFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "1", TELEGRAM_API_BASE: "http://127.0.0.1:45678/" });
    expect(c.telegram?.apiBase).toBe("http://127.0.0.1:45678");
  });

  it("Healthchecks: an https ping URL (trailing slash dropped), interval in seconds", () => {
    const c = alertingConfigFromEnv({ HEALTHCHECKS_PING_URL: "https://hc-ping.com/0b6a9c3e-0000-4000-8000-000000000000/", HEALTHCHECKS_INTERVAL_S: "120" });
    expect(c.healthchecks).toEqual({ pingUrl: "https://hc-ping.com/0b6a9c3e-0000-4000-8000-000000000000", intervalMs: 120_000 });
    expect(alertingConfigFromEnv({ HEALTHCHECKS_PING_URL: "https://hc-ping.com/x" }).healthchecks?.intervalMs).toBe(60_000);
  });

  it("Healthchecks: http only to a loopback mock; anything else is refused with a problem", () => {
    expect(alertingConfigFromEnv({ HEALTHCHECKS_PING_URL: "http://127.0.0.1:41000/ping/abc" }).healthchecks?.pingUrl).toBe("http://127.0.0.1:41000/ping/abc");
    const plain = alertingConfigFromEnv({ HEALTHCHECKS_PING_URL: "http://hc-ping.com/abc" });
    expect(plain.healthchecks).toBeNull();
    expect(plain.problems.join(" ")).toMatch(/HEALTHCHECKS_PING_URL/);
    const junk = alertingConfigFromEnv({ HEALTHCHECKS_PING_URL: "hc-ping.com/abc" });
    expect(junk.healthchecks).toBeNull();
    expect(junk.problems.join(" ")).toMatch(/HEALTHCHECKS_PING_URL/);
  });

  it("numeric knobs: blank / junk / too small fall back to the defaults", () => {
    const c = alertingConfigFromEnv({ NOTIFY_POLL_MS: "abc", NOTIFY_DEDUPE_MIN: "0", NOTIFY_QUEUE_MAX: "5", INBOX_BACKLOG_ALERT_S: "1", HEALTHCHECKS_PING_URL: "https://hc-ping.com/x", HEALTHCHECKS_INTERVAL_S: "5" });
    expect(c.pollMs).toBe(2_000);
    expect(c.dedupeMs).toBe(10 * 60_000);
    expect(c.queueMax).toBe(200);
    expect(c.backlogAlertMs).toBe(120_000);
    expect(c.healthchecks?.intervalMs).toBe(60_000);
    const d = alertingConfigFromEnv({ NOTIFY_DEDUPE_MIN: "30", INBOX_BACKLOG_ALERT_S: "180", DIGEST_AT: "16:05", CAPITAL_ALERT_AT: "9:00" });
    expect(d.dedupeMs).toBe(30 * 60_000);
    expect(d.backlogAlertMs).toBe(180_000);
    expect(d.digestAt).toBe("16:05");
    expect(d.capitalAlertAt).toBe("09:00");
    expect(alertingConfigFromEnv({ DIGEST_AT: "25:99" }).digestAt).toBe("15:45");
  });
});

// MCX readiness: every exchange-hour constant R4 uses is configurable; the NSE values are only the
// defaults (an MCX batch passes its own, e.g. a session to 23:30).
describe("exchange-hour settings (NSE defaults, configurable)", () => {
  it("capital window end and feed grace", () => {
    const c = alertingConfigFromEnv({ CAPITAL_ALERT_UNTIL: "23:30", HEALTH_FEED_GRACE_S: "300", DIGEST_AT: "23:45" });
    expect(c.capitalAlertUntil).toBe("23:30");
    expect(c.feedGraceMs).toBe(300_000);
    expect(c.digestAt).toBe("23:45");
    expect(alertingConfigFromEnv({ CAPITAL_ALERT_UNTIL: "nope", HEALTH_FEED_GRACE_S: "-1" })).toMatchObject({ capitalAlertUntil: "15:30", feedGraceMs: 120_000 });
  });

  it("INBOX_BACKLOG_ALERT_S must exceed MAX_ALERT_AGE_S (else a held alert would page): raised + a problem (R4 review LOW-5)", () => {
    const ok = alertingConfigFromEnv({ INBOX_BACKLOG_ALERT_S: "120", MAX_ALERT_AGE_S: "60" });
    expect(ok.backlogAlertMs).toBe(120_000);
    expect(ok.problems).toEqual([]);
    const bad = alertingConfigFromEnv({ INBOX_BACKLOG_ALERT_S: "90", MAX_ALERT_AGE_S: "120" });
    expect(bad.backlogAlertMs).toBe(240_000); // 2 × MAX_ALERT_AGE_S
    expect(bad.problems.join(" ")).toMatch(/INBOX_BACKLOG_ALERT_S.*MAX_ALERT_AGE_S/);
  });

  it("SUPERVISOR_STALE_S (default 60)", () => {
    expect(alertingConfigFromEnv({}).supervisorStaleMs).toBe(60_000);
    expect(alertingConfigFromEnv({ SUPERVISOR_STALE_S: "120" }).supervisorStaleMs).toBe(120_000);
  });

  it("trace prune time and its no-prune-at-boot window", () => {
    expect(maintenanceScheduleFromEnv({})).toEqual({ pruneAtIst: "16:00", marketWindowIst: ["09:00", "16:00"], problems: [] });
    expect(maintenanceScheduleFromEnv({ TRACE_PRUNE_AT: "23:59", TRACE_PRUNE_BLOCKED_IST: "09:00-23:55" })).toEqual({ pruneAtIst: "23:59", marketWindowIst: ["09:00", "23:55"], problems: [] });
    // Malformed or backwards → the NSE defaults.
    expect(maintenanceScheduleFromEnv({ TRACE_PRUNE_AT: "25:00", TRACE_PRUNE_BLOCKED_IST: "16:00-09:00" })).toMatchObject({ pruneAtIst: "16:00", marketWindowIst: ["09:00", "16:00"] });
  });
});

// R4 review round 2 — a WELL-FORMED but wrong value must never silently switch a page off: it falls
// back to the default AND is reported (P1 alerting_misconfigured in the dashboard).
describe("well-formed but wrong settings fall back + are reported", () => {
  it("CAPITAL_ALERT_UNTIL at or before CAPITAL_ALERT_AT (the page could never fire) → both defaults + a problem", () => {
    const c = alertingConfigFromEnv({ CAPITAL_ALERT_AT: "15:00", CAPITAL_ALERT_UNTIL: "14:00" });
    expect([c.capitalAlertAt, c.capitalAlertUntil]).toEqual(["09:10", "15:30"]);
    expect(c.problems.join(" ")).toMatch(/CAPITAL_ALERT_UNTIL.*CAPITAL_ALERT_AT/);
    expect(alertingConfigFromEnv({ CAPITAL_ALERT_AT: "10:00", CAPITAL_ALERT_UNTIL: "10:00" }).capitalAlertAt).toBe("09:10");
    expect(alertingConfigFromEnv({ CAPITAL_ALERT_AT: "09:00", CAPITAL_ALERT_UNTIL: "12:00" }).problems).toEqual([]);
  });

  it("NO_SESSION_ALERT_AT after the 09:15 open (or past the 15:30 day end) → 09:10 + a problem, in BOTH the session config and the alerting problems", () => {
    for (const bad of ["16:00", "15:30", "10:00"]) {
      expect(r3aConfigFromEnv({ NO_SESSION_ALERT_AT: bad }).noSessionAlertAt).toBe("09:10");
      expect(alertingConfigFromEnv({ NO_SESSION_ALERT_AT: bad }).problems.join(" ")).toMatch(/NO_SESSION_ALERT_AT/);
    }
    for (const ok of ["08:50", "09:15"]) {
      expect(r3aConfigFromEnv({ NO_SESSION_ALERT_AT: ok }).noSessionAlertAt).toBe(ok);
      expect(alertingConfigFromEnv({ NO_SESSION_ALERT_AT: ok }).problems).toEqual([]);
    }
  });

  it("F1: an EARLY NO_SESSION_ALERT_AT (before max(AUTO_MINT_AT, 08:00)) would page at night and use up the day's page → 09:10 + a problem", () => {
    for (const bad of ["06:00", "00:05", "08:30"]) {
      expect(r3aConfigFromEnv({ NO_SESSION_ALERT_AT: bad }).noSessionAlertAt).toBe("09:10");
      expect(alertingConfigFromEnv({ NO_SESSION_ALERT_AT: bad }).problems.join(" ")).toMatch(/NO_SESSION_ALERT_AT/);
    }
    // The bound follows AUTO_MINT_AT (never below 08:00).
    expect(r3aConfigFromEnv({ NO_SESSION_ALERT_AT: "08:30", AUTO_MINT_AT: "08:00" }).noSessionAlertAt).toBe("08:30");
    expect(r3aConfigFromEnv({ NO_SESSION_ALERT_AT: "07:59", AUTO_MINT_AT: "07:00" }).noSessionAlertAt).toBe("09:10");
    expect(alertingConfigFromEnv({ NO_SESSION_ALERT_AT: "08:45" }).problems).toEqual([]);
  });

  it("upper bounds: a huge grace / backlog / freshness / supervisor threshold would disable the check → default + a problem", () => {
    const c = alertingConfigFromEnv({ HEALTH_FEED_GRACE_S: "999999", INBOX_BACKLOG_ALERT_S: "999999", HEALTH_FEED_FRESH_S: "999999", SUPERVISOR_STALE_S: "999999", INBOX_PROCESSING_ALERT_S: "999999" });
    expect(c.feedGraceMs).toBe(120_000);
    expect(c.backlogAlertMs).toBe(120_000);
    expect(c.feedFreshMs).toBe(60_000);
    expect(c.supervisorStaleMs).toBe(60_000);
    expect(c.processingAlertMs).toBe(300_000);
    for (const k of ["HEALTH_FEED_GRACE_S", "INBOX_BACKLOG_ALERT_S", "HEALTH_FEED_FRESH_S", "SUPERVISOR_STALE_S", "INBOX_PROCESSING_ALERT_S"]) expect(c.problems.join(" ")).toContain(k);
    const atCap = alertingConfigFromEnv({ HEALTH_FEED_GRACE_S: "1800", INBOX_BACKLOG_ALERT_S: "900", HEALTH_FEED_FRESH_S: "900", SUPERVISOR_STALE_S: "900" });
    expect(atCap.problems).toEqual([]);
    expect(atCap.feedGraceMs).toBe(1_800_000);
  });

  it("TRACE_PRUNE_AT inside the no-prune window (a DELETE during trading) → 16:00 + a problem", () => {
    const m = maintenanceScheduleFromEnv({ TRACE_PRUNE_AT: "10:30" });
    expect(m.pruneAtIst).toBe("16:00");
    expect(m.problems.join(" ")).toMatch(/TRACE_PRUNE_AT/);
    expect(alertingConfigFromEnv({ TRACE_PRUNE_AT: "10:30" }).problems.join(" ")).toMatch(/TRACE_PRUNE_AT/);
    // A window that contains the 16:00 default too (a long session): the fallback is the window's end.
    expect(maintenanceScheduleFromEnv({ TRACE_PRUNE_AT: "22:00", TRACE_PRUNE_BLOCKED_IST: "09:00-23:55" }).pruneAtIst).toBe("23:55");
    expect(maintenanceScheduleFromEnv({ TRACE_PRUNE_BLOCKED_IST: "09:00-23:55" })).toEqual({ pruneAtIst: "23:55", marketWindowIst: ["09:00", "23:55"], problems: [] });
  });
});
