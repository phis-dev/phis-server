import "server-only";

import type { PoolClient } from "pg";

import { PHI_AUTH_FACTOR_TYPES } from "@/db/user-auth-factors";
import { parseSiteAuthConfigurationRow } from "@/db/site-auth-config.mts";
import { PhiUserAccountFlag } from "@/lib/constants/user-account-flags";
import { USER_SITE_FLAG_DISABLED } from "@/lib/user-site-flags";

type DbQueryable = Pick<PoolClient, "query">;

/**
 * Taken by whoever takes a way to sign in away from an account (a linked provider, an own factor), before
 * it looks at what is left, so two removals at once cannot both pass. `NO KEY`: rows that only point at the
 * account, a new session among them, are not held up.
 */
export async function lockPhiAccountForSignInRemoval(client: DbQueryable, userId: number) {
  await client.query(`SELECT 1 FROM phis.user_accounts WHERE id = $1 FOR NO KEY UPDATE`, [userId]);
}

/** Every Site the account has an enabled membership of, with its sign-in configuration, in one read. */
export async function listPhiAccountSignInSitesWithDb(db: DbQueryable, userId: number) {
  const { rows } = await db.query<{
    site_id: number;
    public_base_url: string;
    config_version: number | null;
    policy_revision: number | null;
    config: unknown;
  }>(
    `SELECT site.id AS site_id, site.public_base_url, auth.config_version, auth.policy_revision, auth.config
     FROM phis.user_site_memberships AS membership
     JOIN phis.sites AS site ON site.id = membership.site_id
     LEFT JOIN phis.site_auth_config AS auth ON auth.site_id = site.id
     WHERE membership.user_id = $1 AND (membership.user_site_flags & $2::int) = 0`,
    [userId, USER_SITE_FLAG_DISABLED],
  );
  return rows.map((row) => ({
    siteId: row.site_id,
    publicBaseUrl: row.public_base_url,
    // A Site without a configuration offers no way in.
    config: row.config_version === null
      ? null
      : parseSiteAuthConfigurationRow({
        site_id: row.site_id,
        config_version: row.config_version,
        policy_revision: row.policy_revision!,
        config: row.config,
      }),
  }));
}

/**
 * Whether the account has a password it set itself: one that is stored and that nobody has to change. An
 * account a Team invitation or an Admin made carries a random one with `MustChangePassword`.
 */
export async function hasPhiOwnPasswordWithDb(db: DbQueryable, userId: number) {
  const { rows } = await db.query<{ found: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM phis.user_password_credentials AS credential
       JOIN phis.user_accounts AS account ON account.id = credential.user_id
       WHERE credential.user_id = $1 AND (account.flags & $2::int) = 0
     ) AS found`,
    [userId, PhiUserAccountFlag.MustChangePassword],
  );
  return rows[0]?.found === true;
}

/** The account's passkeys on every Site, as the host each was registered for. */
export async function listPhiAccountPasskeyHostsWithDb(db: DbQueryable, userId: number) {
  const { rows } = await db.query<{ site_id: number; rp_id: string | null }>(
    `SELECT site_id, factor_data->>'rpId' AS rp_id
     FROM phis.user_auth_factors
     WHERE user_id = $1 AND factor_type = $2 AND confirmed_at IS NOT NULL`,
    [userId, PHI_AUTH_FACTOR_TYPES.passkey],
  );
  return rows.map((row) => ({ siteId: row.site_id, rpId: row.rp_id }));
}

export async function deletePhiAccountIdentityWithDb(db: DbQueryable, input: { userId: number; identityId: number }) {
  await db.query(`DELETE FROM phis.user_auth_identities WHERE id = $1 AND user_id = $2`, [input.identityId, input.userId]);
}

/**
 * Ends the account's sessions, on every Site, that signed in with this method; `keepSessionId` stays.
 * Answers how many it revoked.
 */
export async function revokePhiSessionsOfAuthMethodWithDb(
  db: DbQueryable,
  input: { userId: number; methodKey: string; keepSessionId: string | null },
) {
  const { rowCount } = await db.query(
    `UPDATE phis.user_sessions
     SET revoked_at = NOW()
     WHERE user_id = $1
       AND $2::varchar = ANY(auth_method_keys)
       AND ($3::uuid IS NULL OR id <> $3::uuid)
       AND revoked_at IS NULL
       AND expires_at > NOW()`,
    [input.userId, input.methodKey, input.keepSessionId],
  );
  return rowCount ?? 0;
}
