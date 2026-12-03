// T1 hygiene — the sim world's temp dir: it carries an OWNER marker (which checkout / pid / command
// made it, so a stray dir in /tmp can be traced) and is ALWAYS removed on shutdown — never booted,
// or with a teardown step that throws — unless --keep asked for it.

import { describe, it, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SimWorld, OWNER_FILE, shutdownAllWorlds } from "../../src/sim/world.ts";

const opts = (keepDir = false) => ({
  date: "2026-11-30",
  start: "09:00",
  speed: 10,
  warpSpeed: 10,
  focus: [] as [string, string][],
  seed: 1,
  symbols: [{ symbol: "RELIANCE", token: "2885", price: 1000 }],
  settings: {},
  keepDir,
});

describe("SimWorld temp dir hygiene", () => {
  it("marks its dir with an owner file (pid, checkout, command)", async () => {
    const w = new SimWorld(opts());
    const owner = JSON.parse(readFileSync(join(w.dir, OWNER_FILE), "utf8")) as Record<string, unknown>;
    expect(owner.pid).toBe(process.pid);
    // The checkout it ran from — NOT a path containing "BasTrade": release folders live under
    // /home/prince/bastrade/releases/<name> (lower case), and the deploy pre-flight runs this suite there.
    expect(owner.repoRoot).toBe(resolve(import.meta.dir, "..", ".."));
    expect(Array.isArray(owner.argv)).toBe(true);
    await w.shutdown();
  });

  it("a world that never booted is removed on shutdown", async () => {
    const w = new SimWorld(opts());
    expect(existsSync(w.dir)).toBe(true);
    await w.shutdown();
    expect(existsSync(w.dir)).toBe(false);
  });

  it("the dir is removed even when a teardown step throws (the error still surfaces)", async () => {
    const w = new SimWorld(opts());
    w.sim.stop = async () => {
      throw new Error("boom");
    };
    await expect(w.shutdown()).rejects.toThrow("boom");
    expect(existsSync(w.dir)).toBe(false);
  });

  it("--keep keeps it; shutdownAllWorlds() tears down every live world (the CLI's signal handler)", async () => {
    const kept = new SimWorld(opts(true));
    const gone = new SimWorld(opts());
    await shutdownAllWorlds();
    expect(existsSync(gone.dir)).toBe(false);
    expect(existsSync(kept.dir)).toBe(true);
    (kept.opts as { keepDir?: boolean }).keepDir = false;
    await kept.shutdown();
    expect(existsSync(kept.dir)).toBe(false);
  });
});
