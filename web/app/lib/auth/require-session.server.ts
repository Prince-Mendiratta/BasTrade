// SERVER-ONLY: the auth gate every MUTATION server function runs FIRST.
//
// A server function is an RPC endpoint reachable by anyone who can hit the app's
// server, so each mutation must independently verify the operator's Better Auth
// session — the route `beforeLoad` guard only protects navigation, not direct RPC
// invocation. This lives in a dedicated `.server.ts` module (imported ONLY by the
// server-only core-fns.ts) so the server runtime + Better Auth store are never
// pulled into the client bundle (TanStack Start import-protection / file-separation).
//
// It resolves the session from the request cookies and throws on no operator;
// the thrown error surfaces to the client as a failed RPC.

import { getRequestHeaders } from "@tanstack/react-start/server";
import type { OperatorSession } from "./guard";

export async function requireOperatorSession(): Promise<OperatorSession> {
  // Better Auth (better-sqlite3-backed) is imported lazily so even this
  // server-only module doesn't eagerly load the store at import time.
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
