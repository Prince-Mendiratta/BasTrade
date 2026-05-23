// POST /api/session — the morning login route.
//
// Derives the current TOTP from the configured secret (via an injected provider so tests
// pin it), calls generateSession against SmartAPI, persists jwt+feed via angelSessionRepo,
// and returns success/failure JSON. Kept out of webhook.ts so createApp stays thin — it
// just delegates to handleSession().

import type { Database } from "bun:sqlite";
import type { SmartApiRest } from "../broker/smartApiRest.ts";
import { generateSession } from "../broker/session.ts";
import { angelSessionRepo, auditRepo } from "../store/repositories.ts";

export interface SessionDeps {
  db: Database;
  rest: SmartApiRest;
  /** Returns the current 6-digit TOTP. Production wires this to totp(config secret). */
  totpProvider: () => string;
  credentials: { clientCode: string; mpin: string };
}

/** Handle POST /api/session: login → persist tokens → JSON result. */
export async function handleSession(deps: SessionDeps): Promise<Response> {
  const { db, rest, totpProvider, credentials } = deps;
  try {
    const session = await generateSession(
      rest,
      credentials.clientCode,
      credentials.mpin,
      totpProvider(),
    );
    angelSessionRepo.set(db, session);
    auditRepo.append(db, "order", null, "SESSION", null);
    return Response.json({ ok: true, generatedAt: session.generatedAt });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    auditRepo.append(db, "error", null, null, `session_failed: ${message}`);
    return Response.json({ ok: false, error: message }, { status: 502 });
  }
}
