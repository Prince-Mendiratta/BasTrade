// Review L1 — the live canary and the margin probe reuse today's session from the trading DB
// (read-only). With none they REFUSE unless --mint-session (a second TOTP login can disturb the
// core's session), and an unreadable DB is a refusal that names the error — never a silent mint.

import { describe, it, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, closeDb } from "../../src/store/db.ts";
import { angelSessionRepo } from "../../src/store/repositories.ts";
import { chooseSession } from "../../src/canary/liveSession.ts";
import { CanaryRefused } from "../../src/canary/errors.ts";

const dir = mkdtempSync(join(tmpdir(), "bt-canary-session-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const NOW = new Date("2026-12-04T10:30:00+05:30");

function dbWith(name: string, generatedAt: string | null): string {
  const path = join(dir, name);
  const db = openDb(path);
  if (generatedAt) angelSessionRepo.set(db, { jwtToken: "jwt-x", feedToken: "feed-x", generatedAt });
  closeDb(db);
  return path;
}

function refusal(f: () => unknown): CanaryRefused {
  try {
    f();
  } catch (e) {
    if (e instanceof CanaryRefused) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("chooseSession", () => {
  it("--mint-session → mint, without reading the DB at all", () => {
    expect(chooseSession({ dbPath: join(dir, "does-not-matter.db"), mintSession: true, now: NOW })).toEqual({ kind: "mint" });
  });

  it("today's session → reuse it", () => {
    const path = dbWith("today.db", "2026-12-04T03:40:00.000Z"); // 09:10 IST
    const c = chooseSession({ dbPath: path, mintSession: false, now: NOW });
    expect(c).toEqual({ kind: "reuse", session: { jwtToken: "jwt-x", feedToken: "feed-x", generatedAt: "2026-12-04T03:40:00.000Z" } });
  });

  it("no DB file → refused (no_session), pointing at --mint-session", () => {
    const e = refusal(() => chooseSession({ dbPath: join(dir, "missing.db"), mintSession: false, now: NOW }));
    expect(e.code).toBe("no_session");
    expect(e.message).toContain("--mint-session");
  });

  it("yesterday's session, or none stored → refused (no_session)", () => {
    const y = dbWith("yesterday.db", "2026-12-03T03:40:00.000Z");
    expect(refusal(() => chooseSession({ dbPath: y, mintSession: false, now: NOW })).code).toBe("no_session");
    const empty = dbWith("empty.db", null);
    expect(refusal(() => chooseSession({ dbPath: empty, mintSession: false, now: NOW })).code).toBe("no_session");
  });

  it("an unreadable DB → refused (session_unreadable) with the DB error, never a silent mint", () => {
    const bad = join(dir, "corrupt.db");
    writeFileSync(bad, "this is not a sqlite database at all, just text padding to look like a file".repeat(20));
    const e = refusal(() => chooseSession({ dbPath: bad, mintSession: false, now: NOW }));
    expect(e.code).toBe("session_unreadable");
    expect(e.message).toMatch(/not a database|file is not a database|malformed/i);
  });
});
