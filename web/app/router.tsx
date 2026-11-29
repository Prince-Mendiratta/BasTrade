import { createRouter as createTanStackRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";
import { RouteErrorComponent } from "./components/root-error";

/**
 * Router factory. TanStack Start's server/client entries import this as
 * `getRouter`; it is called once per request on the server and once on the
 * client for hydration.
 */
export function getRouter() {
  return createTanStackRouter({
    routeTree,
    defaultPreload: "intent",
    scrollRestoration: true,
    defaultPreloadStaleTime: 0,
    // L5 — any route without its own errorComponent gets the app error screen.
    defaultErrorComponent: RouteErrorComponent,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
