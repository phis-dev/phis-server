import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { getPool } from "@/lib/db";
import { getSiteConfigBySiteId } from "./site-config";
import { PHIS_SITE_CACHE_CHECK_MS, refreshPhisSiteCachesIfStale } from "./site-cache-signal";
import { getSiteByKey, getSiteIdentityById } from "./sites";

/**
 * `phis site set` in another process reaches this one's cached Site rows through the Site's change marker
 * (0.15 A9): the row is written by SQL here, as the CLI writes it, and the next look drops the cache.
 */
describe("Site caches across processes against PostgreSQL", () => {
  let site: PhiTestSite;

  beforeAll(async () => {
    await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("cache-signal");
    await getPool().query("UPDATE phis.sites SET flags = flags | 1 WHERE id = $1", [site.id]);
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("drops a changed Site's cached rows at the next look, and only then", async () => {
    let now = Date.now() + PHIS_SITE_CACHE_CHECK_MS * 10;
    await refreshPhisSiteCachesIfStale(now);
    expect((await getSiteByKey(site.key))!.publicBaseUrl).toBe(`https://${site.key}.invalid`);
    expect((await getSiteConfigBySiteId(site.id))!.publicBaseUrl).toBe(`https://${site.key}.invalid`);
    expect((await getSiteIdentityById(site.id))!.timeZone).toBe("UTC");

    await getPool().query(
      "UPDATE phis.sites SET public_base_url = 'https://moved.invalid', time_zone = 'Europe/Zurich' WHERE id = $1",
      [site.id],
    );
    // Not due yet: the cache answers as it was.
    await refreshPhisSiteCachesIfStale(now + 1);
    expect((await getSiteByKey(site.key))!.publicBaseUrl).toBe(`https://${site.key}.invalid`);

    now += PHIS_SITE_CACHE_CHECK_MS + 1;
    await refreshPhisSiteCachesIfStale(now);
    expect((await getSiteByKey(site.key))!.publicBaseUrl).toBe("https://moved.invalid");
    expect((await getSiteConfigBySiteId(site.id))!.publicBaseUrl).toBe("https://moved.invalid");
    expect((await getSiteIdentityById(site.id))!.timeZone).toBe("Europe/Zurich");
  });
});
