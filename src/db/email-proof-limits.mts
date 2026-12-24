import type { Pool, PoolClient } from "pg";

/*
 * `phis.site_email_proof_limits`: how many confirmation code mails of `email-proof:v1` a Site sends in 24
 * hours, and how many it sent (failed ones not among them; `flags & 1`, `db/email-proofs.ts`). The operator's (`phis site set --email-proofs-per-day`); no route sets it.
 */

/** What a Site without a row of its own sends at most in 24 hours. */
export const PHI_EMAIL_PROOFS_PER_DAY_DEFAULT = 500;
export const PHI_EMAIL_PROOFS_PER_DAY_MAX = 100_000;

type Queryable = Pick<Pool | PoolClient, "query">;

export async function readPhisSiteEmailProofLimitWithDb(db: Queryable, siteId: number): Promise<number> {
  const { rows } = await db.query<{ mails_per_day: number }>(
    "SELECT mails_per_day FROM phis.site_email_proof_limits WHERE site_id = $1",
    [siteId],
  );
  return rows[0]?.mails_per_day ?? PHI_EMAIL_PROOFS_PER_DAY_DEFAULT;
}

/** `null` takes the Site back to the default. */
export async function setPhisSiteEmailProofLimitWithDb(db: Queryable, siteId: number, mailsPerDay: number | null) {
  if (mailsPerDay === null) {
    await db.query("DELETE FROM phis.site_email_proof_limits WHERE site_id = $1", [siteId]);
    return;
  }
  await db.query(
    `INSERT INTO phis.site_email_proof_limits (site_id, mails_per_day) VALUES ($1, $2)
     ON CONFLICT (site_id) DO UPDATE SET mails_per_day = EXCLUDED.mails_per_day, updated_at = NOW()`,
    [siteId, mailsPerDay],
  );
}

export type PhisSiteEmailProofFigures = { emailProofsPerDay: number; emailProofs24h: number };

/** The limit and the mails of the last 24 hours, by Site; `siteId` null reads every Site in one query. */
export async function readPhisSiteEmailProofFiguresWithDb(
  db: Queryable,
  siteId: number | null = null,
): Promise<Map<number, PhisSiteEmailProofFigures>> {
  const { rows } = await db.query<{ id: number; mails_per_day: number | null; sent: number }>(
    `SELECT s.id, l.mails_per_day, COALESCE(p.sent, 0)::int AS sent
       FROM phis.sites s
       LEFT JOIN phis.site_email_proof_limits l ON l.site_id = s.id
       LEFT JOIN (SELECT site_id, COUNT(*)::int AS sent FROM phis.email_proofs
                   WHERE created_at > NOW() - interval '24 hours' AND (flags & 1) = 0 GROUP BY site_id) p ON p.site_id = s.id
      WHERE $1::int IS NULL OR s.id = $1::int`,
    [siteId],
  );
  return new Map(rows.map((row) => [row.id, {
    emailProofsPerDay: row.mails_per_day ?? PHI_EMAIL_PROOFS_PER_DAY_DEFAULT,
    emailProofs24h: row.sent,
  }]));
}

/** The Sites that sent a code mail in the last 24 hours, with their limit, for `email-proofs-limit-near`. */
export async function readPhisSiteEmailProofUseWithDb(db: Queryable) {
  const { rows } = await db.query<{ site_id: number; sent: number; mails_per_day: number | null }>(
    `SELECT p.site_id, COUNT(*)::int AS sent, l.mails_per_day
       FROM phis.email_proofs p
       LEFT JOIN phis.site_email_proof_limits l ON l.site_id = p.site_id
      WHERE p.created_at > NOW() - interval '24 hours' AND (p.flags & 1) = 0
      GROUP BY p.site_id, l.mails_per_day`,
  );
  return rows.map((row) => ({ siteId: row.site_id, sent: row.sent, limit: row.mails_per_day ?? PHI_EMAIL_PROOFS_PER_DAY_DEFAULT }));
}
