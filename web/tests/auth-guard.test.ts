import { describe, it, expect } from "vitest";
import { isRedirect } from "@tanstack/react-router";
import { requireAuth } from "@/lib/auth/guard";

/**
 * Route-protection guard. `requireAuth` is the pure decision used by the authed
 * layout's beforeLoad: no session → throw a redirect to /login (preserving where
 * the user was headed); a session → return it so the layout can render.
 */
describe("requireAuth guard", () => {
  it("redirects unauthenticated requests to /login (preserving the target)", () => {
    let thrown: unknown;
    try {
      requireAuth({ session: null, href: "/positions" });
    } catch (err) {
      thrown = err;
    }
    expect(isRedirect(thrown)).toBe(true);
    // TanStack Router stows the navigation target under `.options`.
    const redirect = thrown as {
      options?: { to?: string; search?: { redirect?: string } };
    };
    expect(redirect.options?.to).toBe("/login");
    expect(redirect.options?.search?.redirect).toBe("/positions");
  });

  it("returns the session for authenticated requests (no redirect)", () => {
    const session = { user: { id: "op1", email: "operator@bastrade.local" } };
    const result = requireAuth({ session, href: "/" });
    expect(result).toBe(session);
  });

  it("does not loop: an authenticated request to /login is allowed through", () => {
    // requireAuth never redirects when a session exists, so the login route's
    // own redirect-away logic (authed → home) lives there, not here.
    const session = { user: { id: "op1", email: "operator@bastrade.local" } };
    expect(() => requireAuth({ session, href: "/login" })).not.toThrow();
  });
});
