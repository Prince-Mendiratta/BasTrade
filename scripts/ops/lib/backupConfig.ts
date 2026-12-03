// PARKED (Prince, 3 Dec 2026: no backups — Azure backs up the VM disk). Kept for later and still
// tested, but NOT installed, and not referenced by the runbooks or the deployer.
// R5 — backup configuration, from <root>/shared/ops.env (+ the process env, which wins).
// docs/runbooks/backups.md explains each value and how Prince creates them.
//
//   BACKUP_RECIPIENT        REQUIRED. Path to Prince's PUBLIC key (PEM RSA ≥ 3072, e.g.
//                           <root>/shared/keys/backup-recipient.pub) or an age1… recipient (needs `age`).
//   BACKUP_TARGET           azure (default; Blob REST + SAS) | azure-cli | dir:/abs/path | none
//   BACKUP_AZURE_ACCOUNT    storage account name
//   BACKUP_AZURE_CONTAINER  container (default bastrade-backups)
//   BACKUP_AZURE_SAS        container SAS, permissions rcwl (read, create, write, list — NO delete)
//   BACKUP_AZURE_CONNECTION_STRING   alternative to ACCOUNT + SAS (a SAS connection string)
//   BACKUP_AZURE_ENDPOINT   override the blob endpoint (tests; sovereign clouds)
//   BACKUP_LOCAL_DIR        default <root>/shared/backups
//   BACKUP_CORE_DB          default <root>/shared/data/bastrade.db
//   BACKUP_AUTH_DB          default <root>/shared/web-data/auth.db
//   BACKUP_REMOTE_PRUNE     1 = delete expired copies on the target (dir targets; Azure uses lifecycle)
//   BACKUP_ONCHANGE_DEBOUNCE_S   default 60
//   BACKUP_ONCHANGE_MAX_WAIT_S   default 600
//   BACKUP_MAX_AGE_H        the drill's freshness limit (default 36)

import { join } from "node:path";
import { AzureCliTarget, AzureRestTarget, DirTarget, type BackupTarget } from "./targets.ts";

export interface BackupConfig {
  recipient: string;
  target: BackupTarget | null;
  targetSpec: string;
  localDir: string;
  coreDb: string;
  authDb: string;
  remotePrune: boolean;
  debounceMs: number;
  maxWaitMs: number;
  maxAgeHours: number;
}

const num = (v: string | undefined, d: number): number => {
  const n = Number(v);
  return v !== undefined && v.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : d;
};

export function makeTarget(spec: string, env: Record<string, string | undefined>): BackupTarget | null {
  if (spec === "none") return null;
  if (spec.startsWith("dir:")) {
    const p = spec.slice(4);
    if (!p.startsWith("/")) throw new Error("BACKUP_TARGET dir: needs an absolute path");
    return new DirTarget(p);
  }
  const container = env.BACKUP_AZURE_CONTAINER?.trim() || "bastrade-backups";
  const cs = env.BACKUP_AZURE_CONNECTION_STRING?.trim();
  const account = env.BACKUP_AZURE_ACCOUNT?.trim() ?? "";
  const sas = env.BACKUP_AZURE_SAS?.trim() ?? "";
  if (spec === "azure") {
    if (cs) return AzureRestTarget.fromConnectionString(cs, container);
    if (!account || !sas) throw new Error("BACKUP_TARGET=azure needs BACKUP_AZURE_ACCOUNT + BACKUP_AZURE_SAS (or BACKUP_AZURE_CONNECTION_STRING)");
    const endpoint = env.BACKUP_AZURE_ENDPOINT?.trim();
    return new AzureRestTarget({ account, container, sas, ...(endpoint ? { endpoint } : {}) });
  }
  if (spec === "azure-cli") {
    if (cs) return new AzureCliTarget({ account, container, auth: { connectionString: cs } });
    if (!account || !sas) throw new Error("BACKUP_TARGET=azure-cli needs BACKUP_AZURE_ACCOUNT + BACKUP_AZURE_SAS (or a connection string)");
    return new AzureCliTarget({ account, container, auth: { sas } });
  }
  throw new Error(`unknown BACKUP_TARGET "${spec}" (azure | azure-cli | dir:/path | none)`);
}

export function backupConfig(root: string, fileEnv: Record<string, string>, overrides: { target?: string } = {}): BackupConfig {
  const env: Record<string, string | undefined> = { ...fileEnv, ...process.env };
  const shared = join(root, "shared");
  const recipient = env.BACKUP_RECIPIENT?.trim();
  if (!recipient) throw new Error(`BACKUP_RECIPIENT is not set (in ${shared}/ops.env): the path to Prince's backup PUBLIC key`);
  const targetSpec = overrides.target ?? env.BACKUP_TARGET?.trim() ?? "azure";
  return {
    recipient,
    target: makeTarget(targetSpec, env),
    targetSpec,
    localDir: env.BACKUP_LOCAL_DIR?.trim() || join(shared, "backups"),
    coreDb: env.BACKUP_CORE_DB?.trim() || join(shared, "data", "bastrade.db"),
    authDb: env.BACKUP_AUTH_DB?.trim() || join(shared, "web-data", "auth.db"),
    remotePrune: env.BACKUP_REMOTE_PRUNE === "1" || targetSpec.startsWith("dir:"),
    debounceMs: num(env.BACKUP_ONCHANGE_DEBOUNCE_S, 60) * 1000,
    maxWaitMs: num(env.BACKUP_ONCHANGE_MAX_WAIT_S, 600) * 1000,
    maxAgeHours: num(env.BACKUP_MAX_AGE_H, 36),
  };
}
