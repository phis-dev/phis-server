import type { Pool } from "pg";

import { PhisCdnFileFlags } from "../lib/cdn-core.ts";
import { listOpenSiteCdnUploads, listSiteCdnFiles, type SiteCdnUploadRecord } from "./site-cdn.mts";

/*
 * What a Site's rows name in a storage outside the database, for removing a Site (`phis site del` and the
 * operator console): once the Site's cascade has run, nothing can name these objects again.
 */

export type PhisSiteStoredObject = { storageProfileId: number; storageKey: string };

export type PhisSiteStoredUpload = PhisSiteStoredObject & { providerUploadId: string | null };

export type PhisSiteStoredMedia = {
  assets: PhisSiteStoredObject[];
  variants: PhisSiteStoredObject[];
  fontSubsets: PhisSiteStoredObject[];
  /** Objects whose rows are gone already and which no store has removed yet. */
  pendingRemovals: PhisSiteStoredObject[];
  uploads: PhisSiteStoredUpload[];
};

async function readPhisSiteStoredMedia(pool: Pool, siteId: number): Promise<PhisSiteStoredMedia> {
  const read = async (sql: string) => {
    const { rows } = await pool.query<{ storage_profile_id: number; storage_key: string }>(sql, [siteId]);
    return rows.map((row) => ({ storageProfileId: row.storage_profile_id, storageKey: row.storage_key }));
  };
  const assets = await read(
    `SELECT storage_profile_id, storage_key FROM phis.media_assets WHERE site_id = $1 ORDER BY id`,
  );
  const variants = await read(
    `SELECT v.storage_profile_id, v.storage_key FROM phis.image_asset_variants v
       JOIN phis.media_assets a ON a.id = v.asset_id
      WHERE a.site_id = $1`,
  );
  const fontSubsets = await read(
    `SELECT f.storage_profile_id, f.storage_key FROM phis.font_asset_subsets f
       JOIN phis.media_assets a ON a.id = f.asset_id
      WHERE a.site_id = $1`,
  );
  const pendingRemovals = await read(
    `SELECT storage_profile_id, storage_key FROM phis.media_discarded_objects WHERE site_id = $1 ORDER BY id`,
  );
  // A key an Asset already names is counted as that Asset's file, not as an upload.
  const { rows } = await pool.query<{
    storage_profile_id: number; staging_storage_key: string; provider_upload_id: string | null;
  }>(
    `SELECT u.storage_profile_id, u.staging_storage_key, u.provider_upload_id
       FROM phis.media_upload_sessions u
      WHERE u.site_id = $1 AND NOT EXISTS (
        SELECT 1 FROM phis.media_assets a
         WHERE a.storage_profile_id = u.storage_profile_id AND a.storage_key = u.staging_storage_key
      )`,
    [siteId],
  );
  const uploads = rows.map((row) => ({
    storageProfileId: row.storage_profile_id,
    storageKey: row.staging_storage_key,
    providerUploadId: row.provider_upload_id,
  }));
  return { assets, variants, fontSubsets, pendingRemovals, uploads };
}

export type PhisSiteStoredObjects = {
  media: PhisSiteStoredMedia;
  cdnFileKeys: string[];
  cdnUploads: SiteCdnUploadRecord[];
  /** The Add-ons the Site has a `storage:v1` store for, with what Core has booked in each. */
  addonStores: { addonId: string; objects: number }[];
  /** Files of Core's billing store. They stay: a billing document is retained beyond its Site. */
  billingDocuments: number;
};

/** What has to be removed before the Site may be. */
export type PhisSiteStoredObjectCounts = {
  mediaFiles: number;
  imageVariants: number;
  fontSubsets: number;
  pendingRemovals: number;
  unfinishedUploads: number;
  cdnFiles: number;
  unfinishedCdnUploads: number;
  addonObjects: number;
};

/** What stays behind on purpose and holds nothing up. */
export type PhisSiteKeptObjectCounts = { billingDocuments: number };

const COUNT_LABELS: Record<keyof PhisSiteStoredObjectCounts, string> = {
  mediaFiles: "media files",
  imageVariants: "image variants",
  fontSubsets: "font subsets",
  pendingRemovals: "objects still waiting for removal",
  unfinishedUploads: "unfinished uploads",
  cdnFiles: "CDN files",
  unfinishedCdnUploads: "unfinished CDN uploads",
  addonObjects: "Add-on store objects",
};

export async function readPhisSiteStoredObjects(pool: Pool, siteId: number): Promise<PhisSiteStoredObjects> {
  const files = await listSiteCdnFiles(pool, siteId, { includeWithdrawn: true, all: true, copiesOnly: true });
  const stores = await pool.query<{ addon_id: string; storage_used_objects: number }>(
    `SELECT addon_id, storage_used_objects FROM phis.site_server_addons WHERE site_id = $1 ORDER BY addon_id`,
    [siteId],
  );
  const billing = await pool.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total FROM phis.billing_documents WHERE site_id = $1 AND storage_key IS NOT NULL`,
    [siteId],
  );
  return {
    media: await readPhisSiteStoredMedia(pool, siteId),
    // A deleted file keeps its row and key, and has no bytes left.
    cdnFileKeys: files.filter((file) => (file.flags & PhisCdnFileFlags.Deleted) === 0).map((file) => file.object_key),
    cdnUploads: await listOpenSiteCdnUploads(pool, siteId),
    addonStores: stores.rows.map((row) => ({ addonId: row.addon_id, objects: Number(row.storage_used_objects) })),
    billingDocuments: billing.rows[0]?.total ?? 0,
  };
}

export function countPhisSiteStoredObjects(objects: PhisSiteStoredObjects): PhisSiteStoredObjectCounts {
  return {
    mediaFiles: objects.media.assets.length,
    imageVariants: objects.media.variants.length,
    fontSubsets: objects.media.fontSubsets.length,
    pendingRemovals: objects.media.pendingRemovals.length,
    unfinishedUploads: objects.media.uploads.length,
    cdnFiles: objects.cdnFileKeys.length,
    unfinishedCdnUploads: objects.cdnUploads.length,
    addonObjects: objects.addonStores.reduce((total, store) => total + store.objects, 0),
  };
}

export function hasPhisSiteStoredObjects(counts: PhisSiteStoredObjectCounts) {
  return Object.values(counts).some((count) => count > 0);
}

export function formatPhisSiteStoredObjectCounts(counts: PhisSiteStoredObjectCounts) {
  return (Object.keys(COUNT_LABELS) as (keyof PhisSiteStoredObjectCounts)[])
    .filter((kind) => counts[kind] > 0)
    .map((kind) => `${counts[kind]}  ${COUNT_LABELS[kind]}`);
}

/** The line for what stays on purpose, or none. */
export function formatPhisSiteKeptObjects(kept: PhisSiteKeptObjectCounts) {
  return kept.billingDocuments > 0
    ? [`${kept.billingDocuments}  billing document files (kept on purpose, not removed)`]
    : [];
}
