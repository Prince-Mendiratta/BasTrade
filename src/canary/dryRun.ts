// T0b — the canary's --dry-run: the WHOLE live flow (guards, session login, quote, place,
// order book, modify, cancel, final check, order-update capture, fixture) against the
// in-process mock SmartAPI. No network, no credentials, no DB.

import { generateSession } from "../broker/session.ts";
import { buildResolver } from "../broker/instruments.ts";
import { REGISTERED_STATIC_IP, runCanary, type CanaryMode, type CanaryOptions, type CanaryReport } from "./canary.ts";
import type { QtyUnit } from "./mcx.ts";
import { makeCapturingRest, wsOrderUpdateTap } from "./io.ts";
import { MOCK_CREDS, MOCK_NOW, startMockAngel, type MockAngel, type MockAngelOptions } from "./mockAngel.ts";

export { MOCK_CREDS };

/** A Monday inside the canary window (fixed so dry runs are reproducible); the mock's clock. */
export const DRY_RUN_NOW = MOCK_NOW;

export interface DryRunOptions {
  modes: readonly CanaryMode[];
  outDir: string;
  settleMs?: number;
  log: (line: string) => void;
  /** Leave the mock running (tests inspect its requests, then close it). */
  keepMock?: boolean;
  mockOptions?: MockAngelOptions;
  /** Equity symbol in the mock master. Default SBIN. */
  symbol?: string;
  /** Abort (SIGINT/SIGTERM/SIGHUP) — same wiring as the live run. */
  signal?: AbortSignal;
  /** MCX: the --qty-unit to rehearse. Default "units"; null = not given (the refusal path). */
  qtyUnit?: QtyUnit | null;
  /** The clock for the canary AND the mock (default DRY_RUN_NOW, Monday 10:30 IST). */
  now?: () => Date;
  /** Extra canary options (underlying, MCX offsets, --mcx-skip, …). */
  extra?: Partial<CanaryOptions>;
}

export async function runDryRun(o: DryRunOptions): Promise<{ reports: CanaryReport[]; mock: MockAngel }> {
  const now = o.now ?? (() => DRY_RUN_NOW);
  const mock = await startMockAngel({ ...(o.mockOptions ?? {}), now: o.mockOptions?.now ?? now });
  const reports: CanaryReport[] = [];
  try {
    // The in-process mock has no rate limit: no read spacing in a dry run (a live run keeps 1 req/s).
    const { rest: loginRest } = makeCapturingRest({ baseUrl: mock.restUrl, apiKey: MOCK_CREDS.apiKey, getJwt: () => "", readMinIntervalMs: 0 });
    const session = await generateSession(loginRest, MOCK_CREDS.clientCode, MOCK_CREDS.mpin, "000000");
    const resolver = buildResolver(mock.scripRows);
    o.log(`[canary] DRY RUN against the in-process mock SmartAPI (${mock.restUrl}); clock pinned to ${now().toISOString()}`);
    for (const mode of o.modes) {
      const { rest, captures } = makeCapturingRest({ baseUrl: mock.restUrl, apiKey: MOCK_CREDS.apiKey, getJwt: () => session.jwtToken, readMinIntervalMs: 0 });
      const report = await runCanary(
        {
          mode,
          confirmLive: false,
          dryRun: true,
          symbol: o.symbol ?? "SBIN",
          settleMs: o.settleMs ?? 300,
          outDir: o.outDir,
          ...(mode === "mcx" ? { qtyUnit: o.qtyUnit === undefined ? "units" : o.qtyUnit } : {}),
          ...(o.extra ?? {}),
        },
        {
          rest,
          captures,
          orderUpdates: wsOrderUpdateTap({
            url: mock.orderUpdateUrl,
            jwtToken: session.jwtToken,
            feedToken: session.feedToken,
            apiKey: MOCK_CREDS.apiKey,
            clientCode: MOCK_CREDS.clientCode,
          }),
          resolveEquity: (s) => resolver.resolve(s),
          futuresRows: () => mock.scripRows,
          now,
          publicIp: async () => REGISTERED_STATIC_IP,
          secrets: [session.jwtToken, session.feedToken, MOCK_CREDS.apiKey, MOCK_CREDS.clientCode, MOCK_CREDS.mpin],
          log: o.log,
          ...(o.signal ? { signal: o.signal } : {}),
        },
      );
      reports.push(report);
    }
  } finally {
    if (!o.keepMock) mock.close();
  }
  return { reports, mock };
}
