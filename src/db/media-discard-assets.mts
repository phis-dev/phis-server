import type { PoolClient } from "pg";

/*
 * Apart from `media-discard.ts` so that the CLI, which cannot load a `server-only` module, removes Assets
 * the same way the Server does. The Server imports these from there.
 */

export type PhiDiscardedMediaObject = {
  id: string;
  storageProfileId: number;
  storageKey: string;
};

export type PhiMediaDiscardResult = {
  /** The Assets that were still there, and are now gone. */
  assetIds: number[];
  /** What those Assets and their variants stood for in the store, each already written down. */
  objects: PhiDiscardedMediaObject[];
};

/**
 * Removes Assets, gives their bytes back to the Spaces that carried them, and records their objects.
 *
 * Runs on the caller's client rather than on a pool, because the whole point is to sit in the same
 * transaction as whatever removed the last reference. A note written afterwards is a note a crash can
 * skip, and the crash is the case it exists for.
 *
 * The variants go first. They cascade when the Asset goes, so reading them afterwards would find
 * nothing and their objects would be the ones left behind.
 */
export async function discardPhiMediaAssets(
  client: PoolClient,
  input: { siteId: number; assetIds: readonly number[] },
): Promise<PhiMediaDiscardResult> {
  const assetIds = [...new Set(input.assetIds)];
  if (assetIds.length === 0) {
    return { assetIds: [], objects: [] };
  }

  const { rows: variants } = await client.query<{ storage_profile_id: number; storage_key: string }>(
    `DELETE FROM phis.image_asset_variants
      WHERE asset_id = ANY($1::int[])
     RETURNING storage_profile_id, storage_key`,
    [assetIds],
  );

  // Cuts of a typeface are objects of their own, and go the way the renditions of a picture go.
  const { rows: fontSubsets } = await client.query<{ storage_profile_id: number; storage_key: string }>(
    `DELETE FROM phis.font_asset_subsets
      WHERE asset_id = ANY($1::int[])
     RETURNING storage_profile_id, storage_key`,
    [assetIds],
  );

  const { rows: assets } = await client.query<{
    id: number; space_id: number; bytes: string | number | null;
    storage_profile_id: number; storage_key: string;
  }>(
    `DELETE FROM phis.media_assets
      WHERE site_id = $1 AND id = ANY($2::int[])
     RETURNING id, space_id, bytes, storage_profile_id, storage_key`,
    [input.siteId, assetIds],
  );
  if (assets.length === 0) {
    return { assetIds: [], objects: [] };
  }

  const freed = new Map<number, number>();
  for (const asset of assets) {
    freed.set(asset.space_id, (freed.get(asset.space_id) ?? 0) + Number(asset.bytes ?? 0));
  }
  for (const [spaceId, bytes] of freed) {
    await client.query(
      `UPDATE phis.media_spaces
          SET used_bytes = GREATEST(0, used_bytes - $2), updated_at = NOW()
        WHERE id = $1`,
      [spaceId, bytes],
    );
  }

  const objects = [...assets, ...variants, ...fontSubsets];
  /*
   * `DO UPDATE` rather than `DO NOTHING`, so a key that is already on the list comes back as a row.
   *
   * The conflict is the retry: an earlier removal wrote the key down and could not carry it out. Saying
   * nothing there would drop it from this caller's answer and leave it to whoever reads the list next,
   * which is a longer wait for no reason.
   */
  const { rows: recorded } = await client.query<{
    id: string; storage_profile_id: number; storage_key: string;
  }>(
    `INSERT INTO phis.media_discarded_objects (site_id, storage_profile_id, storage_key)
     SELECT $1, profile, key FROM UNNEST($2::int[], $3::text[]) AS t(profile, key)
     ON CONFLICT (storage_profile_id, storage_key) DO UPDATE SET discarded_at = NOW()
     RETURNING id, storage_profile_id, storage_key`,
    [
      input.siteId,
      objects.map((object) => object.storage_profile_id),
      objects.map((object) => object.storage_key),
    ],
  );

  return {
    assetIds: assets.map((asset) => asset.id),
    objects: recorded.map((row) => ({
      id: String(row.id),
      storageProfileId: row.storage_profile_id,
      storageKey: row.storage_key,
    })),
  };
}
