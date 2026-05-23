// Static serving for the dashboard UI (Task 1.10). The control panel is a single index.html
// + one vanilla app.js + one styles.css under src/dashboard/ (no build step, no deps). We read
// them ONCE at module load (like db.ts reads schema.sql) and serve from memory — no per-request
// fs hit, and the asset set is fixed/allow-listed so there is no path-traversal surface.
//
// Served PUBLICLY (no cookie): the HTML/JS/CSS are just the shell; every data call the JS makes
// is gated by the auth middleware, and the JS shows the login form until /api/status succeeds.

import { readFileSync } from "fs";
import { join } from "path";

const DASHBOARD_DIR = join(import.meta.dir, "..", "dashboard");

interface Asset {
  body: string;
  contentType: string;
}

// Fixed allow-list of servable assets keyed by request path. Anything else → not a static route.
const ASSETS: Record<string, Asset> = {
  "/": { body: read("index.html"), contentType: "text/html; charset=utf-8" },
  "/index.html": { body: read("index.html"), contentType: "text/html; charset=utf-8" },
  "/app.js": { body: read("app.js"), contentType: "text/javascript; charset=utf-8" },
  "/styles.css": { body: read("styles.css"), contentType: "text/css; charset=utf-8" },
};

function read(name: string): string {
  return readFileSync(join(DASHBOARD_DIR, name), "utf-8");
}

/**
 * Serve a dashboard static asset for a GET request, or null if `pathname` is not one we own
 * (the caller then falls through to its 404). Only GET is served.
 */
export function serveStatic(method: string, pathname: string): Response | null {
  if (method !== "GET") return null;
  const asset = ASSETS[pathname];
  if (!asset) return null;
  return new Response(asset.body, {
    headers: { "content-type": asset.contentType, "cache-control": "no-cache" },
  });
}
