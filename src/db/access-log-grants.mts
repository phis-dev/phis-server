import type { PoolClient } from "pg";

import { createPhisAddonGrantStore, type PhisAddonGrantRecord } from "./addon-grant-rows.mts";

type DbQueryable = Pick<PoolClient, "query">;

/**
 * The Site's admin letting an Add-on read the access records (`access-log:v1`, SERVER_ADDONS.md): one row per
 * Site and Add-on, the optional fields as bits (`PhisAccessFieldBit`; 0 grants the classes only). The row is
 * the grant and deleting it withdraws it. What counts is the grant's intersection with the manifest's
 * `accessLog.fields`, read by the caller. Free of `server-only`: the operator grants from the command line.
 */

export type PhisAddonAccessLogGrant = PhisAddonGrantRecord;

const grants = createPhisAddonGrantStore("phis.addon_access_log_grants");

export const grantPhisAddonAccessLog = grants.grant;
export const revokePhisAddonAccessLog = grants.revoke;
export const listPhisAddonAccessLogGrants = grants.list;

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
