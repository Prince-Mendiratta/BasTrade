// Wave 2 R3a — SessionManager (audit 05 R09, §4.4): today-only validity, single-flight re-mint on a
// session error, no re-mint loops (cooldown + daily cap + backoff, each with a P1), the optional
// AUTO_MINT_SESSION morning mint (default OFF — Prince's decision), and NEVER the capital confirm.

import { describe, it, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { angelSessionRepo, dayStateRepo, settingsRepo } from "../../src/store/repositories.ts";
import { SessionManager, type SessionManagerDeps } from "../../src/broker/sessionManager.ts";

// Mon 30 Nov 2026. IST = UTC + 5:30.
const at = (ist: string, date = "2026-11-30") => new Date(Date.parse(`${date}T${ist}:00.000+05:30`));

let db: Database;
let clock: Date;
let logins: number;
let failLogins: number;
let alerts: { kind: string; payload: Record<string, unknown> }[];
let swapped: { jwt: string; reason: string }[];

beforeEach(() => {
  db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  clock = at("10:00");
  logins = 0;
  failLogins = 0;
  alerts = [];
  swapped = [];
});

function mgr(over: Partial<SessionManagerDeps> = {}): SessionManager {
  return new SessionManager({
    db,
    now: () => clock,
    login: async () => {
      logins += 1;
      await Bun.sleep(5);
      if (failLogins > 0) {
        failLogins -= 1;
        throw new Error("login failed (bad TOTP)");
      }
      return { jwtToken: `jwt-${logins}`, feedToken: `feed-${logins}`, generatedAt: new Date(0).toISOString() };
    },
    onSession: (s, reason) => {
      swapped.push({ jwt: s.jwtToken, reason });
    },
    alert: (kind, payload) => alerts.push({ kind, payload }),
    retry: { baseMs: 1000, capMs: 8000, random: () => 0 },
    ...over,
  });
}
const kinds = () => alerts.map((a) => a.kind);
const seed = (jwt: string, generatedAt: Date) => angelSessionRepo.set(db, { jwtToken: jwt, feedToken: "f", generatedAt: generatedAt.toISOString() });

describe("SessionManager — validity", () => {
  it("no row → no session; a row from an earlier IST day → not valid; today's row → valid", () => {
    const m = mgr();
    expect(m.current()).toBeNull();
    seed("old", at("16:00", "2026-11-27"));
    expect(m.current()).toBeNull();
    expect(m.isValidToday()).toBe(false);
    // 00:10 IST today is 18:40 UTC yesterday — the IST date decides, not the UTC date.
    seed("today", at("00:10"));
    expect(m.current()?.jwtToken).toBe("today");
    expect(m.jwt()).toBe("today");
  });

  it("jwt() is empty when the session is from an earlier day (no dead token is ever sent)", () => {
    seed("old", at("16:00", "2026-11-29"));
    expect(mgr().jwt()).toBe("");
  });
});

describe("SessionManager — mint", () => {
  it("persists the tokens stamped with the manager's clock and hot-swaps them (onSession)", async () => {
    const m = mgr();
    const s = await m.mint("manual");
    expect(s.jwtToken).toBe("jwt-1");
    expect(angelSessionRepo.get(db)).toEqual({ jwtToken: "jwt-1", feedToken: "feed-1", generatedAt: clock.toISOString() });
    expect(swapped).toEqual([{ jwt: "jwt-1", reason: "manual" }]);
  });

  it("NEVER confirms capital: a mint (any reason) leaves today's capital unconfirmed", async () => {
    const m = mgr({ autoMint: { enabled: true, atIst: "08:45" } });
    dayStateRepo.ensureToday(db, "2026-11-30");
    await m.mint("auto");
    clock = at("12:00");
    await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-1" });
    expect(logins).toBe(2);
    expect(dayStateRepo.get(db, "2026-11-30")!.capitalConfirmed).toBe(false);
  });

  it("an onSession hook that throws does not fail the mint", async () => {
    const m = mgr({
      onSession: () => {
        throw new Error("feed swap failed");
      },
    });
    await expect(m.mint("manual")).resolves.toBeDefined();
  });
});

describe("SessionManager — re-mint on a session error", () => {
  it("single-flight: five concurrent auth errors → ONE login; all callers see a fresh session", async () => {
    seed("jwt-0", at("09:00"));
    const m = mgr();
    const rs = await Promise.all(Array.from({ length: 5 }, () => m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" })));
    expect(rs).toEqual([true, true, true, true, true]);
    expect(logins).toBe(1);
    expect(swapped).toEqual([{ jwt: "jwt-1", reason: "remint" }]);
    expect(m.status().remintsToday).toBe(1);
  });

  it("an auth error from a call that carried an OLDER jwt → true at once (already re-minted), no login", async () => {
    seed("jwt-0", at("09:00"));
    const m = mgr();
    await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" });
    clock = at("10:05");
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" })).toBe(true);
    expect(logins).toBe(1);
  });

  it("no loop: the FRESH token rejected inside the cooldown → no immediate login, P1, retried after backoff by tick()", async () => {
    seed("jwt-0", at("09:00"));
    const m = mgr({ remint: { cooldownMs: 60_000 } });
    await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" });
    expect(logins).toBe(1);
    clock = new Date(clock.getTime() + 5_000);
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-1" })).toBe(false);
    expect(logins).toBe(1);
    expect(kinds()).toContain("session_rejected_after_mint");
    await m.tick(); // still inside the backoff
    expect(logins).toBe(1);
    clock = new Date(clock.getTime() + 61_000);
    await m.tick();
    expect(logins).toBe(2);
  });

  it("a daily cap: after maxPerDay re-mints the next is refused with P1 session_remint_exhausted; a new day resets it", async () => {
    seed("jwt-0", at("09:00"));
    const m = mgr({ remint: { cooldownMs: 0, maxPerDay: 2 } });
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" })).toBe(true);
    clock = at("11:00");
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-1" })).toBe(true);
    clock = at("12:00");
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-2" })).toBe(false);
    expect(logins).toBe(2);
    expect(kinds()).toContain("session_remint_exhausted");
    clock = at("10:00", "2026-12-01");
    seed("jwt-9", at("09:00", "2026-12-01"));
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-9" })).toBe(true);
  });

  it("a failed re-mint → P1 session_mint_failed and backoff; errors meanwhile do not log in; tick() retries", async () => {
    seed("jwt-0", at("09:00"));
    failLogins = 1;
    const m = mgr();
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" })).toBe(false);
    expect(kinds()).toContain("session_mint_failed");
    expect(logins).toBe(1);
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" })).toBe(false);
    expect(logins).toBe(1);
    clock = new Date(clock.getTime() + 1_000);
    await m.tick();
    expect(logins).toBe(2);
    expect(m.isValidToday()).toBe(true);
  });

  it("no session minted today and AUTO_MINT off → never creates the day's first session (P1, false)", async () => {
    seed("old", at("15:00", "2026-11-27"));
    const m = mgr();
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "old" })).toBe(false);
    expect(logins).toBe(0);
    expect(kinds()).toContain("session_auth_error");
  });

  it("re-mint disabled (AUTO_REMINT_SESSION=0) → P1 only, no login", async () => {
    seed("jwt-0", at("09:00"));
    const m = mgr({ remint: { enabled: false } });
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" })).toBe(false);
    expect(logins).toBe(0);
    expect(kinds()).toContain("session_auth_error");
  });
});

describe("SessionManager — scheduled auto-mint (AUTO_MINT_SESSION, default OFF)", () => {
  it("default OFF: a trading-day tick after 08:45 does not log in", async () => {
    clock = at("08:50");
    const m = mgr();
    await m.tick();
    expect(logins).toBe(0);
    expect(m.status().autoMint).toBe(false);
  });

  it("ON: nothing before 08:45; mints at 08:45; idle once today's session exists", async () => {
    const m = mgr({ autoMint: { enabled: true, atIst: "08:45" } });
    clock = at("08:44");
    await m.tick();
    expect(logins).toBe(0);
    clock = at("08:45");
    await m.tick();
    expect(logins).toBe(1);
    expect(swapped[0]!.reason).toBe("auto");
    clock = at("08:46");
    await m.tick();
    expect(logins).toBe(1);
  });

  it("ON: catches up at boot (11:00, no session today), but not after the close, on a weekend or a holiday", async () => {
    clock = at("11:00");
    await mgr({ autoMint: { enabled: true, atIst: "08:45" } }).tick();
    expect(logins).toBe(1);
    angelSessionRepo.clear(db);
    clock = at("15:45");
    await mgr({ autoMint: { enabled: true, atIst: "08:45" } }).tick();
    clock = at("10:00", "2026-11-28"); // Saturday
    await mgr({ autoMint: { enabled: true, atIst: "08:45" } }).tick();
    clock = at("10:00", "2026-12-25");
    await mgr({ autoMint: { enabled: true, atIst: "08:45" }, isTradingDay: (d) => d !== "2026-12-25" }).tick();
    expect(logins).toBe(1);
  });

  it("ON: a failing morning mint is retried with backoff until it succeeds", async () => {
    failLogins = 2;
    clock = at("08:45");
    const m = mgr({ autoMint: { enabled: true, atIst: "08:45" } });
    await m.tick(); // fails → backoff 1 s
    await m.tick(); // inside backoff: no attempt
    expect(logins).toBe(1);
    clock = new Date(clock.getTime() + 1_000);
    await m.tick(); // fails → backoff 2 s
    clock = new Date(clock.getTime() + 2_000);
    await m.tick(); // succeeds
    expect(logins).toBe(3);
    expect(m.isValidToday()).toBe(true);
    expect(kinds().filter((k) => k === "session_mint_failed").length).toBeGreaterThanOrEqual(1);
  });

  it("P1 no_session once at 09:10 on a trading day without a session (whatever the auto-mint flag)", async () => {
    const m = mgr();
    clock = at("09:09");
    await m.tick();
    expect(kinds()).not.toContain("no_session");
    clock = at("09:10");
    await m.tick();
    clock = at("09:30");
    await m.tick();
    expect(kinds().filter((k) => k === "no_session").length).toBe(1);
  });

  it("start()/stop() drive tick() on a timer (unref'd) and stop cleanly", async () => {
    const m = mgr({ autoMint: { enabled: true, atIst: "08:45" } });
    m.start(5);
    await Bun.sleep(40);
    m.stop();
    expect(logins).toBe(1);
  });
});

describe("SessionManager — usable (the live-entry readiness input)", () => {
  it("not usable while a re-mint is in flight or owed (a failed re-mint), usable again after it", async () => {
    seed("jwt-0", at("09:00"));
    failLogins = 1;
    const m = mgr();
    expect(m.isUsable()).toBe(true);
    const p = m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" });
    expect(m.isUsable()).toBe(false); // minting
    await p;
    expect(m.isUsable()).toBe(false); // owed (the login failed)
    clock = new Date(clock.getTime() + 1_000);
    await m.tick();
    expect(m.isUsable()).toBe(true);
  });
});

describe("R3a review H2 — automatic logins are bounded per day; bad credentials stop them at once", () => {
  const generic = Object.assign(new Error("Something Went Wrong, Please Try After Sometime"), { errorcode: "AB1004" });

  it("a re-mint that keeps failing makes at most maxAttemptsPerDay logins over 200 minutes (P1 once)", async () => {
    seed("j0", at("09:00"));
    const m = mgr({
      login: async () => {
        logins += 1;
        throw generic;
      },
      retry: { baseMs: 1000, capMs: 300_000, random: () => 0.5 },
    });
    await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "j0" });
    for (let i = 0; i < 200; i++) {
      clock = new Date(clock.getTime() + 60_000);
      await m.tick();
    }
    expect(logins).toBe(5);
    expect(kinds().filter((k) => k === "session_mint_attempts_exhausted").length).toBe(1);
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "j0" })).toBe(false);
    expect(logins).toBe(5);
  });

  it("a failing auto-mint from 08:45 to 15:30 makes at most maxAttemptsPerDay logins", async () => {
    clock = at("08:45");
    const m = mgr({
      autoMint: { enabled: true, atIst: "08:45" },
      login: async () => {
        logins += 1;
        throw generic;
      },
      retry: { baseMs: 5000, capMs: 300_000, random: () => 0.5 },
    });
    for (let i = 0; i < 400; i++) {
      clock = new Date(clock.getTime() + 60_000);
      await m.tick();
    }
    expect(logins).toBe(5);
  });

  it("successful automatic logins count too (attempts, not failures)", async () => {
    seed("jwt-0", at("09:00"));
    const m = mgr({ remint: { cooldownMs: 0, maxPerDay: 100 }, maxAttemptsPerDay: 2 });
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" })).toBe(true);
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-1" })).toBe(true);
    expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-2" })).toBe(false);
    expect(logins).toBe(2);
  });

  for (const [what, err] of [
    ["an invalid-TOTP message", new Error("Invalid totp")],
    ["AB1000 (invalid credentials)", Object.assign(new Error("Invalid Email Or Password"), { errorcode: "AB1000" })],
    ["an invalid-MPIN message", new Error("Invalid mpin")],
  ] as const) {
    it(`${what} → stop at once: manual-only for the day, P1 session_credentials_rejected`, async () => {
      seed("jwt-0", at("09:00"));
      let fail = true;
      const m = mgr({
        autoMint: { enabled: true, atIst: "08:45" },
        login: async () => {
          logins += 1;
          if (fail) throw err;
          return { jwtToken: `jwt-${logins}`, feedToken: "f", generatedAt: "" };
        },
      });
      expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" })).toBe(false);
      expect(logins).toBe(1);
      expect(kinds()).toContain("session_credentials_rejected");
      for (let i = 0; i < 30; i++) {
        clock = new Date(clock.getTime() + 60_000);
        await m.tick();
      }
      expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" })).toBe(false);
      expect(logins).toBe(1);
      expect(m.status().manualOnly).toBe(true);
      // The trader fixes the credentials and presses Generate Session: automatic re-mints resume.
      fail = false;
      await m.mint("manual");
      expect(m.status().manualOnly).toBe(false);
      clock = new Date(clock.getTime() + 120_000);
      expect(await m.reportAuthError({ code: "AG8001", path: "/x", jwt: `jwt-${logins}` })).toBe(true);
    });
  }
});
