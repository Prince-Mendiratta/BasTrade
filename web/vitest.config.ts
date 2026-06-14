import { defineConfig } from "vitest/config";
import viteReact from "@vitejs/plugin-react";

// Component/unit tests run in jsdom. We deliberately do NOT load the
// TanStack Start SSR plugin here — component tests render in the browser
// environment, and the Start plugin's server transforms are not needed.
export default defineConfig({
  plugins: [viteReact()],
  resolve: { tsconfigPaths: true },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./app/test/setup.ts"],
    include: ["tests/**/*.{test,spec}.{ts,tsx}"],
    css: true,
    restoreMocks: true,
  },
});
