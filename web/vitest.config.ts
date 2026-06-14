import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import viteReact from "@vitejs/plugin-react";

// Two Vitest projects, both on Node (matching the app's runtime — `vite dev`
// SSR and the production server both run under Node):
//   • "component" — React component/unit tests in jsdom (tests/**).
//   • "server"    — server-only modules (auth server + better-sqlite3, the
//                   core-client) in a node environment (server-tests/**).
//
// The app uses the "@/" import alias (mapped to ./app in tsconfig). In the dev
// server / build that alias is resolved by the Start plugin / resolve.alias;
// here we map it with a real Vite `resolve.alias` so the same imports resolve.
const alias = { "@": fileURLToPath(new URL("./app", import.meta.url)) };

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        plugins: [viteReact()],
        resolve: { alias },
        test: {
          name: "component",
          environment: "jsdom",
          globals: true,
          setupFiles: ["./app/test/setup.ts"],
          include: ["tests/**/*.{test,spec}.{ts,tsx}"],
          css: true,
          restoreMocks: true,
        },
      },
      {
        resolve: { alias },
        test: {
          name: "server",
          environment: "node",
          globals: true,
          include: ["server-tests/**/*.{test,spec}.ts"],
          restoreMocks: true,
        },
      },
    ],
  },
});
