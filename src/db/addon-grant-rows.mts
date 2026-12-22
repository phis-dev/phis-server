import type { PoolClient } from "pg";
import { isPhiPgError } from "../lib/helpers/pg-error.ts";

type DbQueryable = Pick<PoolClient, "query">;

/**
 * The rows both kinds of Add-on grant keep (`users-grants.mts`, `access-log-grants.mts`): one per Site and
 * Add-on with the fields as bits and who gave it. Free of `server-only`: the operator grants from the
 * command line.
 */

export type PhisAddonGrantRecord = {
  addonId: string;
  fields: number;
  grantedByUserId: number | null;
  grantedAt: string;
};

export function createPhisAddonGrantStore(table: "phis.addon_users_grants" | "phis.addon_access_log_grants") {
  return {
    /**
     * Grants the fields named (bits, the whole grant: what is not named is no longer granted). True when the
     * grant was new or changed. The caller checks that the Add-on asks for them.
     */
    async grant(db: DbQueryable, input: {
      siteId: number;
      addonId: string;
      fields: number;
      grantedByUserId: number | null;
    }): Promise<boolean> {
      const { rowCount } = await db.query(
        `INSERT INTO ${table} (site_id, addon_id, fields, granted_by_user_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (site_id, addon_id) DO UPDATE
         SET fields = EXCLUDED.fields,
             granted_by_user_id = EXCLUDED.granted_by_user_id,
             granted_at = NOW()
         WHERE ${table}.fields <> EXCLUDED.fields`,
        [input.siteId, input.addonId, input.fields, input.grantedByUserId],
      );
      return (rowCount ?? 0) > 0;
    },

    /** Withdraws the grant; true when there was one. */
    async revoke(db: DbQueryable, input: { siteId: number; addonId: string }): Promise<boolean> {
      const { rowCount } = await db.query(
        `DELETE FROM ${table} WHERE site_id = $1 AND addon_id = $2`,
        [input.siteId, input.addonId],
      );
      return (rowCount ?? 0) > 0;
    },

    /** Every grant of the Site, by Add-on. */
    async list(db: DbQueryable, siteId: number): Promise<PhisAddonGrantRecord[]> {
      const { rows } = await db.query<{ addon_id: string; fields: number; granted_by_user_id: number | null; granted_at: Date }>(
        `SELECT addon_id, fields, granted_by_user_id, granted_at
         FROM ${table}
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
    },
  };
}

/** A foreign key refusing the grant: the Add-on is installed and not yet in the registry. */
export function isPhisAddonNotInRegistry(error: unknown) {
  return isPhiPgError(error, "23503");
}
