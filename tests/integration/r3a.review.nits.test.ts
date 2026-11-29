// R3a review nits: N2 (overlapping swaps never apply an older session last), the gateway-only code
// set for the protective re-place, the reversed-word credential message, and the session_dead hold.

import { describe, it, expect } from "bun:test";
import { FeedManager } from "../../src/broker/feedManager.ts";
import { isCredentialError, SessionManager } from "../../src/broker/sessionManager.ts";
import { openDb } from "../../src/store/db.ts";
import { angelSessionRepo, settingsRepo } from "../../src/store/repositories.ts";
import { waitFor } from "../helpers/mockAngelWs.ts";

describe("N2 — overlapping session swaps: the newest session always wins", () => {
  it("a slow first swap (its LTP handshake delayed) never re-applies the OLDER token after the newer one (d.test)", async () => {
    const ord: string[] = [];
    const ltp: string[] = [];
    let ltpN = 0;
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req, s) {
        const u = new URL(req.url);
        if (u.pathname === "/ltp") {
          ltp.push(req.headers.get("authorization") ?? "");
          if (++ltpN === 1) await Bun.sleep(400);
        }
        if (u.pathname === "/ord") ord.push(req.headers.get("authorization") ?? "");
        if (s.upgrade(req)) return undefined;
        return new Response("x", { status: 400 });
      },
      websocket: { message() {} },
    });
    let cur = { jwtToken: "j1", feedToken: "f1", generatedAt: "2026-11-30T03:00:00.000Z" };
    const fm = new FeedManager({
      ltpUrl: `ws://127.0.0.1:${srv.port}/ltp`,
      orderUpdateUrl: `ws://127.0.0.1:${srv.port}/ord`,
      apiKey: "k",
      clientCode: "c",
      session: () => cur,
      subscriptions: () => [{ symbol: "A", token: "1" }],
      orderUpdateBroker: { emitOrderUpdate() {} },
    });
    try {
      const p1 = fm.applySession(cur);
      await Bun.sleep(50);
      cur = { jwtToken: "j2", feedToken: "f2", generatedAt: "2026-11-30T03:00:00.000Z" }; // same stamp: order decides
      await fm.applySession(cur);
      await p1;
      await Bun.sleep(300);
      expect(ord.at(-1)).toBe("Bearer j2");
      expect(ord).not.toContain("Bearer j1");
      await waitFor(() => ltp.at(-1) === "j2", 2000);
      expect(fm.health().orderUpdates.state).toBe("open");
    } finally {
      fm.stop();
      srv.stop(true);
    }
  });

  it("an applySession for a session OLDER than the current one is dropped", async () => {
    const ord: string[] = [];
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, s) {
        if (new URL(req.url).pathname === "/ord") ord.push(req.headers.get("authorization") ?? "");
        if (s.upgrade(req)) return undefined;
        return new Response("x", { status: 400 });
      },
      websocket: { message() {} },
    });
    const newer = { jwtToken: "j2", feedToken: "f2", generatedAt: "2026-11-30T04:00:00.000Z" };
    const fm = new FeedManager({
      ltpUrl: `ws://127.0.0.1:${srv.port}/ltp`,
      orderUpdateUrl: `ws://127.0.0.1:${srv.port}/ord`,
      apiKey: "k",
      clientCode: "c",
      session: () => newer,
      subscriptions: () => [],
      orderUpdateBroker: { emitOrderUpdate() {} },
    });
    try {
      await fm.applySession(newer);
      await fm.applySession({ jwtToken: "j1", feedToken: "f1", generatedAt: "2026-11-30T03:00:00.000Z" });
      await Bun.sleep(150);
      expect(ord).toEqual(["Bearer j2"]);
    } finally {
      fm.stop();
      srv.stop(true);
    }
  });
});

describe("credential messages", () => {
  it("Angel's documented 'Login Id or password is invalid' (reversed word order) is a credential error", () => {
    expect(isCredentialError(new Error("Login Id or password is invalid"))).toBe(true);
    expect(isCredentialError(new Error("MPIN is incorrect"))).toBe(true);
    expect(isCredentialError(new Error("Something Went Wrong, Please Try After Sometime"))).toBe(false);
    expect(isCredentialError(new Error("Invalid Token"))).toBe(false);
  });
});

describe("hold reason — session_dead vs session_reminting", () => {
  const at = (ist: string) => new Date(Date.parse(`2026-11-30T${ist}:00.000+05:30`));
  function mgr(over: Record<string, unknown> = {}) {
    const db = openDb(":memory:");
    settingsRepo.ensureDefault(db);
    angelSessionRepo.set(db, { jwtToken: "jwt-0", feedToken: "f", generatedAt: at("09:00").toISOString() });
    let n = 0;
    return new SessionManager({
      db,
      now: () => at("10:00"),
      login: async () => {
        n += 1;
        throw Object.assign(new Error("Something Went Wrong"), { errorcode: "AB1004" });
      },
      retry: { baseMs: 1000, capMs: 1000, random: () => 0 },
      ...over,
    } as ConstructorParameters<typeof SessionManager>[0]);
  }

  it("a re-mint owed (it WILL be retried) → session_reminting", async () => {
    const m = mgr();
    await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" });
    expect(m.unusableReason()).toBe("session_reminting");
  });

  it("re-mint disabled → session_dead", async () => {
    const m = mgr({ remint: { enabled: false } });
    await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" });
    expect(m.unusableReason()).toBe("session_dead");
  });

  it("the attempt cap reached → session_dead", async () => {
    const m = mgr({ maxAttemptsPerDay: 1 });
    await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" });
    expect(m.unusableReason()).toBe("session_dead");
  });

  it("credentials rejected → session_dead", async () => {
    const m = mgr({
      login: async () => {
        throw new Error("Login Id or password is invalid");
      },
    });
    await m.reportAuthError({ code: "AG8001", path: "/x", jwt: "jwt-0" });
    expect(m.unusableReason()).toBe("session_dead");
  });

  it("a usable session → null", () => {
    expect(mgr().unusableReason()).toBeNull();
  });
});
