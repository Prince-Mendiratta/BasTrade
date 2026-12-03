// Wave 2 R4 — the systemd templates R5 will install (deploy/systemd/). R4 never installs them; this
// keeps them consistent with the repo: every script they run exists, the OnFailure wiring names the
// alert unit, the optional sd_notify watchdog stays opt-in (commented out), and the timer runs the
// watchdog every 15 s.

import { describe, it, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

describe("deploy/systemd R4 templates", () => {
  it("every ExecStart runs a script that exists in the repo", () => {
    for (const unit of ["deploy/systemd/bastrade-alert@.service", "deploy/systemd/bastrade-watchdog.service"]) {
      const exec = /^ExecStart=\S+\s+(\S+\.ts)/m.exec(read(unit));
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
    expect(read("deploy/systemd/bastrade-watchdog.service")).toMatch(/^StateDirectory=bastrade-watchdog$/m);
  });

  it("they use the final release layout (/home/prince/bastrade, R5) and R5's sandbox basics", () => {
    for (const unit of ["deploy/systemd/bastrade-alert@.service", "deploy/systemd/bastrade-watchdog.service"]) {
      const u = read(unit);
      expect(u).toMatch(/^WorkingDirectory=\/home\/prince\/bastrade\/current$/m);
      expect(u).toMatch(/^EnvironmentFile=\/home\/prince\/bastrade\/shared\/\.env$/m);
      expect(u).toMatch(/^ExecStart=\/home\/prince\/bastrade\/current\/runtime\/bun scripts\//m);
      expect(u).toMatch(/^User=prince$/m);
      expect(u).toMatch(/^Environment=BUN_RUNTIME_TRANSPILER_CACHE_PATH=0$/m);
      expect(u).toMatch(/^ProtectHome=read-only$/m);
      expect(u).not.toContain("/opt/bastrade");
    }
    // The alert unit is fully sandboxed; the watchdog must keep sudo working (no NoNewPrivileges).
    expect(read("deploy/systemd/bastrade-alert@.service")).toMatch(/^ProtectSystem=strict$/m);
    expect(read("deploy/systemd/bastrade-alert@.service")).toMatch(/^NoNewPrivileges=true$/m);
    expect(read("deploy/systemd/bastrade-watchdog.service")).not.toMatch(/^NoNewPrivileges=true$/m);
  });

  it("no secret is baked into a template", () => {
    for (const f of ["bastrade-alert@.service", "bastrade-watchdog.service", "bastrade-watchdog.timer", "bastrade.service.d/r4-alerting.conf", "bastrade-web.service.d/r4-alerting.conf"]) {
      expect(read(`deploy/systemd/${f}`)).not.toMatch(/TELEGRAM_BOT_TOKEN=|HEALTHCHECKS_PING_URL=|\d{5,}:[A-Za-z0-9_-]{30,}/);
    }
  });
});
