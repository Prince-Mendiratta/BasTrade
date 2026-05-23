// Dashboard auth (design-spec §4): password login → HMAC-signed session cookie that guards
// every /api/* route EXCEPT /api/login. The webhook (its own shared secret) and /health are
// public and never see this gate.
//
// Cookie scheme (no extra deps — node:crypto only):
//   value     = "<issuedAtMs>"                       (an opaque payload; we only need to know
//                                                      the cookie was minted by us, not who)
//   signature = base64url( HMAC-SHA256(value, sessionSecret) )
//   cookie    = "<value>.<signature>"
// Verification recomputes the HMAC over `value` and constant-time-compares it to the supplied
// signature. A forged/garbage cookie fails the compare → 401. We deliberately keep the cookie
// stateless (no server-side session table) — it is a single shared operator login, and the
// signature is the only thing that matters. Tokens/passwords are NEVER logged or echoed.

import { createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "bt_session";

export interface AuthConfig {
  /** The dashboard password (from config.dashboardPassword in production). */
  password: string;
  /** The HMAC key for signing the session cookie (from config.sessionSecret). */
  sessionSecret: string;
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
  // An unset password ("") must never authenticate (would otherwise be an open door).
  if (cfg.password.length === 0) return false;
  return safeEqual(password, cfg.password);
}

/** Mint a fresh signed cookie value (`<issuedAtMs>.<signature>`). */
export function mintCookieValue(cfg: AuthConfig, nowMs: number = Date.now()): string {
  const value = String(nowMs);
  return `${value}.${sign(value, cfg.sessionSecret)}`;
}

/** Verify a `<value>.<signature>` cookie against the session secret. */
export function verifyCookieValue(raw: string, cfg: AuthConfig): boolean {
  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return false;
  const value = raw.slice(0, dot);
  const signature = raw.slice(dot + 1);
  if (signature.length === 0) return false;
  return safeEqual(signature, sign(value, cfg.sessionSecret));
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
  const attrs = [`${SESSION_COOKIE}=${value}`, "HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=43200"];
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
