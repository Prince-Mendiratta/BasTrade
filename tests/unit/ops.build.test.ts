// R5 — a failed build / pre-flight step reports WHICH tests failed, not just the tail of the output.
import { expect, test } from "bun:test";
import { PREFLIGHT_TEST_ARGS, runStep } from "../../scripts/ops/lib/build.ts";

test("pre-flight runs the release's tests with a generous per-test timeout (a loaded VM made 5 s flaky)", () => {
  expect(PREFLIGHT_TEST_ARGS).toEqual(["test", "--timeout", "20000"]);
});

test("runStep's error carries the (fail) and error: lines from anywhere in the output, plus the tail", async () => {
  const script = [
    "console.log('(fail) suite > the interesting test [12ms]');",
    "console.log('error: expect(received).toBe(expected)');",
    "console.log('Expected: \\\"rolled_back\\\"');",
    "for (let i = 0; i < 200; i++) console.log(`(pass) filler ${i}`);",
    "process.exit(1);",
  ].join("\n");
  let msg = "";
  try {
    await runStep([process.execPath, "-e", script], { cwd: process.cwd(), env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, timeoutMs: 30_000, name: "fake tests", log: () => {} });
  } catch (e) {
    msg = e instanceof Error ? e.message : String(e);
  }
  expect(msg).toContain("(fail) suite > the interesting test");
  expect(msg).toContain("error: expect(received)");
  expect(msg).toContain("Expected:");
  expect(msg).toContain("(pass) filler 199");
});
