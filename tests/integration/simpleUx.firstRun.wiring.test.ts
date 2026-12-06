// Simple-UX (Dec 2026) — the production boot (wireApp with firstRunDefaults) applies the first-run
// defaults to a brand-new database; without the flag (every other test) the old defaults stand.

import { describe, it, expect } from "bun:test";
import { wireApp } from "../../src/bootstrap.ts";
import { buildResolver } from "../../src/broker/instruments.ts";
import { futuresSettingsRepo, settingsRepo } from "../../src/store/repositories.ts";

function wire(firstRunDefaults?: boolean) {
  return wireApp({
    dbPath: ":memory:",
    auth: { password: "pw", sessionSecret: "s".repeat(32) },
    angel: { apiKey: "k", clientCode: "C", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9" },
    resolver: buildResolver([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" }]),
    inbox: { autoStart: false },
    rest: { orderTimeoutMs: 300, readTimeoutMs: 300 },
    ...(firstRunDefaults !== undefined ? { firstRunDefaults } : {}),
  });
}

describe("wireApp first-run defaults", () => {
  it("firstRunDefaults: a new database boots with futures configured, the kill switch armed and max open 1", () => {
    const wired = wire(true);
    expect(settingsRepo.get(wired.db)).toMatchObject({ killSwitch: true, maxOpenPositions: 1, maxDailyLoss: 15_000, globalPaperMode: true });
    expect(futuresSettingsRepo.get(wired.db)).toMatchObject({ futLeverageCap: 5, maxRiskPerTrade: 7000, futLastEntry: "15:00", futExpiryCutoff: "14:30" });
    wired.tracer.stop();
    wired.db.close();
  });

  it("without the flag the schema defaults stand (kill switch disarmed, futures not configured)", () => {
    const wired = wire();
    expect(settingsRepo.get(wired.db)).toMatchObject({ killSwitch: false, maxOpenPositions: 5, maxDailyLoss: 0 });
    expect(futuresSettingsRepo.get(wired.db)).toEqual({});
    wired.tracer.stop();
    wired.db.close();
  });
});
