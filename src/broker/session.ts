// TOTP daily session — log into SmartAPI and extract jwt + feed tokens.
//
// Auth is TOTP-based loginByPassword (research §1): positional clientcode / password
// (MPIN) / current 6-digit TOTP. On success the envelope's `data` carries jwtToken,
// refreshToken and feedToken. We need jwt (REST order auth) + feed (WebSocket LTP auth);
// both expire per trading day, so this runs each morning (POST /api/session).

import type { SmartApiRest } from "./smartApiRest.ts";
import type { AngelSession } from "../store/repositories.ts";

const LOGIN = "/rest/auth/angelbroking/user/v1/loginByPassword";

interface LoginData {
  jwtToken: string;
  refreshToken: string;
  feedToken: string;
}

/**
 * Log into SmartAPI with the day's TOTP and return the session tokens.
 *
 * `rest` posts UNAUTHED (no jwt yet); SmartApiRest throws BrokerError on a status:false
 * envelope, so a bad TOTP / MPIN propagates as a typed error. Returns generatedAt = now.
 */
export async function generateSession(
  rest: SmartApiRest,
  clientCode: string,
  mpin: string,
  totpCode: string,
): Promise<AngelSession> {
  const data = await rest.post<LoginData>(
    LOGIN,
    { clientcode: clientCode, password: mpin, totp: totpCode },
    { authed: false },
  );
  return {
    jwtToken: data.jwtToken,
    feedToken: data.feedToken,
    generatedAt: new Date().toISOString(),
  };
}
