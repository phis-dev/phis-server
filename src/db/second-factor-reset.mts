import type { Pool } from "pg";

/**
 * Takes a person's second factors away -- authenticator apps, passkeys and recovery codes, confirmed or
 * pending -- and ends their sessions, on one Site or with `siteId: null` on every Site. For somebody who lost
 * the device and the codes: they sign in again and enrol anew where the Site requires a factor. In one
 * statement, so no session outlives the factors it was checked against.
 *
 * Takes the pool: the Admin route and `phis user reset-second-factor` share it.
 */
export async function resetPhiSecondFactor(
  pool: Pick<Pool, "query">,
  input: { userId: number; siteId: number | null },
) {
  const { rows } = await pool.query<{ factors: number; sessions: number }>(
    `WITH removed AS (
       DELETE FROM phis.user_auth_factors
       WHERE user_id = $1 AND ($2::smallint IS NULL OR site_id = $2::smallint)
       RETURNING 1
     ), tokens AS (
       -- Issued for a factor that is gone now.
       UPDATE phis.user_site_tokens
       SET revoked_at = NOW()
       WHERE user_id = $1 AND ($2::smallint IS NULL OR site_id = $2::smallint) AND revoked_at IS NULL
     ), ended AS (
       UPDATE phis.user_sessions
       SET revoked_at = NOW()
       WHERE user_id = $1 AND ($2::smallint IS NULL OR site_id = $2::smallint)
         AND revoked_at IS NULL AND expires_at > NOW()
       RETURNING 1
     )
     SELECT (SELECT COUNT(*)::int FROM removed) AS factors, (SELECT COUNT(*)::int FROM ended) AS sessions`,
    [input.userId, input.siteId],
  );
  return { removedFactors: rows[0]?.factors ?? 0, endedSessions: rows[0]?.sessions ?? 0 };
}

/** Whether the account exists, on the Site where one is named. */
export async function hasPhiAccount(pool: Pick<Pool, "query">, input: { userId: number; siteId: number | null }) {
  const { rows } = await pool.query(
    input.siteId === null
      ? `SELECT 1 FROM phis.user_accounts WHERE id = $1`
      : `SELECT 1 FROM phis.user_site_memberships WHERE user_id = $1 AND site_id = $2`,
    input.siteId === null ? [input.userId] : [input.userId, input.siteId],
  );
  return rows.length > 0;
}
