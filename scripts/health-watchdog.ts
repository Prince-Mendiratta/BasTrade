#!/usr/bin/env bun
// Wave 2 R4 — the on-VM watchdog, ONE pass per run (bastrade-watchdog.timer runs it every 15 s;
// template: deploy/systemd/bastrade-watchdog.{service,timer}). It works when the core is dead:
//   1. GET <base>/health/live (2 s), then <base>/health/ready (3 s) — loopback, so /health/ready answers;
//   2. decideWatchdog (src/notify/watchdogCheck.ts): restart after 3 liveness failures in a row (5 min
//      cooldown, never a loop); page on readiness failures in market hours (re-paged every 10 min);
//      say when it is ready again;
//   3. `systemctl restart <unit>` when told to (`sudo -n` unless root), one Telegram message when there is a page;
//   4. persist the counters in $STATE_DIRECTORY/state.json.
// It does NOTHING while the maintenance flag file exists (R5's deploy / rollback / first migration
// create it: <root>/shared/MAINTENANCE, <root> = $BASTRADE_ROOT, which the unit sets, else
// ~/bastrade — resolved by the SAME function the deploy tools use, scripts/ops/lib/root.ts; or
// BASTRADE_MAINTENANCE_FILE from shared/.env) and never acts on a unit that is not running (`systemctl is-active` ≠ active/activating):
// a core someone stopped on purpose stays stopped (R4 review MED-3). A flag whose pid= is dead on
// this host is a leftover (kill -9, OOM, SSH drop): ignored. A flag on for more than
// BASTRADE_MAINTENANCE_MAX_MIN / MAINTENANCE_MAX_MIN (default 30) pages maintenance_stale — an
// UNREADABLE one too (obeyed, aged by its mtime; the page says it is unreadable).
//
//   bun scripts/health-watchdog.ts [--base http://127.0.0.1:8080] [--unit bastrade.service] [--state <file>] [--dry-run]
//   bun scripts/health-watchdog.ts --print-maintenance-file    # which flag file it obeys, then exit (probes nothing)

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { alertingConfigFromEnv, instanceFromEnv } from "../src/config.ts";
import { TelegramSender } from "../src/notify/telegram.ts";
import { decideWatchdog, initialWatchdogState, readMaintenanceFile, type MaintenanceEval, type WatchdogState } from "../src/notify/watchdogCheck.ts";
import { hostname } from "node:os";
import { escapeHtml } from "../src/notify/format.ts";
import { nseCalendar } from "../src/util/calendar.ts";
import { defaultRoot, maintenancePath } from "./ops/lib/root.ts";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}
const base = arg("--base", `http://127.0.0.1:${process.env.PORT ?? "8080"}`).replace(/\/+$/, "");
const unit = arg("--unit", "bastrade.service");
const statePath = arg("--state", join(process.env.STATE_DIRECTORY ?? "/var/lib/bastrade-watchdog", "state.json"));
const dryRun = process.argv.includes("--dry-run");
/** Agreed with R5: the flag file the ops scripts create for a maintenance window — the same root and the same function as theirs. */
const maintenanceFile = arg("--maintenance-file", maintenancePath(defaultRoot(process.env), process.env));
if (process.argv.includes("--print-maintenance-file")) {
  console.log(maintenanceFile);
  process.exit(0);
}

function loadState(): WatchdogState {
  try {
    return { ...initialWatchdogState(), ...(JSON.parse(readFileSync(statePath, "utf8")) as Partial<WatchdogState>) };
  } catch {
    return initialWatchdogState();
  }
}

async function probe(path: string, timeoutMs: number): Promise<{ status: number; body: Record<string, unknown> } | null> {
  try {
    const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    return { status: res.status, body };
  } catch {
    return null;
  }
}

const now = new Date();
const liveRes = await probe("/health/live", 2_000);
const live = liveRes !== null && liveRes.status === 200 && liveRes.body.ok === true;
const readyRes = live ? await probe("/health/ready", 3_000) : null;
const ready = readyRes === null ? null : readyRes.status === 200;
const reasons = Array.isArray(readyRes?.body.reasons) ? (readyRes!.body.reasons as unknown[]).map(String) : [];
// The core's own notion of market hours (its configured trading window) when it answers; the NSE
// calendar only when it does not (then only liveness matters anyway).
const marketHours = typeof readyRes?.body.marketHours === "boolean" ? (readyRes.body.marketHours as boolean) : nseCalendar().inMarketHours(now);

async function unitState(): Promise<string | null> {
  try {
    const p = Bun.spawn(["systemctl", "is-active", unit], { stdout: "pipe", stderr: "ignore" });
    const out = (await new Response(p.stdout).text()).trim();
    await p.exited;
    return out || null;
  } catch {
    return null; // no systemctl (a dev box): unknown
  }
}
/** A pid is alive on this host (signal 0; EPERM means it exists but is not ours). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}
function maintenance(): MaintenanceEval | null {
  const maxMin = Number(process.env.BASTRADE_MAINTENANCE_MAX_MIN ?? process.env.MAINTENANCE_MAX_MIN ?? 30);
  // MCX M7a — an unreadable flag is still obeyed, but aged by its mtime and paged after maxMin (it says so).
  const ev = readMaintenanceFile(maintenanceFile, {
    now: now.getTime(),
    hostname: hostname(),
    isAlive,
    maxMin: Number.isFinite(maxMin) && maxMin > 0 ? maxMin : 30,
    fs: { exists: existsSync, read: (p) => readFileSync(p, "utf8"), mtimeMs: (p) => statSync(p).mtimeMs },
  });
  if (ev?.deadPid) console.error(`health-watchdog: ignoring ${maintenanceFile}: its pid is not alive (a leftover from "${ev.reason}")`);
  if (ev?.unreadable) console.error(`health-watchdog: ${maintenanceFile} is unreadable; obeying it (${ev.reason})`);
  return ev;
}
const d = decideWatchdog(loadState(), { live, ready, reasons, marketHours, now: now.getTime(), unitState: await unitState(), maintenance: maintenance() });
if (d.restart && !dryRun) {
  // Root runs systemctl directly; otherwise `sudo -n` (the same sudoers rule R5's deployer needs).
  const cmd = process.getuid?.() === 0 ? ["systemctl", "restart", unit] : ["sudo", "-n", "systemctl", "restart", unit];
  const p = Bun.spawn(cmd, { stdout: "ignore", stderr: "pipe" });
  const code = await p.exited;
  if (code !== 0) d.page = { kind: "core_unresponsive", urgent: true, text: `${d.page?.text ?? ""} (systemctl restart ${unit} FAILED, exit ${code})` };
}
if (d.page) {
  const cfg = alertingConfigFromEnv(process.env);
  if (cfg.telegram && !dryRun) {
    const instance = instanceFromEnv(process.env.BASTRADE_INSTANCE);
    const head = `${instance === "prod" ? "" : `[${instance}] `}<b>${d.page.urgent ? "URGENT" : "NOTE"}</b> · BasTrade watchdog`;
    const text = `${head}\n${escapeHtml(d.page.text)}\n<code>${d.page.kind} · ${new Date(now.getTime() + 19_800_000).toISOString().slice(11, 16)} IST</code>`;
    const out = await new TelegramSender(cfg.telegram).send({ text, html: true, silent: !d.page.urgent });
    if (!out.ok) console.error(`health-watchdog: page not sent (${out.why})`);
  }
}
try {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(d.state));
} catch (e) {
  console.error(`health-watchdog: cannot write ${statePath}: ${e instanceof Error ? e.message : String(e)}`);
}
console.log(JSON.stringify({ live, ready, reasons, marketHours, restart: d.restart, page: d.page?.kind ?? null, dryRun }));
