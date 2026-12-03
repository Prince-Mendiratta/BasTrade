// Tests PARKED code (backups; Prince, 3 Dec 2026) — kept running so it does not rot.
// R5 — client-side backup encryption. The server holds ONLY Prince's public key; decryption needs
// the private key, which stays on Prince's own machine.
import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ENVELOPE_MAGIC,
  decryptEnvelope,
  decryptorFromKey,
  encryptEnvelope,
  encryptorFromRecipient,
  publicKeyFingerprint,
  readEnvelopeHeader,
  sealBackup,
  openBackup,
} from "../../scripts/ops/lib/crypto.ts";

function rsa(bits = 3072): { pub: string; priv: string } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: bits });
  return {
    pub: publicKey.export({ type: "spki", format: "pem" }).toString(),
    priv: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}
const K = rsa();
const OTHER = rsa();

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "r5-crypto-"));
  dirs.push(d);
  return d;
}

describe("RSA-OAEP-256 + AES-256-GCM envelope", () => {
  test("round-trips; the header is readable without the key and names the key", () => {
    const plain = randomBytes(50_000);
    const blob = encryptEnvelope(plain, K.pub, { name: "core-x.sqlite.gz" });
    expect(blob.subarray(0, ENVELOPE_MAGIC.length).equals(ENVELOPE_MAGIC)).toBe(true);
    const h = readEnvelopeHeader(blob);
    expect(h.alg).toBe("RSA-OAEP-256/A256GCM");
    expect(h.kid).toBe(publicKeyFingerprint(K.pub));
    expect(h.name).toBe("core-x.sqlite.gz");
    const out = decryptEnvelope(blob, K.priv);
    expect(out.plain.equals(plain)).toBe(true);
  });

  test("never contains the plaintext and differs on every run (random key + IV)", () => {
    const plain = Buffer.from("SQLite format 3\u0000 secret-capital-figures ".repeat(50));
    const a = encryptEnvelope(plain, K.pub);
    const b = encryptEnvelope(plain, K.pub);
    expect(a.equals(b)).toBe(false);
    expect(a.includes(Buffer.from("secret-capital-figures"))).toBe(false);
  });

  test("a flipped ciphertext byte, a tampered header or the wrong key all fail", () => {
    const blob = encryptEnvelope(randomBytes(1000), K.pub);
    const flipped = Buffer.from(blob);
    flipped[flipped.length - 40] = (flipped[flipped.length - 40] ?? 0) ^ 1;
    expect(() => decryptEnvelope(flipped, K.priv)).toThrow();
    const hdrTamper = Buffer.from(blob);
    const i = hdrTamper.indexOf(Buffer.from('"createdAt"'));
    hdrTamper[i + 15] = (hdrTamper[i + 15] ?? 0) ^ 1;
    expect(() => decryptEnvelope(hdrTamper, K.priv)).toThrow();
    expect(() => decryptEnvelope(blob, OTHER.priv)).toThrow();
  });

  test("refuses a weak (< 3072-bit) RSA key and a private key given as the recipient", () => {
    const weak = rsa(2048);
    expect(() => encryptEnvelope(Buffer.from("x"), weak.pub)).toThrow(/3072/);
    expect(() => encryptEnvelope(Buffer.from("x"), K.priv)).toThrow(/public key/);
  });

  test("not an envelope → a clear error", () => {
    expect(() => readEnvelopeHeader(Buffer.from("SQLite format 3"))).toThrow(/not a BasTrade backup/);
  });
});

describe("encryptor / decryptor selection", () => {
  test("a PEM public key file selects the built-in envelope (.btbk)", async () => {
    const d = tmp();
    writeFileSync(join(d, "backup.pub"), K.pub);
    writeFileSync(join(d, "backup.key"), K.priv);
    const enc = encryptorFromRecipient(join(d, "backup.pub"));
    expect(enc.kind).toBe("rsa");
    expect(enc.ext).toBe(".btbk");
    expect(enc.fingerprint).toBe(publicKeyFingerprint(K.pub));
    const sealed = await sealBackup(Buffer.from("hello sqlite"), enc, "core-1.sqlite.gz");
    const dec = decryptorFromKey(join(d, "backup.key"));
    expect((await openBackup(sealed, dec)).toString()).toBe("hello sqlite");
  });

  test("an age recipient without the age binary is refused with a clear message", () => {
    expect(() => encryptorFromRecipient("age1qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqs3290gq", { which: () => null })).toThrow(/age/);
  });

  test("a recipient that is neither a PEM public key nor an age key is refused", () => {
    const d = tmp();
    writeFileSync(join(d, "junk.pub"), "hello");
    expect(() => encryptorFromRecipient(join(d, "junk.pub"))).toThrow();
    expect(() => encryptorFromRecipient(join(d, "missing.pub"))).toThrow();
  });

  test("a passphrase-protected private key (what the runbook has Prince generate) works with its passphrase only", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 3072,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "correct horse" },
    });
    const d = tmp();
    writeFileSync(join(d, "r.pub"), publicKey);
    const sealed = await sealBackup(Buffer.from("guarded"), encryptorFromRecipient(join(d, "r.pub")), "x");
    expect((await openBackup(sealed, decryptorFromKey(privateKey, { passphrase: "correct horse" }))).toString()).toBe("guarded");
    await expect(openBackup(sealed, decryptorFromKey(privateKey))).rejects.toThrow();
  });

  const age = Bun.which("age");
  const ageKeygen = Bun.which("age-keygen");
  test.skipIf(!age || !ageKeygen)("age round-trip (only where age is installed)", async () => {
    const d = tmp();
    const kp = Bun.spawnSync([ageKeygen!, "-o", join(d, "id.txt")], { stderr: "pipe" });
    const pub = /public key: (age1[0-9a-z]+)/.exec(kp.stderr.toString())?.[1];
    expect(pub).toBeDefined();
    const enc = encryptorFromRecipient(pub!);
    expect(enc.kind).toBe("age");
    const sealed = await sealBackup(Buffer.from("hello age"), enc, "core.sqlite.gz");
    expect((await openBackup(sealed, decryptorFromKey(join(d, "id.txt")))).toString()).toBe("hello age");
  });
});
