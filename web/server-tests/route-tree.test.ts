// The committed app/routeTree.gen.ts must cover every route file (F6: it is committed so a fresh
// checkout typechecks). A new route without a regenerated tree fails here — regenerate with
// `npm run build` (or `npm run dev`) and commit the file.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const appDir = fileURLToPath(new URL("../app", import.meta.url));
const routesDir = join(appDir, "routes");

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return routeFiles(p);
    return /\.(tsx?|jsx?)$/.test(name) ? [p] : [];
  });
}

describe("routeTree.gen.ts", () => {
  test("imports every route file", () => {
    const tree = readFileSync(join(appDir, "routeTree.gen.ts"), "utf8");
    const files = routeFiles(routesDir);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const spec = `./${relative(appDir, f).replace(/\\/g, "/").replace(/\.(tsx?|jsx?)$/, "")}'`;
      expect(tree, `${spec} missing — regenerate app/routeTree.gen.ts (npm run build)`).toContain(spec);
    }
  });
});
