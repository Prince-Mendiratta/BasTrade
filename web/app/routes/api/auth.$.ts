// Better Auth HTTP handler — mounts the whole /api/auth/* surface (sign-in,
// sign-out, get-session, …) onto this app's server. The browser auth client
// talks here; this route never touches the trading core.
//
// Single-operator app: the public sign-up endpoint is blocked so no account can
// be created over HTTP. The only account is created by the operator seed
// (scripts/seed-operator.ts via auth.api.signUpEmail server-side).

import { createFileRoute } from "@tanstack/react-router";
import { getAuth } from "@/lib/auth/server";

function isSignUpAttempt(request: Request): boolean {
  const path = new URL(request.url).pathname;
  return request.method === "POST" && /\/sign-up(\/|$)/.test(path);
}

async function handle({ request }: { request: Request }): Promise<Response> {
  if (isSignUpAttempt(request)) {
    return Response.json(
      { error: "sign_up_disabled", message: "Sign-up is disabled (single operator)." },
      { status: 403 },
    );
  }
  return getAuth().handler(request);
}

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: handle,
      POST: handle,
    },
  },
});
