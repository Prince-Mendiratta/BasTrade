// Wave 2 R4 — the systemd templates R5 will install (deploy/systemd/, rendered per user and root by
// scripts/ops/render-units.ts). R4 never installs them; this
// keeps them consistent with the repo: every script they run exists, the OnFailure wiring names the
// alert unit, the optional sd_notify watchdog stays opt-in (commented out), and the timer runs the
// watchdog every 15 s.

import { describe, it, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderUnits } from "../../scripts/ops/lib/units.ts";

const ROOT = join(import.meta.dir, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
// The units are templates (@USER@ / @ROOT@); these checks read them rendered for a fixture user and root.
const FIX_USER = "btfix";
const FIX_ROOT = "/srv/btfix/bastrade";
const RENDERED = renderUnits(join(ROOT, "deploy", "systemd"), { user: FIX_USER, root: FIX_ROOT });
const rendered = (name: string): string => {
  const t = RENDERED.get(name);
  if (t === undefined) throw new Error(`not rendered: ${name}`);
  return t;
};

describe("deploy/systemd R4 templates", () => {
  it("every ExecStart runs a script that exists in the repo", () => {
    for (const unit of ["bastrade-alert@.service", "bastrade-watchdog.service"]) {
      const exec = /^ExecStart=\S+\s+(\S+\.ts)/m.exec(rendered(unit));
      expect(exec).not.toBeNull();
      expect(existsSync(join(ROOT, exec![1]!))).toBe(true);
    }
  });

  it("the core and dashboard drop-ins page through the alert unit", () => {
    for (const d of ["deploy/systemd/bastrade.service.d/r4-alerting.conf", "deploy/systemd/bastrade-web.service.d/r4-alerting.conf"]) {
      expect(read(d)).toMatch(/^OnFailure=bastrade-alert@%n\.service$/m);
    }
  });

  it("the sd_notify watchdog is opt-in: Type=notify / NotifyAccess / WatchdogSec are all commented out", () => {
    const conf = read("deploy/systemd/bastrade.service.d/r4-alerting.conf");
    for (const k of ["Type=notify", "NotifyAccess=all", "WatchdogSec="]) {
      expect(conf).toContain(`#${k}`);
      expect(conf).not.toMatch(new RegExp(`^${k}`, "m"));
    }
  });

  it("the watchdog timer fires every 15 s and the service keeps its state in StateDirectory", () => {
    expect(read("deploy/systemd/bastrade-watchdog.timer")).toMatch(/^OnUnitActiveSec=15s$/m);
    expect(rendered("bastrade-watchdog.service")).toMatch(/^StateDirectory=bastrade-watchdog$/m);
  });

  it("they use the release layout under the given root, as the given user, and R5's sandbox basics", () => {
    for (const unit of ["bastrade-alert@.service", "bastrade-watchdog.service"]) {
      const u = rendered(unit).split("\n");
      expect(u).toContain(`WorkingDirectory=${FIX_ROOT}/current`);
      expect(u).toContain(`EnvironmentFile=${FIX_ROOT}/shared/.env`);
      expect(u.some((l) => l.startsWith(`ExecStart=${FIX_ROOT}/current/runtime/bun scripts/`))).toBe(true);
      expect(u).toContain(`User=${FIX_USER}`);
      expect(u).toContain(`Environment=BASTRADE_ROOT=${FIX_ROOT}`);
      expect(u).toContain("Environment=BUN_RUNTIME_TRANSPILER_CACHE_PATH=0");
      expect(u).toContain("ProtectHome=read-only");
      expect(u.join("\n")).not.toContain("/opt/bastrade");
    }
    // The alert unit is fully sandboxed; the watchdog must keep sudo working (no NoNewPrivileges).
    expect(rendered("bastrade-alert@.service")).toMatch(/^ProtectSystem=strict$/m);
    expect(rendered("bastrade-alert@.service")).toMatch(/^NoNewPrivileges=true$/m);
    expect(rendered("bastrade-watchdog.service")).not.toMatch(/^NoNewPrivileges=true$/m);
  });

  it("no secret is baked into a template", () => {
    for (const f of ["bastrade-alert@.service.in", "bastrade-watchdog.service.in", "bastrade-watchdog.timer", "bastrade.service.d/r4-alerting.conf", "bastrade-web.service.d/r4-alerting.conf"]) {
      expect(read(`deploy/systemd/${f}`)).not.toMatch(/TELEGRAM_BOT_TOKEN=|HEALTHCHECKS_PING_URL=|\d{5,}:[A-Za-z0-9_-]{30,}/);
    }
  });
});
