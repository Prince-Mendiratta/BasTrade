// Authed layout (pathless). Every app screen lives under this route, so the
// whole shell is gated: beforeLoad resolves the operator session from cookies
// and bounces to /login (remembering the target) when there isn't one. The
// resolved session is published to route context for child screens + the shell.

import { createFileRoute, Outlet } from "@tanstack/react-router";
import { AppShell } from "@/components/shell/app-shell";
import { fetchSession, requireAuth } from "@/lib/auth/guard";

export const Route = createFileRoute("/_authed")({
  beforeLoad: async ({ location }) => {
    const session = await fetchSession();
    // No session → throws a redirect to /login carrying the target href.
    const authed = requireAuth({ session, href: location.href });
    return { session: authed };
  },
  component: AuthedLayout,
});

function AuthedLayout() {
  const { session } = Route.useRouteContext();
  return (
    <AppShell operatorEmail={session.user.email}>
      <Outlet />
    </AppShell>
  );
}
