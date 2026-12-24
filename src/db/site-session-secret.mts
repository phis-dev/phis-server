/* What the guard asks of a session cookie where it only has to know that the session is live. */

import type { Pool, PoolClient } from "pg";

/** The secret hash of the Site's session of this id that is neither revoked nor expired; else null. */
export async function findPhisLiveSessionSecretHashWithDb(
  db: Pick<Pool | PoolClient, "query">,
  input: { sessionId: string; siteKey: string },
): Promise<Buffer | null> {
  const { rows } = await db.query<{ session_secret_hash: Buffer }>(
    `SELECT session.session_secret_hash
     FROM phis.user_sessions AS session
     JOIN phis.sites AS site ON site.id = session.site_id
     WHERE session.id = $1 AND site.key = $2 AND session.revoked_at IS NULL AND session.expires_at > NOW()`,
    [input.sessionId, input.siteKey],
  );
  return rows[0]?.session_secret_hash ?? null;
}
