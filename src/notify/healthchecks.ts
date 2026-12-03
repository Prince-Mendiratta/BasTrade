// Wave 2 R4 — the Healthchecks.io dead-man's switch (audit 05 §4.6). The only way to hear about a
// full VM / network outage without a second VM: if the pings STOP, Healthchecks.io itself alerts
// (through its own Telegram / email integrations).
//
//   • boot: POST <url>/start (the check shows "started"; the next success must follow within grace);
//   • every `intervalMs`: POST <url> when truly healthy, <url>/fail (body: the reasons) when not,
//     nothing during a drain (HealthModel.heartbeat: market hours → full readiness, outside → liveness);
//   • a failed ping is logged (sampled) and the next interval tries again. Fire-and-forget on a timer:
//     never awaited by anything on the trading path.
// The ping URL holds the check's UUID (a capability): it is never logged.

import { getLogger, type Logger } from "../observability/logger.ts";
import type { Heartbeat } from "./health.ts";

export interface HealthchecksDeps {
  pingUrl: string;
  intervalMs: number;
  heartbeat: () => Pick<Heartbeat, "healthy" | "reasons" | "skip">;
  /** Body of the /start ping (e.g. "core boot · prod"). */
  bootNote?: string;
  /** Default true. */
  sendStart?: boolean;
  timeoutMs?: number;
  fetch?: typeof fetch;
  log?: Logger;
}

export interface HealthchecksStats {
  pings: number;
  failures: number;
  lastResult: "ok" | "fail" | "error" | null;
  lastAt: string | null;
  lastError: string | null;
}

export class HealthchecksPinger {
  private timer: ReturnType<typeof setInterval> | null = null;
  private firstTimer: ReturnType<typeof setTimeout> | null = null;
  private inflight = false;
  private stopped = false;
  private readonly doFetch: typeof fetch;
  private readonly log: Logger;
  private readonly s: HealthchecksStats = { pings: 0, failures: 0, lastResult: null, lastAt: null, lastError: null };

  constructor(private readonly deps: HealthchecksDeps) {
    this.doFetch = deps.fetch ?? fetch;
    this.log = deps.log ?? getLogger();
  }

  start(): void {
    if (this.timer || this.firstTimer || this.stopped) return;
    if (this.deps.sendStart !== false) void this.ping("start", this.deps.bootNote ?? "core boot");
    // The first check soon after /start (≤ 10 s), then every interval: a restart fits a 2 min grace.
    const first = setTimeout(() => {
      if (this.stopped) return;
      this.tick();
      this.timer = setInterval(() => this.tick(), this.deps.intervalMs);
      (this.timer as { unref?: () => void }).unref?.();
    }, Math.min(10_000, this.deps.intervalMs));
    (first as { unref?: () => void }).unref?.();
    this.firstTimer = first;
  }

  stop(): void {
    this.stopped = true;
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One interval: evaluate, then ping (never two pings in flight). */
  tick(): void {
    if (this.inflight || this.stopped) return;
    let hb: Pick<Heartbeat, "healthy" | "reasons" | "skip">;
    try {
      hb = this.deps.heartbeat();
    } catch (e) {
      hb = { healthy: false, reasons: [`health_error: ${e instanceof Error ? e.message : String(e)}`], skip: false };
    }
    if (hb.skip) return;
    void this.ping(hb.healthy ? "" : "fail", hb.reasons.join("\n"));
  }

  private async ping(suffix: "" | "start" | "fail", body: string): Promise<void> {
    this.inflight = true;
    const url = suffix ? `${this.deps.pingUrl}/${suffix}` : this.deps.pingUrl;
    try {
      const res = await this.doFetch(url, { method: "POST", body: body.slice(0, 10_000), signal: AbortSignal.timeout(this.deps.timeoutMs ?? 10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.s.pings += 1;
      this.s.lastResult = suffix === "fail" ? "fail" : "ok";
      this.s.lastError = null;
    } catch (e) {
      this.s.failures += 1;
      this.s.lastResult = "error";
      const why = e instanceof Error ? (e.name === "TimeoutError" ? "timeout" : e.message) : String(e);
      this.s.lastError = why.split(this.deps.pingUrl).join("<ping-url>");
      if (this.s.failures === 1 || this.s.failures % 30 === 0) this.log.warn("healthchecks_ping_failed", { why: this.s.lastError, failures: this.s.failures });
    } finally {
      this.inflight = false;
      this.s.lastAt = new Date().toISOString();
    }
  }

  stats(): HealthchecksStats {
    return { ...this.s };
  }
}
