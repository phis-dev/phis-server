import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildPhisAddonCdnCapability } from "@/lib/addons/cdn-capability";
import { PhiMediaStorageProfileFlags } from "@/lib/constants/media";
import { PhisCdnFileFlags } from "@/lib/cdn-core";
import { closePhiTestPool, createPhiTestSite, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite } from "../../test/pg/harness";

/**
 * `cdn:v1` `filesPage` against PostgreSQL: the whole catalogue a page at a time, in `files`' order, with no
 * row skipped or repeated at a page boundary -- also where rows share a name and a publication instant down
 * to the microsecond -- and nothing withdrawn. Every file answers `flags: 0`: Core marks nothing Private.
 */

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

describe("the CDN catalogue a page at a time", () => {
  let site: PhiTestSite;
  const expected: string[] = [];

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("cdnpage");
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO phis.media_storage_profiles (site_id, key, provider_id, flags, checksum_algorithm)
       VALUES ($1, 'cdn', '@pgtest/storage/s3', $2, 'sha256') RETURNING id`,
      [site.id, PhiMediaStorageProfileFlags.Cdn],
    );
    await pool.query(`INSERT INTO phis.site_cdns (site_id, storage_profile_id, public_base_url) VALUES ($1, $2, 'https://cdn.example.invalid')`,
      [site.id, rows[0]!.id]);
    // Three names; "beta" has four files at one instant (microseconds apart and equal) and one older.
    const files: [string, string, string, string, number][] = [
      ["alpha", "1.0", "a.zip", "2026-12-01 10:00:00.000001+00", 0],
      ["beta", "2.0", "a.zip", "2026-12-02 10:00:00.000002+00", 0],
      ["beta", "2.0", "b.zip", "2026-12-02 10:00:00.000002+00", 0],
      ["beta", "2.0", "c.zip", "2026-12-02 10:00:00.000001+00", 0],
      ["beta", "2.0", "d.zip", "2026-12-02 10:00:00.000001+00", PhisCdnFileFlags.Withdrawn],
      ["beta", "1.0", "a.zip", "2026-11-01 10:00:00+00", 0],
      ["gamma", "0.1", "g.tar", "2026-10-01 10:00:00+00", 0],
    ];
    for (const [name, version, file, publishedAt, flags] of files) {
      await pool.query(
        `WITH f AS (INSERT INTO phis.site_cdn_files (site_id, object_key, name, version, file_name, size_bytes, sha256, content_type, flags, published_at)
                    VALUES ($1, $2, $3, $4, $5, 1, $6, 'application/zip', $7, $8) RETURNING id)
         INSERT INTO phis.site_cdn_file_origins (file_id, origin) SELECT id, 1 FROM f`,
        [site.id, `${name}/${version}/${file}`, name, version, file, sha(file + version), flags, publishedAt],
      );
    }
    expected.push("alpha/1.0/a.zip", "beta/2.0/a.zip", "beta/2.0/b.zip", "beta/2.0/c.zip", "beta/1.0/a.zip", "gamma/0.1/g.tar");
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("walks every offered file once, in the order files() lists them, whatever the page size", async () => {
    const cdn = buildPhisAddonCdnCapability({ siteId: site.id, addonId: "@pgtest/cdn-reader", readsPrivate: false });
    expect((await cdn.files()).map((file) => file.key)).toEqual(expected);
    for (const limit of [1, 2, 4, 500]) {
      const keys: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof cdn.filesPage>> = await cdn.filesPage({ limit, cursor });
        expect(page.files.length).toBeLessThanOrEqual(limit);
        expect(page.files.every((file) => file.flags === 0)).toBe(true);
        keys.push(...page.files.map((file) => file.key));
        cursor = page.cursor;
      } while (cursor);
      expect(keys).toEqual(expected);
    }
  });

  it("narrows to one name, defaults to a page of 100, and refuses a cursor it did not answer", async () => {
    const cdn = buildPhisAddonCdnCapability({ siteId: site.id, addonId: "@pgtest/cdn-reader", readsPrivate: false });
    const first = await cdn.filesPage({ name: "beta", limit: 3 });
    expect(first.files.map((file) => file.key)).toEqual(["beta/2.0/a.zip", "beta/2.0/b.zip", "beta/2.0/c.zip"]);
    const rest = await cdn.filesPage({ name: "beta", limit: 3, cursor: first.cursor });
    expect(rest).toMatchObject({ files: [{ key: "beta/1.0/a.zip" }], cursor: null });
    expect((await cdn.filesPage()).files).toHaveLength(expected.length);
    await expect(cdn.filesPage({ cursor: "not-a-cursor" })).rejects.toThrow(/cursor/u);
    expect(await buildPhisAddonCdnCapability({ siteId: 32_000, addonId: "@pgtest/cdn-reader", readsPrivate: false }).filesPage()).toEqual({ files: [], cursor: null });
  });
});
