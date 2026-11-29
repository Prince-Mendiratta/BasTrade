import { describe, expect, test } from "bun:test";

// The core must not listen on every interface: Caddy is the only public entry point.
describe("config.host (bind address)", () => {
  test("defaults to loopback when BIND_HOST is unset", async () => {
    const prev = process.env.BIND_HOST;
    delete process.env.BIND_HOST;
    const { config } = await import(`../../src/config.ts?bind-default-${Date.now()}`);
    expect(config.host).toBe("127.0.0.1");
    if (prev !== undefined) process.env.BIND_HOST = prev;
  });

  test("BIND_HOST overrides the default", async () => {
    const prev = process.env.BIND_HOST;
    process.env.BIND_HOST = "0.0.0.0";
    const { config } = await import(`../../src/config.ts?bind-override-${Date.now()}`);
    expect(config.host).toBe("0.0.0.0");
    if (prev === undefined) delete process.env.BIND_HOST;
    else process.env.BIND_HOST = prev;
  });
});
