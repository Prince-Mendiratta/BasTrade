// DEFAULT-DENY for server functions (M1). A global function middleware —
// registered first in app/start.ts — that requires an operator session for EVERY
// server function before its own middleware, validator or handler runs. A new
// server function that forgets its own requireOperatorSession() call is still
// protected.
//
// The single exemption is `fetchSession` (app/lib/auth/guard.ts): the router's
// beforeLoad calls it to learn whether anyone is signed in, so it must answer
// "no session" rather than throw. It is matched on BOTH the function name and its
// source file, so a same-named function elsewhere is not exempt.
//
// The per-handler requireOperatorSession() calls stay as a second layer.

import { createMiddleware } from "@tanstack/react-start";

/** Thrown (and serialised to the caller) when a server fn is called without a session. */
export const NO_SESSION_ERROR = "unauthorized: no operator session";

/** The allow-list of ONE: server fns callable without an operator session. */
export const PUBLIC_SERVER_FNS: ReadonlyArray<{ name: string; file: string }> = [
  { name: "fetchSession", file: "app/lib/auth/guard.ts" },
];

/** The compiler-embedded server-fn metadata (Start's ServerFnMeta). */
interface FnMeta {
  id?: string;
  name?: string;
  filename?: string;
}

/** Normalise the compiler's filename ("/app/x.ts?tss-serverfn-split" → "app/x.ts"). */
function normaliseFile(filename: string): string {
  return filename.split("?")[0]!.replace(/\\/g, "/").replace(/^\/+/, "");
}

export function isPublicServerFn(meta: FnMeta | undefined | null): boolean {
  if (!meta?.name || !meta.filename) return false;
  const file = normaliseFile(meta.filename);
  return PUBLIC_SERVER_FNS.some(
    (p) => p.name === meta.name && (file === p.file || file.endsWith(`/${p.file}`)),
  );
}

export const requireSessionMiddleware = createMiddleware({ type: "function" }).server(
  async ({ next, serverFnMeta }) => {
    if (!isPublicServerFn(serverFnMeta)) {
      // Loaded lazily so the Better Auth server (better-sqlite3) never reaches a client bundle.
      const { requireOperatorSession } = await import("./require-session.server");
      try {
        await requireOperatorSession();
      } catch {
        throw new Error(NO_SESSION_ERROR);
      }
    }
    return next();
  },
);
