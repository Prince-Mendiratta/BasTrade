// R5 — a tiny stand-in app for the deployer tests: a "core" (src/index.ts) that serves /health and a
// "web" (web/server.mjs) that serves /login, both on the PORT their env file gives them, plus the
// REAL src/store/db.ts + schema.sql (the deployer's migrate-on-a-copy step opens the shared DB copy
// with them). Runtimes are symlinks to the test's own bun.

import { copyFileSync, cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..", "..");

export interface FakeAppOptions {
  /** Shown on /health as `release` (so a test can tell which release answers). */
  label: string;
  /** The core exits 3 at once (a release that fails the health gate). */
  brokenCore?: boolean;
  /** db.ts throws on open (a release whose migration fails on the copy). */
  brokenMigration?: boolean;
  /** The core passes its first health checks, then exits 3 after this many ms (an unstable release). */
  crashAfterMs?: number;
}

export function writeFakeApp(dest: string, o: FakeAppOptions): void {
  mkdirSync(join(dest, "src", "store"), { recursive: true });
  mkdirSync(join(dest, "web"), { recursive: true });
  writeFileSync(join(dest, "package.json"), JSON.stringify({ name: "fake-bastrade", private: true }));
  writeFileSync(
    join(dest, "src", "index.ts"),
    `${o.brokenCore ? "console.error('boom'); process.exit(3);\n" : ""}
const port = Number(process.env.PORT);
const server = Bun.serve({ hostname: "127.0.0.1", port, fetch(req) {
  const p = new URL(req.url).pathname;
  if (p === "/health") return Response.json({ ok: true, service: "bastrade", instance: process.env.BASTRADE_INSTANCE ?? "prod", ready: true, release: ${JSON.stringify(o.label)} });
  return new Response("not found", { status: 404 });
} });
process.on("SIGTERM", () => { server.stop(true); process.exit(0); });
${o.crashAfterMs !== undefined ? `setTimeout(() => { console.error("unstable: crashing"); process.exit(3); }, ${o.crashAfterMs});\n` : ""}`,
  );
  writeFileSync(
    join(dest, "web", "server.mjs"),
    `const port = Number(process.env.PORT);
const server = Bun.serve({ hostname: "127.0.0.1", port, fetch(req) {
  const p = new URL(req.url).pathname;
  if (p === "/login") return new Response("<!DOCTYPE html><html><head><title>BasTrade ${o.label}</title></head><body>Sign in</body></html>", { headers: { "content-type": "text/html; charset=utf-8" } });
  return new Response("not found", { status: 404 });
} });
process.on("SIGTERM", () => { server.stop(true); process.exit(0); });
`,
  );
  if (o.brokenMigration) {
    writeFileSync(join(dest, "src", "store", "db.ts"), `export function openDb(_p: string): never { throw new Error("migration exploded"); }\nexport function closeDb(): void {}\n`);
  } else {
    // The REAL migration code with its whole import closure: db.ts imports other src/ modules (e.g.
    // src/market/segment.ts since MCX M1), so copy src/ except the entry point, which stays the stub.
    cpSync(join(REPO, "src"), join(dest, "src"), { recursive: true, filter: (from) => from !== join(REPO, "src", "index.ts") });
  }
  copyFileSync(join(REPO, "src", "store", "schema.sql"), join(dest, "src", "store", "schema.sql"));
}

/** The fake builder's runtimes: symlinks to this bun (it runs the .mjs "web" too). */
export function linkFakeRuntimes(releaseDir: string): void {
  mkdirSync(join(releaseDir, "runtime"), { recursive: true });
  symlinkSync(process.execPath, join(releaseDir, "runtime", "bun"));
  symlinkSync(process.execPath, join(releaseDir, "runtime", "node"));
}

/** A free loopback port (never 8080/3000 — the OS picks from the ephemeral range). */
export function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const p = s.port;
  s.stop(true);
  return p;
}
