// POST /api/session — the morning login route.
//
// Derives the current TOTP from the configured secret (via an injected provider so tests
// pin it), calls generateSession against SmartAPI, persists jwt+feed via angelSessionRepo,
// and returns success/failure JSON. Kept out of webhook.ts so createApp stays thin — it
// just delegates to handleSession().
//
// G.1 — After persisting tokens we also kick off the LTP feed connect for every enabled
// symbol. Best-effort and non-blocking: a feed failure must NOT fail the route (the engine
// fails safe to outside_price_band without LTP). We `await` the connect so the audit row
// lands deterministically; on either outcome the audit row makes the result observable.
//
// G.1-followup — Symmetry with the LTP feed: the WSOrderUpdates push client must also come
// up on a fresh-day login (server up → first POST /api/session). Same best-effort + audit
// pattern; mirrors `decision/order_updates_connected` / `decision/order_updates_failed`.
//
// Token-shaped strings (jwt, feedToken) are redacted from any error string before persistence.

import type { Database } from "bun:sqlite";
import type { SmartApiRest } from "../broker/smartApiRest.ts";
import type { FeedSubscription, LtpFeed } from "../broker/feed.ts";
import { generateSession } from "../broker/session.ts";
import { angelSessionRepo, auditRepo, type AngelSession } from "../store/repositories.ts";
import { redactTokens } from "../util/redact.ts";

export interface SessionDeps {
  db: Database;
  /**
   * Wave 2 R3a — when present, the login goes through the SessionManager (single-flight with any
   * automatic re-mint, persisted + stamped there, and hot-swapped into the feeds). Absent → the v1
   * direct login + persist below.
   */
  mint?: () => Promise<AngelSession>;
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
  /**
   * G.1-followup — optional WSOrderUpdates auto-start hook. Mirrors the LTP feed pattern:
   * when supplied, the route also kicks off the order-update push client after a successful
   * login (audited; failures are non-fatal). Bootstrap wires this only when the env-toggle
   * has NOT selected the poller fallback.
   */
  startOrderUpdates?: () => Promise<unknown>;
  /**
   * R1 re-verify addendum — run once the session is persisted (bootstrap: ensureLiveEntriesReady,
   * the tag-sequence read), so the first live alert does not pay those REST reads on the hot
   * path. Best-effort: a failure is audited (`live_entries_not_ready: …`), never fails the login.
   */
  onSessionReady?: () => Promise<unknown>;
}

/** Handle POST /api/session: login → persist tokens → kick off feeds → JSON result. */
export async function handleSession(deps: SessionDeps): Promise<Response> {
  const { db, rest, totpProvider, credentials } = deps;
  let session: AngelSession;
  try {
    session = deps.mint
      ? await deps.mint()
      : await generateSession(rest, credentials.clientCode, credentials.mpin, totpProvider());
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    auditRepo.append(db, "error", null, null, `session_failed: ${message}`);
    return Response.json({ ok: false, error: message }, { status: 502 });
  }
  if (!deps.mint) angelSessionRepo.set(db, session);
  auditRepo.append(db, "order", null, "SESSION", null);

  // G.1 — auto-connect the LTP feed (best-effort, non-blocking).
  if (deps.connectLtpFeed && deps.enabledSubscriptions) {
    await connectFeedBestEffort(deps, session);
  }

  // G.1-followup — auto-start the order-update push client (best-effort, non-blocking).
  if (deps.startOrderUpdates) {
    await startOrderUpdatesBestEffort(deps, session);
  }

  if (deps.onSessionReady) {
    try {
      const r = await deps.onSessionReady();
      const ready = r === true || (typeof r === "object" && r !== null && (r as { ready?: unknown }).ready === true);
      if (r !== undefined && !ready) {
        const why = typeof r === "object" && r !== null ? String((r as { reason?: unknown }).reason ?? "not ready") : "not ready";
        auditRepo.append(db, "decision", null, null, `live_entries_not_ready: ${why}`);
      }
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      auditRepo.append(db, "decision", null, null, `live_entries_not_ready: ${redactTokens(raw, session)}`);
    }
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
 * Same pattern as connectFeedBestEffort, for the WSOrderUpdates push client. A failure here
 * (ws handshake refused, network unreachable) leaves the order-update stream cold — the
 * periodic reconciler is the long-tail safety net; the route still returns 200/ok.
 */
async function startOrderUpdatesBestEffort(
  deps: SessionDeps,
  session: AngelSession,
): Promise<void> {
  const { db } = deps;
  try {
    await deps.startOrderUpdates!();
    auditRepo.append(db, "decision", null, null, "order_updates_connected");
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    const safe = redactTokens(raw, session);
    auditRepo.append(db, "decision", null, null, `order_updates_failed: ${safe}`);
  }
}
