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
import { resolvePasskeyRelyingParty } from "@/lib/site-auth/passkey-scope";
import { createTotpCode } from "@/lib/site-auth/totp";
import {
  confirmPendingTotpFactor,
  consumeRecoveryCode,
  createPendingTotpFactor,
  PHI_AUTH_FACTOR_TYPES,
  readRecoveryCodeStatus,
  regenerateRecoveryCodes,
} from "./user-auth-factors";
import { createUserPasskey } from "./user-passkeys";
import { hasPhiAccount, resetPhiSecondFactor } from "./second-factor-reset.mts";
import { createUserSession } from "./user-sessions";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** The authenticator's side of a manual key: the secret it was encoded from. */
function decodeBase32(text: string) {
  let bits = "";
  for (const char of text.replace(/=+$/, "")) bits += BASE32.indexOf(char).toString(2).padStart(5, "0");
  return Buffer.from(bits.match(/.{8}/g)!.map((byte) => Number.parseInt(byte, 2)));
}

/**
 * Recovery codes are rows of `user_auth_factors` with their position in the set in `factor_data`; what only
 * PostgreSQL decides is checked here: the positions a set is written with and read back in, the CHECK and
 * the unique index on them, that a regeneration replaces every earlier code in one transaction, and that a
 * used code is reported by its position with the time it was used.
 */
describe("recovery codes against PostgreSQL", () => {
  let site: PhiTestSite;
  let rpId: string;

  beforeAll(async () => {
    await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("recovery-codes");
    rpId = resolvePasskeyRelyingParty(`https://${site.key}.invalid`).rpId;
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  const addPasskey = async (userId: number, host = rpId) => createUserPasskey({
    userId, siteId: site.id, label: "Laptop", credentialId: randomBytes(16), rpId: host,
    publicKey: new Uint8Array([1]), userHandle: "aGFuZGxl", signCount: 0, transports: [], flags: 0, aaguid: null,
  });

  const storedPositions = async (userId: number) => {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ position: number }>(
      `SELECT (factor_data->>'position')::int AS position FROM phis.user_auth_factors
       WHERE user_id = $1 AND site_id = $2 AND factor_type = $3 ORDER BY 1`,
      [userId, site.id, PHI_AUTH_FACTOR_TYPES.recoveryCode],
    );
    return rows.map((row) => row.position);
  };

  it("numbers a confirmed authenticator's codes 1 to 10 in the order they are answered", async () => {
    const person = await createPhiTestUser(site);
    expect(await readRecoveryCodeStatus(person, site.id)).toBeNull();
    const pending = await createPendingTotpFactor({ userId: person, siteId: site.id });
    const confirmed = await confirmPendingTotpFactor({
      factorId: pending.id,
      userId: person,
      siteId: site.id,
      code: createTotpCode(decodeBase32(pending.manualKey)),
    });
    expect(confirmed!.recoveryCodes).toHaveLength(10);
    expect(await storedPositions(person)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(await readRecoveryCodeStatus(person, site.id)).toEqual({ total: 10, remaining: 10, used: [] });

    // The third code answered is code 3: used, it is reported by that number, with the time.
    expect(await consumeRecoveryCode({ userId: person, siteId: site.id, code: confirmed!.recoveryCodes![2] })).toBe(true);
    expect(await consumeRecoveryCode({ userId: person, siteId: site.id, code: confirmed!.recoveryCodes![6] })).toBe(true);
    const status = await readRecoveryCodeStatus(person, site.id);
    expect(status).toMatchObject({ total: 10, remaining: 8 });
    expect(status!.used.map((entry) => entry.position)).toEqual([3, 7]);
    expect(Number.isNaN(Date.parse(status!.used[0]!.usedAt))).toBe(false);
  });

  it("issues no codes while the Site has them off, and takes every factor and session on a reset", async () => {
    const pool = await requirePhiTestDatabase();
    const person = await createPhiTestUser(site);
    await pool.query(
      `INSERT INTO phis.site_auth_config (site_id) VALUES ($1) ON CONFLICT (site_id) DO NOTHING`, [site.id],
    );
    await pool.query(
      `UPDATE phis.site_auth_config SET config = jsonb_set(config, '{policy,recoveryPolicy}', '{"recoveryCodes": false}')
       WHERE site_id = $1`,
      [site.id],
    );
    expect((await addPasskey(person))!.recoveryCodes).toBeNull();
    await pool.query(
      `UPDATE phis.site_auth_config SET config = jsonb_set(config, '{policy,recoveryPolicy}', '{"recoveryCodes": true}')
       WHERE site_id = $1`,
      [site.id],
    );
    expect(await regenerateRecoveryCodes({ userId: person, siteId: site.id })).toHaveLength(10);
    await createUserSession({ userId: person, siteId: site.id, authMethodKeys: ["password"], lifetimeDays: 1 });

    expect(await hasPhiAccount(pool, { userId: person, siteId: site.id })).toBe(true);
    expect(await resetPhiSecondFactor(pool, { userId: person, siteId: site.id }))
      .toEqual({ removedFactors: 11, endedSessions: 1 });
    expect(await resetPhiSecondFactor(pool, { userId: person, siteId: null }))
      .toEqual({ removedFactors: 0, endedSessions: 0 });
  });

  it("replaces every earlier code, used and unused, and only for a person with a second factor", async () => {
    const person = await createPhiTestUser(site);
    expect(await regenerateRecoveryCodes({ userId: person, siteId: site.id })).toBeNull();

    // A passkey of a host the Site has left is no second factor; one of its host is.
    await addPasskey(person, "elsewhere.invalid");
    expect(await regenerateRecoveryCodes({ userId: person, siteId: site.id })).toBeNull();
    // The first passkey brought codes already (wherever it was registered for); the second brings none.
    expect((await addPasskey(person))!.recoveryCodes).toBeNull();

    const before = (await regenerateRecoveryCodes({ userId: person, siteId: site.id }))!;
    expect(before).toHaveLength(10);
    expect(await consumeRecoveryCode({ userId: person, siteId: site.id, code: before[0] })).toBe(true);
    expect((await readRecoveryCodeStatus(person, site.id))!.remaining).toBe(9);

    const after = (await regenerateRecoveryCodes({ userId: person, siteId: site.id }))!;
    expect(after).toHaveLength(10);
    expect(new Set([...before, ...after]).size).toBe(20);
    expect(await storedPositions(person)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(await readRecoveryCodeStatus(person, site.id)).toEqual({ total: 10, remaining: 10, used: [] });
    expect(await consumeRecoveryCode({ userId: person, siteId: site.id, code: before[1] })).toBe(false);
    expect(await consumeRecoveryCode({ userId: person, siteId: site.id, code: after[1] })).toBe(true);
  });

  it("refuses a recovery code without a position, outside 1 to 10, or twice at one position", async () => {
    const person = await createPhiTestUser(site);
    const pool = await requirePhiTestDatabase();
    const insert = (factorData: Record<string, unknown>) => pool.query(
      `INSERT INTO phis.user_auth_factors (id, user_id, site_id, factor_type, factor_key, factor_data, label, confirmed_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'Recovery code', NOW())`,
      [randomUUID(), person, site.id, PHI_AUTH_FACTOR_TYPES.recoveryCode, randomBytes(32), JSON.stringify(factorData)],
    );
    await expect(insert({})).rejects.toMatchObject({ code: "23514" });
    await expect(insert({ position: 0 })).rejects.toMatchObject({ code: "23514" });
    await expect(insert({ position: 11 })).rejects.toMatchObject({ code: "23514" });
    await expect(insert({ position: 2.5 })).rejects.toMatchObject({ code: "23514" });
    await expect(insert({ position: "1" })).rejects.toMatchObject({ code: "23514" });
    await insert({ position: 1 });
    await expect(insert({ position: 1 })).rejects.toMatchObject({ code: "23505" });
  });

  it("issues a first passkey's codes with positions as well", async () => {
    const person = await createPhiTestUser(site);
    const created = (await addPasskey(person))!;
    expect(created.recoveryCodes).toHaveLength(10);
    expect(await storedPositions(person)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(await consumeRecoveryCode({ userId: person, siteId: site.id, code: created.recoveryCodes![9] })).toBe(true);
    expect((await readRecoveryCodeStatus(person, site.id))!.used.map((entry) => entry.position)).toEqual([10]);
  });
});
