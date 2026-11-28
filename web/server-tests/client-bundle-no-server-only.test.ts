// Regression guard: the server-only core client must NEVER reach the client bundle.
//
// `app/lib/core-client.ts` holds the core's dashboard password + session cookie
// and a `typeof window` guard that THROWS at module load if it is ever evaluated
// in a browser. When the Symbols screen turned interactive (Batch 5 mutations) a
// route started importing the *runtime value* `CoreClientError` from that module,
// which dragged the whole server-only file into the client bundle and crashed
// `/symbols` at load with:
//   "core-client is server-only and must never be imported into client code."
//
// The fix split the (client-safe) error class into `core-client-error.ts`. This
// test is the durable backstop so the leak can't silently come back: it builds
// the production client bundle and asserts no client asset contains the
// server-only markers. Prior dist-scans were one-off and missed this; this one
// runs in CI with every `vitest run`.
//
// It builds fresh (does not trust a stale dist/) so it always reflects the
// current source — the build is fast (~0.5s here; budget 120s for slower CI).

import { test, expect, describe, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const clientAssetsDir = join(webRoot, "dist", "client", "assets");

// Markers that mean a server-only module leaked into the client bundle.
const FORBIDDEN = [
  // The literal guard string thrown by core-client.ts in a browser.
  "server-only and must never",
  // The module path / id — present whenever core-client.ts is bundled client-side.
  "core-client",
  // The core login error message lives only in core-client.ts; if it appears in
  // the client bundle the server-only module leaked.
  "core login failed",
];

describe("client bundle does not include server-only modules", () => {
  beforeAll(() => {
    // Build the production bundle fresh so the scan reflects current source.
    execFileSync("npm", ["run", "build"], {
      cwd: webRoot,
      stdio: "ignore",
      env: process.env,
    });
  }, 120_000);

  test("no client asset contains the server-only core-client markers", () => {
    expect(existsSync(clientAssetsDir)).toBe(true);

    const jsFiles = readdirSync(clientAssetsDir).filter((f) => f.endsWith(".js"));
    expect(jsFiles.length).toBeGreaterThan(0);

    const offenders: Array<{ file: string; marker: string }> = [];
    for (const file of jsFiles) {
      const contents = readFileSync(join(clientAssetsDir, file), "utf8");
      for (const marker of FORBIDDEN) {
        if (contents.includes(marker)) offenders.push({ file, marker });
      }
    }

    expect(
      offenders,
      `server-only markers leaked into the client bundle:\n${offenders
        .map((o) => `  • ${o.file} contains ${JSON.stringify(o.marker)}`)
        .join("\n")}`,
    ).toEqual([]);
  });
});
