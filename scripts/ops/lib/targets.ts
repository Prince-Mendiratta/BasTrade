// PARKED (Prince, 3 Dec 2026: no backups — Azure backs up the VM disk). Kept for later and still
// tested, but NOT installed, and not referenced by the runbooks or the deployer.
// R5 — where encrypted backups go. Remote names are `<tier>/<label>/<file>` (see retention.ts).
//
//   • AzureRestTarget (default, `BACKUP_TARGET=azure`): the Blob REST API over fetch with a SAS —
//     no CLI dependency. The SAS lives only in memory (never argv, never a log line; errors are built
//     from the status and error code, and anything else is redacted). Uploads use If-None-Match: *,
//     so an existing blob is never overwritten. The server's SAS needs create/write/read/list — NOT
//     delete (retention is an Azure lifecycle rule, see deploy/azure/lifecycle-policy.json).
//   • AzureCliTarget (`BACKUP_TARGET=azure-cli`): `az storage blob …`, the SAS / connection string
//     passed in the child's ENV (AZURE_STORAGE_SAS_TOKEN / AZURE_STORAGE_CONNECTION_STRING), never in
//     argv (argv is world-readable in `ps` on a shared VM). NOTE: the VM's `az` is broken today
//     (an old azure-cli on Python 3.11: `time.clock`), hence the REST default.
//   • DirTarget (`BACKUP_TARGET=dir:/path`): a local directory standing in for the container; used
//     by the tests and the restore drill's fake.

import { copyFileSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, sep } from "node:path";

export interface RemoteEntry {
  name: string;
  size: number;
}

export interface BackupTarget {
  describe(): string;
  /** Upload; throws if `remoteName` already exists (never overwrites). */
  put(localPath: string, remoteName: string): Promise<void>;
  list(prefix: string): Promise<RemoteEntry[]>;
  get(remoteName: string, localPath: string): Promise<void>;
  /** Optional: targets the server may delete from (directory). Azure's SAS has no delete right. */
  remove?(remoteName: string): Promise<void>;
}

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function assertRemoteName(name: string): void {
  const parts = name.split("/");
  if (name.startsWith("/") || parts.length === 0 || !parts.every((p) => SEGMENT_RE.test(p) && p !== "." && p !== "..")) {
    throw new Error(`invalid remote backup name "${name}"`);
  }
}

/** Remove SAS signatures and any known secret from a message. */
export function redactSecrets(msg: string, secrets: readonly string[] = []): string {
  let out = msg.replace(/([?&;]|\b)sig=[^&\s"';]+/gi, "$1sig=REDACTED");
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("REDACTED");
  return out;
}

// ── directory ───────────────────────────────────────────────────────────────────────────────

export class DirTarget implements BackupTarget {
  constructor(private readonly root: string) {}

  describe(): string {
    return `dir:${this.root}`;
  }

  async put(localPath: string, remoteName: string): Promise<void> {
    assertRemoteName(remoteName);
    const dest = join(this.root, remoteName);
    mkdirSync(dirname(dest), { recursive: true });
    try {
      copyFileSync(localPath, dest, fsConstants.COPYFILE_EXCL);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`backup ${remoteName} already exists on ${this.describe()}`);
      throw e;
    }
  }

  async list(prefix: string): Promise<RemoteEntry[]> {
    if (!existsSync(this.root)) return [];
    const out: RemoteEntry[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) {
          const name = relative(this.root, p).split(sep).join("/");
          if (name.startsWith(prefix)) out.push({ name, size: statSync(p).size });
        }
      }
    };
    walk(this.root);
    return out.sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  async get(remoteName: string, localPath: string): Promise<void> {
    assertRemoteName(remoteName);
    copyFileSync(join(this.root, remoteName), localPath, fsConstants.COPYFILE_EXCL);
  }

  async remove(remoteName: string): Promise<void> {
    assertRemoteName(remoteName);
    unlinkSync(join(this.root, remoteName));
  }
}

// ── Azure Blob over REST + SAS ──────────────────────────────────────────────────────────────

const X_MS_VERSION = "2023-11-03";

const isLoopback = (host: string): boolean => host === "localhost" || host === "[::1]" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
const xmlUnescape = (s: string): string =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

export interface AzureRestOptions {
  account: string;
  container: string;
  /** The SAS token (with or without a leading "?"). */
  sas: string;
  /** Default https://<account>.blob.core.windows.net (tests: a loopback fake). */
  endpoint?: string;
  fetchImpl?: typeof fetch;
}

export class AzureRestTarget implements BackupTarget {
  private readonly endpoint: string;
  private readonly sas: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly o: AzureRestOptions) {
    if (!/^[a-z0-9-]{1,63}$/.test(o.container)) throw new Error(`invalid container name "${o.container}"`);
    const ep = (o.endpoint ?? `https://${o.account}.blob.core.windows.net`).replace(/\/+$/, "");
    const u = new URL(ep);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u.hostname))) {
      throw new Error(`the blob endpoint must be https (plain http is allowed for a loopback test fake only): ${u.origin}`);
    }
    if (u.search) throw new Error("put the SAS in BACKUP_AZURE_SAS, not in the endpoint URL");
    this.endpoint = ep;
    this.sas = o.sas.trim().replace(/^\?/, "");
    if (!this.sas.includes("sig=")) throw new Error("the SAS token has no signature (sig=…)");
    this.fetchImpl = o.fetchImpl ?? fetch;
  }

  /** `BlobEndpoint=…;SharedAccessSignature=…` (SAS connection strings only). */
  static fromConnectionString(cs: string, container: string, fetchImpl?: typeof fetch): AzureRestTarget {
    const kv = new Map<string, string>();
    for (const part of cs.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) kv.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    const sas = kv.get("SharedAccessSignature");
    if (!sas) throw new Error("only SAS connection strings are supported (an account key is too much power for the server): use a SAS");
    const account = kv.get("AccountName") ?? "";
    const endpoint = kv.get("BlobEndpoint") ?? (account ? `https://${account}.blob.core.windows.net` : "");
    if (!endpoint) throw new Error("the connection string names no BlobEndpoint / AccountName");
    return new AzureRestTarget({ account: account || new URL(endpoint).hostname.split(".")[0]!, container, sas, endpoint, ...(fetchImpl ? { fetchImpl } : {}) });
  }

  describe(): string {
    return `azure-rest:${this.endpoint}/${this.o.container}`;
  }

  private blobUrl(name: string): string {
    assertRemoteName(name);
    return `${this.endpoint}/${this.o.container}/${name.split("/").map(encodeURIComponent).join("/")}?${this.sas}`;
  }

  private async call(what: string, url: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, { ...init, headers: { "x-ms-version": X_MS_VERSION, ...(init.headers as Record<string, string>) }, signal: AbortSignal.timeout(60_000) });
    } catch (e) {
      throw new Error(`azure ${what}: ${redactSecrets(e instanceof Error ? e.message : String(e), [this.sas])}`);
    }
    return res;
  }

  private async fail(what: string, res: Response): Promise<never> {
    const code = res.headers.get("x-ms-error-code") ?? (/<Code>([^<]+)<\/Code>/.exec(await res.text().catch(() => ""))?.[1] ?? "");
    throw new Error(`azure ${what}: HTTP ${res.status}${code ? ` ${code}` : ""}`);
  }

  async put(localPath: string, remoteName: string): Promise<void> {
    const body = readFileSync(localPath);
    const res = await this.call(`put ${remoteName}`, this.blobUrl(remoteName), {
      method: "PUT",
      body,
      headers: {
        "x-ms-blob-type": "BlockBlob",
        "If-None-Match": "*",
        "Content-Type": "application/octet-stream",
        "Content-MD5": createHash("md5").update(body).digest("base64"),
      },
    });
    if (res.status === 201) return;
    if (res.status === 409) throw new Error(`backup ${remoteName} already exists on ${this.describe()}`);
    await this.fail(`put ${remoteName}`, res);
  }

  async list(prefix: string): Promise<RemoteEntry[]> {
    const out: RemoteEntry[] = [];
    let marker = "";
    for (let page = 0; page < 1000; page++) {
      const q = new URLSearchParams({ restype: "container", comp: "list", ...(prefix ? { prefix } : {}), ...(marker ? { marker } : {}) });
      const res = await this.call(`list ${prefix}`, `${this.endpoint}/${this.o.container}?${q.toString()}&${this.sas}`, { method: "GET" });
      if (res.status !== 200) await this.fail(`list ${prefix}`, res);
      const xml = await res.text();
      for (const m of xml.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)) {
        const name = /<Name>([\s\S]*?)<\/Name>/.exec(m[1]!)?.[1];
        const size = /<Content-Length>(\d+)<\/Content-Length>/.exec(m[1]!)?.[1];
        if (name !== undefined) out.push({ name: xmlUnescape(name), size: Number(size ?? 0) });
      }
      marker = xmlUnescape(/<NextMarker>([^<]*)<\/NextMarker>/.exec(xml)?.[1] ?? "");
      if (!marker) break;
    }
    return out.sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  async get(remoteName: string, localPath: string): Promise<void> {
    const res = await this.call(`get ${remoteName}`, this.blobUrl(remoteName), { method: "GET" });
    if (res.status !== 200) await this.fail(`get ${remoteName}`, res);
    writeFileSync(localPath, Buffer.from(await res.arrayBuffer()), { flag: "wx" });
  }

  /** Works only with a SAS that has the delete right (the production SAS deliberately has not). */
  async remove(remoteName: string): Promise<void> {
    const res = await this.call(`delete ${remoteName}`, this.blobUrl(remoteName), { method: "DELETE" });
    if (res.status !== 202) await this.fail(`delete ${remoteName}`, res);
  }
}

// ── Azure Blob via the az CLI ───────────────────────────────────────────────────────────────

export type CliRunner = (argv: string[], env: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string }>;

export const defaultCliRunner: CliRunner = async (argv, env) => {
  const proc = Bun.spawn(argv, { env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
};

export interface AzureCliOptions {
  account: string;
  container: string;
  auth: { sas: string } | { connectionString: string };
  az?: string;
  run?: CliRunner;
}

export class AzureCliTarget implements BackupTarget {
  private readonly run: CliRunner;
  private readonly az: string;
  private readonly secrets: string[];

  constructor(private readonly o: AzureCliOptions) {
    this.run = o.run ?? defaultCliRunner;
    this.az = o.az ?? "az";
    this.secrets = "sas" in o.auth ? [o.auth.sas.replace(/^\?/, "")] : [o.auth.connectionString];
  }

  describe(): string {
    return `azure-cli:${this.o.account}/${this.o.container}`;
  }

  private env(): Record<string, string> {
    const base: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", AZURE_CORE_COLLECT_TELEMETRY: "false" };
    if ("sas" in this.o.auth) return { ...base, AZURE_STORAGE_ACCOUNT: this.o.account, AZURE_STORAGE_SAS_TOKEN: this.o.auth.sas.replace(/^\?/, "") };
    return { ...base, AZURE_STORAGE_CONNECTION_STRING: this.o.auth.connectionString };
  }

  private async az_(what: string, args: string[]): Promise<string> {
    const argv = [this.az, "storage", "blob", ...args, "--container-name", this.o.container, "--only-show-errors"];
    const r = await this.run(argv, this.env());
    if (r.code !== 0) throw new Error(`az storage blob ${what} failed (${r.code}): ${redactSecrets(r.stderr.trim(), this.secrets)}`);
    return r.stdout;
  }

  async put(localPath: string, remoteName: string): Promise<void> {
    assertRemoteName(remoteName);
    await this.az_("upload", ["upload", "--name", remoteName, "--file", localPath, "--overwrite", "false", "--no-progress"]);
  }

  async list(prefix: string): Promise<RemoteEntry[]> {
    const out = await this.az_("list", ["list", "--prefix", prefix, "--num-results", "*", "--output", "json"]);
    const rows = JSON.parse(out || "[]") as { name: string; properties?: { contentLength?: number } }[];
    return rows.map((r) => ({ name: r.name, size: Number(r.properties?.contentLength ?? 0) })).sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  async get(remoteName: string, localPath: string): Promise<void> {
    assertRemoteName(remoteName);
    await this.az_("download", ["download", "--name", remoteName, "--file", localPath, "--no-progress"]);
  }
}
