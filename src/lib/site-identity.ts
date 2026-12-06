import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";

import {
  encodePhisSiteIdentitySignedText,
  isPhisSiteIdentityPurpose,
  PHIS_SITE_IDENTITY_PAYLOAD_MAX_BYTES,
} from "@phis/contracts/addon";

/**
 * The cryptography of `site-identity:v1`, without a database: the key id, a new key pair, the text a
 * signature covers, and the signature.
 *
 * The text is `encodePhisSiteIdentitySignedText` from the contracts, so Core and every verifier build the
 * same bytes from one definition; what this adds is the payload's digest, which the contracts leave to the
 * caller so they stay free of node builtins. No `server-only`: the CLI (`phis site identity`) uses it too.
 */

/** First 16 lowercase hex digits of SHA-256 over the raw 32-byte public key -- the `@phis/licenses` rule. */
export function phisSiteIdentityKeyId(rawPublicKey: Uint8Array) {
  return createHash("sha256").update(rawPublicKey).digest("hex").slice(0, 16);
}

/** A new Ed25519 key pair: the raw 32-byte public key, and the private key as PKCS#8 DER in base64. */
export function generatePhisSiteIdentityKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  const raw = Buffer.from(String(jwk.x), "base64url");
  if (raw.length !== 32) {
    throw new Error("An Ed25519 public key is not 32 bytes.");
  }
  return {
    publicKey: raw,
    kid: phisSiteIdentityKeyId(raw),
    privateKeyPkcs8: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  };
}

/**
 * The payload as bytes, or a throw: a string is its UTF-8 bytes, a `Uint8Array` is itself, anything else
 * and anything past `PHIS_SITE_IDENTITY_PAYLOAD_MAX_BYTES` is refused before a key is read.
 */
export function readPhisSiteIdentityPayload(payload: unknown): Uint8Array {
  const bytes = typeof payload === "string"
    ? Buffer.from(payload, "utf8")
    : payload instanceof Uint8Array ? payload : null;
  if (!bytes) {
    throw new Error("A site identity payload is a string or a Uint8Array.");
  }
  if (bytes.byteLength > PHIS_SITE_IDENTITY_PAYLOAD_MAX_BYTES) {
    throw new Error(`A site identity payload holds at most ${PHIS_SITE_IDENTITY_PAYLOAD_MAX_BYTES} bytes, not ${bytes.byteLength}.`);
  }
  return bytes;
}

/** The exact bytes Core signs for one Add-on, purpose and payload. Throws for a purpose or payload not of the contract's shape. */
export function buildPhisSiteIdentitySignedBytes(input: { addonId: string; purpose: unknown; payload: unknown }) {
  if (!isPhisSiteIdentityPurpose(input.purpose)) {
    throw new Error(`${JSON.stringify(input.purpose)} is not a site identity purpose (lowercase letters, digits, "." and "-", a letter first, at most 64).`);
  }
  const payloadSha256 = createHash("sha256").update(readPhisSiteIdentityPayload(input.payload)).digest("base64url");
  return Buffer.from(
    encodePhisSiteIdentitySignedText({ addonId: input.addonId, purpose: input.purpose, payloadSha256 }),
    "utf8",
  );
}

/** The Ed25519 signature over `bytes` with a private key as `generatePhisSiteIdentityKeyPair` stores it. */
export function signPhisSiteIdentityBytes(privateKeyPkcs8: string, bytes: Uint8Array) {
  const key = createPrivateKey({ key: Buffer.from(privateKeyPkcs8, "base64"), format: "der", type: "pkcs8" });
  return sign(null, bytes, key);
}
