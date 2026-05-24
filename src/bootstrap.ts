// Production wiring: build the full live app (SmartApiRest + InstrumentResolver + AngelSession
// provider + AngelBroker + createApp + reconciler). Kept as a separate module so:
//   (a) src/index.ts stays a thin process entrypoint, and
//   (b) the e2e test (tests/e2e/fullPipeline.test.ts) stands up the SAME wiring against
//       in-process mock HTTP / WS servers + an injected fixture instrument resolver — entirely
//       hermetically, no real network.
//
// What wireApp does NOT do: construct/open the SmartAPI LtpFeed. The feed needs jwt+feedToken
// which only exist AFTER POST /api/session, so the caller (index.ts or the e2e test) calls
// `connectLtpFeed(...)` AFTER login. The AngelBroker boots with a NullLtpSource that throws —
// the engine handles a missing LTP by skipping with outside_price_band (fail-safe).

import { Database } from "bun:sqlite";
import type { App } from "./server/webhook.ts";
import { createApp } from "./server/webhook.ts";
import { openDb } from "./store/db.ts";
import { settingsRepo, symbolsRepo } from "./store/repositories.ts";
import type { AuthConfig } from "./server/auth.ts";
import { SmartApiRest } from "./broker/smartApiRest.ts";
import { AngelBroker } from "./broker/angel.ts";
import { LtpFeed, type FeedSubscription } from "./broker/feed.ts";
import { totp } from "./broker/totp.ts";
import { reconcile } from "./execution/reconciler.ts";
import type { InstrumentResolver } from "./broker/instruments.ts";
import type { LtpSource } from "./broker/types.ts";
import type { AngelSession } from "./store/repositories.ts";
import { angelSessionRepo } from "./store/repositories.ts";

export interface WireConfig {
  /** sqlite DB path. ":memory:" is allowed for tests. */
  dbPath: string;
  /** Dashboard auth: password + HMAC session secret. */
  auth: AuthConfig;
  /** Angel One credentials + REST/WS endpoints. */
  angel: {
    apiKey: string;
    clientCode: string;
    mpin: string;
    totpSecret: string;
    /** REST base URL — e.g. "https://apiconnect.angelone.in" or a mock for tests. */
    restBaseUrl: string;
    /** WebSocket URL — e.g. "wss://smartapisocket.angelone.in/smart-stream" or a mock. */
    wsUrl: string;
  };
  /**
   * Already-built InstrumentResolver. Production loads it from the published scrip master via
   * loadInstrumentResolver(); the e2e injects a small fixture so it doesn't hit the network.
   */
  resolver: InstrumentResolver;
  /** Injected clock. Defaults to () => new Date(). */
  now?: () => Date;
}

export interface WiredApp {
  /** The built fetch handler — ready to hand to Bun.serve. */
  app: App;
  /** Underlying DB connection (production owns the lifetime). */
  db: Database;
  /** The live broker (exposed so callers can drive emitOrderUpdate / start the order poller). */
  broker: AngelBroker;
  /**
   * Build an LtpFeed for `subscriptions` using the session tokens currently in the DB, connect
   * it, and wire it as the broker's LtpSource. Returns the feed so the caller can close() it
   * on shutdown. Production calls this once after POST /api/session has succeeded; the e2e
   * test calls it after seeding angel_session via a real session login against the mock.
   */
  connectLtpFeed: (subscriptions: readonly FeedSubscription[]) => Promise<LtpFeed>;
  /**
   * Run the startup reconciler (Task 1.11). Production calls this before serving traffic.
   * Tests can omit it.
   */
  reconcileOnce: () => Promise<void>;
}

/** An LtpSource that always throws — used until a real LtpFeed is connected post-login. */
const NULL_LTP_SOURCE: LtpSource = {
  getLtp(symbol: string): number {
    throw new Error(`LTP source not yet connected (POST /api/session first; symbol "${symbol}")`);
  },
};

/**
 * Build the live app. Does NOT call Bun.serve — the caller owns the server lifecycle.
 * Does NOT connect the LTP feed — call `connectLtpFeed` after a session is minted.
 * Does NOT call reconcile() — exposed as `reconcileOnce` so the caller can sequence it.
 */
export function wireApp(cfg: WireConfig): WiredApp {
  const now = cfg.now ?? (() => new Date());
  const db = openDb(cfg.dbPath);
  // A brand-new prod DB boots ready: ensure the singleton settings row exists with safe defaults.
  settingsRepo.ensureDefault(db);

  // SmartApiRest: jwt is read from the persisted session row on every call (lazy). Before
  // POST /api/session it returns "" — every authed call then fails with a typed BrokerError,
  // which is exactly the safety we want (you cannot trade without a session).
  const rest = new SmartApiRest({
    baseUrl: cfg.angel.restBaseUrl,
    apiKey: cfg.angel.apiKey,
    getJwt: () => angelSessionRepo.get(db)?.jwtToken ?? "",
  });

  const broker = new AngelBroker({
    rest,
    resolver: cfg.resolver,
    ltpSource: NULL_LTP_SOURCE,
  });

  async function connectLtpFeed(subscriptions: readonly FeedSubscription[]): Promise<LtpFeed> {
    const session = angelSessionRepo.get(db);
    if (!session) {
      throw new Error("connectLtpFeed: no angel_session — POST /api/session first.");
    }
    const feed = new LtpFeed({
      url: cfg.angel.wsUrl,
      jwtToken: session.jwtToken,
      apiKey: cfg.angel.apiKey,
      clientCode: cfg.angel.clientCode,
      feedToken: session.feedToken,
      subscriptions,
    });
    await feed.connect();
    broker.setLtpSource(feed);
    return feed;
  }

  const app = createApp({
    broker,
    db,
    now,
    sessionRest: rest,
    totpProvider: () => totp(cfg.angel.totpSecret),
    sessionCredentials: { clientCode: cfg.angel.clientCode, mpin: cfg.angel.mpin },
    auth: cfg.auth,
    // Auto-connect the LTP feed on a successful /api/session. Best-effort and non-blocking —
    // the session route awaits the start of the attempt but the feed connect itself fires
    // and audits its own outcome (decision: ltp_feed_connected / ltp_feed_failed).
    connectLtpFeed,
    enabledSubscriptions: () => enabledSubscriptions(db, cfg.resolver),
  });

  return {
    app,
    db,
    broker,
    connectLtpFeed,
    reconcileOnce: () => reconcile({ broker, db, now }),
  };
}

/**
 * Build the list of enabled symbol subscriptions for the LTP feed. Reads `symbols` rows
 * with `enabled = 1` and resolves each to its SmartAPI symboltoken via the InstrumentResolver.
 * Unknown symbols (not in the scrip master) are silently skipped — the operator fixes them via
 * the dashboard. Exported so both the session route (auto-connect on login) and the boot-time
 * restart path (src/index.ts) share one helper.
 */
export function enabledSubscriptions(
  db: Database,
  resolver: InstrumentResolver,
): readonly FeedSubscription[] {
  const out: FeedSubscription[] = [];
  for (const cfg of symbolsRepo.listEnabled(db)) {
    try {
      const inst = resolver.resolve(cfg.symbol);
      out.push({ symbol: cfg.symbol, token: inst.symboltoken });
    } catch {
      // Symbol not in the scrip master → skip and let the operator fix it via the dashboard.
    }
  }
  return out;
}

export type { AngelSession };
