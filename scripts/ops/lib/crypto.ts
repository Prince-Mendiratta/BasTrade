// PARKED (Prince, 3 Dec 2026: no backups — Azure backs up the VM disk). Kept for later and still
// tested, but NOT installed, and not referenced by the runbooks or the deployer.
// R5 — client-side backup encryption. PRINCE'S DECISION: the server holds ONLY a public key; the
// private key never touches the VM. Two backends:
//
//   • age (preferred when installed): the recipient is an `age1…` key (or a file of them). The VM
//     does NOT have age today (no apt install on the shared box without Prince), hence:
//   • the built-in envelope (default): RSA-OAEP-SHA256 (≥ 3072-bit key) wraps a fresh random
//     AES-256-GCM key per file. node:crypto only — no external tool, runs under Bun or Node.
//
// Envelope file layout (`.btbk`):
//   "BTBK1\n"                      6-byte magic
//   u32 big-endian                 header length
//   header (UTF-8 JSON)            { v, alg, kid, wrappedKey, iv, createdAt, name? }
//   ciphertext                     AES-256-GCM, AAD = magic ‖ length ‖ header  (header is authenticated)
//   tag                            16 bytes
// `kid` is the first 16 hex chars of SHA-256(SPKI DER) of the public key, so a file names the key
// that can open it, and the drill can check it against the configured recipient without decrypting.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  constants,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";

export const ENVELOPE_MAGIC = Buffer.from("BTBK1\n", "ascii");
export const ENVELOPE_ALG = "RSA-OAEP-256/A256GCM";
const MIN_RSA_BITS = 3072;

export interface EnvelopeHeader {
  v: 1;
  alg: typeof ENVELOPE_ALG;
  kid: string;
  wrappedKey: string;
  iv: string;
  createdAt: string;
  name?: string;
}

function publicKeyOf(pem: string): KeyObject {
  if (/PRIVATE KEY-----/.test(pem)) throw new Error("expected a public key, got a PRIVATE key (it must never be on the server)");
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch (e) {
    throw new Error(`not a PEM public key (${e instanceof Error ? e.message : String(e)})`);
  }
  if (key.asymmetricKeyType !== "rsa") throw new Error(`the backup public key must be RSA (got ${key.asymmetricKeyType})`);
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < MIN_RSA_BITS) throw new Error(`the backup RSA key is ${bits}-bit; at least ${MIN_RSA_BITS} bits is required`);
  return key;
}

/** First 16 hex chars of SHA-256 over the SPKI DER of the public key (a private key's public half works too). */
export function publicKeyFingerprint(pem: string | KeyObject): string {
  const key = typeof pem === "string" ? createPublicKey(pem) : pem;
  const der = key.export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

export function encryptEnvelope(plain: Buffer, publicKeyPem: string, meta: { name?: string; createdAt?: Date } = {}): Buffer {
  const key = publicKeyOf(publicKeyPem);
  const dataKey = randomBytes(32);
  const iv = randomBytes(12);
  const wrapped = publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, dataKey);
  const header: EnvelopeHeader = {
    v: 1,
    alg: ENVELOPE_ALG,
    kid: publicKeyFingerprint(key),
    wrappedKey: wrapped.toString("base64"),
    iv: iv.toString("base64"),
    createdAt: (meta.createdAt ?? new Date()).toISOString(),
    ...(meta.name ? { name: meta.name } : {}),
  };
  const hdr = Buffer.from(JSON.stringify(header), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(hdr.length, 0);
  const aad = Buffer.concat([ENVELOPE_MAGIC, len, hdr]);
  const cipher = createCipheriv("aes-256-gcm", dataKey, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  dataKey.fill(0);
  return Buffer.concat([aad, ct, tag]);
}

function splitEnvelope(blob: Buffer): { header: EnvelopeHeader; aad: Buffer; body: Buffer } {
  if (blob.length < ENVELOPE_MAGIC.length + 4 || !blob.subarray(0, ENVELOPE_MAGIC.length).equals(ENVELOPE_MAGIC)) {
    throw new Error("not a BasTrade backup envelope (bad magic)");
  }
  const len = blob.readUInt32BE(ENVELOPE_MAGIC.length);
  const start = ENVELOPE_MAGIC.length + 4;
  if (len <= 0 || len > 64 * 1024 || start + len + 16 > blob.length) throw new Error("not a BasTrade backup envelope (bad header length)");
  let header: EnvelopeHeader;
  try {
    header = JSON.parse(blob.subarray(start, start + len).toString("utf8")) as EnvelopeHeader;
  } catch {
    throw new Error("not a BasTrade backup envelope (header is not JSON)");
  }
  if (header.v !== 1 || header.alg !== ENVELOPE_ALG) throw new Error(`unsupported envelope ${header.v}/${header.alg}`);
  return { header, aad: blob.subarray(0, start + len), body: blob.subarray(start + len) };
}

/** The header, without any key (the drill's structural check). */
export function readEnvelopeHeader(blob: Buffer): EnvelopeHeader {
  return splitEnvelope(blob).header;
}

export function decryptEnvelope(blob: Buffer, privateKeyPem: string, passphrase?: string): { plain: Buffer; header: EnvelopeHeader } {
  const { header, aad, body } = splitEnvelope(blob);
  const key = createPrivateKey(passphrase ? { key: privateKeyPem, passphrase } : privateKeyPem);
  if (publicKeyFingerprint(createPublicKey(key)) !== header.kid) {
    throw new Error(`this file was encrypted for key ${header.kid}; the key given is ${publicKeyFingerprint(createPublicKey(key))}`);
  }
  const dataKey = privateDecrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(header.wrappedKey, "base64"));
  const tag = body.subarray(body.length - 16);
  const ct = body.subarray(0, body.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", dataKey, Buffer.from(header.iv, "base64"));
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
  dataKey.fill(0);
  return { plain, header };
}

// ── backends ────────────────────────────────────────────────────────────────────────────────

export interface Encryptor {
  kind: "rsa" | "age";
  ext: ".btbk" | ".age";
  /** The key's identity: the envelope kid (rsa) or the age recipient(s). */
  fingerprint: string;
  encrypt(plain: Buffer, name: string): Promise<Buffer>;
}

export interface Decryptor {
  kind: "rsa" | "age";
  decrypt(blob: Buffer): Promise<Buffer>;
}

type Which = (bin: string) => string | null;
const AGE_RECIPIENT_RE = /^(age1[0-9a-z]{20,}|ssh-(ed25519|rsa) \S+)/;

async function runAge(argv: string[], input: Buffer): Promise<Buffer> {
  const proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(input);
  await proc.stdin.end();
  const [out, err, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`age failed (${code}): ${err.trim()}`);
  return Buffer.from(out);
}

/**
 * The encryptor for a configured recipient: a path to a PEM RSA public key (built-in envelope), an
 * `age1…` recipient, or a path to an age recipients file (needs the `age` binary).
 */
export function encryptorFromRecipient(recipient: string, opts: { which?: Which; ageBin?: string } = {}): Encryptor {
  const which: Which = opts.which ?? ((b) => Bun.which(b));
  const r = recipient.trim();
  let ageArgs: string[] | null = null;
  let fingerprint = r;
  if (AGE_RECIPIENT_RE.test(r)) {
    ageArgs = ["-r", r];
  } else {
    if (!existsSync(r)) throw new Error(`backup recipient ${r} does not exist (a PEM public key file or an age1… recipient)`);
    const text = readFileSync(r, "utf8");
    if (/-----BEGIN PUBLIC KEY-----/.test(text) || /-----BEGIN RSA PUBLIC KEY-----/.test(text)) {
      const kid = publicKeyFingerprint(publicKeyOf(text));
      return {
        kind: "rsa",
        ext: ".btbk",
        fingerprint: kid,
        encrypt: async (plain, name) => encryptEnvelope(plain, text, { name }),
      };
    }
    if (/PRIVATE KEY/.test(text)) throw new Error(`backup recipient ${r} is a PRIVATE key — only the public key may be on the server`);
    const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (lines.length === 0 || !lines.every((l) => AGE_RECIPIENT_RE.test(l))) {
      throw new Error(`backup recipient ${r} is neither a PEM public key nor an age recipients file`);
    }
    ageArgs = ["-R", r];
    fingerprint = lines.join(",");
  }
  const age = opts.ageBin ?? which("age");
  if (!age) throw new Error("an age recipient is configured but the `age` binary is not installed (install age, or use a PEM RSA public key)");
  const args = ageArgs;
  return { kind: "age", ext: ".age", fingerprint, encrypt: (plain) => runAge([age, ...args], plain) };
}

/** The decryptor for a private key file (Prince's machine, or `--key-stdin` for the drill). */
export function decryptorFromKey(keyPathOrPem: string, opts: { passphrase?: string; ageBin?: string; which?: Which } = {}): Decryptor {
  const text = keyPathOrPem.includes("-----BEGIN") || keyPathOrPem.startsWith("AGE-SECRET-KEY-") ? keyPathOrPem : readFileSync(keyPathOrPem, "utf8");
  if (/-----BEGIN (ENCRYPTED |RSA )?PRIVATE KEY-----/.test(text)) {
    return { kind: "rsa", decrypt: async (blob) => decryptEnvelope(blob, text, opts.passphrase).plain };
  }
  if (/AGE-SECRET-KEY-/.test(text)) {
    const which: Which = opts.which ?? ((b) => Bun.which(b));
    const age = opts.ageBin ?? which("age");
    if (!age) throw new Error("this is an age identity but the `age` binary is not installed");
    if (keyPathOrPem === text) throw new Error("pass an age identity as a FILE path");
    return { kind: "age", decrypt: (blob) => runAge([age, "-d", "-i", keyPathOrPem], blob) };
  }
  throw new Error("not a private key (expected a PEM RSA private key or an age identity file)");
}

/** gzip, then encrypt. */
export async function sealBackup(plain: Buffer, enc: Encryptor, name: string): Promise<Buffer> {
  return enc.encrypt(gzipSync(plain, { level: 9 }), name);
}

/** decrypt, then gunzip. */
export async function openBackup(blob: Buffer, dec: Decryptor): Promise<Buffer> {
  return gunzipSync(await dec.decrypt(blob));
}

/** Which backend made this file. */
export function backupKind(blob: Buffer): "rsa" | "age" | "unknown" {
  if (blob.subarray(0, ENVELOPE_MAGIC.length).equals(ENVELOPE_MAGIC)) return "rsa";
  if (blob.subarray(0, 21).toString("ascii") === "age-encryption.org/v1") return "age";
  return "unknown";
}
