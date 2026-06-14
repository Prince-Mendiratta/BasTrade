// /login — the only route outside the authed shell. Renders the split-screen
// sign-in experience. If a valid session already exists we bounce straight to
// the post-login destination (default home), so a logged-in operator never sees
// the form.

import { createFileRoute, redirect } from "@tanstack/react-router";
import { fetchSession } from "@/lib/auth/guard";
import { LoginPage } from "@/components/auth/login-page";

/** Validate the `?redirect=` search param (where to go after a successful login). */
interface LoginSearch {
  redirect: string;
}

function safeRedirect(value: unknown): string {
  // Only allow same-app absolute paths — never an external URL (open-redirect guard).
  if (typeof value === "string" && value.startsWith("/") && !value.startsWith("//")) {
    return value;
  }
  return "/";
}

export const Route = createFileRoute("/login")({
  validateSearch: (search: Record<string, unknown>): LoginSearch => ({
    redirect: safeRedirect(search.redirect),
  }),
  beforeLoad: async ({ search }) => {
    const session = await fetchSession();
    if (session) {
      throw redirect({ to: search.redirect });
    }
  },
  component: LoginRoute,
});

function LoginRoute() {
  const { redirect: redirectTo } = Route.useSearch();
  return <LoginPage redirectTo={redirectTo} />;
}
