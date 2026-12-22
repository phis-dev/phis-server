import type { PoolClient } from "pg";

import { createPhisAddonGrantStore, type PhisAddonGrantRecord } from "./addon-grant-rows.mts";

type DbQueryable = Pick<PoolClient, "query">;

/**
 * The Site's admin letting an Add-on read people with nobody acting (`users:v1` background access,
 * SERVER_ADDONS.md): one row per Site and Add-on, the fields as bits (`PHIS_USER_FIELD_BITS`). The row is
 * the grant and deleting it withdraws it. What counts is the grant's intersection with the manifest's
 * `users.background`, read by the caller: a manifest asking for more keeps the old grant until the admin
 * grants again. Free of `server-only`: the operator grants from the command line.
 */

export type PhisAddonUsersGrant = PhisAddonGrantRecord;

const grants = createPhisAddonGrantStore("phis.addon_users_grants");

export const grantPhisAddonUsersBackground = grants.grant;
export const revokePhisAddonUsersBackground = grants.revoke;
export const listPhisAddonUsersGrants = grants.list;

/** The fields granted to the Add-on on the Site, as bits; 0 without a grant. */
export async function readPhisAddonUsersGrant(db: DbQueryable, input: { siteId: number; addonId: string }): Promise<number> {
  const { rows } = await db.query<{ fields: number }>(
    `SELECT fields FROM phis.addon_users_grants WHERE site_id = $1 AND addon_id = $2`,
    [input.siteId, input.addonId],
  );
  return rows[0]?.fields ?? 0;
}

/** How many addresses are shared with each Add-on on the Site (`users:v1` `shareAddress`), by Add-on id. */
export async function countPhisAddonAddressShares(db: DbQueryable, siteId: number): Promise<Map<string, number>> {
  const { rows } = await db.query<{ addon_id: string; shares: string }>(
    `SELECT addon_id, COUNT(*) AS shares FROM phis.addon_address_shares WHERE site_id = $1 GROUP BY addon_id`,
    [siteId],
  );
  return new Map(rows.map((row) => [row.addon_id, Number(row.shares)]));
}
