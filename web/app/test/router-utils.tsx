import type { ReactNode } from "react";
import { render } from "@testing-library/react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { NAV_ITEMS } from "@/components/shell/nav-items";

/**
 * Render `ui` inside a memory router whose routes mirror the real nav tree.
 * The root route renders `ui` around an <Outlet/>, so shell components that
 * use Link / useRouterState resolve real, navigable routes — which is what
 * makes active-route highlighting testable.
 */
export async function renderWithRouter(
  ui: ReactNode,
  { initialLocation = "/" }: { initialLocation?: string } = {},
) {
  const rootRoute = createRootRoute({
    component: () => <>{ui ?? <Outlet />}</>,
  });

  const childRoutes = NAV_ITEMS.map((item) =>
    createRoute({
      getParentRoute: () => rootRoute,
      path: item.to,
      component: () => <div data-testid={`page-${item.label}`}>{item.label}</div>,
    }),
  );

  const routeTree = rootRoute.addChildren(childRoutes);

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialLocation] }),
    defaultPendingMinMs: 0,
  });

  // Resolve the initial match so RouterProvider renders synchronously.
  await router.load();

  const result = render(<RouterProvider router={router} />);
  return { ...result, router };
}
