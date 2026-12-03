// Tests PARKED code (backups; Prince, 3 Dec 2026) — kept running so it does not rot.
// R5 — backup targets. Azure is NEVER contacted: the REST target is exercised against a local fake
// blob server on loopback, the az CLI target against a recording runner, plus a directory target.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AzureCliTarget, AzureRestTarget, DirTarget, type CliRunner } from "../../scripts/ops/lib/targets.ts";
import { startFakeBlobServer, type FakeBlobServer } from "../helpers/fakeBlob.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "r5-targets-"));
  dirs.push(d);
  return d;
}

describe("DirTarget (the local fake container)", () => {
  test("put / list / get / remove; never overwrites; refuses path traversal", async () => {
    const d = tmp();
    const t = new DirTarget(join(d, "remote"));
    writeFileSync(join(d, "a.bin"), "AAA");
    await t.put(join(d, "a.bin"), "daily/core/core-1.btbk");
    await expect(t.put(join(d, "a.bin"), "daily/core/core-1.btbk")).rejects.toThrow(/exists/);
    await expect(t.put(join(d, "a.bin"), "../escape.btbk")).rejects.toThrow();
    expect(await t.list("daily/")).toEqual([{ name: "daily/core/core-1.btbk", size: 3 }]);
    expect(await t.list("weekly/")).toEqual([]);
    await t.get("daily/core/core-1.btbk", join(d, "back.bin"));
    expect(readFileSync(join(d, "back.bin"), "utf8")).toBe("AAA");
    await t.remove("daily/core/core-1.btbk");
    expect(await t.list("")).toEqual([]);
  });
});

describe("AzureRestTarget (SAS, against a local fake blob server)", () => {
  let fake: FakeBlobServer;
  beforeAll(() => {
    fake = startFakeBlobServer({ account: "acct", container: "bastrade-backups", sas: "sv=2024-11-04&sp=rcwl&sig=SECRETSIG" });
  });
  afterAll(() => fake.stop());

  const target = (sas = "sv=2024-11-04&sp=rcwl&sig=SECRETSIG"): AzureRestTarget =>
    new AzureRestTarget({ account: "acct", container: "bastrade-backups", sas, endpoint: fake.endpoint });

  test("put (BlockBlob, If-None-Match: *) / list / get / remove", async () => {
    const d = tmp();
    writeFileSync(join(d, "x.btbk"), "ENCRYPTED");
    const t = target();
    await t.put(join(d, "x.btbk"), "daily/core/core-20261203T104000Z.sqlite.gz.btbk");
    expect(fake.lastPut?.headers["x-ms-blob-type"]).toBe("BlockBlob");
    expect(fake.lastPut?.headers["if-none-match"]).toBe("*");
    await expect(t.put(join(d, "x.btbk"), "daily/core/core-20261203T104000Z.sqlite.gz.btbk")).rejects.toThrow(/exists/);
    expect(await t.list("daily/")).toEqual([{ name: "daily/core/core-20261203T104000Z.sqlite.gz.btbk", size: 9 }]);
    await t.get("daily/core/core-20261203T104000Z.sqlite.gz.btbk", join(d, "back"));
    expect(readFileSync(join(d, "back"), "utf8")).toBe("ENCRYPTED");
    await t.remove("daily/core/core-20261203T104000Z.sqlite.gz.btbk");
    expect(await t.list("")).toEqual([]);
  });

  test("a leading '?' on the SAS is accepted", async () => {
    expect(await target("?sv=2024-11-04&sp=rcwl&sig=SECRETSIG").list("")).toEqual([]);
  });

  test("errors never contain the SAS signature", async () => {
    const d = tmp();
    writeFileSync(join(d, "x"), "x");
    const bad = target("sv=2024-11-04&sp=rcwl&sig=WRONGSIG");
    let msg = "";
    try {
      await bad.put(join(d, "x"), "daily/core/x.btbk");
    } catch (e) {
      msg = e instanceof Error ? e.message : String(e);
    }
    expect(msg).toContain("403");
    expect(msg).not.toContain("WRONGSIG");
    expect(msg).not.toContain("sig=");
  });

  test("refuses plain http to anything but loopback, and an account-key connection string", () => {
    expect(() => new AzureRestTarget({ account: "a", container: "c", sas: "sig=x", endpoint: "http://example.com" })).toThrow(/https/);
    expect(() => AzureRestTarget.fromConnectionString("DefaultEndpointsProtocol=https;AccountName=a;AccountKey=abc==", "c")).toThrow(/SAS/);
    const t = AzureRestTarget.fromConnectionString("BlobEndpoint=https://a.blob.core.windows.net/;SharedAccessSignature=sv=1&sig=x", "c");
    expect(t.describe()).toBe("azure-rest:https://a.blob.core.windows.net/c");
  });
});

describe("AzureCliTarget (az storage blob …, recorded, never executed)", () => {
  test("the SAS goes in the child's env, never in argv; uploads never overwrite", async () => {
    const calls: { argv: string[]; env: Record<string, string> }[] = [];
    const run: CliRunner = async (argv, env) => {
      calls.push({ argv, env });
      return { code: 0, stdout: argv.includes("list") ? JSON.stringify([{ name: "daily/core/a.btbk", properties: { contentLength: 5 } }]) : "", stderr: "" };
    };
    const t = new AzureCliTarget({ account: "acct", container: "bk", auth: { sas: "sv=1&sig=TOPSECRET" }, run, az: "/usr/bin/az" });
    await t.put("/tmp/a.btbk", "daily/core/a.btbk");
    const up = calls[0]!;
    expect(up.argv.slice(0, 4)).toEqual(["/usr/bin/az", "storage", "blob", "upload"]);
    expect(up.argv).toContain("--overwrite");
    expect(up.argv[up.argv.indexOf("--overwrite") + 1]).toBe("false");
    expect(up.argv.join(" ")).not.toContain("TOPSECRET");
    expect(up.env.AZURE_STORAGE_SAS_TOKEN).toBe("sv=1&sig=TOPSECRET");
    expect(up.env.AZURE_STORAGE_ACCOUNT).toBe("acct");
    expect(await t.list("daily/")).toEqual([{ name: "daily/core/a.btbk", size: 5 }]);
  });

  test("a failing az call throws with its stderr, redacted", async () => {
    const run: CliRunner = async () => ({ code: 1, stdout: "", stderr: "AuthenticationFailed sig=TOPSECRET" });
    const t = new AzureCliTarget({ account: "acct", container: "bk", auth: { connectionString: "BlobEndpoint=x;SharedAccessSignature=sig=TOPSECRET" }, run });
    await expect(t.put("/tmp/a", "daily/core/a.btbk")).rejects.toThrow(/AuthenticationFailed/);
    await expect(t.put("/tmp/a", "daily/core/a.btbk")).rejects.not.toThrow(/TOPSECRET/);
  });
});
