import { randomBytes, randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { createSoftwareAuthenticator } from "../../test/webauthn/software-authenticator";
import {
  createPasskeyAuthenticationOptions,
  createPasskeyRegistrationOptions,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
} from "@/lib/site-auth/passkeys";
import { resolvePasskeyRelyingParty } from "@/lib/site-auth/passkey-scope";
import {
  consumeRecoveryCode,
  createPendingTotpFactor,
  hasAccountPasskey,
  listConfirmedSecondFactorMethodKeys,
  PHI_AUTH_FACTOR_TYPES,
} from "./user-auth-factors";
import {
  createUserPasskey,
  findSitePasskeyByCredentialId,
  listUserPasskeys,
  recordPasskeyAssertion,
  renameUserPasskey,
} from "./user-passkeys";
import { createUserSession, listLiveUserSessionsForSite, revokeOtherUserSessionsForSite } from "./user-sessions";

/**
 * Passkeys are rows of `user_auth_factors`; what only PostgreSQL decides is checked here: the CHECK on
 * their data, the uniqueness of a credential id, the counter-conditional update, and that a challenge
 * in `auth_transactions` is spent once and not after it expired.
 */
describe("passkeys and sessions against PostgreSQL", () => {
  let site: PhiTestSite;
  let publicBaseUrl: string;
  let userId: number;
  let otherUserId: number;

  beforeAll(async () => {
    await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("passkeys");
    publicBaseUrl = `https://${site.key}.invalid`;
    userId = await createPhiTestUser(site);
    otherUserId = await createPhiTestUser(site);
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  const passkeySite = () => ({ id: site.id, name: "pgtest", publicBaseUrl });
  const session = () => ({ id: randomUUID(), userId });

  const stored = async (overrides: Partial<Parameters<typeof createUserPasskey>[0]> = {}) => (await createUserPasskey({
    userId,
    siteId: site.id,
    label: "Laptop",
    credentialId: randomBytes(16),
    rpId: resolvePasskeyRelyingParty(publicBaseUrl).rpId,
    publicKey: new Uint8Array([1, 2, 3]),
    userHandle: randomBytes(32).toString("base64url"),
    signCount: 0,
    transports: ["internal"],
    flags: 3,
    aaguid: null,
    ...overrides,
  }))?.passkey ?? null;

  it("registers a passkey and signs in with it, end to end", async () => {
    const authenticator = createSoftwareAuthenticator();
    const registering = session();
    const { rpId, origin } = resolvePasskeyRelyingParty(publicBaseUrl);
    const creation = await createPasskeyRegistrationOptions({
      site: passkeySite(),
      session: registering,
      userName: "pg@example.invalid",
      userDisplayName: "pg",
    });
    const { passkey, recoveryCodes } = await verifyPasskeyRegistration({
      site: passkeySite(),
      session: registering,
      label: "Software",
      response: authenticator.register({ rpId, challenge: creation.challenge, origin, userHandle: creation.user.id }),
    });
    expect(passkey.label).toBe("Software");
    expect(recoveryCodes).toHaveLength(10);
    expect(await listConfirmedSecondFactorMethodKeys(userId, site.id)).toContain("passkey");

    const request = await createPasskeyAuthenticationOptions({ site: passkeySite(), ceremony: "sign-in", nextPath: "/app" });
    const response = authenticator.assert({ rpId, challenge: request.challenge, origin });
    expect(await verifyPasskeyAuthentication({ site: passkeySite(), ceremony: "sign-in", response }))
      .toMatchObject({ userId, factorId: passkey.id, nextPath: "/app" });
    // The challenge is spent: the same response again finds nothing to answer.
    await expect(verifyPasskeyAuthentication({ site: passkeySite(), ceremony: "sign-in", response }))
      .rejects.toMatchObject({ code: "challenge_invalid" });
    const after = await findSitePasskeyByCredentialId(site.id, Buffer.from(authenticator.id, "base64url"));
    expect(after).toMatchObject({ signCount: 1, userId });
    expect(after!.lastUsedAt).not.toBeNull();
  });

  it("does not answer a challenge that expired", async () => {
    const authenticator = createSoftwareAuthenticator();
    const registering = session();
    const { rpId, origin } = resolvePasskeyRelyingParty(publicBaseUrl);
    const creation = await createPasskeyRegistrationOptions({
      site: passkeySite(), session: registering, userName: "pg", userDisplayName: "pg",
    });
    const pool = await requirePhiTestDatabase();
    await pool.query(
      `UPDATE phis.auth_transactions SET expires_at = NOW() - INTERVAL '1 second'
       WHERE site_id = $1 AND method_key = 'passkey' AND consumed_at IS NULL`,
      [site.id],
    );
    await expect(verifyPasskeyRegistration({
      site: passkeySite(),
      session: registering,
      label: "Late",
      response: authenticator.register({ rpId, challenge: creation.challenge, origin, userHandle: creation.user.id }),
    })).rejects.toMatchObject({ code: "challenge_invalid" });
  });

  it("refuses a credential id twice, whoever registers it", async () => {
    const credentialId = randomBytes(16);
    expect(await stored({ credentialId })).not.toBeNull();
    expect(await stored({ credentialId, userId: otherUserId })).toBeNull();
  });

  it("records an assertion only against the counter it was checked against", async () => {
    const passkey = (await stored({ signCount: 4 }))!;
    expect(await recordPasskeyAssertion({ factorId: passkey.id, previousSignCount: 4, signCount: 5, flags: 3 })).toBe(true);
    // A second assertion checked against the same 4 lost the race.
    expect(await recordPasskeyAssertion({ factorId: passkey.id, previousSignCount: 4, signCount: 6, flags: 3 })).toBe(false);
    const [first, second] = await Promise.all([
      recordPasskeyAssertion({ factorId: passkey.id, previousSignCount: 5, signCount: 7, flags: 1 }),
      recordPasskeyAssertion({ factorId: passkey.id, previousSignCount: 5, signCount: 8, flags: 1 }),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    const after = (await listUserPasskeys(userId, site.id)).find((entry) => entry.id === passkey.id)!;
    expect([7, 8]).toContain(after.signCount);
    expect(after.flags).toBe(1);
  });

  it("renames only the owner's passkey", async () => {
    const passkey = (await stored())!;
    expect(await renameUserPasskey({ factorId: passkey.id, userId: otherUserId, siteId: site.id, label: "Nope" })).toBeNull();
    expect(await renameUserPasskey({ factorId: passkey.id, userId, siteId: site.id, label: "Phone" }))
      .toMatchObject({ id: passkey.id, label: "Phone" });
  });

  it("refuses a passkey row without the data its assertions need", async () => {
    const pool = await requirePhiTestDatabase();
    await expect(pool.query(
      `INSERT INTO phis.user_auth_factors (id, user_id, site_id, factor_type, factor_key, factor_data, confirmed_at)
       VALUES ($1, $2, $3, $4, $5, '{"rpId": "x"}'::jsonb, NOW())`,
      [randomUUID(), userId, site.id, PHI_AUTH_FACTOR_TYPES.passkey, randomBytes(16)],
    )).rejects.toMatchObject({ code: "23514" });
  });

  it("counts a passkey of another host as no second factor, and an unconfirmed TOTP neither", async () => {
    const lonely = await createPhiTestUser(site);
    await stored({ userId: lonely, rpId: "elsewhere.invalid" });
    await createPendingTotpFactor({ userId: lonely, siteId: site.id });
    expect(await listConfirmedSecondFactorMethodKeys(lonely, site.id)).toEqual([]);
    await stored({ userId: lonely });
    expect(await listConfirmedSecondFactorMethodKeys(lonely, site.id)).toEqual(["passkey"]);
  });

  it("finds a passkey of the account on whichever Site holds it", async () => {
    const person = await createPhiTestUser(site);
    expect(await hasAccountPasskey(person)).toBe(false);
    await createPendingTotpFactor({ userId: person, siteId: site.id });
    expect(await hasAccountPasskey(person)).toBe(false);
    await stored({ userId: person });
    const otherSite = await createPhiTestSite("passkeys-elsewhere");
    expect(await hasAccountPasskey(person)).toBe(true);
    expect(await listConfirmedSecondFactorMethodKeys(person, otherSite.id)).toEqual([]);
  });

  it("issues recovery codes with a person's first passkey only, and they answer for it", async () => {
    const person = await createPhiTestUser(site);
    const first = await createUserPasskey({
      userId: person, siteId: site.id, label: "First", credentialId: randomBytes(16),
      rpId: resolvePasskeyRelyingParty(publicBaseUrl).rpId, publicKey: new Uint8Array([1]),
      userHandle: "aGFuZGxl", signCount: 0, transports: [], flags: 0, aaguid: null,
    });
    expect(first!.recoveryCodes).toHaveLength(10);
    const second = await createUserPasskey({
      userId: person, siteId: site.id, label: "Second", credentialId: randomBytes(16),
      rpId: resolvePasskeyRelyingParty(publicBaseUrl).rpId, publicKey: new Uint8Array([1]),
      userHandle: "aGFuZGxl", signCount: 0, transports: [], flags: 0, aaguid: null,
    });
    expect(second!.recoveryCodes).toBeNull();
    // A passkey-only person signs in with a password under a required second factor and is challenged
    // for the passkey; a recovery code answers that challenge in its place, once.
    const code = first!.recoveryCodes![0]!;
    expect(await consumeRecoveryCode({ userId: person, siteId: site.id, code })).toBe(true);
    expect(await consumeRecoveryCode({ userId: person, siteId: site.id, code })).toBe(false);
  });

  it("does not issue codes with a first passkey where unused codes exist already", async () => {
    const person = await createPhiTestUser(site);
    const pool = await requirePhiTestDatabase();
    await pool.query(
      `INSERT INTO phis.user_auth_factors (id, user_id, site_id, factor_type, factor_key, factor_data, label, confirmed_at)
       VALUES ($1, $2, $3, $4, $5, '{"position": 1}', 'Recovery code', NOW())`,
      [randomUUID(), person, site.id, PHI_AUTH_FACTOR_TYPES.recoveryCode, randomBytes(32)],
    );
    const created = await createUserPasskey({
      userId: person, siteId: site.id, label: "First", credentialId: randomBytes(16),
      rpId: "x.invalid", publicKey: new Uint8Array([1]),
      userHandle: "aGFuZGxl", signCount: 0, transports: [], flags: 0, aaguid: null,
    });
    expect(created!.recoveryCodes).toBeNull();
  });

  it("revokes every other live session of the account on the Site and keeps the current one", async () => {
    const userId = await createPhiTestUser(site);
    const otherSite = await createPhiTestSite("revoke-others-elsewhere");
    const current = await createUserSession({ userId, siteId: site.id, authMethodKeys: ["passkey"] });
    await createUserSession({ userId, siteId: site.id, authMethodKeys: ["password", "totp"] });
    await createUserSession({ userId, siteId: site.id, authMethodKeys: ["google"] });
    const pool = await requirePhiTestDatabase();
    await pool.query(
      `INSERT INTO phis.user_site_memberships (user_id, site_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [userId, otherSite.id],
    );
    const elsewhere = await createUserSession({ userId, siteId: otherSite.id, authMethodKeys: ["password"] });

    expect(await revokeOtherUserSessionsForSite({ userId, siteId: site.id, exceptSessionId: current.id })).toBe(2);
    const live = await listLiveUserSessionsForSite(userId, site.id);
    expect(live.map((entry) => entry.id)).toEqual([current.id]);
    expect(live[0]!.authMethodKeys).toEqual(["passkey"]);
    expect((await listLiveUserSessionsForSite(userId, otherSite.id)).map((entry) => entry.id)).toEqual([elsewhere.id]);
    expect(await revokeOtherUserSessionsForSite({ userId, siteId: site.id, exceptSessionId: current.id })).toBe(0);
  });
});
