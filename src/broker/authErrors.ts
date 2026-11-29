// Wave 2 R3a — which SmartAPI failures mean "the session is dead" (re-mint), as opposed to a
// business reject or a transport failure (retry / resolve).
//
// VERIFICATION STATUS (audit 05 §4.4 asks to pin the list from live responses):
//   • AG8001 "Invalid Token" — VERIFIED: SmartAPI forum staff ("AG8001 represents the invalid
//     token … if the Authorization token has expired the above message will be pushed"), our
//     research (docs/research/angelone-smartapi.md: the SDK's session-expiry hook fires on it).
//   • The rest are from SmartAPI's published error-code table as remembered; that page is
//     JavaScript-rendered and could not be fetched, so each is marked UNVERIFIED. Pin them from the
//     first live capture (the live canary, or an expired-token call made on purpose).
//   • HTTP 401 is an auth failure. HTTP 403 is deliberately NOT: Angel answers 403 for its rate
//     limit ("Access denied because of exceeding access rate"); re-minting on it would make things worse.
//   Refresh-token codes (AB8050 / AB8051) are not listed: BasTrade never uses the refresh token.

export interface SessionErrorCode {
  message: string;
  verified: boolean;
}

export const SESSION_ERROR_CODES: Readonly<Record<string, SessionErrorCode>> = {
  AG8001: { message: "Invalid Token", verified: true },
  AG8002: { message: "Token Expired", verified: false },
  AG8003: { message: "Token missing", verified: false },
  AB1010: { message: "AMX Session Expired", verified: false },
  AB1011: { message: "Client not login", verified: false },
};

/** True iff `e` is a SmartAPI error meaning the session (JWT) is no longer accepted. */
export function isSessionAuthError(e: unknown): boolean {
  // Structural (a BrokerError carries `errorcode`): no import of smartApiRest.ts, which uses this.
  if (!(e instanceof Error)) return false;
  const code = (e as { errorcode?: unknown }).errorcode;
  return typeof code === "string" && isSessionAuthCode(code);
}

/**
 * R3a review — the gateway refused the request for its TOKEN (HTTP 401, AG8001/AG8002/AG8003): it
 * definitely never reached the order system, so an ENTRY may be re-decided once after the re-mint.
 * AB1010 / AB1011 (session-side, after the gateway) are excluded on purpose.
 */
export function isGatewayTokenRejection(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { errorcode?: unknown }).errorcode;
  return code === "HTTP_401" || code === "AG8001" || code === "AG8002" || code === "AG8003";
}

export function isSessionAuthCode(code: string): boolean {
  return code === "HTTP_401" || Object.prototype.hasOwnProperty.call(SESSION_ERROR_CODES, code);
}
