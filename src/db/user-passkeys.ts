import "server-only";

import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";

import { getSiteAuthLimits } from "@/db/site-auth";
import { getPool, withTransaction } from "@/lib/db";
import { toPhiIsoString } from "@/lib/helpers/timestamp";
import { PHI_PASSKEY_FLAGS } from "@/lib/site-auth/contracts";
import { PHI_AUTH_FACTOR_TYPES, replaceRecoveryCodes } from "@/db/user-auth-factors";

/**
 * Passkeys are `user_auth_factors` rows of type 1. `factor_key` is the raw credential id (unique across
 * every user), and `factor_data` holds what an assertion is checked against -- the shape the table's
 * `user_auth_factors_passkey_data_check` insists on:
 *
 * - `rpId`: the host the credential was registered for;
 * - `publicKey`: the COSE public key, base64url;
 * - `userHandle`: the WebAuthn user handle, base64url -- random, one per person and Site;
 * - `signCount`: the authenticator's signature counter as last seen;
 * - `transports`: what the browser reported at registration, handed back as a hint;
 * - `flags`: `PHI_PASSKEY_FLAGS.backupEligible | backedUp`;
 * - `aaguid`: the authenticator model, as reported (all zeroes for most synced passkeys).
 *
 * A passkey is confirmed the moment it is stored: registration is its own proof.
 */
export type StoredPasskey = {
  id: string;
  userId: number;
  siteId: number;
  label: string;
  credentialId: string;
  rpId: string;
  publicKey: Uint8Array<ArrayBuffer>;
  userHandle: string;
  signCount: number;
  transports: string[];
  flags: number;
  aaguid: string | null;
  createdAt: string | null;
  lastUsedAt: string | null;
};

type PasskeyRow = {
  id: string;
  user_id: number;
  site_id: number;
  label: string | null;
  factor_key: Buffer;
  factor_data: Record<string, unknown>;
  created_at: string | Date;
  last_used_at: string | Date | null;
};

const PASSKEY_COLUMNS = `id, user_id, site_id, label, factor_key, factor_data, created_at, last_used_at`;

const STORED_FLAG_MASK = PHI_PASSKEY_FLAGS.backupEligible | PHI_PASSKEY_FLAGS.backedUp;

function readPasskeyRow(row: PasskeyRow): StoredPasskey {
  const data = row.factor_data;
  if (
    typeof data.rpId !== "string" ||
    typeof data.publicKey !== "string" ||
    typeof data.userHandle !== "string" ||
    typeof data.signCount !== "number" ||
    !Number.isSafeInteger(data.signCount) ||
    !Array.isArray(data.transports) ||
    data.transports.some((entry) => typeof entry !== "string") ||
    typeof data.flags !== "number" ||
    (data.aaguid !== undefined && typeof data.aaguid !== "string")
  ) {
    throw new Error("AUTH_PASSKEY_DATA_INVALID");
  }
  return {
    id: row.id,
    userId: row.user_id,
    siteId: row.site_id,
    label: row.label ?? "Passkey",
    credentialId: row.factor_key.toString("base64url"),
    rpId: data.rpId,
    publicKey: new Uint8Array(Buffer.from(data.publicKey, "base64url")),
    userHandle: data.userHandle,
    signCount: data.signCount,
    transports: data.transports as string[],
    flags: data.flags & STORED_FLAG_MASK,
    aaguid: typeof data.aaguid === "string" ? data.aaguid : null,
    createdAt: toPhiIsoString(row.created_at),
    lastUsedAt: toPhiIsoString(row.last_used_at),
  };
}

export async function listUserPasskeys(userId: number, siteId: number, db?: Pick<PoolClient, "query">) {
  const { rows } = await (db ?? getPool()).query<PasskeyRow>(
    `SELECT ${PASSKEY_COLUMNS}
     FROM phis.user_auth_factors
     WHERE user_id = $1 AND site_id = $2 AND factor_type = $3
     ORDER BY created_at, id`,
    [userId, siteId, PHI_AUTH_FACTOR_TYPES.passkey],
  );
  return rows.map(readPasskeyRow);
}

/** The passkey a credential id names on this Site, whoever it belongs to; `null` for none. */
export async function findSitePasskeyByCredentialId(siteId: number, credentialId: Buffer) {
  const { rows } = await getPool().query<PasskeyRow>(
    `SELECT ${PASSKEY_COLUMNS}
     FROM phis.user_auth_factors
     WHERE site_id = $1 AND factor_type = $2 AND factor_key = $3`,
    [siteId, PHI_AUTH_FACTOR_TYPES.passkey, credentialId],
  );
  return rows[0] ? readPasskeyRow(rows[0]) : null;
}

/**
 * Stores a verified registration. `null` when the credential id is already stored -- for this person
 * or anybody else -- which an authenticator only produces when it is asked to register the same
 * credential twice.
 *
 * A person's first passkey on the Site also brings recovery codes where they have none left to use,
 * as a confirmed TOTP does: a passkey can be lost, and under a required second factor a recovery code
 * is what answers the challenge then. `recoveryCodes` holds them, to be shown once, and is `null`
 * where the Site has recovery codes off and
 * otherwise. Both writes are one transaction, so a registration never stands without its codes.
 */
export async function createUserPasskey(input: {
  userId: number;
  siteId: number;
  label: string;
  credentialId: Buffer;
  rpId: string;
  publicKey: Uint8Array<ArrayBuffer>;
  userHandle: string;
  signCount: number;
  transports: readonly string[];
  flags: number;
  aaguid: string | null;
}) {
  const { recoveryCodes: issuesCodes } = await getSiteAuthLimits(input.siteId);
  return withTransaction(async (client) => {
    const { rows } = await client.query<PasskeyRow>(
      `INSERT INTO phis.user_auth_factors (
         id, user_id, site_id, factor_type, factor_key, factor_data, label, confirmed_at, last_used_at
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, NOW(), NOW())
       ON CONFLICT DO NOTHING
       RETURNING ${PASSKEY_COLUMNS}`,
      [
        randomUUID(),
        input.userId,
        input.siteId,
        PHI_AUTH_FACTOR_TYPES.passkey,
        input.credentialId,
        JSON.stringify({
          rpId: input.rpId,
          publicKey: Buffer.from(input.publicKey).toString("base64url"),
          userHandle: input.userHandle,
          signCount: input.signCount,
          transports: [...input.transports],
          flags: input.flags & STORED_FLAG_MASK,
          ...(input.aaguid ? { aaguid: input.aaguid } : {}),
        }),
        input.label,
      ],
    );
    if (!rows[0]) {
      return null;
    }
    const passkey = readPasskeyRow(rows[0]);
    // The person's membership row is locked first, so two first registrations racing each other issue
    // one set of codes between them, not two sets of which the second silently replaces the first.
    await client.query(
      `SELECT 1 FROM phis.user_site_memberships WHERE user_id = $1 AND site_id = $2 FOR UPDATE`,
      [input.userId, input.siteId],
    );
    const { rows: counts } = await client.query<{ passkeys: number; recovery_codes: number }>(
      `SELECT COUNT(*) FILTER (WHERE factor_type = $3)::int AS passkeys,
              COUNT(*) FILTER (WHERE factor_type = $4 AND consumed_at IS NULL)::int AS recovery_codes
       FROM phis.user_auth_factors
       WHERE user_id = $1 AND site_id = $2`,
      [input.userId, input.siteId, PHI_AUTH_FACTOR_TYPES.passkey, PHI_AUTH_FACTOR_TYPES.recoveryCode],
    );
    const firstWithoutCodes = counts[0]?.passkeys === 1 && counts[0]?.recovery_codes === 0;
    const recoveryCodes = firstWithoutCodes && issuesCodes
      ? await replaceRecoveryCodes(client, input.userId, input.siteId)
      : null;
    return { passkey, recoveryCodes };
  });
}

/**
 * Records an accepted assertion: the counter it reported, whether the credential is backed up now, and
 * the time. Conditional on the counter still being the one the assertion was checked against, so two
 * assertions racing past the same stored value cannot both count; `false` for the one that lost.
 */
export async function recordPasskeyAssertion(input: {
  factorId: string;
  previousSignCount: number;
  signCount: number;
  flags: number;
}) {
  const { rowCount } = await getPool().query(
    `UPDATE phis.user_auth_factors
        SET last_used_at = NOW(),
            updated_at = NOW(),
            factor_data = factor_data || jsonb_build_object('signCount', $3::bigint, 'flags', $4::int)
      WHERE id = $1
        AND factor_type = $5
        AND (factor_data->>'signCount')::bigint = $2::bigint`,
    [
      input.factorId,
      input.previousSignCount,
      input.signCount,
      input.flags & STORED_FLAG_MASK,
      PHI_AUTH_FACTOR_TYPES.passkey,
    ],
  );
  return (rowCount ?? 0) > 0;
}

export async function renameUserPasskey(input: {
  factorId: string;
  userId: number;
  siteId: number;
  label: string;
}) {
  const { rows } = await getPool().query<PasskeyRow>(
    `UPDATE phis.user_auth_factors
        SET label = $4, updated_at = NOW()
      WHERE id = $1 AND user_id = $2 AND site_id = $3 AND factor_type = $5
      RETURNING ${PASSKEY_COLUMNS}`,
    [input.factorId, input.userId, input.siteId, input.label, PHI_AUTH_FACTOR_TYPES.passkey],
  );
  return rows[0] ? readPasskeyRow(rows[0]) : null;
}
