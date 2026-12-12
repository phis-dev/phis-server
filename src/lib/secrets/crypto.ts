import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Envelope encryption for the server secret store.
 *
 * The same shape an enrolled Auth factor already uses -- AES-256-GCM with the ciphertext, the
 * initialization vector, and the authentication tag kept apart -- so a reader who knows one knows both.
 *
 * Every record is bound to where it is kept: the caller passes additional authenticated data (AAD), for a
 * `phis.server_secrets` row its full reference, so a ciphertext copied into another row -- another Site,
 * another Add-on, another field of an instance -- no longer decrypts. Someone with write access to the
 * database cannot move a value to where a different reader would take it.
 *
 * The key version travels with every record and names the root key that sealed it. The current key
 * (`secrets.encryptionKey`, `secrets.encryptionKeyVersion`) seals every write; `secrets.previousKeys` holds
 * the keys a rotation replaced, which only read until `phis secret reencrypt` has moved their rows.
 *
 * Key version 1 is the format before AAD: every installation made before release 0.14 sealed its rows
 * under version 1 without AAD, and a row of version 1 is read without it -- only until `reencrypt` has
 * moved it, after which the operator drops the key. Nothing is ever sealed under version 1 again: a fresh
 * installation starts at version 2, and an installation still at version 1 refuses every write until
 * `phis secret rotate-key` has made a new key. So the format of a row is told by its version, never guessed.
 */

const ALGORITHM = "aes-256-gcm";
const KEY_PATTERN = /^[a-f0-9]{64}$/i;

/** The key version of the format before AAD (installations made before release 0.14); read-only. */
export const PHI_SECRET_LEGACY_KEY_VERSION = 1;
/** The key version `phis secret init-key` writes on a fresh installation. */
export const PHI_SECRET_INITIAL_KEY_VERSION = 2;

export type PhiSecretCipherRecord = {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  keyVersion: number;
};

export type PhiSecretEncryptionKey = {
  version: number;
  keyHex: string;
};

/**
 * The root keys an instance holds: `current` seals and reads, `previous` only read, until `phis secret
 * reencrypt` has moved their rows to the current version.
 */
export type PhiSecretKeyring = {
  current: PhiSecretEncryptionKey;
  previous: readonly PhiSecretEncryptionKey[];
};

/** `secrets` of the runtime configuration, as far as the keyring reads it. */
export type PhiSecretKeyConfig = {
  encryptionKey?: string;
  encryptionKeyVersion?: number;
  previousKeys?: readonly { version?: number; encryptionKey?: string }[];
};

/**
 * Thrown by a write while the current key is still the one before AAD. Nothing new may be sealed in the
 * old format, and a write that went through would be unreadable after the rotation the operator owes.
 */
export class PhiSecretKeyRotationRequiredError extends Error {
  constructor() {
    super(
      "The secret encryption key is still version 1, the format before additional authenticated data. Run " +
      "`phis secret rotate-key`, restart every instance, then `phis secret reencrypt`; nothing is written " +
      "under version 1 any more.",
    );
    this.name = "PhiSecretKeyRotationRequiredError";
  }
}

export function parsePhiSecretEncryptionKey(raw: string, label: string) {
  const value = raw.trim();
  if (!KEY_PATTERN.test(value)) {
    throw new Error(`${label} must be a 64-character hex string.`);
  }
  return Buffer.from(value, "hex");
}

export function createPhiSecretEncryptionKey() {
  return randomBytes(32).toString("hex");
}

/**
 * The keyring the runtime configuration states, or null where it states no key.
 *
 * One reading for the server and the CLI, so both take the same key for the same version. A key without
 * its version is refused rather than given one: the version decides the format a row is read in, and a
 * guessed version would read the rows of the other format as damaged.
 */
export function readPhiSecretKeyring(config: PhiSecretKeyConfig | undefined): PhiSecretKeyring | null {
  const keyHex = config?.encryptionKey?.trim() ?? "";
  if (!keyHex) return null;
  parsePhiSecretEncryptionKey(keyHex, "secrets.encryptionKey");
  const version = config?.encryptionKeyVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new Error("secrets.encryptionKeyVersion must be stated beside secrets.encryptionKey, as a positive integer.");
  }
  const previous: PhiSecretEncryptionKey[] = [];
  for (const [index, entry] of (config?.previousKeys ?? []).entries()) {
    const entryVersion = entry?.version;
    const entryKey = entry?.encryptionKey?.trim() ?? "";
    parsePhiSecretEncryptionKey(entryKey, `secrets.previousKeys[${index}].encryptionKey`);
    if (typeof entryVersion !== "number" || !Number.isInteger(entryVersion) || entryVersion < 1 || entryVersion >= version) {
      throw new Error(`secrets.previousKeys[${index}].version must be a positive integer below secrets.encryptionKeyVersion.`);
    }
    if (previous.some((known) => known.version === entryVersion)) {
      throw new Error(`secrets.previousKeys names version ${entryVersion} twice.`);
    }
    previous.push({ version: entryVersion, keyHex: entryKey });
  }
  return { current: { version, keyHex }, previous };
}

function aadOf(aad: string) {
  if (typeof aad !== "string" || aad.length === 0) {
    throw new Error("A secret is sealed with the place it is kept as additional authenticated data, and none was given.");
  }
  return Buffer.from(aad, "utf8");
}

/** Seals a value with the current key, bound to `aad` (for a server secret: its full reference). */
export function encryptPhiSecret(value: string, key: PhiSecretEncryptionKey, aad: string): PhiSecretCipherRecord {
  if (key.version <= PHI_SECRET_LEGACY_KEY_VERSION) {
    throw new PhiSecretKeyRotationRequiredError();
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    ALGORITHM,
    parsePhiSecretEncryptionKey(key.keyHex, "A secret encryption key"),
    iv,
  );
  cipher.setAAD(aadOf(aad));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return {
    ciphertext,
    iv,
    authTag: cipher.getAuthTag(),
    keyVersion: key.version,
  };
}

/**
 * Returns the plaintext, or throws when the record was not produced by a key of the keyring for this
 * place.
 *
 * The key is the one the record names, current or previous. A record of version 1 was sealed before AAD
 * existed and is read without it; every later version is read with `aad`, so a record moved to another
 * row fails exactly as a wrong key or a tampered row does. The caller learns that the secret is
 * unreadable, never a partially decrypted value.
 */
export function decryptPhiSecret(record: PhiSecretCipherRecord, keyring: PhiSecretKeyring, aad: string) {
  const key = record.keyVersion === keyring.current.version
    ? keyring.current
    : keyring.previous.find((candidate) => candidate.version === record.keyVersion);
  if (!key) {
    throw new Error(
      `Secret was encrypted with key version ${record.keyVersion}, which this instance does not hold ` +
      `(current ${keyring.current.version}).`,
    );
  }
  const bound = aadOf(aad);
  const decipher = createDecipheriv(
    ALGORITHM,
    parsePhiSecretEncryptionKey(key.keyHex, "A secret encryption key"),
    record.iv,
  );
  if (record.keyVersion > PHI_SECRET_LEGACY_KEY_VERSION) {
    decipher.setAAD(bound);
  }
  decipher.setAuthTag(record.authTag);
  return Buffer.concat([
    decipher.update(record.ciphertext),
    decipher.final(),
  ]).toString("utf8");
}
