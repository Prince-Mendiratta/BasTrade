// R5 — the post-restart health gate: the core must answer READY (/health/ready once R4 lands it,
// else /health with ready:true) and the dashboard must serve its login page.
import { afterEach, describe, expect, test } from "bun:test";
import { waitHealthy } from "../../scripts/ops/lib/health.ts";

type Handler = (path: string, n: number) => Response;
const servers: { stop: (force?: boolean) => void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});
function serve(h: Handler): string {
  let n = 0;
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => h(new URL(req.url).pathname + new URL(req.url).search, ++n) });
  servers.push(s);
  return `http://127.0.0.1:${s.port}`;
}
const json = (b: unknown, status = 200): Response => Response.json(b, { status });
const html = (s: string, status = 200): Response => new Response(s, { status, headers: { "content-type": "text/html; charset=utf-8" } });
const LOGIN = "<!DOCTYPE html><html><head><title>BasTrade</title></head><body>Sign in</body></html>";

describe("waitHealthy", () => {
  test("core /health/ready 200 + web /login → ok", async () => {
    const core = serve((p) => (p === "/health/ready" ? json({ ok: true, ready: true }) : json({}, 404)));
    const web = serve((p) => (p === "/login" ? html(LOGIN) : html("x", 404)));
    const r = await waitHealthy({ coreUrl: core, webUrl: web }, { timeoutMs: 2000, intervalMs: 20 });
    expect(r.ok).toBe(true);
    expect(r.core.via).toBe("/health/ready");
  });

  test("falls back to /health (service bastrade, ready true) when /health/ready is 404", async () => {
    const core = serve((p) => (p === "/health" ? json({ ok: true, service: "bastrade", ready: true }) : json({}, 404)));
    const r = await waitHealthy({ coreUrl: core, webUrl: null }, { timeoutMs: 2000, intervalMs: 20 });
    expect(r.ok).toBe(true);
    expect(r.core.via).toBe("/health");
    expect(r.web).toBeNull();
  });

  test("waits while the core is listening but not ready yet (listen-first boot)", async () => {
    const core = serve((p, n) => (p === "/health" ? json({ ok: true, service: "bastrade", ready: n > 6 }) : json({}, 404)));
    const r = await waitHealthy({ coreUrl: core, webUrl: null }, { timeoutMs: 3000, intervalMs: 10 });
    expect(r.ok).toBe(true);
  });

  test("a 503 from /health/ready means not ready (it does not fall back to /health)", async () => {
    const core = serve((p) => (p === "/health/ready" ? json({ ready: false }, 503) : json({ service: "bastrade", ready: true })));
    const r = await waitHealthy({ coreUrl: core, webUrl: null }, { timeoutMs: 300, intervalMs: 20 });
    expect(r.ok).toBe(false);
  });

  test("a 403 from /health/ready (R4: loopback-only, refused) falls back to /health", async () => {
    const core = serve((p) => (p === "/health/ready" ? json({ ok: false, error: "forbidden" }, 403) : json({ ok: true, service: "bastrade", ready: true })));
    const r = await waitHealthy({ coreUrl: core, webUrl: null }, { timeoutMs: 1000, intervalMs: 20 });
    expect(r.ok).toBe(true);
    expect(r.core.via).toBe("/health");
  });

  test("R4's /health/ready body: 200 only with ready:true; 503 with reasons is not ready", async () => {
    let ready = false;
    const core = serve((p) => (p === "/health/ready" ? json({ ready, reasons: ready ? [] : ["worker_not_started"], warnings: [], marketHours: false, checks: {} }, ready ? 200 : 503) : json({}, 404)));
    expect((await waitHealthy({ coreUrl: core, webUrl: null }, { timeoutMs: 200, intervalMs: 20 })).core.detail).toContain("worker_not_started");
    ready = true;
    expect((await waitHealthy({ coreUrl: core, webUrl: null }, { timeoutMs: 500, intervalMs: 20 })).ok).toBe(true);
  });

  test("a /health that is not the BasTrade core does not pass", async () => {
    const core = serve((p) => (p === "/health" ? json({ ok: true, ready: true, service: "something-else" }) : json({}, 404)));
    const r = await waitHealthy({ coreUrl: core, webUrl: null }, { timeoutMs: 300, intervalMs: 20 });
    expect(r.ok).toBe(false);
    expect(r.core.detail).toContain("service");
  });

  test("nothing listening → fails at the deadline with a reason", async () => {
    const core = serve(() => json({}));
    const url = core.replace(/:\d+$/, ":1"); // port 1: refused
    const t0 = performance.now();
    const r = await waitHealthy({ coreUrl: url, webUrl: null }, { timeoutMs: 400, intervalMs: 50 });
    expect(r.ok).toBe(false);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(380);
    expect(r.core.detail.length).toBeGreaterThan(0);
  });

  test("the web login page must be HTML 200", async () => {
    const core = serve(() => json({ service: "bastrade", ready: true }));
    const bad = serve(() => html("<html>oops</html>", 500));
    expect((await waitHealthy({ coreUrl: core, webUrl: bad }, { timeoutMs: 300, intervalMs: 20 })).ok).toBe(false);
    const notHtml = serve(() => json({ hello: 1 }));
    expect((await waitHealthy({ coreUrl: core, webUrl: notHtml }, { timeoutMs: 300, intervalMs: 20 })).ok).toBe(false);
  });

  test("follows the dashboard's same-origin redirect (/login → 307 /login?redirect=%2F → 200), found by the dry run", async () => {
    const core = serve(() => json({ service: "bastrade", ready: true }));
    const web = serve((p) =>
      p === "/login" ? new Response(null, { status: 307, headers: { location: "/login?redirect=%2F" } }) : html(LOGIN),
    );
    const r = await waitHealthy({ coreUrl: core, webUrl: web }, { timeoutMs: 1000, intervalMs: 20 });
    expect(r.ok).toBe(true);
  });

  test("a redirect to another origin, or a redirect loop, does not pass", async () => {
    const core = serve(() => json({ service: "bastrade", ready: true }));
    const away = serve(() => new Response(null, { status: 302, headers: { location: "https://example.com/login" } }));
    expect((await waitHealthy({ coreUrl: core, webUrl: away }, { timeoutMs: 300, intervalMs: 20 })).ok).toBe(false);
    const loop = serve(() => new Response(null, { status: 307, headers: { location: "/login" } }));
    expect((await waitHealthy({ coreUrl: core, webUrl: loop }, { timeoutMs: 300, intervalMs: 20 })).ok).toBe(false);
  });

  test("an optional liveness probe fails the gate AT ONCE when a service process has exited (no deadline wait)", async () => {
    const core = serve(() => json({}, 404));
    const url = core.replace(/:\d+$/, ":1");
    const t0 = performance.now();
    const r = await waitHealthy({ coreUrl: url, webUrl: null }, { timeoutMs: 20_000, intervalMs: 50, alive: () => "core" });
    expect(r.ok).toBe(false);
    expect(r.core.detail).toContain("core process exited");
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  test("an optional instance check refuses a core reporting another instance", async () => {
    const core = serve(() => json({ service: "bastrade", ready: true, instance: "prod" }));
    const r = await waitHealthy({ coreUrl: core, webUrl: null }, { timeoutMs: 300, intervalMs: 20, expectInstance: "test" });
    expect(r.ok).toBe(false);
  });
});
