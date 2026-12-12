import { createPublicKey, randomBytes, verify } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PHIS_CORE_CAPABILITIES, type PhisSiteIdentityV1 } from "@phis/contracts/addon";

import {
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { buildPhisAddonCapabilities } from "@/lib/addons/capabilities";
import { PhisAddonSiteIdentityError } from "@/lib/addons/site-identity-capability";
import { buildPhisSiteIdentitySignedBytes } from "@/lib/site-identity";
import {
  ensurePhisSiteIdentityWithDb,
  readPhisSiteIdentityWithDb,
  rotatePhisSiteIdentityWithDb,
  signWithPhisSiteIdentityWithDb,
} from "./site-identity.mts";

/**
 * The Site's key pair against the real tables: made once on first use, signing what a licence server can
 * verify with node:crypto alone, bound to the Add-on and the purpose, rotated with the previous public key
 * kept, and handed to no Add-on that did not require it.
 */

const key = { current: { keyHex: randomBytes(32).toString("hex"), version: 2 }, previous: [] };
const readKey = () => key;
const ADDON = "@pgtest/licensed";

function verifies(publicKey: string, signature: string, input: { addonId: string; purpose: string; payload: string | Uint8Array }) {
  const keyObject = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
  return verify(null, buildPhisSiteIdentitySignedBytes(input), keyObject, Buffer.from(signature, "base64url"));
}

describe("the Site's identity", () => {
  let site: PhiTestSite;

  beforeAll(async () => {
    await requirePhiTestDatabase();
    site = await createPhiTestSite("site-identity");
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("is made once, on first use, with the private key sealed", async () => {
    const pool = await requirePhiTestDatabase();
    expect(await readPhisSiteIdentityWithDb(pool, site.id)).toBeNull();
    const [first, second] = await Promise.all([
      ensurePhisSiteIdentityWithDb(pool, site.id, readKey),
      ensurePhisSiteIdentityWithDb(pool, site.id, readKey),
    ]);
    expect(second).toEqual(first);
    expect(first.siteUuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(first.kid).toMatch(/^[0-9a-f]{16}$/);
    expect(Buffer.from(first.publicKey, "base64url")).toHaveLength(32);
    expect(first.algorithm).toBe("ed25519");
    expect(first.previous).toBeNull();
    const { rows } = await pool.query<{ kid: string; key_version: number; sealed: boolean }>(
      `SELECT kid, key_version, octet_length(iv) = 12 AND octet_length(auth_tag) = 16 AS sealed
         FROM phis.site_identity_keys WHERE site_id = $1`,
      [site.id],
    );
    expect(rows).toEqual([{ kid: first.kid, key_version: 2, sealed: true }]);
  });

  it("signs what node:crypto verifies, for this Add-on and this purpose only", async () => {
    const pool = await requirePhiTestDatabase();
    const identity = await ensurePhisSiteIdentityWithDb(pool, site.id, readKey);
    const input = { addonId: ADDON, purpose: "licence.activate", payload: JSON.stringify({ siteUuid: identity.siteUuid, nonce: "n1" }) };
    const signed = await signWithPhisSiteIdentityWithDb(pool, { siteId: site.id, ...input }, readKey);
    expect(signed.kid).toBe(identity.kid);
    expect(verifies(identity.publicKey, signed.signature, input)).toBe(true);
    expect(verifies(identity.publicKey, signed.signature, { ...input, addonId: "@pgtest/other" })).toBe(false);
    expect(verifies(identity.publicKey, signed.signature, { ...input, purpose: "licence.refresh" })).toBe(false);
    await expect(signWithPhisSiteIdentityWithDb(pool, { siteId: site.id, addonId: ADDON, purpose: "Bad Purpose", payload: "x" }, readKey))
      .rejects.toThrow(/purpose/);
    // Another runtime key cannot open the sealed private key.
    await expect(signWithPhisSiteIdentityWithDb(pool, { siteId: site.id, ...input }, () => ({ current: { keyHex: randomBytes(32).toString("hex"), version: 2 }, previous: [] })))
      .rejects.toThrow();
  });

  it("rotates to a new key and keeps the old public key as previous, with the UUID unchanged", async () => {
    const pool = await requirePhiTestDatabase();
    const before = await ensurePhisSiteIdentityWithDb(pool, site.id, readKey);
    const input = { addonId: ADDON, purpose: "licence.refresh", payload: new Uint8Array([1, 2, 3]) };
    const old = await signWithPhisSiteIdentityWithDb(pool, { siteId: site.id, ...input }, readKey);

    const after: PhisSiteIdentityV1 = await rotatePhisSiteIdentityWithDb(pool, site.id, key);
    expect(after.siteUuid).toBe(before.siteUuid);
    expect(after.kid).not.toBe(before.kid);
    expect(after.previous).toMatchObject({ kid: before.kid, publicKey: before.publicKey, createdAt: before.createdAt });
    expect(verifies(after.previous!.publicKey, old.signature, input)).toBe(true);

    const fresh = await signWithPhisSiteIdentityWithDb(pool, { siteId: site.id, ...input }, readKey);
    expect(fresh.kid).toBe(after.kid);
    expect(verifies(after.publicKey, fresh.signature, input)).toBe(true);
    expect(verifies(before.publicKey, fresh.signature, input)).toBe(false);

    const { rows } = await pool.query<{ kid: string; sealed: boolean }>(
      `SELECT kid, ciphertext IS NOT NULL AS sealed FROM phis.site_identity_keys WHERE site_id = $1 ORDER BY id`,
      [site.id],
    );
    expect(rows).toEqual([{ kid: before.kid, sealed: false }, { kid: after.kid, sealed: true }]);

    // A second rotation keeps only the newest predecessor; past the grace it is no longer read.
    const third = await rotatePhisSiteIdentityWithDb(pool, site.id, key);
    expect(third.previous?.kid).toBe(after.kid);
    const { rows: count } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM phis.site_identity_keys WHERE site_id = $1`, [site.id]);
    expect(count[0]!.n).toBe("2");
    await pool.query(`UPDATE phis.site_identity_keys SET retired_at = NOW() - INTERVAL '31 days' WHERE site_id = $1 AND retired_at IS NOT NULL`, [site.id]);
    expect((await readPhisSiteIdentityWithDb(pool, site.id))?.previous).toBeNull();
  });

  it("is handed only to an Add-on that requires it, and never to an unverified hook", async () => {
    const build = (required: string[], unauthenticated?: boolean) => buildPhisAddonCapabilities({
      manifest: { addonId: ADDON, requiredCoreCapabilities: required, roles: [] } as never,
      manifestDigest: "pgtest",
      siteId: site.id,
      siteKey: site.key,
      actorUserId: null,
      unauthenticated,
    });
    expect(build([PHIS_CORE_CAPABILITIES.cdn]).siteIdentity).toBeUndefined();
    const hook = build([PHIS_CORE_CAPABILITIES.siteIdentity], true).siteIdentity!;
    await expect(hook.read()).rejects.toBeInstanceOf(PhisAddonSiteIdentityError);
    await expect(hook.sign({ purpose: "licence.activate", payload: "x" })).rejects.toBeInstanceOf(PhisAddonSiteIdentityError);
    // The capability reads the Site's identity as the store keeps it.
    const pool = await requirePhiTestDatabase();
    const read = await build([PHIS_CORE_CAPABILITIES.siteIdentity]).siteIdentity!.read();
    expect(read).toEqual(await readPhisSiteIdentityWithDb(pool, site.id));
  });
});
