import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import viteReact from "@vitejs/plugin-react";

// Component/unit tests run in jsdom. We deliberately do NOT load the
// TanStack Start SSR plugin here — component tests render in the browser
// environment, and the Start plugin's server transforms are not needed.
//
// The app uses the "@/" import alias (mapped to ./app in tsconfig). In the dev
// server / build that alias is resolved by the Start plugin; here we map it with
// a real Vite `resolve.alias` so the same imports resolve under Vitest.
export default defineConfig({
  plugins: [viteReact()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./app", import.meta.url)),
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./app/test/setup.ts"],
    include: ["tests/**/*.{test,spec}.{ts,tsx}"],
    css: true,
    restoreMocks: true,
  },
});
