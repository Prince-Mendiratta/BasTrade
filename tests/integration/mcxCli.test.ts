// MCX M0 — the two operator CLIs: scripts/mcx-margin-probe.ts and the MCX mode of
// scripts/live-canary.ts. Network safety as in canary.dryRun.test.ts: a temp cwd (no .env),
// every Angel credential blanked, every Angel URL on a closed local port, a throwaway DB path.
// Even a regressed guard could not reach Angel or production.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let out: string;
beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), "bt-mcx-cli-"));
});
afterAll(() => rmSync(out, { recursive: true, force: true }));

const CLOSED = "127.0.0.1:9";
const safeEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  ANGEL_API_KEY: "",
  ANGEL_CLIENT_CODE: "",
  ANGEL_MPIN: "",
  ANGEL_TOTP_SECRET: "",
  ANGEL_REST_BASE_URL: `http://${CLOSED}`,
  ANGEL_WS_URL: `ws://${CLOSED}`,
  ANGEL_ORDER_UPDATE_URL: `ws://${CLOSED}`,
  ANGEL_INSTRUMENT_MASTER_URL: `http://${CLOSED}/master.json`,
  ANGEL_INSTRUMENT_MASTER_CACHE_PATH: join(out, "scripmaster.json"),
  DB_PATH: join(out, "none.db"),
});

async function run(script: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const p = Bun.spawn(["bun", "run", join(import.meta.dir, "../../scripts", script), ...args], { cwd: out, stdout: "pipe", stderr: "pipe", env: safeEnv() });
  const code = await p.exited;
  return { code, stdout: await new Response(p.stdout).text(), stderr: await new Response(p.stderr).text() };
}

describe("scripts/mcx-margin-probe.ts", () => {
  it("with no flags it is a DRY RUN against the in-process mock (units), exit 0", async () => {
    const r = await run("mcx-margin-probe.ts", ["--out", out]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/DRY RUN/);
    expect(r.stdout).toMatch(/VERDICT: UNITS/);
  }, 20_000);

  it("--simulate lots rehearses the other answer", async () => {
    const r = await run("mcx-margin-probe.ts", ["--simulate", "lots", "--out", out]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/VERDICT: LOTS/);
  }, 20_000);

  it("--live without --confirm-live is refused (exit 2)", async () => {
    const r = await run("mcx-margin-probe.ts", ["--live"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--confirm-live");
  }, 20_000);

  it("--confirm-live without --live is refused (exit 2): both flags or a dry run", async () => {
    const r = await run("mcx-margin-probe.ts", ["--confirm-live"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--live");
  }, 20_000);

  it("--live --confirm-live with no credentials is refused before any network call (exit 2)", async () => {
    const r = await run("mcx-margin-probe.ts", ["--live", "--confirm-live"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/ANGEL_API_KEY/);
  }, 20_000);

  it("an unknown flag is refused (exit 2) — a typo never silently changes the run", async () => {
    const r = await run("mcx-margin-probe.ts", ["--live", "--confirm-live", "--qty", "10"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--qty");
    const r2 = await run("mcx-margin-probe.ts", ["stray"]);
    expect(r2.code).toBe(2);
  }, 20_000);

  it("an unknown --simulate value is refused", async () => {
    const r = await run("mcx-margin-probe.ts", ["--simulate", "kg"]);
    expect(r.code).toBe(2);
  }, 20_000);
});

describe("scripts/live-canary.ts --mode mcx", () => {
  it("--dry-run --mode mcx --qty-unit units: the whole MCX flow against the mock, exit 0", async () => {
    const r = await run("live-canary.ts", ["--dry-run", "--mode", "mcx", "--qty-unit", "units", "--settle-ms", "20", "--out", out]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("[canary] mcx: ok");
    expect(r.stdout).toMatch(/SL-L/);
  }, 30_000);

  it("--exchange MCX is the same as --mode mcx", async () => {
    const r = await run("live-canary.ts", ["--dry-run", "--exchange", "MCX", "--underlying", "CRUDEOILM", "--qty-unit", "units", "--settle-ms", "20", "--out", out]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("[canary] mcx: ok");
  }, 30_000);

  it("rehearsal of the dangerous mix-up: --qty-unit units while the mock reads LOTS → refused (exit 2), nothing placed", async () => {
    const r = await run("live-canary.ts", ["--dry-run", "--mode", "mcx", "--qty-unit", "units", "--mock-unit", "lots", "--settle-ms", "20", "--out", out]);
    expect(r.code).toBe(2);
    expect(r.stdout).not.toContain("placed order");
  }, 30_000);

  it("a live MCX run without --qty-unit is refused (exit 2) — there is no default", async () => {
    const r = await run("live-canary.ts", ["--mode", "mcx", "--confirm-live"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--qty-unit");
  }, 20_000);

  it("--qty-unit must be units or lots", async () => {
    const r = await run("live-canary.ts", ["--mode", "mcx", "--qty-unit", "tons", "--confirm-live"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--qty-unit");
  }, 20_000);

  it("a live MCX run without --confirm-live is refused (exit 2)", async () => {
    const r = await run("live-canary.ts", ["--mode", "mcx", "--qty-unit", "units"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--confirm-live");
  }, 20_000);

  it("an unknown flag is refused (exit 2), dry run or live", async () => {
    const a = await run("live-canary.ts", ["--dry-run", "--mode", "mcx", "--qty-unit", "units", "--mcx-modify-offset-pct", "3"]);
    expect(a.code).toBe(2);
    expect(a.stderr).toContain("--mcx-modify-offset-pct");
    const b = await run("live-canary.ts", ["--mode", "mcx", "--qty-units", "units", "--confirm-live"]);
    expect(b.code).toBe(2);
    expect(b.stderr).toContain("--qty-units");
  }, 20_000);

  it("--mcx-skip lot with --qty-unit units is refused (the qty-1 check is the second interlock)", async () => {
    const r = await run("live-canary.ts", ["--dry-run", "--mode", "mcx", "--qty-unit", "units", "--mcx-skip", "lot", "--settle-ms", "20", "--out", out]);
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).toMatch(/--mcx-skip lot/);
  }, 30_000);

  it("--exchange and --mode must agree", async () => {
    const r = await run("live-canary.ts", ["--dry-run", "--mode", "nfo", "--exchange", "MCX"]);
    expect(r.code).toBe(2);
  }, 20_000);

  it("the plain --dry-run rehearses all three modes", async () => {
    const r = await run("live-canary.ts", ["--dry-run", "--settle-ms", "20", "--out", out]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("[canary] equity: ok");
    expect(r.stdout).toContain("[canary] nfo: ok");
    expect(r.stdout).toContain("[canary] mcx: ok");
  }, 30_000);
});
