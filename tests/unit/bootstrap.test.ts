// Task 0.1 — Bootstrap smoke test
// Confirms: (1) the toolchain runs, (2) config loads correctly, (3) Bun.serve exists.

import { describe, it, expect } from "bun:test";
import { config } from "../../src/config.ts";

describe("bootstrap", () => {
  it("config.port is a number", () => {
    expect(typeof config.port).toBe("number");
    expect(Number.isFinite(config.port)).toBe(true);
  });

  it("Bun.serve is a function", () => {
    expect(typeof Bun.serve).toBe("function");
  });
});
