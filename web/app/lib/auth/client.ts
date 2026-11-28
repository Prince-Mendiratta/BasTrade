// Better Auth browser client. Safe to import from client components — it talks
// only to this app's own /api/auth endpoints (never to the trading core).
//
// baseURL is left to default to the current origin so the same build works in
// dev (localhost:3000) and behind Caddy in production without rebuilds.

import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient();

export const { signIn, signOut, useSession, getSession } = authClient;
