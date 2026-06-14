import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  server: {
    port: 3000,
  },
  resolve: {
    tsconfigPaths: true,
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
