// R5 — the deploy templates (deploy/systemd, deploy/caddy, deploy/journald) stay in step with the
// code: the units start a release exactly as the deployer does (START / ENV_FILES), stop within the
// core's drain, stay hardened; Caddy allows exactly TradingView's published IPs. Templates are only
// read here; nothing is installed. `caddy adapt` (offline) runs only where caddy is installed.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ENV_FILES, START } from "../../scripts/ops/lib/services.ts";
import { TRADINGVIEW_WEBHOOK_IPS } from "../../scripts/ops/lib/tradingview.ts";
import { OPS_ALERT_KINDS } from "../../scripts/ops/lib/alert.ts";
import { ALERT_LABELS } from "../../web/app/lib/trader-labels.ts";

const REPO = resolve(import.meta.dir, "..", "..");
const ROOT = "/home/prince/bastrade";
const unit = (name: string): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  for (const raw of readFileSync(join(REPO, "deploy", "systemd", name), "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("[")) continue;
    const i = line.indexOf("=");
    const k = line.slice(0, i);
    out.set(k, [...(out.get(k) ?? []), line.slice(i + 1)]);
  }
  return out;
};
const one = (u: Map<string, string[]>, k: string): string | undefined => u.get(k)?.at(-1);

describe("systemd units start the release the way the deployer does", () => {
  for (const [file, svc] of [["bastrade.service", "core"], ["bastrade-web.service", "web"]] as const) {
    test(`${file}: WorkingDirectory, ExecStart and EnvironmentFile match START / ENV_FILES`, () => {
      const u = unit(file);
      const spec = START[svc];
      const cwd = spec.cwd === "." ? `${ROOT}/current` : `${ROOT}/current/${spec.cwd}`;
      expect(one(u, "WorkingDirectory")).toBe(cwd);
      expect(one(u, "ExecStart")).toBe(`${ROOT}/current/${spec.exec} ${spec.args.join(" ")}`);
      expect(one(u, "EnvironmentFile")).toBe(`${ROOT}/shared/${ENV_FILES[svc]}`);
    });

    test(`${file}: bounded restarts and hardening`, () => {
      const u = unit(file);
      expect(one(u, "Restart")).toBe("on-failure");
      expect(Number(one(u, "StartLimitBurst"))).toBeGreaterThan(0);
      expect(Number(one(u, "StartLimitIntervalSec"))).toBeGreaterThan(0);
      for (const [k, v] of [["NoNewPrivileges", "yes"], ["ProtectSystem", "strict"], ["ProtectHome", "read-only"], ["PrivateTmp", "yes"]]) expect(one(u, k!)).toBe(v);
      expect(one(u, "ReadWritePaths")?.startsWith(`${ROOT}/shared`)).toBe(true);
      expect(one(u, "MemoryMax")).toBeDefined();
      expect(one(u, "CPUWeight")).toBeDefined();
      expect(u.has("MemoryDenyWriteExecute")).toBe(false); // JIT
      expect(one(u, "User")).toBe("prince");
    });
  }

  test("the core's TimeoutStopSec covers its SIGTERM drain (SHUTDOWN_DRAIN_MS default 20 s) with margin", () => {
    const stop = Number(one(unit("bastrade.service"), "TimeoutStopSec"));
    expect(stop * 1000).toBeGreaterThanOrEqual(20_000 + 5_000);
    expect(one(unit("bastrade.service"), "KillMode")).toBe("mixed");
  });

  test("the core outranks the dashboard on the shared VM", () => {
    const core = unit("bastrade.service");
    const web = unit("bastrade-web.service");
    expect(Number(one(core, "CPUWeight"))).toBeGreaterThan(Number(one(web, "CPUWeight")));
    expect(Number(one(core, "OOMScoreAdjust"))).toBeLessThan(0);
    expect(one(web, "After")).toContain("bastrade.service");
  });

  test("every ops unit runs a script that exists, from the release, as prince", () => {
    // R5's ops units (R4 adds its own — bastrade-alert@, bastrade-watchdog — to the same folder).
    const ops = ["bastrade-backup-onchange.service", "bastrade-backup.service", "bastrade-disk-check.service", "bastrade-restore-drill.service"];
    const present = readdirSync(join(REPO, "deploy", "systemd"));
    for (const f of ops) {
      expect(present).toContain(f);
      const u = unit(f);
      const exec = one(u, "ExecStart")!;
      expect(exec.startsWith(`${ROOT}/current/runtime/bun scripts/ops/`)).toBe(true);
      expect(existsSync(join(REPO, exec.split(" ")[1]!))).toBe(true);
      expect(one(u, "Type")).toBe("oneshot");
      expect(one(u, "User")).toBe("prince");
      expect(one(u, "ProtectSystem")).toBe("strict");
      expect(existsSync(join(REPO, "deploy", "systemd", f.replace(/\.service$/, ".timer")))).toBe(true);
    }
  });

  test("timers: nightly backups after every session (00:30) and before the window (08:15), the drill in the morning, IST-pinned", () => {
    const backup = unit("bastrade-backup.timer").get("OnCalendar") ?? [];
    expect(backup).toEqual(["*-*-* 00:30:00 Asia/Kolkata", "*-*-* 08:15:00 Asia/Kolkata"]);
    expect(one(unit("bastrade-restore-drill.timer"), "OnCalendar")).toBe("*-*-01 07:30:00 Asia/Kolkata");
    expect(one(unit("bastrade-backup-onchange.timer"), "OnUnitActiveSec")).toBe("2min");
    expect(unit("bastrade-backup-onchange.service").get("ExecStart")?.[0]).toContain("--on-change --allow-market-hours");
  });
});

describe("Caddy template", () => {
  const caddy = readFileSync(join(REPO, "deploy", "caddy", "bastrade.caddy"), "utf8");
  const active = caddy
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");

  test("/webhook is allowed from exactly TradingView's 4 published IPs, POST only, body capped", () => {
    const m = /@tradingview \{([\s\S]*?)\n\t\}/.exec(active);
    expect(m).not.toBeNull();
    const block = m![1]!;
    const ips = /remote_ip ([0-9. ]+)/.exec(block)![1]!.trim().split(/\s+/);
    expect(ips.sort()).toEqual([...TRADINGVIEW_WEBHOOK_IPS].sort());
    expect(block).toContain("path /webhook");
    expect(block).toContain("method POST");
    expect(active).toContain("max_size 16KB");
    expect(active).toMatch(/handle \/webhook\* \{\s*respond "forbidden" 403/);
    expect(active).toContain("lb_try_duration 2s");
  });

  test("/health and /health/live are public; other /health/* (R4's ready) are not", () => {
    expect(active).toMatch(/handle \/health \{\s*reverse_proxy 127\.0\.0\.1:8080/);
    expect(active).toMatch(/handle \/health\/live \{\s*reverse_proxy 127\.0\.0\.1:8080/);
    expect(active).toMatch(/handle \/health\/\* \{\s*respond "not found" 404/);
  });

  test("security headers and the dashboard catch-all", () => {
    for (const h of ["Strict-Transport-Security", "X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy", "-Server"]) expect(active).toContain(h);
    expect(active).toMatch(/handle \{\s*reverse_proxy 127\.0\.0\.1:3000/);
  });

  test("cites TradingView's pages", () => {
    expect(caddy).toContain("https://www.tradingview.com/support/solutions/43000529348-about-webhooks/");
    expect(caddy).toContain("https://www.tradingview.com/support/solutions/43000680459-webhook-authentication/");
  });

  const caddyBin = Bun.which("caddy");
  test.skipIf(!caddyBin)("parses with this host's caddy (`caddy adapt`, offline), including the optional mTLS host", () => {
    const d = mkdtempSync(join(tmpdir(), "r5-caddy-"));
    try {
      writeFileSync(join(d, "site.caddy"), caddy);
      const a = Bun.spawnSync([caddyBin!, "adapt", "--config", join(d, "site.caddy"), "--adapter", "caddyfile"], { stdout: "pipe", stderr: "pipe" });
      expect(a.stderr.toString()).not.toContain("Error");
      expect(a.exitCode).toBe(0);
      const mtls = caddy.slice(caddy.indexOf("#hook.bastrade")).split("\n").map((l) => l.replace(/^#/, "")).join("\n").replace("/etc/caddy/tradingview-webhook-ca.pem", join(d, "ca.pem"));
      writeFileSync(join(d, "ca.pem"), "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
      writeFileSync(join(d, "mtls.caddy"), mtls);
      const b = Bun.spawnSync([caddyBin!, "adapt", "--config", join(d, "mtls.caddy"), "--adapter", "caddyfile"], { stdout: "pipe", stderr: "pipe" });
      expect(b.exitCode).toBe(0);
      expect(b.stdout.toString()).toContain("require_and_verify");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("ops alerts reach the phone in plain words", () => {
  test("every alert kind scripts/ops raises has a trader label (R4's Notifier shows it; else the raw code)", () => {
    for (const k of OPS_ALERT_KINDS) {
      expect(ALERT_LABELS[k], `no ALERT_LABELS entry for ${k}`).toBeDefined();
    }
  });

  test("every kind raised under scripts/ops is declared in OPS_ALERT_KINDS", () => {
    const raised = new Set<string>();
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts")) for (const m of readFileSync(p, "utf8").matchAll(/alert\??\.?\(\s*"([a-z0-9_]+)"|\)\(\s*"([a-z0-9_]+)"\s*,\s*\{/g)) raised.add((m[1] ?? m[2])!);
      }
    };
    walk(join(REPO, "scripts", "ops"));
    expect(raised.size).toBeGreaterThanOrEqual(5);
    for (const k of raised) expect(OPS_ALERT_KINDS as readonly string[]).toContain(k);
  });
});

describe("journald + host templates", () => {
  test("journald caps the journal and keeps space free", () => {
    const j = readFileSync(join(REPO, "deploy", "journald", "50-bastrade.conf"), "utf8");
    expect(j).toMatch(/^SystemMaxUse=\d+[MG]$/m);
    expect(j).toMatch(/^SystemKeepFree=\d+[MG]$/m);
  });

  test("the Azure lifecycle policy matches the retention tiers", async () => {
    const { TIER_MAX_AGE_DAYS } = await import("../../scripts/ops/lib/retention.ts");
    const p = JSON.parse(readFileSync(join(REPO, "deploy", "azure", "lifecycle-policy.json"), "utf8")) as {
      rules: { definition: { filters: { prefixMatch: string[] }; actions: { baseBlob: { delete: { daysAfterCreationGreaterThan: number } } } } }[];
    };
    const byTier = Object.fromEntries(p.rules.map((r) => [r.definition.filters.prefixMatch[0]!.split("/")[1], r.definition.actions.baseBlob.delete.daysAfterCreationGreaterThan]));
    expect(byTier).toEqual(TIER_MAX_AGE_DAYS);
  });
});
