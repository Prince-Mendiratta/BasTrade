// The per-process tmpfs temp dirs of the test suite (see tests/setup/testEnv.ts). Side-effect free:
// imported by the preload and by scripts/test-core.ts (which sweeps after its run).

import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** The per-uid tmpfs root holding one directory per test process: /dev/shm/bastrade-test-<uid>/<pid>. */
export const TEST_TMPFS_ROOT = join("/dev/shm", `bastrade-test-${typeof process.getuid === "function" ? process.getuid() : "u"}`);

/** True if a process with this pid exists (EPERM = exists but not ours). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Remove the directories of test processes that are gone. Never throws. */
export function sweepTestTmpfs(root = TEST_TMPFS_ROOT): void {
  try {
    for (const name of readdirSync(root)) {
      const pid = Number(name.split("-")[0]);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !pidAlive(pid)) rmSync(join(root, name), { recursive: true, force: true });
    }
  } catch {
    /* no root yet, or not ours */
  }
}
