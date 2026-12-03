// R5 — the ACTIVE deploy templates (deploy/systemd) stay in step with the code. Scope (Prince, 3 Dec
// 2026): the units change ONLY their paths to the release layout (WorkingDirectory, EnvironmentFile,
// ExecStart), no hardening; backups, hardening, Caddy and host templates are PARKED under
// deploy/parked/ and never referenced by the runbooks or the deployer. The units are templates
// (*.service.in, @USER@ / @ROOT@): they are RENDERED here for a fixture user and root, never installed.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { ENV_FILES, START } from "../../scripts/ops/lib/services.ts";
import { renderUnits } from "../../scripts/ops/lib/units.ts";
import { OPS_ALERT_KINDS, PARKED_ALERT_KINDS } from "../../scripts/ops/lib/alert.ts";
import { ALERT_LABELS } from "../../web/app/lib/trader-labels.ts";

const REPO = resolve(import.meta.dir, "..", "..");
const USER = "btfix";
const ROOT = "/srv/btfix/bastrade";
const RENDERED = renderUnits(join(REPO, "deploy", "systemd"), { user: USER, root: ROOT });
const unit = (rel: string): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  const name = rel.replace(/^systemd\//, "");
  const text = RENDERED.get(name);
  if (text === undefined) throw new Error(`not rendered: ${name}`);
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("[")) continue;
    const i = line.indexOf("=");
    const k = line.slice(0, i);
    out.set(k, [...(out.get(k) ?? []), line.slice(i + 1)]);
  }
  return out;
};
const one = (u: Map<string, string[]>, k: string): string | undefined => u.get(k)?.at(-1);

const HARDENING = ["ProtectSystem", "ProtectHome", "ReadWritePaths", "NoNewPrivileges", "PrivateTmp", "MemoryMax", "MemoryHigh", "SystemCallFilter", "CapabilityBoundingSet", "ProtectKernelTunables", "RestrictAddressFamilies"];

describe("systemd units: the release layout's paths, nothing else", () => {
  for (const [file, svc] of [["systemd/bastrade.service", "core"], ["systemd/bastrade-web.service", "web"]] as const) {
    test(`${file}: WorkingDirectory, ExecStart and EnvironmentFile match START / ENV_FILES`, () => {
      const u = unit(file);
      const spec = START[svc];
      const cwd = spec.cwd === "." ? `${ROOT}/current` : `${ROOT}/current/${spec.cwd}`;
      expect(one(u, "WorkingDirectory")).toBe(cwd);
      expect(one(u, "ExecStart")).toBe(`${ROOT}/current/${spec.exec} ${spec.args.join(" ")}`);
      expect(one(u, "EnvironmentFile")).toBe(`${ROOT}/shared/${ENV_FILES[svc]}`);
      expect(one(u, "User")).toBe(USER);
      expect(u.get("Environment")).toContain(`BASTRADE_ROOT=${ROOT}`);
    });

    test(`${file}: no hardening directives (parked), restarts as today`, () => {
      const u = unit(file);
      for (const k of HARDENING) expect(u.has(k), `${k} must not be in the active unit`).toBe(false);
      expect(one(u, "Restart")).toBe("always");
    });
  }

  test("the disk check runs from the release as the given user, on the given root, every 10 min, without hardening", () => {
    const u = unit("systemd/bastrade-disk-check.service");
    expect(one(u, "ExecStart")).toBe(`${ROOT}/current/runtime/bun scripts/ops/disk-check.ts --root ${ROOT}`);
    expect(existsSync(join(REPO, "scripts", "ops", "disk-check.ts"))).toBe(true);
    expect(one(u, "Type")).toBe("oneshot");
    expect(one(u, "User")).toBe(USER);
    for (const k of HARDENING) expect(u.has(k)).toBe(false);
    expect(one(unit("systemd/bastrade-disk-check.timer"), "OnUnitActiveSec")).toBe("10min");
  });

  test("deploy/systemd holds only the active units (R4's may join); backup / drill timers are parked", () => {
    const active = readdirSync(join(REPO, "deploy", "systemd"));
    for (const f of ["bastrade.service.in", "bastrade-web.service.in", "bastrade-disk-check.service.in", "bastrade-disk-check.timer"]) expect(active).toContain(f);
    for (const f of active) expect(f).not.toMatch(/backup|restore-drill/);
  });
});

describe("parked material is marked and never referenced", () => {
  test("every file under deploy/parked/ says PARKED (or is explained by its README)", () => {
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    const files = walk(join(REPO, "deploy", "parked"));
    expect(files.length).toBeGreaterThan(5);
    expect(readFileSync(join(REPO, "deploy", "parked", "README.md"), "utf8")).toContain("PARKED");
    for (const f of files) if (!f.endsWith(".json")) expect(readFileSync(f, "utf8").slice(0, 400), f).toContain("PARKED");
  });

  test("the parked scripts say PARKED at the top", () => {
    for (const f of ["backup.ts", "restore-drill.ts", "decrypt.ts", "lib/backup.ts", "lib/backupConfig.ts", "lib/restoreDrill.ts", "lib/crypto.ts", "lib/retention.ts", "lib/targets.ts", "lib/tradingview.ts"]) {
      expect(readFileSync(join(REPO, "scripts", "ops", f), "utf8").slice(0, 300), f).toContain("PARKED");
    }
    expect(readFileSync(join(REPO, "docs", "runbooks", "backups.md"), "utf8").slice(0, 300)).toContain("PARKED");
  });

  test("the active runbooks and the deployer never point at parked material", () => {
    const active = ["docs/runbooks/deploy.md", "docs/runbooks/first-migration.md", "scripts/ops/deploy.ts", "scripts/ops/rollback.ts", "scripts/ops/lib/deployer.ts"];
    for (const f of active) {
      const text = readFileSync(join(REPO, f), "utf8");
      // (the manual copies dir ~/bastrade-backups/ may be named; the parked backup UNITS may not)
      for (const bad of ["deploy/parked", "backups.md", "bastrade-backup.", "bastrade-backup-onchange", "restore-drill", "bastrade.caddy", "50-bastrade.conf", "needrestart"]) {
        expect(text.includes(bad), `${f} mentions ${bad}`).toBe(false);
      }
    }
  });
});

describe("ops alerts reach the phone in plain words", () => {
  test("every ACTIVE ops alert kind has a trader label; the parked ones have none", () => {
    for (const k of OPS_ALERT_KINDS) expect(ALERT_LABELS[k], `no ALERT_LABELS entry for ${k}`).toBeDefined();
    for (const k of PARKED_ALERT_KINDS) expect(ALERT_LABELS[k]).toBeUndefined();
  });

  test("every kind raised under scripts/ops is declared (active or parked)", () => {
    const raised = new Set<string>();
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts")) for (const m of readFileSync(p, "utf8").matchAll(/alert\??\.?\(\s*"([a-z0-9_]+)"|\)\(\s*"([a-z0-9_]+)"\s*,\s*\{/g)) raised.add((m[1] ?? m[2])!);
      }
    };
    walk(join(REPO, "scripts", "ops"));
    const declared = [...OPS_ALERT_KINDS, ...PARKED_ALERT_KINDS] as readonly string[];
    expect(raised.size).toBeGreaterThanOrEqual(5);
    for (const k of raised) expect(declared).toContain(k);
  });
});

describe("the PARKED Caddy template still routes TradingView correctly (review CRITICAL-1)", () => {
  const caddyBin = Bun.which("caddy");
  // Caddy SORTS `handle` blocks (path matchers by length), so a bare `handle /webhook* { 403 }` used to
  // run BEFORE `handle @tradingview` and refuse every alert. The order must hold in the ADAPTED JSON.
  test.skipIf(!caddyBin)("in the adapted JSON, the TradingView route runs before the /webhook 403, and /health/live before /health/*", () => {
    const { mkdtempSync, writeFileSync, rmSync } = require("node:fs") as typeof import("node:fs");
    const d = mkdtempSync(join(require("node:os").tmpdir(), "r5-caddy-order-"));
    try {
      writeFileSync(join(d, "site.caddy"), readFileSync(join(REPO, "deploy", "parked", "caddy", "bastrade.caddy"), "utf8"));
      const a = Bun.spawnSync([caddyBin!, "adapt", "--config", join(d, "site.caddy"), "--adapter", "caddyfile"], { stdout: "pipe", stderr: "pipe" });
      expect(a.exitCode).toBe(0);
      const json = JSON.parse(a.stdout.toString());
      // Depth-first, in evaluation order: every route with its matcher and a short description of its handlers.
      const flat: { match: string; handle: string }[] = [];
      const walk = (routes: unknown[]): void => {
        for (const r of routes as { match?: unknown; handle?: { handler: string; routes?: unknown[]; status_code?: number; upstreams?: { dial: string }[] }[] }[]) {
          flat.push({ match: JSON.stringify(r.match ?? null), handle: JSON.stringify(r.handle ?? []) });
          for (const h of r.handle ?? []) if (h.routes) walk(h.routes);
        }
      };
      walk(json.apps.http.servers.srv0.routes);
      const tv = flat.findIndex((x) => x.match.includes("52.89.214.238") && x.match.includes('"/webhook"'));
      const deny = flat.findIndex((x) => x.match.includes("/webhook") && !x.match.includes("52.89.214.238") && (x.handle.includes('"status_code":403') || flat[flat.indexOf(x) + 1]?.handle.includes('"status_code":403')));
      expect(tv).toBeGreaterThanOrEqual(0);
      expect(deny).toBeGreaterThanOrEqual(0);
      expect(tv).toBeLessThan(deny);
      const live = flat.findIndex((x) => x.match.includes('"/health/live"'));
      const other = flat.findIndex((x) => x.match.includes('"/health/*"'));
      expect(live).toBeLessThan(other);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
