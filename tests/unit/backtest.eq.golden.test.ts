// F5 — the EQUITY backtest output is pinned byte for byte.
//
// The expected files under tests/fixtures/backtest/eq-golden.* were captured from feat/v2 dd7ca04
// (before the futures backtest existed) by running tests/helpers/backtestEqFixture.ts. The futures
// work must not change a single byte of the equity console report, markdown, report JSON or the
// runner's per-day gross/net figures. Hermetic: synthetic candles, no network.

import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runEqGolden } from "../helpers/backtestEqFixture.ts";

const dir = join(import.meta.dir, "..", "fixtures", "backtest");
const expected = (name: string) => readFileSync(join(dir, name), "utf-8");

describe("equity backtest — byte-identical to the pre-F5 run", async () => {
  const out = await runEqGolden();

  it("console report", () => {
    expect(out.console).toBe(expected("eq-golden.console.txt"));
  });
  it("markdown report", () => {
    expect(out.markdown).toBe(expected("eq-golden.md"));
  });
  it("report JSON", () => {
    expect(out.json).toBe(expected("eq-golden.json"));
  });
  it("per-day gross / net (runner overlay)", () => {
    expect(out.perDay).toBe(expected("eq-golden.perday.txt"));
  });
});
