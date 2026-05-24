// Dashboard auth (design-spec §4): password login → HMAC-signed session cookie that guards
// every /api/* route EXCEPT /api/login. The webhook (its own shared secret) and /health are
// public and never see this gate.
//
// Cookie scheme (no extra deps — node:crypto only):
//   value     = "<issuedAtMs>"                       (the mint time; HMAC-protected so it is
//                                                      trustworthy and drives server-side expiry)
//   signature = base64url( HMAC-SHA256(value, sessionSecret) )
//   cookie    = "<value>.<signature>"
// Verification recomputes the HMAC over `value`, constant-time-compares it to the supplied
// signature, AND checks `issuedAtMs` is within SESSION_MAX_AGE_MS of now (C1 — Max-Age is
// browser-only; a leaked cookie must NOT replay forever server-side). A forged/garbage/expired
// cookie fails → 401. We keep the cookie stateless (no server-side session table) — it is a
// single shared operator login, and the signature+freshness are the only things that matter.
// Tokens/passwords are NEVER logged or echoed.
//
// FAIL-CLOSED (I1): an empty `sessionSecret` (or `password`) refuses to authenticate ANYTHING.
// With an empty HMAC key, createHmac("sha256","") still produces a signature, so an attacker
// who knows the scheme could forge a valid cookie and bypass the password entirely. We guard
// every signing/verifying path on a non-empty secret. (createApp also refuses to start on
// empty secrets — see assertAuthConfigured.)

import { createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "bt_session";

/**
 * Server-side session lifetime. Mirrors the cookie's Max-Age (43200s = 12h) so a leaked cookie
 * stops working server-side at the same time the browser would have dropped it. The issuedAt is
 * HMAC-protected, so this is a trustworthy expiry the client cannot extend.
 */
export const SESSION_MAX_AGE_MS = 43200 * 1000;

export interface AuthConfig {
  /** The dashboard password (from config.dashboardPassword in production). */
  password: string;
  /** The HMAC key for signing the session cookie (from config.sessionSecret). */
  sessionSecret: string;
}

/** True iff a config has a usable (non-empty) session secret. */
function hasSecret(cfg: AuthConfig): boolean {
  return cfg.sessionSecret.length > 0;
}

/** Sign `value` with the session secret, returning base64url HMAC-SHA256. */
function sign(value: string, secret: string): string {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

/** Constant-time string equality (length-safe). Returns false for mismatched lengths. */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) {
    // timingSafeEqual throws on length mismatch; compare against self to keep the work
    // roughly constant and avoid leaking length via an early return shape.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** True iff `password` matches the configured dashboard password (constant-time). */
export function passwordMatches(password: string, cfg: AuthConfig): boolean {
  // Fail closed (I1): an unset password OR an unset session secret must never authenticate.
  // Without a session secret a successful login would mint a cookie signed with an empty key —
  // i.e. a forgeable cookie — so we refuse to issue one in the first place.
  if (cfg.password.length === 0 || !hasSecret(cfg)) return false;
  return safeEqual(password, cfg.password);
}

/**
 * Assert the auth config is usable, or throw a loud error. createApp calls this so a
 * misconfigured server (empty DASHBOARD_PASSWORD / SESSION_SECRET) refuses to start rather
 * than silently exposing a forgeable, password-less dashboard that arms a real broker account.
 */
export function assertAuthConfigured(cfg: AuthConfig): void {
  const missing: string[] = [];
  if (cfg.password.length === 0) missing.push("DASHBOARD_PASSWORD");
  if (cfg.sessionSecret.length === 0) missing.push("SESSION_SECRET");
  if (missing.length > 0) {
    throw new Error(
      `Dashboard auth misconfigured: ${missing.join(" and ")} must be set (fail-closed). ` +
        `Set them in the environment / .env before starting the server.`,
    );
  }
}

/** Mint a fresh signed cookie value (`<issuedAtMs>.<signature>`). */
export function mintCookieValue(cfg: AuthConfig, nowMs: number = Date.now()): string {
  const value = String(nowMs);
  return `${value}.${sign(value, cfg.sessionSecret)}`;
}

/**
 * Verify a `<value>.<signature>` cookie: non-empty secret (I1), valid HMAC, and a fresh
 * (non-expired) issuedAt (C1). Any failure → false. `nowMs` is injectable for tests.
 */
export function verifyCookieValue(raw: string, cfg: AuthConfig, nowMs: number = Date.now()): boolean {
  // I1: fail closed on an empty secret — never authenticate against an empty HMAC key.
  if (!hasSecret(cfg)) return false;

  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return false;
  const value = raw.slice(0, dot);
  const signature = raw.slice(dot + 1);
  if (signature.length === 0) return false;

  // Authenticity first: a tampered value would change the HMAC and fail here.
  if (!safeEqual(signature, sign(value, cfg.sessionSecret))) return false;

  // C1: server-side expiry. issuedAt is HMAC-protected (just verified), so it is trustworthy.
  const issuedAt = Number(value);
  if (!Number.isFinite(issuedAt)) return false;
  if (nowMs - issuedAt > SESSION_MAX_AGE_MS) return false;
  // Guard against an absurd future-dated issuedAt (clock skew tolerated within the window).
  if (issuedAt - nowMs > SESSION_MAX_AGE_MS) return false;

  return true;
}

/** Parse the request's Cookie header into a name→value map. */
function parseCookies(req: Request): Map<string, string> {
  const out = new Map<string, string>();
  const header = req.headers.get("cookie");
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name) out.set(name, value);
  }
  return out;
}

/** True iff the request carries a valid signed session cookie. */
export function isAuthenticated(req: Request, cfg: AuthConfig): boolean {
  const cookie = parseCookies(req).get(SESSION_COOKIE);
  if (!cookie) return false;
  return verifyCookieValue(cookie, cfg);
}

/**
 * Build the Set-Cookie header for a freshly minted session. HttpOnly (no JS access),
 * SameSite=Strict (CSRF defence), Path=/. `Secure` is added when the request is HTTPS so
 * local plain-HTTP dev/tests still work while production (behind TLS) gets the flag.
 */
export function buildSessionCookie(cfg: AuthConfig, secure: boolean, nowMs?: number): string {
  const value = mintCookieValue(cfg, nowMs);
  const maxAgeSec = Math.floor(SESSION_MAX_AGE_MS / 1000);
  const attrs = [`${SESSION_COOKIE}=${value}`, "HttpOnly", "SameSite=Strict", "Path=/", `Max-Age=${maxAgeSec}`];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

/** Build the Set-Cookie header that clears the session (logout). */
export function buildClearCookie(secure: boolean): string {
  const attrs = [`${SESSION_COOKIE}=`, "HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=0"];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

/** True if the request arrived over HTTPS (so the Secure cookie flag is appropriate). */
export function isSecureRequest(req: Request): boolean {
  if (new URL(req.url).protocol === "https:") return true;
  return req.headers.get("x-forwarded-proto") === "https";
}

/**
 * Handle POST /api/login: read {password}, constant-time compare, and on success issue the
 * signed cookie. Never logs or echoes the password. Returns 401 on mismatch.
 */
export async function handleLogin(req: Request, cfg: AuthConfig): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
  }
  const password = typeof (body as { password?: unknown })?.password === "string"
    ? (body as { password: string }).password
    : "";
  if (!passwordMatches(password, cfg)) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  return Response.json(
    { ok: true },
    { headers: { "set-cookie": buildSessionCookie(cfg, isSecureRequest(req)) } },
  );
}

/** Handle POST /api/logout: always succeed, clearing the cookie. */
export function handleLogout(req: Request): Response {
  return Response.json(
    { ok: true },
    { headers: { "set-cookie": buildClearCookie(isSecureRequest(req)) } },
  );
}
