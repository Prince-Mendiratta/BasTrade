// R5 — the health gate after a restart. Both must pass before the deadline:
//   • the core is READY: GET /health/ready → 200 with a ready body (R4's loopback-only endpoint). If
//     that route does not exist yet (404), GET /health must be the BasTrade core
//     (`service: "bastrade"`) with `ready: true` — the alert worker has started, i.e. recovery is
//     done (src/server/webhook.ts). A 503 from /health/ready means "not ready", never a fallback.
//   • the dashboard serves its login page: GET /login → 200 text/html.
// Polls until both pass or the deadline expires; the result says what failed last.

export interface HealthTargets {
  coreUrl: string;
  webUrl: string | null;
}

export interface HealthOptions {
  timeoutMs: number;
  intervalMs?: number;
  /** Refuse a core that reports another BASTRADE_INSTANCE (dry runs pin "test"). */
  expectInstance?: string;
  /**
   * Optional liveness probe (child-process services): true, or WHICH service's process has exited — the
   * gate fails AT ONCE instead of waiting out the deadline. Lets the deadline be generous for slow
   * starts on a loaded VM without slowing down a release that is simply broken.
   */
  alive?: () => true | "core" | "web" | Promise<true | "core" | "web">;
  fetchImpl?: typeof fetch;
}

export interface CoreHealth {
  ok: boolean;
  via: "/health/ready" | "/health" | null;
  detail: string;
}

export interface HealthResult {
  ok: boolean;
  core: CoreHealth;
  web: { ok: boolean; detail: string } | null;
  ms: number;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function getJson(f: typeof fetch, url: string): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const res = await f(url, { signal: AbortSignal.timeout(2000), headers: { accept: "application/json" } });
  let body: Record<string, unknown> | null = null;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

function instanceProblem(body: Record<string, unknown> | null, expect?: string): string | null {
  if (!expect || !body || body.instance === undefined) return null;
  return body.instance === expect ? null : `the core reports instance ${String(body.instance)}, expected ${expect}`;
}

export async function checkCore(url: string, o: Pick<HealthOptions, "expectInstance" | "fetchImpl"> = {}): Promise<CoreHealth> {
  const f = o.fetchImpl ?? fetch;
  const base = url.replace(/\/+$/, "");
  try {
    const ready = await getJson(f, `${base}/health/ready`);
    // 404: a pre-R4 core. 403: R4's loopback guard refused us (it should not from 127.0.0.1) —
    // both fall back to /health. Anything else (200 / 503) is /health/ready's verdict.
    if (ready.status !== 404 && ready.status !== 403) {
      const b = ready.body;
      const inst = instanceProblem(b, o.expectInstance);
      if (inst) return { ok: false, via: "/health/ready", detail: inst };
      const isReady = ready.status === 200 && b !== null && b.ready !== false && (b.ready === true || b.status === "ready" || b.status === "ok" || b.ok === true);
      const reasons = Array.isArray(b?.reasons) && b.reasons.length ? ` (${(b.reasons as unknown[]).join(", ")})` : "";
      return { ok: isReady, via: "/health/ready", detail: isReady ? "ready" : `/health/ready → ${ready.status}${reasons || ` ${JSON.stringify(b)?.slice(0, 200)}`}` };
    }
    const h = await getJson(f, `${base}/health`);
    const b = h.body;
    if (h.status !== 200 || !b) return { ok: false, via: "/health", detail: `/health → ${h.status}` };
    if (b.service !== "bastrade") return { ok: false, via: "/health", detail: `/health is not the BasTrade core (service=${String(b.service)})` };
    const inst = instanceProblem(b, o.expectInstance);
    if (inst) return { ok: false, via: "/health", detail: inst };
    return b.ready === true ? { ok: true, via: "/health", detail: "ready" } : { ok: false, via: "/health", detail: "listening, not ready yet (recovery running)" };
  } catch (e) {
    return { ok: false, via: null, detail: `unreachable: ${errText(e)}` };
  }
}

/**
 * GET /login and follow up to 3 SAME-ORIGIN redirects (the dashboard canonicalises /login to
 * /login?redirect=%2F with a 307 — found by the dry run); the final page must be 200 text/html.
 */
export async function checkWeb(url: string, o: Pick<HealthOptions, "fetchImpl"> = {}): Promise<{ ok: boolean; detail: string }> {
  const f = o.fetchImpl ?? fetch;
  const origin = new URL(url).origin;
  let target = `${url.replace(/\/+$/, "")}/login`;
  const seen = new Set<string>();
  try {
    for (let hop = 0; hop <= 3; hop++) {
      if (seen.has(target)) return { ok: false, detail: `redirect loop at ${new URL(target).pathname}` };
      seen.add(target);
      const res = await f(target, { signal: AbortSignal.timeout(5000), redirect: "manual" });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        const loc = res.headers.get("location");
        if (!loc) return { ok: false, detail: `${new URL(target).pathname} → ${res.status} without a Location` };
        const next = new URL(loc, target);
        if (next.origin !== origin) return { ok: false, detail: `/login redirects off-site (${next.origin})` };
        target = next.href;
        continue;
      }
      const type = res.headers.get("content-type") ?? "";
      const text = await res.text();
      const path = `${new URL(target).pathname}${new URL(target).search}`;
      if (res.status !== 200) return { ok: false, detail: `${path} → ${res.status}` };
      if (!type.includes("text/html") || !/<html/i.test(text)) return { ok: false, detail: `${path} is not an HTML page (${type})` };
      return { ok: true, detail: `login page served (${path})` };
    }
    return { ok: false, detail: "too many redirects from /login" };
  } catch (e) {
    return { ok: false, detail: `unreachable: ${errText(e)}` };
  }
}

export async function waitHealthy(t: HealthTargets, o: HealthOptions): Promise<HealthResult> {
  const t0 = performance.now();
  const interval = o.intervalMs ?? 500;
  let core: CoreHealth = { ok: false, via: null, detail: "not checked" };
  let web: { ok: boolean; detail: string } | null = t.webUrl ? { ok: false, detail: "not checked" } : null;
  for (;;) {
    const dead = o.alive ? await o.alive() : true;
    if (dead !== true) {
      const exited = { ok: false, detail: `the ${dead} process exited (it crashed on start)` };
      const ms = Math.round(performance.now() - t0);
      return dead === "core" ? { ok: false, core: { ...exited, via: null }, web, ms } : { ok: false, core, web: exited, ms };
    }
    if (!core.ok) core = await checkCore(t.coreUrl, o);
    if (t.webUrl && web && !web.ok) web = await checkWeb(t.webUrl, o);
    const ok = core.ok && (web === null || web.ok);
    const elapsed = performance.now() - t0;
    if (ok || elapsed >= o.timeoutMs) return { ok, core, web, ms: Math.round(elapsed) };
    await new Promise((r) => setTimeout(r, Math.min(interval, o.timeoutMs - elapsed)));
  }
}
