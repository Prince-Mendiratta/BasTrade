// v2 Batch A — observability config keys and their safe parsing.

import { describe, it, expect } from "bun:test";
import { config, numberFromEnv } from "../../src/config.ts";

describe("observability config", () => {
  it("exposes the trace/clock keys with sane defaults", () => {
    expect(config.traceRetentionDays).toBeGreaterThan(0);
    expect(config.traceFlushIntervalMs).toBeGreaterThan(0);
    expect(config.traceBufferMax).toBeGreaterThan(0);
    expect(config.feedTickSampleEvery).toBeGreaterThanOrEqual(0);
    expect(config.clockCheckIntervalMs).toBeGreaterThan(0);
  });

  it("numberFromEnv falls back on blank / non-numeric / below-minimum values", () => {
    expect(numberFromEnv(undefined, 30, 1)).toBe(30);
    expect(numberFromEnv("", 30, 1)).toBe(30);
    expect(numberFromEnv("abc", 30, 1)).toBe(30);
    expect(numberFromEnv("0", 30, 1)).toBe(30);
    expect(numberFromEnv("7", 30, 1)).toBe(7);
    expect(numberFromEnv("0", 100, 0)).toBe(0);
  });
});
