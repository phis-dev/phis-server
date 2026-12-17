import type { PoolClient } from "pg";

type DbQueryable = Pick<PoolClient, "query">;

/**
 * The Site's admin letting an Add-on read the access records (`access-log:v1`, SERVER_ADDONS.md): one row per
 * Site and Add-on, the optional fields as bits (`PhisAccessFieldBit`; 0 grants the classes only). The row is
 * the grant and deleting it withdraws it. What counts is the grant's intersection with the manifest's
 * `accessLog.fields`, read by the caller. Free of `server-only`: the operator grants from the command line.
 */

export type PhisAddonAccessLogGrant = {
  addonId: string;
  fields: number;
  grantedByUserId: number | null;
  grantedAt: string;
};

/** The grant of the Add-on on the Site, or null where it holds none. */
export async function readPhisAddonAccessLogGrant(
  db: DbQueryable,
  input: { siteId: number; addonId: string },
): Promise<PhisAddonAccessLogGrant | null> {
  const { rows } = await db.query<{ fields: number; granted_by_user_id: number | null; granted_at: Date }>(
    `SELECT fields, granted_by_user_id, granted_at FROM phis.addon_access_log_grants WHERE site_id = $1 AND addon_id = $2`,
    [input.siteId, input.addonId],
  );
  const row = rows[0];
  return row
    ? { addonId: input.addonId, fields: row.fields, grantedByUserId: row.granted_by_user_id, grantedAt: row.granted_at.toISOString() }
    : null;
}

/**
 * Grants the fields named (bits, the whole grant: what is not named is no longer granted). True when the grant
 * was new or changed. The caller checks that the Add-on asks for them.
 */
export async function grantPhisAddonAccessLog(db: DbQueryable, input: {
  siteId: number;
  addonId: string;
  fields: number;
  grantedByUserId: number | null;
}): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO phis.addon_access_log_grants (site_id, addon_id, fields, granted_by_user_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (site_id, addon_id) DO UPDATE
     SET fields = EXCLUDED.fields,
         granted_by_user_id = EXCLUDED.granted_by_user_id,
         granted_at = NOW()
     WHERE phis.addon_access_log_grants.fields <> EXCLUDED.fields`,
    [input.siteId, input.addonId, input.fields, input.grantedByUserId],
  );
  return (rowCount ?? 0) > 0;
}

/** Withdraws the grant; true when there was one. */
export async function revokePhisAddonAccessLog(db: DbQueryable, input: { siteId: number; addonId: string }): Promise<boolean> {
  const { rowCount } = await db.query(
    `DELETE FROM phis.addon_access_log_grants WHERE site_id = $1 AND addon_id = $2`,
    [input.siteId, input.addonId],
  );
  return (rowCount ?? 0) > 0;
}

/** Every grant of the Site, by Add-on. */
export async function listPhisAddonAccessLogGrants(db: DbQueryable, siteId: number): Promise<PhisAddonAccessLogGrant[]> {
  const { rows } = await db.query<{ addon_id: string; fields: number; granted_by_user_id: number | null; granted_at: Date }>(
    `SELECT addon_id, fields, granted_by_user_id, granted_at
     FROM phis.addon_access_log_grants
     WHERE site_id = $1
     ORDER BY addon_id`,
    [siteId],
  );
  return rows.map((row) => ({
    addonId: row.addon_id,
    fields: row.fields,
    grantedByUserId: row.granted_by_user_id,
    grantedAt: row.granted_at.toISOString(),
  }));
}
