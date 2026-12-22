import type { Pool } from "pg";

import { discardPhiMediaAssets, type PhiDiscardedMediaObject } from "./media-discard-assets.mts";
import { withPoolTransaction } from "../lib/db-transaction.ts";
import { quotePhiIdentifier } from "../lib/addons/schema-ddl.ts";
import { derivePhisAddonSchemaName } from "../lib/addons/schema-name.ts";
import { PhisMediaSpaceKind } from "../lib/constants/media-space-kinds.ts";

/**
 * Collecting the files of an Add-on that nothing points at any more.
 *
 * The orphan has changed shape, and become much easier to find. While an Add-on's assets were objects
 * under a prefix of their own, finding the unreferenced ones meant listing a bucket and subtracting --
 * an unbounded operation, and one that could only ever look at objects Core had put there itself.
 *
 * Now a file is a Media Asset in the Add-on's own Space, and the Add-on's table holds a link to it. So
 * the question is a join: which Assets in that Space does no link name. No listing, no prefix, no
 * bucket. Removing them is Media's ordinary deletion, which takes the object and the Space's figures
 * along.
 *
 * They arise because the cascade only runs one way. Removing an Add-on's parent row takes its link rows
 * with it -- that is the foreign key doing its job -- but a Media Asset is not the Add-on's to cascade,
 * and nothing in SQL was going to reach into a store anyway. So the file outlives the link by design,
 * and this is where it is caught up with.
 */

/**
 * The tables Core added beside the ones that declare assets.
 *
 * Read from the catalog rather than from the manifest, and not by name: a declared table may
 * legitimately be called `foo_assets` where `foo` declares nothing. What marks a derived one is that it
 * holds `media_asset_id` and `slot` together, which no descriptor can produce -- the columns are Core's.
 */
export async function readPhisAddonAssetTables(pool: Pool, addonId: string) {
  const schemaName = derivePhisAddonSchemaName(addonId);
  const { rows } = await pool.query<{ table_name: string }>(
    `SELECT table_name
       FROM information_schema.columns
      WHERE table_schema = $1 AND column_name IN ('media_asset_id', 'slot')
      GROUP BY table_name
     HAVING COUNT(DISTINCT column_name) = 2
      ORDER BY table_name`,
    [schemaName],
  );
  return { schemaName, tables: rows.map((row) => row.table_name) };
}

export type PhisAddonSweepResult = {
  siteKey: string;
  /** Media Assets in the Add-on's Space that no link row names. */
  orphaned: number;
  /** Reservations that ran out before they were redeemed. */
  expired: number;
  bytesReleased: number;
  /**
   * The objects those rows named, each written down in `media_discarded_objects` in the same transaction.
   *
   * Not removed here: this module talks to the database and the store is somewhere else entirely. A note
   * stays until whoever can reach the store has removed the object.
   */
  objects: PhiDiscardedMediaObject[];
};

/**
 * Everything the Add-on's Space holds that nothing refers to, on one Site.
 *
 * Expired reservations are swept here too, and by the same statement Media uses for its own: a session
 * past its expiry is dead whoever was holding it, so any instance may remove it. What that leaves is the
 * staged object, which becomes an orphan in the first sense and is collected by the same pass.
 */
export async function sweepPhisAddonAssets(
  pool: Pool,
  input: {
    addonId: string;
    siteId: number;
    siteKey: string;
  },
): Promise<PhisAddonSweepResult> {
  const { addonId, siteId, siteKey } = input;
  const result: PhisAddonSweepResult = {
    siteKey, orphaned: 0, expired: 0, bytesReleased: 0, objects: [],
  };

  const { rows: spaces } = await pool.query<{ id: number }>(
    `SELECT id FROM phis.media_spaces WHERE site_id = $1 AND kind = $3 AND addon_id = $2`,
    [siteId, addonId, PhisMediaSpaceKind.Addon],
  );
  const spaceId = spaces[0]?.id;
  if (spaceId == null) {
    return result;
  }

  const { schemaName, tables } = await readPhisAddonAssetTables(pool, addonId);
  const linked = tables
    .map((table) => (
      `SELECT media_asset_id FROM ${quotePhiIdentifier(schemaName)}.${quotePhiIdentifier(table)}`
    ))
    .join(" UNION ALL ");

  await withPoolTransaction(pool, async (client) => {
    /*
     * Reservations first, and their staged objects with them.
     *
     * An expired session is dead whoever was holding it, so any instance may remove one -- there is no
     * in-flight transfer a lapsed expiry could belong to. Removing it gives its reservation back in the
     * same statement, the way Media's own release does.
     */
    const { rows: expired } = await client.query<{ storage_profile_id: number; staging_storage_key: string }>(
      `WITH gone AS (
         DELETE FROM phis.media_upload_sessions
          WHERE space_id = $1 AND expires_at < NOW()
          RETURNING size_bytes, storage_profile_id, staging_storage_key
       ), freed AS (
         SELECT COALESCE(SUM(size_bytes), 0)::bigint AS bytes FROM gone
       ), released AS (
         UPDATE phis.media_spaces s
            SET reserved_bytes = GREATEST(0, s.reserved_bytes - f.bytes), updated_at = NOW()
           FROM freed f WHERE s.id = $1
         RETURNING s.id
       )
       SELECT storage_profile_id, staging_storage_key FROM gone`,
      [spaceId],
    );
    result.expired = expired.length;
    if (expired.length > 0) {
      // A key an Asset still names is that Asset's file, not a leftover.
      const { rows: noted } = await client.query<{ id: string; storage_profile_id: number; storage_key: string }>(
        `INSERT INTO phis.media_discarded_objects (site_id, storage_profile_id, storage_key)
         SELECT DISTINCT $1::smallint, t.profile, t.key FROM UNNEST($2::int[], $3::text[]) AS t(profile, key)
          WHERE NOT EXISTS (
            SELECT 1 FROM phis.media_assets kept
             WHERE kept.storage_profile_id = t.profile AND kept.storage_key = t.key
          )
         ON CONFLICT (storage_profile_id, storage_key) DO UPDATE SET discarded_at = NOW()
         RETURNING id, storage_profile_id, storage_key`,
        [
          siteId,
          expired.map((row) => row.storage_profile_id),
          expired.map((row) => row.staging_storage_key),
        ],
      );
      result.objects.push(...noted.map((row) => ({
        id: String(row.id), storageProfileId: row.storage_profile_id, storageKey: row.storage_key,
      })));
    }

    /*
     * No catalog, no judgement. An orphan is an Asset no link row names, and that is only decidable
     * against the link tables; where the schema holds none -- not applied yet, or a version that
     * declares no slots -- the pass has nothing to compare against. It used to drop the filter in that
     * case and delete every Asset in the Space: a sweep run between `addon upgrade` and `addon migrate`
     * would have emptied a store whose files were all still referenced.
     */
    if (tables.length === 0) {
      return;
    }
    const { rows: orphans } = await client.query<{ id: number; bytes: string | null }>(
      `SELECT a.id, a.bytes FROM phis.media_assets a
        WHERE a.site_id = $1 AND a.space_id = $2
          AND a.id NOT IN (${linked})
          -- A file a message carries is not an orphan: the attachment's foreign key would refuse this
          -- delete, and the whole pass with it. It goes once no message names it any more.
          AND NOT EXISTS (SELECT 1 FROM phis.thread_message_assets t WHERE t.asset_id = a.id)
          FOR UPDATE OF a`,
      [siteId, spaceId],
    );
    // Media's ordinary deletion: renditions and font cuts too, the Space's figure, and a note per object.
    const discarded = await discardPhiMediaAssets(client, { siteId, assetIds: orphans.map((row) => row.id) });
    result.orphaned = discarded.assetIds.length;
    result.bytesReleased = orphans.reduce((total, row) => total + Number(row.bytes ?? 0), 0);
    result.objects.push(...discarded.objects);
  });
  return result;
}

/** The Profile a swept object lies under, for a caller that removes it itself. */
export async function readPhisSweptStorageProfile(pool: Pool, siteId: number, profileId: number) {
  const { rows } = await pool.query<{
    provider_id: string; config: Record<string, unknown> | null; secret_reference: string | null;
  }>(
    `SELECT provider_id, config, secret_reference
       FROM phis.media_storage_profiles WHERE site_id = $1 AND id = $2`,
    [siteId, profileId],
  );
  const row = rows[0];
  return row
    ? { providerId: row.provider_id, config: row.config ?? {}, secretReference: row.secret_reference }
    : null;
}

/** Clears the notes of swept objects the store no longer has. */
export async function forgetPhisSweptObjects(pool: Pool, ids: readonly string[]) {
  if (ids.length === 0) return;
  await pool.query(`DELETE FROM phis.media_discarded_objects WHERE id = ANY($1::bigint[])`, [ids]);
}
