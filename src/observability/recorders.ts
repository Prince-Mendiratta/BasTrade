// T0b — recorder wiring for the production process (src/index.ts).
//
// Opt-in: nothing here runs unless RECORDER_ENABLED=1 (config.recorder.enabled).
//   • RawRecorder — redacted webhook bodies + raw order-update messages. index.ts creates it
//     and hands it to wireApp(), which wraps /webhook and taps the WSOrderUpdates onEvent hook.
//   • TickRecorder — its own market-data WebSocket, gated on window + today's session.
// Both register their stats under `recorders` in GET /api/metrics. Retention: raw files are
// pruned at boot (if outside the window) and daily at 16:00 IST; ticks are kept forever by
// default (TICK_RECORDING_RETENTION_DAYS=0) because expired-contract ticks cannot be re-fetched.

import type { Database } from "bun:sqlite";
import type { RecorderConfig } from "../config.ts";
import type { InstrumentResolver } from "../broker/instruments.ts";
import { pickIndexFutures, type FuturesMasterRow } from "../broker/futuresContracts.ts";
import { instrumentKey } from "../broker/wsTick.ts";
import { angelSessionRepo } from "../store/repositories.ts";
import { enabledSubscriptions } from "../bootstrap.ts";
import { getLogger } from "./logger.ts";
import { getMetrics } from "./metrics.ts";
import { msUntilNextIst } from "./maintenance.ts";
import { DailyNdjsonWriter, istDateOf, pruneRecordings } from "./ndjsonWriter.ts";
import { RawRecorder } from "./rawRecorder.ts";
import {
  TickRecorder,
  isInRecordingWindow,
  parseExtraTokens,
  parseRecordingWindow,
  type RecorderStream,
  type SubscriptionMode,
  type TickRecord,
} from "./tickRecorder.ts";

/** NSE "Nifty 50" spot index token (exchangeType 1). */
export const NIFTY_SPOT_TOKEN = "99926000";
const MODE_BY_NAME: Record<RecorderConfig["mode"], SubscriptionMode> = { ltp: 1, quote: 2, snap: 3 };

export interface RecorderStreamsDeps {
  cfg: RecorderConfig;
  db: Database;
  resolver: InstrumentResolver;
  /** NFO FUTIDX rows kept from the scrip master at boot (extractFuturesRows). */
  futuresRows: () => readonly FuturesMasterRow[];
  /** Today's IST date "YYYY-MM-DD" (picks unexpired contracts). */
  today: string;
}

/** The streams the tick recorder subscribes, de-duplicated by exchangeType:token. Never throws. */
export function recorderStreams(deps: RecorderStreamsDeps): RecorderStream[] {
  const mode = MODE_BY_NAME[deps.cfg.mode];
  const out: RecorderStream[] = [];
  const seen = new Set<string>();
  const add = (s: RecorderStream): void => {
    const k = instrumentKey(s.exchangeType, s.token);
    if (seen.has(k)) return;
    seen.add(k);
    out.push(s);
  };
  try {
    for (const sub of enabledSubscriptions(deps.db, deps.resolver)) {
      add({ exchangeType: 1, token: sub.token, mode, label: sub.symbol });
    }
  } catch {
    /* no equity streams this time */
  }
  add({ exchangeType: 1, token: NIFTY_SPOT_TOKEN, mode: 1, label: "NIFTY 50" });
  try {
    const rows = deps.futuresRows();
    for (const u of deps.cfg.futUnderlyings) {
      for (const c of pickIndexFutures(rows, { underlying: u, today: deps.today, count: deps.cfg.futContracts })) {
        add({ exchangeType: c.exchangeType, token: c.token, mode, label: c.tradingsymbol });
      }
    }
  } catch {
    /* no futures streams this time (master not loaded) */
  }
  for (const x of parseExtraTokens(deps.cfg.extraTokens)) {
    add({ exchangeType: x.exchangeType, token: x.token, mode, label: "extra" });
  }
  return out;
}

/** The raw recorder for wireApp(); null unless enabled. Secrets are added by wireApp. */
export function createRawRecorder(cfg: RecorderConfig, secrets: () => readonly (string | null | undefined)[]): RawRecorder | null {
  if (!cfg.enabled) return null;
  return new RawRecorder({ root: cfg.dir, flushIntervalMs: cfg.flushIntervalMs, maxBuffer: cfg.bufferMax, secrets });
}

export interface StartRecordersDeps {
  cfg: RecorderConfig;
  db: Database;
  apiKey: string;
  clientCode: string;
  /** Market-data WebSocket URL (config.angel.wsUrl). */
  wsUrl: string;
  resolver: InstrumentResolver;
  futuresRows: () => readonly FuturesMasterRow[];
  /** The raw recorder already passed to wireApp (started here), or null. */
  raw: RawRecorder | null;
  now?: () => Date;
}

export interface RecordersHandle {
  ticks: TickRecorder;
  raw: RawRecorder | null;
  /** Resolves once the boot-time prune has run. */
  ready: Promise<void>;
  stop(): Promise<void>;
}

/** Start the recorders. Returns null (and starts nothing) unless RECORDER_ENABLED. */
export function startRecorders(deps: StartRecordersDeps): RecordersHandle | null {
  if (!deps.cfg.enabled) return null;
  const now = deps.now ?? (() => new Date());
  const cfg = deps.cfg;
  const log = getLogger();
  let window;
  try {
    window = parseRecordingWindow(cfg.window);
  } catch (e) {
    // A typo in RECORDER_WINDOW_IST must never stop the trading server from booting.
    log.warn("recorder_window_invalid", { value: cfg.window, message: e instanceof Error ? e.message : String(e), using: "09:00-15:45" });
    window = parseRecordingWindow("09:00-15:45");
  }

  const writer = new DailyNdjsonWriter<TickRecord>({
    root: cfg.dir,
    name: "ticks",
    tsUsOf: (r) => r.recv_ts_us,
    flushIntervalMs: cfg.flushIntervalMs,
    maxBuffer: cfg.bufferMax,
  });
  const ticks = new TickRecorder({
    getSession: () => angelSessionRepo.get(deps.db),
    apiKey: deps.apiKey,
    clientCode: deps.clientCode,
    url: deps.wsUrl,
    streams: () =>
      recorderStreams({ cfg, db: deps.db, resolver: deps.resolver, futuresRows: deps.futuresRows, today: istDateOf(now()) }),
    writer,
    window,
    now,
  });

  const metrics = getMetrics();
  metrics.registerRecorder("ticks", () => ticks.stats());
  if (deps.raw) {
    const raw = deps.raw;
    metrics.registerRecorder("raw", () => raw.stats());
    raw.start();
  }

  function prune(): void {
    try {
      const today = istDateOf(now());
      const removed = [
        ...(deps.raw?.prune(cfg.rawRetentionDays, today) ?? []),
        ...pruneRecordings({ root: cfg.dir, fileNames: ["ticks.ndjson"], retentionDays: cfg.tickRetentionDays, today }),
      ];
      if (removed.length > 0) log.info("recordings_pruned", { files: removed.length });
    } catch (e) {
      log.warn("recordings_prune_failed", { message: e instanceof Error ? e.message : String(e) });
    }
  }

  let pruneTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  function schedulePrune(): void {
    if (stopped) return;
    pruneTimer = setTimeout(() => {
      prune();
      schedulePrune();
    }, msUntilNextIst("16:00", now()));
    (pruneTimer as { unref?: () => void }).unref?.();
  }

  ticks.start();
  schedulePrune();
  const ready = (async () => {
    if (!isInRecordingWindow(now(), window)) prune();
  })();
  log.info("recorders_started", { dir: cfg.dir, window: cfg.window, mode: cfg.mode, futures: cfg.futUnderlyings });

  return {
    ticks,
    raw: deps.raw,
    ready,
    async stop(): Promise<void> {
      stopped = true;
      if (pruneTimer) clearTimeout(pruneTimer);
      await Promise.all([ticks.stop(), deps.raw?.stop()]);
    },
  };
}
