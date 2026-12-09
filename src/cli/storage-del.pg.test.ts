import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestAsset,
  createPhiTestSite,
  createPhiTestUploadSession,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { removeStorageProfile } from "./storage.mts";

/*
 * `phis storage del` refuses with a readable message, never on the raw foreign key, for everything that
 * still names the Profile: derived files (image variants, font subsets) and upload sessions as well.
 */
describe("phis storage del against PostgreSQL", () => {
  let site: PhiTestSite;
  let assetId: number;
  let actor: number;

  const flags = (key: string) => new Map<string, string | boolean>([["site", site.key], ["key", key]]);
  const profile = async (key: string) => {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO phis.media_storage_profiles (site_id, key, provider_id, config)
       VALUES ($1, $2, '@phis/storage-s3/s3', '{}'::jsonb) RETURNING id`,
      [site.id, key],
    );
    return rows[0]!.id;
  };

  beforeAll(async () => {
    await requirePhiTestDatabase();
    site = await createPhiTestSite("storage-del");
    assetId = await createPhiTestAsset(site, "pgtest/del.png");
    actor = await createPhiTestUser(site);
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("names image variants and font subsets that still sit on the Profile", async () => {
    const pool = await requirePhiTestDatabase();
    const id = await profile("pgtest-derived");
    await pool.query(
      `INSERT INTO phis.image_asset_variants (asset_id, variant_key, storage_profile_id, storage_key, content_type, width, height)
       VALUES ($1, 1, $2, 'pgtest/variant', 'image/webp', 1, 1)`,
      [assetId, id],
    );
    await pool.query(
      `INSERT INTO phis.font_asset_subsets (asset_id, subset_key, subset_version, storage_profile_id, storage_key, content_type)
       VALUES ($1, 1, 1, $2, 'pgtest/subset', 'font/woff2')`,
      [assetId, id],
    );
    await expect(removeStorageProfile(pool, flags("pgtest-derived")))
      .rejects.toThrow(/0 Space\(s\), 0 Asset\(s\), 1 image variant\(s\) and 1 font subset\(s\)/);
    await pool.query(`DELETE FROM phis.image_asset_variants WHERE storage_profile_id = $1`, [id]);
    await pool.query(`DELETE FROM phis.font_asset_subsets WHERE storage_profile_id = $1`, [id]);
    expect((await removeStorageProfile(pool, flags("pgtest-derived"))).action).toBe("storage.del");
  });

  it("names upload sessions, says how expired ones go, and deletes nothing", async () => {
    const pool = await requirePhiTestDatabase();
    const id = await profile("pgtest-sessions");
    const live = await createPhiTestUploadSession({ site, spaceId: site.siteSpaceId, actorUserId: actor, sizeBytes: 10, expiresInSeconds: 600 });
    const dead = await createPhiTestUploadSession({ site, spaceId: site.siteSpaceId, actorUserId: actor, sizeBytes: 10, expiresInSeconds: -600 });
    await pool.query(`UPDATE phis.media_upload_sessions SET storage_profile_id = $1 WHERE token = ANY($2::text[])`, [id, [live, dead]]);
    await expect(removeStorageProfile(pool, flags("pgtest-sessions")))
      .rejects.toThrow(/2 upload session\(s\), 1 of them expired.*phis maintain --task upload-sessions/);
    const { rows } = await pool.query(`SELECT 1 FROM phis.media_upload_sessions WHERE storage_profile_id = $1`, [id]);
    expect(rows).toHaveLength(2);
    await pool.query(`DELETE FROM phis.media_upload_sessions WHERE storage_profile_id = $1`, [id]);
    expect((await removeStorageProfile(pool, flags("pgtest-sessions"))).action).toBe("storage.del");
  });
});
