// Production HTTP server entry for the BasTrade control-plane (TanStack Start).
//
// WHY THIS FILE EXISTS
// --------------------
// This version of TanStack Start (Vite 8 + @tanstack/react-start 1.168) does NOT
// emit a standalone, port-listening server. `vite build` produces:
//   • dist/client/         — static client assets (JS/CSS/favicon)
//   • dist/server/server.js — a *fetch-style* server entry: `{ fetch(request) => Response }`
// The server bundle SSRs the app + serves server functions, but it does not open
// a socket. Per the framework's self-hosting guide, you run it on Node by serving
// dist/client statically and forwarding everything else to the fetch handler.
//
// We use `srvx` (already a transitive dependency of Start — the same universal
// server family used internally) to do exactly that, programmatically, so the
// process boots with a single `node server.mjs`. This keeps the systemd ExecStart
// and `npm start` to one precise command and lets srvx read PORT/HOST from the
// environment (the systemd EnvironmentFile / web/.env).
//
// Build prerequisite: run `npm run build` first (this file imports dist/server).

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "srvx/node";
import { serveStatic } from "srvx/static";

const here = dirname(fileURLToPath(import.meta.url));
const clientDir = resolve(here, "dist/client");
const serverEntry = resolve(here, "dist/server/server.js");

if (!existsSync(serverEntry)) {
  console.error(
    `[bastrade-web] Missing build output at ${serverEntry}.\n` +
      `Run \`npm run build\` before starting the production server.`,
  );
  process.exit(1);
}

// The built server bundle's default export is the universal fetch handler
// ({ fetch(request) => Response }) produced by createServerEntry(...).
const { default: handler } = await import(serverEntry);

const port = Number(process.env.PORT ?? 3000);
// Bind to loopback only: Caddy (the public TLS terminator) reverse-proxies to us
// on 127.0.0.1. The app must never be directly reachable from the network.
const hostname = process.env.HOST ?? "127.0.0.1";

const server = serve({
  port,
  hostname,
  // serveStatic serves files found in dist/client (hashed /assets/*, favicon,
  // etc.) and falls through to `fetch` for everything else (SSR + server fns).
  middleware: [serveStatic({ dir: clientDir })],
  fetch: handler.fetch,
});

await server.ready();
console.log(`[bastrade-web] listening on http://${hostname}:${port}`);
