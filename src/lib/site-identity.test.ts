import { createHash, createPublicKey, verify } from "node:crypto";

import { describe, expect, it } from "vitest";

import { PHIS_SITE_IDENTITY_PAYLOAD_MAX_BYTES } from "@phis/contracts/addon";

import {
  buildPhisSiteIdentitySignedBytes,
  generatePhisSiteIdentityKeyPair,
  phisSiteIdentityKeyId,
  readPhisSiteIdentityPayload,
  signPhisSiteIdentityBytes,
} from "./site-identity.ts";

/** How a licence server verifies: the raw public key as a JWK, the text rebuilt with what it expects. */
function verifies(publicKey: Buffer, signature: Buffer, input: { addonId: string; purpose: string; payload: string | Uint8Array }) {
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey.toString("base64url") }, format: "jwk" });
  return verify(null, buildPhisSiteIdentitySignedBytes(input), key, signature);
}

describe("site identity cryptography", () => {
  it("names a key by the first 16 hex digits of SHA-256 over its raw bytes", () => {
    const pair = generatePhisSiteIdentityKeyPair();
    expect(pair.publicKey).toHaveLength(32);
    expect(pair.kid).toBe(createHash("sha256").update(pair.publicKey).digest("hex").slice(0, 16));
    expect(phisSiteIdentityKeyId(pair.publicKey)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("signs the four documented lines", () => {
    const bytes = buildPhisSiteIdentitySignedBytes({ addonId: "@acme/crm", purpose: "licence.activate", payload: "hello" });
    const digest = createHash("sha256").update("hello", "utf8").digest("base64url");
    expect(bytes.toString("utf8")).toBe(`phis-site-identity:v1\n@acme/crm\nlicence.activate\n${digest}\n`);
    // A string and its UTF-8 bytes are the same payload.
    expect(buildPhisSiteIdentitySignedBytes({ addonId: "@acme/crm", purpose: "licence.activate", payload: new TextEncoder().encode("hello") }))
      .toEqual(bytes);
  });

  it("round-trips through node:crypto and binds the Add-on and the purpose", () => {
    const pair = generatePhisSiteIdentityKeyPair();
    const input = { addonId: "@acme/crm", purpose: "licence.activate", payload: "{\"site\":\"x\"}" };
    const signature = signPhisSiteIdentityBytes(pair.privateKeyPkcs8, buildPhisSiteIdentitySignedBytes(input));
    expect(verifies(pair.publicKey, signature, input)).toBe(true);
    expect(verifies(pair.publicKey, signature, { ...input, addonId: "@other/crm" })).toBe(false);
    expect(verifies(pair.publicKey, signature, { ...input, purpose: "licence.refresh" })).toBe(false);
    expect(verifies(pair.publicKey, signature, { ...input, payload: "{\"site\":\"y\"}" })).toBe(false);
  });

  it("refuses a purpose or payload not of the contract's shape", () => {
    const sign = (purpose: unknown, payload: unknown) => () => buildPhisSiteIdentitySignedBytes({ addonId: "@acme/crm", purpose, payload });
    expect(sign("Licence", "x")).toThrow(/purpose/);
    expect(sign("a\nb", "x")).toThrow(/purpose/);
    expect(sign("a".repeat(65), "x")).toThrow(/purpose/);
    expect(sign("a", 7)).toThrow(/string or a Uint8Array/);
    expect(sign("a", { bytes: "x" })).toThrow(/string or a Uint8Array/);
    expect(() => readPhisSiteIdentityPayload(new Uint8Array(PHIS_SITE_IDENTITY_PAYLOAD_MAX_BYTES))).not.toThrow();
    expect(() => readPhisSiteIdentityPayload(new Uint8Array(PHIS_SITE_IDENTITY_PAYLOAD_MAX_BYTES + 1))).toThrow(/at most/);
    // Counted in UTF-8 bytes, not characters.
    expect(() => readPhisSiteIdentityPayload("ä".repeat(PHIS_SITE_IDENTITY_PAYLOAD_MAX_BYTES / 2 + 1))).toThrow(/at most/);
  });
});
