import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  activatePhiTestAddonForSite,
  closePhiTestPool,
  createPhiTestAsset,
  createPhiTestAssetReference,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
} from "../../test/pg/harness";
import {
  countPhisSiteStoredObjects,
  hasPhisSiteStoredObjects,
  readPhisSiteStoredObjects,
} from "../db/cli-site-objects.mts";
import { deletePhiCliSiteByKey, readPhisSiteDeletionBlockers } from "../db/cli-sites.mts";
import { phisAddonStoragePrefix } from "../lib/addons/schema-name.ts";
import { removePhisSiteStoredObjects } from "./site-objects.mts";

let root: string | null = null;

afterAll(async () => {
  await dropPhiTestSites();
  await closePhiTestPool();
  if (root) await rm(root, { recursive: true, force: true });
});

describe("the stored objects of a Site about to be removed", () => {
  it("are counted per kind and removed from the Local store", async () => {
    const pool = await requirePhiTestDatabase();
    const site = await createPhiTestSite("site-objects");
    root = await mkdtemp(path.join(tmpdir(), "phis-site-objects-"));
    expect(hasPhisSiteStoredObjects(countPhisSiteStoredObjects(await readPhisSiteStoredObjects(pool, site.id)))).toBe(false);

    const keys = [`sites/${site.key}/a.png`, `sites/${site.key}/gone.png`];
    await createPhiTestAsset(site, keys[0]!);
    await pool.query(
      `INSERT INTO phis.media_discarded_objects (site_id, storage_profile_id, storage_key) VALUES ($1, $2, $3)`,
      [site.id, site.storageProfileId, keys[1]],
    );
    for (const key of keys) {
      await mkdir(path.dirname(path.join(root, key)), { recursive: true });
      await writeFile(path.join(root, key), "x");
      await writeFile(path.join(root, `${key}.meta.json`), "{}");
    }

    const objects = await readPhisSiteStoredObjects(pool, site.id);
    expect(countPhisSiteStoredObjects(objects)).toMatchObject({ mediaFiles: 1, pendingRemovals: 1, cdnFiles: 0 });

    // An Add-on's store: counted from what Core booked, and its directory for this Site removed whole.
    const addonId = "@acme/site-objects";
    await activatePhiTestAddonForSite(site, addonId);
    await pool.query(
      `UPDATE phis.site_server_addons SET storage_used_bytes = 1, storage_used_objects = 1
        WHERE site_id = $1 AND addon_id = $2`,
      [site.id, addonId],
    );
    const addonFile = path.join(root, phisAddonStoragePrefix(addonId, site.key), "file.txt");
    await mkdir(path.dirname(addonFile), { recursive: true });
    await writeFile(addonFile, "x");
    await pool.query(
      `UPDATE phis.media_storage_profiles SET config = jsonb_build_object('rootDir', $2::text) WHERE id = $1`,
      [site.storageProfileId, root],
    );
    const withStore = await readPhisSiteStoredObjects(pool, site.id);
    expect(countPhisSiteStoredObjects(withStore).addonObjects).toBe(1);
    expect(withStore.billingDocuments).toBe(0);

    const failures = await removePhisSiteStoredObjects({
      pool,
      siteId: site.id,
      siteKey: site.key,
      localRootDir: root,
      openAdapter: async () => null,
      openCdnTarget: async () => null,
    }, withStore);
    expect(failures).toEqual([]);
    await expect(stat(addonFile)).rejects.toThrow();
    for (const key of keys) {
      await expect(stat(path.join(root, key))).rejects.toThrow();
      await expect(stat(path.join(root, `${key}.meta.json`))).rejects.toThrow();
    }
  });
});

describe("a Site the database keeps", () => {
  it("is named before anything of it is removed", async () => {
    const pool = await requirePhiTestDatabase();
    const site = await createPhiTestSite("site-kept");
    const dir = await mkdtemp(path.join(tmpdir(), "phis-site-kept-"));
    const key = `sites/${site.key}/a.png`;
    const assetId = await createPhiTestAsset(site, key);
    // A referenced Asset goes with the Site: the reference leaves in the same cascade.
    await createPhiTestAssetReference(site, site.id, assetId, 5);
    await pool.query(
      `WITH entry AS (
         INSERT INTO phis.site_content (site_id, type, slug) VALUES ($1, 1, 'kept') RETURNING id
       )
       INSERT INTO phis.site_content_versions (content_id, version_no, asset_id) SELECT id, 1, $2 FROM entry`,
      [site.id, assetId],
    );
    await mkdir(path.dirname(path.join(dir, key)), { recursive: true });
    await writeFile(path.join(dir, key), "x");
    await pool.query(
      `UPDATE phis.media_storage_profiles SET config = jsonb_build_object('rootDir', $2::text) WHERE id = $1`,
      [site.storageProfileId, dir],
    );
    await pool.query(`INSERT INTO phis.tax_profiles (site_id, key, provider_key, mode, home_country) VALUES ($1, 'main', '@phis/server/taxes/rates', 'live', 'CH')`, [site.id]);

    expect(await readPhisSiteDeletionBlockers(pool, site.id)).toEqual([{ table: "phis.tax_profiles", rows: 1 }]);
    const failures = await removePhisSiteStoredObjects({
      pool,
      siteId: site.id,
      siteKey: site.key,
      localRootDir: dir,
      openAdapter: async () => null,
      openCdnTarget: async () => null,
    }, await readPhisSiteStoredObjects(pool, site.id));
    expect(failures).toEqual(["1  rows in phis.tax_profiles"]);
    await expect(stat(path.join(dir, key))).resolves.toBeDefined();

    // Without the row the Site goes: the trial removes nothing itself.
    await pool.query(`DELETE FROM phis.tax_profiles WHERE site_id = $1`, [site.id]);
    expect(await readPhisSiteDeletionBlockers(pool, site.id)).toEqual([]);
    expect((await pool.query(`SELECT 1 FROM phis.media_assets WHERE site_id = $1`, [site.id])).rowCount).toBe(1);
    // And the removal itself goes through, past the content and CMS rows that hold the Asset.
    await expect(deletePhiCliSiteByKey(pool, site.key)).resolves.toMatchObject({ key: site.key });
    await rm(dir, { recursive: true, force: true });
  });
});

describe("an unfinished upload that is gone already", () => {
  it("does not keep the Site", async () => {
    const pool = await requirePhiTestDatabase();
    const site = await createPhiTestSite("site-aborted");
    const objects = await readPhisSiteStoredObjects(pool, site.id);
    objects.media.uploads.push({ storageProfileId: site.storageProfileId, storageKey: "staging/a", providerUploadId: "u-1" });
    await pool.query(`UPDATE phis.media_storage_profiles SET provider_id = '@phis/storage-s3/s3' WHERE id = $1`, [site.storageProfileId]);
    const remove = (name: string) => removePhisSiteStoredObjects({
      pool,
      siteId: site.id,
      siteKey: site.key,
      localRootDir: tmpdir(),
      openAdapter: async () => ({
        listPrefix: async () => [],
        deleteObject: async () => true,
        completeUpload: async () => { throw Object.assign(new Error("refused"), { name }); },
      }),
      openCdnTarget: async () => null,
    }, objects);
    expect(await remove("NoSuchUpload")).toEqual([]);
    expect(await remove("AccessDenied")).toEqual(["staging/a: refused"]);
  });
});
