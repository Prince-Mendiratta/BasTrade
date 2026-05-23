import { config } from "./config.ts";

// Minimal runnable foundation. The real route handlers (POST /webhook,
// dashboard /api/*, /kite/callback) are implemented during the build phase
// — see docs/specs/design-spec.md. For now this just proves the server runs.

const server = Bun.serve({
  port: config.port,
  fetch(req) {
    const { pathname } = new URL(req.url);

    if (pathname === "/health") {
      return Response.json({ ok: true, service: "bastrade", ts: Date.now() });
    }

    // TODO(build): POST /webhook   — the hot path (alert -> decision -> order)
    // TODO(build): /api/*          — password-gated dashboard
    // TODO(build): GET /kite/callback — daily Zerodha auth redirect
    return new Response("Not found", { status: 404 });
  },
});

console.log(`BasTrade listening on http://localhost:${server.port}`);
