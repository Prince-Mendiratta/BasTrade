// v2 Wave 2, T0a review B3 — /health reports WHICH BasTrade instance answered.
//
// `instance` ("prod" | "dev" | "test") lets tools such as scripts/tv-emulate.ts refuse to send
// to production by IDENTITY, not just by URL. It is fail-safe: an unset or unknown
// BASTRADE_INSTANCE reports "prod". `service: "bastrade"` alone only proves "this is a BasTrade
// server" (a wrong-port guard), never "this is safe to send test alerts to".
//
// HERMETIC: createApp + MockBroker + in-memory sqlite.

import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { MockBroker } from "../../src/broker/mock.ts";
import { createApp } from "../../src/server/webhook.ts";
import { config, instanceFromEnv } from "../../src/config.ts";

async function health(instance?: "prod" | "dev" | "test"): Promise<Record<string, unknown>> {
  const db = openDb(":memory:");
  try {
    const app = createApp({
      broker: new MockBroker(),
      db,
      auth: { password: "pw", sessionSecret: "s" },
      ...(instance ? { instance } : {}),
    });
    const res = await app.fetch(new Request("http://localhost/health"));
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  } finally {
    db.close();
  }
}

describe("/health instance identity", () => {
  it("reports the injected instance", async () => {
    expect(await health("test")).toMatchObject({ ok: true, service: "bastrade", instance: "test" });
    expect(await health("dev")).toMatchObject({ instance: "dev" });
  });

  it("defaults to config.instance (from BASTRADE_INSTANCE)", async () => {
    expect((await health()).instance).toBe(config.instance);
  });
});

describe("instanceFromEnv (fail-safe → prod)", () => {
  it("unset / blank / unknown → prod", () => {
    expect(instanceFromEnv(undefined)).toBe("prod");
    expect(instanceFromEnv("")).toBe("prod");
    expect(instanceFromEnv("  ")).toBe("prod");
    expect(instanceFromEnv("staging")).toBe("prod");
    expect(instanceFromEnv("production")).toBe("prod");
  });

  it("accepts prod / dev / test (trimmed, case-insensitive)", () => {
    expect(instanceFromEnv("prod")).toBe("prod");
    expect(instanceFromEnv("dev")).toBe("dev");
    expect(instanceFromEnv(" TEST ")).toBe("test");
  });
});

describe(".env.example documents BASTRADE_INSTANCE", () => {
  it("lists the key with the fail-safe meaning of unset", () => {
    const env = readFileSync(join(import.meta.dir, "..", "..", ".env.example"), "utf8");
    expect(env).toMatch(/^#?\s*BASTRADE_INSTANCE=/m);
    expect(env).toMatch(/unset[^\n]*prod/i);
    expect(env).toMatch(/dev[^\n]*test|test[^\n]*dev/);
  });
});
