// Temp-dir helpers (test-infra). tests/setup/testEnv.ts points TMPDIR at a per-process tmpfs
// directory for speed; these name the two choices explicitly.

import { tmpdir } from "node:os";

/**
 * The REAL disk's temp dir (the one TMPDIR held before the preload moved it to tmpfs). Use it ONLY
 * where the assertion is the cost of an fsync'd commit on the production medium (the webhook latency
 * budget): such a test also belongs in the serial latency lane (LATENCY_LANE in scripts/test-lib.ts), so its
 * numbers are not measured against 8 busy workers.
 */
export function diskTmpdir(): string {
  return process.env.BASTRADE_TEST_DISK_TMPDIR ?? tmpdir();
}
