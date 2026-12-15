import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isPhisCdnError } from "@phis/contracts/addon";

import { buildPhisAddonCdnCapability } from "@/lib/addons/cdn-capability";
import { PhiMediaStorageProfileFlags } from "@/lib/constants/media";
import { PhisCdnFileFlags } from "@/lib/cdn-core";
import { closePhiTestPool, createPhiTestSite, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite } from "../../test/pg/harness";

/**
 * `cdn:v1.grantCounts` against `phis.site_cdn_grants`: Core's own count of minted addresses per Private
 * file, Resume mints logged but not counted, distinct subjects, the window, `keys`, and the manifest's
 * `cdn.private` as the condition. The rows here are written by hand as a mint would write them, so the
 * window can lie in the past (minting itself: src/cli/cdn-private.pg.test.ts).
 */

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

describe("grant counts of Private CDN files", () => {
  let site: PhiTestSite;
  let other: PhiTestSite;

  async function cdnFor(target: PhiTestSite) {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO phis.media_storage_profiles (site_id, key, provider_id, flags, checksum_algorithm)
       VALUES ($1, 'cdn', '@pgtest/storage/s3', $2, 'sha256') RETURNING id`,
      [target.id, PhiMediaStorageProfileFlags.Cdn],
    );
    await pool.query(`INSERT INTO phis.site_cdns (site_id, storage_profile_id, public_base_url) VALUES ($1, $2, 'https://cdn.example.invalid')`,
      [target.id, rows[0]!.id]);
  }

  async function file(target: PhiTestSite, key: string, flags: number) {
    const pool = await requirePhiTestDatabase();
    const [name, version, fileName] = key.split("/");
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO phis.site_cdn_files (site_id, object_key, name, version, file_name, size_bytes, sha256, content_type, flags)
       VALUES ($1, $2, $3, $4, $5, 1, $6, 'application/zip', $7) RETURNING id`,
      [target.id, key, name, version, fileName, sha(key), flags],
    );
    return rows[0]!.id;
  }

  let nonce = 0;
  async function grant(target: PhiTestSite, fileId: number, subject: string, mintedAt: string, flags = 0) {
    const pool = await requirePhiTestDatabase();
    nonce += 1;
    await pool.query(
      `INSERT INTO phis.site_cdn_grants (site_id, file_id, subject, addon_id, nonce, flags, minted_at, expires_at)
       VALUES ($1, $2, $3, '@pgtest/releases', $4, $5, $6::timestamptz, $6::timestamptz + INTERVAL '5 minutes')`,
      [target.id, fileId, subject, `n${String(nonce).padStart(15, "0")}`, flags, mintedAt],
    );
  }

  beforeAll(async () => {
    await requirePhiTestDatabase();
    site = await createPhiTestSite("cdngrants");
    other = await createPhiTestSite("cdngrants-other");
    await cdnFor(site);
    await cdnFor(other);
    const model = await file(site, "model/1.0/model.bin", PhisCdnFileFlags.Private);
    const installer = await file(site, "app/2.0/app.dmg", PhisCdnFileFlags.Private);
    const publicFile = await file(site, "app/2.0/readme.txt", 0);
    const foreign = await file(other, "model/1.0/model.bin", PhisCdnFileFlags.Private);
    await grant(site, model, "sub_a", "2026-12-01T10:00:00Z");
    await grant(site, model, "sub_a", "2026-12-01T11:00:00Z");
    await grant(site, model, "sub_b", "2026-12-02T10:00:00Z");
    await grant(site, model, "sub_b", "2026-12-02T10:05:00Z", 1); // Resume: logged, not counted
    await grant(site, model, "sub_c", "2026-11-01T10:00:00Z"); // before the window
    await grant(site, installer, "sub_a", "2026-12-03T10:00:00Z");
    await grant(site, publicFile, "sub_a", "2026-12-03T10:00:00Z"); // a row no mint writes: not Private
    await grant(other, foreign, "sub_z", "2026-12-01T10:00:00Z");
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  const reader = (readsPrivate = true) => buildPhisAddonCdnCapability({ siteId: site.id, addonId: "@pgtest/releases", readsPrivate });

  it("counts mints without Resume and their distinct subjects, per Private file of this Site, in the window", async () => {
    expect(await reader().grantCounts({ since: "2026-12-01T00:00:00Z", until: "2026-12-31T00:00:00Z" })).toEqual([
      { key: "app/2.0/app.dmg", grants: 1, subjects: 1 },
      { key: "model/1.0/model.bin", grants: 3, subjects: 2 },
    ]);
    expect(await reader().grantCounts({ since: "2026-10-01T00:00:00Z", until: "2026-12-02T00:00:00Z" })).toEqual([
      { key: "model/1.0/model.bin", grants: 3, subjects: 2 },
    ]);
  });

  it("narrows to keys, leaves out what has no grant, and answers nothing for an empty window", async () => {
    expect(await reader().grantCounts({ keys: ["model/1.0/model.bin", "app/2.0/readme.txt", "nope/1/x"], since: "2026-12-01T00:00:00Z" })).toEqual([
      { key: "model/1.0/model.bin", grants: 3, subjects: 2 },
    ]);
    expect(await reader().grantCounts({ keys: [], since: "2026-12-01T00:00:00Z" })).toEqual([]);
    expect(await reader().grantCounts({ since: "2026-12-05T00:00:00Z", until: "2026-12-01T00:00:00Z" })).toEqual([]);
  });

  it("needs cdn.private in the manifest and an instant, and says so as PhisCdnError", async () => {
    const forbidden = await reader(false).grantCounts({ since: "2026-12-01T00:00:00Z" }).catch((error: unknown) => error);
    expect(isPhisCdnError(forbidden) && forbidden.code).toBe("forbidden");
    const invalid = await reader().grantCounts({ since: "yesterday" }).catch((error: unknown) => error);
    expect(isPhisCdnError(invalid) && invalid.code).toBe("invalid_input");
    const tooMany = await reader().grantCounts({ since: "2026-12-01T00:00:00Z", keys: Array.from({ length: 501 }, (_, i) => `a/${i}/b`) }).catch((error: unknown) => error);
    expect(isPhisCdnError(tooMany) && tooMany.code).toBe("invalid_input");
  });
});
