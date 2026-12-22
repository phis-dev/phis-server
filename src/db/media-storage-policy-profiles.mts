import type { Pool } from "pg";

import { PhiMediaStorageProfileFlags } from "../lib/constants/media.ts";
import type { PhiMediaStoragePolicyProfile } from "../lib/media-storage-policies-core.ts";

/**
 * Every Storage Profile with the Site that belongs to it, on the caller's pool: the Server reads it through
 * `media-storage-policies.ts`, `phis storage` with the connection it holds.
 *
 * What a storage is told about a Site -- which origins may write to it, which keys are staging -- is derived
 * rather than configured, and this is the read it is derived from: a Site states its origin in
 * `public_base_url`, and the Sites a storage serves are the ones whose Profiles resolve to it. Ordered by
 * Profile id so a report reads the same twice. A CDN bucket takes no browser upload and stages nothing, so
 * neither rule is written into it.
 */
export async function readPhiMediaStoragePolicyProfilesWithDb(
  db: Pick<Pool, "query">,
  storageKeyPrefix: string,
): Promise<PhiMediaStoragePolicyProfile[]> {
  const { rows } = await db.query<{
    id: number; site_id: number; provider_id: string; config: Record<string, unknown>;
    secret_reference: string | null; site_key: string; public_base_url: string;
  }>(
    `SELECT p.id, p.site_id, p.provider_id, p.config, p.secret_reference,
            s.key AS site_key, s.public_base_url
     FROM phis.media_storage_profiles p
     JOIN phis.sites s ON s.id = p.site_id
     WHERE (p.flags & $1::int) = 0
     ORDER BY p.id`,
    [PhiMediaStorageProfileFlags.Cdn],
  );
  return rows.map((row): PhiMediaStoragePolicyProfile => ({
    id: row.id,
    siteId: row.site_id,
    siteKey: row.site_key,
    providerId: row.provider_id,
    config: row.config ?? {},
    secretReference: row.secret_reference,
    publicBaseUrl: row.public_base_url,
    storageKeyPrefix,
  }));
}
