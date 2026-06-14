import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  server: {
    port: 3000,
  },
  // The app uses the "@/" import alias (mapped to ./app in tsconfig). Provide it
  // as a real Vite resolve.alias so it resolves consistently across the prod
  // build AND the dev SSR module runner. (The previous `resolve.tsconfigPaths`
  // key was not a valid Vite option and silently failed in dev.)
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./app", import.meta.url)),
    },
  },
  plugins: [
    tailwindcss(),
    // TanStack Start owns file-based routing. We keep app code under app/
    // (per the migration plan) instead of the default src/.
    //
    // PRODUCTION SERVER TARGET
    // ------------------------
    // This Vite-based build of TanStack Start emits a *self-hostable Node* target:
    //   • dist/client/          — static client assets
    //   • dist/server/server.js — the universal fetch handler ({ fetch(req) => Response })
    // There is no bundled port-listening server and no Nitro/.output here; we run
    // it on Node via `server.mjs` (srvx), which serves dist/client and forwards
    // the rest to dist/server/server.js. We pin staticNodeEnv so the server bundle
    // is compiled for a stable Node production runtime (NODE_ENV=production baked
    // in), which is the target the systemd unit + Caddy front.
    tanstackStart({
      srcDirectory: "app",
      server: {
        build: {
          staticNodeEnv: true,
        },
      },
    }),
    // React's Vite plugin must come after Start's plugin.
    viteReact(),
  ],
});
