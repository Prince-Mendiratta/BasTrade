// Route-protection helpers shared by the authed layout.
//
// `requireAuth` is a pure decision (easy to unit-test): given a resolved session
// and the href the user was navigating to, it either returns the session or
// throws a TanStack Router `redirect` to /login that remembers the target.
//
// `fetchSession` is the server function the layout's beforeLoad calls to resolve
// the current session from the request cookies. It is server-only (it imports the
// Better Auth server instance) and returns a plain, serialisable session-or-null.

import { redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";

/** The minimal session shape the UI needs (id + email of the operator). */
export interface OperatorSession {
  user: { id: string; email: string; name?: string };
}

export interface RequireAuthArgs {
  /** The resolved session, or null when unauthenticated. */
  session: OperatorSession | null;
  /** The href the user is navigating to (preserved across the login redirect). */
  href: string;
}

/**
 * Gate a navigation: return the session when present, otherwise throw a redirect
 * to /login carrying the original destination so we can bounce back after login.
 */
export function requireAuth<T extends OperatorSession>(args: {
  session: T | null;
  href: string;
}): T {
  if (!args.session) {
    throw redirect({ to: "/login", search: { redirect: args.href } });
  }
  return args.session;
}

/**
 * Server function: resolve the current operator session from request cookies.
 * Returns a trimmed, serialisable session or null. Server-only — the Better Auth
 * instance (and its better-sqlite3 store) is loaded inside the handler so this
 * module stays importable from the (isomorphic) guard call sites.
 */
export const fetchSession = createServerFn({ method: "GET" }).handler(
  async (): Promise<OperatorSession | null> => {
    // Imported lazily inside the server handler so the better-sqlite3-backed auth
    // server is never pulled into the client bundle.
    const { getAuth } = await import("./server");
    const headers = getRequestHeaders();
    const session = await getAuth().api.getSession({ headers });
    if (!session?.user) return null;
    return {
      user: {
        id: session.user.id,
        email: session.user.email,
        name: session.user.name ?? undefined,
      },
    };
  },
);

/**
 * The auth gate every MUTATION server function runs FIRST. A server function is
 * an RPC endpoint reachable by anyone who can hit the app's server, so each
 * mutation must independently verify the operator's Better Auth session — the
 * route `beforeLoad` guard only protects navigation, not direct RPC invocation.
 *
 * Resolves the session from the request cookies and throws an Error (surfaced to
 * the client as a failed RPC) when there is no authenticated operator. Server-only:
 * the Better Auth instance is imported lazily inside the call so this stays out of
 * the client bundle.
 */
export async function requireOperatorSession(): Promise<OperatorSession> {
  // Both server-only imports are loaded lazily inside the call so this function
  // (and the modules that import it, e.g. the mutation server fns) never pull the
  // server runtime / Better Auth store into a client bundle. requireOperatorSession
  // is only ever invoked from inside createServerFn handlers.
  const { getRequestHeaders } = await import("@tanstack/react-start/server");
  const { getAuth } = await import("./server");
  const headers = getRequestHeaders();
  const session = await getAuth().api.getSession({ headers });
  if (!session?.user) {
    throw new Error("unauthorized");
  }
  return {
    user: {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name ?? undefined,
    },
  };
}
