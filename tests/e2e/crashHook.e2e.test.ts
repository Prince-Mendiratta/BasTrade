// R4 review nit / audit R26 — the crash hook, end to end: the REAL core (src/index.ts) as a child
// process, every endpoint on loopback (Angel URLs point at a closed port, the scrip master comes from a
// fresh fixture cache, Telegram is a local mock), no .env loaded. A preload waits until /health says
// ready, then raises an unhandled rejection. The core must page `process_crash` (with the message)
// through Telegram, drain, and exit 1.

import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { simSafetyViolations } from "../../src/sim/guard.ts";
import { startMockTelegram } from "../helpers/mockAlerting.ts";

const REPO = join(import.meta.dir, "..", "..");
const TOKEN = "123456789:AAFakeFakeFakeFakeFakeFakeFakeFake00"; // invented

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const p = s.port!;
  s.stop(true);
  return p;
}

describe("crash hook (R26) on the real core", () => {
  it("an unhandled rejection pages process_crash on Telegram, drains, and exits 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bastrade-r4-crash-"));
    const tg = startMockTelegram();
    try {
      const port = freePort();
      writeFileSync(join(dir, "empty.env"), "");
      writeFileSync(join(dir, "scripmaster.json"), JSON.stringify([{ token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" }]));
      writeFileSync(
        join(dir, "crash.ts"),
        `const port = process.env.PORT;
         (async () => {
           for (let i = 0; i < 150; i += 1) {
             try { const r = await fetch("http://127.0.0.1:" + port + "/health"); if ((await r.json()).ready) break; } catch {}
             await Bun.sleep(100);
           }
           setTimeout(() => { void Promise.reject(new Error("r4 crash drill")); }, 400);
         })();`,
      );
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: dir,
        BASTRADE_INSTANCE: "test",
        PORT: String(port),
        BIND_HOST: "127.0.0.1",
        DB_PATH: join(dir, "core.db"),
        DASHBOARD_PASSWORD: "pw",
        SESSION_SECRET: "s".repeat(32),
        WEBHOOK_SECRET: "s",
        ANGEL_REST_BASE_URL: "http://127.0.0.1:1",
        ANGEL_WS_URL: "ws://127.0.0.1:1",
        ANGEL_ORDER_UPDATE_URL: "ws://127.0.0.1:1",
        ANGEL_INSTRUMENT_MASTER_URL: "http://127.0.0.1:1/master.json",
        ANGEL_INSTRUMENT_MASTER_CACHE_PATH: join(dir, "scripmaster.json"),
        SCRIP_REFRESH_ENABLED: "0",
        AUTO_MINT_SESSION: "0",
        SHUTDOWN_DRAIN_MS: "5000",
      };
      // The same loopback-only allowlist the sim enforces (Telegram is added after the check: the mock).
      expect(simSafetyViolations(env)).toEqual([]);
      Object.assign(env, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "42", TELEGRAM_API_BASE: tg.url, NOTIFY_POLL_MS: "200", NOTIFY_MIN_INTERVAL_MS: "100" });

      const proc = Bun.spawn([process.execPath, "--preload", join(dir, "crash.ts"), `--env-file=${join(dir, "empty.env")}`, join(REPO, "src", "index.ts")], {
        cwd: dir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const code = await Promise.race([proc.exited, Bun.sleep(30_000).then(() => "timeout" as const)]);
      if (code === "timeout") proc.kill();
      const out = await new Response(proc.stdout).text();
      expect(code).toBe(1);
      expect(out).toContain('"event":"process_crash"');
      const texts = tg.messages().map((m) => String(m.body.text));
      expect(texts.some((t) => t.includes("BasTrade core started"))).toBe(true);
      const crash = texts.find((t) => t.includes("Core crashed"));
      expect(crash).toBeDefined();
      expect(crash).toContain("message: r4 crash drill");
      expect(crash).toContain("unhandled_rejection");
      const db = new Database(join(dir, "core.db"), { readonly: true });
      try {
        expect(db.query("SELECT id FROM audit_log WHERE reason = 'alert:P1:process_crash'").all()).toHaveLength(1);
      } finally {
        db.close();
      }
    } finally {
      tg.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);
});
