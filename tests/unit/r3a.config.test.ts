// Wave 2 R3a — session / feed / scrip-master settings from the environment, with safe defaults.
// AUTO_MINT_SESSION is Prince's decision: OFF unless set.

import { describe, it, expect } from "bun:test";
import { r3aConfigFromEnv } from "../../src/config.ts";

describe("r3aConfigFromEnv", () => {
  it("defaults: auto-mint OFF at 08:45; re-mint ON (60 s cooldown, 3/day); 08:30 refresh; feeds required for live", () => {
    expect(r3aConfigFromEnv({})).toEqual({
      autoMintSession: false,
      autoMintAt: "08:45",
      autoRemintSession: true,
      remintCooldownMs: 60_000,
      remintMaxPerDay: 3,
      mintMaxAttemptsPerDay: 5,
      authRequeueEntry: true,
      noSessionAlertAt: "09:10",
      scripRefreshEnabled: true,
      scripRefreshAt: "08:30",
      feedNoTickReconnectMs: 15_000,
      feedStaleAlertMs: 30_000,
      orderUpdatesDownAlertMs: 60_000,
      liveRequiresFeeds: true,
      liveFreshTickMs: 10_000,
      holdLiveOnMissingLtp: true,
    });
  });

  it("parses overrides; a malformed HH:MM falls back to the default", () => {
    const c = r3aConfigFromEnv({
      AUTO_MINT_SESSION: "1",
      AUTO_MINT_AT: "08:40",
      AUTO_REMINT_SESSION: "0",
      SESSION_REMINT_COOLDOWN_MS: "120000",
      SESSION_REMINT_MAX_PER_DAY: "1",
      SESSION_MINT_MAX_ATTEMPTS_PER_DAY: "2",
      AUTH_REQUEUE_ENTRY: "0",
      SCRIP_REFRESH_AT: "25:99",
      SCRIP_REFRESH_ENABLED: "0",
      FEED_NO_TICK_RECONNECT_MS: "20000",
      LIVE_REQUIRES_FEEDS: "0",
      HOLD_LIVE_ON_MISSING_LTP: "0",
    });
    expect(c.autoMintSession).toBe(true);
    expect(c.autoMintAt).toBe("08:40");
    expect(c.autoRemintSession).toBe(false);
    expect(c.remintCooldownMs).toBe(120_000);
    expect(c.remintMaxPerDay).toBe(1);
    expect(c.mintMaxAttemptsPerDay).toBe(2);
    expect(c.authRequeueEntry).toBe(false);
    expect(c.scripRefreshAt).toBe("08:30");
    expect(c.scripRefreshEnabled).toBe(false);
    expect(c.feedNoTickReconnectMs).toBe(20_000);
    expect(c.liveRequiresFeeds).toBe(false);
    expect(c.holdLiveOnMissingLtp).toBe(false);
  });

  it("AUTO_MINT_SESSION accepts true/1 only; anything else is OFF", () => {
    expect(r3aConfigFromEnv({ AUTO_MINT_SESSION: "true" }).autoMintSession).toBe(true);
    expect(r3aConfigFromEnv({ AUTO_MINT_SESSION: "yes" }).autoMintSession).toBe(false);
  });
});
