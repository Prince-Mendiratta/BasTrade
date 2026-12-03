// T1 — the sim-time guard: simulated time may only ever run against a loopback angel-sim, never
// against Angel, production, the production DB / caches, or a production port.

import { describe, it, expect } from "bun:test";
import { simSafetyViolations, assertSimSafe, parseSafePort } from "../../src/sim/guard.ts";

const SAFE: Record<string, string> = {
  BASTRADE_INSTANCE: "test",
  ANGEL_REST_BASE_URL: "http://127.0.0.1:41001",
  ANGEL_WS_URL: "ws://127.0.0.1:41002/smart-stream",
  ANGEL_ORDER_UPDATE_URL: "ws://127.0.0.1:41003/smart-order-update",
  ANGEL_INSTRUMENT_MASTER_URL: "http://127.0.0.1:41001/OpenAPI_File/files/OpenAPIScripMaster.json",
  ANGEL_INSTRUMENT_MASTER_CACHE_PATH: "/tmp/sim-x/scripmaster.json",
  DB_PATH: "/tmp/sim-x/bastrade.db",
  PORT: "41004",
};

describe("simSafetyViolations", () => {
  it("accepts a fully loopback, non-prod sim environment", () => {
    expect(simSafetyViolations(SAFE)).toEqual([]);
    expect(() => assertSimSafe(SAFE)).not.toThrow();
    expect(simSafetyViolations({ ...SAFE, BASTRADE_INSTANCE: "dev", ANGEL_WS_URL: "ws://localhost:41002" })).toEqual([]);
  });

  it("refuses a prod (or unset — fail-safe prod) instance", () => {
    expect(simSafetyViolations({ ...SAFE, BASTRADE_INSTANCE: "prod" }).join()).toContain("BASTRADE_INSTANCE");
    const { BASTRADE_INSTANCE: _, ...noInstance } = SAFE;
    expect(simSafetyViolations(noInstance).join()).toContain("BASTRADE_INSTANCE");
  });

  for (const key of ["ANGEL_REST_BASE_URL", "ANGEL_WS_URL", "ANGEL_ORDER_UPDATE_URL", "ANGEL_INSTRUMENT_MASTER_URL"]) {
    it(`refuses ${key} unset (the default is the production Angel URL), Angel, prod or non-loopback`, () => {
      const { [key]: _, ...unset } = SAFE;
      expect(simSafetyViolations(unset).join()).toContain(key);
      for (const bad of [
        "https://apiconnect.angelone.in",
        "wss://smartapisocket.angelone.in/smart-stream",
        "wss://tns.angelone.in/smart-order-update",
        "https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json",
        "https://bastrade.princem.si",
        "http://20.219.30.202:41001",
        "http://10.0.0.4:41001",
        "http://127.0.0.1:8080",
        "http://127.0.0.1:3000",
        "http://127.0.0.1:8787",
        "not a url",
      ]) {
        expect(simSafetyViolations({ ...SAFE, [key]: bad }).join()).toContain(key);
      }
    });
  }

  it("refuses the production DB, the production scrip-master cache, and production ports", () => {
    const { DB_PATH: _d, ...noDb } = SAFE;
    expect(simSafetyViolations(noDb).join()).toContain("DB_PATH");
    expect(simSafetyViolations({ ...SAFE, DB_PATH: "./data/bastrade.db" }).join()).toContain("DB_PATH");
    expect(simSafetyViolations({ ...SAFE, DB_PATH: "/home/prince/BasTrade/data/bastrade.db" }).join()).toContain("DB_PATH");
    const { ANGEL_INSTRUMENT_MASTER_CACHE_PATH: _c, ...noCache } = SAFE;
    expect(simSafetyViolations(noCache).join()).toContain("ANGEL_INSTRUMENT_MASTER_CACHE_PATH");
    expect(simSafetyViolations({ ...SAFE, ANGEL_INSTRUMENT_MASTER_CACHE_PATH: "./data/scripmaster.json" }).join()).toContain(
      "ANGEL_INSTRUMENT_MASTER_CACHE_PATH",
    );
    const { PORT: _p, ...noPort } = SAFE;
    expect(simSafetyViolations(noPort).join()).toContain("PORT");
    for (const p of ["8080", "80", "443", "3000", "8787"]) expect(simSafetyViolations({ ...SAFE, PORT: p }).join()).toContain("PORT");
  });

  it("refuses recorders writing into the default (production) recordings dir", () => {
    expect(simSafetyViolations({ ...SAFE, RECORDER_ENABLED: "1" }).join()).toContain("RECORDER_DIR");
    expect(simSafetyViolations({ ...SAFE, RECORDER_ENABLED: "1", RECORDER_DIR: "./data/recordings" }).join()).toContain("RECORDER_DIR");
    expect(simSafetyViolations({ ...SAFE, RECORDER_ENABLED: "1", RECORDER_DIR: "/tmp/sim-x/rec" })).toEqual([]);
  });

  it("assertSimSafe throws a message listing every violation", () => {
    expect(() => assertSimSafe({})).toThrow(/sim clock refused[\s\S]*BASTRADE_INSTANCE[\s\S]*ANGEL_REST_BASE_URL/);
  });

  it("PORT is parsed the way config.ts parses it: every alias of a production port is refused (review)", () => {
    for (const alias of ["08080", "0x1F90", "8080.0", " 8080 ", "8.08e3", "0080", "0443", "3000.0", "0x2253"]) {
      expect(simSafetyViolations({ ...SAFE, PORT: alias }).join()).toContain("PORT");
    }
    for (const bad of ["1023", "0", "70000", "-1", "41004.5", "abc", ""]) {
      expect(simSafetyViolations({ ...SAFE, PORT: bad }).join()).toContain("PORT");
    }
    expect(simSafetyViolations({ ...SAFE, PORT: "41004" })).toEqual([]);
  });

  it("parseSafePort: an integer 1024–65535 that is not a production port, else null", () => {
    expect(parseSafePort("41004")).toBe(41004);
    expect(parseSafePort("08080")).toBeNull();
    expect(parseSafePort("0x1F90")).toBeNull();
    expect(parseSafePort("8080.0")).toBeNull();
    expect(parseSafePort("1024")).toBe(1024);
    expect(parseSafePort("65535")).toBe(65535);
    expect(parseSafePort("65536")).toBeNull();
    expect(parseSafePort(undefined)).toBeNull();
  });

  it("BIND_HOST must be loopback (unset, 127.0.0.1 or ::1)", () => {
    expect(simSafetyViolations({ ...SAFE, BIND_HOST: "127.0.0.1" })).toEqual([]);
    expect(simSafetyViolations({ ...SAFE, BIND_HOST: "::1" })).toEqual([]);
    // N-b — checked UNTRIMMED, exactly as config.ts hands it to Bun.serve
    for (const bad of ["0.0.0.0", "::", "10.0.0.4", "20.219.30.202", "bastrade.princem.si", "", " 127.0.0.1", "127.0.0.1 ", "::1\n"]) {
      expect(simSafetyViolations({ ...SAFE, BIND_HOST: bad }).join()).toContain("BIND_HOST");
    }
  });

  it("refuses alerting integrations (TELEGRAM_*, HEALTHCHECKS*) in a sim environment (R4 readiness)", () => {
    expect(simSafetyViolations({ ...SAFE, TELEGRAM_BOT_TOKEN: "x" }).join()).toContain("TELEGRAM_BOT_TOKEN");
    expect(simSafetyViolations({ ...SAFE, TELEGRAM_CHAT_ID: "1" }).join()).toContain("TELEGRAM_CHAT_ID");
    expect(simSafetyViolations({ ...SAFE, HEALTHCHECKS_URL: "https://hc-ping.com/x" }).join()).toContain("HEALTHCHECKS_URL");
    expect(simSafetyViolations({ ...SAFE, HEALTHCHECKS_PING_KEY: "k" }).join()).toContain("HEALTHCHECKS_PING_KEY");
    // The exact names src/config.ts alertingConfigFromEnv reads (R4).
    for (const key of ["TELEGRAM_API_BASE", "HEALTHCHECKS_PING_URL", "HEALTHCHECKS_INTERVAL_S"]) {
      expect(simSafetyViolations({ ...SAFE, [key]: "x" }).join()).toContain(key);
    }
  });
});

