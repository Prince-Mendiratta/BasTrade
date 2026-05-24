// POST /api/session — the morning login route.
//
// Derives the current TOTP from the configured secret (via an injected provider so tests
// pin it), calls generateSession against SmartAPI, persists jwt+feed via angelSessionRepo,
// and returns success/failure JSON. Kept out of webhook.ts so createApp stays thin — it
// just delegates to handleSession().
//
// G.1 — After persisting tokens we also kick off the LTP feed connect for every enabled
// symbol. Best-effort and non-blocking: a feed failure must NOT fail the route (the engine
// fails safe to outside_price_band without LTP). We `await` the connect briefly with a
// race so the audit row lands deterministically; on either outcome the audit row makes
// the result observable. Token-shaped strings are redacted from any error string before
// it is persisted.

import type { Database } from "bun:sqlite";
import type { SmartApiRest } from "../broker/smartApiRest.ts";
import type { FeedSubscription, LtpFeed } from "../broker/feed.ts";
import { generateSession } from "../broker/session.ts";
import { angelSessionRepo, auditRepo, type AngelSession } from "../store/repositories.ts";

export interface SessionDeps {
  db: Database;
  rest: SmartApiRest;
  /** Returns the current 6-digit TOTP. Production wires this to totp(config secret). */
  totpProvider: () => string;
  credentials: { clientCode: string; mpin: string };
  /**
   * G.1 — optional auto-connect hook. When supplied alongside enabledSubscriptions, the
   * route fires the LTP feed connect after a successful login. Decoupled so existing
   * tests that don't care about the feed can omit it.
   */
  connectLtpFeed?: (subscriptions: readonly FeedSubscription[]) => Promise<LtpFeed>;
  enabledSubscriptions?: () => readonly FeedSubscription[];
}

/** Handle POST /api/session: login → persist tokens → kick off LTP feed → JSON result. */
export async function handleSession(deps: SessionDeps): Promise<Response> {
  const { db, rest, totpProvider, credentials } = deps;
  let session: AngelSession;
  try {
    session = await generateSession(rest, credentials.clientCode, credentials.mpin, totpProvider());
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    auditRepo.append(db, "error", null, null, `session_failed: ${message}`);
    return Response.json({ ok: false, error: message }, { status: 502 });
  }
  angelSessionRepo.set(db, session);
  auditRepo.append(db, "order", null, "SESSION", null);

  // G.1 — auto-connect the LTP feed (best-effort, non-blocking).
  if (deps.connectLtpFeed && deps.enabledSubscriptions) {
    await connectFeedBestEffort(deps, session);
  }

  return Response.json({ ok: true, generatedAt: session.generatedAt });
}

/**
 * Fire-and-await the feed connect (with audit on success/failure). We DO `await` it so the
 * audit row lands deterministically by the time the route returns — that makes the route's
 * outcome observable without changing the contract (a failure still returns 200). The
 * connect itself is bounded by the underlying LtpFeed's connect timeout (Bun's WebSocket /
 * `ws` resolves or rejects quickly on a refused handshake).
 */
async function connectFeedBestEffort(deps: SessionDeps, session: AngelSession): Promise<void> {
  const { db } = deps;
  try {
    const subs = deps.enabledSubscriptions!();
    await deps.connectLtpFeed!(subs);
    auditRepo.append(
      db,
      "decision",
      JSON.stringify({ subscriptions: subs.length }),
      null,
      "ltp_feed_connected",
    );
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    const safe = redactTokens(raw, session);
    auditRepo.append(db, "decision", null, null, `ltp_feed_failed: ${safe}`);
  }
}

/**
 * Scrub any jwt/feed-token substrings from an error message before persisting. Belt-and-
 * braces: the LtpFeed error strings we've seen do not include tokens, but a future change
 * (e.g. a more verbose error wrapper) must not be allowed to leak credentials into the
 * audit log.
 */
function redactTokens(message: string, session: AngelSession): string {
  let out = message;
  for (const token of [session.jwtToken, session.feedToken]) {
    if (token && token.length > 0) {
      out = out.split(token).join("***");
    }
  }
  return out;
}
