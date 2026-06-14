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
    tanstackStart({
      srcDirectory: "app",
    }),
    // React's Vite plugin must come after Start's plugin.
    viteReact(),
  ],
});
