import { createCipheriv, randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  PHI_SECRET_INITIAL_KEY_VERSION,
  PHI_SECRET_LEGACY_KEY_VERSION,
  PhiSecretKeyRotationRequiredError,
  createPhiSecretEncryptionKey,
  decryptPhiSecret,
  encryptPhiSecret,
  parsePhiSecretEncryptionKey,
  readPhiSecretKeyring,
  type PhiSecretKeyring,
} from "./crypto";

const key = { keyHex: "a".repeat(64), version: 2 };
const keyring: PhiSecretKeyring = { current: key, previous: [] };
const aad = "site:acme:core:smtp-password";

/** A row as an installation before release 0.14 sealed it: version 1, no AAD. */
function sealLegacy(value: string, keyHex: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(keyHex, "hex"), iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return { ciphertext, iv, authTag: cipher.getAuthTag(), keyVersion: PHI_SECRET_LEGACY_KEY_VERSION };
}

describe("encryptPhiSecret", () => {
  it("round-trips a value bound to its place", () => {
    const record = encryptPhiSecret("GOCSPX-not-a-real-secret", key, aad);
    expect(decryptPhiSecret(record, keyring, aad)).toBe("GOCSPX-not-a-real-secret");
  });

  it("produces a fresh initialization vector every time", () => {
    const first = encryptPhiSecret("same", key, aad);
    const second = encryptPhiSecret("same", key, aad);
    expect(first.iv.equals(second.iv)).toBe(false);
    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
  });

  it("records the key version it used", () => {
    expect(encryptPhiSecret("x", { keyHex: key.keyHex, version: 7 }, aad).keyVersion).toBe(7);
  });

  it("stores the parts the column widths expect", () => {
    const record = encryptPhiSecret("x", key, aad);
    expect(record.iv).toHaveLength(12);
    expect(record.authTag).toHaveLength(16);
    expect(record.ciphertext.length).toBeGreaterThan(0);
  });

  it("seals nothing under version 1, the format before AAD, and nothing without a place", () => {
    expect(() => encryptPhiSecret("x", { keyHex: key.keyHex, version: 1 }, aad)).toThrow(PhiSecretKeyRotationRequiredError);
    expect(() => encryptPhiSecret("x", key, "")).toThrow(/additional authenticated data/u);
    expect(PHI_SECRET_INITIAL_KEY_VERSION).toBeGreaterThan(PHI_SECRET_LEGACY_KEY_VERSION);
  });
});

describe("decryptPhiSecret", () => {
  it("refuses a record of a key version the keyring does not hold", () => {
    const record = encryptPhiSecret("x", { keyHex: key.keyHex, version: 3 }, aad);
    expect(() => decryptPhiSecret(record, keyring, aad)).toThrow(/key version 3/u);
  });

  it("refuses a wrong key rather than returning something", () => {
    const record = encryptPhiSecret("x", key, aad);
    expect(() => decryptPhiSecret(record, { current: { keyHex: "b".repeat(64), version: 2 }, previous: [] }, aad)).toThrow();
  });

  it("refuses a ciphertext moved to another place", () => {
    const record = encryptPhiSecret("original", key, "site:acme:addon:@acme/x:i.0123.apikey");
    expect(() => decryptPhiSecret(record, keyring, "site:acme:addon:@acme/x:i.0123.password")).toThrow();
    expect(() => decryptPhiSecret(record, keyring, "site:other:addon:@acme/x:i.0123.apikey")).toThrow();
  });

  it("refuses a tampered ciphertext", () => {
    const record = encryptPhiSecret("original", key, aad);
    const flipped = Buffer.from(record.ciphertext);
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 0xff;
    expect(() => decryptPhiSecret({ ...record, ciphertext: flipped }, keyring, aad)).toThrow();
  });

  it("refuses a tampered authentication tag", () => {
    const record = encryptPhiSecret("original", key, aad);
    expect(() => decryptPhiSecret({ ...record, authTag: Buffer.alloc(16) }, keyring, aad)).toThrow();
  });

  it("reads a version 1 row without AAD through a previous key, and a later previous key with it", () => {
    const legacyKey = "c".repeat(64);
    const rotated: PhiSecretKeyring = {
      current: { keyHex: "d".repeat(64), version: 3 },
      previous: [{ keyHex: legacyKey, version: 1 }, key],
    };
    expect(decryptPhiSecret(sealLegacy("old", legacyKey), rotated, aad)).toBe("old");
    expect(decryptPhiSecret(encryptPhiSecret("v2", key, aad), rotated, aad)).toBe("v2");
    // A version-2 row stays bound after a rotation: a previous key is read with AAD too.
    expect(() => decryptPhiSecret(encryptPhiSecret("v2", key, aad), rotated, "elsewhere")).toThrow();
  });
});

describe("readPhiSecretKeyring", () => {
  it("reads the current key, its version and the previous keys", () => {
    expect(readPhiSecretKeyring(undefined)).toBeNull();
    expect(readPhiSecretKeyring({})).toBeNull();
    expect(readPhiSecretKeyring({
      encryptionKey: "a".repeat(64), encryptionKeyVersion: 3,
      previousKeys: [{ version: 1, encryptionKey: "b".repeat(64) }, { version: 2, encryptionKey: "c".repeat(64) }],
    })).toEqual({
      current: { keyHex: "a".repeat(64), version: 3 },
      previous: [{ keyHex: "b".repeat(64), version: 1 }, { keyHex: "c".repeat(64), version: 2 }],
    });
  });

  it("refuses a key without its version, a previous version at or above the current one, and a version twice", () => {
    expect(() => readPhiSecretKeyring({ encryptionKey: "a".repeat(64) })).toThrow(/encryptionKeyVersion/u);
    expect(() => readPhiSecretKeyring({ encryptionKey: "a".repeat(64), encryptionKeyVersion: 2, previousKeys: [{ version: 2, encryptionKey: "b".repeat(64) }] })).toThrow(/below/u);
    expect(() => readPhiSecretKeyring({
      encryptionKey: "a".repeat(64), encryptionKeyVersion: 3,
      previousKeys: [{ version: 1, encryptionKey: "b".repeat(64) }, { version: 1, encryptionKey: "c".repeat(64) }],
    })).toThrow(/twice/u);
    expect(() => readPhiSecretKeyring({ encryptionKey: "a".repeat(64), encryptionKeyVersion: 3, previousKeys: [{ version: 1, encryptionKey: "short" }] })).toThrow(/previousKeys\[0\]/u);
  });
});

describe("parsePhiSecretEncryptionKey", () => {
  it("accepts what createPhiSecretEncryptionKey produces", () => {
    const generated = createPhiSecretEncryptionKey();
    expect(generated).toMatch(/^[0-9a-f]{64}$/u);
    expect(parsePhiSecretEncryptionKey(generated, "key")).toHaveLength(32);
  });

  it("names the setting it rejected", () => {
    expect(() => parsePhiSecretEncryptionKey("short", "secrets.encryptionKey"))
      .toThrow(/secrets\.encryptionKey/u);
  });
});
